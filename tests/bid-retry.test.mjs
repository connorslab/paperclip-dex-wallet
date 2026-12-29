import assert from "node:assert/strict";
import stock from "./fork196.json" with {type:"json"};
import variable from "./variable-offer.json" with {type:"json"};
import {registerHooks} from "node:module";
import test from "node:test";
import {schnorr,sha256} from "../extension/crypto-lib.js";
import {hex} from "../extension/transaction.mjs";
import {reviewMarket} from "../extension/trusted-input.mjs";

// Exercise real offer verification and bid construction with a disposable
// in-memory journal. No connection to a relay, funding wallet or chain.
const hooks=registerHooks({resolve(name,ctx,next){
  if(name==="./recovery.mjs"&&ctx.parentURL?.endsWith("/operator-peer.mjs"))
    return {url:"data:text/javascript,"+encodeURIComponent("export const operatorSession=(...args)=>globalThis.journal(...args),operatorOffers=()=>[],readOperators=()=>[]"),shortCircuit:true};
  return next(name,ctx);
}});
const {openBidDraft,draftBid,retryableBid}=await import("../extension/operator-peer.mjs");
hooks.deregister();

function event({content},created_at){
  const sk=new Uint8Array(32).fill(14),pubkey=hex(schnorr.getPublicKey(sk));
  const tags=[["t","bsx"],["expiration",String(created_at+3600)]];
  const digest=sha256(new TextEncoder().encode(JSON.stringify([0,pubkey,created_at,4859,tags,content])));
  return {id:hex(digest),kind:4859,created_at,pubkey,tags,content,sig:hex(schnorr.sign(digest,sk))};
}
for(const [ad,terms] of [
  [stock.offer,{pay:"BTC",get:"XBT",send:"31000",receive:"10000000",minimum:"10000000",variable:false,lock:28800}],
  [variable,{pay:"XBT",get:"LTC",send:"4900000",receive:"5000000",minimum:"100000",variable:true,lock:43200}]
])test(terms.pay+" retry after the bid expires on a live offer",async t=>{
  const start=ad.sent??1700000000;
  let now=start,stored=null;
  t.mock.method(Date,"now",()=>now*1000);
  const grants={unrelated:{until:Date.now()+3600000,mode:"completion"}};
  const session={lockGrants:grants};
  globalThis.chrome={storage:{session:{get:async()=>structuredClone(session),set:async patch=>Object.assign(session,patch)}}};
  Object.defineProperty(navigator,"locks",{configurable:true,value:{request:async(_,fn)=>fn()}});
  globalThis.journal=async(_,id,s)=>{
    assert.equal(id,ad.id);
    if(s){
      assert.equal(s.revision,stored?.revision??0);
      ++s.revision;stored=structuredClone(s);
    }
    return structuredClone(stored);
  };
  const raw=crypto.getRandomValues(new Uint8Array(32)),e=event(ad,start);
  const offer={...terms,id:ad.id,kind:5,unit:2,protocol:9,flexible:false,expires:start+(terms.variable?3600:1800)};
  const request=()=>({offer,expires:Date.now()+60000,requested:terms.variable&&now===start?"100001":offer.minimum});
  async function open(){
    const p=request();
    return openBidDraft(raw,p,e,(await reviewMarket(p,e)).fill);
  }
  const first=await open();
  assert.ok(first.approvals);
  Object.assign(stored,{route:"nostr-peer",receipt:"Relay acknowledged",stage:"awaiting maker"});
  const {messages,approved,deadline}=stored;
  const id=hex(sha256(new TextEncoder().encode(JSON.stringify([ad.id,messages[1].id,approved,null,deadline]))));
  grants[id]={mode:"completion",until:(deadline+200000)*1000,relay:{event:first.event}};
  stored.resumeApproval={id,...grants[id]};
  now=deadline-1;
  assert.equal((await open()).bid,first.bid);
  await assert.rejects(draftBid(raw,request(),e,stored.revision));
  now=deadline;
  assert.ok(retryableBid(stored));
  for(const change of [{historyOnly:true},{imported:true},{stage:"awaiting claim"},{stage:"refund reply"},
    {route:"private-peer"},{receipt:"Submission uncertain"},{messages:[...messages,{}]},{btcLock:{}},{lock:"lock"},
    {funding:{}},{fundingProof:{}},{pendingTx:{}},{settlementAccount:{}},{makerProof:{}},{settlement:{}},
    {resumeApproval:{fundingStarted:true}},{resumeApproval:{wire:{}}},{approved:{...approved,get:"USDC",kind:7}},
    {approved:{...approved,expires:now+119}},{outbox:{...stored.outbox,created_at:now}}])
    assert.equal(retryableBid({...stored,...change}),false);
  await assert.rejects(draftBid(raw,request(),e,stored.revision+1));
  await assert.rejects(draftBid(raw,request(),{...e,sig:"00".repeat(64)},stored.revision));
  assert.equal(stored.stage,"awaiting maker");
  const fresh=await open();
  assert.equal(fresh.stage,"draft");
  assert.equal(fresh.expires,now+600);
  assert.equal(fresh.receive,request().requested);
  assert.equal(BigInt(first.send)-BigInt(fresh.send),terms.variable?1n:0n);
  assert.equal(fresh.approvals,true);
  assert.notEqual(fresh.bid,first.bid);
  assert.notEqual(fresh.event,first.event);
  assert.notEqual(stored.approved.taker,approved.taker);
  assert.equal(stored.resumeApproval,undefined);
  assert.equal(stored.route,undefined);
  assert.deepEqual(Object.keys(session.lockGrants),["unrelated"]);
  assert.equal((await open()).bid,fresh.bid);
  assert.equal(stored.revision,2);
});
