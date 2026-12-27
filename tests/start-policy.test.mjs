import test from "node:test";
import assert from "node:assert/strict";
import {startRestriction,lockReason} from "../extension/lock-policy.mjs";
import {scanRequest,checkLockScan,verifiedScan} from "../extension/operator-evm-owner.mjs";
import {earlyRefundCutoff,refundNotice,swapIndicator} from "../extension/operator-progress.mjs";
import {recentLogin} from "../extension/vault.mjs";

test("new offers preserve all directions with a recovery path at eight hours",()=>{
  const coins=["BTC","XBT","LTC","ETH","USDC","XMR"];
  const paused=[];
  let total=0;
  for(const pay of coins)for(const get of coins){
    if(pay===get||["ETHUSDC","USDCETH"].includes(pay+get))continue;
    total++;
    if(startRestriction({pay,get,lock:28800}))paused.push(pay+"-"+get);
  }
  assert.equal(total,28);
  assert.deepEqual(paused,[]);
  for(const [pay,get,min] of [["ETH","BTC",8],["ETH","LTC",8],["USDC","BTC",8],["USDC","LTC",8],
    ["ETH","XBT",8],["USDC","XBT",8],["BTC","XBT",6],
    ["XBT","BTC",6],["LTC","XMR",8],["XBT","XMR",8],["BTC","XMR",8]]){
    assert.ok(startRestriction({pay,get,lock:min*3600-1}));
    assert.equal(startRestriction({pay,get,lock:min*3600}),"");
  }
  // An existing six-hour contract still parses for recovery.
  assert.equal(lockReason({pay:"ETH",get:"XBT",unit:2,lock:21600}),"");
});

test("lock preflight checks fresh scan continuity independently of refund timing",()=>{
  const s={approved:{get:"XBT"},joint:"0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798",
    xbtAnchor:{height:990000,hash:"ab".repeat(32)},arc:{deadline:120}};
  const {script,anchor}=scanRequest(s);
  const XBT={chain:"XBT",headerVerified:true,script,anchor,...anchor,matches:[]};
  const reply={observed:100000,XBT};
  checkLockScan(s,reply,99999,100010);
  assert.throws(()=>verifiedScan(s,reply,100010,true));
  assert.throws(()=>checkLockScan(s,reply,100001,100010));
  for(const diff of [{hash:"cd".repeat(32)},{matches:[{}]},{headerVerified:false},{script:""}])
    assert.throws(()=>checkLockScan(s,{...reply,XBT:{...XBT,...diff}},99999,100010));
  assert.ok(verifiedScan(s,{...reply,observed:120000},120010,true));
});

test("early refund notices track the first deadline and stop after release",()=>{
  const row={pay:"ETH",asset:"XBT",stage:"owner locked",anchored:true,evmStart:1000,duration:28800,autoUntil:50000000};
  assert.equal(earlyRefundCutoff(row),26200);
  assert.equal(swapIndicator([row],true,22599000).active,1);
  assert.equal(swapIndicator([row],true,22600000).attention,true);
  assert.match(refundNotice(row,26150000),/1 min left/);
  assert.equal(refundNotice({...row,stage:"owner released"}),"");
  const xmr={...row,monero:true,asset:"XMR",lock:"lock",makerProof:{refundCutoff:26200}};
  assert.equal(earlyRefundCutoff(xmr),26200);
  assert.equal(refundNotice({...xmr,evmIds:{release:"sent"}}),"");
});

test("swap renewal cannot extend permission for a manual payment",()=>{
  const now=1000000,session={manualUntil:now+1200000,until:now+86400000};
  assert.ok(recentLogin(session,now));
  assert.equal(recentLogin(session,session.manualUntil),false);
  assert.equal(recentLogin({until:session.until},now),false);
});
