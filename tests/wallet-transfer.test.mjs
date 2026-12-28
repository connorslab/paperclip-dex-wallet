import {test} from "node:test";
import assert from "node:assert/strict";
import {decodeTransfer} from "../extension/migration.mjs";
import {inactiveBid,progress} from "../extension/operator-progress.mjs";

test("only authenticated wallet transfers with portable metadata are accepted",async()=>{
  const header=new TextEncoder().encode("Paperclip wallet transfer v1\n");
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const secret=crypto.getRandomValues(new Uint8Array(32));
  const code=Buffer.from(secret).toString("hex");
  const key=await crypto.subtle.importKey("raw",secret,"AES-GCM",false,["encrypt"]);
  const body={active:"root",wallets:[{id:"root",name:"Test",fingerprint:"1234abcd",archives:[],count:0}],
    metadata:{"addresses-1234abcd-BTC":2}};
  async function file(value){
    const bytes=new TextEncoder().encode(JSON.stringify(value));
    return new Blob([header,iv,await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:header},key,bytes)]);
  }
  const original=await file(body);
  assert.deepEqual((await decodeTransfer(original,code)).body,body);
  await assert.rejects(decodeTransfer(original,"0".repeat(64)));
  await assert.rejects(decodeTransfer(original.slice(0,-1),code));
  for(const change of [{active:"missing"},{metadata:{servers:{}}},{metadata:{lockGrants:{}}},
    {wallets:[...body.wallets,...body.wallets]}]){
    crypto.getRandomValues(iv);
    await assert.rejects(decodeTransfer(await file({...body,...change}),code));
  }
});

test("expired archived bids are closed even though they are read-only",()=>{
  for(const monero of [true,false]){
    const row={stage:"awaiting maker",historyOnly:true,archived:true,monero};
    assert.equal(inactiveBid(row),"Bid expired");
    assert.equal(progress(row).complete,true);
    assert.equal(progress(row).warning,false);
  }
});
