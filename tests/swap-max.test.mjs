import test from "node:test";
import assert from "node:assert/strict";
import {maxEstimate,utxoBudgets,moneroBudgets,evmBudgets,connectedBalance,moneroAds} from "../extension/swap-max.mjs";
import {feePreview} from "../extension/operator-fees.mjs";
import {payerFunding} from "../extension/operator-evm-gas.mjs";
import {canResizeMoneroDraft} from "../extension/operator-xmr.mjs";
import {checkedUnusedFunding} from "../extension/operator-xmr-auto.mjs";
import {reservedInputs} from "../extension/smart-buy.mjs";
import ads from "./xmr-lock-ads.json" with {type:"json"};
const coins=["BTC","XBT","LTC","XMR","ETH","USDC"];
const script="0014"+"01".repeat(20);
const tx=(vout,amount="100000000",height=95)=>({height,amount,txid:"a".repeat(64),vout,script});
function setup(snapshot){
  const walletView={scanId:"view",account:{keys:Object.fromEntries(coins.map(c=>[c,[[{script}]]]))}};
  const data={walletView,xmrSync:{id:"view",checked:Date.now(),result:{amount:"1000000000000",locked:"900000000000"}},
    viewUntil:Date.now()+60000,lockGrants:{}};
  const local={},inventory={rate:1000,height:100,rows:[tx(0),tx(1)]};
  globalThis.defaults=Object.fromEntries(coins.map(c=>[c,"test"]));
  globalThis.chrome={storage:{session:{get:async()=>structuredClone(data)},local:{get:async()=>local}},
    scripting:{executeScript:async({func,args,target,world})=>{
      assert.equal(target.tabId,7);
      assert.equal(world,"MAIN");
      if(func===moneroAds){
        assert.ok(["BTC","XBT","LTC"].includes(args[0]));
        return [{result:snapshot??{asof:Math.floor(Date.now()/1000),rows:[]}}];
      }
      assert.equal(func,connectedBalance);
      assert.ok(["ETH","USDC"].includes(args[0]));
      return [{result:"2000000000000000000"}];
    }}};
  globalThis.paperclip={dispatch:async m=>{
    if(m.type==="wallet"){
      assert.equal(m.op,"coins");
      assert.deepEqual(m.scripts,[script]);
      return inventory;
    }
    assert.ok(["arc-read","eth-read"].includes(m.type));
    const values={eth_chainId:m.type==="arc-read"?"0x13b2":"0x1",eth_gasPrice:"0x3e8",
      eth_maxPriorityFeePerGas:"0x64",eth_feeHistory:{baseFeePerGas:["0x384","0x384"]}};
    assert.ok(Object.hasOwn(values,m.method));
    return {result:values[m.method]};
  }};
  return {data,inventory,local};
}
test("Max estimates all 28 trading directions and rejects unsupported combinations",async()=>{
  setup();
  let n=0;
  for(const pay of coins)for(const get of coins){
    const q=await maxEstimate(pay,get,7);
    if(pay===get||[pay,get].every(a=>["ETH","USDC"].includes(a))){
      assert.equal(q.error,"pair");
      continue;
    }
    n++;
    assert.deepEqual(Object.keys(q),["amounts"]);
    assert.equal(q.amounts.length,15);
    assert.ok(BigInt(q.amounts[1])>0n&&BigInt(q.amounts[1])<BigInt(q.amounts[0]));
  }
  assert.equal(n,28);
});
test("UTXO Max excludes young, immature, frozen, spent and both approved grant formats",async()=>{
  const {data,inventory,local}=setup();
  inventory.rows=[tx(0),tx(1),tx(2,"10",96),tx(3,"10",0),{...tx(4),matures:101},tx(5),tx(6),tx(7),tx(8)];
  const id=n=>"a".repeat(64)+":"+n;
  local["sent-XBT-"+id(5)]=true;
  local["frozen-XBT-"+id(6)]=true;
  const until=Date.now()+10000;
  data.lockGrants={a:{until,outpoints:[id(7)]},b:{until,chain:{input:tx(8)}}};
  const q=await maxEstimate("XBT","BTC",7);
  assert.equal(q.amounts[0],String(200000000-172-69));
  assert.equal(q.amounts[2],"0");
  assert.equal((await maxEstimate("XBT","XMR",7)).amounts[0],String(200000000-184-68-546));
  inventory.rows=[tx(3,"9999",96)];
  assert.equal((await maxEstimate("XBT","BTC",7)).error,"empty");
  assert.equal(utxoBudgets({values:Array(35).fill(10000n),rate:1000},"BTC")[0],String(320000-172-31*69));
  assert.equal(utxoBudgets({values:[500n,1n],rate:1000},"LTC")[0],"328");
});
test("Max and Smart Buy reuse only verified, expired watch inputs, never a live or sent reservation",async()=>{
  for(const pay of ["XBT","BTC","LTC"]){
    const {data,inventory,local}=setup();
    const now=Date.now(),id="watch",lock="e".repeat(64),offer="f".repeat(56),bid="1".repeat(56);
    const input={inputs:inventory.rows};
    const chain={bid,offer,pay,get:"XMR",input,role:"leader"};
    const grant={id,mode:"completion",until:now+60000,chain};
    const state={fundingClosed:true,funding:input,offer,deadline:Math.floor(now/1000)-60,
      approved:{kind:5,bid,pay,get:"XMR"},inputsUnspentAt:now,route:"nostr-peer",
      stage:"chain lock pending",receipt:"Submission uncertain",lock,
      chainTx:{lock:{state:"uncertain",txid:lock}}};
    const unused=checkedUnusedFunding(state,grant);
    // Chromium sorts nested storage keys. The original journal retains
    // insertion order. Only key order may differ, never a value or array.
    const reordered=input.inputs.map(i=>Object.fromEntries(Object.entries(i).reverse()));
    const reloaded={...state,funding:{inputs:reordered}};
    assert.deepEqual(checkedUnusedFunding(reloaded,grant),unused);
    reordered[0].amount="1";
    assert.equal(checkedUnusedFunding(reloaded,grant),undefined);
    for(const change of [{fundingClosed:false},{imported:true},{lockObserved:true},{lockDepth:1},
      {inputsUnspentAt:now-300000},{inputsUnspentAt:now+1},{deadline:now},{funding:tx(4)},
      {receipt:"Lock seen"},{chainTx:{lock:{state:"acknowledged",txid:lock}}}]){
      assert.equal(checkedUnusedFunding({...state,...change},grant,now),undefined);
    }
    const before=await maxEstimate(pay,"XMR",7);
    data.lockGrants={watch:grant};
    assert.deepEqual(await maxEstimate(pay,"XMR",7),{error:"reserved"});
    const result={verified:true,unused};
    const last=data.lastSwapCheck={complete:true,locked:false,activity:{watch:result}};
    assert.deepEqual(await maxEstimate(pay,"XMR",7),before);
    assert.equal(reservedInputs(data.lockGrants,last).size,0);
    for(const update of [{verified:false},{unused:{...unused,bid:"new"}},{unused:{...unused,points:[]}},
      {unused:{...unused,at:now-300000}},{unused:{...unused,until:now}}]){
      last.activity.watch={...result,...update};
      assert.equal((await maxEstimate(pay,"XMR",7)).error,"reserved");
    }
    last.activity.watch=result;
    last.complete=false;
    assert.equal((await maxEstimate(pay,"XMR",7)).error,"reserved");
    last.complete=true;
    data.lockGrants.other={until:grant.until,outpoints:[unused.points[0]]};
    assert.equal((await maxEstimate(pay,"XMR",7)).amounts[1],"0");
    local["sent-"+pay+"-"+unused.points[1]]=lock;
    assert.equal((await maxEstimate(pay,"XMR",7)).error,"reserved");
  }
});
test("stale or unavailable Monero balances and active Monero spends are never reused",async()=>{
  const {data}=setup();
  const {walletView:v,xmrSync:s}=data;
  for(const bad of [{id:"old"},{external:true},{checked:0},{error:"offline"},{result:null}]){
    assert.equal(moneroBudgets({...s,...bad},v,{},Date.now()),undefined);
  }
  for(const amount of [10000000000n,3000000000000n]){
    s.result.amount=String(amount);
    const estimates=moneroBudgets(s,v,{},Date.now());
    for(const [i,gross] of estimates.entries()){
      const net=BigInt(gross)*98n/100n;
      const cap=net/20n<10000000000n*BigInt(i+1)?net/20n:10000000000n*BigInt(i+1);
      assert.ok(net+feePreview("XMR",String(net)).amount+cap<=amount);
    }
  }
  data.lockGrants.a={until:Date.now()+30000,chain:{pay:"XMR"}};
  assert.equal((await maxEstimate("XMR","LTC",7)).error,"sync");
});
test("ETH and Arc reserve gas separately per leg and round down to DEX atoms",()=>{
  for(const chain of [1,5042]){
    const m={chain,price:1000000000n,minimum:1000000000n,ceiling:2000000000n,gas:chain===1?145000n:180000n};
    const funds=5n*10n**18n+42n;
    const budget=evmBudgets(funds,m,"BTC");
    const {gas,rate}=payerFunding(m);
    assert.equal(BigInt(budget[0]),(funds-gas-21000n*rate)/10000000000n);
    assert.ok(BigInt(evmBudgets(funds,m,"XMR")[0])<BigInt(budget[0]));
    assert.equal(evmBudgets(10n,m,"XMR")[0],"0");
  }
});
test("a locked wallet or replaced login never answers with a budget",async()=>{
  const {data}=setup();
  const initial=paperclip.dispatch;
  paperclip.dispatch=async m=>{data.walletView.scanId="changed";return initial(m)};
  assert.equal((await maxEstimate("BTC","XBT",7)).error,"locked");
  data.viewUntil=0;
  for(const c of ["XMR","BTC","ETH"])assert.equal((await maxEstimate(c,"XBT",7)).error,"locked");
});
test("external read checks the selected account and chain twice and uses the lower pending balance",async()=>{
  const address="0x"+"ab".repeat(20);
  globalThis.document={hidden:false};
  globalThis.location={origin:"https://dex.paperclip-xbt.xyz",pathname:"/"};
  globalThis.evmWallet={receivingAddress:()=>address};
  globalThis.sessionStorage={getItem:()=>null};
  let changed=false,chain="0x13b2",checks=0;
  globalThis.top=globalThis.window={addEventListener(){},removeEventListener(){},dispatchEvent(){},
    ethereum:{request:async({method,params})=>{
      if(method==="eth_accounts")return [++checks===2&&changed?"wrong":address];
      if(method==="eth_chainId")return chain;
      assert.equal(method,"eth_getBalance");
      return params[1]==="pending"?"0x12":"0x19";
    }}};
  assert.equal(await connectedBalance("USDC"),"18");
  assert.equal(await connectedBalance("ETH"),undefined);
  changed=true;checks=0;
  assert.equal(await connectedBalance("USDC"),undefined);
});
// Synthetic signed Nostr advertisements, with no live maker or wallet data.
// Each quotes 3000 atoms/kVB on the paying chain and 6000 on the other side.
test("Max reserves signed Monero funding fees across all script chains, even on a split",async t=>{
  const asof=ads[0][1].created_at;
  t.mock.method(Date,"now",()=>asof*1000);
  for(const [offer,event] of ads){
    const {pay}=offer;
    const snapshot={asof,rows:[[offer,event]]};
    const {inventory}=setup(snapshot);
    inventory.rows=[tx(0,"11636019"),tx(1,"15498120")];
    inventory.rate=1559;
    const max=()=>maxEstimate(pay,"XMR",7);
    const result=await max();
    assert.equal(result.amounts[0],"27132837",pay);
    const net=BigInt(result.amounts[0])*98n/100n;
    assert.equal(net,26590180n);
    assert.equal(27134139n-net-feePreview(pay,String(net)).amount-756n,546n);
    assert.ok(BigInt(result.amounts[1])<=27134139n-2n*(552n+546n));
    assert.equal(result.amounts[2],"0");
    inventory.rate=4000;
    assert.equal((await max()).amounts[0],String(27134139-1008-546));
    inventory.rate=1559;
    snapshot.asof-=46;
    assert.equal((await max()).error,"offers");
    snapshot.asof=asof;
    snapshot.rows=[[{...offer,send:"34000000"},event]];
    assert.equal((await max()).error,"offers");
    snapshot.rows=[[offer,{...event,sig:"00".repeat(64)}]];
    assert.equal((await max()).error,"offers");
    snapshot.rows.push([offer,event]);
    assert.deepEqual(await max(),result);
  }
});

test("only a pristine, unsent script-chain Monero intent can be resized or refreshed",()=>{
  for(const pay of ["BTC","LTC","XBT","ETH","USDC","XMR"]){
    const approved={pay,get:pay==="XMR"?"XBT":"XMR",kind:["ETH","USDC"].includes(pay)?7:5,
      send:"26590536",receive:"110697743398",offer:"offer",bid:"bid",taker:"local"};
    const s={xmrVersion:1,approved,local:"local",stage:"draft",pending:false,readySigned:false,
      fragments:[],messages:[{id:"bid",sent:1000}],outbox:[{}],offer:"offer",deadline:1600};
    const same={...approved,id:"offer"},fill={...same,send:"26460000",receive:"110154315442"};
    const allowed=["BTC","XBT","LTC"].includes(pay);
    assert.equal(canResizeMoneroDraft(s,fill,1200),allowed);
    assert.equal(canResizeMoneroDraft(s,same,1200),false);
    assert.equal(canResizeMoneroDraft(s,same,1600),allowed);
    assert.equal(canResizeMoneroDraft(s,{...fill,id:"other"},1200),false);
    for(const patch of [{stage:"awaiting maker"},{pending:true},{readySigned:true},{receipt:"Delivery uncertain"},
      {fragments:[{}]},{outbox:[]},{route:"nostr-peer"},{resumeApproval:{}},{initialEvent:"id"},
      {settlementAccount:{}},{funding:{}},{chainTx:{}},{transferPending:true},{historyOnly:true},
      {imported:true},{approved:{...approved,contract:{}}},{futureState:true}])
      assert.equal(canResizeMoneroDraft({...s,...patch},fill,1200),false);
  }
});
