import {lockReason,startRestriction} from "./lock-policy.mjs";
// Private offer review. Inputs come from the pending review, never from a
// page-supplied maker, settlement account, transport or approval.
import {armed,fundedUtxo,privateEvm,retryableBid} from "./operator-peer.mjs";
import {channel} from "./broadcast.mjs";
import {secp256k1 as ec} from "./crypto-lib.js";
import {openEvent} from "./envelope.mjs";
import {hex,unhex} from "./transaction.mjs";
import {hasOfferTime} from "./peer.mjs";
import {reviewMoneroOffer,moneroFill} from "./monero-negotiation.mjs";
import {verifyRecipient} from "./recipient.mjs";
import {operatorSession} from "./recovery.mjs";

// Only the public offer recipient is available before unlock. This preview
// key is never journaled. createMoneroSession repeats the full signed review
// with the derived taker identity before it prepares the bid.
const previewKey=hex(ec.getPublicKey(unhex(channel,32)));
const supported=armed===false && fundedUtxo===true && privateEvm===true;

export async function reviewMoneroEntry(pending,event,now=Date.now()) {
  const request=structuredClone(pending), ad=structuredClone(event);
  const {offer:o,recipient,expires,requested,invalidBudget}=request;
  const time=Math.floor(now/1000);
  if (!supported) return {reason:"This build supports Monero offer review only."};
  if (!Number.isSafeInteger(expires) || expires<=now || !hasOfferTime(o.expires,time))
    return {reason:"Choose a newer offer. A bid needs at least two minutes left."};
  if(invalidBudget||o.offerReceive!==undefined||o.offerSend!==undefined||o.offerMinimum!==undefined)
    return {adjustable:true,reason:"Choose an amount within the maker’s limits."};
  const lockError=startRestriction(o)||lockReason(o);
  if(lockError)return {reason:lockError};
  let fill;
  try{fill=moneroFill(o,requested)}catch{
    return {adjustable:true,reason:"Choose an amount within the maker’s limits at the advertised fixed price."};
  }
  const msg=await openEvent(ad,unhex(channel,32),time);
  if (msg.bound && !ad.tags.some(t=>t[0]==="bsx-bound" && t[1]==="2.2"))
    return {reason:"This offer is missing proof that the maker can reply to your bid. Choose another offer."};
  const maker=msg.signer;
  const {feeRate}=await reviewMoneroOffer(fill,ad,maker,previewKey,time);
  if (o.kind===5) {
    if (recipient) throw Error("Unexpected account for Monero offer");
    return {maker,fill,feeRate};
  }
  const paying=o.get==="XMR";
  if (!recipient) return {maker,fill,needsAccount:paying?"pay":"receive"};
  const account=await verifyRecipient(request,{[o.id]:ad},now);
  if (account.role!==(paying?"pay":"receive") || account.asset!==(paying?o.pay:o.get) ||
      expires>recipient.expires) throw Error("Wrong Monero account");
  return {maker,fill,account,external:account.address};
}

// The popup owns the trusted click, current review and address checkbox.
// Reverify after unlock. Reopening a matching journal never reseals a bid.
export async function openMoneroDraft(raw,pending,event,live,firstHeight) {
  const request=structuredClone(pending), ad=structuredClone(event);
  const {offer:o}=request;
  const current=()=>live() && Date.now()<request.expires && hasOfferTime(o.expires);
  if (!current()) throw Error("Expired Monero review");
  const {maker,fill,external,needsAccount,reason}=await reviewMoneroEntry(request,ad);
  if (reason || needsAccount || !maker || !current()) throw Error("Unavailable Monero draft");
  const {draftMonero,canResizeMoneroDraft}=await import("./operator-xmr.mjs");
  const {moneroRow,identity}=await import("./operator-xmr-auto.mjs");
  const existing=await operatorSession(raw,o.id);
  if (!current()) throw Error("Expired Monero review");
  const retry=retryableBid(existing);
  const resize=canResizeMoneroDraft(existing,fill);
  const s=existing&&!retry&&!resize?existing:
    await draftMonero(raw,fill,ad,maker,external,current,firstHeight,existing?.revision);
  if(retry){
    const id=await identity(existing);
    await navigator.locks.request("paperclip-wallet-view",async()=>{
      const {lockGrants={}}=await chrome.storage.session.get("lockGrants");
      if(lockGrants[id]?.id!==id||lockGrants[id].mode!=="completion")return;
      delete lockGrants[id];
      await chrome.storage.session.set({lockGrants});
    });
  }
  const a=s.approved;
  if(!current())throw Error("Expired Monero review");
  if (s.xmrVersion!==1 || s.offer!==o.id || a.maker!==maker ||
      a.get!==o.get || a.pay!==o.pay || a.receive!==fill.receive || a.send!==fill.send ||
      s.settlementAccount?.external!==external)
    throw Object.assign(Error("Different saved Monero swap"),{code:"SAVED_MONERO_SWAP"});
  return await moneroRow(s);
}
