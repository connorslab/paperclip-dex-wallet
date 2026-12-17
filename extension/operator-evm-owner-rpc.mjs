// Private extension adapter. Readers are independent (method,...params)
// functions returning the RPC result. No provider, signer or network defaults.
import {Interface,Transaction,getCreate2Address,toQuantity as q,toBeHex} from "./evidence/ethers.js";
import {escrow,arcPayout,commitment,observe,observeClaimTransfer} from "./evidence/engine.mjs";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";
import {operatorSession} from "./recovery.mjs";
import {deriveOperatorKeys} from "./engine.mjs";
import {hex,unhex} from "./transaction.mjs";
import {secp256k1 as ec} from "./crypto-lib.js";
import {ownerShape} from "./operator-evm-owner.mjs";
import {reviewOwner,beginOwnerAttempt,reconcileOwner} from "./operator-evm-owner-journal.mjs";

const check=(ok,msg)=>{if(!ok)throw Error("Owner evidence: "+msg)};
const clock=()=>Math.floor(Date.now()/1000);
const word=x=>typeof x==="string"&&/^0x[0-9a-f]{64}$/.test(x)&&BigInt(x)>0n;
const address=x=>typeof x==="string"&&/^0x[0-9a-fA-F]{40}$/.test(x)&&BigInt(x)>0n;
const usdc="0x3600000000000000000000000000000000000000";
const zero="0x"+"0".repeat(64);
const contracts={1:new Interface(ethAbi),5042:new Interface(arcAbi)};
function units(x){
  check(typeof x==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x),"invalid RPC quantity");
  return BigInt(x);
}
function number(x){
  const n=Number(units(x));
  check(Number.isSafeInteger(n),"invalid RPC integer");
  return n;
}
function anchor(b){
  check(word(b.hash)&&word(b.stateRoot)&&number(b.gasLimit)>0,"invalid block");
  return {stateRoot:b.stateRoot,gasLimit:number(b.gasLimit),baseFeePerGas:String(units(b.baseFeePerGas))};
}
async function previous(req,plan){
  const b=await req("eth_getBlockByNumber",q(plan.height),false);
  check(b?.number===q(plan.height)&&b.hash===plan.block&&number(b.timestamp)===plan.finalized&&
    (!plan.anchor||JSON.stringify(anchor(b))===JSON.stringify(plan.anchor)),"review anchor changed");
  return b;
}
async function publicKeys(raw,s){
  const k=await deriveOperatorKeys(raw,s.nonce,s.offer);
  try{
    const refund=ec.Point.fromBytes(ec.getPublicKey(k.share));
    const claim=ec.Point.fromBytes(unhex(s.joint,33)).subtract(refund);
    check(hex(ec.getPublicKey(k.identity))===s.approved.taker&&!claim.is0(),"wrong local identity");
    return {claimKey:hex(claim.toBytes(true)),refundKey:hex(refund.toBytes(true))};
  }finally{for(const key of Object.values(k))key.fill(0)}
}
function reader(provider){
  return (method,...params)=>provider.request({method,params});
}
// The shared signed-call decoder expects v. Typed RPC replies may expose
// just yParity. Never resolve conflicting values by choosing one reader.
export function minedResponse(method,tx){
  if(method!=="eth_getTransactionByBlockHashAndIndex"||tx?.type!=="0x2")return tx;
  const parity=tx.yParity??tx.v;
  check((parity==="0x0"||parity==="0x1")&&(tx.v==null||tx.v===parity),"invalid typed parity");
  return {...tx,v:parity};
}
async function account(req,t,b){
  const [code,count,balance]=await Promise.all([req("eth_getCode",escrow,b.number),
    req("eth_getTransactionCount",t.owner,b.number),req("eth_getBalance",t.owner,b.number)]);
  return {chain:t.chain,contract:escrow,owner:t.owner,accountNonce:number(count),
    balanceWei:String(units(balance)),code,height:number(b.number),hash:b.hash,finalized:number(b.timestamp),
    anchor:anchor(b)};
}

// Read only public selectors. Never estimate, simulate or send a reveal.
async function position(req,t,shape,tag,locking,refund=false,release=false){
  const arc=t.chain===5042,abi=contracts[t.chain],id=shape.swap;
  async function call(name,...args){
    const data=abi.encodeFunctionData(name,args);
    const result=await req("eth_call",{to:escrow,data},tag);
    check(typeof result==="string"&&/^0x[0-9a-f]{64}$/.test(result),"invalid contract response");
    const [out]=abi.decodeFunctionResult(name,result);
    check(abi.encodeFunctionResult(name,[out])===result,"noncanonical response");
    return out;
  }
  // Ethereum newSwap uses the as-yet unknown mining timestamp.
  if(locking&&!arc)return {stage:0};
  let stage=Number(await call(arc?"stage":"swaps",id));
  const result={};
  if(arc){
    check(stage>=0&&stage<=3,"invalid Arc stage");
    result.contractStage=stage;
    const payout=(await call("swapAddress",shape.tuple)).toLowerCase();
    const init=await call("PAYOUT_INIT_CODE_HASH");
    check(word(init)&&address(payout)&&payout===getCreate2Address(escrow,id,init).toLowerCase(),"wrong Arc payout");
    result.payout=payout;
    for(const account of [escrow,t.owner,t.claimer,payout]){
      const data="0xfe575a87"+account.slice(2).padStart(64,"0");
      check(await req("eth_call",{to:usdc,data},tag)===zero,"Arc blocklist or invalid response");
    }
    const nonce=units(await req("eth_getTransactionCount",payout,tag));
    const balance=units(await req("eth_getBalance",payout,tag));
    result.payoutNonce=String(nonce);
    result.payoutBalance=String(balance);
    if(nonce>0n)stage=3;
    if(refund||release&&stage===3)check(nonce>0n,"Arc payout not deployed");
    else if(!locking)check(balance>=BigInt(t.atoms)*10000000000n,"underfunded Arc escrow");
  }
  if(release&&stage===3){
    // A reveal is only a hint to look up the later claim. Payment still
    // requires the separate signed receipt and balance transition checks.
    const secret=await call("secrets",id);
    check(word(secret)&&commitment(secret)===t.claim,"unexpected release outcome");
    return {...result,stage,claimSeen:true};
  }
  check(locking?stage===0:refund?stage===3:stage===1||stage===2,"unexpected escrow stage");
  if(refund){
    result.secret=await call("secrets",id);
    result.outcome="refunded"; // verified against signed calldata, commitment and event by the journal
  }
  return {...result,stage};
}

// The authenticated journal already verified the prior lock envelope. Pin its
// exact canonical block again before acting on any subsequent state.
async function priorLock(req,s,shape){
  const lock=s.ownerHistory?.lock;
  check(lock&&lock.hash===s.lock&&lock.swap===shape.swap&&word(lock.block)&&
    lock.chain===s.arc.chain&&lock.owner===s.arc.owner,"missing verified lock");
  const b=await req("eth_getBlockByNumber",lock.height,false);
  check(b?.number===lock.height&&b.hash===lock.block&&number(b.timestamp)===lock.blockTime,"lock block changed");
}
async function view(raw,offer,action,readers,proof,prior,attempt){
  const s=await operatorSession(raw,offer),t=s?.arc,locking=action==="lock";
  check(t&&[1,5042].includes(t.chain)&&["lock","release","refund"].includes(action)&&
    !s.pendingTx&&!s.settlement&&
    (locking?!s.lock:word(s.lock)),"unavailable action");
  if(attempt){
    // Only the already journaled refund may be rechecked after the signer
    // has seen its unsigned bytes. This path cannot create another attempt.
    check(action==="refund"&&s.stage==="owner submission uncertain"&&s.revision===attempt.revision&&
      s.ownerPending?.review.digest===attempt.digest&&!s.ownerPending.hash&&
      s.disclosed?.action==="refund"&&s.disclosed.swap===prior.swap&&s.disclosed.contract===escrow,
      "stale disclosure checkpoint");
  }else check(!s.ownerPending&&!s.disclosed,"unresolved submission");
  const keys=await publicKeys(raw,s);
  // A finalized block can arrive during the two-reader handshake. Sample
  // after the head is pinned. Both readers and later replay use one lock start.
  let now=prior?.now,shape;
  const {result}=await finalizedSnapshot(t.chain,readers,async(provider,{head})=>{
    now??=clock();
    shape??=ownerShape(s,keys,locking?now:t.start);
    const req=reader(provider);
    if(!locking)await priorLock(req,s,shape);
    const read=async b=>({...await account(req,t,b),...await position(req,t,shape,b.number,locking)});
    const latest=await read(head);
    const reviewed=prior&&prior.block!==head.hash?await read(await previous(req,prior)):latest;
    check(latest.stage===reviewed.stage&&latest.accountNonce===reviewed.accountNonce&&
      latest.payout===reviewed.payout,"owner state changed");
    return {reviewed,latest};
  });
  const {reviewed,latest}=result;
  // Pending is only a veto. It must never supply the approved nonce.
  const counts=await Promise.all(readers.map(read=>read("eth_getTransactionCount",t.owner,"pending")));
  check(counts.every(n=>number(n)===reviewed.accountNonce),"unresolved account nonce");
  if(!locking&&!prior)now=clock();
  const before={...reviewed,...keys,now,pending:false,readyPending:false,
    ...(!locking?{lock:s.lock,swap:shape.swap,xbt:proof.xbt,xbtScan:proof.xbtScan,xbtAbsent:proof.xbtAbsent}:{})};
  return {before,latest};
}

export async function finalizedOwnerView(raw,offer,action,readers,proof={}){
  return (await view(raw,offer,action,[...readers],structuredClone(proof))).before;
}
export async function reviewFinalizedOwner(raw,offer,action,readers,fees,current,proof={}){
  const cost=structuredClone(fees);
  const before=await finalizedOwnerView(raw,offer,action,readers,proof);
  return reviewOwner(raw,offer,action,before,cost,current);
}
async function reviewedView(raw,review,readers,proof,attempt){
  const input=structuredClone(review),{plan,fees}=input;
  check(plan.anchor&&plan.expires>clock(),"expired or unanchored review");
  const {before,latest}=await view(raw,plan.offer,plan.action,[...readers],structuredClone(proof),plan,attempt);
  const gas=BigInt(fees.gasLimit),price=BigInt(fees.maxFeePerGas);
  check(before.hash===plan.block&&before.height===plan.height&&before.finalized===plan.finalized&&
    JSON.stringify(before.anchor)===JSON.stringify(plan.anchor)&&before.accountNonce===plan.accountNonce&&
    before.owner===plan.owner&&before.chain===plan.chain&&before.stage===plan.stage&&
    latest.finalized>=plan.finalized&&latest.finalized<=clock()&&clock()<plan.expires,"reviewed state changed");
  check(gas<=BigInt(latest.anchor.gasLimit)&&price>=BigInt(latest.anchor.baseFeePerGas)&&
    BigInt(latest.balanceWei)>=BigInt(plan.value)+gas*price,"changed balance or gas budget");
  return {input,before};
}
export async function recheckFinalizedOwner(raw,review,readers,current,proof={},attempt){
  const {input,before}=await reviewedView(raw,review,readers,proof,attempt);
  const {plan,fees}=input;
  if(plan.chain===5042)check(before.payout===arcPayout(plan.swap),"wrong Arc payout");
  if(!attempt){
    const fresh=await reviewOwner(raw,plan.offer,plan.action,before,fees,current);
    check(JSON.stringify(fresh)===JSON.stringify(input),"review mismatch");
  }
}
export async function beginFinalizedOwner(raw,review,readers,current,approval,proof={},signedHash){
  const {input,before}=await reviewedView(raw,review,readers,proof);
  if(signedHash!==undefined&&input.plan.chain===5042)
    check(before.payout===arcPayout(input.plan.swap),"wrong Arc payout");
  return beginOwnerAttempt(raw,input,before,current,approval,signedHash);
}

function eventName(p){
  return p.action==="lock"?(p.chain===1?"New":"Locked"):p.action==="release"?"Ready":"Refunded";
}
async function locate(req,s,p,before,head){
  const abi=contracts[p.chain],event=eventName(p),topic=abi.getEvent(event).topicHash;
  const end=number(head.number),start=Math.max(p.height+1,end-2047);
  check(start<=end,"no later finalized block");
  const logs=await req("eth_getLogs",{address:escrow,topics:p.swap?[topic,p.swap]:[topic],
    fromBlock:q(start),toBlock:head.number});
  check(Array.isArray(logs)&&logs.length<=128,"provide a finalized transaction hash");
  const found=logs.filter(l=>{
    check(l&&!l.removed&&l.address?.toLowerCase()===escrow&&l.topics?.[0]===topic&&
      word(l.transactionHash)&&word(l.blockHash)&&number(l.blockNumber)>=start&&
      number(l.blockNumber)<=end&&number(l.transactionIndex)>=0,"invalid event position");
    if(p.swap)return l.topics[1]===p.swap;
    // ETH New has no indexed ID. Match its entire public tuple, including
    // owner and bid nonce, before requesting any transaction by hash.
    // Eleven ABI words (ID followed by the ten-field ETH tuple).
    check(typeof l.data==="string"&&l.data.length===2+11*64,"invalid New event");
    const [id,tuple]=abi.decodeEventLog(event,l.data,l.topics);
    const base=Number(tuple[4])-p.duration;
    if(!Number.isSafeInteger(base)||base<p.now)return false;
    const shape=ownerShape(s,before,base);
    return id===shape.swap&&abi.encodeEventLog(event,[id,shape.tuple]).data===l.data;
  });
  check(found.length===1,"provide a unique finalized transaction hash");
  return found[0];
}
function envelope(tx,p,receipt){
  try{
    const parity=tx.yParity??tx.v;
    const scalar=x=>typeof x==="string"&&/^0x[0-9a-f]{1,64}$/.test(x)?toBeHex(BigInt(x),32):null;
    check(tx.type==="0x2"&&(tx.chainId==null||tx.chainId===q(p.chain))&&
      (parity==="0x0"||parity==="0x1")&&(tx.v==null||tx.v===parity)&&
      (tx.accessList==null||Array.isArray(tx.accessList)&&!tx.accessList.length)&&
      tx.authorizationList==null&&tx.blobVersionedHashes==null&&tx.maxFeePerBlobGas==null&&
      tx.from.toLowerCase()===p.owner&&tx.to.toLowerCase()===escrow&&tx.nonce===q(p.accountNonce)&&
      tx.value===p.value&&typeof tx.input==="string"&&/^0x[0-9a-f]{8,1024}$/.test(tx.input)&&
      (tx.gasPrice==null||tx.gasPrice===receipt.effectiveGasPrice),"unsupported envelope");
    const signed=Transaction.from({type:2,chainId:p.chain,nonce:p.accountNonce,to:escrow,
      data:tx.input,value:tx.value,gasLimit:units(tx.gas),maxFeePerGas:units(tx.maxFeePerGas),
      maxPriorityFeePerGas:units(tx.maxPriorityFeePerGas),accessList:[],
      signature:{yParity:Number(parity),r:scalar(tx.r),s:scalar(tx.s)}});
    check(signed.hash===tx.hash&&signed.from.toLowerCase()===p.owner,"sender mismatch");
    return signed.serialized;
  }catch{throw Error("Owner evidence: invalid mined envelope")}
}
function exactEvent(r,b,from,event){
  const logs=r.logs.filter(l=>l.address?.toLowerCase()===escrow),l=logs[0];
  check(r.status==="0x1"&&r.blockNumber===b.number&&r.blockHash===b.hash&&
    r.from?.toLowerCase()===from&&r.to?.toLowerCase()===escrow&&logs.length===1&&
    !l.removed&&l.transactionHash===r.transactionHash&&l.transactionIndex===r.transactionIndex&&
    l.blockNumber===b.number&&l.blockHash===b.hash&&l.data===event.data&&
    JSON.stringify(l.topics)===JSON.stringify(event.topics),"invalid ordered event");
  return l;
}

// Block state cannot expose the intermediate Ready stage. Bind the two
// successful calls by transaction index, never by timestamp or log order.
async function orderedClaim(req,s,shape,b,ready,claimKey,expected){
  const t=s.arc,abi=contracts[t.chain],id=shape.swap;
  const first=exactEvent(ready,b,t.owner,abi.encodeEventLog("Ready",[id]));
  let hint;
  if(!expected){
    const topics=[abi.getEvent("Claimed").topicHash,id];
    const logs=await req("eth_getLogs",{address:escrow,topics,fromBlock:b.number,toBlock:b.number});
    check(Array.isArray(logs)&&logs.length===1,"missing unique claim");
    [hint]=logs;
    check(!hint.removed&&hint.address?.toLowerCase()===escrow&&hint.blockHash===b.hash&&
      hint.blockNumber===b.number,"wrong claim block");
  }
  const {hash,index}=expected??{hash:hint.transactionHash,index:hint.transactionIndex};
  check(word(hash)&&hash!==ready.transactionHash&&number(index)>number(ready.transactionIndex),
    "incorrect claim order");
  const [r,secret]=await Promise.all([req("eth_getTransactionReceipt",hash),
    req("eth_call",{to:escrow,data:abi.encodeFunctionData("secrets",[id])},b.number)]);
  check(word(secret)&&commitment(secret)===t.claim,"wrong same-block reveal");
  const bytes=unhex(secret.slice(2),32);
  try{check(hex(ec.getPublicKey(bytes))===claimKey,"wrong claim key")}finally{bytes.fill(0)}
  const last=exactEvent(r,b,t.claimer,abi.encodeEventLog("Claimed",[id,secret]));
  check(r.transactionIndex===index&&(!hint||last.data===hint.data&&
    JSON.stringify(last.topics)===JSON.stringify(hint.topics)&&last.logIndex===hint.logIndex)&&
    (first.logIndex==null&&last.logIndex==null||number(first.logIndex)<number(last.logIndex)),
    "claim event disagreement");
  const tx=await req("eth_getTransactionByBlockHashAndIndex",b.hash,r.transactionIndex);
  check(tx.hash===hash&&tx.blockHash===b.hash&&tx.blockNumber===b.number&&
    tx.transactionIndex===r.transactionIndex&&tx.input===abi.encodeFunctionData("claim",[shape.tuple,secret]),
    "wrong claim position or call");
  // The stock counterparty signs a type-2 claim. Recover its sender locally
  // even when the node omitted chainId or returned only yParity.
  envelope(tx,{chain:t.chain,owner:t.claimer,accountNonce:number(tx.nonce),value:"0x0"},r);
  return {hash,index:r.transactionIndex,r,tx};
}

// Ordinary (different-block) maker claim for an indexed XBT payment. The
// notice service bundles this verification with its output-zero handoff.
// Keep the exact lock receipt and reveal checks independent of the outpoint.
export async function indexedTransfer(raw,s,readers,hash){
  const t=s.arc,lock=s.ownerHistory.lock,abi=t.chain===5042?arcAbi:ethAbi;
  const keys=await publicKeys(raw,s),shape=ownerShape(s,keys,t.start),contract=contracts[t.chain];
  check(!s.ownerHistory.release?.sameBlockClaim&&!s.disclosed&&!s.settlement&&
    lock.swap===shape.swap&&lock.hash===s.lock&&(!hash||word(hash)),"wrong indexed claim");
  const event=contract.encodeEventLog(t.chain===5042?"Locked":"New",
    t.chain===5042?[shape.swap]:[shape.swap,shape.tuple]);
  const snap=await finalizedSnapshot(t.chain,readers,async(provider,{head})=>{
    const req=reader(provider),receipt=await req("eth_getTransactionReceipt",s.lock);
    check(receipt.status==="0x1"&&receipt.to?.toLowerCase()===escrow&&receipt.from?.toLowerCase()===t.owner&&
      receipt.blockHash===lock.block&&receipt.blockNumber===lock.height&&
      receipt.transactionIndex===lock.index,"wrong lock receipt");
    const logs=receipt.logs.filter(l=>l.address?.toLowerCase()===escrow),log=logs[0];
    check(logs.length===1&&!log.removed&&log.blockHash===lock.block&&log.blockNumber===lock.height&&
      log.transactionHash===s.lock&&log.transactionIndex===lock.index&&log.data===event.data&&
      JSON.stringify(log.topics)===JSON.stringify(event.topics),"wrong lock log");
    await req("eth_getCode",escrow,lock.height);
    const e=await observe(t,abi,provider,s.lock,hash);
    check(e.id===shape.swap&&e.now===Number(head.timestamp)&&e.stage===3&&e.outcome==="claimed"&&
      word(e.settlement)&&(!hash||e.settlement===hash)&&
      (t.chain===1||e.payout?.toLowerCase()===arcPayout(e.id)),"wrong claim");
    const transfer=await observeClaimTransfer(t,abi,provider,s.lock,e.settlement);
    check(transfer.id===e.id&&transfer.recipient===t.claimer&&transfer.settlement===e.settlement,"wrong transfer");
    const secret=await req("eth_call",{to:escrow,data:contract.encodeFunctionData("secrets",[e.id])},head.number);
    check(word(secret),"missing claim reveal");
    const reveal=unhex(secret.slice(2),32);
    try{check(hex(ec.getPublicKey(reveal))===keys.claimKey,"wrong claim reveal")}finally{reveal.fill(0)}
    return transfer;
  });
  return {...snap,claimKey:keys.claimKey};
}

// Recheck the pinned pair for settlement (including retries after an XBT
// lookup failure). The normal transfer verifier requires Ready in the
// parent. Here the parent must still be locked and both receipts must be
// in the child. Never substitute a synthetic state for a numbered RPC read.
async function orderedVerifier(raw,s){
  s=structuredClone(s);
  const t=s.arc,arc=t.chain===5042,abi=contracts[t.chain];
  const lock=s.ownerHistory.lock,release=s.ownerHistory.release,claim=release.sameBlockClaim;
  check(word(claim?.hash)&&number(claim.index)>number(release.index)&&
    (!s.ownerSettlement||s.ownerSettlement.settlement===claim.hash),"missing or conflicting ordered claim");
  const keys=await publicKeys(raw,s),shape=ownerShape(s,keys,t.start),id=shape.swap;
  check(release.action==="release"&&release.hash===s.ready&&release.swap===id&&
    release.chain===t.chain&&release.owner===t.owner&&word(release.approval)&&
    number(lock.height)<number(release.height)&&release.blockTime<shape.deadlines[0],"wrong release");
  const verify=async(witness,{head})=>{
    // Direct payout callers supply native readers without the flow adapter.
    const provider={request:async request=>minedResponse(request.method,await witness.request(request))};
    const req=reader(provider),prior=q(number(release.height)-1);
    const [b,parent,ready,locked]=await Promise.all([
      req("eth_getBlockByNumber",release.height,false),req("eth_getBlockByNumber",prior,false),
      req("eth_getTransactionReceipt",s.ready),req("eth_getTransactionReceipt",s.lock)]);
    check(b.number===release.height&&b.hash===release.block&&number(b.timestamp)===release.blockTime&&
      ready.transactionIndex===release.index&&parent.number===prior&&word(parent.hash)&&
      parent.hash===b.parentHash&&parent.hash!==b.hash&&number(parent.timestamp)>=lock.blockTime&&
      number(parent.timestamp)+(arc?0:1)<=release.blockTime&&release.blockTime<=number(head.timestamp),
      "invalid release block");
    exactEvent(locked,{number:lock.height,hash:lock.block},t.owner,
      abi.encodeEventLog(arc?"Locked":"New",arc?[id]:[id,shape.tuple]));
    check(locked.transactionIndex===lock.index,"wrong lock index");
    await Promise.all([priorLock(req,s,shape),req("eth_getCode",escrow,lock.height),
      req("eth_getCode",escrow,prior),req("eth_getCode",escrow,b.number)]);
    const tx=await req("eth_getTransactionByBlockHashAndIndex",b.hash,release.index);
    check(tx.blockNumber===b.number&&tx.blockHash===b.hash&&tx.transactionIndex===release.index&&
      tx.hash===s.ready&&tx.input===abi.encodeFunctionData("setReady",[shape.tuple]),"wrong release call");
    envelope(tx,{chain:t.chain,owner:t.owner,accountNonce:release.nonce,value:"0x0"},ready);
    const {r,tx:maker}=await orderedClaim(req,s,shape,b,ready,keys.claimKey,claim);
    const [pre,post,e]=await Promise.all([position(req,t,shape,prior,false),
      position(req,t,shape,b.number,false,false,true),
      observe(t,arc?arcAbi:ethAbi,provider,s.lock,claim.hash)]);
    check(pre.stage===1&&post.claimSeen&&e.id===id&&e.outcome==="claimed"&&
      e.settlement===claim.hash&&e.stage===3&&e.now===number(head.timestamp),"invalid claim state");
    const source=arc?arcPayout(id):escrow,value=BigInt(t.atoms)*10000000000n;
    const paid=arc?BigInt(pre.payoutBalance):value;
    if(arc)check(pre.payout===source&&post.payout===source&&pre.payoutNonce==="0"&&
      post.payoutNonce==="1"&&post.payoutBalance==="0"&&paid>=value,"invalid payout transition");
    else check(units(await req("eth_getBalance",escrow,prior))>=paid,"unfunded escrow");
    const used=units(r.gasUsed),price=units(r.effectiveGasPrice),fee=used*price;
    const cap=units(maker.maxFeePerGas),base=units(b.baseFeePerGas),offer=base+units(maker.maxPriorityFeePerGas);
    check(used>=21000n&&used<=units(maker.gas)&&units(maker.gas)<=units(b.gasLimit)&&
      cap>=base&&price>0n&&price===(offer<cap?offer:cap),"incorrect claim cost");
    const [before,after,n,next]=await Promise.all(["eth_getBalance","eth_getTransactionCount"]
      .flatMap(method=>[prior,b.number].map(tag=>req(method,t.claimer,tag).then(units))));
    check(n===units(maker.nonce)&&next===n+1n&&before>=fee&&after+fee===before+paid,
      "ambiguous same-block payment");
    check((await req("eth_getBlockByNumber",prior,false)).hash===parent.hash&&
      (await req("eth_getBlockByNumber",b.number,false)).hash===b.hash,"claim block changed");
    return {chain:t.chain,asset:arc?"USDC":"ETH",id,settlement:claim.hash,source,
      recipient:t.claimer,atoms:String(t.atoms),paidWei:String(paid),feeWei:String(fee),
      gasUsed:r.gasUsed,effectiveGasPrice:r.effectiveGasPrice,nonce:number(maker.nonce),
      beforeWei:String(before),afterWei:String(after),block:b.hash,parent:parent.hash,
      height:number(b.number),index:r.transactionIndex};
  };
  return {chain:t.chain,claimKey:keys.claimKey,verify};
}

// Public evidence only. Pass the authenticated row and two independent
// native readers. result has the exact ownerSettlement.transfer shape.
export async function orderedTransfer(raw,s,readers){
  const sources=[...readers];
  const {chain,claimKey,verify}=await orderedVerifier(raw,s);
  const {height,hash,result}=await finalizedSnapshot(chain,sources,verify);
  return {height,hash,result,claimKey};
}

// Single witness only. Call inside finalizedSnapshot's (provider,{head})
// callback for a payout that must also read the reveal at head.number.
// Compare the returned transfer with the journal inside that callback.
export async function orderedTransferAt(raw,s,provider,head){
  const {verify}=await orderedVerifier(raw,s);
  return verify(provider,{head});
}

async function collect(req,s,head,known,now){
  const attempt=s.ownerPending,{plan:p}=attempt.review,t=s.arc;
  await previous(req,p);
  const hint=known?null:await locate(req,s,p,attempt.before,head);
  const hash=known??hint.transactionHash;
  check(word(hash),"invalid transaction hash");
  const r=await req("eth_getTransactionReceipt",hash);
  check(r.status==="0x1"&&r.from?.toLowerCase()===p.owner&&r.to?.toLowerCase()===escrow&&
    Array.isArray(r.logs)&&r.logs.length<=256&&number(r.blockNumber)>p.height,"invalid receipt");
  const atReceipt=x=>x?.blockHash===r.blockHash&&x.blockNumber===r.blockNumber&&x.transactionIndex===r.transactionIndex;
  check(!hint||atReceipt(hint),"lookup position changed");
  const b=await req("eth_getBlockByNumber",r.blockNumber,false);
  check(b?.number===r.blockNumber&&b.hash===r.blockHash&&number(b.timestamp)>=p.now&&
    number(b.timestamp)<=number(head.timestamp),"off-chain receipt");
  const mined=anchor(b);
  await req("eth_getCode",escrow,b.number);
  const tx=await req("eth_getTransactionByBlockHashAndIndex",b.hash,r.transactionIndex);
  check(atReceipt(tx)&&tx.hash===hash,"wrong transaction position");
  const serialized=envelope(tx,p,r);
  const max=units(tx.maxFeePerGas),base=BigInt(mined.baseFeePerGas),offered=base+units(tx.maxPriorityFeePerGas);
  check(max>=base&&units(tx.gas)<=BigInt(mined.gasLimit)&&
    units(r.effectiveGasPrice)===(offered<max?offered:max),"mined gas disagreement");
  const lock=p.action==="lock",refund=p.action==="refund";
  const shape=ownerShape(s,attempt.before,lock?(p.chain===1?number(b.timestamp):p.now):t.start);
  if(!lock)await priorLock(req,s,shape);
  const latest=await position(req,t,shape,head.number,false,refund,p.action==="release");
  let state=latest,ordered;
  if(latest.claimSeen){
    state=b.number===head.number?latest:await position(req,t,shape,b.number,false,false,true);
    check(state.payout===latest.payout,"changed release payout");
    if(state.claimSeen){
      const {hash,index}=await orderedClaim(req,s,shape,b,r,attempt.before.claimKey);
      ordered={hash,index};
    }else check(state.stage===2,"release not observed before claim");
  }
  const accountView=await account(req,t,head);
  const logs=r.logs.filter(l=>l.address?.toLowerCase()===escrow).map(l=>{
    check(atReceipt(l)&&l.transactionHash===hash&&!l.removed,"invalid log position");
    return {address:escrow,transactionHash:hash,transactionIndex:l.transactionIndex,blockHash:l.blockHash,
      blockNumber:l.blockNumber,topics:l.topics,data:l.data};
  });
  if(hint)check(logs.some(l=>l.data===hint.data&&JSON.stringify(l.topics)===JSON.stringify(hint.topics)),
    "lookup event changed");
  const receipt={transactionHash:hash,blockHash:b.hash,blockNumber:b.number,transactionIndex:r.transactionIndex,
    status:r.status,from:p.owner,to:escrow,gasUsed:r.gasUsed,effectiveGasPrice:r.effectiveGasPrice,logs};
  const after={...accountView,...state,now,stateRoot:head.stateRoot,lock:lock?hash:s.lock,swap:shape.swap,
    block:{height:number(b.number),timestamp:number(b.timestamp),hash:b.hash},receipt,
    tx:{hash,from:p.owner,to:escrow,chainId:q(p.chain),nonce:tx.nonce,value:tx.value,data:tx.input,
      blockHash:b.hash,transactionIndex:r.transactionIndex}};
  return {serialized,after,mined,...(latest.claimSeen?{latest}:{}),...(ordered?{ordered}:{})};
}

// Only the journal sees the signed bytes and any mined reveal. A failed read
// or disagreement leaves its pending/disclosure checkpoint intact.
export async function recoverFinalizedOwner(raw,offer,id,readers,hash){
  const sources=[...readers],s=await operatorSession(raw,offer),attempt=s?.ownerPending;
  check(attempt&&attempt.review.digest===id&&attempt.review.plan.offer===offer&&
    attempt.review.plan.chain===s.arc.chain&&[1,5042].includes(s.arc.chain),"wrong pending attempt");
  check(hash===undefined||word(hash)&&(!attempt.hash||hash===attempt.hash),"conflicting hash");
  const now=clock(),observations=[];
  await finalizedSnapshot(s.arc.chain,sources,async(provider,{head,index})=>{
    const result=await collect(reader(provider),s,head,hash??attempt.hash,now);
    observations[index]={source:"reader-"+index,...result};
    return result;
  });
  const result=await reconcileOwner(raw,offer,id,observations);
  return observations[0].latest?.claimSeen?{...result,claimSeen:true}:result;
}
