import test from "node:test";
import assert from "node:assert/strict";
import {urgentDeadline,pollOrder,checkResult,coalesced,checkMessage,healthSummary} from "../extension/watch-health.mjs";
const now=1800000000000;
const owner={pay:"ETH",asset:"LTC",anchored:true,evmStart:now/1000-7200,duration:14400,stage:"owner locked",lock:true};
test("deadline reminders exclude completed, imported and expired swaps",()=>{
  assert.equal(urgentDeadline([owner],now),now+3600000);
  for(const r of [{historyOnly:true},{outcome:"refunded"},{autoPaused:true},{stage:"draft"}])
    assert.equal(urgentDeadline([{...owner,...r}],now),null);
  assert.equal(urgentDeadline([owner],now-1),null);
  assert.equal(urgentDeadline([owner],now+3600000),null);
  const grant={pay:"XMR",asset:"BTC",stage:"released",autoUntil:now+1000};
  assert.equal(urgentDeadline([owner,grant],now),now+1000);
  const rows=[{stage:"draft"},{stage:"awaiting maker"},owner,{...grant,xmrTxid:"present"}];
  assert.deepEqual(pollOrder(rows).map(([i])=>i),[3,2,1,0]);
  assert.equal(rows[0].stage,"draft");
});
test("lost evidence retains a timestamp and never counts as verification",()=>{
  const good=checkResult(null,true,now);
  const failed=checkResult(checkResult(good,false,now+1000),false,now+2000);
  assert.equal(failed.lastVerifiedAt,now);
  assert.equal(failed.verified,false);
  assert.match(checkMessage(failed,now+2001),/Last verified.*Retrying/);
  assert.match(checkMessage(failed,now+123000),/background connection/);
  assert.equal(checkResult(good,false,now-5).lastVerifiedAt,null);
  const text=healthSummary("0.8.87","Chrome/143.0 secret",{swapUnlock:"secret",swapIndicator:{active:1},
    lastSwapCheck:{at:now+2000,activity:{secret:{...failed,offer:"secret"}}}},now+3000);
  assert.doesNotMatch(text,/secret/);
  assert.match(text,/Chromium\/143.*\nMonitoring.*Verification pending.*\nLast check 1s ago\nOldest verified check 3s ago/);
});
test("reconnect burst joins an in-flight poll and schedules one catch-up",async()=>{
  let n=0,finish;
  const wait=new Promise(res=>{finish=res});
  const poll=coalesced(async()=>{n++;await wait});
  const p=poll();
  assert.equal(poll(true),p);
  poll(true);poll();finish();await p;
  assert.equal(n,2);
  await poll();
  assert.equal(n,3);
});
