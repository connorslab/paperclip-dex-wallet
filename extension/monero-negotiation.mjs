import {bidVersion,needsHeader} from "./negotiated.mjs";
import {minimumLock} from "./lock-policy.mjs";
// Offline signed-peer negotiation. There is no transport, persistence, wallet,
// or permission to act on the returned proposals here.
import {secp256k1 as ec, sha256} from "./crypto-lib.js";
import {concat,hex,unhex} from "./transaction.mjs";
import {openEvent} from "./envelope.mjs";
import {channel} from "./broadcast.mjs";
import {decode,encode,hasOfferTime,fillAmount,hasDirectNostr} from "./peer.mjs";
import {
  buildMoneroSplits,moneroEnvelope,moneroEscrow,moneroParent,moneroRounds,moneroSplitContext,reviewMoneroRounds,
} from "./monero-bid.mjs";

const code = {BTC:2,LTC:3,XMR:6,ETH:19,USDC:21,XBT:22};
const domain = new TextEncoder().encode("bsx/nostr/bound-replies/2.2\0");
function check(ok,why) {
  if (!ok) throw Error(why);
}

// Freeze a selected amount at the maker's fixed rate. Keep the original
// bounds separately so journal replay can recheck the signed advertisement.
export function moneroFill(o,requested=o.receive) {
  check(o.flexible===false && typeof o.variable==="boolean" &&
    [o.receive,o.send,o.minimum,requested].every(x=>typeof x==="string" && /^[1-9][0-9]{0,18}$/.test(x)),
    "Invalid Monero fill");
  const send=fillAmount(BigInt(o.receive),BigInt(o.send),BigInt(o.minimum),o.variable,BigInt(requested));
  if(!o.variable){
    check(o.minimum===o.receive,"Inconsistent fixed offer");
    return o;
  }
  return {...o,offerReceive:o.receive,offerSend:o.send,offerMinimum:o.minimum,
    receive:requested,send:String(send),minimum:requested,variable:false};
}

export function signedMoneroAmounts(a,f) {
  const partial=f[17]===1n;
  check((partial||!f[17])&&!f[18]&&a.variable===false&&a.minimum===a.receive,"Unsupported rate");
  if(partial){
    const selected=moneroFill({receive:a.offerReceive,send:a.offerSend,minimum:a.offerMinimum,
      variable:true,flexible:false},a.receive);
    check(selected.send===a.send,"Invalid selected amount");
    return [a.offerReceive,a.offerSend,a.offerMinimum];
  }
  check(a.offerReceive===undefined&&a.offerSend===undefined&&a.offerMinimum===undefined,
    "Unexpected variable terms");
  return [a.receive,a.send,a.minimum];
}

export async function reviewMoneroOffer(terms,event,maker,taker,now) {
  const o=structuredClone(terms), e=structuredClone(event);
  const {id,get,pay,protocol,kind,receive,send,minimum,unit,lock,expires,variable,flexible}=o;
  const a={offer:id,get,pay,protocol,kind,receive,send,minimum,unit,lock,expires,
    variable,flexible,maker,taker};
  if(o.offerReceive!==undefined)Object.assign(a,{offerReceive:o.offerReceive,offerSend:o.offerSend,offerMinimum:o.offerMinimum});
  moneroRounds(a);
  const evm=kind===7;
  check(variable===false && minimum===receive && unit===2 &&
    Number.isSafeInteger(lock) && lock>=minimumLock(o) && lock<=345600 &&
    hasOfferTime(expires,now) && maker!==taker && ec.utils.isValidPublicKey(unhex(taker,33)),
    "Unsupported Monero terms");
  const msg=await openEvent(e,unhex(channel,32),now);
  // BasicSwap includes field 20 when an offer uses an auto-accept strategy.
  // It describes the maker's policy and never authorizes the taker's wallet.
  const f=decode(msg.payload,1,evm?"iiiiiiiiii------ii-ibb":"iiiiiiiiii----iiii-ib");
  check([0n,1n,2n].includes(f[20]??0n),"Unsupported maker policy");
  const pins=[protocol,code[get],code[pay],...signedMoneroAmounts(a,f),expires-msg.sent,unit,lock,kind];
  check(msg.signer===maker && msg.id===id &&
    pins.every((v,i)=>BigInt(v)===f[i+1]) && f[7]>=600n && f[7]<=172800n &&
    msg.ttl===Math.max(3600,Number(f[7])) && hasDirectNostr(f[21]) &&
    (evm ? new TextDecoder().decode(f[22]).toLowerCase()===moneroEscrow.toLowerCase() :
      f[15]>0n && f[16]>0n && f[get==="XMR"?16:15]<=100000n),
    "Signed Monero offer mismatch");
  const tags=e.tags.filter(t=>t[0]==="bsx-bound");
  const digest=sha256(concat(domain,unhex(id,28),unhex(e.pubkey,32)));
  if(msg.bound){
    check(tags.length===1 && tags[0].length===3 && tags[0][1]==="2.2" &&
      ec.verify(unhex(tags[0][2],64),digest,unhex(maker,33),
        {prehash:false,lowS:true,format:"compact"}), "Missing bound reply capability");
  }else{
    check(tags.length===0 && msg.bound===false,"Conflicting maker capability");
    a.stockOffer=id;
  }
  if (!evm) a.feeRate=String(f[get==="XMR"?16:15]);
  return Object.freeze({...a,offered:msg.sent,lockAllowed:false});
}

function checkHistory(a,history,now) {
  check(Number.isSafeInteger(now) && Number.isSafeInteger(a.offered) && now>=a.offered-60 &&
    Number.isSafeInteger(a.expires) && Array.isArray(history) && history.length<=11,
    "Invalid negotiation history");
}

function validBidTime(a,start,now) {
  return start>=a.offered-60 && hasOfferTime(a.expires,start) && now<start+600;
}

// Replay only locally authenticated rows. The ten-minute bid deadline starts
// at the original parent, never at a fragment, restart or later acceptance.
export async function inspectMoneroNegotiation(a,history,now,verifyProof) {
  checkHistory(a,history,now);
  const start=history.length?history[0].sent:now;
  check(validBidTime(a,start,now), "Expired Monero negotiation");
  for (const m of history) {
    if(m.bound===false)check(m.received>=start && m.received<=now && m.received<start+600,"Expired stock reply");
    check(Number.isSafeInteger(m.sent) && m.sent>=start-60 && m.sent<=now+60 &&
      m.sent<start+600 && m.ttl===3600 && BigInt("0x"+hex(unhex(m.id,28).slice(0,8)))===BigInt(m.sent),
      "Invalid Monero message time");
  }
  const result=await reviewMoneroRounds(a,history,verifyProof);
  return {...result,deadline:history.length?start+600:null};
}

function peers(a,next) {
  check(next,"Monero exchange already complete");
  return next.fromTaker?{src:a.taker,dst:a.maker}:{src:a.maker,dst:a.taker};
}

// The caller supplies a local bound sealer (payload hex -> {mid,event}).
// It must only seal, never deliver. Persist the whole outbox atomically for
// retries; sealing a second time would change the bid and split parents.
export async function prepareMoneroRound(approved,history,{sender,share,seal,now,verifyProof}) {
  const a=structuredClone(approved), rows=structuredClone(history);
  const local=structuredClone(share);
  try {
    const {next,pins}=await inspectMoneroNegotiation(a,rows,now,verifyProof);
    const {src,dst}=peers(a,next);
    check(src===sender && !!next.role===(local!==undefined), "Wrong Monero sender or share");
    const outbox=[];
    async function append(payload) {
      const {mid,event}=await seal(payload,dst,now);
      rows.push({id:mid,sent:now,ttl:3600,signer:src,src,dst,bound:true,headerSigned:needsHeader(approved),payload});
      outbox.push(event);
      return mid;
    }
    const parent=await append(moneroParent(next.type,a,pins.bid,local));
    if (next.role) {
      const context=moneroSplitContext(next.type,pins.bid??parent,parent);
      for (const part of buildMoneroSplits(context,local.proof)) await append(part);
    }
    const review=await inspectMoneroNegotiation(a,rows,now,verifyProof);
    return {history:rows,outbox,review};
  } finally {
    local?.viewShare?.fill(0);
  }
}

// Accept a complete batch in any delivery order. Only authenticated payloads
// supply the sequence; duplicate and missing positions fail during replay.
export async function receiveMoneroRound(approved,history,events,{recipient,now,verifyProof}) {
  const a=structuredClone(approved), rows=structuredClone(history);
  check(Array.isArray(events) && [1,5].includes(events.length), "Incomplete Monero batch");
  const batch=structuredClone(events);
  const {next}=await inspectMoneroNegotiation(a,rows,now,verifyProof);
  const {src,dst}=peers(a,next);
  check(hex(ec.getPublicKey(recipient))===dst && batch.length===(next.role?5:1),
    "Wrong Monero recipient or batch");
  const ordered=[];
  for (const event of batch) {
    const m=await openEvent(event,recipient,now);
    const row={...m,src,dst,...(!m.bound?{received:now}:{})};
    check(m.signer===src && moneroEnvelope(a,row), "Unexpected Monero peer");
    const seq=m.payload.startsWith("06")?Number(decode(m.payload,6,"biibb")[3]):0;
    check(seq<batch.length && !ordered[seq], "Invalid Monero batch position");
    ordered[seq]=row;
  }
  rows.push(...ordered);
  const review=await inspectMoneroNegotiation(a,rows,now,verifyProof);
  return {history:rows,review};
}

// Route only authenticated inner IDs. A split can arrive before its parent,
// including the first bid where the bid ID is not known locally yet.
function roundPosition(a,next,bid,m) {
  const type=parseInt(m.payload.slice(0,2),16);
  const first=bid===undefined;
  let parent=m.id, seq=0;
  if (type===6 && next.role) {
    const [,ref,kind,index,part,id]=decode(m.payload,6,"biibb");
    parent=hex(id);
    const context=moneroSplitContext(next.type,bid??parent,parent);
    if (id.length!==28 || hex(ref)!==context.bid || parent===bid ||
        kind!==(context.role==="follower"?1n:2n) || index>4n ||
        part.length!==(index===4n?48893-9000-3*11000:11000)) return;
    seq=Number(index);
  } else if (type===next.type) {
    // Bids start with protocol and offer ID. Replies start with bid ID.
    const prefix=first ? encode(type,bidVersion(a),unhex(a.offer,28)) : encode(type,unhex(bid,28));
    if (!m.payload.startsWith(prefix)) return;
  } else return;
  if ((first && a.bid!==undefined && a.bid!==parent) ||
      (next.role && a[next.role] && a[next.role].parent!==parent)) return;
  return {parent,seq};
}

// Carry only sealed events between polls. Reopen them against the current
// transcript on every call. Page completeness never implies round completion.
export async function collectMoneroRound(approved,history,events,{recipient,now,verifyProof,pending=[]}) {
  check(Array.isArray(events) && events.length<=256 && Array.isArray(pending) && pending.length<=16,
    "Invalid Monero relay page");
  const a=structuredClone(approved), rows=structuredClone(history);
  const page=structuredClone([...pending,...events]);
  // A valid first bid can arrive after the offer closes. Check its timestamp
  // below, then replay the complete round with the actual polling time.
  checkHistory(a,rows,now);
  const review=rows.length ? await inspectMoneroNegotiation(a,rows,now,verifyProof) :
    {...await reviewMoneroRounds(a,rows,verifyProof),deadline:null};
  const {next,pins}=review, {src,dst}=peers(a,next);
  check(hex(ec.getPublicKey(recipient))===dst, "Wrong Monero recipient");
  const used=new Set([a.offer,...rows.map(m=>m.id)]);
  const opened=new Set(), groups=new Map(), size=next.role?5:1;
  for (const event of page) {
    if (opened.has(event?.id)) continue;
    let m;
    try {
      m=await openEvent(event,recipient,now);
    } catch { continue; } // Public pages include other recipients.
    opened.add(event.id);
    const row={...m,src,dst,...(!m.bound?{received:now}:{})};
    if (!moneroEnvelope(a,row) || m.signer!==src || m.ttl!==3600 || used.has(m.id)) continue;
    const position=roundPosition(a,next,pins.bid,m);
    if (!position || used.has(position.parent)) continue;
    const {parent,seq}=position;
    const start=rows[0]?.sent??Number.parseInt(parent.slice(0,16),16);
    if (!validBidTime(a,start,now) || start>now+60 || m.sent<start-60 || m.sent>=start+600) continue;
    if (!groups.has(parent)) {
      check(groups.size<4, "Too many Monero parents");
      groups.set(parent,Array(size).fill(null));
    }
    const group=groups.get(parent);
    if (group[seq]?.row.id===m.id) continue; // Same SMSG in another outer event.
    check(!group[seq], "Conflicting Monero batch position");
    group[seq]={event,row};
  }
  const batches=[...groups.values()];
  const ready=batches.filter(batch=>batch.every(Boolean));
  check(ready.length<=1, "Ambiguous Monero round");
  if (!ready.length) return {complete:false,history:rows,review,
    pending:batches.flat().filter(Boolean).map(item=>item.event)};
  rows.push(...ready[0].map(item=>item.row));
  return {complete:true,history:rows,pending:[],
    review:await inspectMoneroNegotiation(a,rows,now,verifyProof)};
}
