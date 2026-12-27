// Extension-local, offline review only. Inputs are the authenticated payer
// journal and independently obtained observations, never page-provided terms.
// No provider, signer, storage, or permission to spend. Times are UTC seconds.
import {AbiCoder,Interface,Transaction,ZeroAddress,keccak256,toQuantity,toUtf8Bytes} from "./evidence/ethers.js";
import {commitment,escrow} from "./evidence/engine.mjs";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";
import {secp256k1 as ec} from "./crypto-lib.js";
import {hex,unhex} from "./transaction.mjs";
import {boundAnchor} from "./lock-policy.mjs";
import {scriptFor} from "./joint-payment.mjs";
import {verifyInclusion,isUtxoChain,confirmationAllowance} from "./preflight.mjs";

const eth=new Interface(ethAbi),arc=new Interface(arcAbi);
const codeHash={
  1:"0x906a606a45f2ee5b5be9e85a08541cf2b97afd0c77f6080f14e48b368ef8e6e5",
  5042:"0x5860dfbd5ce5b422d1aa1e5491be4feedeabc21bb9ead50a11359c144ed1dac7"
};
const margin=3600;
const check=(ok,reason)=>{if(!ok)throw Error("Owner escrow: "+reason)};
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const time=n=>integer(n)&&n>0&&n<1e11;
const word=x=>typeof x==="string"&&/^0x[0-9a-f]{64}$/.test(x)&&BigInt(x)>0n;
const address=x=>typeof x==="string"&&/^0x[0-9a-f]{40}$/.test(x)&&x!==ZeroAddress;
const amount=x=>typeof x==="string"&&/^[1-9][0-9]{0,15}$/.test(x);
const digest=x=>keccak256(toUtf8Bytes(JSON.stringify(x)));

function terms(s,view){
  const a=s.approved,t=s.arc,bid=s.messages[1].id;
  check(/^main-v1-[12]$/.test(s.network)&&a.network==="main"&&a.offer===s.offer&&
    /^[0-9a-f]{56}$/.test(s.offer)&&integer(s.revision)&&s.revision>0&&
    a.kind===7&&a.unit===2&&isUtxoChain(a.get)&&a.depth===6,"payer journal");
  const isArc=a.pay==="USDC";
  check((isArc||a.pay==="ETH")&&t.chain===(isArc?5042:1),"network");
  check(address(t.owner)&&t.owner===a.destination&&address(t.claimer)&&t.owner!==t.claimer,"participants");
  check(amount(a.send)&&Number(a.send)===t.atoms&&amount(a.receive)&&BigInt(a.receive)>=(a.get==="LTC"?100000n:25000n)&&
    BigInt(a.receive)<=2100000000000000n&&(isArc?t.atoms>=100000000&&t.atoms<=1500000000000:
      t.atoms>=500000&&t.atoms<=1000000000),"amount");
  check(integer(t.duration)&&t.duration===a.lock&&t.duration>=14400&&t.duration<=345600,"duration");
  check(typeof bid==="string"&&/^[0-9a-f]{56}$/.test(bid)&&word(t.nonce)&&
    t.nonce==="0x"+bid.padStart(64,"0"),"bid nonce");
  // Public shares from the authenticated acceptance and local derivation.
  // The owner supplies the refund half, never the claim half.
  const point=k=>ec.Point.fromBytes(unhex(k,33));
  const claim=point(view.claimKey),refund=point(view.refundKey);
  const hash=p=>keccak256(p.toBytes(false).slice(1));
  check(t.claim!==t.refund&&hash(claim)===t.claim&&hash(refund)===t.refund&&
    hex(claim.add(refund).toBytes(true))===s.joint,"share commitments");
  return {t,a,bid,isArc,abi:isArc?arc:eth,value:BigInt(t.atoms)*10000000000n};
}

function snapshot(t,v){
  check(v.chain===t.chain&&v.contract===escrow&&v.owner===t.owner&&
    typeof v.code==="string"&&v.code.length<50000&&keccak256(v.code)===codeHash[t.chain],"network, owner or runtime");
  check(integer(v.height)&&v.height>0&&word(v.hash)&&time(v.now)&&time(v.finalized)&&
    v.finalized<=v.now&&v.now-v.finalized<=(t.chain===1?1800:120),"finalized time");
}

// BasicSwap evm_xmr_swap_1._fixTimeouts, with the operator's six-block
// confirmation policy. ETH starts at inclusion. Arc commits to absolute times up front.
function shape({t,a,abi,isArc,value},start){
  check(time(start),"lock time");
  const deadlines=[1,2,3].map(i=>start+i*t.duration);
  const deadline=Math.min(start+7200+confirmationAllowance(a.get),deadlines[0]-2*margin);
  const tuple=[t.owner,t.claimer,t.claim,t.refund,...deadlines,...(isArc?[]:[ZeroAddress]),value,t.nonce];
  const swap=keccak256(AbiCoder.defaultAbiCoder().encode([abi.getFunction("claim").inputs[0]],[tuple]));
  return {start,deadline,deadlines:Object.freeze(deadlines),swap,tuple};
}

// Reuse exactly the bid checks and ABI tuple for finalized RPC reads.
export function ownerShape(s,view,start){
  return shape(terms(s,view),start);
}

const blockHash=h=>typeof h==="string"&&/^[a-f0-9]{64}$/.test(h)&&BigInt("0x"+h)>0n;
export const validIndex=i=>integer(i)&&i<65536;
export function scanRequest(s){
  const coin=s.approved.get,a=s.xbtAnchor;
  check(boundAnchor(coin,a),"missing or mismatched pre-bid anchor");
  return {type:coin.toLowerCase()+"-lock-scan",script:scriptFor(unhex(s.joint,33)),anchor:{height:a.height,hash:a.hash}};
}

// Only the wallet scan covers the active chain and pending transactions. Keep
// exactly its public witness for replay at the original review time.
function scanResult(s,reply,nowMs){
  const coin=s.approved.get,{script,anchor}=scanRequest(s),n=reply?.[coin],observed=reply?.observed;
  check(!reply?.error&&integer(observed)&&observed<=nowMs&&nowMs-observed<60000&&
    n?.chain===coin&&n.headerVerified===true&&n.script===script&&
    n.anchor?.height===anchor.height&&n.anchor.hash===anchor.hash&&
    integer(n.height)&&n.height>=anchor.height&&n.height-anchor.height<=2048&&blockHash(n.hash)&&
    (n.height!==anchor.height||n.hash===anchor.hash)&&Array.isArray(n.matches),"invalid scan");
  return {n,observed,anchor,script};
}

// Check the pre-bid anchor on the current chain before committing funds.
// This preflight cannot authorize a refund, which needs a new timed scan.
export function checkLockScan(s,reply,since,nowMs){
  const {n,observed}=scanResult(s,reply,nowMs);
  check(observed>=since&&n.matches.length===0,"lock scan unavailable");
}

export function verifiedScan(s,reply,nowMs,absence=false,prior){
  const coin=s.approved.get,{n,observed,anchor,script}=scanResult(s,reply,nowMs);
  if(prior)check(observed>=prior.observed&&n.height>=prior[coin].height&&
    (n.height!==prior[coin].height||n.hash===prior[coin].hash),"scan regressed");
  if(absence){
    check(observed>=s.arc.deadline*1000&&n.matches.length===0,"absence not established");
    return {observed,[coin]:{chain:coin,height:n.height,hash:n.hash,headerVerified:true,anchor,script,matches:[]}};
  }
  const m=n.matches[0];
  check(n.matches.length===1&&blockHash(m?.txid)&&validIndex(m.index)&&integer(m.height)&&
    m.height>=anchor.height&&n.height-m.height>=5,"ambiguous or unconfirmed lock");
  return {txid:m.txid,index:m.index,height:m.height};
}

function funding(s,v){
  const coin=s.approved.get,{observed,[coin]:n}=v.xbt,script=scriptFor(unhex(s.joint,33));
  // Replay freshness at review time, even when the receipt arrives later.
  check(integer(observed)&&observed<=v.now*1000+5000&&v.now*1000-observed<60000&&
    n.chain===coin&&validIndex(n.index)&&n.script===script&&n.amount===s.approved.receive&&n.coinbase===false&&
    integer(n.depth)&&n.depth>=6&&n.utxo?.length===2&&n.utxo.every(x=>x===true)&&
    (!s.funding||s.funding.txid===n.txid&&s.funding.raw===n.raw&&
      (s.funding.vout??0)===n.index),"joint output");
  verifyInclusion(coin,{txid:n.txid,vout:n.index,amount:BigInt(n.amount),script},{
    coin,raw:n.raw,pos:n.pos,branch:n.branch,height:n.height,tip:n.hash,
    at:n.height-n.depth+1,root:hex(unhex(n.origin,coin==="XBT"?164:80).slice(36,68).reverse())
  },n,6);
  return n.txid;
}

// before.accountNonce is the owner's transaction count, distinct from
// the 28-byte bid ID in the escrow. No secret-bearing calldata is returned.
export function ownerPlan(s,action,before,refundShare){
  const ctx=terms(s,before),{t,a,bid,isArc,abi,value}=ctx;
  snapshot(t,before);
  const {stage,accountNonce,now,finalized}=before;
  check(integer(accountNonce)&&before.pending===false&&!s.pendingTx&&!s.ownerPending&&!s.settlement&&!s.disclosed&&
    !before.outcome,"pending, disclosed or settled");
  check(action==="refund"||refundShare===undefined,"unexpected reveal");
  let method,args,swap,until,xbt=null,xbtScan;
  if(action==="lock"){
    check(s.stage==="escrow review"&&!s.lock&&!before.lock&&!before.swap&&stage===0&&
      !t.start&&!t.deadline&&time(s.deadline)&&now<s.deadline&&time(a.expires)&&now<a.expires,"lock unavailable");
    // A shorter offer cannot leave both the confirmation and release margins.
    check(t.duration>=confirmationAllowance(a.get)+3*margin,"insufficient confirmation window");
    until=Math.min(s.deadline,a.expires,now+60);
    if(isArc){
      swap=shape(ctx,now);
      method="lock";args=[swap.tuple,swap.deadline];
    }else{
      method="newSwap";
      args=[t.claim,t.refund,t.claimer,t.duration,t.duration,t.duration,ZeroAddress,value,t.nonce];
    }
  }else{
    check(action==="release"||action==="refund","unknown action");
    swap=shape(ctx,t.start);
    check(word(s.lock)&&before.lock===s.lock&&before.swap===swap.swap&&t.deadline===swap.deadline&&
      finalized>=t.start&&(stage===1||stage===2),"lock identity or stage");
    const [first,second,third]=swap.deadlines;
    if(action==="release"){
      check(stage===1&&!s.ready&&before.readyPending===false&&now<first-margin,"release window");
      xbt=funding(s,before);
      method="setReady";args=[swap.tuple];until=first-margin;
    }else{
      const early=stage===1&&!s.ready&&!s.ownerHistory?.release&&before.readyPending===false&&
        !before.xbt&&!s.funding&&finalized>=t.deadline&&now<first-margin;
      const late=finalized>=second&&now<third-margin;
      check(early||late,"refund window or outstanding release");
      if(early){
        check(before.xbtAbsent===undefined,"untrusted absence flag");
        xbtScan=verifiedScan(s,before.xbtScan,now*1000+999,true);
      }
      // Do not forward an out-of-range scalar to an error-reporting encoder.
      check(word(refundShare)&&ec.utils.isValidSecretKey(unhex(refundShare.slice(2),32)),"invalid refund share");
      check(commitment(refundShare)===t.refund,"wrong refund share");
      method="refund";args=[swap.tuple,refundShare];until=(early?first:third)-margin;
      if(early)until=Math.min(until,Math.floor(xbtScan.observed/1000)+60);
    }
  }
  const data=abi.encodeFunctionData(method,args);
  const plan={action,method,offer:s.offer,revision:s.revision,bid,chain:t.chain,contract:escrow,
    owner:t.owner,claimer:t.claimer,claim:t.claim,refund:t.refund,nonce:t.nonce,accountNonce,
    asset:a.pay,atoms:a.send,receive:a.receive,joint:s.joint,xbt,duration:t.duration,
    lock:s.lock??null,stage,swap:swap?.swap??null,deadlines:swap?.deadlines??null,
    deadline:swap?.deadline??null,height:before.height,block:before.hash,finalized,now,
    expires:Math.min(until,now+60),value:toQuantity(action==="lock"?value:0),
    selector:data.slice(0,10),calldataHash:keccak256(data),disclosesShare:action==="refund"};
  // Preserve existing XBT review digests. Bind additional chains explicitly.
  if(a.get!=="XBT")plan.coin=a.get;
  if(before.anchor){
    const {stateRoot,gasLimit,baseFeePerGas}=before.anchor;
    check(word(stateRoot)&&integer(gasLimit)&&gasLimit>0&&typeof baseFeePerGas==="string"&&
      /^(0|[1-9][0-9]{0,35})$/.test(baseFeePerGas),"invalid fee anchor");
    plan.anchor=Object.freeze({stateRoot,gasLimit,baseFeePerGas});
  }
  if(action!=="refund")plan.data=data;
  // Preserve the existing digest for legacy index-zero release checkpoints.
  if(xbt&&before.xbt[a.get].index!==0)plan.xbtVout=before.xbt[a.get].index;
  if(xbtScan)plan.xbtScan=xbtScan;
  return Object.freeze({...plan,digest:digest(plan)});
}

// Compare a proposed call to a separately retained review. Gas and fee
// authorization are deliberately outside this offline verifier.
export function verifyOwnerCall(plan,tx,now){
  const {digest:expected,...body}=plan;
  check(expected===digest(body)&&time(now)&&now>=plan.now&&now<plan.expires,"expired or altered plan");
  check(tx.from===plan.owner&&tx.to===escrow&&plan.contract===escrow&&
    tx.chainId===toQuantity(plan.chain)&&tx.nonce===toQuantity(plan.accountNonce)&&tx.value===plan.value&&
    tx.authorizationList==null&&tx.blobs==null,
    "wrong transaction envelope");
  check(typeof tx.data==="string"&&/^0x[0-9a-f]+$/.test(tx.data)&&tx.data.length<=1026&&
    tx.data.startsWith(plan.selector)&&keccak256(tx.data)===plan.calldataHash,"wrong calldata");
  return true;
}

// Check decoded, already-authenticated evidence. This is not a replacement
// for verifying a signed envelope and inclusion through two finalized readers.
export function verifyOwnerTransition(s,plan,before,after){
  const ctx=terms(s,before),{t,abi,isArc}=ctx;
  snapshot(t,after);
  const {tx,receipt:r,block:b}=after;
  const refund=plan.action==="refund";
  const reveal=refund?"0x"+tx.data.slice(-64):undefined;
  const exact=ownerPlan(s,plan.action,before,reveal);
  check(exact.digest===plan.digest,"review mismatch");
  // An already mined transaction can outlive the UI review. Check its actual
  // block against the contract window, not against a prompt timeout.
  verifyOwnerCall(plan,tx,before.now);
  check(integer(after.accountNonce)&&after.accountNonce>plan.accountNonce&&
    time(b.timestamp)&&b.timestamp>=before.now&&b.timestamp<=after.finalized&&
    after.now>=before.now&&integer(b.height)&&before.height<b.height&&b.height<=after.height&&
    word(b.hash)&&(b.height!==after.height||b.hash===after.hash&&b.timestamp===after.finalized),"inclusion time or block");
  check(word(tx.hash)&&r.status==="0x1"&&r.to===escrow&&r.from===t.owner&&r.transactionHash===tx.hash&&
    r.blockHash===b.hash&&r.blockNumber===toQuantity(b.height)&&tx.blockHash===b.hash&&
    r.transactionIndex===tx.transactionIndex&&/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(r.transactionIndex),
    "receipt identity");
  const lock=plan.action==="lock";
  const swap=shape(ctx,lock?(isArc?before.now:b.timestamp):t.start);
  const [first,second,third]=swap.deadlines;
  check(after.swap===swap.swap&&after.lock===(lock?tx.hash:s.lock)&&
    (refund?after.outcome==="refunded":!after.outcome)&&
    after.stage===(lock?1:refund?3:2),"post-state");
  if(lock)check(!isArc||b.timestamp<=swap.deadline,"late Arc lock");
  else if(refund){
    check(after.secret===reveal&&(before.stage===1&&b.timestamp<first||
      b.timestamp>=second&&b.timestamp<third),"refund time or reveal");
  }else check(b.timestamp<first,"late release");
  const event=lock?(isArc?"Locked":"New"):refund?"Refunded":"Ready";
  const log=abi.encodeEventLog(event,lock&&!isArc?[swap.swap,swap.tuple]:refund?[swap.swap,reveal]:[swap.swap]);
  const matches=r.logs.filter(l=>l.address===escrow&&l.topics[0]===log.topics[0]);
  check(matches.length===1&&!matches[0].removed&&matches[0].transactionHash===tx.hash&&
    matches[0].blockNumber===r.blockNumber&&matches[0].transactionIndex===r.transactionIndex&&
    matches[0].blockHash===b.hash&&matches[0].data===log.data&&
    JSON.stringify(matches[0].topics)===JSON.stringify(log.topics),"escrow event");
  return Object.freeze({action:plan.action,hash:tx.hash,swap:swap.swap,start:swap.start,
    deadline:swap.deadline,deadlines:swap.deadlines,stage:after.stage});
}

// A decoded RPC 'from' is not proof of authorship. This additional check
// accepts an existing mined envelope only. Never return the raw refund call.
export function verifyOwnerEnvelope(s,plan,before,after,serialized){
  check(typeof serialized==="string"&&serialized.length<=8192&&/^0x(?:[0-9a-f]{2})+$/.test(serialized),
    "invalid transaction bytes");
  let matches;
  try{
    const signed=Transaction.from(serialized);
    matches=signed.isSigned()&&(signed.type===0||signed.type===2)&&signed.serialized===serialized&&
      signed.chainId===BigInt(plan.chain)&&signed.hash===after.tx.hash&&signed.from?.toLowerCase()===plan.owner&&
      signed.to?.toLowerCase()===escrow&&signed.nonce===plan.accountNonce&&
      toQuantity(signed.value)===plan.value&&signed.data===after.tx.data;
  }
  catch{throw Error("Owner escrow: malformed transaction")}
  check(matches,"transaction signature or payload");
  return verifyOwnerTransition(s,plan,before,after);
}
