import test from "node:test";
import assert from "node:assert/strict";
import {delegation,implementation,externalGas,returnLimit} from "../extension/delegated-return.mjs";
const address="0x"+"ab".repeat(20);
test("checking return addresses keeps ordinary accounts at 21k and rejects unsupported bytecode",async()=>{
  const empty=async()=>"0x";
  assert.equal(await returnLimit([empty,async()=>"0x"],1,address),21000n);
  for(const code of ["0x00",delegation+"00","0xef0100"+"12".repeat(20),"0xef0100",null]){
    await assert.rejects(externalGas(async()=>code,1,address,"latest"));
  }
  await assert.rejects(returnLimit([empty],1,address));
});
test("a matching indicator alone is insufficient on either chain",async()=>{
  for(const chain of [1,5042]){
    const reads=[];
    const read=async(...args)=>{reads.push(args);return reads.length===1?delegation:"0x6000"};
    await assert.rejects(externalGas(read,chain,address,"0x6"));
    assert.deepEqual(reads,[["eth_getCode",address,"0x6"],["eth_getCode",implementation,"0x6"]]);
  }
});
