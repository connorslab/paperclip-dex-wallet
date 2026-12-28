import {journalName} from "./vault.mjs";
// Private, extension-local bookkeeping. No wallet calls, broadcasting or
// signing. The caller must supply independently authenticated observations.
import {Transaction,keccak256,toUtf8Bytes} from "./evidence/ethers.js";
import {operatorSession,operatorOffers} from "./recovery.mjs";
import {deriveOperatorKeys} from "./engine.mjs";
import {secp256k1 as ec} from "./crypto-lib.js";
import {hex} from "./transaction.mjs";
import {ownerPlan,verifyOwnerEnvelope} from "./operator-evm-owner.mjs";

const check=(ok,why)=>{if(!ok)throw Error("Owner journal: "+why)};
const digest=x=>keccak256(toUtf8Bytes(JSON.stringify(x)));
const clock=()=>Math.floor(Date.now()/1000);
const hash=x=>typeof x==="string"&&/^0x[0-9a-f]{64}$/.test(x)&&BigInt(x)!==0n;
const exclusive=fn=>navigator.locks.request("paperclip-evm-owner-v1",fn);
const pick=(value,keys)=>Object.fromEntries(keys.split(" ").filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]));
const quantity=x=>typeof x==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x);
function decimal(s){
  check(typeof s==="string"&&/^(0|[1-9][0-9]{0,35})$/.test(s),"invalid base units");
  return BigInt(s);
}

// Conservative offline ceilings. Require a separate, exact user budget too.
// All rates and totals are in native 18-decimal base units, never JS floats.
const ceilings={
  1:{gas:145000n,price:5000000000n},
  5042:{gas:180000n,price:1000000000000n}
};
function feeReview(plan,terms,balance){
  const limits=ceilings[plan.chain];
  const fees=pick(terms,"gasLimit maxFeePerGas maxPriorityFeePerGas maxTotalFee");
  check(Object.keys(terms).length===4,"unexpected fee field");
  const gas=decimal(fees.gasLimit),price=decimal(fees.maxFeePerGas);
  const tip=decimal(fees.maxPriorityFeePerGas),budget=decimal(fees.maxTotalFee);
  check(gas>=21000n&&gas<=limits.gas&&price>0n&&price<=limits.price&&tip<=price&&
    gas*price<=budget&&budget<=limits.gas*limits.price,"fee cap");
  // Fork estimates are lower bounds for a review, never send secret-bearing
  // calldata to a remote estimate endpoint.
  const floor=plan.chain===1?{lock:60000n,release:40000n,refund:75000n}:
    {lock:100000n,release:45000n,refund:115000n};
  check(gas>=floor[plan.action],"gas limit below action floor");
  if(plan.anchor)check(gas<=BigInt(plan.anchor.gasLimit)&&price>=decimal(plan.anchor.baseFeePerGas),"block fee limit");
  check(decimal(balance)>=BigInt(plan.value)+gas*price,"insufficient balance");
  return Object.freeze(fees);
}

// Only persist the evidence used by ownerPlan. Never serialize transport
// objects, a caller-provided proof bag, raw EVM transactions or refund bytes.
function snapshot(v,action,coin){
  check(v.readyPending===false||(action==="lock"&&v.readyPending===undefined),"unresolved release");
  check(v.xbtAbsent===undefined||typeof v.xbtAbsent==="boolean","invalid funding status");
  const b=pick(v,"chain contract owner accountNonce pending stage height hash now finalized code claimKey refundKey balanceWei lock swap readyPending xbtAbsent outcome");
  if(v.anchor)b.anchor=pick(v.anchor,"stateRoot gasLimit baseFeePerGas");
  if(v.xbtScan){
    check(action==="refund"&&!v.xbt&&v.xbtAbsent===undefined,"unexpected funding proof");
    const n=v.xbtScan[coin];
    check(!v.xbtScan.error&&Array.isArray(n.matches)&&!n.matches.length,"invalid absence scan");
    b.xbtScan={observed:v.xbtScan.observed,[coin]:{...pick(n,"chain height hash headerVerified script"),
      anchor:pick(n.anchor,"height hash"),matches:[]}};
  }
  if(action==="release"){
    check(v.xbt&&!v.xbtAbsent,"missing or contradictory funding proof");
    b.xbt={observed:v.xbt.observed,[coin]:pick(v.xbt[coin],
      "chain index txid amount script raw pos branch height hash depth origin coinbase utxo")};
  }else if(v.xbt){
    // A positive funding observation rules out an early refund. Don't
    // retain an unverified proof supplied with a late refund.
    check(action==="refund"&&!v.xbtAbsent,"unexpected funding proof");
    b.xbt=true;
  }
  return b;
}
function selected(plan,current,before){
  const a=current();
  check(a?.address===plan.owner&&a.chain===plan.chain&&a.nonce===plan.accountNonce,"account, chain or nonce changed");
  const now=clock();
  check(plan.now<=now&&now<plan.expires&&now-plan.finalized<=(plan.chain===1?1800:120),"stale review");
  if(plan.action==="release")check(Date.now()-before.xbt.observed<60000,"stale funding proof");
}

// Check the stored import bit and revision independently of the caller's copy.
export async function importedRow(raw,s){
  const encoder=new TextEncoder();
  const key=await crypto.subtle.importKey("raw",raw,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const index="session/"+hex(new Uint8Array(await crypto.subtle.sign("HMAC",key,
    encoder.encode("Paperclip/"+s.network+"/index/"+s.offer))));
  const record=await new Promise((resolve,reject)=>{
    const open=indexedDB.open(journalName(raw, s.network),1);
    open.onupgradeneeded=()=>open.transaction.abort();
    open.onblocked=()=>reject(Error("Owner journal blocked"));
    open.onerror=()=>reject(Error("Owner journal unavailable"));
    open.onsuccess=()=>{
      const db=open.result;
      try{
        const tx=db.transaction("locks","readonly"),request=tx.objectStore("locks").get(index);
        tx.oncomplete=()=>resolve(request.result);
        tx.onabort=()=>reject(Error("Owner journal unavailable"));
      }catch(e){reject(e)}finally{db.close()}
    };
  });
  check(record?.revision===s.revision,"stale journal");
  return !!(record.imported||s.historyOnly);
}

async function review(raw,s,action,before,fees,current){
  check(s&&!s.ownerPending&&!s.disclosed&&!s.settlement&&!s.ownerHistory?.[action]&&
    !s.ownerHistory?.release?.sameBlockClaim,"action blocked");
  check(action==="lock"?s.stage==="escrow review"&&!s.ownerHistory:
    s.ownerHistory?.lock?.hash===s.lock&&hash(s.lock)&&
    s.ownerHistory.lock.swap===before.swap&&
    (s.stage==="owner locked"&&before.stage===1&&!s.ready&&!s.ownerHistory.release||
     s.stage==="owner released"&&before.stage===2&&action==="refund"&&hash(s.ready)&&
     s.ownerHistory.release?.hash===s.ready&&s.ownerHistory.release.swap===before.swap),"wrong stage");
  check(!await importedRow(raw,s),"imported journal");
  const keys=await deriveOperatorKeys(raw,s.nonce,s.offer);
  try{
    check(hex(ec.getPublicKey(keys.share))===before.refundKey&&
      hex(ec.getPublicKey(keys.identity))===s.approved.taker,"local key mismatch");
    const plan=ownerPlan(s,action,before,action==="refund"?"0x"+hex(keys.share):undefined);
    selected(plan,current,before);
    const body={plan,fees:feeReview(plan,fees,before.balanceWei)};
    return Object.freeze({...body,digest:digest(body)});
  }finally{for(const key of Object.values(keys))key.fill(0)}
}

export async function reviewOwner(raw,offer,action,view,fees,current){
  const evidence=structuredClone(view),cost=structuredClone(fees);
  const s=await operatorSession(raw,offer);
  return review(raw,s,action,snapshot(evidence,action,s.approved.get),cost,current);
}

// Atomic revision check and write BEFORE the caller can treat the handoff
// as attempted. No cancel, timeout, hash hint or retry clears this record.
// approval() must synchronously return the exact still-approved review digest.
export function beginOwnerAttempt(raw,reviewed,view,current,approval,signedHash){
  const input=structuredClone(reviewed),evidence=structuredClone(view);
  check(signedHash===undefined||hash(signedHash),"invalid signed hash");
  return exclusive(async()=>{
    const {offer,action}=input.plan;
    const s=await operatorSession(raw,offer);
    const before=snapshot(evidence,action,s.approved.get);
    const fresh=await review(raw,s,action,before,input.fees,current);
    check(JSON.stringify(input)===JSON.stringify(fresh),"review mismatch");
    const {plan,digest:id}=fresh;
    // Serialize approvals across offers too. An unacknowledged action can
    // consume a nonce before any observer returns a transaction hash.
    for(const other of await operatorOffers(raw)){
      const row=other===offer?s:await operatorSession(raw,other);
      if(row.arc?.chain!==plan.chain||row.arc.owner!==plan.owner)continue;
      check(!row.ownerPending,"unresolved account submission");
      for(const record of Object.values(row.ownerHistory||{}))
        check(record.nonce<plan.accountNonce,"account nonce reused");
    }
    const valid=()=>{
      selected(plan,current,before);
      check(approval()===id,"approval withdrawn");
    };
    valid();
    const at=clock();
    s.ownerPending={review:fresh,before,stage:s.stage,at};
    if(signedHash!==undefined)s.ownerPending.hash=signedHash;
    s.stage="owner submission uncertain";
    s.receipt="Submission uncertain";
    if(plan.disclosesShare){
      s.disclosed={swap:plan.swap,contract:plan.contract,at:Date.now(),action:"refund"};
      s.receipt="Refund share may be exposed. Verify settlement.";
    }
    await operatorSession(raw,offer,s);
    valid();
    return {offer,digest:id,revision:s.revision,disclosed:plan.disclosesShare};
  });
}

// A hash is only a lookup hint. It must never be taken as proof of payment.
export function noteOwnerHash(raw,offer,id,txid,revision){
  return exclusive(async()=>{
    const s=await operatorSession(raw,offer),pending=s?.ownerPending;
    check(pending&&pending.review.digest===id&&hash(txid),"wrong attempt or hash");
    check(revision===undefined||s.revision===revision,"stale signing attempt");
    if(pending.hash){check(pending.hash===txid,"conflicting hash");return}
    check(!await importedRow(raw,s),"imported journal");
    pending.hash=txid;
    await operatorSession(raw,offer,s);
  });
}

function recoverOne(original,attempt,observation){
  const {review,before,hash:hint}=attempt,{plan}=review;
  const {serialized,after,ordered,latest}=observation,r=after.receipt;
  if(hint)check(after.tx.hash===hint,"conflicting hash");
  if(ordered)check(plan.action==="release"&&latest?.claimSeen===true&&latest.stage===3&&
    after.claimSeen===true&&after.stage===3&&hash(ordered.hash)&&ordered.hash!==after.tx.hash&&
    quantity(ordered.index)&&BigInt(ordered.index)>BigInt(r.transactionIndex),"invalid same-block claim");
  // The signed setReady and exact Ready event prove the transaction-level
  // stage. Only an independently verified later claim can consume it in
  // this block. Keep the numbered block observation at stage three.
  const result=verifyOwnerEnvelope(original,plan,before,ordered?{...after,stage:2}:after,serialized);
  const tx=Transaction.from(serialized);
  const fees=feeReview(plan,review.fees,before.balanceWei);
  check(tx.type===2&&!tx.accessList.length&&tx.gasLimit===decimal(fees.gasLimit)&&
    tx.maxFeePerGas===decimal(fees.maxFeePerGas)&&tx.maxPriorityFeePerGas===decimal(fees.maxPriorityFeePerGas),
    "signed fees or transaction type changed");
  check(quantity(r.gasUsed)&&quantity(r.effectiveGasPrice)&&BigInt(r.gasUsed)>=21000n&&
    BigInt(r.gasUsed)<=tx.gasLimit&&BigInt(r.effectiveGasPrice)>0n&&BigInt(r.effectiveGasPrice)>=tx.maxPriorityFeePerGas&&
    BigInt(r.effectiveGasPrice)<=tx.maxFeePerGas,"receipt cost");
  check(hash(after.stateRoot)&&after.now<=clock(),"invalid finalized snapshot");
  return {...result,nonce:plan.accountNonce,approval:review.digest,at:attempt.at,fees,
    ...(ordered?{sameBlockClaim:{hash:ordered.hash,index:ordered.index}}:{}),
    chain:plan.chain,owner:plan.owner,value:plan.value,calldataHash:plan.calldataHash,
    block:r.blockHash,height:r.blockNumber,blockTime:after.block.timestamp,
    stateRoot:after.stateRoot,accountNonce:after.accountNonce,
    index:r.transactionIndex,gas:r.gasUsed,price:r.effectiveGasPrice,finalized:after.hash,
    finalizedHeight:after.height,finalizedTime:after.finalized};
}

// The caller assigns stable source IDs to independently acquired evidence.
// Distinct labels alone cannot authenticate the sources offline.
// Failed checks leave the encrypted attempt untouched for later recovery.
export function reconcileOwner(raw,offer,id,observations){
  check(Array.isArray(observations)&&observations.length===2,"two observations required");
  const copies=structuredClone(observations);
  check(copies.every(o=>typeof o?.source==="string"&&/^[a-z0-9-]{1,64}$/.test(o.source))&&
    copies[0].source!==copies[1].source&&copies[0].after!==copies[1].after,"two observations required");
  return exclusive(async()=>{
    const s=await operatorSession(raw,offer),p=s?.ownerPending;
    check(s?.stage==="owner submission uncertain"&&p&&p.review.digest===id,"no matching attempt");
    if(await importedRow(raw,s))s.historyOnly=true;
    const {plan,fees}=p.review;
    check(digest({plan,fees})===id&&plan.offer===offer&&plan.disclosesShare===!!s.disclosed,"invalid attempt");
    const original={...s,revision:plan.revision,stage:p.stage};
    delete original.ownerPending;
    delete original.disclosed;
    const [a,b]=copies.map(o=>recoverOne(original,p,o));
    check(JSON.stringify(a)===JSON.stringify(b),"witness disagreement");
    check(a.finalizedTime<=clock()&&clock()-a.finalizedTime<=(plan.chain===1?1800:120),"stale witnesses");
    (s.ownerHistory??={})[plan.action]=a;
    if(plan.action==="lock"){
      a.checkedAt=Date.now();
      s.lock=a.hash;
      Object.assign(s.arc,{start:a.start,deadline:a.deadline});
      s.stage="owner locked";
    }else if(plan.action==="release"){
      // Bind any future recovery to the joint output verified for setReady.
      const {txid,raw:wire,index}=p.before.xbt[s.approved.get];
      check(txid===plan.xbt&&index===(plan.xbtVout??0)&&(!s.funding||s.funding.txid===txid&&
        s.funding.raw===wire&&(s.funding.vout??0)===index),"changed release output");
      s.funding??={txid,raw:wire,vout:index};
      s.ready=a.hash;
      s.stage="owner released";
    }else{
      s.settlement=a.hash;
      s.stage="owner refunded";
    }
    delete s.ownerPending;
    s.receipt="Finalized owner "+plan.action;
    // Verified evidence about this attempt is not the complete swap history.
    if(s.historyOnly)return {historyOnly:true,stage:s.stage,hash:a.hash,revision:s.revision};
    await operatorSession(raw,offer,s);
    return {stage:s.stage,hash:a.hash,revision:s.revision};
  });
}
