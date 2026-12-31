import test from "node:test";
import assert from "node:assert/strict";
import {currentReservations,withFundingInputs} from "../extension/swap-inputs.mjs";

test("competing Single and Smart Buy approvals cannot select the same funding input",async t=>{
  const before=globalThis.chrome;
  t.after(()=>{if(before)globalThis.chrome=before;else delete globalThis.chrome});
  const lockGrants={};
  globalThis.chrome={storage:{session:{get:async()=>({lockGrants})}}};
  const txid="a".repeat(64),a=txid+":0",b=txid+":1",c=txid+":2";
  const draft={outpoints:[a,b]};
  const monero={chain:{input:{txid,vout:1}}};
  let sends=0;
  const submit=()=>++sends;
  await withFundingInputs(draft,async()=>{
    await assert.rejects(withFundingInputs(monero,submit),/reserved/);
    await withFundingInputs({outpoints:[c]},submit);
    assert.equal(sends,1);
    lockGrants.first={...draft,until:Date.now()+60000};
  });
  assert.deepEqual(await currentReservations(),new Set([a,b]));
  await assert.rejects(withFundingInputs(monero,submit),/reserved/);
  lockGrants.first.until=Date.now()-1;
  await assert.rejects(withFundingInputs(draft,()=>{throw Error("declined")}),/declined/);
  await withFundingInputs(monero,submit);
  await assert.rejects(withFundingInputs({outpoints:[a,a]},submit),/inputs/);
  assert.equal(sends,2);
});
