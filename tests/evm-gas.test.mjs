// node --test tests/evm-gas.test.mjs (Node 24). Synthetic reads only.
import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {evm} from "../extension/browser-relays/evm.mjs";
import {feePreview,claimGasRequest} from "../extension/operator-fees.mjs";
import {gasMarket,gasFees,claimFunding,feeEstimate,redeemEstimate,fundingHold,
  payerFunding,checkReviewedGas,fundingStillFits} from "../extension/operator-evm-gas.mjs";

const hex=n=>"0x"+n.toString(16);
const address="0x"+"11".repeat(20),external="0x"+"22".repeat(20);
const fixture=globalThis.fixture={address,external};
const denied=()=>{throw Error("Offline fixture only")};
globalThis.fetch=denied;

// Only replace the I/O boundaries of the quote paths. Do not create a
// wallet, sign anything, open storage or start the extension worker.
const mocks={
  "./operator-peer.mjs":`export const privateEvm=true,reader=i=>fixture.readers[i],canApprove=()=>true;`,
  "./operator-evm-account.mjs":`export const settlementAddress=async()=>fixture.address,
    signSettlement=()=>{throw Error("No signing")};`,
  "./peer.mjs":`export const decode=()=>({6:new TextEncoder().encode(fixture.address),10:fixture.request});`,
  "./recovery.mjs":`export const operatorSession=async()=>fixture.row,operatorOffers=async()=>[],readOperators=async()=>[],operatorAccounts=async()=>fixture.accounts??[],
    verifyEscrowBackup=null,verifyOperatorBackup=null;`,
  "./evidence/finalized.mjs":`export async function finalizedSnapshot(chain,readers,work){
    const head={number:"0x19",baseFeePerGas:"0x10",gasLimit:"0x2000000"};
    const values=await Promise.all(readers.map(read=>work({request:({method,params})=>read(method,...params)},{head})));
    if(JSON.stringify(values[0])!==JSON.stringify(values[1]))throw Error("disagreement");
    return {result:values[0],height:25,hash:"0x"+"33".repeat(32)};
  }`
};
const hook=registerHooks({resolve(name,ctx,next){
  const parent=ctx.parentURL?.split("/").pop();
  if(parent==="operator-receiver.mjs"&&name==="./engine.mjs"){
    const stop='export function deriveOperatorKeys(){fixture.pastFees=true;throw Error("Stop before key access")}';
    return {url:"data:text/javascript,"+encodeURIComponent(stop),shortCircuit:true};
  }
  if(["operator-evm.mjs","operator-xmr-evm-steps.mjs","operator-xmr-evm-sign.mjs"].includes(parent)&&
     Object.hasOwn(mocks,name)&&!(parent==="operator-xmr-evm-sign.mjs"&&name!=="./evidence/finalized.mjs"))
    return {url:"data:text/javascript,"+encodeURIComponent(mocks[name]),shortCircuit:true};
  return next(name,ctx);
}});
const {fundingQuote}=await import("../extension/operator-evm.mjs");
const {planReceiverClaim}=await import("../extension/operator-receiver.mjs");
const {payerCost,evmQuote}=await import("../extension/operator-auto-evm.mjs");
const {quoteXmrEvm}=await import("../extension/operator-xmr-evm-steps.mjs");
test.after(()=>hook.deregister());

function source(chain,{base=1000000000n,tip=100000000n,price=base+tip,balance=0n,overrides={}}={}){
  return async(method,...params)=>{
    if(method==="eth_feeHistory")assert.deepEqual(params,["0x1","latest",[]]);
    const fields={eth_chainId:hex(chain),eth_gasPrice:hex(price),eth_maxPriorityFeePerGas:hex(tip),
      eth_feeHistory:{baseFeePerGas:[hex(base),hex(base)]},eth_getCode:"0x",
      eth_getTransactionCount:"0x0",eth_getBalance:hex(balance),eth_call:"0x"+"00".repeat(32),...overrides};
    assert.ok(Object.hasOwn(fields,method),method);
    return fields[method];
  };
}
const pair=(chain,options)=>[source(chain,options),source(chain,options)];
function session(chain,owner,coin){
  const asset=chain===1?"ETH":"USDC";
  const approved={pay:owner?asset:coin,get:owner?coin:asset,send:"980000",receive:"990000",minimum:"990000",
    destination:address,offer:"offer",kind:7,network:"main",depth:6,taker:"local",bid:"bid",unit:2,
    flexible:false,variable:false,lock:36000};
  if(!owner&&coin!=="XMR")fixture.request=approved.gasRequest=claimGasRequest(asset);
  return fixture.row={approved,xmrVersion:1,offer:"offer",local:"local",verifiedOffer:true,account:address,
    messages:[{id:"bid"},{}],settlementAccount:{chain,address,external,index:1},stage:"draft"};
}

// Fixed integer vectors from 15039530 EvmInterface, using the extension's
// configured ETH and Arc ceilings. Preview gasPrice has no separate tip.
test("fork preview rounding, partial costs and four-block funding",()=>{
  assert.deepEqual(feeEstimate(1,1000000001n),{swap:42134n,claim:7501n,refund:37500n,withRefund:79634n});
  assert.deepEqual(feeEstimate(5042,1000000001n),{swap:62652n,claim:11501n,refund:11500000n,withRefund:11562652n});
  assert.equal(claimFunding(1,1000000001n,12345n),300339902718750n);
  assert.equal(claimFunding(5042,1000000001n,12345n),460521184168750n);
  assert.equal(claimFunding(1,4000000000n,1n),468750000000000n);
  assert.equal(feeEstimate(1,2000000001n,{lock:false,drip:false}).swap,8001n);
  assert.equal(feeEstimate(1,2000000001n).refund,60001n);
  assert.equal(feeEstimate(5042,1n,{lock:false,ready:false,drip:false}).swap,0n);
  for(const coin of ["BTC","XBT","LTC"])assert.equal(redeemEstimate(coin,1001n),111n);
  assert.equal(redeemEstimate("XMR",1001n),1606n);
  assert.equal(redeemEstimate("USDC",1000000001n),11501n);
  assert.throws(()=>redeemEstimate("other",1n));
});
test("receiver accepts canonical zero priority only with a positive bounded fee",async()=>{
  const s=session(1,false,"BTC");
  delete s.approved.gasRequest;
  for(const [tip,rate,accepted] of [["0","1",true],["1","1",true],["0","0",false],
      ["2","1",false],["00","1",false],[0,"1",false]]){
    fixture.pastFees=false;
    const fees={maxPriorityFeePerGas:tip,maxFeePerGas:rate,limit:"145000"};
    await assert.rejects(planReceiverClaim(null,s,fees,{live:()=>true}));
    assert.equal(fixture.pastFees,accepted);
  }
});
for(const chain of [1,5042]){
  const cap=chain===1?5000000000n:1000000000000n;
  test(chain+" cap, independent readers, missing fields and pinned approvals",async()=>{
    const m=await gasMarket(chain,pair(chain,{base:cap-10n,tip:9n}));
    assert.equal(m.ceiling,cap);
    assert.equal(gasFees(m).maxFeePerGas,String(cap));
    assert.throws(()=>gasFees(m,cap-2n));
    assert.throws(()=>checkReviewedGas(m,{maxFeePerGas:String(cap),maxPriorityFeePerGas:"11"}));
    await assert.rejects(gasMarket(chain,pair(chain,{base:cap,tip:1n})));
    const one=source(chain);
    await assert.rejects(gasMarket(chain,[one,one]));
    for(const overrides of [{eth_feeHistory:{baseFeePerGas:["0x1"]}},{eth_gasPrice:"0x1"},
      {eth_chainId:"0x0"},{eth_maxPriorityFeePerGas:"0x00"},{eth_gasPrice:"0x0"}])
      await assert.rejects(gasMarket(chain,[one,source(chain,{overrides})]));
  });
  test(chain+" deposit fits both floors and never grants the additional refund hold",async()=>{
    const m=await gasMarket(chain,fixture.readers=pair(chain));
    const q=payerFunding(m),floor=feeEstimate(chain,m.price).refund*10000000000n;
    assert.equal(q.gas,floor+(2n*m.gas+45000n)*m.ceiling);
    const exact=floor+(2n*m.gas+45000n)*m.minimum;
    assert.equal(payerFunding(m,exact).rate,m.minimum);
    assert.ok(payerFunding(m,exact-1n).gas>exact-1n);
    for(const coin of ["BTC","LTC","XBT"]){
      const s=session(chain,true,coin),quote=await fundingQuote(null,s);
      const grant=payerCost(s,quote);
      assert.equal(quote.gas,q.gas);
      assert.equal(quote.shortfall,quote.required);
      assert.equal(BigInt(grant.networkFee),q.networkFee);
      assert.equal(BigInt(grant.gasLimit),m.gas*m.ceiling);
      assert.equal(BigInt(grant.charge),feePreview(s.approved.pay,s.approved.send).amount*10000000000n);
      assert.throws(()=>payerCost(s,{...quote,rate:q.rate+1n}));
      fixture.readers=pair(chain,{balance:quote.required+10000000000n});
      const fitted=await fundingQuote(null,s,quote.principal+quote.fee+exact);
      assert.equal(fitted.rate,m.minimum);
      fixture.readers=pair(chain);
    }
  });
  test(chain+" gas changes during review keep the exact deposit and approval ceilings",async()=>{
    const base=cap/5n,tip=cap/100n,balance=123n;
    for(const coin of ["XBT","LTC","BTC"]){
      const s=session(chain,true,coin);
      fixture.readers=pair(chain,{base,tip,balance});
      const shown=await fundingQuote(null,s),consent=payerCost(s,shown);
      for(const shift of [-1n,1n,base/4n,-base/4n]){
        const now={base:base+shift,tip,balance};
        fixture.readers=pair(chain,now);
        const fresh=await fundingQuote(null,s);
        assert.notEqual(fresh.shortfall,shown.shortfall);
        assert.ok(fundingStillFits(shown,fresh));
        fixture.readers=pair(chain,{...now,balance:balance+shown.shortfall});
        const cost=await evmQuote(null,s,consent);
        for(const k of ["total","gasLimit","networkFee"])assert.ok(BigInt(cost[k])<=BigInt(consent[k]));
        assert.equal(cost.charge,consent.charge);
      }
      for(const change of [{unsettled:true},{available:balance+1n},{chain:0},{address:external},
        {principal:shown.principal+1n},{fee:shown.fee+1n},{shortfall:0n}])
        assert.equal(fundingStillFits(shown,{...shown,...change}),false);
      for(const high of [base*2n,base*2n+1n]){
        fixture.readers=pair(chain,{base:high,tip,balance});
        assert.equal(fundingStillFits(shown,await fundingQuote(null,s)),false);
        fixture.readers=pair(chain,{base:high,tip,balance:shown.required});
        await assert.rejects(evmQuote(null,s,consent));
      }
    }
  });
  test(chain+" falling refund reserve cannot increase signing authority after deposit",async()=>{
    const s=session(chain,true,"XBT"),base=cap/3n;
    fixture.readers=pair(chain,{base,tip:0n});
    const shown=await fundingQuote(null,s),consent=payerCost(s,shown);
    fixture.readers=pair(chain,{base,tip:1n,price:base-100000n,balance:shown.required});
    const cost=await evmQuote(null,s,consent);
    assert.equal(cost.gasLimit,consent.gasLimit);
    assert.ok(BigInt(cost.total)<=shown.required);
  });
  test(chain+" assisted claim uses the shortfall and rejects an unaffordable bid",async()=>{
    const s=session(chain,false,"BTC");
    fixture.readers=pair(chain,{base:1000n,tip:cap/3n,price:cap/3n+1000n});
    const priority=await fundingQuote(null,s);
    assert.equal(priority.assistance,priority.claimFunding);
    assert.ok(priority.assistance<priority.market.minimum*priority.market.gas);
    fixture.readers=pair(chain,{base:cap/2n,tip:0n});
    assert.equal((await fundingQuote(null,s)).assistance,BigInt(s.approved.gasRequest));
    fixture.readers=pair(chain,{balance:321n});
    const quote=await fundingQuote(null,s);
    assert.equal(quote.assistance,quote.claimFunding-321n);
    assert.equal(quote.gas,0n);
    fixture.readers=pair(chain,{balance:quote.claimFunding});
    assert.equal((await fundingQuote(null,s)).assistance,0n);
    fixture.readers=pair(chain,{base:cap-1n,tip:1n});
    await assert.rejects(fundingQuote(null,s));
  });
  test(chain+" XMR quotes reject a reused settlement account",async t=>{
    const s=session(chain,false,"XMR");
    t.after(()=>{delete fixture.accounts});
    fixture.accounts=[{offer:s.offer,account:s.settlementAccount}];
    await quoteXmrEvm(null,s,null);
    fixture.accounts.push({offer:"other",account:s.settlementAccount});
    await assert.rejects(quoteXmrEvm(null,s,null),/duplicate account/);
  });
  test(chain+" XMR quotes hold reserves separately and retain reviewed fees",async()=>{
    for(const owner of [true,false]){
      const s=session(chain,owner,"XMR");
      const m=await gasMarket(chain,fixture.readers=pair(chain,{tip:0n}));
      const q=await quoteXmrEvm(null,s,null);
      const hold=fundingHold(m,owner);
      assert.equal(q.fundingReserve,String(hold));
      assert.equal(q.shortfall,q.required);
      assert.equal(BigInt(q.networkFee),m.ceiling*(owner?3n*m.gas+45000n:m.gas+24000n));
      assert.equal(BigInt(q.required),owner?BigInt(q.charge)+BigInt(q.principal)+
        (2n*m.gas+45000n)*m.ceiling+hold:hold);
      assert.deepEqual(await quoteXmrEvm(null,s,null,q),q);
      fixture.readers=pair(chain,{base:m.ceiling+1n,tip:0n});
      await assert.rejects(quoteXmrEvm(null,s,null,q));
    }
  });
  test(chain+" XMR maker claim gas reserves one bounded transfer",async()=>{
    const s=session(chain,true,"XMR"),asset=chain===1?"ETH":"USDC";
    const one=BigInt(claimGasRequest(asset));
    s.approved.gasRequest=String(2n*one);
    s.approved.claimer="0x"+"33".repeat(20);
    const market=await gasMarket(chain,fixture.readers=pair(chain,{tip:0n}));
    const quote=await quoteXmrEvm(null,s,null);
    assert.equal(quote.gasBudget,String(one));
    assert.equal(quote.gasTarget,s.approved.claimer);
    assert.equal(BigInt(quote.networkFee),market.ceiling*(3n*market.gas+66000n));
    assert.equal(BigInt(quote.required),BigInt(quote.principal)+BigInt(quote.charge)+
      (2n*market.gas+66000n)*market.ceiling+BigInt(quote.fundingReserve)+one);
    s.approved.gasRequest=String(21n*one);
    await assert.rejects(quoteXmrEvm(null,s,null));
    s.approved.gasRequest=String(one);
    s.approved.claimer=s.account;
    await assert.rejects(quoteXmrEvm(null,s,null));
  });
}
const read=(method,params=[])=>evm({type:"eth-read",source:0,method,params});
function replies(...results){
  let calls=0;
  globalThis.fetch=async(url,options)=>{
    const body=JSON.parse(options.body);
    assert.ok(!body.method.includes("send"));
    const result=results[calls++];
    return result instanceof Response?result:Response.json({id:1,jsonrpc:"2.0",result});
  };
  return ()=>calls;
}
test("RPC retries incomplete reads only, preserves pending receipts and rejects wrong chains",async()=>{
  let calls=replies(undefined,null,"0x1");
  assert.equal((await read("eth_chainId")).result,"0x1");
  assert.equal(calls(),3);
  calls=replies("0x13b2","0x1");
  await assert.rejects(read("eth_chainId"));
  assert.equal(calls(),1);
  calls=replies(null);
  assert.equal((await read("eth_getTransactionReceipt",["0x"+"11".repeat(32)])).result,null);
  assert.equal(calls(),1);
  const word="0x"+"00".repeat(32);
  calls=replies("0x01",word);
  const call={to:"0x7df19ad2321ad2da0f20e9c1d51378d9eb100ea6",data:"0xeb84e7f2"+word.slice(2)};
  assert.equal((await read("eth_call",[call,"0x1"])).result,word);
  assert.equal(calls(),2);
  calls=replies(undefined,undefined,undefined,"0x1");
  await assert.rejects(read("eth_chainId"));
  assert.equal(calls(),3);
});
test("RPC allows just the two fee reads and the exact history shape",async()=>{
  const valid={baseFeePerGas:["0x1","0x2"]};
  const calls=replies("0x0",{baseFeePerGas:[]},valid);
  assert.equal((await read("eth_maxPriorityFeePerGas")).result,"0x0");
  assert.deepEqual((await read("eth_feeHistory",["0x1","latest",[]])).result,valid);
  for(const params of [["0x2","latest",[]],["0x1","pending",[]],["0x1","latest",[42]]])
    await assert.rejects(read("eth_feeHistory",params));
  await assert.rejects(read("eth_estimateGas",[{}]));
  assert.equal(calls(),3);
});
test("RPC bounds advertised and streamed bytes and fails closed on errors",async()=>{
  const block={number:"0x12",hash:"0x"+"11".repeat(32),timestamp:"0x1",stateRoot:"0x"+"22".repeat(32),
    gasLimit:"0xff",baseFeePerGas:"0x1"};
  const calls=replies({...block,transactions:Array(32000).fill(block.hash)},new Response("{}",{headers:{"Content-Length":"8388609"}}),
    "x".repeat(8388608),Response.json({id:1,jsonrpc:"2.0",error:{code:-1}}));
  assert.deepEqual((await read("eth_getBlockByNumber",["finalized",false])).result,block);
  for(let i=0;i<3;i++)await assert.rejects(read("eth_gasPrice"));
  assert.equal(calls(),4);
});
