import {validEntropy} from "./vault.mjs";
import {negotiate,needsHeader} from "./negotiated.mjs";
// Taker journal only. Persist the returned snapshot before requesting relay
// consent. Retry its exact outbox. No publishing, storage or native defaults.
import {secp256k1 as ec} from "./crypto-lib.js";
import {ed25519} from "./monero-lib.mjs";
import {hex,unhex} from "./transaction.mjs";
import {withMoneroBidKeys,moneroProposal} from "./monero-joint.mjs";
import {sharedMoneroAddress} from "./monero-keys.mjs";
import {reviewMoneroOffer,inspectMoneroNegotiation,prepareMoneroRound,collectMoneroRound}
  from "./monero-negotiation.mjs";
import {sealMoneroMessage} from "./relay.mjs";

const pub=key=>hex(ec.getPublicKey(key));
const point=key=>ed25519.Point.BASE.multiply(BigInt("0x"+hex(key))).toHex();
const positive=n=>Number.isSafeInteger(n) && n>0;
function check(ok,why) {
  if (!ok) throw Error(why);
}

function localPin(keys,kind) {
  return {adaptor:pub(keys.share),view:point(keys.view),spend:point(keys.share),
    ...(kind===5?{lockKey:pub(keys.lock)}:{})};
}

function checkLocal(a,keys,account) {
  check(a.taker===pub(keys.identity),"Wrong Monero session identity");
  const leader=a.get==="XMR";
  if (a.kind===7) {
    check(typeof account==="string" && /^0x[0-9a-fA-F]{40}$/.test(account) && BigInt(account)>0n,
      "Invalid local EVM account");
    if (!leader) check(a.claimer===account,"Wrong local claimer");
    else if (a.claimer) check(a.claimer.toLowerCase()!==account.toLowerCase(),"Repeated EVM account");
  } else if (!leader) {
    check(unhex(a.destination,20).some(Boolean),"Missing payout destination");
  } else if (a.refundDestination!==undefined) {
    check(unhex(a.refundDestination,20).some(Boolean),"Invalid refund destination");
  }
  const pin=leader?a.leader:a.follower;
  if (pin) check(Object.entries(localPin(keys,a.kind)).every(([k,v])=>pin[k]===v),
    "Changed local Monero pins");
}

function withKeys(raw,s,{now,verifyProof},fn) {
  check(validEntropy(raw) && positive(s.firstHeight) &&
    positive(now) && now<=0xffffffff && typeof verifyProof==="function","Invalid Monero session inputs");
  return withMoneroBidKeys(raw,s.nonce,s.offer,fn);
}

// Recheck the signed terms at the original bid time. Only the negotiation
// deadline governs later pages. The caller authenticates the stored journal.
async function resume(raw,s,stage,io,fn) {
  const a=s.approved, bid=s.messages[0];
  check(s.stage===stage && s.pending===false && positive(s.revision) &&
    Number.isSafeInteger(s.revision+1) && s.acceptedAt===undefined && s.joint===undefined &&
    a.offer===s.offer && a.taker===s.local && bid && a.bid===bid.id &&
    s.deadline===bid.sent+600 && io.now>=bid.sent &&
    Array.isArray(s.fragments) && Array.isArray(s.outbox),"Invalid Monero journal");
  return withKeys(raw,s,io,async keys=>{
    const signed=await reviewMoneroOffer({...a,id:s.offer},s.offerEvent,a.maker,s.local,bid.sent);
    check(signed.stockOffer===a.stockOffer && a.stockBid===(signed.stockOffer?bid.id:undefined),"Changed maker format");
    check(Object.entries(signed).every(([k,v])=>a[k]===v),"Changed signed Monero terms");
    checkLocal(a,keys,s.account);
    return fn(keys);
  });
}

async function prepare(a,history,keys,{now,prover,verifyProof},intent=false) {
  check(intent || typeof prover==="function","Missing Monero prover");
  const share=intent?undefined:await moneroProposal(keys,a.kind,prover);
  try {
    return await prepareMoneroRound(a,history,{now,verifyProof,sender:a.taker,share,
      seal:(payload,dst,time)=>sealMoneroMessage(keys.identity,dst,payload,time,needsHeader(a))});
  } finally {
    share?.viewShare.fill(0);
  }
}

// Only a complete, verified round replaces the outbox and pins. "negotiated"
// does not authorize a lock or imply delivery of the final reverse acceptance.
function advance(s,{history,review,outbox=[]},keys,now) {
  const {pins,next,deadline}=review;
  const approved={...s.approved,...pins};
  if(approved.stockOffer && !s.messages)approved.stockBid=history[0].id;
  checkLocal(approved,keys,s.account);
  const result={...s,approved,messages:history,outbox,fragments:[],deadline,revision:s.revision+1};
  if (next) {
    result.stage=next.fromTaker?"needs contract":"awaiting maker";
  } else {
    check(review.proofsChecked===2,"Incomplete Monero negotiation");
    const sum=name=>ed25519.Point.fromBytes(unhex(pins.leader[name],32))
      .add(ed25519.Point.fromBytes(unhex(pins.follower[name],32)));
    result.joint=sharedMoneroAddress(sum("spend"),sum("view"));
    result.acceptedAt=now;
    result.stage="negotiated";
  }
  return result;
}

// nonce is fresh 32-byte hex supplied by the operator. account, destination
// and refundDestination are independent local pins, never taken from the ad.
export async function createMoneroSession(raw,input,io) {
  io={...io};
  const {terms,event,maker,nonce,firstHeight,account,destination,refundDestination}=structuredClone(input);
  const s={offer:terms.id,offerEvent:event,nonce,firstHeight,revision:0,pending:false,readySigned:false};
  return withKeys(raw,s,io,async keys=>{
    s.local=pub(keys.identity);
    const a=await reviewMoneroOffer(terms,event,maker,s.local,io.now);
    const leader=a.get==="XMR", intent=a.kind===5 && leader;
    s.approved={...a,bidProtocol:await negotiate(a,{bound:!a.stockOffer})};
    if (a.kind===7) {
      s.account=account;
      if (!leader) s.approved.claimer=account;
    } else if (!leader) s.approved.destination=destination;
    else if (refundDestination!==undefined) s.approved.refundDestination=refundDestination;
    checkLocal(s.approved,keys,s.account);
    const batch=await prepare(s.approved,[],keys,io,intent);
    return advance(s,batch,keys,io.now);
  });
}

export async function receiveMoneroSession(raw,session,events,io) {
  io={...io};
  const s=structuredClone(session), page=structuredClone(events);
  return resume(raw,s,"awaiting maker",io,async keys=>{
    const a=s.approved;
    const intent=a.kind===5 && a.get==="XMR";
    check(s.messages.length===(intent?1:5) &&
      (intent || a[a.get==="XMR"?"leader":"follower"]?.parent===a.bid),"Missing Monero bid pins");
    const batch=await collectMoneroRound(s.approved,s.messages,page,{
      recipient:keys.identity,now:io.now,verifyProof:io.verifyProof,pending:s.fragments});
    if (batch.complete) return advance(s,batch,keys,io.now);
    const ids=new Set(s.fragments.map(e=>e.id));
    if (ids.size===batch.pending.length && batch.pending.every(e=>ids.has(e.id))) return s;
    return {...s,revision:s.revision+1,fragments:batch.pending};
  });
}

// Type 13 must already be authenticated and journaled. The builder gets
// public leader pins without a parent ID, which only exists after sealing.
export async function prepareMoneroAcceptance(raw,session,io) {
  io={...io};
  const s=structuredClone(session), a=s.approved;
  return resume(raw,s,"needs contract",io,async keys=>{
    const {next,pins}=await inspectMoneroNegotiation(a,s.messages,io.now,io.verifyProof);
    check(next?.type===7 && next.fromTaker && a.follower && a.destination===pins.destination &&
      !a.leader && !a.contract && !s.outbox.length && !s.fragments.length &&
      typeof io.contract==="function" && typeof io.prover==="function","Expected reverse Monero contract");
    const proposal=structuredClone({...a,...pins,leader:localPin(keys,a.kind)});
    const contract=await io.contract(proposal,keys);
    const batch=await prepare({...a,contract},s.messages,keys,io);
    return advance(s,batch,keys,io.now);
  });
}
