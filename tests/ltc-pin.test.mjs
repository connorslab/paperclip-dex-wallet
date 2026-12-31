import test from "node:test";
import assert from "node:assert/strict";
import {START,RECENT,verifyHeaders} from "../extension/browser-ltc/headers.mjs";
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
  assert.equal(short.origin.digest,"c8fcaaa10b268dccb50e9ac561254a16d556e0e01cd09154f5f9d272822071df");
  assert.equal(short.block(START),undefined);
  const prior=await verifyHeaders(net,RECENT-1,now);
  assert.equal(prior.origin.digest,short.origin.prev);
  assert.equal(prior.block(3235680).digest,"3a076d350659bb21304215d8afcf35d19d687aae03561395a0e2e6376914fffa");
  const full=await verifyHeaders(net,START,now);
  assert.ok(full.block(START));
  assert.equal(full.block(RECENT-1).digest,short.origin.prev);
  assert.equal(full.mtp,short.mtp);
  assert.equal(full.parentTime(RECENT),short.parentMtp);
  assert.equal(full.block(height).digest,net.tip);
  await assert.rejects(verifyHeaders({...net,tip:"af".repeat(32)},RECENT,now));
});
