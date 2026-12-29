// Exercise the signing and submission journal boundaries with synthetic inputs.
// No private keys, remote RPC calls, or signed transactions are used.
import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";

const io=globalThis.lockFixture={};
const mocks={
  "./operator-peer.mjs":`export const armed=false,fundedUtxo=true,canApprove=()=>true,
    sendBy=()=>Math.floor(Date.now()/1000)+86400,checkMakerLock=()=>lockFixture.observe(),
    checkEmptySettlement=null,checkArcGas=null,usingKeys=null,fundingCutoff=sendBy;`,
  "./recovery.mjs":`export const operatorSession=(raw,id,s)=>lockFixture.session(s),verifyFundingBackup=()=>{};`,
  "./operator-evm.mjs":"export function checkSettlementFunds(){}",
  "./trusted-input.mjs":`export const checkUtxoDeposit=()=>({amount:2000000n}),
    feeBudget=()=>({debit:1100000n,coordinationFee:20000n,networkFee:1000n,feeScript:'aa'});`,
  "./joint-payment.mjs":`export const jointPayment=()=>({txid:lockFixture.id,raw:'00'}),scriptFor=()=>'ab',recoverJoint=null;`,
  "./transaction.mjs":"export const unhex=()=>new Uint8Array(33),hex=null,transaction=()=>({id:lockFixture.id});",
  "./engine.mjs":"export const walletScript=()=>'abcd';",
  "./preflight.mjs":`export const isUtxoChain=c=>c==='XBT',verifyPayment=()=>lockFixture.id,
    confirmationAllowance=null,verifySpend=null,verifyDeposit=null,verifyRecovery=null;`
};
const hooks=registerHooks({resolve(name,ctx,next){
  if(ctx.parentURL?.endsWith('/operator-settle.mjs')&&Object.hasOwn(mocks,name))
    return {shortCircuit:true,url:'data:text/javascript,'+encodeURIComponent(mocks[name])};
  return next(name,ctx);
}});
const {prepare,authorize,signedReview}=await import("../extension/operator-settle.mjs");
const hash=n=>"0x"+n.repeat(64);
const lock=hash("a"),offer="c".repeat(56);
const account={fingerprint:"test",keys:{XBT:[{branch:0,index:0,script:"abcd"}]}};
io.id="2".repeat(64);
Object.defineProperty(navigator,"locks",{configurable:true,value:{request:async(_,f)=>f()}});
globalThis.chrome={storage:{local:{get:async()=>({servers:{XBT:"fixture"}}),set:async()=>{}}}};
globalThis.paperclip={dispatch:async m=>{
  if(m.type==="xbt-funding")return {XBT:{height:100},observed:Date.now()};
  if(m.op==="coins")return {height:100,rate:1000,rows:[{height:10,txid:"1".repeat(64),vout:0,script:"abcd",amount:"2000000"}]};
  assert.equal(m.op,"swap-broadcast");
  assert.equal(io.saved.stage,"funding submitted");
  assert.equal(io.saved.makerProof.txid,lock);
  assert.equal(io.saved.makerProof.height,io.height);
  return {txid:io.id};
}};
for(const [asset,chain] of [["USDC",5042],["ETH",1]]){
  test(asset+" saves the fresh lock proof at automatic signing and before submission",async()=>{
    io.saved={offer,stage:"lock evidence",revision:1,route:"nostr-peer",lock,settlementAccount:{},
      approved:{offer,kind:7,network:"main",pay:"XBT",get:asset,depth:6,send:"1000000",receive:"5000000",destination:"target"},
      arc:{chain,claimer:"target",atoms:5000000}};
    io.session=s=>{
      if(s){s.revision++;io.saved=JSON.parse(JSON.stringify(s))}
      return structuredClone(io.saved);
    };
    io.height=101;
    const now=Math.floor(Date.now()/1000),deadline=now+18000;
    io.observe=()=>({coin:"XBT",asset,stage:1,remaining:18000,deadline,
      deadlines:[deadline],now,height:io.height,block:hash("b"),lockHeight:100,lockBlock:hash("d")});
    const review=await prepare(null,offer,account);
    assert.equal(io.saved.makerProof,undefined);
    assert.equal(review.plan.makerProof,undefined);
    io.height++;
    await authorize(null,account,review,()=>true,null,"auto");
    assert.equal(io.saved.stage,"funding signed");
    assert.equal(io.saved.makerProof.height,102);
    const signed=await signedReview(null,offer);
    io.height++;
    await authorize(null,account,signed,()=>true,{},"auto");
    assert.equal(io.saved.makerProof.lockHeight,100);
    assert.equal(io.saved.makerProof.height,103);
  });
}
test.after(()=>hooks.deregister());
