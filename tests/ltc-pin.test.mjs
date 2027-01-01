import test from "node:test";
import assert from "node:assert/strict";
import {START,RECENT,END,checkpointFor,verifyHeaders} from "../extension/browser-ltc/headers.mjs";
import seed from "../extension/browser-ltc/seed.mjs";
import {txHash} from "../extension/browser-net/bytes.mjs";
import {canAnchor,windowFor} from "../extension/browser-core/windows.mjs";

test("new anchor margins leave the entire exit window available",()=>{
  for(const coin of ["BTC","LTC","XBT"]){
    const {end,lastStart,perDay}=windowFor(coin);
    assert.equal(end-lastStart,coin==="XBT"?0:perDay*14);
    assert.ok(canAnchor(coin,lastStart-1));
    assert.ok(canAnchor(coin,lastStart));
    assert.ok(!canAnchor(coin,lastStart+1));
    assert.ok(!canAnchor(coin,NaN));
  }
});

test("Litecoin recovery checkpoint agrees with full history across the retarget",async()=>{
  const height=START-12+seed.length;
  const net={height,tip:await txHash(seed.at(-1))};
  const now=Buffer.from(seed.at(-1),"hex").readUInt32LE(68)+60;
  const short=await verifyHeaders(net,RECENT,now);
  assert.equal(short.origin.digest,"98e71271c5147944c737a9c4c4632366eacc310d9dc36b4ccbff39005953f566");
  assert.equal(short.block(START),undefined);
  const prior=await verifyHeaders(net,RECENT-1,now);
  assert.equal(prior.origin.digest,short.origin.prev);
  assert.equal(prior.block(3237696).digest,"c8fcaaa10b268dccb50e9ac561254a16d556e0e01cd09154f5f9d272822071df");
  const full=await verifyHeaders(net,START,now);
  assert.ok(full.block(START));
  assert.equal(full.block(3235680).digest,"3a076d350659bb21304215d8afcf35d19d687aae03561395a0e2e6376914fffa");
  assert.equal(full.block(RECENT-1).digest,short.origin.prev);
  assert.equal(full.mtp,short.mtp);
  assert.equal(full.parentTime(RECENT),short.parentMtp);
  assert.equal(full.block(height).digest,net.tip);
  await assert.rejects(verifyHeaders({...net,tip:"af".repeat(32)},RECENT,now));
});

test("Litecoin keeps historical anchors and the recovery margin across upgrades",async()=>{
  let previous=START;
  for(const pin of [3235680,3237696,3239712]){
    assert.equal(pin%2016,0);
    assert.equal(checkpointFor(pin-1),previous);
    assert.equal(checkpointFor(pin),pin);
    assert.equal(checkpointFor(pin+1),pin);
    previous=pin;
  }
  assert.equal(RECENT,previous);
  assert.equal(windowFor("LTC").lastStart,END-14*576);
  assert.ok(canAnchor("LTC",3257855));
  assert.ok(!canAnchor("LTC",END));
  await assert.rejects(verifyHeaders({height:END+1,tip:"ab".repeat(32)},RECENT));
});

// Replay the tail of the public fixture as network batches, starting with a
// fresh cache. An interrupted read may reuse work but never authorize a tip.
test("an interrupted Litecoin read retries the network and rejects a changed branch",async()=>{
  const {verifyHeaders:verify}=await import("../extension/browser-ltc/headers.mjs?retry");
  const height=START-12+seed.length;
  const suffix=seed.splice(-96);
  try{
    const tip=await txHash(suffix.at(-1));
    const now=Buffer.from(suffix.at(-1),"hex").readUInt32LE(68)+60;
    const offsets=[];
    const net={height,tip,async batch(h,n){
      const i=h-(height-95);
      offsets.push(i);
      if(i===64)throw Error("interrupted");
      return suffix.slice(i,i+Math.min(n,64));
    }};
    await assert.rejects(verify(net,RECENT,now),/interrupted/);
    assert.deepEqual(offsets,[0,64]);
    const changed=suffix.slice();
    changed[20]=changed[19];
    await assert.rejects(verify({height,tip,batch:()=>changed},RECENT,now));
    const ok=await verify({height,tip,batch:(h,n)=>{
      assert.equal(h,height-95);
      assert.equal(n,suffix.length);
      return suffix;
    }},RECENT,now);
    assert.equal(ok.block(height).digest,tip);
    await assert.rejects(verify({height,tip:"0a".repeat(32),batch:()=>suffix},RECENT,now));
  }finally{
    seed.push(...suffix);
  }
});
