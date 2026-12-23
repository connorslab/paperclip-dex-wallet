// node --test operator-compat.test.mjs
// Load the existing preview read-only. No personal keys, wallet storage, RPC
// endpoint, transaction signing or relay. Recreate the adapter for each request.
import test from "node:test";
import assert from "node:assert/strict";
import {createSettlement} from "../extension/browser-joint/adapter.mjs";
import {GENESIS} from "../extension/browser-joint/evidence.mjs";
const preview=new URL("../extension/",import.meta.url);
const load=name=>import(new URL(name+".mjs",preview));
const {withMoneroBidKeys}=await load("monero-joint");
const {moneroRounds}=await load("monero-bid");
const {prepareMoneroRound,receiveMoneroRound}=await load("monero-negotiation");
const {sharedMoneroAddress,withMonero}=await load("monero-keys");
const {hex,unhex}=await load("transaction");
const {ed25519}=await load("monero-lib");
const {secp256k1:ec,sha256}=await import(new URL("crypto-lib.js",preview));
const {seconds,sealMoneroMessage}=await load("relay");
const {proveDleag,verifyDleag}=await load("xmr-dleag");
const {feePreview}=await load("operator-fees");
const {DAEMONS}=await load("browser-xmr/network");
const {xmrOperation,xmrAnchor,observeMonero,moneroStatus}=await load("operator-xmr-wallet");

const raw=new Uint8Array(32).fill(17),nonce="ac".repeat(32),offer="ad".repeat(28);
const scalar=n=>unhex(n.toString(16).padStart(64,"0"),32);
const pub=k=>hex(ec.getPublicKey(k)),point=k=>ed25519.Point.BASE.multiply(BigInt("0x"+hex(k)));
const maker=scalar(11),peer=scalar(65537),peerView=scalar(103);
const amounts={XMR:"16100000001",BTC:"50001",LTC:"150003",XBT:"18000000",ETH:"750001",USDC:"500000001"};
const LOCK="41".repeat(32),SWEEP="42".repeat(32),IMAGE="43".repeat(32);
const clone=x=>JSON.parse(JSON.stringify(x));
const proofs=new Map();
async function proof(k){
  if(!proofs.has(hex(k)))proofs.set(hex(k),await proveDleag(k));
  return proofs.get(hex(k)).slice();
}
async function verifyProof(p){
  return verifyDleag(p);
}

test("Repeated public proof checks use snapshots and reject changed bytes",async()=>{
  const bytes=await proof(peer);
  const original=bytes.slice(),digest=hex(sha256(bytes));
  const pending=verifyDleag(bytes);
  bytes[bytes.length-1]^=1;
  const result=await pending;
  assert.equal(result.digest,digest);
  result.digest="";
  await assert.rejects(verifyDleag(bytes));
  await assert.rejects(verifyDleag(bytes));
  assert.deepEqual(await verifyDleag(original),{digest});
});

async function negotiate(pay,get,protocol,now=seconds()){
  const firstHeight=await xmrAnchor();
  return withMoneroBidKeys(raw,nonce,offer,async k=>{
    const kind=protocol<8?7:5;
    const bidProtocol=kind===5?Math.min(9,protocol):Math.min(2,protocol);
    const terms={pay,get,offer,kind,protocol,bidProtocol,flexible:false,send:amounts[pay],receive:amounts[get],
      maker:pub(maker),taker:pub(k.identity),offered:now,expires:now+3600,lock:kind===5?14400:28800};
    let history=[],review;
    for(const {fromTaker:mine,role,type} of moneroRounds(terms)){
      const from=mine?k.identity:maker,recipient=mine?maker:k.identity;
      const share=role?{proof:await proof(mine?k.share:peer),viewShare:(mine?k.view:peerView).slice(),
        ...(kind===5?{lockKey:pub(mine?k.lock:scalar(4))}:{})}:undefined;
      const local={...terms,...(role==="follower"?(kind===7?{claimer:"0x"+"dc".repeat(20)}:
        {destination:"ab".repeat(20)}):type===7?{contract:{lockTx:"0201",lockScript:"52",
        refundTx:"0202",refundScript:"53",refundSpendTx:"0203",refundSignature:"3004"}}:{})};
      const sent=await prepareMoneroRound(local,history,{sender:pub(from),now,verifyProof,share,
        seal:(payload,dst,time)=>sealMoneroMessage(from,dst,payload,time,bidProtocol===(kind===5?9:2))});
      ({history,review}=await receiveMoneroRound(terms,history,sent.outbox.toReversed(),{recipient,now,verifyProof}));
    }
    assert.equal(review.proofsChecked,2);
    const joint=sharedMoneroAddress(point(k.share).add(point(peer)),point(k.view).add(point(peerView)));
    return clone({approved:{...terms,...review.pins},local:terms.taker,offer,nonce,joint,firstHeight,messages:history});
  });
}

const H=3900100,at=H-10,stamp=seconds();
async function chain(url,options){
  assert(DAEMONS.includes(new URL(url).origin));
  const q=JSON.parse(options.body);
  const header=h=>({height:h,hash:h===0?GENESIS:h===at?"ab".repeat(32):"cd".repeat(32),
    timestamp:h?stamp:0,orphan_status:false,num_txes:2});
  let r={status:"OK",untrusted:false};
  switch(q.method){
    case "get_info":Object.assign(r,{height:H,top_block_hash:header(H-1).hash,mainnet:true,nettype:"mainnet",
      target_height:0,synchronized:true,restricted:true});break;
    case "get_block_header_by_height":r.block_header=header(q.params.height);break;
    case "get_block":r.block_header=header(at);r.tx_hashes=[LOCK,SWEEP];break;
    default:
      assert(url.endsWith("/get_transactions")&&[LOCK,SWEEP].includes(q.txs_hashes[0]));
      return Response.json({...r,txs:[{tx_hash:q.txs_hashes[0],in_pool:false,block_height:at,
        block_timestamp:stamp,double_spend_seen:false}]});
  }
  return Response.json({result:r});
}

// Only the wallet / chain observations are synthetic. Use the real proof
// verifier, envelope codec, transcript review, joint and owner key derivations.
function harness(t){
  const state={submitted:new Set(),prepared:[],relays:[],requests:[],server:"default"};
  const amount=BigInt(amounts.XMR),fee=2000000n,service=feePreview("XMR",amounts.XMR).amount;
  function receipt(id,value,image){
    const item={getAccountIndex:()=>0,getSubaddressIndex:()=>0,getAmount:()=>value};
    return {getHash:()=>id,getHeight:()=>at,getIsIncoming:()=>true,getIsOutgoing:()=>false,
      getIsConfirmed:()=>true,getNumConfirmations:()=>10,getIsLocked:()=>false,getUnlockTime:()=>0n,
      getIsDoubleSpendSeen:()=>false,getIncomingAmount:()=>value,
      getIncomingTransfers:()=>[{...item,getAddress:()=>state.joint}],
      getOutputsWallet:()=>[{...item,getIsSpent:()=>false,getIsFrozen:()=>false,getKeyImage:()=>({getHex:()=>image})}]};
  }
  function draft(txid,destinations){
    state.prepared.push(txid);
    return {getHash:()=>txid,getMetadata:()=>txid.repeat(8),getFee:()=>fee,getUnlockTime:()=>0n,
      getTxSet:()=>({getTxs:()=>[{}],getUnsignedTxHex:()=>null,getMultisigTxHex:()=>null}),
      getIsFailed:()=>false,getIsRelayed:()=>false,getRelay:()=>false,
      getInputs:()=>[{getKeyImage:()=>({getHex:()=>IMAGE})}],
      getOutgoingAmount:()=>destinations.reduce((n,d)=>n+d.amount,0n),
      getOutgoingTransfer:()=>({getAccountIndex:()=>0,getDestinations:()=>destinations.map(d=>({
        getAddress:()=>d.address,getAmount:()=>d.amount}))})};
  }
  async function withWallet(k,opts,run){
    const owner=k.primary===state.owner;
    const incoming=state.missing?[]:[receipt(LOCK,amount,IMAGE)];
    if(state.extra)incoming.unshift(receipt("74".repeat(32),state.extra,"76".repeat(32)));
    const value=owner?amount+service+fee:incoming.reduce((n,tx)=>n+tx.getIncomingAmount(),0n);
    if(!owner){
      assert.equal(k.primary,state.joint);
      assert.equal(opts.restoreHeight,at);
      assert(!opts.cache);
      const publicView=point(unhex(k.view).reverse());
      if(k.spend)assert.equal(sharedMoneroAddress(point(unhex(k.spend).reverse()),publicView),state.joint);
    }
    return run({
      getPrimaryAddress:()=>k.primary,isViewOnly:()=>!k.spend,getHeight:()=>H,
      getBalance:()=>value,getUnlockedBalance:()=>value,
      getTxs:q=>q.isOutgoing?[...state.submitted].filter(id=>owner===(id===LOCK)).map(id=>({
        getHash:()=>id,getIsOutgoing:()=>true,getIsFailed:()=>false,getIsDoubleSpendSeen:()=>false
      })):incoming,
      createTx:cfg=>{
        assert(owner&&cfg.relay===false&&cfg.accountIndex===0);
        assert.equal(cfg.destinations[0].address,state.joint);
        return draft(LOCK,cfg.destinations);
      },
      sweepOutput:cfg=>{
        assert(!owner&&cfg.accountIndex===0&&cfg.keyImage===IMAGE&&cfg.address===state.owner&&!cfg.relay);
        return draft(SWEEP,[{address:state.owner,amount:amount-fee}]);
      },
      relayTx:metadata=>{
        const id=owner?LOCK:SWEEP;
        assert.equal(metadata,id.repeat(8));
        state.relays.push(id);state.submitted.add(id);
        if(state.lost)throw Error("lost reply");
        return id;
      }
    },{MoneroUtils:{validateAddress(){}},MoneroNetworkType:{MAINNET:0}},DAEMONS[0]);
  }
  const before={chrome:globalThis.chrome,paperclip:globalThis.paperclip,fetch:globalThis.fetch};
  t.after(()=>Object.assign(globalThis,before));
  globalThis.fetch=chain;
  globalThis.chrome={storage:{local:{get:async()=>({xmrConfig:{mode:state.server}})}}};
  globalThis.paperclip={dispatch:async m=>{
    if(m.type==="verify-dleag")return verifyProof(unhex(m.proof));
    assert.equal(m.type,"monero-settlement");
    state.requests.push(m.op);
    return createSettlement({DAEMONS,withWallet,feePreview,cacheFor:()=>({})})(clone(m));
  }};
  return state;
}

for(const [coin,version] of [["ETH",1],["USDC",2],["BTC",8],["LTC",9],["XBT",9]]){
  for(const payer of [true,false])test(payer?"XMR to "+coin:coin+" to XMR",async t=>{
    const state=harness(t);
    state.owner=await withMonero(raw,k=>k.primary);
    const s=await negotiate(payer?"XMR":coin,payer?coin:"XMR",version);
    state.joint=s.joint;
    const run=(op,draft)=>xmrOperation(raw,clone(s),op,op==="lock"?undefined:peer.slice(),
      "5000000",()=>true,draft&&clone(draft));
    if(payer){
      const funding=await run("lock");
      assert.equal(funding.amount,amounts.XMR);
      assert.equal(funding.serviceFee,String(feePreview("XMR",amounts.XMR).amount));
      assert.deepEqual(await run("lock",funding),{txid:LOCK});
      assert.deepEqual(await run("lock",funding),{txid:LOCK});
    }
    if(coin==="LTC")state.extra=1n;
    const observed=await observeMonero(raw,clone(s));
    assert(observed.ready&&observed.txid===LOCK&&observed.amount===amounts.XMR);
    s.xmrTxid=LOCK;
    assert.equal((await observeMonero(raw,clone(s))).txid,observed.txid);
    // After a restart even an expired bid must retain its exact lock.
    const archived=await negotiate(s.approved.pay,s.approved.get,version,seconds()-86400);
    assert.equal(archived.joint,s.joint);
    archived.xmrTxid="75".repeat(32);
    await assert.rejects(observeMonero(raw,clone(archived)));
    archived.xmrTxid=LOCK;
    assert.equal((await observeMonero(raw,clone(archived))).txid,LOCK);
    const sweep=await run("sweep");
    await assert.rejects(xmrOperation(raw,clone(archived),"sweep",peer.slice(),"5000000",()=>false,clone(sweep)));
    assert.equal(sweep.to,state.owner);
    assert.equal(BigInt(sweep.amount)+BigInt(sweep.fee),BigInt(amounts.XMR));
    state.lost=true;
    assert.deepEqual(await run("sweep",sweep),{txid:SWEEP});
    assert.deepEqual(await run("sweep",sweep),{txid:SWEEP});
    assert.equal((await moneroStatus(SWEEP)).confirmations,10);
    assert.deepEqual(state.prepared,payer?[LOCK,SWEEP]:[SWEEP]);
    assert.deepEqual(state.relays,state.prepared);
  });
}

test("an expired bid still allows recovery of a pinned lock among equal receipts",async t=>{
  const state=harness(t);
  state.owner=await withMonero(raw,k=>k.primary);
  const s=await negotiate("BTC","XMR",9,seconds()-86400);
  assert(s.approved.expires<seconds());
  state.joint=s.joint;
  state.extra=BigInt(amounts.XMR);
  await assert.rejects(observeMonero(raw,clone(s)));
  s.xmrTxid="75".repeat(32);
  await assert.rejects(observeMonero(raw,clone(s)));
  s.xmrTxid=LOCK;
  assert.equal((await observeMonero(raw,clone(s))).txid,LOCK);
  const draft=await xmrOperation(raw,clone(s),"sweep",peer.slice(),"5000000",()=>true);
  assert.equal(BigInt(draft.amount)+BigInt(draft.fee),state.extra);
  assert.equal(state.relays.length,0);
});

test("only a genuinely empty address returns no lock",async t=>{
  const state=harness(t);
  const s=await negotiate("XMR","USDC",2);
  state.joint=s.joint;
  state.missing=true;
  assert.equal(await observeMonero(raw,clone(s)),null);
  state.extra=BigInt(amounts.XMR)-1n;
  await assert.rejects(observeMonero(raw,clone(s)));
  assert.deepEqual(state.prepared,[]);
  assert.deepEqual(state.relays,[]);
});
