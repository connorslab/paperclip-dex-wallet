import {startRestriction} from "./lock-policy.mjs";
// Private operator lane. Consent is bound to the original bid, not mutable
// peer replies. The worker checks the encrypted journal under the offer lock.
import {operatorSession} from "./recovery.mjs";
import {checkListing} from "./listing.mjs";
import {depositKey,requestDeposit} from "./settlement-deposit.mjs";
import {layout} from "./vault.mjs";
import {hex} from "./transaction.mjs";
import {armed,fundedUtxo,privateEvm} from "./operator-peer.mjs";
import {moneroSummary,publishMonero,checkMoneroPeer,confirmMoneroSweep} from "./operator-xmr.mjs";
import {xmrFunding} from "./operator-xmr-wallet.mjs";
import {quoteXmrChain,advanceXmrChain,pinnedLock,priorLockQuote} from "./operator-xmr-steps.mjs";
import {quoteXmrEvm,advanceXmrEvm,expiredXmrEvmBid} from "./operator-xmr-evm-steps.mjs";

const check=ok=>{if(!ok)throw Error("Monero settlement unavailable")};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const session=()=>chrome.storage.session;
const finished=s=>s.stage==="funding expired"||s.stage==="draft cancelled"||s.stage==="counterparty swipe"||
  (s.approved.kind===7?s.evmComplete===true:s.stage==="recovered"||s.stage===s.approved.get+" received");
const returnOnly=s=>s?.approved?.kind===7&&(s.xmrEvm?.expiredBid===true||expiredXmrEvmBid(s));
async function authorized(id,until,before){
  const {lockGrants,viewUntil,swapUnlock}=await session().get(["lockGrants","viewUntil","swapUnlock"]);
  const g=lockGrants?.[id];
  return !!(before&&swapUnlock&&before.id===swapUnlock.id&&String(before.iv)===String(swapUnlock.iv)&&
    viewUntil>Date.now()&&g?.id===id&&g.mode==="completion"&&g.until===until&&until>Date.now());
}
function eligible(s){
  return privateEvm&&fundedUtxo&&!armed&&s?.xmrVersion===1&&!s.historyOnly&&!finished(s)&&
    (s.stage==="draft"?!s.route:s.route==="nostr-peer")&&
    (s.approved.pay==="XMR")!==(s.approved.get==="XMR")&&
    (!["draft","awaiting maker","needs contract"].includes(s.stage)||Date.now()<s.deadline*1000||returnOnly(s));
}
export async function identity(s){
  const a=s.approved;
  const fields=["monero-v1",s.network,s.offer,s.offerEvent.id,a.bid,a.maker,a.taker,a.kind,a.pay,
    a.get,a.send,a.receive,a.lock,s.deadline,s.firstHeight,s.nonce,s.settlementAccount];
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify(fields)))));
}
function matches(raw,s,r){
  check(eligible(s)&&s.network==="main-v1-"+layout(raw)&&s.offer===r.offer&&s.revision===r.revision&&
    s.stage===r.stage&&s.approved.bid===r.bid&&s.approved.pay===r.pay&&s.approved.get===r.asset&&
    s.approved.send===r.send&&s.approved.receive===r.receive&&!r.historyOnly);
}
// Only the authenticated background poll can distinguish a monitoring
// grant from a funding reservation. Never infer this from a hidden alert.
export function checkedUnusedFunding(s,grant,now=Date.now()){
  const at=s?.inputsUnspentAt,a=s?.approved,q=grant?.chain;
  if(s?.fundingClosed!==true||s.lockObserved||s.historyOnly||s.imported||s.pending||
     s.stage!=="chain lock pending"||s.route!=="nostr-peer"||s.receipt!=="Submission uncertain"||
     s.chainTx?.lock?.state!=="uncertain"||!s.lock||s.chainTx.lock.txid!==s.lock||
     Object.keys(s.chainTx).length!==1||s.lockDepth||s.xmrTxid||s.payment||s.outbox?.length||
     a?.kind!==5||a.get!=="XMR"||!["BTC","XBT","LTC"].includes(a.pay)||
     !s.funding||!q||q.bid!==a.bid||q.offer!==s.offer||q.pay!==a.pay||!same(q.input,s.funding)||
     !Number.isSafeInteger(s.deadline)||s.deadline<=0||!Number.isSafeInteger(at)||
     at<s.deadline*1000||at>now||now-at>=300000)return;
  const points=(q.input.inputs??[q.input]).map(i=>i.txid+":"+i.vout);
  return {bid:a.bid,offer:s.offer,pay:a.pay,at,until:grant.until,points};
}
export async function moneroRow(s){
  const row=moneroSummary(s);
  if(returnOnly(s))row.returnOnly=true;
  if(!eligible(s))return row;
  row.approvals=true;
  const id=await identity(s);
  const {swapUnlock,viewUntil,lockGrants}=await session().get(["swapUnlock","viewUntil","lockGrants"]);
  const g=lockGrants?.[id];
  // A new, return-only review can recover an unused deposit after the
  // original monitoring period. Never extend a settlement grant in place.
  if(row.returnOnly&&g?.chain?.returnOnly&&g.until>row.monitorUntil&&
    Number.isSafeInteger(g.until)&&g.until<=Date.now()+1200000)row.monitorUntil=g.until;
  if(swapUnlock&&viewUntil>Date.now()&&g?.mode==="completion"&&g.id===id&&g.until===row.monitorUntil&&g.until>Date.now()){
    row.autoUntil=g.until;
    row.autoId=id;
  }
  if(!row.autoId&&row.route==="nostr-peer"&&!row.returnOnly&&!s.imported&&row.monitorUntil>Date.now()&&
    (s.resumeApproval?.id===id||pinnedLock(s)))row.resumePending=true;
  if(checkableReturn(row)){
    row.returnKey=id;
    const {returnChecks}=await session().get("returnChecks");
    const last=returnChecks?.[id];
    if(last&&last.revision===row.revision){
      row.returnChecked=last.at;
      if(last.empty)row.emptyReturnUntil=last.at+600000;
    }
  }
  return row;
}

// A verified zero hides only the reminder for this bid and revision. Keep the
// journal intact so a late deposit can still be found and returned.
export function checkableReturn(row){
  return row.monero&&row.returnOnly&&row.approvals&&row.settlementAccount&&
    !row.historyOnly&&!row.evmComplete&&!row.evmPending&&!row.autoId&&!row.autoPaused&&
    !row.lock&&!row.xmrTxid&&!row.settlement&&!row.transfer&&!row.pendingAction&&
    ["draft","awaiting maker","evm unused deposit"].includes(row.stage);
}
export async function checkReturn(raw,row,live){
  if(!checkableReturn(row)||!row.returnKey)return quoteMonero(raw,row,null);
  const at=Date.now(),{swapUnlock:login}=await session().get("swapUnlock");
  const id=row.returnKey,d=row.settlementAccount;
  let quote,pending,empty=false;
  try{
    quote=await quoteMonero(raw,row,null);
    const {chain}=quote;
    check(quote.id===id&&chain.address===d.address&&chain.external===d.external&&
      chain.chain===d.chain&&chain.index===d.index&&chain.returnOnly===true);
    const key=depositKey(d);
    pending=!!(await chrome.storage.local.get(key))[key];
    empty=chain.available==="0"&&chain.returnAmount==="0"&&chain.nonce===0&&!chain.unsettled&&!pending;
  }finally{
    // An unsuccessful recheck also invalidates an earlier zero. Record the
    // attempt so an unavailable endpoint cannot starve other accounts.
    if(login&&live())await navigator.locks.request("paperclip-wallet-view",async()=>{
      const {swapUnlock,viewUntil,returnChecks={}}=await session().get(["swapUnlock","viewUntil","returnChecks"]);
      if(!live()||!swapUnlock||swapUnlock.id!==login.id||String(swapUnlock.iv)!==String(login.iv)||
         !(viewUntil>Date.now())||returnChecks[id]?.at>at)return;
      returnChecks[id]={at,revision:row.revision,empty};
      await session().set({returnChecks});
      row.returnChecked=at;
      if(empty)row.emptyReturnUntil=at+600000;
      else delete row.emptyReturnUntil;
    });
  }
  return {...quote,empty:empty&&row.returnChecked===at,pending};
}
function feeLimit(row){
  const cap=BigInt(row.pay==="XMR"?row.send:row.receive)/20n;
  check(cap>0n);
  return String(cap>10000000000n?10000000000n:cap);
}

// Rebuild session authority from this wallet's authenticated journal only.
// The caller owns the offer lock. A login alone cannot authorize a new bid.
export async function resumeMonero(raw,row,login,live){
  if(!row.resumePending||!login||!live())return;
  const s=await operatorSession(raw,row.offer);
  matches(raw,s,row);
  const current=await moneroRow(s);
  if(!current.resumePending||current.autoId||s.stage==="draft"||s.imported||s.historyOnly)return;
  const id=await identity(s),until=current.monitorUntil;
  let grant=s.resumeApproval;
  const migrate=grant===undefined&&pinnedLock(s);
  if(migrate)grant={id,until,mode:"completion",chain:await priorLockQuote(raw,s),xmrFee:feeLimit(current)};
  check(grant?.id===id&&grant.mode==="completion"&&grant.until===until&&Number.isSafeInteger(until)&&
    grant.chain.offer===s.offer&&grant.chain.bid===current.bid&&!grant.chain.returnOnly&&
    grant.xmrFee===feeLimit(current)&&same(s,await operatorSession(raw,s.offer)));
  return navigator.locks.request("paperclip-wallet-view",async()=>{
    const {lockGrants={},swapUnlock:v,viewUntil}=await session().get(["lockGrants","swapUnlock","viewUntil"]);
    const valid=()=>live()&&v&&v.id===login.id&&String(v.iv)===String(login.iv)&&viewUntil>Date.now()&&until>Date.now();
    if(!valid()||lockGrants[id])return;
    if(migrate){
      s.resumeApproval=grant;
      await operatorSession(raw,s.offer,s);
    }
    if(!valid())return;
    lockGrants[id]=grant;
    await session().set({lockGrants});
    return grant;
  });
}

export async function quoteMonero(raw,row,account,reviewedFees,excluded){
  const s=await operatorSession(raw,row.offer);
  matches(raw,s,row);
  if(s.stage==="draft"&&!returnOnly(s))check(!startRestriction(s.approved));
  check(!(await moneroRow(s)).autoId);
  // Bound the wallet fee to 5% of the XMR leg and at most 0.01 XMR.
  const xmrFee=feeLimit(row);
  const chain=await (s.approved.kind===5?quoteXmrChain:quoteXmrEvm)(raw,s,account,s.approved.kind===5?excluded:reviewedFees);
  check((chain.returnOnly===true)===returnOnly(s)&&chain.offer===row.offer&&chain.bid===row.bid);
  let balance;
  if(s.stage==="draft"&&s.approved.pay==="XMR"&&chain.returnOnly!==true){
    const expires=Math.min(s.approved.expires,s.deadline)*1000;
    check(Date.now()<expires);
    balance=await xmrFunding(raw,account,s.approved.send,xmrFee);
    check(Date.now()<expires);
  }
  return {id:await identity(s),xmrFee,...balance,chain,until:Date.now()+60000};
}
// Bind both single and split deposits to the same journal and fee limits.
// The watcher verifies finalized funds before approving the bid.
export async function moneroFundingConsent(raw,row,quote,login){
  const {chain}=quote,d=row.settlementAccount;
  check(login&&row.monero&&row.stage==="draft"&&row.approvals&&!row.route&&!row.historyOnly&&
    !row.returnOnly&&!chain.returnOnly&&!chain.unsettled&&chain.nonce===0&&
    d?.address===chain.address&&d.external===chain.external&&d.chain===chain.chain&&
    BigInt(chain.shortfall)>0n&&BigInt(chain.available)+BigInt(chain.shortfall)===BigInt(chain.required));
  const fresh=await quoteMonero(raw,row,null,chain);
  check(fresh.id===quote.id&&same(fresh.chain,chain)&&fresh.xmrFee===quote.xmrFee&&
    fresh.xmrRequired===quote.xmrRequired&&(row.pay!=="XMR"||fresh.xmrShortfall==="0"&&quote.xmrShortfall==="0"));
  return {monero:true,id:quote.id,login,until:row.expires*1000,bid:row.bid,offer:row.offer,
    revision:row.revision,total:chain.required,quote};
}

// Called under the popup's offer lock after a trusted click. Only the
// extension worker receives the consent. The provider sees a native transfer.
export async function fundMonero(raw,row,quote,live){
  const expires=Math.min(row.expires*1000,quote.until);
  const valid=()=>live()&&Date.now()<expires;
  const {swapUnlock,viewUntil,depositBids}=await session().get(["swapUnlock","viewUntil","depositBids"]);
  check(valid()&&swapUnlock?.iv?.length&&viewUntil>Date.now()&&!depositBids?.[row.offer]);
  const s=await operatorSession(raw,row.offer);
  matches(raw,s,row);
  await checkListing(s,msg=>globalThis.paperclip.dispatch(msg));
  check(valid());
  const consent=await moneroFundingConsent(raw,row,quote,String(swapUnlock.iv));
  const current=await session().get(["swapUnlock","viewUntil"]);
  check(valid()&&current.viewUntil>Date.now()&&current.swapUnlock?.id===swapUnlock.id&&
    String(current.swapUnlock.iv)===consent.login);
  return requestDeposit(row.settlementAccount,quote.chain,expires,consent).catch(()=>"unknown");
}

export async function approveMonero(raw,row,account,quote,live,excluded){
  const {swapUnlock:before}=await session().get("swapUnlock");
  const valid=()=>live()&&Date.now()<quote.until;
  check(before&&valid());
  const next=await quoteMonero(raw,row,account,quote.chain,excluded);
  check(next.id===quote.id&&next.xmrFee===quote.xmrFee&&same(next.chain,quote.chain)&&
    (next.chain.shortfall??"0")==="0"&&valid());
  const s=await operatorSession(raw,row.offer);
  matches(raw,s,row);
  if(s.stage==="draft"&&s.approved.pay==="XMR"&&next.chain.returnOnly!==true)
    check(next.xmrRequired===quote.xmrRequired&&next.xmrShortfall==="0"&&quote.xmrShortfall==="0");
  let {monitorUntil}=moneroSummary(s);
  if(next.chain.returnOnly&&monitorUntil<=Date.now())monitorUntil=Date.now()+1200000;
  check(Number.isSafeInteger(monitorUntil)&&monitorUntil>Date.now());
  const grant={id:next.id,xmrFee:next.xmrFee,chain:next.chain,mode:"completion",until:monitorUntil};
  const authorize=()=>navigator.locks.request("paperclip-wallet-view",async()=>{
    const {swapUnlock:v,viewUntil,lockGrants={}}=await session().get(["swapUnlock","viewUntil","lockGrants"]);
    check(valid()&&v&&v.id===before.id&&String(v.iv)===String(before.iv)&&viewUntil>Date.now()&&
      (!lockGrants[next.id]||next.chain.returnOnly&&lockGrants[next.id].until<=Date.now()));
    if(!next.chain.returnOnly&&!same(s.resumeApproval,grant)){
      s.resumeApproval=grant;
      await operatorSession(raw,s.offer,s);
      check(valid());
    }
    lockGrants[next.id]=grant;
    await session().set({lockGrants});
  });
  check((next.chain.returnOnly===true)===returnOnly(s));
  if(s.stage==="draft"&&!next.chain.returnOnly)
    await publishMonero(raw,s,valid,()=>authorized(next.id,monitorUntil,before),authorize,grant);
  else await authorize();
}
export async function stopMonero(raw,row){
  const s=await operatorSession(raw,row.offer);
  matches(raw,s,row);
  const id=await identity(s);
  check(id===row.autoId);
  return navigator.locks.request("paperclip-wallet-view",async()=>{
    const {lockGrants={}}=await session().get("lockGrants");
    check(lockGrants[id]?.until===row.autoUntil);
    s.resumeApproval=false;
    await operatorSession(raw,s.offer,s);
    delete lockGrants[id];
    await session().set({lockGrants});
  });
}
export async function advanceMonero(raw,row,live){
  const s=await operatorSession(raw,row.offer);
  matches(raw,s,row);
  const {autoId,autoUntil}=await moneroRow(s);
  if(!autoId||autoId!==row.autoId||!live())return;
  const {swapUnlock,lockGrants}=await session().get(["swapUnlock","lockGrants"]);
  const grant=lockGrants?.[autoId];
  const valid=()=>live()===true&&Date.now()<autoUntil;
  check(valid()&&grant?.id===autoId&&grant.until===autoUntil&&grant.mode==="completion");
  const permitted=()=>authorized(autoId,autoUntil,swapUnlock);
  if(!await permitted()||!valid())return;
  // An expired, unaccepted EVM bid may only return its unused deposit.
  if(returnOnly(s))return advanceXmrEvm(raw,s,grant,valid);
  check(!grant.chain.returnOnly);
  if(s.outbox.length){
    // A settlement notice may have reached its recipient despite a lost
    // relay acknowledgement. Once its envelope expires, resume chain checks
    // and timeout recovery. Never infer delivery or reseal an expired notice.
    const event=s.outbox[0];
    if(s.stage==="contract notice"&&s.acceptedAt&&s.outbox.length===1&&
      Number.isSafeInteger(event.created_at)&&Date.now()>=(event.created_at+3600)*1000){
      check(await permitted()&&same(s,await operatorSession(raw,s.offer))&&valid());
      s.expiredNotice=event.id;
      s.outbox=[];
      s.receipt="Notice expired · Checking settlement";
      await operatorSession(raw,s.offer,s);
      return s;
    }
    return publishMonero(raw,s,valid,permitted);
  }
  if(s.stage==="awaiting maker")return checkMoneroPeer(raw,s,valid);
  if(s.stage==="monero sweep submitted")return confirmMoneroSweep(raw,s,valid);
  const advance=s.approved.kind===5?advanceXmrChain:advanceXmrEvm;
  return advance(raw,s,grant,valid);
}
