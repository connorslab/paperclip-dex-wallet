import {ownerLockProof} from "./evm-lock-proof.mjs";
import {checkListing} from "./listing.mjs";
import {negotiate,bidVersion,needsHeader,negotiated} from "./negotiated.mjs";
import {minimumLock,startRestriction,boundAnchor} from "./lock-policy.mjs";
import {claimGasRequest} from "./operator-fees.mjs";
// Private taker. The site supplies a signed advertisement only. All exchange
// keys, recipient checks and the encrypted transcript stay in the extension.
import {secp256k1 as ec,sha256} from "./crypto-lib.js";
import {keccak_256} from "./monero-lib.mjs";
import {layout} from "./vault.mjs";
import {concat,hex,unhex} from "./transaction.mjs";
import {deriveOperatorKeys,walletScript} from "./engine.mjs";
import {reviewMarket} from "./trusted-input.mjs";
import {operatorSession,operatorOffers,readOperators} from "./recovery.mjs";
import {channel} from "./broadcast.mjs";
import {openEvent} from "./envelope.mjs";
import {sealMessage,sealArcBid,seconds} from "./relay.mjs";
import {hasOfferTime,operatorBid,inspectOperator,operatorRefundReply,encode,decode,proofHash,proven,utxoProtocol,matchesProtocol} from "./peer.mjs";
import {isUtxoChain,confirmationAllowance} from "./preflight.mjs";

const check=(ok)=>{if(!ok)throw Error("Invalid private swap state")};
// Private build gate. No runtime flag, page message or remote response can arm it.
export const armed=false;
export const fundedUtxo=true;
export const privateEvm=true;
const evmAsset=asset=>asset==="ETH"||asset==="USDC";
function settlementPair(a){
  return a?.kind===7&&[1,2,9].includes(a.protocol)&&a.lock>=minimumLock(a)&&
    (isUtxoChain(a.pay)&&evmAsset(a.get)||isUtxoChain(a.get)&&evmAsset(a.pay));
}
function settlementSession(s){
  const a=s.approved,d=s.settlementAccount;
  return !!(privateEvm&&settlementPair(a)&&d&&d.address===a.destination&&
    d.chain===([a.get,a.pay].includes("ETH")?1:5042)&&
    /^0x[0-9a-f]{40}$/.test(d.address)&&/^0x[0-9a-f]{40}$/.test(d.external)&&
    d.address!==d.external&&Number.isInteger(d.index)&&d.index>=0&&d.index<2147483648);
}
// Only local drafts derived from a verified maker offer may use this lane.
// Never grandfather an older draft or a private simulator session.
export function canApprove(s){
  if(s?.historyOnly)return false;
  if(armed)return true;
  const a=s?.approved;
  return !!(fundedUtxo&&s?.verifiedOffer===true&&!s.historyOnly&&
    (s.route==="nostr-peer"||(!s.route&&(s.stage==="draft"||s.stage==="draft cancelled"&&settlementSession(s))))&&
    a?.network==="main"&&a.offer===s.offer&&
    (a.kind===5&&direct(a)&&matchesProtocol(a.get,a.pay,a.protocol)||settlementSession(s))&&
    a.depth===6&&a.unit===2&&
    !a.flexible&&a.lock>=minimumLock(a)&&a.lock<=345600&&
    (s.messages[0].bound===true||stockSession(s))&&s.messages[0].id===a.offer&&s.messages[0].signer===a.maker);
}
const stockSession=s=>s.messages[0].bound===false&&s.approved.stockBid===s.messages[1].id&&
  s.messages[1].src===s.approved.taker&&s.messages[1].dst===s.approved.maker&&
  s.messages[1].bound===true&&(direct(s.approved)||settlementSession(s));
const expectedType=s=>(direct(s.approved)?{2:"07",4:"09",5:"0a"}:{2:"12",3:"13"})[s.messages.length];
function matchesReply(s,m){
  const type=expectedType(s);
  return !!type&&negotiated(s.approved,m)&&m.signer===s.approved.maker&&m.payload.startsWith(type+"0a1c"+s.messages[1].id)&&
    (m.bound||fundedUtxo&&s.route==="nostr-peer"&&s.verifiedOffer&&stockSession(s))&&
    !s.messages.some(old=>old.id===m.id||old.payload===m.payload);
}
function sendDeadline(s){
  if(s.stage==="draft")return Math.min(s.approved.expires,s.deadline);
  if(s.stage==="refund reply")return Math.min(s.deadline+600,s.outbox.created_at+600);
  return s.deadline;
}
const text=s=>new TextEncoder().encode(s);
const string=b=>new TextDecoder("utf-8",{fatal:true}).decode(b);
const pub=k=>ec.getPublicKey(k);
const commitment=p=>"0x"+hex(keccak_256(ec.Point.fromBytes(p).toBytes(false).slice(1)));
const escrow="0x7df19ad2321ad2da0f20e9c1d51378d9eb100ea6";
const direct=a=>utxoProtocol(a.get,a.pay)!==null;
function evmPayer(a){
  const paying=["ETH","USDC"].includes(a.pay);
  check(a.kind===7&&isUtxoChain(paying?a.get:a.pay)&&
    (paying||["ETH","USDC"].includes(a.get)));
  return paying;
}
// Reserve six confirmations, the escrow release margins and two minutes
// for submission. The maker's published deadline is for confirmation.
export function fundingCutoff(deadline,firstTimeout,coin="XBT"){
  // BasicSwap getConfirmAllowance budgets n + two standard deviations.
  // Retain the longer local allowance against the escrow timeout itself.
  const local=confirmationAllowance(coin),margin=3600;
  const target=coin==="LTC"?150:600;
  const maker=Math.floor((6+2*Math.sqrt(6))*target);
  return Math.min(deadline-maker,firstTimeout-2*margin-local)-120;
}
export function sendBy(s){
  const arc=s.arc;
  if(isUtxoChain(s.approved.pay)&&["ETH","USDC"].includes(s.approved.get)&&
    Number.isSafeInteger(arc?.deadline)&&Number.isSafeInteger(arc.start)&&Number.isSafeInteger(arc.duration))
    return fundingCutoff(arc.deadline,arc.start+arc.duration,s.approved.pay);
}
export const summary=s=>({offer:s.offer,pay:s.approved.pay,asset:s.approved.get,stage:s.stage,expires:sendDeadline(s),bid:s.messages[1].id,
  approvals:canApprove(s),monitorUntil:(s.deadline+4*s.approved.lock+86400)*1000,gasRequested:!!s.approved.gasRequest,
  ...(s.historyOnly?{historyOnly:true}:{}),
  revision:s.revision,event:s.outbox?.id,route:s.route,send:s.approved.send,receive:s.approved.receive,disclosed:!!s.disclosed,
  destination:s.approved.destination,recipient:direct(s.approved)?null:s.settlementAccount?.external??s.approved.destination,
  settlementAccount:s.settlementAccount,ownerPending:s.ownerPending?.hash,notice:s.ownerNotice?.event.id,
  evmHash:s.disclosed?.hash??s.ownerPending?.hash,evmStart:s.arc?.start,duration:s.arc?.duration,
  transfer:s.transferPending?.action,transferHash:s.transferPending?.hash,feePaid:s.transferHistory?.fee?.hash,
  withdrawal:s.transferHistory?.withdraw?.hash,noticeStatus:s.ownerNotice?.delivery?.status,
  payout:s.ownerPayout?.status,payoutHash:s.ownerPayout?.txid,lockDeadline:s.arc?.deadline,sendBy:sendBy(s),
  releaseHash:s.ownerHistory?.release?.hash,claimHash:s.ownerSettlement?.settlement,
  anchored:!!s.xbtAnchor,lockDuration:s.approved.lock,
  pendingAction:s.ownerPending?.review.plan.action,
  makerLock:direct(s.approved)?s.btcLock?.txid:s.lock,makerVout:s.btcLock?.vout,
  funding:s.funding?.txid||(s.pendingTx?.plan?.kind==="funding"?s.pendingTx.txid:undefined),
  replyUntil:["awaiting claim","awaiting escrow"].includes(s.stage)?s.deadline+s.approved.lock:undefined,
  localFundingOnly:s.stage==="funding signed"&&s.pendingTx?.plan?.kind==="funding"&&!s.funding,
  fundingVout:s.funding?.vout,fundingProof:s.fundingProof,makerProof:s.makerProof,refund:s.refundHash,
  ownerProof:s.ownerHistory?.lock&&ownerLockProof(s.approved.pay,s.ownerHistory.lock),
  txid:s.settlement||(["claim","recovery","refund","swipe"].includes(s.pendingTx?.plan?.kind)?s.pendingTx.txid:undefined),
  receipt:s.receipt,makerRefund:s.makerRefund});
export async function usingKeys(raw,s,fn){
  const keys=await deriveOperatorKeys(raw,s.nonce,s.offer);
  try{return await fn(keys)}finally{for(const key of Object.values(keys))key.fill(0)}
}
async function outgoing(s,k,payload){
  const {maker,taker}=s.approved;
  const seal=payload.startsWith("11")?sealArcBid:sealMessage;
  const {mid,event}=await seal(k.identity,unhex(maker,33),payload,seconds(),needsHeader(s.approved));
  s.messages.push({id:mid,src:taker,dst:maker,payload,bound:true,headerSigned:needsHeader(s.approved)});
  s.outbox=event;
}
function evmBid(a,k){
  const pk=pub(k.share);
  const paying=evmPayer(a);
  const proof=ec.sign(proofHash(paying?"kbsl":"kbsf",pk,a.offer),k.share,
    {prehash:false,lowS:true,format:"compact"});
  if(a.gasRequest!==undefined)check(!paying&&isUtxoChain(a.pay)&&a.gasRequest===claimGasRequest(a.get));
  return encode(17,bidVersion(a),unhex(a.offer,28),600,a.receive,a.send,paying?null:text(a.destination),
    k.view,concat(pk,proof),text("nostr"),a.gasRequest??null);
}
// A live listing may outlast the taker's ten-minute reply window. Only
// replace an unanswered local bid, never a contract or a recovery journal.
export function retryableBid(s,now=seconds()){
  const a=s?.approved;
  if(!a||s.route!=="nostr-peer"||s.imported||s.historyOnly||s.offer!==a.offer||
    !Number.isSafeInteger(s.deadline)||s.deadline<=0||s.deadline>now||!hasOfferTime(a.expires,now)||
    s.btcLock||s.lock||s.makerProof||s.pendingTx||s.funding||s.fundingProof||s.settlement||
    s.transferPending||s.ownerPending||s.ownerHistory||s.ownerNotice||s.ownerPayout||s.arc||s.ready||
    s.disclosed||s.refundHash||s.resumeApproval?.fundingStarted||s.resumeApproval?.wire||
    s.acceptedAt||s.joint||s.pending||s.readySigned||s.peerLock||s.chainTx||s.payment||s.xmrTxid||
    s.sweep||s.observedEvmLock||s.reportedEvmLock||s.fragments?.length||!s.messages?.[0])return false;
  const unused=s.xmrVersion===1&&s.stage==="evm unused deposit";
  const closed=unused||s.stage==="draft cancelled";
  if(closed){
    if(a.kind!==7||!s.settlementAccount)return false;
  }else if(s.stage!=="awaiting maker"||!["Relay acknowledged","Delivery uncertain"].includes(s.receipt)||
    s.xmrEvm||s.transferHistory)return false;
  if(s.xmrVersion===1){
    const leader=a.get==="XMR",other=leader?a.pay:a.get,e=s.xmrEvm;
    if(!(leader||a.pay==="XMR")||!s.initialEvent||s.local!==a.taker||s.messages[0].id!==a.bid||
      s.deadline!==s.messages[0].sent+600||s.messages.length!==(a.kind===5&&leader?1:5)||
      s.transferHistory||s.pending!==false||s.readySigned!==false||a[leader?"follower":"leader"])return false;
    if(a.kind===5)return !s.settlementAccount&&isUtxoChain(other);
    return !!(a.kind===7&&evmAsset(other)&&s.settlementAccount?.address===s.account&&s.account&&
      (!closed||(unused||s.evmComplete)&&e?.expiredBid&&e.expiredFrom==="awaiting maker"&&
        e.outcome==="unused"&&!e.attempt&&!s.outbox?.length));
  }
  if(s.xmrVersion||s.xmrEvm||s.messages.length!==2||!canApprove(s))return false;
  if(closed)return !s.outbox&&s.receipt==="No lock submitted from this wallet";
  return !!(s.outbox?.created_at===s.deadline-600&&s.outbox.id&&
    (a.kind===5&&direct(a)&&!s.settlementAccount||settlementSession(s)&&!evmPayer(a)));
}

// The old account must be clear on both providers. A UI balance, an expired
// timer or a cancelled label alone cannot retire an EVM deposit.
export async function checkRetryAccount(s,external){
  try{await requireEmptyAccount(s,external)}catch{throw Error("deposit")}
}
async function requireEmptyAccount(s,external){
  const d=s.settlementAccount;
  check(retryableBid(s)&&d&&d.external===external&&d.chain===([s.approved.pay,s.approved.get].includes("ETH")?1:5042));
  const history=s.xmrEvm?.history??s.transferHistory??{};
  const returned=history.withdraw;
  check(Object.keys(history).every(k=>k==="withdraw")&&(!returned||
    returned.destination===external&&Number.isSafeInteger(returned.nonce)&&returned.nonce>=0&&returned.hash));
  const nonce=returned?"0x"+(returned.nonce+1).toString(16):"0x0";
  const {depositKey}=await import("./settlement-deposit.mjs");
  const key=depositKey(d);
  await checkEmptySettlement(s,nonce);
  check(!(await chrome.storage.local.get(key))[key]&&!(await chrome.storage.session.get("depositBids")).depositBids?.[s.offer]);
}
export async function checkEmptySettlement(s,nonce="0x0"){
  const d=s.settlementAccount;
  const {finalizedSnapshot}=await import("./evidence/finalized.mjs");
  const readers=[reader(0,d.chain),reader(1,d.chain)];
  await finalizedSnapshot(d.chain,readers,async(provider,{head})=>{
    check(Number(head.timestamp)>=s.deadline);
    const read=method=>provider.request({method,params:[d.address,head.number]});
    check(await read("eth_getBalance")==="0x0"&&await read("eth_getTransactionCount")===nonce);
    return true;
  });
  await Promise.all(readers.map(async read=>{
    const height=await read("eth_blockNumber");
    check(/^0x[1-9a-f][0-9a-f]*$/.test(height));
    await Promise.all([height,"pending"].map(async tag=>{
      check(await read("eth_getBalance",d.address,tag)==="0x0"&&await read("eth_getTransactionCount",d.address,tag)===nonce);
    }));
  }));
}
export async function draftBid(raw,pending,event,replaceRevision){
  if(privateEvm&&settlementPair(pending.offer)){
    return navigator.locks.request("paperclip-evm-index",()=>saveDraft(raw,pending,event,replaceRevision));
  }
  return saveDraft(raw,pending,event,replaceRevision);
}
async function saveDraft(raw,pending,event,replaceRevision){
  pending=structuredClone(pending);
  event=structuredClone(event);
  const {fill,maker,recipient,depth}=await reviewMarket(pending,event);
  const now=seconds();
  check(!startRestriction(fill)&&hasOfferTime(fill.expires,now));
  const msg=await openEvent(event,unhex(channel,32),now);
  check(msg.signer===maker&&msg.id===fill.id);
  const s={network:"main-v1-"+layout(raw),revision:0,offer:fill.id,stage:"draft",
    messages:[{...msg,src:maker}],nonce:hex(crypto.getRandomValues(new Uint8Array(32)))};
  if(replaceRevision!==undefined){
    const old=await operatorSession(raw,fill.id);
    check(fundedUtxo&&(direct(fill)||privateEvm&&settlementPair(fill))&&old?.revision===replaceRevision&&
      old.approved.maker===maker&&old.approved.pay===fill.pay&&old.approved.get===fill.get);
    const retry=retryableBid(old,now);
    if(!retry)check(old.stage==="draft"&&!old.historyOnly&&!old.imported&&!old.resumeApproval&&!old.route&&
      !old.receipt&&!old.pendingTx&&!old.funding&&old.outbox&&old.messages.length===2&&
      (old.deadline<=now||!old.verifiedOffer||old.approved.receive!==fill.receive||old.approved.send!==fill.send||
       old.settlementAccount&&isUtxoChain(old.approved.pay)&&!old.approved.gasRequest));
    if(old.settlementAccount){
      check(old.settlementAccount.external===recipient&&!old.transferPending);
      if(retry)await checkRetryAccount(old,recipient);
      else s.settlementAccount=old.settlementAccount;
    }
    s.revision=old.revision;
  }
  return usingKeys(raw,s,async keys=>{
    const utxo=direct(fill);
    const evm=privateEvm&&settlementPair(fill);
    if(fundedUtxo&&(utxo||evm)){
      const {compatible}=await import("./operator-capability.mjs");
      s.verifiedOffer=await compatible(pending.offer,event,maker,now,evm,fill.receive);
      if(replaceRevision!==undefined)check(s.verifiedOffer);
    }
    if(evm&&s.verifiedOffer){
      const {settlementAddress}=await import("./operator-evm-account.mjs");
      const chain=[fill.pay,fill.get].includes("ETH")?1:5042;
      let index=s.settlementAccount?.index;
      if(index===undefined){
        const {firstUnusedIndex}=await import("./migration-history.mjs");
        index=await firstUnusedIndex(raw,chain);
        for(const id of await operatorOffers(raw)){
          const d=(await operatorSession(raw,id)).settlementAccount;
          if(d?.chain===chain)index=Math.max(index,d.index+1);
        }
      }
      const address=await settlementAddress(raw,chain,index);
      check(!s.settlementAccount||s.settlementAccount.address===address);
      s.settlementAccount={chain,index,address,external:recipient};
    }
    const a=s.approved={...fill,network:"main",offer:fill.id,maker,depth,
      taker:hex(pub(keys.identity)),maxRate:100000,stockBid:null,
      destination:utxo?(await walletScript(raw,fill.get)).slice(4):s.settlementAccount?.address??recipient};
    a.bidProtocol=await negotiate(a,msg);
    if(s.settlementAccount&&isUtxoChain(a.pay))a.gasRequest=claimGasRequest(a.get);
    await outgoing(s,keys,utxo?operatorBid(a,s.messages[0],keys,now):evmBid(a,keys));
    if(s.verifiedOffer&&!msg.bound)a.stockBid=s.messages[1].id;
    s.deadline=s.outbox.created_at+600;
    check(Date.now()<pending.expires&&hasOfferTime(fill.expires,s.outbox.created_at));
    await operatorSession(raw,s.offer,s);
    return summary(s);
  });
}
export async function resumeDrafts(raw,offer,onUnreadable){
  if(offer)return [await project(await operatorSession(raw,offer),offer)];
  return readOperators(raw,s=>project(s,s.offer),onUnreadable);

  async function project(s,id){
    check(s&&s.offer===id&&id);
    if(s.xmrVersion===1){
      if(privateEvm){
        const {moneroRow}=await import("./operator-xmr-auto.mjs");
        return moneroRow(s);
      }
      else {
        const {moneroSummary}=await import("./operator-xmr.mjs");
        return moneroSummary(s);
      }
    }
    await usingKeys(raw,s,async k=>{
      const a=s.approved;
      check(hex(pub(k.identity))===a.taker&&a.network==="main"&&a.offer===id);
      if(direct(a))check(await walletScript(raw,a.get)==="0014"+a.destination);
      const payload=direct(a)?operatorBid(a,s.messages[0],k,s.deadline-600):evmBid(a,k);
      check(payload===s.messages[1].payload);
    });
    if(direct(s.approved)&&s.messages.length>=3){
      const {lock}=await inspectOperator(s.approved,s.messages);
      // Keep the existing encrypted journal field for every maker chain.
      check(!s.btcLock||(s.btcLock.txid===lock.txid&&s.btcLock.vout===lock.vout));
      s.btcLock={txid:lock.txid,vout:lock.vout};
    }
    const row=summary(s);
    if(fundedUtxo&&s.route==="nostr-peer"&&globalThis.chrome?.storage?.session){
      const {automatic,savedApproval}=await import("./operator-auto.mjs");
      const permit=await automatic(s);
      if(permit?.paused){
        // Retain the original permission while paused, without advertising
        // an active signing path to the panel or the polling loop.
        row.autoPaused=true;
        row.pausedGrant={id:permit.id,until:permit.grant.until};
      }
      else if(permit){row.autoUntil=permit.grant.until;row.autoId=permit.id}
      else if(s.resumeApproval&&await savedApproval(s))row.resumePending=true;
    }
    return row;
  }
}

// Called under the offer lock by both single-offer review and Smart Buy.
export async function openBidDraft(raw,pending,event,fill){
  check((direct(fill)||settlementPair(fill))&&fill.id===pending.offer.id);
  const s=await operatorSession(raw,fill.id);
  if(s?.stage==="draft")check(!s.resumeApproval&&!s.transferPending);
  const edit=s?.stage==="draft"&&!s.route&&!s.historyOnly&&!s.imported&&
    (s.deadline<=seconds()||!s.verifiedOffer||s.approved.send!==fill.send||s.approved.receive!==fill.receive||
      s.settlementAccount&&isUtxoChain(s.approved.pay)&&!s.approved.gasRequest);
  const retry=retryableBid(s);
  if(!s||edit||retry)await draftBid(raw,pending,event,s?.revision);
  if(retry){
    const {releaseExpiredGrant}=await import("./operator-auto.mjs");
    await releaseExpiredGrant(s);
  }
  const [row]=await resumeDrafts(raw,fill.id);
  return row;
}

// Transport is deliberately separate. Never act on an unbound peer, repeated
// envelope or a replacement bid. A lock notice is only a request for evidence.
export async function receivePeer(raw,id,event){
  const s=await operatorSession(raw,id),now=seconds();
  check(["awaiting maker","awaiting claim","awaiting escrow","awaiting release"].includes(s?.stage));
  return usingKeys(raw,s,async k=>{
    const a=s.approved,bid=s.messages[1].id;
    check(s.stage!=="refund reply");
    const msg=await openEvent(event,k.identity,now);
    check(matchesReply(s,msg)&&msg.sent>=s.deadline-660&&hex(pub(k.identity))===a.taker);
    if(s.messages.length===2)check(now<s.deadline);
    s.messages.push({...msg,src:a.maker,dst:a.taker,received:now});
    delete s.outbox;
    s.receipt="Authenticated maker reply";
    if(direct(a)){
      check(await walletScript(raw,a.get)==="0014"+a.destination);
      const t=await inspectOperator(a,s.messages);
      s.btcLock={txid:t.lock.txid,vout:t.lock.vout};
      if(s.messages.length===3){
        await outgoing(s,k,await operatorRefundReply(a,s.messages,k));
        await inspectOperator(a,s.messages);
        s.stage="refund reply";
      }else{
        check(t.claim);
        s.stage=t.release?"released":"lock evidence";
      }
    }else if(s.messages.length===3){
      const paying=evmPayer(a),asset=paying?a.pay:a.get;
      const f=decode(msg.payload,18,paying?"bbbbbi":"b-bbb",false);
      check(hex(f[1])===bid&&string(f[5]).toLowerCase()===escrow&&
        ec.utils.isValidSecretKey(f[3])&&hex(f[3])!==hex(k.view));
      const other=proven(f[4],paying?"kbsf":"kbsl",id),own=pub(k.share);
      check(hex(other)!==hex(own));
      const joint=ec.Point.fromBytes(other).add(ec.Point.fromBytes(own));
      check(!joint.is0());
      s.joint=hex(joint.toBytes(true));
      const claimer=paying?string(f[2]).toLowerCase():a.destination;
      check(/^0x[0-9a-f]{40}$/.test(claimer)&&BigInt(claimer)>0n&&!f[6]&&
        (!paying||claimer!==a.destination));
      s.arc={chain:asset==="ETH"?1:5042,claimer,atoms:Number(paying?a.send:a.receive),duration:a.lock,
        claim:commitment(paying?other:own),refund:commitment(paying?own:other),nonce:"0x"+bid.padStart(64,"0")};
      if(paying)s.arc.owner=a.destination;
      s.stage=paying?"escrow review":"awaiting escrow";
    }else{
      check(!evmPayer(a)&&s.stage==="awaiting escrow"&&s.messages.length===4);
      const f=decode(msg.payload,19,"bbiiibi");
      const owner=string(f[2]).toLowerCase(),start=Number(f[3])-a.lock,deadline=Number(f[7]);
      check(hex(f[1])===bid&&/^0x[0-9a-f]{40}$/.test(owner)&&BigInt(owner)>0n&&owner!==a.destination&&
        f[6].length===32&&Number.isSafeInteger(start)&&start>=s.deadline-660&&start<=now+60&&
        f[4]-f[3]===BigInt(a.lock)&&f[5]-f[4]===BigInt(a.lock)&&
        deadline>start+1800&&deadline<=start+a.lock-7200);
      Object.assign(s.arc,{owner,start,deadline});
      s.lock="0x"+hex(f[6]);
      s.stage="lock evidence";
    }
    await operatorSession(raw,id,s);
    return summary(s);
  });
}

// Only the wallet can authorize a specific ciphertext and journal revision.
// Persist the exact event before I/O. Only its original authorization can retry.
export async function deliver(raw,id,approval,live){
  const s=await operatorSession(raw,id);
  check(!s?.historyOnly&&s?.outbox&&["draft","refund reply"].includes(s.stage));
  const deadline=sendDeadline(s);
  check(seconds()<deadline);
  const route=approval?.route??"private-peer";
  if(route==="private-peer")live=()=>true;
  check(["private-peer","nostr-peer"].includes(route)&&(!s.route||s.route===route));
  if(route==="nostr-peer")check(canApprove(s)&&typeof live==="function"&&approval.event===s.outbox.id&&approval.revision===s.revision&&
    approval.offer===id&&approval.expires>Date.now()&&approval.expires<=Date.now()+60000&&live());
  if(approval?.xbtAnchor){
    check(route==="nostr-peer"&&s.stage==="draft"&&!s.xbtAnchor&&boundAnchor(s.approved.get,approval.xbtAnchor)&&settlementSession(s)&&evmPayer(s.approved));
    s.xbtAnchor=approval.xbtAnchor;
  }
  if(route==="nostr-peer"&&s.stage==="draft"){
    check(!startRestriction(s.approved));
    await checkListing(s,native);
    check(live()&&seconds()<deadline&&approval.expires>Date.now());
  }
  s.route=route;
  s.receipt="Delivery uncertain";
  s.stage=s.stage==="draft"?"awaiting maker":"awaiting claim";
  await operatorSession(raw,id,s);
  if(approval?.onQueued)await approval.onQueued(s);
  check(live()&&seconds()<deadline&&(route==="private-peer"||approval.expires>Date.now()));
  const {ack,accepted}=await native({type:route,event:s.outbox,...(route==="nostr-peer"?{approval:s.outbox.id}:{})});
  check(ack===s.outbox.id);
  // One relay still suffices for delivery. A local cooldown needs stronger evidence.
  if(route==="nostr-peer"&&s.stage==="awaiting maker"&&accepted>=2)s.bidAckAt=seconds();
  s.receipt="Relay acknowledged";
  await operatorSession(raw,id,s);
  return summary(s);
}

// Only replay the already committed envelope, never generate a replacement.
export async function retryEnvelope(raw,s,event,live){
  const expiry=s.stage==="awaiting maker"?s.deadline:
    s.stage==="awaiting claim"?Math.min(s.deadline+600,s.outbox.created_at+600):0;
  check(canApprove(s)&&s.route==="nostr-peer"&&s.receipt==="Delivery uncertain"&&
    event===s.outbox.id&&seconds()<expiry&&live());
  if(s.stage==="awaiting maker")await checkListing(s,native);
  check(live()&&seconds()<expiry);
  const {ack}=await native({type:s.route,event:s.outbox,approval:event});
  check(ack===event&&live());
  s.receipt="Relay acknowledged";
  await operatorSession(raw,s.offer,s);
}
// Never take evidence URLs or RPC methods from a Nostr envelope or the site.
const native=msg=>globalThis.paperclip.dispatch(msg);
export async function refreshPeer(raw,id,route="private-peer",onInbox){
  const s=await operatorSession(raw,id);
  check(["awaiting maker","awaiting claim","awaiting escrow","awaiting release"].includes(s?.stage));
  check(["nostr-peer","private-peer"].includes(route)&&(s.route??"private-peer")===route);
  const since=Math.max(seconds()-(route==="nostr-peer"?172800:3590),s.deadline-660);
  const {events,complete}=await native({type:route,since});
  check(Array.isArray(events)&&events.length<=(route==="nostr-peer"?256:96));
  const expected=expectedType(s);
  check(expected);
  let makerSeen=false;
  const found=await usingKeys(raw,s,async k=>{
    for(const event of events){
      try{
        const m=await openEvent(event,k.identity,seconds());
        if(m.signer===s.approved.maker)makerSeen=true;
        // Every reply starts with field 1, the exact 28-byte bid ID.
        if(matchesReply(s,m))return event;
      }catch{}
    }
  });
  if(found)return receivePeer(raw,id,found);
  check(route!=="nostr-peer"||complete===true);
  if(onInbox&&!makerSeen&&complete===true&&events.some(e=>e.id===s.outbox?.id))onInbox();
  return summary(s);
}
export function reader(source,chain=5042){
  check(chain===1||chain===5042);
  return async(method,...params)=>{
    const msg={type:chain===1?"eth-read":"arc-read",source,method,params};
    const reply=await native(msg);
    check(reply&&Object.hasOwn(reply,"result"));
    return reply.result;
  };
}
export async function checkEvmProviders(chain){
  const {finalizedSnapshot}=await import("./evidence/finalized.mjs");
  return finalizedSnapshot(chain,[reader(0,chain),reader(1,chain)],async()=>true);
}
// An explicit balance check never requests signing, reveals a secret or
// authorizes funding. Both providers must agree at the same finalized block.
export async function checkPayerBalance(raw,id,revision,live){
  const s=await operatorSession(raw,id),a=s.approved;
  const chain=a.pay==="ETH"?1:5042;
  check(s.revision===revision&&s.stage==="escrow review"&&a.network==="main"&&evmPayer(a)&&
    (a.pay==="USDC"||a.pay==="ETH")&&s.arc.chain===chain&&s.arc.owner===a.destination&&
    /^0x[a-f0-9]{40}$/.test(a.destination)&&Number.isSafeInteger(s.arc.atoms)&&
    s.arc.atoms>0&&BigInt(s.arc.atoms)===BigInt(a.send));
  const {finalizedSnapshot}=await import("./evidence/finalized.mjs");
  check(live());
  const snapshot=await finalizedSnapshot(chain,[reader(0,chain),reader(1,chain)],provider=>{
    check(live());
    return provider.request({method:"eth_getBalance",params:[a.destination,"latest"]});
  });
  check(live()&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(snapshot.result));
  return {height:snapshot.height,coversPrincipal:BigInt(snapshot.result)>=BigInt(a.send)*10000000000n};
}
// Check gas before committing funds and before revealing a swap secret. Neither
// reader receives claim calldata. MetaMask still controls the actual gas fee.
export async function checkArcGas(address,chain=5042){
  check(/^0x[a-f0-9]{40}$/.test(address));
  const read=[reader(0,chain),reader(1,chain)];
  const {finalizedSnapshot}=await import("./evidence/finalized.mjs");
  const [balance,...prices]=await Promise.all([
    finalizedSnapshot(chain,read,p=>p.request({method:"eth_getBalance",params:[address,"latest"]})),
    ...read.map(r=>r("eth_gasPrice"))
  ]);
  const values=[balance.result,...prices];
  check(values.every(x=>/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x)));
  const price=prices.map(BigInt).reduce((a,b)=>a>b?a:b);
  check(price>0n&&BigInt(balance.result)>=2n*180000n*price);
}
// Rebuild the lock from the encrypted transcript. Results are informational,
// never a cached permission to sign. Refresh again before any future spend.
export async function checkMakerLock(raw,id,spend){
  const s=await operatorSession(raw,id);
  check(["lock evidence","funding signed","funding submitted","awaiting release","released","claim signed","claim submitted","awaiting escrow release","recoverable","recovery signed","recovery submitted"].includes(s?.stage));
  if(s.approved.get==="USDC"||s.approved.get==="ETH"){
    const {finalizedSwap}=await import("./evidence/finalized.mjs");
    const {default:arcAbi,ethAbi}=await import("./evidence/abi.mjs");
    const chain=s.approved.get==="ETH"?1:5042;
    check(!evmPayer(s.approved)&&s.arc.chain===chain&&s.arc.claimer===s.approved.destination);
    const snapshot=await finalizedSwap(s.arc,chain===1?ethAbi:arcAbi,[reader(0,chain),reader(1,chain)],s.lock,spend,s.disclosed?.hash);
    check(snapshot.result.deadlines.every((v,i)=>v===s.arc.start+(i+1)*s.arc.duration));
    return {asset:s.approved.get,coin:s.approved.pay,height:snapshot.height,stage:snapshot.result.stage,deadlines:snapshot.result.deadlines,
      lockHeight:snapshot.result.lockHeight,lockBlock:snapshot.result.lockBlock,block:snapshot.hash,
      swap:snapshot.result.id,now:snapshot.result.now,
      refundReveal:snapshot.result.refundReveal,settlement:snapshot.result.settlement,
      outcome:snapshot.result.outcome,remaining:s.arc.deadline-snapshot.result.now};
  }
  const {a:chain,lock,refund}=await inspectOperator(s.approved,s.messages);
  const {witnessOutput}=await import("./trusted-input.mjs");
  const {remainingLock}=await import("./monitor.mjs");
  const snap=await native({type:chain.toLowerCase()+"-output",txid:lock.txid,index:lock.vout});
  const n={...snap[chain],observed:snap.observed};
  const header=unhex(n.origin,chain==="XBT"?164:80);
  unhex(n.block,32);
  check(chain==="XBT"?n.headerVerified===true:n.block===hex(sha256(sha256(header)).reverse()));
  const proof={coin:chain,raw:n.raw,pos:n.pos,branch:n.branch,height:n.height,
    tip:n.hash,at:n.height-n.depth+1,root:hex(header.slice(36,68).reverse())};
  witnessOutput(chain,lock,proof,n);
  return {asset:chain,coin:s.approved.pay,height:n.height,depth:n.depth,floor:n.floor,remaining:remainingLock(
    refund.sequence,n.depth,n.parentMtp,n.tipMtp),unit:s.approved.unit};
}
