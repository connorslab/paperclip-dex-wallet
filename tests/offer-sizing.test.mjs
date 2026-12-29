import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {coordination} from "../extension/preflight.mjs";
import {fillAmount} from "../extension/peer.mjs";
import {evmOfferFill} from "../extension/operator-capability.mjs";
import {moneroFill} from "../extension/monero-negotiation.mjs";

const src=["calc","offer"].map(n=>readFileSync(new URL("../extension/"+n+".js",import.meta.url),"utf8")).join("\n");
const {tradeBounds,minimumPayment,coin,checkOffer,paymentFor,receiveForBudget,evm}=
  runInNewContext(src+"\n({tradeBounds,minimumPayment,coin,checkOffer,paymentFor,receiveForBudget,evm})");
const amounts={BTC:200000n,XBT:4000000n,LTC:6000000n,XMR:5000000000n,ETH:2000000n,USDC:500000000n};
function offer(pay,get,send=amounts[pay],full=amounts[get]){
  const account=evm(pay)||evm(get);
  return {id:"12".repeat(28),pay,get,send:String(send),receive:String(full),minimum:String(full/4n),
    kind:account?7:5,protocol:account?2:9,unit:2,lock:86400,expires:12000,variable:true,flexible:false};
}
const budget=(o,n)=>coin(n+(n+48n)/49n,o.pay);
test("a slow toolbar does not hold the DEX reply or permit a second review",async()=>{
  const code=readFileSync(new URL("../extension/worker.js",import.meta.url),"utf8");
  const extract=name=>code.slice(code.indexOf(name),code.indexOf("\n}",code.indexOf(name))+2);
  const saved={};
  let launches=0,blocked=false;
  const handle=runInNewContext([src,"let busy=false;",extract("async function reviewPopup("),
    extract("async function existingReview("),extract("function smartRequest("),extract("function handleDex("),"handleDex"].join("\n"),{
    chrome:{storage:{session:{get:async()=>saved,set:async v=>Object.assign(saved,v)}},
      tabs:{query:async()=>[{id:1}]},action:{openPopup:()=>{launches++;return new Promise(()=>{})}}},
    navigator:{locks:{request:(_,opts,fn)=>fn(blocked?null:{})}}
  });
  const o={...offer("XMR","XBT"),expires:Math.floor(Date.now()/1000)+900};
  const legs=[o,{...o,id:"34".repeat(28)}].map(offer=>({offer,requested:offer.receive,event:{}}));
  const send=(request={type:"smart-buy",legs})=>new Promise(resolve=>handle(request,
    {tab:{id:1,windowId:4},origin:"https://dex.paperclip-xbt.xyz"},resolve));
  blocked=true;
  assert.equal((await send({type:"challenge"})).reason,"pending");
  await new Promise(done=>setImmediate(done));
  assert.equal((await send()).reason,"pending");
  assert.equal(launches,0);
  await new Promise(done=>setImmediate(done));
  blocked=false;
  assert.equal((await send()).ok,true);
  assert.equal(saved.pending.offer.id,o.id);
  assert.equal(saved.pending.legs.length,2);
  await new Promise(done=>setImmediate(done));
  assert.equal((await send()).reason,"pending");
  assert.equal(launches,1);
});
test("smallest paying fills match the actual fee output rule, including one atom under",()=>{
  for(const [asset,floor] of [["BTC",26706n],["XBT",26706n],["LTC",146952n]]){
    assert.equal(minimumPayment(asset),floor);
    assert.throws(()=>coordination(asset,floor-1n));
    assert.equal(coordination(asset,floor).amount,(floor+48n)/49n);
    const o=offer(asset,"XMR",floor*2n,5000000003n);
    const {low,outside}=tradeBounds(o);
    assert.equal(outside,false);
    assert.equal(paymentFor(o,low),floor);
    assert.equal(paymentFor(o,low-1n),floor-1n);
    assert.throws(()=>receiveForBudget(o,budget(o,floor-1n)));
    assert.ok(BigInt(receiveForBudget(o,budget(o,floor)))>=low);
    assert.equal(tradeBounds({...o,send:String(floor-1n)}).outside,true);
  }
});
test("all 28 settlement directions respect the selected amount and spending limit",()=>{
  let count=0;
  for(const pay in amounts)for(const get in amounts){
    if(pay===get||evm(pay)&&evm(get))continue;
    const o=checkOffer(offer(pay,get),11000);
    const {low,high,full,payment,outside}=tradeBounds(o);
    assert.equal(outside,false);
    assert.throws(()=>receiveForBudget(o,budget(o,paymentFor(o,low)-1n)));
    for(const n of [low,full/2n,high]){
      const send=paymentFor(o,n);
      const selected=receiveForBudget(o,budget(o,send));
      assert.equal(selected,String(n));
      const actual=[pay,get].includes("XMR")?moneroFill(o,selected).send:
        evm(get)||evm(pay)?evmOfferFill(o,selected).send:
        fillAmount(full,payment,BigInt(o.minimum),true,n);
      assert.equal(BigInt(actual),send);
    }
    const fixed={...o,variable:false,minimum:o.receive};
    assert.throws(()=>receiveForBudget(fixed,budget(o,payment-1n)));
    assert.equal(receiveForBudget(fixed,budget(o,payment)),o.receive);
    count++;
  }
  assert.equal(count,28);
});
test("both EVM caps apply in both directions without truncating full-only orders",()=>{
  for(const [asset,cap] of [["USDC",1500000000000n],["ETH",1000000000n]]){
    for(const o of [offer(asset,"BTC",cap*2n),offer("BTC",asset,200000n,cap*2n)]){
      assert.equal(tradeBounds(o).high,BigInt(o.receive)/2n);
      assert.equal(receiveForBudget(o,budget(o,BigInt(o.send))),String(BigInt(o.receive)/2n));
      assert.equal(tradeBounds({...o,variable:false,minimum:o.receive}).outside,true);
    }
  }
});
test("offer handoff pins the displayed amount, including empty legacy forms and resets",async()=>{
  const worker=readFileSync(new URL("../extension/worker.js",import.meta.url),"utf8");
  const handler=worker.slice(worker.indexOf("function handleDex("),worker.indexOf("\n}",worker.indexOf("function handleDex("))+2);
  async function review(o,requested,amount){
    let saved=null,reads=0,opened=0;
    const handle=runInNewContext(src+"\nlet busy=false;\n"+handler+"\nhandleDex",{
      chrome:{storage:{session:{set:async data=>{saved=data.pending;}}},
        tabs:{sendMessage:async()=>{reads++;return {pay:o.pay,get:o.get,amount}}}},
      navigator:{locks:{request:(_,options,fn)=>fn({})}},existingReview:async()=>false,
      reviewPopup:async()=>{opened++},refreshBadge:async()=>{}
    });
    const msg={type:"offer",offer:{...o,expires:Math.floor(Date.now()/1000)+1800},event:{}};
    if(requested!==undefined)msg.requested=requested;
    const reply=await new Promise(resolve=>handle(msg,{tab:{id:7},origin:"https://dex.paperclip-xbt.xyz"},resolve));
    assert.equal(opened,reply.ok?1:0);
    assert.equal(reads,requested===undefined?1:0);
    return saved;
  }
  for(const pay in amounts)for(const get in amounts){
    if(pay===get||evm(pay)&&evm(get))continue;
    const o=offer(pay,get);
    const low=String(tradeBounds(o).low);
    assert.equal((await review(o,undefined,"")).requested,low);
    assert.equal((await review(o,low,"100")).requested,low);
    assert.equal((await review(o,o.receive,"")).requested,o.receive);
    assert.equal(await review(o,String(BigInt(o.receive)+1n),""),null);
    const tooSmall=await review(o,undefined,".00000001");
    assert.equal(tooSmall.invalidBudget,true);
    assert.equal(tooSmall.requested,undefined);
  }
});
