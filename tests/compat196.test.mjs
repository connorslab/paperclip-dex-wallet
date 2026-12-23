import test from "node:test";
import assert from "node:assert/strict";
import fixture from "./fork196.json" with {type:"json"};
import {channel} from "../extension/broadcast.mjs";
import {hex,unhex,transaction} from "../extension/transaction.mjs";
import {schnorr,sha256} from "../extension/crypto-lib.js";
import {openEvent} from "../extension/envelope.mjs";
import {activeListing,checkListing} from "../extension/listing.mjs";
import {threshold,negotiated,negotiate,bidVersion} from "../extension/negotiated.mjs";
import {availableBalance} from "../extension/portfolio.mjs";
import {validStatus,boundedRate} from "../extension/browser-net/transport.mjs";
import {parseTransaction} from "../extension/browser-net/transaction.mjs";
import {coordination} from "../extension/preflight.mjs";
import {validateNotice} from "../extension/operator-evm-flow.mjs";
import {windowOpen} from "../extension/operator-settle.mjs";
import {remainingLock} from "../extension/monitor.mjs";
import {progress} from "../extension/operator-progress.mjs";
test("closed EVM bids distinguish unsent drafts, maker timeouts and verified returns",()=>{
  const r={stage:"draft cancelled",pay:"USDC",asset:"XBT",settlementAccount:{chain:5042}};
  assert.equal(progress(r).title,"Draft closed");
  const sent={...r,route:"nostr-peer"};
  assert.equal(progress(sent).title,"Bid expired");
  assert.match(progress(sent).reason,/without a verified maker reply/);
  assert.match(progress({...sent,duration:21600}).reason,/maker replied/);
  assert.deepEqual(progress(sent).locks,[]);
  const hash="0x"+"a1".repeat(32);
  const pending=progress({...sent,transfer:"withdraw",transferHash:hash});
  assert.equal(pending.complete,false);
  assert.equal(pending.locks[0].status,"Checking");
  assert.deepEqual(progress({...sent,withdrawal:hash}).locks,[{name:"USDC return",id:hash,status:"Finalized"}]);
  assert.equal(progress({...sent,historyOnly:true}).reason,null);
});
test("four-hour contracts retain the live confirmation, refund and submission checks",()=>{
  const csv=0x400000+Math.ceil(14400/512);
  const remaining=remainingLock(csv,6,1700000000,1700003600);
  const lock={asset:"XBT",coin:"LTC",depth:6,unit:2,remaining};
  windowOpen(lock,"funding");
  assert.throws(()=>windowOpen({...lock,depth:5},"funding"));
  for(const coin of ["LTC","XBT","BTC"]){
    const floor=6*3*(coin==="LTC"?150:600)+3600+120;
    const pair={...lock,asset:coin==="XBT"?"BTC":"XBT",coin};
    windowOpen({...pair,remaining:floor+1},"funding");
    assert.throws(()=>windowOpen({...pair,remaining:floor},"funding"));
    if(coin!=="LTC")assert.throws(()=>windowOpen(pair,"funding"));
  }
});
const now=1700000000, key=unhex(channel,32), work=0x207fffff;
test("Litecoin fee output meets the default relay dust threshold",()=>{
  assert.throws(()=>coordination("LTC",100000n),/relay minimum/);
  assert.ok(coordination("LTC",1000000n).amount>=3000n);
});
// Independent deterministic fork SMSG bytes, disposable outer relay identity.
function event({content},ttl=3600,created=now){
  const sk=new Uint8Array(32).fill(14),pubkey=hex(schnorr.getPublicKey(sk));
  const tags=[["t","bsx"],["expiration",String(created+ttl)]];
  const digest=sha256(new TextEncoder().encode(JSON.stringify([0,pubkey,created,4859,tags,content])));
  return {id:hex(digest),kind:4859,created_at:created,pubkey,tags,content,sig:hex(schnorr.sign(digest,sk))};
}
test("EVM lock notices must match the negotiated SMSG version, including saved legacy bids",()=>{
  const time=Math.floor(Date.now()/1000);
  const io={live:()=>true};
  for(const bidProtocol of [undefined,1,2]){
    const state={route:"nostr-peer",stage:"owner locked",arc:{deadline:time+1800},
      approved:{kind:7,protocol:2,bidProtocol}};
    const [ok,wrong]=bidProtocol===2?[fixture.v23,fixture.v22]:[fixture.v22,fixture.v23];
    validateNotice(state,event(ok,3600,time),ok.id,io);
    assert.throws(()=>validateNotice(state,event(wrong,3600,time),wrong.id,io));
    assert.throws(()=>validateNotice(state,event(ok,3600,time),wrong.id,io));
  }
});
test("fork 2.3 and 2.2 inner identity, proof of work, expiry and header binding",async()=>{
  for(const entry of [fixture.v23,fixture.v22]){
    const e=event(entry),m=await openEvent(e,key,now,work);
    assert.equal(m.signer,fixture.maker);
    assert.equal(m.id,entry.id);
    assert.equal(!!m.headerSigned,entry===fixture.v23);
    await assert.rejects(openEvent(e,key,now+3600));
    await assert.rejects(openEvent(e,new Uint8Array(32).fill(7),now));
    const bytes=Buffer.from(entry.content,"base64");
    bytes[0]^=1;
    await assert.rejects(openEvent(event({content:bytes.toString("base64")}),key,now,work));
    if(m.headerSigned){
      bytes.writeUInt32LE(7200,19);
      await assert.rejects(openEvent(event({content:bytes.toString("base64")},7200),key,now));
    }
  }
});
test("fresh signed listing required, revocation wins regardless of replay order",async()=>{
  const o=event(fixture.offer),r=event(fixture.revoke),w=event(fixture.wrong);
  const active=(events,t=now)=>activeListing(events,fixture.offer.id,fixture.maker,t);
  assert.equal(await active([o,o,w]),true);
  for(const events of [[],[r,o],[o,r,o]])assert.equal(await active(events),false);
  assert.equal(await active([o],now+1800),false);
  const s={offer:fixture.offer.id,approved:{maker:fixture.maker,expires:Date.now()/1000+600}};
  await assert.rejects(checkListing(s,async m=>({...m,id:"changed",active:true})));
});
test("stock XBT reporting v9 uses a common bid format without changing signed sessions",async()=>{
  for(const [kind,other,version] of [[5,"BTC",9],[5,"LTC",9],[5,"XMR",9],[7,"ETH",2],[7,"USDC",2]]){
    for(const [pay,get] of [[other,"XBT"],["XBT",other]]){
      const terms={kind,protocol:9,pay,get};
      assert.equal(await negotiate(terms,{bound:false}),version-1);
      assert.equal(await negotiate(terms,{bound:true,headerSigned:true}),version);
      assert.equal(await negotiate({...terms,protocol:10},{bound:false}),version);
      const pinned={...terms,bidProtocol:version};
      assert.equal(negotiated(pinned,{bound:false}),false);
      assert.equal(negotiated(pinned,{bound:true,headerSigned:false}),false);
      assert.equal(negotiated(pinned,{bound:true,headerSigned:true}),true);
    }
  }
  assert.equal(await negotiate({kind:5,protocol:9,get:"BTC",pay:"LTC"},{bound:false}),9);
  const expired=progress({stage:"awaiting maker",pay:"BTC",asset:"XBT",expires:101},102000);
  assert.equal(expired.title,"Bid expired");
  assert.equal(expired.complete,true);
});
test("no downgrade on unsigned tags, old approvals retain their own wire version",async()=>{
  for(const [kind,protocol] of [[1,6],[5,9],[7,2]]){
    const a={kind,protocol};
    assert.equal(threshold(kind),protocol);
    assert.equal(await negotiate(a,{bound:false}),protocol);
    assert.equal(bidVersion(a),protocol-1);
    assert.equal(negotiated({...a,bidProtocol:protocol},{bound:true}),false);
    assert.throws(()=>bidVersion({...a,bidProtocol:protocol+1}));
  }
});
test("fee and script status limits",()=>{
  assert(validStatus(null)&&validStatus("ab".repeat(32)));
  for(const x of [undefined,0,"","X".repeat(64)])assert(!validStatus(x));
  assert.equal(boundedRate(0,0),1000);
  assert.equal(boundedRate(0.00001,0.00002),2000);
  for(const x of [-1,Infinity,NaN,null,0.0011])assert.throws(()=>boundedRate(x,0));
});
test("pending send deducted once, without counting immature or disappeared inputs",async()=>{
  const rows=[1,2,3].map((vout,i)=>({txid:"aa".repeat(32),vout,amount:"750",height:i,matures:i===2?500:0}));
  const store={get:async keys=>Object.fromEntries(keys.map(k=>[k,true]))};
  const wallet={rows,amount:"1000",height:250};
  assert.equal((await availableBalance("BTC",wallet,store)).amount,"250");
  assert.equal((await availableBalance("BTC",{...wallet,rows:rows.slice(2)},store)).amount,"1000");
});
test("Litecoin HogEx has a stripped txid and cannot cross into BTC or XBT",async()=>{
  const base="01"+"11".repeat(32)+"0000000000ffffffff01e8030000000000000151";
  const raw="020000000008"+base+"0000000000";
  const {id}=transaction(unhex("02000000"+base+"00000000"));
  assert.equal(transaction(unhex(raw),false,"LTC").id,id);
  await parseTransaction(raw,id,"LTC");
  for(const coin of ["BTC","XBT","LTC"]){
    const bad=coin==="LTC"?raw.slice(0,-10)+"0100000000":raw;
    assert.throws(()=>transaction(unhex(bad),false,coin));
    await assert.rejects(parseTransaction(bad,id,coin));
  }
});

import {connect,defaults} from "../extension/browser-net/transport.mjs";
import {genesis} from "../extension/browser-net/headers.mjs";
import {findPayerOutput} from "../extension/operator-evm-flow.mjs";
import {scriptFor} from "../extension/joint-payment.mjs";
import {secp256k1 as ec} from "../extension/crypto-lib.js";
test("Electrum errors may reuse a bounded quote only on the same live tip and endpoint",async t=>{
  const real=globalThis.WebSocket,clock=Date.now;
  t.after(()=>{globalThis.WebSocket=real;Date.now=clock});
  let tick=1700000000,err=false,height=42,socket;
  Date.now=()=>tick*1000;
  const head=Buffer.alloc(80);
  head.writeUInt32LE(tick,68);
  const url="wss://fixture.invalid/";
  globalThis.WebSocket=class {
    constructor(){socket=this;this.readyState=1;queueMicrotask(()=>this.onopen())}
    close(){this.readyState=3}
    send(wire){
      const {method,id}=JSON.parse(wire);
      const result={"server.version":["fixture","1.4"],"server.features":{genesis_hash:genesis.LTC},
        "blockchain.headers.subscribe":{height,hex:head.toString("hex")},
        "blockchain.estimatefee":0.000021,"blockchain.relayfee":0.00001,
        "blockchain.scripthash.subscribe":null}[method];
      const reply=err&&method==="blockchain.estimatefee"?{id,error:{code:-1}}:{id,result};
      queueMicrotask(()=>this.onmessage({data:JSON.stringify(reply)}));
    }
  };
  let net=await connect("LTC",url);
  assert.equal(await net.status("ab".repeat(32)),null);
  assert.equal(await net.rate(),2100);err=true;
  assert.equal(await net.rate(),2100);net.close();
  net=await connect("LTC","wss://other.invalid/");
  await assert.rejects(net.rate());net.close();
  tick+=61;net=await connect("LTC",url);
  await assert.rejects(net.rate());err=false;await net.rate();net.close();
  err=true;head[0]=2;net=await connect("LTC",url);
  await assert.rejects(net.rate());
  socket.onmessage({data:JSON.stringify({method:"blockchain.scripthash.subscribe",params:["ab".repeat(32),false]})});
  assert.equal(socket.readyState,3);
  height=-2;await assert.rejects(connect("LTC",url));
});
test("recompute both txid and index before pinning, reject missing, unreadable or ambiguous candidate history",async t=>{
  const saved=globalThis.chrome;
  // servers.js supplies this global in the worker and popup.
  globalThis.defaults=defaults;
  t.after(()=>{delete globalThis.defaults});
  globalThis.chrome={storage:{local:{get:async()=>({})}}};
  t.after(()=>{globalThis.chrome=saved});
  const key=ec.getPublicKey(new Uint8Array(32).fill(9)),script=scriptFor(key);
  const s={approved:{get:"XBT",receive:"25000"},joint:hex(key)};
  const other="e8030000000000000151",payment="a86100000000000016"+script;
  function tx(order){
    const raw="0200000001"+"11".repeat(32)+"0000000000ffffffff02"+order+"00000000";
    return {raw,txid:transaction(unhex(raw)).id,height:999};
  }
  let rows=[tx(payment+other)],missing=false;
  const io={live:()=>true,native:async m=>m.op==="swap-history"?{rows}:missing?{error:true}:rows[0]};
  const first=await findPayerOutput(s,io);
  assert.equal(first.index,0);
  rows=[tx(other+payment)];
  const next=await findPayerOutput(s,io);
  assert.equal(next.index,1);assert.notEqual(first.txid,next.txid);
  await assert.rejects(findPayerOutput(s,io,first.txid));
  missing=true;await assert.rejects(findPayerOutput(s,io));
  missing=false;rows.push(tx(payment+payment));
  await assert.rejects(findPayerOutput(s,io));
  rows=[];await assert.rejects(findPayerOutput(s,io));
  s.funding={txid:first.txid,vout:0};
  await assert.rejects(findPayerOutput(s,io,next.txid));
});

test("0.19.7 short Nostr offers expire with the signed offer, legacy tags still work",async()=>{
  const active=(ttl,t=now)=>activeListing([event(fixture.offer,ttl)],fixture.offer.id,fixture.maker,t);
  assert.equal(await active(1800),true);
  assert.equal(await active(3600),true);
  assert.equal(await active(1800,now+1800),false);
  for(const bad of [1799,1801,3601])assert.equal(await active(bad),false);
  await assert.rejects(openEvent(event(fixture.revoke,1800),key,now));
  await assert.rejects(openEvent(event(fixture.v23,1800),key,now));
});
test("unknown transports do not substitute for a direct Nostr route",async()=>{
  const {hasDirectNostr}=await import("../extension/peer.mjs");
  const ok=s=>hasDirectNostr(new TextEncoder().encode(s));
  assert.equal(ok("newnet,b.other,nostr"),true);
  for(const bad of ["newnet","b.nostr","nostr,b.nostr","nostr,nostr","x".repeat(251)+",nostr"])
    assert.equal(ok(bad),false);
});
test("EVM/XMR funding windows preserve previously signed locks",async()=>{
  const {xmrFundingDeadline:deadline}=await import("../extension/operator-xmr-evm.mjs");
  assert.equal(deadline(now,14400,false),now+5558);
  assert.equal(deadline(now,14400,true),now+7200);
  assert.equal(deadline(now,28800,true),now+10800);
  assert.equal(deadline(now,14400,false,now+4375),now+4375);
  assert.throws(()=>deadline(now,14400,false,now+7201));
  assert.throws(()=>deadline(now,14400,false,now+1800));
});

test("0.19.7 fork SMSG 2.3 short offer with an additional network",async()=>{
  const {default:stock}=await import("./fork197.json",{with:{type:"json"}});
  const {verifyOfferEvent}=await import("../extension/peer.mjs");
  const listing={id:stock.offer.id,pay:"BTC",get:"XBT",send:"31000",receive:"10000000",
    minimum:"10000000",variable:false,flexible:false,unit:2,lock:28800,kind:5,protocol:9,expires:now+1800};
  const e=event(stock.offer,1800);
  assert.equal(await verifyOfferEvent(listing,e,now),stock.maker);
  await assert.rejects(verifyOfferEvent(listing,e,now+1800));
});

// Captured from the fork on an isolated regtest relay. The fixture includes
// only a public offer. Re-sign the outer event at each candidate cutoff.
test("full-length offer prepared before signing retains the earlier cutoff",async()=>{
  const stock={"id":"000000006b2ada658312926071fa64dc93e315a9cdf886bcdca4834f","content":"X2/Iy3HOAAACAQBl2iprAAAAABAOAAB+upkSfVv3/Z7nBvFV+81TAsqh6zBZ8w4Fz+d8qtOamoW1AMp/yZS9EMALtsMXccRIHMa4JLya+XOSntXPPLeVhggnJ54nkcF+ws+3f4x6AvuQAAAAVqnRsXlPIQHpDf19ekwNtRVcoUXp/fpiyrgmbr1bwRZCFkpibB1OxJU60hMJ9x2Y3SQ3SIwoBWreTicGgr/FJNIjiJmQkUHNtZr6r6QhTLFo0oNeivWczHtpsVDkBxFLhh5H1cvDY07R7sHm8RplmYeIh6VSQRrbAHnxaGENYehYFvGz8A5vN/FavyFRFOfu","sent":1797970533};
  const t=stock.sent;
  for(const shift of [0,1,2,5]){
    const e=event(stock,3600-shift,t);
    const m=await openEvent(e,key,t);
    assert.equal(m.id,stock.id);
    assert.equal(await activeListing([e],stock.id,m.signer,t+3599-shift),true);
    assert.equal(await activeListing([e],stock.id,m.signer,t+3600-shift),false);
    await assert.rejects(openEvent(e,key,t+3600-shift));
  }
  for(const shift of [-1,6,60])await assert.rejects(openEvent(event(stock,3600-shift,t),key,t));
  await assert.rejects(openEvent(event(fixture.revoke,3599),key,now));
  await assert.rejects(openEvent(event(fixture.v23,3599),key,now));
});

test("recovery verifies the coordinator independently of Litecoin's fee output minimum",async()=>{
  const {pinnedKey,scriptFor,fundingCoordinator}=await import("../extension/joint-payment.mjs");
  const {coordinationScript}=await import("../extension/preflight.mjs");
  for(const coin of ["BTC","XBT","LTC"])
    assert.equal(scriptFor(pinnedKey(coin)),coordinationScript(coin));
  assert.throws(()=>pinnedKey("unknown"));
  assert.throws(()=>fundingCoordinator("LTC",546n*49n),/relay minimum/);
  assert.equal(fundingCoordinator("LTC",3000n*49n).amount,3000n);
});
