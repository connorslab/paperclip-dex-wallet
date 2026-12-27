import {transferReserve} from "./delegation.mjs";
// Called under the offer lock with a grant bound to this bid and settlement
// account. The settlement services own evidence checks and journal-before-send.
import {operatorSession} from "./recovery.mjs";
import {fundingQuote,planAction,executeAction,checkStatus,cancelDraft} from "./operator-evm.mjs";
import {noticeRetryLive} from "./operator-evm-flow.mjs";
import {feePreview,claimGasRequest} from "./operator-fees.mjs";
import {feeEstimate,gasPolicy} from "./operator-evm-gas.mjs";
import {monitor} from "./operator-settle.mjs";

const check=ok=>{if(!ok)throw Error("Automatic settlement unavailable")};
const wei=10000000000n;
function amount(value){
  check(typeof value==="string"&&/^[1-9][0-9]{0,77}$/.test(value));
  return BigInt(value);
}
function terms(s){
  const {approved:a,settlementAccount:d}=s;
  const paying=["ETH","USDC"].includes(a.pay),asset=paying?a.pay:a.get;
  check(!s.historyOnly&&s.verifiedOffer===true&&a.offer===s.offer&&a.network==="main"&&
    a.kind===7&&a.depth===6&&["BTC","XBT","LTC"].includes(paying?a.get:a.pay)&&
    (asset==="ETH"&&d.chain===1||asset==="USDC"&&d.chain===5042)&&
    a.destination===d.address&&d.external!==d.address);
  if(!paying)check(a.gasRequest===claimGasRequest(asset));
  return {a,d,paying,asset};
}

export async function evmQuote(raw,s,deposit){
  const {a,d,paying,asset}=terms(s);
  const approved=deposit===undefined?undefined:amount(deposit.total);
  const q=await fundingQuote(raw,s,approved,deposit===undefined?undefined:amount(deposit.gasLimit));
  check(q.address===d.address&&q.chain===d.chain&&q.shortfall===0n);
  // Assisted bids commit the maker gas ceiling in field 10. The claim
  // planner still requires a real, finalized credit before disclosure.
  if(!paying)return {gasLimit:a.gasRequest};
  if(approved!==undefined)check(!q.unsettled&&q.available>=approved&&q.required<=approved);
  return payerCost(s,q);
}
export function payerCost(s,q){
  const {a,d,paying,asset}=terms(s);
  check(paying&&q.address===d.address&&q.chain===d.chain);
  check(q.principal===amount(a.send)*wei&&q.fee===feePreview(asset,a.send).amount*wei&&
    q.required===q.principal+q.fee+q.gas);
  // Extra balance held against a refund spike is never signing authority.
  const {gas,cap}=gasPolicy(d.chain),rate=q.rate;
  const floor=feeEstimate(d.chain,q.gasPrice).refund*wei;
  const call=gas*rate,other=(2n*gas+transferReserve)*rate;
  check(rate>=q.gasPrice&&rate<=cap&&q.gas===other+(call>floor?call:floor));
  return {networkFee:String(other+call),charge:String(q.fee),total:String(q.required),
    gasLimit:String(call)};
}

function gas(fees,limit){
  const cost=amount(fees.gasLimit)*amount(fees.maxFeePerGas);
  check(cost===amount(fees.maxTotalFee)&&cost<=limit);
  return cost;
}

// A 21k transfer may fit the per-transaction limit at a much higher gas
// price. Bound that case by the remaining approved payer reserve as well.
function payerReserve(s,grant,cost){
  if(grant.networkFee===undefined)return;
  let spent=0n;
  for(const receipt of Object.values(s.ownerHistory??{})){
    const used=BigInt(receipt.gas),price=BigInt(receipt.price);
    check(used>=21000n&&price>0n);
    spent+=used*price;
  }
  if(s.transferHistory?.fee)spent+=amount(s.transferHistory.fee.gasCost);
  check(spent+cost<=amount(grant.networkFee));
}

// Only signed final transfers and owner payouts can be replayed. Their
// services verify the signature and transaction hash against the saved wire.
// Keep a fingerprint (never the wire) on the existing volatile grant so a
// worker restart or a new journal revision cannot reset the delay.
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
async function reserveReplay(raw,s,row,grant,valid,action,review){
  const payout=action==="payout",x=payout?s.ownerPayout:s.transferPending;
  const wire=payout?x.raw:x.signed;
  check(valid()&&Number.isSafeInteger(review.expires)&&Date.now()<review.expires&&
    typeof wire==="string"&&(payout?/^(?:[0-9a-f]{2})+$/:/^0x(?:[0-9a-f]{2})+$/).test(wire));
  const bytes=new TextEncoder().encode(JSON.stringify([payout?x.txid:x.hash,wire]));
  const pin=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),
    b=>b.toString(16).padStart(2,"0")).join("");
  check(valid()&&same(s,await operatorSession(raw,s.offer)));
  return navigator.locks.request("paperclip-wallet-view",async()=>{
    const session=chrome.storage.session;
    const {lockGrants,viewUntil,swapUnlock}=await session.get(["lockGrants","viewUntil","swapUnlock"]);
    const current=lockGrants?.[row.autoId],now=Date.now();
    check(valid()&&now<review.expires&&swapUnlock&&viewUntil>now&&current&&same(current,grant));
    const retries=current.evmRetry??={},prior=retries[action];
    check(!prior||prior.pin===pin&&Number.isSafeInteger(prior.attempts)&&prior.attempts>0&&
      Number.isSafeInteger(prior.next)&&now>=prior.next);
    const attempts=Math.min(5,(prior?.attempts??0)+1);
    const next=Math.min(current.until,now+Math.min(300000,30000*2**(attempts-1)));
    current.evmRetry={...retries,[action]:{pin,attempts,next}};
    await session.set({lockGrants});
  });
}

// At most one handoff per invocation. Reconcile pending transactions first.
export async function advanceEvm(raw,row,account,grant,live,backup){
  const {offer,stage,revision}=row;
  const {gasLimit,payoutLimit,until}=grant;
  const valid=()=>live()===true&&(until===undefined||Date.now()<until);
  if(!valid())return;
  const point=grant.releasePoint===undefined?undefined:{...grant.releasePoint};
  const s=await operatorSession(raw,offer);
  if(!valid()||!s||s.offer!==offer||s.stage!==stage||s.revision!==revision||
    s.route!=="nostr-peer"||s.historyOnly||s.messages[1].id!==row.bid)return;
  const {a,d,paying,asset}=terms(s);
  check(a.pay===row.pay&&a.get===row.asset&&a.send===row.send&&a.receive===row.receive&&
    d.address===row.destination&&d.external===row.recipient);
  // A fresh approval for an existing escrow can never initiate a new lock.
  if(point){
    check(paying&&!["escrow review","awaiting maker","draft"].includes(stage)&&
      typeof point.lock==="string"&&/^0x[0-9a-f]{64}$/.test(point.lock)&&
      typeof point.txid==="string"&&/^[0-9a-f]{64}$/.test(point.txid)&&
      Number.isSafeInteger(point.index)&&point.index>=0&&point.index<65536&&
      s.lock===point.lock&&s.ownerHistory?.lock?.hash===point.lock&&
      (!s.funding||s.funding.txid===point.txid&&(s.funding.vout??0)===point.index));
  }
  const status=()=>checkStatus(raw,row,valid);
  if(s.ownerPending||stage==="owner submission uncertain")return status();
  const payout=paying&&stage==="owner "+a.get+" recoverable";
  const completed=paying&&stage===a.get+" received";
  const unused=paying&&stage==="draft cancelled";
  const finalTransfer=completed||unused||paying&&stage==="owner refunded"||!paying&&stage===asset+" received";
  const transfer=s.transferPending;
  if(transfer&&!finalTransfer)return status();
  const saved=payout?s.ownerPayout:transfer;
  if(saved){
    try{return await status()}catch(error){
      // Confirmation may have committed before throwing. A lookup failure
      // alone never suffices: a fresh, exact retry plan is still mandatory.
      if(!valid()||s.pendingTx||s.imported||grant.mode!=="completion"||
        !Number.isSafeInteger(until)||!row.autoId||row.autoUntil!==until)throw error;
      if(payout){
        check(["signed","submitted","acknowledged"].includes(saved.status)&&
          row.payout===saved.status&&row.payoutHash===saved.txid);
      }else{
        check(["fee","withdraw"].includes(transfer.action)&&
          row.transfer===transfer.action&&row.transferHash===transfer.hash);
      }
      const prior=grant.evmRetry?.[payout?"payout":transfer.action];
      if(prior&&Date.now()<prior.next)return;
      check(same(s,await operatorSession(raw,offer))&&valid());
    }
  }
  if(paying&&["awaiting maker","escrow review"].includes(stage)&&s.deadline<Math.floor(Date.now()/1000)){
    // Reuses the local-only cancellation check. A pending, imported or
    // previously funded journal cannot be turned into an unused deposit.
    check(!s.lock&&!s.funding&&!s.ownerHistory&&!s.disclosed&&!s.settlement&&valid());
    return cancelDraft(raw,row,valid);
  }
  const limit=amount(gasLimit);
  const plan=async(action,archive)=>{
    check(valid());
    const review=await planAction(raw,row,valid,action,undefined,archive,paying?gasLimit:undefined);
    check(valid());
    return review;
  };
  const execute=async(action,review)=>{
    const p=review.plan??review;
    // Preparing a new encrypted notice advances the journal by one revision.
    check(valid()&&p.offer===offer&&(p.revision===revision||
      action==="notice"&&!s.ownerNotice&&p.revision===revision+1));
    if(saved){
      await reserveReplay(raw,s,row,grant,valid,action,review);
      check(valid()&&Date.now()<review.expires);
    }
    return executeAction(raw,row,valid,action,review);
  };

  if(payout){
    const x=s.ownerPayout;
    const p=await plan("payout");
    // The payout planner checks the finalized maker claim, unspent outpoint
    // and wallet derivation. Also bind the script to the unlocked view.
    check(p.action===(!x?"sign":x.status==="signed"?"broadcast":"retry")&&p.coin===a.get&&
      p.funding===s.funding.txid&&p.settlement===s.ownerSettlement.settlement&&
      p.vout===s.ownerSettlement.recovery.vout&&p.vout===(s.funding.vout??0)&&
      account.keys[a.get].flat().some(key=>key.script===p.destination)&&
      amount(p.fee)<=amount(payoutLimit)&&amount(p.amount)+amount(p.fee)===amount(a.receive)&&
      (!x||p.txid===x.txid&&p.wireHash===x.wireHash&&/^[0-9a-f]{64}$/.test(x.txid)&&
        /^[0-9a-f]{64}$/.test(x.wireHash)&&p.destination===x.destination&&p.fee===x.fee&&p.amount===x.amount));
    return execute("payout",p);
  }

  if(finalTransfer){
    if(s.transferHistory?.withdraw)return;
    if(completed)check(s.ownerPayout?.status==="confirmed");
    else if(unused)check(!s.lock&&!s.funding&&!s.ownerHistory&&!s.disclosed&&!s.settlement);
    else check(s.settlement);
    const action=completed&&!s.transferHistory?.fee?"fee":"withdraw";
    if(transfer)check(transfer.action===action&&transfer.review?.action===action&&
      transfer.review.offer===offer&&transfer.review.revision+1===revision&&
      /^0x[0-9a-f]{64}$/.test(transfer.hash));
    const p=await plan(action);
    check(p.action===action&&p.retry===!!transfer&&p.address===d.address&&p.chain===d.chain&&
      p.asset===asset&&gas(p.fees,limit)===amount(p.gasCost));
    if(transfer){
      const old=transfer.review;
      check(p.hash===transfer.hash&&(!old.retry||old.hash===p.hash)&&
        Number.isSafeInteger(p.nonce)&&p.nonce>=0&&Number.isSafeInteger(p.index)&&p.index===d.index&&
        ["nonce","address","destination","amount","chain","asset","index","gasCost"].every(k=>p[k]===old[k])&&
        same(p.fees,old.fees));
    }
    if(paying)payerReserve(s,grant,amount(p.gasCost));
    if(action==="fee"){
      const fee=feePreview(asset,a.send);
      check(p.destination===fee.address.toLowerCase()&&amount(p.amount)===fee.amount*wei&&
        (grant.charge===undefined||p.amount===grant.charge));
    }else check(p.destination===d.external&&amount(p.amount)+amount(p.gasCost)===amount(p.balance));
    return execute(action,p);
  }
  if(s.pendingTx||s.settlement||s.ownerPayout||s.ownerSettlement)return;
  if(!paying){
    if(stage!=="awaiting escrow release")return;
    // monitor verifies finalized credit (or the maker's refund) and advances
    // the journal. Never re-sign a disclosed claim, even after a lost reply.
    const result=await monitor(raw,offer);
    if(!valid()||s.disclosed||(await operatorSession(raw,offer)).revision!==revision)return result;
    const p=await plan("claim");
    check(p.chain===d.chain&&p.claimer===d.address&&p.asset===asset&&p.pay===a.pay&&
      p.receive===a.receive&&p.send===a.send&&p.lock===s.lock&&p.funding===s.funding.txid&&
      amount(p.cost)===BigInt(p.gas)*amount(p.maxFeePerGas)&&
      amount(p.cost)<=amount(p.limit)&&amount(p.limit)<=limit);
    return execute("claim",p);
  }
  if(s.disclosed)return;
  const owner=(action,review)=>{
    const p=review.plan;
    check(p.action===action&&p.chain===d.chain&&p.owner===d.address&&p.asset===asset&&
      p.atoms===a.send&&p.receive===a.receive&&p.bid===row.bid&&
      BigInt(p.value)===(action==="lock"?amount(a.send)*wei:0n)&&
      p.disclosesShare===(action==="refund"));
    payerReserve(s,grant,gas(review.fees,limit));
    if(action!=="lock")check(p.lock===s.lock);
    if(action==="release")check(typeof p.xbt==="string"&&/^[0-9a-f]{64}$/.test(p.xbt)&&
      (!point||p.xbt===point.txid&&(p.xbtVout??0)===point.index)&&
      (!s.funding||p.xbt===s.funding.txid&&(p.xbtVout??0)===(s.funding.vout??0)));
    return execute(action,review);
  };
  if(stage==="escrow review"){
    if(Date.now()>=Math.min(s.deadline,a.expires)*1000)return;
    const archive=await backup(raw);
    check(archive instanceof Blob&&archive.size>0);
    return owner("lock",await plan("lock",archive));
  }
  if(stage!=="owner locked"&&stage!=="owner released")return;
  const now=Math.floor(Date.now()/1000),{start,duration,deadline}=s.arc;
  const first=start+duration,locked=stage==="owner locked";
  check(Number.isSafeInteger(start)&&Number.isSafeInteger(deadline)&&duration===a.lock&&
    start<deadline&&deadline<first&&s.ownerHistory.lock.hash===s.lock);
  const delivery=s.ownerNotice?.delivery;
  if(locked&&!delivery&&now<deadline){
    const p=await plan("notice");
    check(p.lock===s.lock&&p.eventId&&Date.now()<p.expires);
    return execute("notice",p);
  }
  const early=locked&&s.xbtAnchor&&!s.ready&&!s.funding&&now>=deadline&&now<first-3600;
  const late=now>=first+duration&&now<first+2*duration-3600;
  if(locked&&delivery&&now<first-3600){
    // No txid hint: require the settlement service's verified joint output.
    let release;
    try{release=await plan("release")}
    catch(error){
      if(!valid())throw error;
      if(!point&&delivery.status==="uncertain"&&Date.now()<deadline*1000&&!s.ready&&!s.funding&&
        !s.ownerHistory.release&&!s.ownerHistory.refund&&Date.now()<(s.ownerNotice.event?.created_at+600)*1000){
        // Let a finalized settlement win. A failed read alone is never
        // authority to spend or to replace the original notice.
        try{return await status()}catch{
          return retryNotice(raw,s,row,grant,valid);
        }
      }
      if(!early)throw error;
    }
    if(release)return owner("release",release);
  }
  if(early||late){
    // A failed release lookup proves nothing. Only an independently verified
    // refund plan can authorize disclosure. Never fall back after execution.
    let refund;
    try{refund=await plan("refund")}
    catch(error){if(!valid())throw error;return status()}
    const {finalized,xbtScan}=refund.plan;
    // Only the native, anchored absence witness permits an early refund.
    // planAction authenticates it and executeAction repeats the scan.
    if(early)check(finalized>=deadline&&xbtScan?.observed>=deadline*1000&&xbtScan[a.get]?.chain===a.get&&
      xbtScan[a.get].headerVerified===true&&xbtScan[a.get].matches.length===0&&
      xbtScan[a.get].anchor.height===s.xbtAnchor.height&&xbtScan[a.get].anchor.hash===s.xbtAnchor.hash);
    else check(finalized>=first+duration);
    return owner("refund",refund);
  }
  return status();
}

async function retryNotice(raw,s,row,grant,valid){
  const {event,mid,delivery}=s.ownerNotice;
  check(valid()&&grant.mode==="completion"&&Number.isSafeInteger(grant.until)&&
    delivery.eventId===event.id&&row.notice===event.id&&row.noticeStatus==="uncertain");
  // Reconciliation may have committed a newer state before it threw.
  const latest=await operatorSession(raw,s.offer);
  check(valid()&&latest?.revision===s.revision&&JSON.stringify(latest)===JSON.stringify(s));
  const retry=noticeRetryLive(s,valid);
  check(retry());
  const p=await planAction(raw,row,retry,"notice");
  check(retry()&&p.offer===s.offer&&p.revision===s.revision&&p.lock===s.lock&&
    p.mid===mid&&p.eventId===event.id&&Date.now()<p.expires);
  return executeAction(raw,row,retry,"notice",p);
}
