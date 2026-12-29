import test from "node:test";
import assert from "node:assert/strict";
import {secp256k1 as ec,sha256} from "../extension/crypto-lib.js";
import {concat,hex,unhex} from "../extension/transaction.mjs";
import {lockScript,spendDigest,spendId,signedBytes} from "../extension/swap-sign.mjs";
import {refundScript} from "../extension/rehearsal.mjs";
import {confirmedMakerRefund} from "../extension/operator-btc-refund.mjs";
import {registerHooks} from "node:module";
import {progress,swapIndicator,confirmationTarget} from "../extension/operator-progress.mjs";

// Substitute only storage, negotiated terms and external reads. Exercise
// the actual background poll, signature checks and terminal journal write.
const io=globalThis.refundTest={};
const mocks={
  "./recovery.mjs":"export const operatorSession=(raw,id,s)=>refundTest.session(s),verifyFundingBackup=null",
  "./operator-peer.mjs":`export const privateEvm=true,fundedUtxo=true,armed=false,
    checkMakerLock=()=>refundTest.evm,checkEmptySettlement=()=>refundTest.empty(),
    resumeDrafts=()=>[refundTest.saved],refreshPeer=null,usingKeys=null,canApprove=null,
    checkArcGas=null,fundingCutoff=null,sendBy=null`,
  "./peer.mjs":`export const inspectOperator=()=>refundTest.terms,utxoProtocol=null,
    operatorClaim=null,utxoMinimum=null`,
  "./operator-xmr.mjs":"export const verifyContract=()=>refundTest.contract",
  "./operator-xmr-evm-steps.mjs":"export const inspectXmrMaker=()=>refundTest.evm"
};
const hooks=registerHooks({resolve(name,ctx,next){
  if(/\/operator-(settle|poll)\.mjs$/.test(ctx.parentURL)&&Object.hasOwn(mocks,name))
    return {shortCircuit:true,url:"data:text/javascript,"+encodeURIComponent(mocks[name])};
  return next(name,ctx);
}});
const {unfundedFollower}=await import("../extension/operator-settle.mjs");
const {canPoll,pollSwap}=await import("../extension/operator-poll.mjs");
test.after(()=>hooks.deregister());

const coins=["BTC","XBT","LTC"];
const hash=b=>sha256(sha256(b));
const id="ab".repeat(32);
const at=200;
function fixture(chain){
  const keys=[1,2].map(n=>new Uint8Array(32).fill(n));
  const [leader,follower]=keys.map(k=>ec.getPublicKey(k));
  const script=lockScript(leader,follower),sequence=0x400039;
  const lock={txid:id,vout:1,amount:1000000n,script:"0020"+hex(sha256(script))};
  const back=refundScript(leader,follower,sequence);
  const refund={version:2,locktime:0,txid:unhex(id),vout:1,prevAmount:lock.amount,script,sequence,
    outputs:[{amount:lock.amount-152n,script:unhex("0020"+hex(sha256(back)))}]};
  refund.id=hex(spendId(refund));
  const digest=spendDigest(chain,refund);
  const signatures=keys.map(key=>concat(ec.sign(digest,key,{prehash:false,lowS:true,format:"der"}),
    Uint8Array.of(chain==="XBT"?33:1)));
  const raw=()=>hex(signedBytes(refund,[new Uint8Array(),...signatures,script]));
  const sibling="2a".repeat(32);
  const header=new Uint8Array(chain==="XBT"?164:80);
  header.set(hash(concat(unhex(sibling),unhex(refund.id).reverse())),36);
  const n={chain,at,origin:hex(header),block:hex(hash(header).reverse()),height:at+5,hash:"cc".repeat(32),
    headerVerified:true,pos:1,branch:[sibling],raw:raw()};
  const rows=[{txid:id,height:100},{txid:refund.id,height:at}];
  const terms={lock,refund,leader,follower};
  const read=async msg=>{
    assert.deepEqual(msg,{type:"maker-refund",coin:chain,txid:refund.id,height:at});
    return {observed:Date.now(),[chain]:n};
  };
  return {terms,rows,n,raw,signatures,read};
}

for(const chain of coins)test(chain+" confirms only the negotiated refund even after its output is spent",async()=>{
  const {terms,rows,n,raw,signatures,read}=fixture(chain);
  const prove=(history=rows,source=read)=>confirmedMakerRefund(chain,terms,history,source);
  assert.deepEqual(await prove(),{txid:terms.refund.id,depth:6,height:at,block:n.block});
  assert.deepEqual(await prove(null,async msg=>{
    assert.equal(msg.height,0);
    return read({...msg,height:at});
  }),await prove());
  assert.equal(await prove(rows.slice(0,1)),undefined);
  assert.equal(await prove([rows[0],{...rows[1],height:0}]),undefined);
  await assert.rejects(prove([...rows,rows[1]]));
  await assert.rejects(prove(rows,async()=>({observed:Date.now()-61000,[chain]:n})));
  for(const patch of [{height:at+4},{at:at-1},{headerVerified:false},{chain:"other"},{branch:["11".repeat(32)]}]){
    await assert.rejects(prove(rows,async()=>({observed:Date.now(),[chain]:{...n,...patch}})));
  }
  terms.lock.vout=0;
  await assert.rejects(prove());
  terms.lock.vout=1;
  // A different SegWit witness preserves the stripped transaction ID.
  signatures[0][10]^=1;
  n.raw=raw();
  await assert.rejects(prove());
});

for(const pay of [...coins,"XMR"])for(const get of [...coins,"ETH","USDC"]){
  if(pay===get)continue;
  test(pay+" to "+get+" reconciles an unfunded maker refund after restart",async()=>{
    const monero=pay==="XMR",evm=!coins.includes(get);
    const stage=monero?evm?"negotiated":"contract notice":"lock evidence";
    const s={approved:{pay,get,kind:evm?7:5},stage,route:"nostr-peer",
      ...(monero?{xmrVersion:1,pending:false,acceptedAt:1,...(evm?{notice:{}}:{settlement:[{},{}]})}:{}),
      ...(evm?{lock:"0x"+id,settlementAccount:{}}:{btcLock:{txid:id,vout:1}})};
    assert.equal(unfundedFollower(s),true);
    for(const field of ["historyOnly","imported","pending","pendingTx","funding","fundingProof",
        "payment","xmrTxid","sweep","disclosed","transferPending","ownerPending","makerRefund"])
      assert.equal(unfundedFollower({...s,[field]:true}),false,field);
    for(const patch of [{chainTx:{lock:{}}},{receipt:"Submission uncertain"},{resumeApproval:{fundingStarted:true}},
        {resumeApproval:{wire:{}}},{stage:"funding signed"},{stage:"funding submitted"}])
      assert.equal(unfundedFollower({...s,...patch}),false);
    const row={monero,pay,asset:get,route:s.route,stage,expires:1,lock:s.lock};
    assert.equal(canPoll(row,true),true);
    assert.equal(canPoll({...row,historyOnly:true},true),false);
    const {makerRefund}=await reconcile(s,row);
    const closed={...row,makerRefund,stage:"recovered",evmComplete:evm};
    const p=progress(closed);
    assert.equal(p.title,"Maker refunded");
    assert.equal(p.complete,true);
    assert.deepEqual(p.locks.map(l=>l.id),[makerRefund.lock,makerRefund.txid]);
    assert.equal(p.locks[1].status,evm?"Finalized":"6 confirmations");
    assert.equal(confirmationTarget(closed),undefined);
    assert.equal(canPoll(closed,true),false);
    assert.deepEqual(swapIndicator([closed],true),{active:0,attention:false});
  });
}
for(const stage of ["chain refund pending","chain refund submitted"]){
  test("only a matching relayed maker refund closes "+stage,async()=>{
    const route="nostr-peer";
    const s={stage,route,xmrVersion:1,approved:{pay:"XMR",get:"XBT",kind:5},pending:false,
      chainTx:{refund:{txid:id}},settlement:[{},{}],acceptedAt:1,receipt:"Submission uncertain"};
    assert.equal(unfundedFollower({...s,payment:{}}),false);
    assert.equal(unfundedFollower({...s,xmrTxid:id}),false);
    await reconcile(s,{stage,route,expires:1,monero:true,pay:"XMR",asset:"XBT"});
  });
}
test("local first locks cannot close as maker refunds",()=>{
  for(const pay of [...coins,"ETH","USDC","XMR"])for(const get of [...coins,"XMR","ETH","USDC"]){
    if(pay===get||(!["ETH","USDC"].includes(pay)&&get!=="XMR"))continue;
    assert.equal(unfundedFollower({route:"nostr-peer",approved:{pay,get,kind:7},stage:"lock evidence",lock:id}),false);
  }
});

Object.defineProperty(navigator,"locks",{configurable:true,value:{request:async(_,opts,f)=>f({})}});
globalThis.chrome={storage:{local:{get:async()=>({servers:Object.fromEntries(coins.map(c=>[c,"local"]))})}}};
async function reconcile(s,row){
  const {asset:get,pay,monero}=row;
  const offer="aa".repeat(28),bid="bb".repeat(28);
  Object.assign(row,{offer,bid,revision:4});
  Object.assign(s,{offer,revision:4,messages:monero?[{id:bid}]:[{}, {id:bid}]});
  Object.assign(s.approved,{offer,bid,depth:6,network:"main"});
  let writes=0;
  io.session=state=>{
    if(!state)return structuredClone(s);
    assert.equal(state.revision,s.revision);
    io.saved={...state,revision:state.revision+1};
    writes++;
  };
  const poll=()=>pollSwap(null,row,()=>true,true);
  if(coins.includes(get)){
    const {terms,rows,read}=fixture(get);
    io.terms={...terms,a:get,b:pay};
    io.contract={plan:{...terms,chain:get},
      a:{leader:{lockKey:hex(terms.leader)},follower:{lockKey:hex(terms.follower)}}};
    let fallback=false;
    globalThis.paperclip={dispatch:async msg=>{
      if(msg.type==="wallet"){
        assert.equal(msg.op,"swap-history");
        assert.equal(msg.script,terms.lock.script);
        return fallback?{error:"offline"}:{rows};
      }
      if(fallback)assert.equal(msg.height,0);
      return read({...msg,height:at});
    }};
    if(monero){
      fallback=true;
      const read=io.session;
      let calls=0;
      io.session=state=>++calls===2?{...s,revision:s.revision+1}:read(state);
      await assert.rejects(poll(),/Swap verification failed/);
      assert.equal(writes,0);
      io.session=read;
      if(s.chainTx?.refund){
        s.chainTx.refund.txid=id;
        await assert.rejects(poll(),/Swap verification failed/);
        assert.equal(writes,0);
        s.chainTx.refund.txid=terms.refund.id;
      }
    }
  }else{
    io.evm={asset:get,lock:s.lock,outcome:"refunded",refundReveal:"0x"+"ab".repeat(32),
      settlement:"0x"+"dd".repeat(32),height:987,block:"0x"+id};
    io.empty=()=>{throw Error("remaining funds")};
    await assert.rejects(poll(),/remaining funds/);
    assert.equal(writes,0);
    io.empty=()=>{};
  }
  const result=await poll();
  assert.equal(result.checked,true);
  assert.equal(writes,1);
  assert.equal(io.saved.stage,"recovered");
  assert.equal(io.saved.resumeApproval,false);
  assert.equal(io.saved.makerRefund.lock,s.lock??id);
  assert.equal(io.saved.makerRefund.txid,coins.includes(get)?io.terms.refund.id:io.evm.settlement);
  return io.saved;
}
