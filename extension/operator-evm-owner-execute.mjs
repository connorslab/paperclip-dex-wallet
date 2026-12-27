// Extension-local only. The caller owns the review UI, its synchronous live
// authorization, the two native readers, and the dedicated account signer.
import {Transaction,Interface,keccak256,toQuantity as q,toUtf8Bytes} from "./evidence/ethers.js";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";
import {arcPayout,escrow} from "./evidence/engine.mjs";
import {deriveOperatorKeys} from "./engine.mjs";
import {hex,unhex} from "./transaction.mjs";
import {startRestriction,boundAnchor} from "./lock-policy.mjs";
import {operatorSession} from "./recovery.mjs";
import {scriptFor} from "./joint-payment.mjs";
import {checkUtxoDeposit} from "./trusted-input.mjs";
import {verifyPayerTranscript} from "./operator-evm-notice.mjs";
import {ownerShape,verifyOwnerCall,scanRequest,verifiedScan,checkLockScan} from "./operator-evm-owner.mjs";
import {reviewOwner,noteOwnerHash} from "./operator-evm-owner-journal.mjs";
import {finalizedOwnerView,recheckFinalizedOwner,beginFinalizedOwner} from "./operator-evm-owner-rpc.mjs";

export {prepareOwnerNotice,confirmOwnerSettlement} from "./operator-evm-notice.mjs";
export {recoverFinalizedOwner} from "./operator-evm-owner-rpc.mjs";

const check=ok=>{if(!ok)throw Error("Invalid payer approval")};
const fingerprint=x=>keccak256(toUtf8Bytes(JSON.stringify(x)));
const now=()=>Math.floor(Date.now()/1000);
// Retain only hashes. A cloned review is fine, a newly computed digest
// supplied by a caller is not authority. Reopening the UI requires review.
const reviews=new Map();
async function session(raw,expected){
  const s=await operatorSession(raw,expected.offer);
  check(s&&s.revision===expected.revision&&fingerprint(s)===fingerprint(expected));
  return s;
}
function selected(s,nonce){
  return ()=>({address:s.approved.destination,chain:s.arc.chain,nonce});
}
function funding(s,action,proof){
  if(action!=="release")return;
  const coin=s.approved.get,n=proof.xbt[coin];
  check(n.headerVerified===true&&n.amount===s.approved.receive);
  checkUtxoDeposit(coin,{txid:n.txid,index:n.index},scriptFor(unhex(s.joint,33)),proof.xbt);
}
function fresh(plan,expires,live){
  check(live()===true&&now()>=plan.now&&Date.now()<expires&&
    now()-plan.finalized<=(plan.chain===1?1800:120));
}
function expiry(plan,proof){
  const until=plan.expires*1000;
  return plan.action==="release"?Math.min(until,proof.xbt.observed+60000):until;
}

async function scanAbsence(s,native,prior){
  const since=Date.now();
  const response=await native(scanRequest(s));
  const scan=verifiedScan(s,response,Date.now(),true,prior);
  check(scan.observed>=since); // reject an earlier cached empty result
  return scan;
}

export async function planPayer(raw,s,action,fees,io,proof={}){
  try{
    const {live}=io,readers=[...io.readers],cost=structuredClone(fees);
    proof=structuredClone(proof);
    check(live()===true);
    s=await session(raw,structuredClone(s));
    if(action==="lock")check(!startRestriction(s.approved)&&boundAnchor(s.approved.get,s.xbtAnchor));
    await verifyPayerTranscript(raw,s,action);
    // No caller-supplied negative evidence. The late branch needs no scan,
    // even if a legacy bid predates the native scan anchor.
    check(proof.xbtScan===undefined&&proof.xbtAbsent===undefined);
    if(action==="refund"&&now()<s.arc.start+s.arc.duration){
      check(s.stage==="owner locked"&&!s.ready&&!s.funding&&!s.ownerHistory?.release&&
        now()>=s.arc.deadline&&now()<s.arc.start+s.arc.duration-3600&&live()===true);
      proof.xbtScan=await scanAbsence(s,io.native);
    }
    funding(s,action,proof);
    check(live()===true);
    const view=await finalizedOwnerView(raw,s.offer,action,readers,proof);
    const review=await reviewOwner(raw,s.offer,action,view,cost,selected(s,view.accountNonce));
    const p=review.plan,expires=expiry(p,proof);
    check(p.revision===s.revision&&p.owner===s.approved.destination&&p.chain===s.arc.chain&&
      (p.chain===1||view.payout===arcPayout(p.swap)));
    await session(raw,s);
    fresh(p,expires,live);
    for(const [key,r] of reviews)if(r.expires<=Date.now())reviews.delete(key);
    reviews.set(s.offer,{session:fingerprint(s),review:fingerprint(review),expires});
    return review;
  }catch{throw Error("Payer review unavailable")}
}

// Reconstruct the refund only after durable disclosure. The journal contains
// its calldata hash and public context, never the unsigned bytes or share.
async function transaction(raw,s,review,pending){
  const {plan:p,fees:f}=review;
  let data=p.data;
  if(p.action==="refund"){
    check(pending?.disclosed&&p.disclosesShare&&!data);
    const k=await deriveOperatorKeys(raw,s.nonce,s.offer);
    try{
      const {tuple,swap}=ownerShape(s,pending.ownerPending.before,s.arc.start);
      check(p.swap===swap);
      data=new Interface(p.chain===1?ethAbi:arcAbi).encodeFunctionData("refund",[tuple,"0x"+hex(k.share)]);
    }finally{for(const key of Object.values(k))key.fill(0)}
  }
  const tx=Transaction.from({type:2,chainId:p.chain,nonce:p.accountNonce,to:escrow,
    data,value:p.value,gasLimit:f.gasLimit,maxFeePerGas:f.maxFeePerGas,
    maxPriorityFeePerGas:f.maxPriorityFeePerGas,accessList:[]});
  validate(tx,p,f,p.owner);
  return tx;
}
function validate(tx,p,f,from){
  check(tx.type===2&&tx.accessList.length===0&&tx.gasLimit===BigInt(f.gasLimit)&&
    tx.maxFeePerGas===BigInt(f.maxFeePerGas)&&tx.maxPriorityFeePerGas===BigInt(f.maxPriorityFeePerGas)&&
    tx.gasLimit*tx.maxFeePerGas<=BigInt(f.maxTotalFee));
  verifyOwnerCall(p,{from,to:tx.to.toLowerCase(),data:tx.data,chainId:q(tx.chainId),
    value:q(tx.value),nonce:q(tx.nonce)},now());
}
async function checkpoint(raw,review,revision,hash){
  const {plan:p}=review,s=await operatorSession(raw,p.offer),pending=s?.ownerPending;
  check(s?.stage==="owner submission uncertain"&&s.revision===revision&&!s.historyOnly&&
    !s.settlement&&!s.pendingTx&&pending&&pending.hash===hash&&
    fingerprint(pending.review)===fingerprint(review)&&s.approved.destination===p.owner&&
    s.arc.owner===p.owner&&s.arc.chain===p.chain&&
    (p.disclosesShare?s.disclosed?.action==="refund"&&s.disclosed.swap===p.swap&&
      s.disclosed.contract===escrow:!s.disclosed));
  return s;
}

// Returns the locally verified transaction hash. Only recoverFinalizedOwner
// can advance the journal following a submission, including a lost reply.
export async function executePayer(raw,s,review,io,proof={}){
  let invoke;
  try{
    const {live,sign,deliverSigned,native}=io,readers=[...io.readers];
    check(typeof sign==="function"&&typeof deliverSigned==="function"&&live()===true);
    s=structuredClone(s);
    review=structuredClone(review);
    proof=structuredClone(proof);
    const {plan:p}=review,auth=reviews.get(s.offer);
    check(auth&&auth.review===fingerprint(review)&&auth.session===fingerprint(s)&&
      p.offer===s.offer&&p.revision===s.revision&&p.owner===s.approved.destination);
    invoke=lock=>{
      if(!lock)throw Error("Payer authorization already in progress");
      return execute(raw,s,review,proof,auth,{live,sign,deliverSigned,readers,native});
    };
  }catch{throw Error("Payer authorization refused")}
  // A competing tab must not open another prompt or queue a later broadcast.
  // The journal uses a separate write lock so it can still checkpoint here.
  return navigator.locks.request("paperclip-evm-owner-execute-v1",{ifAvailable:true},invoke);
}

async function execute(raw,s,review,proof,auth,{live,sign,deliverSigned,readers,native}){
  let attempted=false;
  try{
    const {plan:p,digest}=review;
    const expires=Math.min(auth.expires,expiry(p,proof));
    const valid=()=>{
      check(reviews.get(p.offer)===auth);
      fresh(p,expires,live);
      return digest;
    };
    let scan=p.xbtScan;
    if(scan)proof.xbtScan=scan;
    const recheckScan=async()=>{
      if(!scan)return;
      valid();
      scan=await scanAbsence(s,native,scan);
      valid();
    };
    valid();
    s=await session(raw,s);
    await verifyPayerTranscript(raw,s,p.action);
    if(p.action==="lock"){
      const since=Date.now();
      checkLockScan(s,await native(scanRequest(s)),since,Date.now());
      valid();
    }
    funding(s,p.action,proof);
    valid();
    const current=selected(s,p.accountNonce);
    await recheckFinalizedOwner(raw,review,readers,current,proof);
    await session(raw,s);
    valid();
    let attempt,pending;
    if(p.disclosesShare){
      await recheckScan();
      attempted=true;
      attempt=await beginFinalizedOwner(raw,review,readers,current,valid,proof);
      pending=await checkpoint(raw,review,attempt.revision);
    }
    const tx=await transaction(raw,s,review,pending);
    const unsigned=tx.unsignedSerialized;
    if(attempt)await checkpoint(raw,review,attempt.revision);
    valid();
    const signature=await sign({address:p.owner,action:p.action,unsigned,expires});
    valid();
    check(typeof signature==="string"&&/^0x[0-9a-f]{128}1[bc]$/.test(signature));
    tx.signature=signature;
    const signed=tx.serialized,verified=Transaction.from(signed);
    check(verified.isSigned()&&verified.serialized===signed&&verified.signature.serialized===signature&&
      verified.unsignedSerialized===unsigned&&verified.hash===keccak256(signed));
    validate(verified,p,review.fees,verified.from.toLowerCase());
    const hash=verified.hash;
    funding(s,p.action,proof);
    if(attempt){
      await checkpoint(raw,review,attempt.revision);
      await recheckFinalizedOwner(raw,review,readers,current,proof,attempt);
      await recheckScan();
      valid();
      await noteOwnerHash(raw,p.offer,digest,hash,attempt.revision);
      await checkpoint(raw,review,attempt.revision+1,hash);
    }else{
      await session(raw,s);
      valid();
      attempted=true;
      attempt=await beginFinalizedOwner(raw,review,readers,current,valid,proof,hash);
      await checkpoint(raw,review,attempt.revision,hash);
    }
    valid();
    reviews.delete(p.offer);
    check(await deliverSigned(signed)===hash);
    return hash;
  }catch{
    // Signer and transport exceptions can contain the entire refund.
    throw Error(attempted?"Payer handoff uncertain. Reconcile before retry.":"Payer authorization refused");
  }
}
