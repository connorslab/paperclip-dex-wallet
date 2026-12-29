import {privateEvm,refreshPeer,resumeDrafts,usingKeys} from "./operator-peer.mjs";
import {monitor} from "./operator-settle.mjs";
import {operatorSession} from "./recovery.mjs";
import {openEvent} from "./envelope.mjs";
import {inspectOperator,utxoProtocol} from "./peer.mjs";
import {seconds} from "./relay.mjs";

export const peerStages=new Set(["awaiting maker","awaiting escrow","awaiting claim","awaiting release"]);
export const settlementStages=new Set([
  "lock evidence","funding signed","funding submitted","awaiting release","awaiting escrow release",
  "released","claim signed","claim submitted","recoverable","recovery signed","recovery submitted",
  "refund ready","refund signed","refund submitted","timeout waiting","swipe ready","swipe signed","swipe submitted"
]);
const evmCheck=r=>privateEvm&&r.settlementAccount&&r.approvals&&(
  r.transfer||["owner submission uncertain","owner locked","owner released"].includes(r.stage)||
  ["ETH","USDC"].includes(r.pay)&&["XBT","BTC","LTC"].includes(r.asset)&&
    r.stage==="owner "+r.asset+" recoverable"&&r.payout);

export function canPoll(r,background=false){
  if(r.historyOnly)return false;
  if(r.monero)return !!(privateEvm&&background&&r.autoUntil&&
    (r.stage==="draft"?r.returnOnly&&r.autoId:r.route==="nostr-peer"));
  if(r.stage==="draft")return false;
  if(background&&r.route==="nostr-peer"&&(r.autoUntil||["refund reply","lock evidence"].includes(r.stage)))return true;
  if(r.transfer)return !!evmCheck(r);
  if(r.stage==="awaiting maker"&&r.expires<=seconds())return false;
  if(r.stage==="awaiting escrow"&&r.expires+r.duration<seconds())return false;
  // monitor rewrites the revision on every lock proof. Once verified, the
  // next step is an explicit funding review, which rechecks the evidence.
  if(r.stage==="lock evidence"&&(r.makerProof||r.lockDeadline<=seconds()))return false;
  return !!evmCheck(r)||settlementStages.has(r.stage)||r.route==="nostr-peer"&&peerStages.has(r.stage);
}

// Same origin across the alarm worker, popup and wallet. Never queue an
// approval behind another operation or replay a stale polling request.
export function withSwapLock(offer,fn){
  return navigator.locks.request("paperclip-swap-panel-"+offer,{ifAvailable:true},lock=>lock?fn():undefined);
}

// refreshPeer prepares a signed refund reply on the first UTXO acceptance.
// Only show a hint here. The manual relay check revalidates the full transcript.
async function hasReply(raw,s,live){
  const since=Math.max(seconds()-172800,s.deadline-660);
  const {events,complete}=await globalThis.paperclip.dispatch({type:"nostr-peer",since});
  if(!live())return false;
  if(!Array.isArray(events)||events.length>256)throw Error("Invalid relay response");
  return usingKeys(raw,s,async keys=>{
    const bid=s.messages[1].id;
    for(const event of events){
      if(!live())return false;
      try{
        const m=await openEvent(event,keys.identity,seconds());
        if(m.signer!==s.approved.maker||m.sent<s.deadline-660||!m.payload.startsWith("070a1c"+bid))continue;
        if(!m.bound&&(!s.verifiedOffer||s.approved.stockBid!==bid))continue;
        await inspectOperator(s.approved,[...s.messages,{...m,src:m.signer,dst:s.approved.taker,received:seconds()}]);
        return true;
      }catch{} // Relays also return unrelated envelopes.
    }
    if(complete!==true)throw Error("Incomplete relay check");
    return false;
  });
}

// Callers own the disposable key and supply a synchronous liveness check.
// A missing result means skipped. Never retry a failed write against a new revision.
export async function pollSwap(raw,row,live,background=false){
  if(!live()||!canPoll(row,background))return;
  const {offer,revision,stage}=row;
  return withSwapLock(offer,async()=>{
    if(!live())return;
    const s=await operatorSession(raw,offer);
    if(!live())return;
    if(row.monero){
      const {advanceMonero,moneroRow,checkedUnusedFunding}=await import("./operator-xmr-auto.mjs");
      let advanced;
      try{advanced=await advanceMonero(raw,row,live)}catch{}
      if(!live())return;
      const latest=await operatorSession(raw,offer);
      const result={row:await moneroRow(latest),checked:!!advanced};
      if(background&&advanced?.fundingClosed&&advanced.revision===latest.revision){
        result.unused=checkedUnusedFunding(latest,latest.resumeApproval);
      }
      return result;
    }
    let checked=false,replyAvailable=false;
    const current=state=>state.offer===offer&&state.revision===revision&&state.stage===stage&&
      state.route===row.route&&state.messages[1].id===row.bid&&!state.historyOnly;
    if(current(s)&&canPoll(row,background)){
      // Popup checks must not start a signing operation. The alarm is the
      // sole driver after approval and re-reads the permit under the offer lock.
      const auto=background&&s.route==="nostr-peer"?await import("./operator-auto.mjs"):null;
      const permit=auto&&await auto.automatic(s);
      const active=permit&&!permit.paused;
      const reconcile=permit?.resumable||permit?.replay||permit?.payoutSigned;
      const payout=["released","recoverable","refund ready","swipe ready"].includes(stage);
      const evm=s.settlementAccount&&(["ETH","USDC"].includes(s.approved.pay)||
        stage==="awaiting escrow release"||stage.endsWith(" received")||s.transferPending);
      const expiredPayer=evm&&stage==="awaiting maker"&&s.deadline<seconds();
      if(active&&(!peerStages.has(stage)||expiredPayer)&&(evm||payout||reconcile||stage==="refund reply"||stage==="lock evidence")){
        // A refund or claim may already have won the race. Follow the chain
        // before preparing a new spend, even when the previous plan was valid.
        if(payout||reconcile){
          try{await monitor(raw,offer);checked=true}catch{}
        }
        if(live()&&(!(payout||reconcile)||current(await operatorSession(raw,offer)))){
          try{await auto.advanceSwap(raw,row,live);checked=true}catch{
            // Reconcile even if one of the writes succeeded before an error.
            if(evm&&evmCheck(row)&&live()&&current(await operatorSession(raw,offer))){
              const {checkStatus}=await import("./operator-evm.mjs");
              try{await checkStatus(raw,row,live);checked=true}catch{}
            }
          }
        }
      }else if(!canPoll(row)){
        return {row,checked:false};
      }else if(evmCheck(row)){
        // Optional module in the wallet, statically bundled into the alarm worker.
        const {checkStatus}=await import("./operator-evm.mjs");
        if(!live())return;
        try{await checkStatus(raw,row,live);checked=true}catch{} // Not finalized or another writer won.
      }else{
        const relay=s.route==="nostr-peer"&&peerStages.has(stage);
        if(relay){
          try{
            if(!active&&utxoProtocol(s.approved.get,s.approved.pay)!==null&&s.messages.length===2)
              replyAvailable=await hasReply(raw,s,live);
            else {
              await refreshPeer(raw,offer,s.route);
              if(active&&permit.envelope&&live()&&current(await operatorSession(raw,offer)))
                await auto.advanceSwap(raw,row,live);
            }
            checked=true;
          }catch{} // A relay outage must not prevent timeout discovery.
        }
        // Awaiting release has both a relay and a chain check. Never run
        // the second against a different step, even after an uncertain write.
        if(settlementStages.has(stage)&&live()){
          const sameStep=!relay||current(await operatorSession(raw,offer));
          if(sameStep&&live()){
            try{await monitor(raw,offer);checked=true}catch{} // Missing proof is not a confirmation.
          }
        }
      }
    }
    if(!live())return;
    const saved=await operatorSession(raw,offer);
    if(!live())return;
    if(current(saved))return {row,checked,replyAvailable};
    const [latest]=await resumeDrafts(raw,offer);
    if(!latest||latest.offer!==offer||latest.revision<revision)throw Error("Swap journal changed");
    if(live())return {row:latest,checked,replyAvailable:replyAvailable&&latest.revision===revision};
  });
}
