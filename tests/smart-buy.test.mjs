import test from "node:test";
import assert from "node:assert/strict";
import {totals,reserve,reservedInputs,sameFundedQuote} from "../extension/smart-buy.mjs";
import {feePreview} from "../extension/operator-fees.mjs";
import "../extension/recipient.js";

test("exclude every live Monero lock input when another Smart Buy starts",()=>{
  const inputs=[{txid:"a".repeat(64),vout:0},{txid:"b".repeat(64),vout:1}];
  const ids=inputs.map(i=>i.txid+":"+i.vout),until=Date.now()+5000;
  const used=reservedInputs({xmr:{until,chain:{input:{inputs}}},
    another:{until,outpoints:["c".repeat(64)+":2"]},old:{until:1,chain:{input:{txid:"d".repeat(64),vout:0}}}});
  assert.equal(used.size,3);
  for(const id of ids)assert.throws(()=>reserve([id],used),/inputs/);
  assert.doesNotThrow(()=>reserve(["d".repeat(64)+":0"],used));
});

function leg(id, pay="XBT", asset="BTC"){
  const row={offer:id.repeat(56),pay,asset,stage:"draft",approvals:true,send:"49000001",receive:"500001"};
  const factor=["ETH","USDC"].includes(pay)?10000000000n:1n;
  const fee=feePreview(pay,row.send).amount*factor;
  const total=String(BigInt(row.send)*factor+fee+123n);
  const q={charge:String(fee),total,payoutLimit:"20"};
  if(pay==="XMR")Object.assign(q,{xmrShortfall:"0",xmrRequired:total,xmrAvailable:"200000000"});
  else if(factor===1n)q.outpoints=[id.repeat(64)+":1"];
  return {row,q};
}

test("sum rounded fees per bid and keep the payout fee in its own asset",()=>{
  const plan=[leg("a"),leg("b")];
  assert.deepEqual(totals(plan),{pay:"XBT",get:"BTC",receive:"1000002",
    debit:"100000250",charge:"2000002",fees:"246",claim:"40",gas:"0"});
  plan[1].q.charge="1000000";
  assert.throws(()=>totals(plan));
});

test("do not count the same offer, funding output or unlocked XMR twice",()=>{
  const a=leg("a"),b=leg("b");
  assert.throws(()=>totals([a,a]));
  b.q.outpoints.push(...a.q.outpoints);
  assert.throws(()=>totals([a,b]),/inputs/);
  const x=leg("a","XMR"),y=leg("b","XMR");
  y.q.xmrAvailable=y.q.total;
  assert.throws(()=>totals([x,y]),/balance/);
});

test("Arc and Ethereum deposits use native units, without scaling the payout",()=>{
  for(const pay of ["USDC","ETH"]){
    const {debit,receive,charge,fees}=totals([leg("a",pay),leg("b",pay)]);
    assert.equal(debit,String(100000004n*10000000000n+246n));
    assert.equal(charge,String(2000002n*10000000000n));
    assert.equal(receive,"1000002");
    assert.equal(fees,"246");
  }
});

test("one external account proof covers only its ordered offer list",()=>{
  const ids=["a".repeat(56),"b".repeat(56)];
  const proof={ids,id:ids[0],address:"0x"+"1".repeat(40),role:"pay",
    asset:"USDC",expires:1800000000000,nonce:crypto.randomUUID()};
  const text=globalThis.recipientMessage(proof);
  assert.equal(globalThis.recipientMessage({...proof,id:ids[1]}),text);
  assert.notEqual(globalThis.recipientMessage({...proof,ids:ids.toReversed()}),text);
  assert.throws(()=>globalThis.recipientMessage({...proof,id:"c".repeat(56)}));
  assert.throws(()=>globalThis.recipientMessage({...proof,ids:[ids[0],ids[0]]}));
});

test("Monero EVM batch preserves every term across reordered session storage",()=>{
  const fresh={bid:"b",offer:"o",chain:5042,gasTarget:undefined,required:"100",available:"103",shortfall:"0",maxFeePerGas:"5",address:"a"};
  const saved=JSON.parse(JSON.stringify({...fresh,available:"0",shortfall:"100"},Object.keys(fresh).sort()));
  assert.equal(sameFundedQuote(fresh,saved),true);
  for(const change of [{available:"99"},{shortfall:"1"},{required:"99"},{address:"b"},
      {chain:1},{chain:"5042"},{bid:"other"},{offer:"other"},{maxFeePerGas:"6"},{gasTarget:"a"},{extra:true}])
    assert.equal(sameFundedQuote({...fresh,...change},saved),false);
  assert.equal(sameFundedQuote(fresh,{...saved,other:"1"}),false);
});
