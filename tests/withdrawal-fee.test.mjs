import test from "node:test";
import assert from "node:assert/strict";
import {withdrawalRate,rateUnit} from "../extension/withdrawal-fee.mjs";
import {selectTransfer} from "../extension/transfer.mjs";

const policy={rate:3800,floor:1500};
for(const coin of ["BTC","XBT","LTC"]){
  test(coin+" custom withdrawal rates preserve fractions, minimums and the fee cap",()=>{
    const rate=v=>withdrawalRate(coin,policy,v);
    assert.equal(rate(),3800);
    assert.equal(rate("1.5"),1500);
    assert.equal(rate("2.001"),2001);
    assert.equal(rate("100.000"),100000);
    assert.equal(rateUnit(coin),coin==="LTC"?"litoshi/vB":"sat/vB");
    for(const n of ["", "0","0.5","1.499","-3","1e1","1.2345","2,0"," 2","2.","100.001","101","NaN"])
      assert.throws(()=>rate(n));
    assert.throws(()=>withdrawalRate(coin,{rate:2000,floor:2100},"3"));
    assert.throws(()=>withdrawalRate(coin,{rate:2000},"2"));
    const script="0014"+"02".repeat(20);
    const row={txid:"00".repeat(32),vout:0,height:10,amount:"1000000",script};
    const plan=(n,amount="max",count=1)=>selectTransfer([[{script}]],{
      rows:Array.from({length:count},(_,vout)=>({...row,vout})),height:20,rate:rate(n)
    },amount);
    assert.equal(plan().amount,999582n);
    assert.equal(plan("2.001").fee,221n);
    assert.equal(plan("2.001",15000n).fee,283n);
    assert.equal(plan("2",999500n).addedFee,280n);
    assert.throws(()=>plan("100","max",15),/wallet limit/);
  });
}
