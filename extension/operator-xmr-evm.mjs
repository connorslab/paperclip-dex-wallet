import {minimumLock} from "./lock-policy.mjs";
// Private extension only. No message handler, signer, transport or storage.
// openXmrEvm(session, io) takes a snapshot of the authenticated local journal:
//   approved (including review.pins), messages, acceptedAt,
//   local (maker or taker pubkey), account (local EVM address), revision,
//   joint (XMR address), firstHeight (pre-funding scan anchor), pending:false.
// Owner persists lock (0x hash), plus start from the Arc plan. Follower
// persists notice (authenticated type 19 row). Both pin xmrTxid (bare hex)
// when known and optionally settlement (0x hash). Track readySigned durably.
// Trusted dependencies: readers[2] for this chain, verifyProof,
// current(revision,bid) -> true, scalar(role,bid) -> disposable big-endian
// Uint8Array, observeXmr(expected) -> fresh native find {height,lock}
// (or its lock), or operator_xmr.verify result. For find, map expected.txid
// to lockTxid when present. The local bridge supplies the joint view key.
// Never deserialize io, approvals, authenticated rows or observations from a page.
// Reopen after any journal change. Plans require independent authorization,
// nonce/fee checks and atomic reservation before signing. Never simulate a reveal.
import {AbiCoder,Interface,ZeroAddress,keccak256,toQuantity} from "./evidence/ethers.js";
import {arcPayout,commitment,escrow,observe} from "./evidence/engine.mjs";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";
import {moneroEnvelope} from "./monero-bid.mjs";
import {inspectMoneroNegotiation} from "./monero-negotiation.mjs";
import {sharedMoneroAddress} from "./monero-keys.mjs";
import {secp256k1} from "./crypto-lib.js";
import {ed25519} from "./monero-lib.mjs";
import {hex,unhex} from "./transaction.mjs";
import {encode,decode} from "./peer.mjs";

const margin=3600, confirmations=10;
// BasicSwap 0.19.7 getConfirmAllowance. Still require ten confirmed blocks.
const allowance=Math.floor((confirmations+2*Math.sqrt(confirmations))*120);
const legacyAllowance=confirmations*120*3;

// Arc binds the funding deadline into the transaction. Reconstruct pending
// and mined locks with the policy used when signing, even after a restart.
export function xmrFundingDeadline(start,duration,legacy,advertised){
  const latest=Math.min(start+7200+legacyAllowance,start+duration-2*margin);
  const deadline=advertised??(legacy?latest:Math.min(start+3600+allowance,latest));
  check(positive(deadline)&&deadline>start+1800&&deadline<=latest,"funding deadline");
  return deadline;
}
const clock=()=>Math.floor(Date.now()/1000);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const hash=h=>typeof h==="string"&&/^[a-f0-9]{64}$/.test(h)&&BigInt("0x"+h)>0n;
const word=h=>typeof h==="string"&&h.startsWith("0x")&&hash(h.slice(2));
const account=a=>typeof a==="string"&&/^0x[0-9a-fA-F]{40}$/.test(a)&&BigInt(a)>0n;
const check=(ok,msg)=>{if(!ok)throw Error("XMR escrow: "+msg)};
const text=s=>new TextEncoder().encode(s);

// BasicSwap evm_xmr_swap_1._fixTimeouts and _swap. ETH newSwap uses
// inclusion time. Arc lock signs the absolute tuple and funding deadline.
function shape(c,start,deadline){
  const {owner,claimer,claim,refund,nonce,duration,arc,value,contract}=c;
  check(positive(start)&&start<1e11,"start");
  const deadlines=[1,2,3].map(i=>start+i*duration);
  deadline=xmrFundingDeadline(start,duration,c.legacyLock,deadline);
  const tuple=[owner,claimer,claim,refund,...deadlines,...(arc?[]:[ZeroAddress]),value,nonce];
  const type=contract.getFunction("claim").inputs[0];
  const id=keccak256(AbiCoder.defaultAbiCoder().encode([type],[tuple]));
  return {start,deadline,deadlines,tuple,id};
}

export function readNotice(row,leader,follower,a){
  const {bid,lock:duration}=a;
  check(moneroEnvelope(a,row)&&row.signer===leader&&row.src===leader&&row.dst===follower,
    "unauthenticated lock notice");
  const [,parent,addr,t1,t2,t3,tx,end]=decode(row.payload,19,"bbiiibi");
  const owner=new TextDecoder().decode(addr),lock="0x"+hex(tx);
  check(hex(parent)===bid&&account(owner)&&word(lock)&&t2-t1===BigInt(duration)&&
    t3-t2===BigInt(duration),"lock notice mismatch");
  return {owner:owner.toLowerCase(),lock,start:Number(t1)-duration,deadline:Number(end)};
}

function checkShare(bytes,pin,expected){
  check(bytes instanceof Uint8Array&&bytes.length===32,"missing share");
  const scalar="0x"+hex(bytes),n=BigInt(scalar);
  check(n>0n&&n<ed25519.Point.Fn.ORDER&&commitment(scalar)===expected&&
    hex(secp256k1.getPublicKey(bytes))===pin.adaptor&&
    ed25519.Point.BASE.multiply(n).toHex()===pin.spend,"share mismatch");
}

async function arcChecks(req,c,swap,tag,locking){
  const {contract,owner,claimer}=c;
  const payout=arcPayout(swap.id);
  for(const address of [escrow,owner,claimer,payout]){
    const data="0xfe575a87"+address.slice(2).padStart(64,"0");
    check(await req("eth_call",{to:"0x3600000000000000000000000000000000000000",data},tag)
      ==="0x"+"0".repeat(64),"Arc blocklist");
  }
  if(locking){
    const data=contract.encodeFunctionData("stage",[swap.id]);
    check(await req("eth_call",{to:escrow,data},tag)==="0x"+"0".repeat(64)&&
      await req("eth_getTransactionCount",payout,tag)==="0x0","existing Arc swap");
  }
}

// Require the exact event, including the complete ETH New tuple, in
// addition to engine.observe's signed envelope, call and state checks.
async function inclusion(req,c,tx,event,args,from){
  const r=await req("eth_getTransactionReceipt",tx);
  const expected=c.contract.encodeEventLog(event,args);
  const logs=r.logs.filter(l=>l.address?.toLowerCase()===escrow),l=logs[0];
  check(r.status==="0x1"&&r.from?.toLowerCase()===from&&r.to?.toLowerCase()===escrow&&
    logs.length===1&&!l.removed&&l.transactionHash===tx&&l.transactionIndex===r.transactionIndex&&
    l.blockHash===r.blockHash&&l.blockNumber===r.blockNumber&&l.data===expected.data&&
    JSON.stringify(l.topics)===JSON.stringify(expected.topics),"receipt event");
  await req("eth_getCode",escrow,r.blockNumber);
  return r;
}

async function snapshot(c,readers,locking=false,priorStart){
  const {chain,arc,lock,settlement,contract,abi,owner,claimer}=c;
  return finalizedSnapshot(chain,readers,async(provider,{head})=>{
    const req=(method,...params)=>provider.request({method,params});
    const finalized=Number(head.timestamp);
    if(locking){
      if(!arc)return {finalized};
      const swap=shape(c,priorStart??finalized);
      check(swap.start<=finalized&&Math.max(clock(),finalized)<swap.deadline-(c.legacyLock?legacyAllowance:allowance),"expired Arc draft");
      await arcChecks(req,c,swap,head.number,true);
      return {finalized,start:swap.start};
    }
    check(word(lock),"missing lock");
    const receipt=await req("eth_getTransactionReceipt",lock);
    const block=await req("eth_getBlockByNumber",receipt.blockNumber,false);
    const mined=Number(block.timestamp);
    const swap=shape(c,c.start??mined,c.deadline);
    const {id,start,deadlines,deadline}=swap;
    check(start<=mined&&mined<=finalized&&block.hash===receipt.blockHash&&
      block.number===receipt.blockNumber,"lock inclusion");
    await inclusion(req,c,lock,arc?"Locked":"New",arc?[id]:[id,swap.tuple],owner);
    const e=await observe({...c,start,deadline},abi,provider,lock,settlement);
    check(e.now===finalized&&e.id===id&&(!arc||e.payout?.toLowerCase()===arcPayout(id)),
      "wrong escrow");
    const state={id,start,deadline,deadlines,finalized,lock,lockBlock:block.hash,
      lockHeight:Number(block.number),stage:e.stage,outcome:e.outcome};
    if(!e.outcome){
      if(arc)await arcChecks(req,c,swap,head.number,false);
      else check(BigInt(await req("eth_getBalance",escrow,head.number))>=c.value,"underfunded ETH");
      return state;
    }
    const claimed=e.outcome==="claimed";
    check(e.stage===3&&(claimed||e.outcome==="refunded")&&word(e.settlement),"outcome");
    const data=contract.encodeFunctionData("secrets",[id]);
    const reveal=await req("eth_call",{to:escrow,data},head.number);
    check(word(reveal)&&commitment(reveal)===(claimed?c.claim:c.refund),"invalid reveal");
    const spend=await inclusion(req,c,e.settlement,claimed?"Claimed":"Refunded",
      [id,reveal],claimed?claimer:owner);
    check(Number(spend.blockNumber)>state.lockHeight,"settlement order");
    return {...state,settlement:e.settlement,reveal};
  });
}

function verifyXmr(expected,r){
  check(r&&!r.error&&r.unlocked===true&&hash(r.txid)&&
    (expected.txid===undefined||r.txid===expected.txid)&&r.amount===expected.amount&&
    positive(r.height)&&r.height>=expected.firstHeight&&hash(r.blockHash)&&hash(r.tip)&&
    Number.isSafeInteger(r.confirmations)&&r.confirmations>=expected.minConfirmations&&
    positive(r.observed)&&r.observed<=clock()&&clock()-r.observed<60,"XMR observation");
  if(r.source==="local-view-wallet-and-two-daemons"){
    // BasicSwap findTxB before either participant knows the joint spend key.
    // Positive inclusion only. Never infer absence or a complete key image.
    check(r.address===expected.address&&r.ready===true&&r.unambiguous===true&&
      r.inclusionVerified===true&&r.spent===undefined,"XMR view observation");
  }else{
    check(r.source==="local-wallet-and-two-daemons"&&r.receiptVerified===true&&
      r.spent===false&&expected.txid===r.txid&&
      [r.globalIndex,r.outputIndex].every(i=>Number.isSafeInteger(i)&&i>=0),"XMR observation");
  }
}

export async function openXmrEvm(session,io){
  const s=structuredClone(session);
  s.account??=s.settlementAccount?.address;
  const {approved:a,messages,local,revision,acceptedAt,joint:address,firstHeight}=s;
  const {bid,leader,follower,claimer}=a;
  const {verifyProof,current,scalar,observeXmr}=io;
  const readers=[...io.readers];
  check(readers.length===2&&readers[0]!==readers[1]&&readers.every(r=>typeof r==="function"),
    "independent readers");
  const live=async()=>check(await current(revision,bid)===true,"stale journal");
  check(positive(revision)&&positive(acceptedAt)&&acceptedAt<=clock()&&a.kind===7&&
    a.unit===2&&a.variable===false&&a.minimum===a.receive&&positive(a.lock)&&
    a.lock>=minimumLock(a)&&a.lock<=345600&&leader&&follower&&account(claimer)&&account(s.account)&&
    typeof address==="string"&&/^4[1-9A-HJ-NP-Za-km-z]{94}$/.test(address)&&positive(firstHeight),
    "journal pins");
  await live();
  // Replay at the recorded acceptance time so expiry never blocks recovery.
  // The negotiation verifier checks the digest returned for each full proof.
  const review=await inspectMoneroNegotiation(a,messages,acceptedAt,verifyProof);
  check(review.proofsChecked===2&&!review.next&&review.pins.bid===bid&&
    review.evm?.escrow===escrow&&word(review.evm.nonce),"incomplete negotiation");
  const jointPoint=key=>ed25519.Point.fromBytes(unhex(leader[key],32))
    .add(ed25519.Point.fromBytes(unhex(follower[key],32)));
  check(sharedMoneroAddress(jointPoint("spend"),jointPoint("view"))===address,"joint address");
  const paysEvm=a.get==="XMR",evmPeer=paysEvm?a.taker:a.maker,xmrPeer=paysEvm?a.maker:a.taker;
  const ownerSide=local===evmPeer,role=ownerSide?"leader":"follower";
  check(ownerSide||local===xmrPeer&&s.account.toLowerCase()===claimer.toLowerCase(),"local role");
  if(s.settlementAccount)check(s.account===s.settlementAccount.address&&
    review.evm.chain===s.settlementAccount.chain,"settlement account");
  const {chain}=review.evm,arc=chain===5042,abi=arc?arcAbi:ethAbi;
  // An unused deposit can only return to the pinned external account.
  // A missing notice says nothing about whether the peer locked funds.
  if(s.xmrEvm?.outcome==="unused"){
    check(clock()>=review.deadline+(ownerSide?0:a.lock)&&!s.lock&&!s.xmrTxid&&
      !s.payment&&!s.sweep&&!s.readySigned&&!s.settlement&&
      Object.keys(s.xmrEvm.history).length===0,"unused deposit");
    await live();
    return Object.freeze({role,chain,unused:true});
  }
  const terms=ownerSide?{owner:s.account.toLowerCase(),lock:s.lock,start:s.start}:
    readNotice(s.notice,evmPeer,xmrPeer,a);
  check(terms.owner!==claimer.toLowerCase()&&(!s.lock||s.lock===terms.lock)&&
    (!ownerSide||(!s.notice&&(arc&&s.lock?positive(s.start):s.start===undefined)))&&
    (s.settlement===undefined||word(s.settlement)),"escrow pins");
  const atoms=Number(paysEvm?a.send:a.receive),value=BigInt(atoms)*10000000000n;
  check(s.xmrEvm?.timingVersion===undefined||s.xmrEvm.timingVersion===2,"timing version");
  const legacyLock=ownerSide&&s.xmrEvm?.timingVersion===undefined&&!!(s.lock||s.xmrEvm?.attempt);
  const c={...review.evm,...terms,legacyLock,claimer:claimer.toLowerCase(),arc,abi,contract:new Interface(abi),
    duration:a.lock,atoms,value,settlement:s.settlement};
  const {owner,claim,refund,nonce,duration,lock,contract}=c;
  const expected={address,amount:paysEvm?a.receive:a.send,firstHeight,minConfirmations:confirmations,
    message:"Paperclip EVM-XMR "+bid};
  async function localShare(fn){
    const bytes=await scalar(role,bid);
    try{
      checkShare(bytes,a[role],ownerSide?refund:claim);
      return await fn(bytes);
    }finally{if(bytes instanceof Uint8Array)bytes.fill(0)}
  }
  async function read(){
    await live();
    const {height,hash:block,result}=await snapshot(c,readers);
    await live();
    return {height,block,...result};
  }
  async function inspect(){
    const {reveal,...state}=await read();
    if(ownerSide&&state.stage===1&&Math.max(clock(),state.finalized)<state.deadline-(legacyLock?legacyAllowance:allowance))
      state.noticePayload=encode(19,unhex(bid,28),text(owner),...state.deadlines,
        unhex(lock.slice(2),32),state.deadline);
    return state;
  }
  async function funding(){
    check(!ownerSide&&s.pending===false&&!s.xmrTxid,"funding journal");
    await localShare(()=>{});
    const state=await read();
    const until=Math.min(state.deadline-allowance,state.deadlines[0]-2*margin-allowance);
    check(state.stage===1&&Math.max(clock(),state.finalized)<until,"funding window");
    return {...expected,until,lock,swap:state.id,height:state.height,block:state.block};
  }
  async function withRevealed(consume){
    const {reveal,...state}=await read();
    check(state.outcome===(ownerSide?"claimed":"refunded"),"no finalized peer reveal");
    const bytes=unhex(reveal.slice(2),32);
    try{
      checkShare(bytes,ownerSide?follower:leader,ownerSide?claim:refund);
      return await consume(bytes,state);
    }finally{bytes.fill(0)}
  }
  // plan("lock"|"release") returns the unsigned request. Claim/refund
  // calldata contains a spend share and only goes to a private callback.
  async function plan(action,consume,priorStart){
    const locking=action==="lock",release=action==="release",claiming=action==="claim";
    const disclose=claiming||action==="refund";
    check((locking||release||disclose)&&ownerSide!==claiming&&s.pending===false&&
      !s.settlement&&(!disclose||typeof consume==="function"),"action or journal");
    await live();
    let state,method,args,until,receipt,request;
    if(locking){
      check(!lock&&!s.xmrTxid&&s.readySigned===false,"already locked");
      await localShare(()=>{});
      const {height,hash:block,result}=await snapshot(c,readers,true,priorStart);
      state={height,block,...result};
      until=Math.min(a.expires,review.deadline);
      if(arc){
        const swap=shape(c,state.start);
        method="lock";args=[swap.tuple,swap.deadline];
      }else{
        method="newSwap";args=[claim,refund,c.claimer,duration,duration,duration,ZeroAddress,value,nonce];
      }
    }else{
      if(release||claiming){
        check(hash(s.xmrTxid)||release&&s.xmrTxid===undefined,"missing XMR transaction");
        request=Object.freeze({...expected,...(s.xmrTxid?{txid:s.xmrTxid}:{})});
        const reply=structuredClone(await observeXmr(request));
        if(reply&&Object.hasOwn(reply,"lock")){
          receipt=reply.lock;
          check(!reply.error&&positive(reply.height)&&receipt?.source==="local-view-wallet-and-two-daemons"&&
            reply.height-receipt.height===receipt.confirmations,"XMR observation height");
        }else receipt=reply;
        verifyXmr(request,receipt);
      }
      state=await read();
      const {stage,finalized,start,deadline,deadlines:[first,second,third]}=state;
      check(stage===1||stage===2,"already settled");
      args=[shape(c,start,deadline).tuple];
      if(release){
        check(stage===1&&s.readySigned===false,"release stage");
        method="setReady";until=first-margin;
      }else if(claiming){
        check(stage===2||finalized>=first,"claim window");
        method="claim";until=finalized>=third?Infinity:second-margin;
      }else{
        // No negative XMR inference from missing data. Only the timed
        // fallback or the second refund window, never a pending setReady.
        const early=stage===1&&s.readySigned===false&&!s.xmrTxid&&finalized>=first-2*margin;
        check(finalized>=second||early,"refund window");
        method="refund";until=(finalized>=second?third:first)-margin;
      }
    }
    async function finish(bytes){
      await live();
      const now=Math.max(clock(),state.finalized);
      if(receipt){
        verifyXmr(request,receipt);
        until=Math.min(until,receipt.observed+60);
      }
      check(now<until,"expired window");
      const tx={from:claiming?c.claimer:owner,to:escrow,value:toQuantity(locking?value:0),
        data:contract.encodeFunctionData(method,bytes?[...args,"0x"+hex(bytes)]:args)};
      const result={action,chain,bid,revision,height:state.height,block:state.block,
        start:state.start,swap:state.id,until:Math.min(until,clock()+60),tx,
        ...(receipt?{xmrTxid:receipt.txid}:{})};
      return disclose?consume(result):result;
    }
    return disclose?localShare(finish):finish();
  }
  await live();
  return Object.freeze({role,chain,inspect,funding,plan,withRevealed});
}
