import test from "node:test";
import assert from "node:assert/strict";
import btc from "../extension/browser-net/seed-BTC.mjs";
import xbt from "../extension/browser-net/seed-XBT.mjs";

// Withhold two real headers from the bundled prefix to model the first
// connection after an update, then reopen with a fresh module cache.
for(const [coin,base,seed] of [["BTC",979766,btc],["XBT",985813,xbt]]){
  test(coin+" popup rechecks saved headers and never substitutes a cached tip",async t=>{
    const {decode}=await import("../extension/browser-net/headers.mjs");
    const height=base+seed.length-1;
    const head=await decode(coin,height,seed.at(-1));
    t.mock.method(Date,"now",()=>head.time*1000);
    const extra=seed.splice(-2);
    const saved={};
    const store={get:async()=>structuredClone(saved),set:async data=>Object.assign(saved,structuredClone(data))};
    globalThis.chrome={storage:{local:store}};
    t.after(()=>{seed.push(...extra);delete globalThis.chrome});
    let opens=0,reads=0;
    const net={height,tip:head.digest,batch:async(lo,n)=>{
      reads++;
      assert.equal(lo,height-1);
      assert.equal(n,2);
      return extra;
    }};
    async function reopen(){
      const {verify}=await import("../extension/browser-net/headers.mjs?"+coin+(++opens));
      return verify(net,coin);
    }
    assert.equal((await reopen()).tip,head.digest);
    assert.equal(reads,1);
    const key="publicHeaders-"+coin;
    assert.deepEqual(saved[key],{first:height-1,headers:extra});
    assert.equal((await reopen()).height,height);
    assert.equal(reads,1);
    saved[key].headers[0]="00";
    assert.equal((await reopen()).tip,head.digest);
    assert.equal(reads,2);
    net.tip="00".repeat(32);
    await assert.rejects(reopen());
    assert.equal(reads,3);
    net.tip=head.digest;
    store.get=store.set=async()=>{throw Error("storage unavailable")};
    assert.equal((await reopen()).tip,head.digest);
    assert.equal(reads,4);
  });
}
