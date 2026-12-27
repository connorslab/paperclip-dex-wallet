// Private extension UI service. Only the caller supplies the dedicated
// account signer, native bridge, approved readers and authorization lifetime.
import {needsHeader} from "./negotiated.mjs";
import {operatorSession} from "./recovery.mjs";
import {sha256,ripemd160,schnorr} from "./crypto-lib.js";
import {hex,unhex,concat,lockOutput} from "./transaction.mjs";
import {scriptFor} from "./joint-payment.mjs";
import {checkUtxoDeposit} from "./trusted-input.mjs";
import {verifyInclusion} from "./preflight.mjs";
import {walletScript} from "./engine.mjs";
import {verifyPayerTranscript} from "./operator-evm-notice.mjs";
import {minedResponse,orderedTransfer,indexedTransfer} from "./operator-evm-owner-rpc.mjs";
import {importedRow} from "./operator-evm-owner-journal.mjs";
import {validIndex,scanRequest,verifiedScan} from "./operator-evm-owner.mjs";
import {planPayer,executePayer,recoverFinalizedOwner,prepareOwnerNotice,
  confirmOwnerSettlement} from "./operator-evm-owner-execute.mjs";

const check=ok=>{if(!ok)throw Error("Payer verification failed")};
const live=io=>check(io.live()===true);
const id=x=>typeof x==="string"&&/^[0-9a-f]{64}$/.test(x)&&BigInt("0x"+x)>0n;
const txHash=x=>typeof x==="string"&&x.startsWith("0x")&&id(x.slice(2));
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const absent=x=>x==null||x==="";
const clock=()=>Math.floor(Date.now()/1000);
const releases=new Map(),notices=new Map();

function remember(map,offer,entry){
  map.set(offer,entry);
  setTimeout(()=>{if(map.get(offer)===entry)map.delete(offer)},Math.max(0,entry.expires-Date.now()));
}
function account(s){
  const a=s.approved,address=s.settlementAccount?.address;
  check(!s.historyOnly&&!s.pendingTx&&!s.transferPending&&!s.ownerPayout&&
    a.offer===s.offer&&a.network==="main"&&a.kind===7&&
    ["BTC","XBT","LTC"].includes(a.get)&&a.depth===6&&((a.pay==="ETH"&&s.arc.chain===1)||(a.pay==="USDC"&&s.arc.chain===5042))&&
    typeof address==="string"&&/^0x[0-9a-f]{40}$/.test(address)&&BigInt(address)>0n&&
    a.destination===address&&s.arc.owner===address&&
    (s.settlementAccount.chain===undefined||s.settlementAccount.chain===s.arc.chain));
}
async function current(raw,input,io){
  const expected=structuredClone(input);
  live(io);
  const s=await operatorSession(raw,expected.offer);
  check(s&&s.revision===expected.revision&&equal(s,expected));
  account(s);
  live(io);
  return s;
}
function sources(io){
  const readers=[...io.readers];
  check(readers.length===2&&readers[0]!==readers[1]&&readers.every(r=>typeof r==="function"));
  return readers.map(read=>async(...args)=>{
    live(io);
    const value=await read(...args);
    live(io);
    return minedResponse(args[0],value);
  });
}

// Locate a positive candidate only. No lookup failure or Electrum response
// participates in the separate refund decision.
export async function findPayerOutput(s,io,hint){
  live(io);
  check(absent(hint)||id(hint));
  if(s.funding){
    check(!hint||hint===s.funding.txid);
    return {txid:s.funding.txid,index:s.funding.vout??0};
  }
  if(s.approved.get==="XBT"&&s.xbtAnchor!==undefined){
    const point=verifiedScan(s,await io.native(scanRequest(s)),Date.now());
    live(io);
    check(!hint||point.txid===hint);
    return point;
  }
  const {servers={}}=await chrome.storage.local.get("servers");
  const coin=s.approved.get;
  const wallet={type:"wallet",coin,endpoint:servers[coin]||defaults[coin]};
  const script=scriptFor(unhex(s.joint,33));
  live(io);
  const history=await io.native({...wallet,op:"swap-history",script});
  live(io);
  check(!history.error&&Array.isArray(history.rows));
  const rows=history.rows.filter(r=>!hint||r.txid===hint);
  check(rows.length===1);
  const {txid,height}=rows[0];
  check(id(txid)&&Number.isSafeInteger(height)&&height>0);
  const prev=await io.native({...wallet,op:"previous",txid,height});
  live(io);
  check(!prev.error);
  const out=lockOutput(unhex(prev.raw),script,BigInt(s.approved.receive));
  check(out.txid===txid);
  return {txid,index:out.vout,height};
}

async function output(s,io,hint){
  const {txid,index,height}=typeof hint==="string"?{txid:hint,index:s.funding?.vout??0}:hint;
  check(id(txid)&&validIndex(index)&&(!s.funding||s.funding.txid===txid&&(s.funding.vout??0)===index));
  live(io);
  const coin=s.approved.get;
  const point={type:coin.toLowerCase()+"-output",txid,index};
  const reply=await io.native({...point});
  live(io);
  const proof=structuredClone({observed:reply?.observed,[coin]:reply?.[coin]});
  const n=proof[coin];
  check(!reply.error&&n?.headerVerified===true&&n.amount===s.approved.receive&&(!s.funding||s.funding.raw===n.raw)&&
    (height===undefined||height===n.height-n.depth+1));
  checkUtxoDeposit(coin,point,scriptFor(unhex(s.joint,33)),proof);
  return proof;
}

function refundWindow(plan){
  const [first,second,third]=plan.deadlines;
  check(plan.action==="refund"&&plan.disclosesShare===true&&clock()<plan.expires&&
    (plan.xbtScan?plan.stage===1&&plan.finalized>=plan.deadline&&plan.expires<=first-3600:
      plan.finalized>=second&&plan.expires<=third-3600));
}
export async function reviewPayer(raw,s,action,io,xbtTxid){
  try{
    const fees=structuredClone(io.fees);
    s=await current(raw,s,io);
    check(["lock","release","refund"].includes(action)&&!s.ownerPending&&!s.disclosed&&!s.settlement);
    const proof=action==="release"?{xbt:await output(s,io,xbtTxid)}:{};
    const review=await planPayer(raw,s,action,fees,{readers:sources(io),live:io.live,native:io.native},proof);
    live(io);
    if(action==="refund")refundWindow(review.plan);
    if(proof.xbt){
      // Keep the original timestamp for exact replay of the reviewed view.
      // The UI only gets the public outpoint and the approved EVM terms.
      const expires=Math.min(review.plan.expires*1000,proof.xbt.observed+60000);
      remember(releases,s.offer,{digest:review.digest,proof,expires});
    }else releases.delete(s.offer);
    return review;
  }catch{throw Error("Payer review unavailable. Check account, finality, fees and funding.")}
}

export async function sendPayer(raw,s,review,io){
  let proof={},capabilities;
  try{
    review=structuredClone(review);
    s=await current(raw,s,io);
    const p=review.plan,{sign,deliverSigned}=io;
    check(p.offer===s.offer&&p.revision===s.revision&&p.owner===s.settlementAccount.address&&
      p.chain===s.arc.chain&&typeof sign==="function"&&typeof deliverSigned==="function"&&
      !s.ownerPending&&!s.disclosed&&!s.settlement);
    if(p.action==="refund")refundWindow(p);
    const refresh=async()=>{
      const entry=releases.get(s.offer);
      check(entry&&entry.digest===review.digest&&Date.now()<entry.expires&&
        p.xbt===entry.proof.xbt[s.approved.get].txid&&(p.xbtVout??0)===entry.proof.xbt[s.approved.get].index);
      const fresh=await output(s,io,{txid:p.xbt,index:p.xbtVout??0});
      check(fresh[s.approved.get].raw===entry.proof.xbt[s.approved.get].raw&&Date.now()<entry.expires);
      return entry.proof;
    };
    if(p.action==="release")proof=await refresh();
    capabilities={readers:sources(io),live:io.live,native:io.native,deliverSigned,sign:async request=>{
      live(io);
      check(request.address===s.settlementAccount.address&&request.action===p.action);
      const signature=await sign(request);
      live(io);
      if(p.action==="release")await refresh();
      return signature;
    }};
  }catch{throw Error("Payer authorization refused")}
  // executePayer distinguishes a refused signature from uncertain delivery.
  return executePayer(raw,s,review,capabilities,proof);
}

async function settlement(raw,s,io,readers,hash,xbt){
  const coin=s.approved.get,claim=s.ownerHistory?.release?.sameBlockClaim;
  if(!claim&&!xbt?.[coin].index)return confirmOwnerSettlement(raw,s.offer,s.revision,readers,{hash,xbt});
  const prior=s.ownerSettlement;
  check((!hash||!claim||hash===claim.hash)&&(!hash||!prior||hash===prior.settlement)&&
    (prior?s.stage==="owner "+coin+" recoverable":s.stage==="owner released"||!claim&&s.stage==="owner locked")&&
    (!claim||s.funding)&&!await importedRow(raw,s));
  await verifyPayerTranscript(raw,{...s,ownerSettlement:undefined},"release");
  const {result:transfer,claimKey,height,hash:block}=claim?await orderedTransfer(raw,s,readers):
    await indexedTransfer(raw,s,readers,hash??prior?.settlement);
  const n=xbt[coin],script=scriptFor(unhex(s.joint,33));
  check(n.headerVerified===true&&n.amount===s.approved.receive&&(!s.funding||
    n.txid===s.funding.txid&&n.raw===s.funding.raw&&n.index===(s.funding.vout??0)));
  const {amount}=checkUtxoDeposit(coin,{txid:n.txid,index:n.index},script,xbt);
  verifyInclusion(coin,{txid:n.txid,vout:n.index,amount,script},{coin,raw:n.raw,pos:n.pos,
    branch:n.branch,height:n.height,tip:n.hash,at:n.height-n.depth+1,
    root:hex(unhex(n.origin,coin==="XBT"?164:80).slice(36,68).reverse())},n,6);
  const record={outcome:"claimed",settlement:transfer.settlement,swap:transfer.id,transfer,
    bid:s.messages[1].id,lock:s.lock,chain:s.arc.chain,recovery:{coin,txid:n.txid,
      vout:n.index,script,amount:n.amount,claimKey,destination:await walletScript(raw,coin)}};
  live(io);
  if(prior)check(equal(prior,record));
  else{
    s.funding??={txid:n.txid,raw:n.raw,vout:n.index};
    s.ownerSettlement=record;
    s.ownerConfirmation={height,block};
    s.stage="owner "+coin+" recoverable";
    s.receipt="EVM claim confirmed. Verify "+coin+" recovery.";
    await operatorSession(raw,s.offer,s);
  }
  return {offer:s.offer,revision:s.revision,stage:s.stage,...record};
}

export async function checkPayer(raw,s,io,{hash,xbtTxid}={}){
  try{
    s=await current(raw,s,io);
    const readers=sources(io);
    if(absent(hash))hash=undefined;
    check(hash===undefined||txHash(hash));
    if(s.ownerPending){
      const {plan,digest}=s.ownerPending.review;
      check(plan.owner===s.settlementAccount.address&&plan.chain===s.arc.chain&&plan.offer===s.offer&&
        s.stage==="owner submission uncertain");
      const result=await recoverFinalizedOwner(raw,s.offer,digest,readers,hash);
      // The owner hash identifies the pending action, never the maker claim.
      // A fast claim can already be finalized when setReady is reconciled.
      if(result.claimSeen){
        const released=await operatorSession(raw,s.offer);
        check(released.revision===result.revision&&released.ready===result.hash&&
          plan.action==="release"&&released.funding?.txid===plan.xbt&&
          (released.funding.vout??0)===(plan.xbtVout??0));
        account(released);
        try{
          const xbt=await output(released,io,plan.xbt);
          return await settlement(raw,released,io,readers,undefined,xbt);
        }catch{
          // The release is durable. A later check can supply the exact
          // maker hash if the bounded log lookup or proof was unavailable.
          return {offer:s.offer,...result,settlementPending:true};
        }
      }
      return {offer:s.offer,...result};
    }
    const txid=absent(xbtTxid)?s.funding?.txid:xbtTxid;
    const xbt=s.stage==="owner refunded"?undefined:await output(s,io,txid);
    return await settlement(raw,s,io,readers,hash,xbt);
  }catch{throw Error("Payer confirmation unavailable. Check finalized receipts and the funding outpoint.")}
}

// planAction and executeAction pass the caller's live function through to
// both operations. Only the completion driver scopes it to a saved attempt.
// A manual review, another offer or a later revision cannot inherit it.
const retries=new WeakMap();
export function noticeRetryLive(s,live){
  const {event,delivery,mid}=s.ownerNotice;
  check(delivery.status==="uncertain"&&delivery.eventId===event.id&&id(event.id)&&
    Number.isSafeInteger(delivery.at)&&delivery.at>=event.created_at*1000&&delivery.at<=Date.now());
  const end=Math.min(event.created_at+600,s.arc.deadline)*1000;
  const valid=()=>live()===true&&Date.now()<end;
  retries.set(valid,{offer:s.offer,revision:s.revision,lock:s.lock,bid:s.messages[1].id,
    mid,event:structuredClone(event),delivery:structuredClone(delivery)});
  return valid;
}
export function validateNotice(s,event,mid,io){
  const {pubkey,created_at,kind,tags,content,sig}=event;
  const retry=retries.get(io.live);
  if(retry){
    check(s.offer===retry.offer&&s.revision===retry.revision&&s.lock===retry.lock&&
      s.messages[1].id===retry.bid&&mid===retry.mid&&equal(event,retry.event)&&
      equal(s.ownerNotice?.delivery,retry.delivery)&&!s.funding&&!s.ownerHistory?.release&&!s.ownerHistory?.refund);
  }else check(!s.ownerNotice?.delivery);
  check(s.route==="nostr-peer"&&s.stage==="owner locked"&&!s.ownerSettlement&&
    !s.ownerPending&&!s.disclosed&&!s.settlement&&!s.ready&&
    kind===4859&&Number.isSafeInteger(created_at)&&created_at<=clock()&&clock()<created_at+600&&
    clock()<s.arc.deadline&&equal(tags,[["t","bsx"],["expiration",String(created_at+3600)]])&&
    typeof content==="string"&&content.length<=8192&&id(event.id));
  const packed=JSON.stringify([0,pubkey,created_at,kind,tags,content]);
  const digest=sha256(new TextEncoder().encode(packed));
  check(hex(digest)===event.id&&schnorr.verify(unhex(sig,64),digest,unhex(pubkey,32)));
  const bytes=Uint8Array.from(atob(content),c=>c.charCodeAt(0));
  check(bytes.length>108&&bytes[8]===2&&bytes[9]===(needsHeader(s.approved)?3:2)&&
    mid===hex(concat(bytes.slice(11,19).reverse(),ripemd160(bytes.slice(8)))));
}

export async function noticePayer(raw,s,io){
  try{
    s=await current(raw,s,io);
    check(s.route==="nostr-peer");
    if(s.ownerNotice?.delivery||retries.has(io.live)){
      check(s.ownerNotice?.delivery);
      validateNotice(s,s.ownerNotice.event,s.ownerNotice.mid,io);
    }
    const n=await prepareOwnerNotice(raw,s.offer,s.revision,sources(io));
    live(io);
    check(n.lock===s.lock&&n.revision===s.revision+(s.ownerNotice?0:1));
    validateNotice(s,n.event,n.mid,io);
    const expires=Math.min(Date.now()+60000,(n.event.created_at+600)*1000,s.arc.deadline*1000);
    const review={offer:s.offer,revision:n.revision,lock:n.lock,mid:n.mid,eventId:n.event.id,expires};
    remember(notices,s.offer,Object.freeze(review));
    return review;
  }catch{throw Error("Lock notice unavailable")}
}

// A matching signed envelope is positive relay evidence, even in a
// truncated batch. Compare all fields without relying on JSON key order.
async function relayed(native,event){
  const reply=await native({type:"nostr-peer",since:event.created_at});
  check(!reply.error&&Array.isArray(reply.events)&&reply.events.length<=256);
  const seen=reply.events.find(e=>e?.id===event.id);
  if(!seen){check(reply.complete===true);return false}
  check(Object.keys(event).every(key=>equal(seen[key],event[key])));
  return true;
}

export async function relayPayer(raw,s,io,eventId){
  let attempted=false;
  try{
    s=await current(raw,s,io);
    const n=notices.get(s.offer),native=io.native;
    const valid=()=>{
      live(io);
      check(notices.get(s.offer)===n&&Date.now()<n.expires);
    };
    check(n&&id(eventId)&&eventId===n.eventId&&s.revision===n.revision&&s.lock===n.lock&&
      s.ownerNotice?.event.id===eventId&&s.ownerNotice.mid===n.mid&&typeof native==="function");
    valid();
    validateNotice(s,s.ownerNotice.event,n.mid,io);
    const seen=s.ownerNotice.delivery&&await relayed(native,s.ownerNotice.event);
    valid();
    const verified=await prepareOwnerNotice(raw,s.offer,s.revision,sources(io));
    check(verified.revision===n.revision&&verified.mid===n.mid&&verified.lock===n.lock&&
      equal(verified.event,s.ownerNotice.event));
    valid();
    if(!seen){
      // Compare-and-set before every handoff, including the identical
      // ciphertext after a lost reply. Never reuse a review after a write.
      s.ownerNotice.delivery={eventId,status:"uncertain",at:Date.now()};
      s.receipt="Lock notice delivery uncertain";
      await operatorSession(raw,s.offer,s);
      attempted=true;
      await current(raw,s,io);
      valid();
      notices.delete(s.offer);
      const ack=await native({type:"nostr-peer",event:verified.event,approval:eventId});
      check(ack?.ack===eventId);
    }else notices.delete(s.offer);
    s.ownerNotice.delivery.status="acknowledged";
    s.receipt="Lock notice acknowledged";
    await operatorSession(raw,s.offer,s);
    return {offer:s.offer,revision:s.revision,eventId,ack:eventId};
  }catch{throw Error(attempted?"Lock notice delivery uncertain. Check before retrying.":"Lock notice approval refused")}
}
