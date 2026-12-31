import {earlyRefundCutoff,inactiveBid,watchingUnspent} from "./operator-progress.mjs";

// Ordering and reminders only. The journal and chain proofs authorize actions.
function deadline(row){
  return Math.min((earlyRefundCutoff(row)??Infinity)*1000,
    Number.isSafeInteger(row.autoUntil)?row.autoUntil:Infinity);
}
export function pollOrder(rows){
  const rank=r=>r.lock||r.transfer||r.funding||r.xmrTxid||r.pendingAction||r.ownerPending?0:
    r.stage==="draft"||r.returnOnly?2:1;
  return [...rows.entries()].sort(([,a],[,b])=>rank(a)-rank(b)||deadline(a)-deadline(b));
}
export function urgentDeadline(rows,now=Date.now()){
  let soonest=Infinity;
  for(const row of rows){
    if(row.historyOnly||row.outcome||row.stage==="draft"||row.autoPaused||
       inactiveBid(row,now)||watchingUnspent(row,now))continue;
    const due=deadline(row);
    if(due>now&&due<=now+3600000)soonest=Math.min(soonest,due);
  }
  return Number.isFinite(soonest)?soonest:null;
}
export function checkResult(previous,checked,at=Date.now()){
  const prior=previous?.verified?previous.at:previous?.lastVerifiedAt;
  const lastVerifiedAt=checked?at:Number.isSafeInteger(prior)&&prior>0&&prior<=at?prior:null;
  return {at,verified:!!checked,lastVerifiedAt};
}
export function healthSummary(version,agent,state,now=Date.now()){
  const browser=agent.match(/(?:Firefox|Chrome)\/\d+/)?.[0]?.replace("Chrome","Chromium")??"Browser unknown";
  const check=state.lastSwapCheck;
  const age=t=>Number.isSafeInteger(t)&&t>0&&t<=now?Math.floor((now-t)/1000)+"s ago":"unknown";
  const rows=Object.values(check?.activity??{});
  const times=rows.map(r=>r.lastVerifiedAt??(r.verified?r.at:0));
  const phase=!state.swapUnlock?"Locked":state.swapIndicator?.attention?"Needs review":
    state.swapIndicator?.active?"Monitoring":"Idle";
  const status=check?.complete===false?"Incomplete journal check":rows.some(r=>!r.verified)?"Verification pending":
    rows.length?"Verified":"No recent checks";
  return ["Wallet "+version+" · "+browser,phase+" · "+status,"Last check "+age(check?.at),
    "Oldest verified check "+age(Math.min(...times))].join("\n");
}
export function checkMessage(result,now=Date.now()){
  if(!result)return "Monitoring in background";
  const stamp="Last check "+new Date(result.at).toLocaleTimeString();
  if(now-result.at>120000)return stamp+" · Check background connection";
  if(result.verified)return stamp;
  return result.lastVerifiedAt?"Last verified "+new Date(result.lastVerifiedAt).toLocaleString()+" · Retrying automatically":
    stamp+" · Waiting for verification · Retrying automatically";
}

// At most one follow-up for a burst of unlock/reconnect events. No grant creation.
export function coalesced(run){
  let running,again=false;
  return (wake=false)=>{
    if(running){if(wake)again=true;return running}
    running=(async()=>{
      do{again=false;await run()}while(again);
    })().finally(()=>{running=undefined});
    return running;
  };
}
