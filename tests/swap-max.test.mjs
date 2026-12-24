import test from "node:test";
import assert from "node:assert/strict";
import {maxEstimate,utxoBudgets,moneroBudgets,evmBudgets,connectedBalance} from "../extension/swap-max.mjs";
import {feePreview} from "../extension/operator-fees.mjs";
import {payerFunding} from "../extension/operator-evm-gas.mjs";
const coins=["BTC","XBT","LTC","XMR","ETH","USDC"];
const script="0014"+"01".repeat(20);
const tx=(vout,amount="100000000",height=95)=>({height,amount,txid:"a".repeat(64),vout,script});
function setup(){
  const walletView={scanId:"view",account:{keys:Object.fromEntries(coins.map(c=>[c,[[{script}]]]))}};
  const data={walletView,xmrSync:{id:"view",checked:Date.now(),result:{amount:"1000000000000",locked:"900000000000"}},
    viewUntil:Date.now()+60000,lockGrants:{}};
  const local={},inventory={rate:1000,height:100,rows:[tx(0),tx(1)]};
  globalThis.defaults=Object.fromEntries(coins.map(c=>[c,"test"]));
  globalThis.chrome={storage:{session:{get:async()=>structuredClone(data)},local:{get:async()=>local}},
    scripting:{executeScript:async({func,args,target,world})=>{
      assert.equal(target.tabId,7);
      assert.equal(world,"MAIN");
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