import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {sha256} from "../extension/crypto-lib.js";
import {hex,unhex,transaction,concat} from "../extension/transaction.mjs";
import {swapIndicator,inactiveBid,confirmationTarget} from "../extension/operator-progress.mjs";

// Exercise the alarm poll with synthetic signed-journal metadata and network
// reads. Leave transaction parsing, prevout matching and Merkle checks intact.
const io=globalThis.conflictTest={};
const sources={
  "./recovery.mjs":"export const operatorSession=(raw,id,s)=>conflictTest.session(s),verifyOperatorBackup=null",
  "./operator-xmr.mjs":"export const verifyContract=()=>conflictTest.contract",
  "./operator-xmr-utxo.mjs":"export const xmrUtxoRate=()=>1000,xmrFundingInputs=f=>f.inputs??[f],xmrFundingSize=null",
  "./operator-xmr-auto.mjs":"export const moneroRow=s=>conflictTest.row(s),advanceMonero=()=>conflictTest.advance()"
};
const hooks=registerHooks({resolve(name,ctx,next){
  if(/\/operator-(poll|xmr-steps)\.mjs$/.test(ctx.parentURL)&&Object.hasOwn(sources,name))
    return {shortCircuit:true,url:"data:text/javascript,"+encodeURIComponent(sources[name])};
  return next(name,ctx);
}});
test.after(()=>hooks.deregister());
const {pollSwap,canPoll}=await import("../extension/operator-poll.mjs");
const {moneroSummary}=await import("../extension/operator-xmr.mjs");
globalThis.chrome={storage:{local:{get:async k=>k==="servers"?{servers:{BTC:"test",LTC:"test",XBT:"test"}}:{}}}};
const digest=b=>sha256(sha256(b));
const script="0014"+"11".repeat(20),target="0020"+"22".repeat(32);
const point=n=>({txid:"33".repeat(32),vout:n,script});
function wire(inputs,dest){
  const raw="020000000"+inputs.length+inputs.map(n=>"33".repeat(32)+"0"+n+"00000000ffffffff").join("")+
    "01e803000000000000"+(dest.length/2).toString(16)+dest+"00000000";
  return {raw,txid:transaction(unhex(raw)).id};
}
function setup(pay,opts={}){
  const inputs=opts.single?[1]:[0,1];
  const lock=wire(inputs,target),other=wire([opts.vout??1],opts.sameScript?target:script);
  const bid="44".repeat(28),offer="55".repeat(28),deadline=Math.floor(Date.now()/1000)-60;
  const approved={pay,get:"XMR",kind:5,unit:2,offer,bid,taker:"local",send:"26589776",receive:"112233",
    minimum:"112233",variable:false,flexible:false,lock:28800};
  const s={approved,offer,deadline,local:"local",revision:7,acceptedAt:deadline-500,firstHeight:20,
    network:"main-v1-2",xmrVersion:1,pending:false,route:"nostr-peer",messages:[{id:bid,sent:deadline-600}],
    funding:opts.single?point(1):{inputs:inputs.map(point)},lock:lock.txid,
    stage:"chain lock pending",receipt:"Submission uncertain",resumeApproval:{id:"old"},
    chainTx:{lock:{...lock,plan:{destination:target},state:"uncertain"}}};
  io.contract={payloads:["reply"],plan:{chain:pay,lock:{txid:lock.txid,vout:0,script:target}}};
  io.saved=null;
  io.session=next=>next?(io.saved=next):structuredClone(io.saved??s);
  io.row=moneroSummary;
  io.advance=()=>{throw Error("input unavailable")};
  const header=new Uint8Array(pay==="XBT"?164:80),sibling="aa".repeat(32);
  header.set(digest(concat(unhex(sibling),unhex(other.txid).reverse())),36);
  const n={chain:pay,raw:other.raw,at:105,height:110,pos:1,branch:[sibling],hash:"bb".repeat(32),
    origin:hex(header),block:hex(digest(header).reverse()),headerVerified:true};
  const history=[{txid:point(1).txid,height:80},{txid:other.txid,height:105}],contract=[];
  globalThis.paperclip={dispatch:async m=>{
    if(m.op==="swap-history")return {rows:m.script===target?contract:history};
    if(m.op==="previous")return {raw:other.raw};
    assert.deepEqual(m,{type:"maker-refund",coin:pay,txid:other.txid,height:105});
    if(opts.stale)s.revision++;
    return {observed:Date.now(),[pay]:n};
  }};
  const poll=()=>pollSwap(new Uint8Array(32),{...moneroSummary(s),autoUntil:opts.active?Date.now()+60000:undefined},()=>true,true);
  return {poll,s,n,history,contract,other};
}
for(const coin of ["XBT","BTC","LTC"])for(const active of [true,false]){
  test(coin+" to XMR closes on a proven conflicting input "+(active?"during monitoring":"after grant expiry"),async()=>{
    const {s,poll,other}=setup(coin,{active,single:!active});
    assert.equal(canPoll(moneroSummary(s)),false);
    const {row,checked}=await poll();
    assert.ok(checked);
    assert.equal(io.saved.fundingConflict.depth,6);
    assert.equal(io.saved.fundingConflict.vout,1);
    assert.equal(io.saved.resumeApproval,false);
    assert.deepEqual(io.saved.chainTx,s.chainTx);
    assert.equal(row.conflictTxid,other.txid);
    assert.equal(inactiveBid(row),"Funding window closed");
    assert.equal(canPoll(row,true),false);
    assert.equal(confirmationTarget(row),undefined);
    assert.deepEqual(swapIndicator([row],true),{active:0,attention:false});
  });
}
test("missing, stale or ambiguous evidence never retires a signed lock",async()=>{
  for(const opts of [{vout:2},{sameScript:true},{stale:true}]){
    await setup("XBT",opts).poll().catch(()=>{});
    assert.equal(io.saved,null);
  }
  for(const edit of [
    ({n})=>n.height--,({n})=>n.headerVerified=false,({n})=>n.branch=["ff".repeat(32)],
    ({history})=>history.pop(),({history})=>history[1].height=0,
    ({contract,s})=>contract.push({txid:s.lock,height:0}),({history,s})=>history.push({txid:s.lock,height:100}),
    ({s})=>s.lockObserved=true,({s})=>s.lockDepth=1,({s})=>s.payment={},({s})=>s.imported=true,
    ({s})=>s.chainTx.lock.state="acknowledged",({s})=>s.funding.inputs[1].vout=2,
    ({s})=>s.deadline+=3600,({s})=>s.xmrTxid="aa".repeat(32),({s})=>s.chainTx.claim={}
  ]){
    const env=setup("XBT");
    edit(env);
    await env.poll().catch(()=>{});
    assert.equal(io.saved,null,String(edit));
  }
});
