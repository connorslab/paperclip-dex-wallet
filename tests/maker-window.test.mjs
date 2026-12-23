import test from "node:test";
import assert from "node:assert/strict";
import {fundingCutoff} from "../extension/operator-peer.mjs";

for(const [coin,allowance,local] of [["BTC",6539,10800],["XBT",6539,10800],["LTC",1634,2700]]){
  test(coin+" six-confirmation maker deadline keeps both escrow margins",()=>{
    const now=1800000000,timeout=now+86400;
    assert.equal(fundingCutoff(now+3600+allowance,timeout,coin),now+3480);
    assert.equal(fundingCutoff(timeout,timeout,coin),timeout-7200-local-120);
    assert.equal(fundingCutoff(now+allowance+120,timeout,coin),now);
    assert.ok(fundingCutoff(now+allowance+119,timeout,coin)<now);
  });
}
