// Local, message-only operation. No transaction signer, provider handoff,
// page messaging, delivery, or permission to spend. Readers are trusted
// extension capabilities, never data from the peer.
import {secp256k1 as ec,sha256,ripemd160,schnorr} from "./crypto-lib.js";
import {concat,hex,unhex} from "./transaction.mjs";
import {encode,decode,proven,hasOfferTime} from "./peer.mjs";
import {deriveOperatorKeys,walletScript} from "./engine.mjs";
import {operatorSession} from "./recovery.mjs";
import {scriptFor} from "./joint-payment.mjs";
import {checkUtxoDeposit} from "./trusted-input.mjs";
import {verifyInclusion} from "./preflight.mjs";
import {ownerShape} from "./operator-evm-owner.mjs";
import {Interface} from "./evidence/ethers.js";
import {escrow,arcPayout,observe,observeClaimTransfer} from "./evidence/engine.mjs";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";

const check=ok=>{if(!ok)throw Error("Unverified EVM owner record")};
const text=s=>new TextEncoder().encode(s);
const address=b=>new TextDecoder("utf-8",{fatal:true}).decode(b).toLowerCase();
const clock=()=>Math.floor(Date.now()/1000);
const word=x=>typeof x==="string"&&/^0x[0-9a-f]{64}$/.test(x)&&BigInt(x)>0n;
const time=id=>{
  unhex(id,28);
  return Number(BigInt("0x"+id.slice(0,16)));
};

// Imported EVM rows may lack historyOnly. Do not erase the native import
// marker by rewriting such a row, even when a valid older lock is visible.
async function local(raw,s){
  const key=await crypto.subtle.importKey("raw",raw,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const index="session/"+hex(new Uint8Array(await crypto.subtle.sign("HMAC",key,
    text("Paperclip/"+s.network+"/index/"+s.offer))));
  const row=await new Promise((resolve,reject)=>{
    const open=indexedDB.open("paperclip-"+s.network+"-recovery",1);
    open.onupgradeneeded=()=>open.transaction.abort();
    open.onerror=open.onblocked=()=>reject(Error("Journal unavailable"));
    open.onsuccess=()=>{
      const db=open.result;
      try{
        const tx=db.transaction("locks"),get=tx.objectStore("locks").get(index);
        tx.oncomplete=()=>resolve(get.result);
        tx.onabort=()=>reject(Error("Journal unavailable"));
      }catch(e){reject(e)}finally{db.close()}
    };
  });
  check(row?.revision===s.revision&&!row.imported);
}

function transcript(s,k,preLock=false){
  const {approved:a,arc:t,messages:m}=s,[ad,bid,accept]=m,lock=s.ownerHistory?.lock;
  check(m.length===(s.ownerNotice?4:3)&&ad.id===s.offer&&ad.signer===a.maker&&
    bid.src===a.taker&&bid.dst===a.maker&&bid.bound===true&&a.taker!==a.maker&&
    hex(ec.getPublicKey(k.identity))===a.taker&&accept.src===a.maker&&
    accept.dst===a.taker&&accept.signer===a.maker&&new Set(m.map(x=>x.id)).size===m.length);
  // Stock 2.1 authenticates the payload but not its time or recipient.
  // It is usable only with an already pinned local bid and receipt time.
  const sent=time(bid.id);
  const start=preLock?clock():t.start;
  check(sent>0&&s.deadline===sent+600&&hasOfferTime(a.expires,sent)&&sent<=start+60&&
    (a.stockBid==null||a.stockBid===bid.id));
  if(accept.bound===true){
    check(accept.sent===time(accept.id)&&accept.sent>=sent-60&&accept.sent<=s.deadline+60);
  }else{
    check(accept.bound===false&&ad.bound===false&&s.route==="nostr-peer"&&s.verifiedOffer===true&&
      a.stockBid===bid.id&&Number.isSafeInteger(accept.received)&&
      accept.received>=sent&&accept.received<s.deadline);
  }
  // HEAD signs the key proof over the offer. The bid ID comes from the
  // encrypted SMSG wire, not from the offer, the Nostr ID or the payload.
  const b=decode(bid.payload,17,"ibiii-bbb",false);
  const reply=decode(accept.payload,18,"bbbbbi",false);
  check(b[1]===1n&&hex(b[2])===s.offer&&b[3]===600n&&b[4]===BigInt(a.receive)&&
    b[5]===BigInt(a.send)&&hex(b[7])===hex(k.view)&&hex(b[9])===hex(text("nostr"))&&
    hex(reply[1])===bid.id&&address(reply[2])===t.claimer&&address(reply[5])===escrow&&
    !reply[6]&&ec.utils.isValidSecretKey(reply[3])&&hex(reply[3])!==hex(k.view));
  const refundKey=hex(proven(b[8],"kbsl",s.offer)),claimKey=hex(proven(reply[4],"kbsf",s.offer));
  check(refundKey===hex(ec.getPublicKey(k.share))&&claimKey!==refundKey);
  const shape=ownerShape(s,{claimKey,refundKey},start);
  if(preLock){
    check(!s.lock&&!lock&&!s.ownerNotice&&!s.ready&&!s.funding&&s.stage==="escrow review");
    return;
  }
  check(lock.action==="lock"&&lock.hash===s.lock&&word(s.lock)&&lock.chain===t.chain&&word(lock.block)&&
    lock.owner===t.owner&&lock.swap===shape.swap&&lock.start===t.start&&
    t.deadline===shape.deadline&&lock.deadline===t.deadline&&word(lock.approval)&&
    JSON.stringify(lock.deadlines)===JSON.stringify(shape.deadlines));
  const payload=encode(19,unhex(bid.id,28),text(t.owner),...shape.deadlines,
    unhex(s.lock.slice(2),32),t.deadline);
  if(s.ownerNotice)check(m[3].payload===payload&&m[3].id===s.ownerNotice.mid&&
    m[3].src===a.taker&&m[3].dst===a.maker&&m[3].bound===true);
  return {payload,claimKey,shape,abi:t.chain===1?ethAbi:arcAbi};
}

// The caller must first load the exact, authenticated operatorSession row.
// Reuse both ownership proofs and the stock reply rule before signing.
export async function verifyPayerTranscript(raw,s,action){
  check(["lock","release","refund"].includes(action)&&!s.historyOnly&&!s.ownerSettlement&&
    !s.ownerPending&&!s.pendingTx&&!s.disclosed&&!s.settlement);
  const k=await deriveOperatorKeys(raw,s.nonce,s.offer);
  try{transcript(s,k,action==="lock")}
  finally{for(const key of Object.values(k))key.fill(0)}
}

// SMSG 2.2, payload format 2, Nostr only. This private function has no
// arbitrary-message entry point. The only input text is the verified type 19.
async function seal(s,k,payload,now){
  const le=n=>Uint8Array.of(n,n>>>8,n>>>16,n>>>24);
  const stamp=concat(le(now),le(0)),version=Uint8Array.of(2,2);
  const to=unhex(s.approved.maker,33),data=unhex(payload);
  check(data[0]===19&&now===(now>>>0));
  const sig=ec.sign(sha256(sha256(concat(version,stamp,to,data))),k.identity,
    {prehash:false,format:"recovered",lowS:true});
  sig[0]+=31;
  const plain=concat(Uint8Array.of(249,0),ripemd160(sha256(ec.getPublicKey(k.identity))),sig,le(data.length),data);
  const r=ec.utils.randomSecretKey(),outer=ec.utils.randomSecretKey(),iv=crypto.getRandomValues(new Uint8Array(16));
  let point,material;
  try{
    point=ec.getSharedSecret(r,to);
    material=new Uint8Array(await crypto.subtle.digest("SHA-512",sha256(point)));
    const aes=await crypto.subtle.importKey("raw",material.subarray(0,32),"AES-CBC",false,["encrypt"]);
    const mac=await crypto.subtle.importKey("raw",material.subarray(32),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
    const cipher=new Uint8Array(await crypto.subtle.encrypt({name:"AES-CBC",iv},aes,plain));
    const header=concat(version,Uint8Array.of(0),stamp,le(3600),iv,ec.getPublicKey(r));
    const body=concat(le(cipher.length),cipher);
    const auth=new Uint8Array(await crypto.subtle.sign("HMAC",mac,concat(header,body)));
    const wire=concat(header,auth,body),mid=hex(concat(stamp.reverse(),ripemd160(wire)));
    const content=btoa(String.fromCharCode(...new Uint8Array(8),...wire));
    const tags=[["t","bsx"],["expiration",String(now+3600)]],pubkey=hex(schnorr.getPublicKey(outer));
    const hash=sha256(text(JSON.stringify([0,pubkey,now,4859,tags,content])));
    return {mid,event:{kind:4859,pubkey,created_at:now,tags,content,id:hex(hash),sig:hex(schnorr.sign(hash,outer))}};
  }finally{
    r.fill(0);outer.fill(0);plain.fill(0);point?.fill(0);material?.fill(0);
  }
}

async function evidence(s,ctx,readers,notice,hash){
  const t=s.arc,lock=s.ownerHistory.lock;
  const contract=new Interface(ctx.abi),arc=t.chain===5042;
  const event=contract.encodeEventLog(arc?"Locked":"New",arc?[lock.swap]:[lock.swap,ctx.shape.tuple]);
  return finalizedSnapshot(t.chain,readers,async(provider,{head})=>{
    const req=(method,...params)=>provider.request({method,params});
    const receipt=await req("eth_getTransactionReceipt",s.lock);
    check(receipt.status==="0x1"&&receipt.to?.toLowerCase()===escrow&&
      receipt.blockHash===lock.block&&receipt.blockNumber===lock.height&&
      receipt.transactionIndex===lock.index&&receipt.from?.toLowerCase()===t.owner);
    const logs=receipt.logs.filter(l=>l.address?.toLowerCase()===escrow),l=logs[0];
    check(logs.length===1&&!l.removed&&l.blockHash===lock.block&&l.blockNumber===lock.height&&
      l.transactionHash===s.lock&&l.transactionIndex===lock.index&&l.data===event.data&&
      JSON.stringify(l.topics)===JSON.stringify(event.topics));
    await req("eth_getCode",escrow,lock.height);
    const e=await observe(t,ctx.abi,provider,s.lock,hash);
    check(e.id===ctx.shape.swap&&e.now===Number(head.timestamp)&&
      (t.chain===1||e.payout?.toLowerCase()===arcPayout(e.id)));
    if(notice){
      check(e.stage===1&&!e.outcome&&e.now<t.deadline);
      return {swap:e.id};
    }
    check(e.stage===3&&word(e.settlement)&&(!hash||hash===e.settlement));
    if(e.outcome==="refunded"){
      const r=s.ownerHistory.refund;
      check(s.stage==="owner refunded"&&s.disclosed?.action==="refund"&&s.disclosed.swap===e.id&&
        s.disclosed.contract===escrow&&r?.action==="refund"&&r.swap===e.id&&r.owner===t.owner&&
        r.chain===t.chain&&word(r.approval)&&r.hash===e.settlement&&s.settlement===e.settlement);
      const spend=await req("eth_getTransactionReceipt",e.settlement);
      check(spend.blockHash===r.block&&spend.blockNumber===r.height&&spend.transactionIndex===r.index&&
        Number(r.height)>Number(lock.height)&&spend.from?.toLowerCase()===t.owner);
      return {outcome:e.outcome,settlement:e.settlement,swap:e.id};
    }
    check(e.outcome==="claimed"&&!s.disclosed&&!s.settlement);
    const transfer=await observeClaimTransfer(t,ctx.abi,provider,s.lock,e.settlement);
    const reveal=await req("eth_call",{to:escrow,data:contract.encodeFunctionData("secrets",[e.id])},head.number);
    check(word(reveal)&&transfer.id===e.id&&transfer.recipient===t.claimer&&transfer.settlement===e.settlement);
    const bytes=unhex(reveal.slice(2),32);
    try{check(hex(ec.getPublicKey(bytes))===ctx.claimKey)}finally{bytes.fill(0)}
    return {outcome:e.outcome,settlement:e.settlement,swap:e.id,transfer};
  });
}

async function withRow(raw,offer,revision,fn){
  const s=await operatorSession(raw,offer);
  check(s?.offer===offer&&s.revision===revision&&!s.historyOnly&&!s.ownerPending&&!s.pendingTx&&
    s.ownerHistory?.lock&&["owner locked","owner released","owner refunded","owner "+s.approved.get+" recoverable"].includes(s.stage));
  await local(raw,s);
  const k=await deriveOperatorKeys(raw,s.nonce,s.offer);
  try{return await fn(s,k,transcript(s,k))}
  catch{throw Error("Owner confirmation unavailable")}
  finally{for(const key of Object.values(k))key.fill(0)}
}

// Persist one ciphertext before returning it. Never replace a lost notice.
// Delivery and its separate approval remain the caller's responsibility.
export function prepareOwnerNotice(raw,offer,revision,readers){
  const sources=[...readers];
  return withRow(raw,offer,revision,async(s,k,ctx)=>{
    check(s.stage==="owner locked"&&!s.disclosed&&!s.settlement&&!s.ready&&!s.outbox&&clock()<s.arc.deadline);
    const proof=await evidence(s,ctx,sources,true);
    if(!s.ownerNotice){
      const notice=await seal(s,k,ctx.payload,clock());
      check(clock()<s.arc.deadline);
      s.messages.push({id:notice.mid,src:s.approved.taker,dst:s.approved.maker,bound:true,payload:ctx.payload});
      s.ownerNotice={...notice,block:proof.hash,height:proof.height};
      await operatorSession(raw,offer,s);
    }
    const {event,mid}=s.ownerNotice;
    check(clock()<Math.min(event.created_at+3600,s.arc.deadline));
    return {offer,revision:s.revision,event,mid,lock:s.lock};
  });
}

// Confirm the maker's transfer or an already reconciled owner refund. Keep
// the public recovery references only. Re-read the claim on any future use.
export function confirmOwnerSettlement(raw,offer,revision,readers,{hash,xbt}={}){
  const sources=[...readers],proof=structuredClone(xbt);
  check(hash===undefined||word(hash));
  return withRow(raw,offer,revision,async(s,k,ctx)=>{
    const prior=s.ownerSettlement;
    check(!prior||!hash||prior.settlement===hash);
    const snap=await evidence(s,ctx,sources,false,hash??prior?.settlement??s.settlement);
    const result=snap.result;
    const record={...result,bid:s.messages[1].id,lock:s.lock,chain:s.arc.chain};
    if(result.outcome==="claimed"){
      const coin=s.approved.get,n=proof[coin],script=scriptFor(unhex(s.joint,33));
      const deposit=checkUtxoDeposit(coin,{txid:n.txid,index:0},script,proof);
      check(n.headerVerified===true&&deposit.amount===BigInt(s.approved.receive)&&
        (!s.funding||s.funding.txid===n.txid&&s.funding.raw===n.raw));
      verifyInclusion(coin,{txid:n.txid,vout:0,amount:deposit.amount,script},{
        coin,raw:n.raw,pos:n.pos,branch:n.branch,height:n.height,tip:n.hash,
        at:n.height-n.depth+1,root:hex(unhex(n.origin,coin==="XBT"?164:80).slice(36,68).reverse())
      },n,6);
      s.funding={txid:n.txid,raw:n.raw};
      record.recovery={coin,txid:n.txid,vout:0,script,amount:n.amount,
        claimKey:ctx.claimKey,destination:await walletScript(raw,coin)};
      s.stage="owner "+s.approved.get+" recoverable";
    }
    if(prior)check(JSON.stringify(prior)===JSON.stringify(record));
    else{
      s.ownerSettlement=record;
      s.ownerConfirmation={height:snap.height,block:snap.hash};
      s.receipt=result.outcome==="claimed"?"EVM claim confirmed. Verify "+s.approved.get+" recovery.":"EVM refund confirmed";
      await operatorSession(raw,offer,s);
    }
    return {offer,revision:s.revision,stage:s.stage,...record};
  });
}
