import {checkListing} from "./listing.mjs";
import {needsHeader} from "./negotiated.mjs";
// Private operator. The site supplies an advertisement, never wallet keys,
// a peer transport, contract builder, transaction or permission to publish.
import {layout} from "./vault.mjs";
import {hex,unhex} from "./transaction.mjs";
import {seconds,sealMoneroMessage} from "./relay.mjs";
import {moneroEnvelope} from "./monero-bid.mjs";
import {channel} from "./broadcast.mjs";
import {openEvent} from "./envelope.mjs";
import {walletScript} from "./engine.mjs";
import {operatorSession,operatorAccounts,verifyOperatorBackup} from "./recovery.mjs";
import {withMoneroBidKeys,verifyLocalProof} from "./monero-joint.mjs";
import {createMoneroSession,receiveMoneroSession,prepareMoneroAcceptance} from "./monero-session.mjs";
import {xmrAnchor,observeMonero,xmrOperation,moneroStatus} from "./operator-xmr-wallet.mjs";
import {openXmrUtxo,createXmrContract} from "./operator-xmr-utxo.mjs";
import {settlementAddress} from "./operator-evm-account.mjs";
import {backup} from "./operator-auto.mjs";

const check=(ok,msg="Invalid Monero journal")=>{if(!ok)throw Error(msg)};
const native=msg=>globalThis.paperclip.dispatch(msg);
const io=()=>({now:seconds(),verifyProof:verifyLocalProof,prover:native});
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const alive=async(raw,s,live)=>!s.historyOnly&&live()&&same(s,await operatorSession(raw,s.offer))&&live();
export function moneroSummary(s){
  const a=s.approved;
  check(s.xmrVersion===1&&s.offer===a.offer&&s.local===a.taker&&s.messages[0].id===a.bid);
  return {offer:s.offer,bid:a.bid,revision:s.revision,pay:a.pay,asset:a.get,send:a.send,receive:a.receive,
    stage:s.stage,route:s.route,expires:s.deadline,historyOnly:s.historyOnly,monero:true,
    monitorUntil:(s.deadline+4*a.lock+86400)*1000,lockDuration:a.lock,approvals:false,
    settlementAccount:s.settlementAccount,evmComplete:!!s.evmComplete,
    // Keep signed messages and raw transactions out of the view. Relay IDs
    // are not transaction hashes, even when both are 32 bytes long.
    settlement:typeof s.settlement==="string"?s.settlement:undefined,
    noticePending:!!s.outbox?.length,noticeCount:Array.isArray(s.settlement)?s.settlement.length:0,
    lock:s.lock??s.peerLock?.txid??s.observedEvmLock??s.makerProof?.txid??s.reportedEvmLock,
    makerRefund:s.stage==="recovered"?s.makerRefund:undefined,
    conflictTxid:s.stage==="funding expired"?s.fundingConflict?.txid:undefined,
    makerProof:s.makerProof,evmLockPending:s.xmrEvm?.attempt?.action==="lock"?s.xmrEvm.attempt.hash:undefined,
    lockIndex:s.peerLock?.vout,lockDepth:s.lockDepth,inputsUnspentAt:s.inputsUnspentAt,
    observedClaim:s.observedClaim,verifiedClaim:s.verifiedClaim,
    xmrTxid:s.xmrTxid,xmrDepth:s.xmrDepth,sweepId:s.sweep?.txid,
    chainIds:Object.fromEntries(Object.entries(s.chainTx??{}).map(([k,r])=>[k,r.txid])),
    evmIds:Object.fromEntries(Object.entries(s.xmrEvm?.history??{}).map(([k,r])=>[k,r.hash])),
    evmPending:s.xmrEvm?.attempt?.hash,outcome:s.xmrEvm?.outcome,
    payout:s.sweep?.txid??s.payout,confirmations:s.sweepDepth,receipt:s.receipt};
}
async function save(raw,s,live){
  check(!s.historyOnly&&s.xmrVersion===1&&live());
  await operatorSession(raw,s.offer,s);
  return s;
}
async function savedCopy(raw,s,live){
  const file=await backup(raw);
  await verifyOperatorBackup(raw,file,s);
  check(await alive(raw,s,live));
}

// A reverse script-chain bid starts as one local, unsent intent. Rebuild it
// only when the user reviews a new fill (or the local bid timer ran out).
// An EVM draft may already have received a deposit even before publication.
const intentFields=new Set(["offer","offerEvent","nonce","firstHeight","revision","pending","readySigned",
  "local","approved","messages","outbox","fragments","deadline","stage","offerRow","network","xmrVersion"]);
export function canResizeMoneroDraft(s,fill,now=seconds()){
  const a=s?.approved;
  return !!a&&s.xmrVersion===1&&s.stage==="draft"&&s.pending===false&&s.readySigned===false&&
    Object.keys(s).every(key=>intentFields.has(key))&&s.fragments?.length===0&&
    s.offer===fill.id&&a.offer===s.offer&&a.kind===5&&fill.kind===5&&a.get==="XMR"&&
    fill.get===a.get&&["BTC","LTC","XBT"].includes(a.pay)&&fill.pay===a.pay&&
    !a.contract&&!a.follower&&s.local===a.taker&&s.messages?.length===1&&s.messages[0].id===a.bid&&
    s.outbox?.length===1&&s.deadline===s.messages[0].sent+600&&
    (a.receive!==fill.receive||a.send!==fill.send||s.deadline<=now);
}

export async function draftMonero(raw,terms,event,maker,external,live,firstHeight,replaceRevision){
  return navigator.locks.request("paperclip-evm-index",async()=>{
    const id=terms.id;
    const old=await operatorSession(raw,id);
    check(live()&&old?.revision===replaceRevision);
    if(old){
      const {retryableBid,checkRetryAccount}=await import("./operator-peer.mjs");
      const resize=canResizeMoneroDraft(old,terms);
      check(old.xmrVersion===1&&(retryableBid(old)||resize)&&old.approved.maker===maker&&
        old.approved.pay===terms.pay&&old.approved.get===terms.get&&old.approved.kind===terms.kind);
      if(resize){
        const {identity}=await import("./operator-xmr-auto.mjs");
        const {lockGrants}=await chrome.storage.session.get("lockGrants");
        if(lockGrants?.[await identity(old)])
          throw Object.assign(Error("Monero draft already approved"),{code:"SAVED_MONERO_SWAP"});
      }
      if(old.settlementAccount)await checkRetryAccount(old,external);
    }
    if(firstHeight==null){
      try{firstHeight=await xmrAnchor()}
      catch{throw Object.assign(Error("Monero height unavailable"),{code:"XMR_TIP"})}
    }
    const input={terms,event,maker,nonce:hex(crypto.getRandomValues(new Uint8Array(32))),firstHeight};
    let settlementAccount;
    if(terms.kind===7){
      check(/^0x[0-9a-f]{40}$/.test(external)&&BigInt(external)>0n);
      const chain=[terms.pay,terms.get].includes("ETH")?1:5042;
      const {firstUnusedIndex}=await import("./migration-history.mjs");
      let index=await firstUnusedIndex(raw,chain);
      for(const {account:d} of await operatorAccounts(raw)){
        if(d?.chain===chain)index=Math.max(index,d.index+1);
      }
      input.account=await settlementAddress(raw,chain,index);
      check(input.account!==external);
      settlementAccount={chain,index,address:input.account,external};
    }else{
      const leader=terms.get==="XMR";
      input[leader?"refundDestination":"destination"]=(await walletScript(raw,leader?terms.pay:terms.get)).slice(4);
    }
    const s=await createMoneroSession(raw,input,io());
    s.offerRow=await openEvent(event,unhex(channel,32),s.messages[0].sent);
    s.network="main-v1-"+layout(raw);
    s.xmrVersion=1;
    if(settlementAccount)s.settlementAccount=settlementAccount;
    // operatorSession advances the revision on commit.
    s.revision=old?.revision??0;
    s.stage="draft";
    check(seconds()<s.deadline);
    return save(raw,s,live);
  });
}
export async function publishMonero(raw,s,live,permitted,onQueued,consent){
  check(s.outbox.length>0&&s.outbox.length<=5&&await alive(raw,s,live));
  let witnessed=s.stage==="draft";
  if(s.stage==="draft"){
    await checkListing(s,native);
    s.initialEvent=s.outbox[0].id;
    check(!s.route&&live()&&seconds()<s.approved.expires);
    if(consent)s.resumeApproval=consent;
    s.stage="awaiting maker";
    s.route="nostr-peer";
  }
  check(s.route==="nostr-peer");
  if(s.stage==="awaiting maker"||s.stage==="negotiated")check(seconds()<s.deadline);
  // The exact signed outbox survives a missing acknowledgement. A restart
  // may only retry the same id, never generate a fresh bid or release.
  // Keep the exact unacknowledged suffix in the encrypted journal. A crash
  // after publish can replay at most the in-flight event, with the same ID.
  if(s.relayRetry?.event===s.outbox[0].id&&Date.now()<s.relayRetry.next)return s;
  s.receipt="Delivery uncertain";
  await save(raw,s,live);
  if(onQueued)await onQueued();
  await savedCopy(raw,s,live);
  while(s.outbox.length){
    const event=s.outbox[0];
    const attempts=s.relayRetry?.event===event.id?s.relayRetry.attempts+1:1;
    check(Number.isSafeInteger(attempts)&&attempts>0);
    if(attempts>1&&s.stage==="awaiting maker"&&event.id===s.initialEvent)
      await checkListing(s,native);
    check(await permitted()&&live()&&seconds()<event.created_at+3600);
    if(s.stage==="awaiting maker"||s.stage==="negotiated")check(seconds()<s.deadline);
    s.relayRetry={event:event.id,attempts,next:Date.now()+Math.min(300000,10000*2**(attempts-1))};
    await save(raw,s,live);
    check(await permitted()&&live());
    const reply=await native({type:"nostr-peer",approval:event.id,event});
    check(reply.ack===event.id&&live(),"Missing Monero peer acknowledgement");
    witnessed=witnessed&&reply.accepted>=2;
    s.outbox.shift();
    delete s.relayRetry;
    if(s.outbox.length)await save(raw,s,live);
  }
  if(witnessed)s.bidAckAt=seconds();
  s.receipt="Relay acknowledged";
  return save(raw,s,live);
}
export async function checkMoneroPeer(raw,s,live,onInbox){
  check(s.stage==="awaiting maker"&&s.route==="nostr-peer"&&seconds()<s.deadline&&await alive(raw,s,live));
  const {events,complete}=await native({type:"nostr-peer",since:s.messages[0].sent-60});
  check(live()&&Array.isArray(events)&&events.length<=256);
  const next=await receiveMoneroSession(raw,s,events,io());
  if(next.revision===s.revision){
    if(complete===true&&!s.fragments?.length&&events.some(e=>e.id===s.initialEvent))onInbox?.();
    return s;
  }
  if(next.acceptedAt&&next.approved.kind===5)await verifyContract(next);
  next.revision=s.revision;
  return save(raw,next,live);
}
export async function acceptMoneroContract(raw,s,funding,live){
  check(s.stage==="needs contract"&&s.approved.kind===5&&await alive(raw,s,live));
  const next=await prepareMoneroAcceptance(raw,s,{...io(),contract:(a,keys)=>createXmrContract(a,funding,keys)});
  await verifyContract(next);
  next.revision=s.revision;
  next.funding=funding;
  return save(raw,next,live);
}
export function verifyContract(s){
  return openXmrUtxo({...s,offer:s.offerRow},{verifyProof:verifyLocalProof});
}
export async function queueMoneroMessage(raw,s,payload,live){
  check(!s.outbox.length&&s.acceptedAt&&await alive(raw,s,live));
  const {maker,taker,bid,kind}=s.approved;
  const now=seconds(),type=parseInt(payload.slice(0,2),16);
  check(payload.slice(2).startsWith("0a1c"+bid));
  const {mid,event}=await withMoneroBidKeys(raw,s.nonce,s.offer,
    keys=>sealMoneroMessage(keys.identity,maker,payload,now,needsHeader(s.approved)));
  if(kind===5){
    check([8,9,10].includes(type));
    (s.settlement??=[]).push({bound:true,headerSigned:needsHeader(s.approved),src:taker,dst:maker,signer:taker,id:mid,sent:now,payload});
    await verifyContract(s);
  }else check(type===19&&s.approved.get==="XMR"&&s.lock);
  s.outbox=[event];
  s.stage="contract notice";
  return save(raw,s,live);
}
export async function receiveMoneroNotice(raw,s,type,live){
  const a=s.approved;
  check(s.acceptedAt&&await alive(raw,s,live));
  if(a.kind===5)check(type===(await verifyContract(s)).plan.next);
  else check(type===19&&a.pay==="XMR"&&!s.notice);
  const since=Math.max(seconds()-172800,s.messages[0].sent-60);
  const {events}=await native({type:"nostr-peer",since,...(type===10?{release:true}:{})});
  check(live()&&Array.isArray(events)&&events.length<=256);
  const row=await withMoneroBidKeys(raw,s.nonce,s.offer,async keys=>{
    let found;
    for(const event of events){
      const m=await openEvent(event,keys.identity,seconds()).catch(()=>null);
      if(!m||m.signer!==a.maker||m.sent<s.messages[0].sent-60||
        !m.payload.startsWith(type.toString(16).padStart(2,"0")+"0a1c"+a.bid))continue;
      const row={...m,src:a.maker,dst:a.taker,...(!m.bound?{received:seconds()}:{})};
      if(!moneroEnvelope(a,row))continue;
      // BasicSwap can re-envelope the same release with a new message ID.
      // Never resolve conflicting instructions by arrival order.
      check(!found||found.id===m.id||type===10&&found.payload===row.payload,"Conflicting maker replies");
      found=row;
    }
    return found;
  });
  if(!row)return s;
  const next={...s};
  if(type===19){
    const {readNotice}=await import("./operator-xmr-evm.mjs");
    next.reportedEvmLock=readNotice(row,a.maker,a.taker,a).lock;
    next.notice=row;
  }
  else{
    next.settlement=[...(s.settlement??[]),row];
    const {plan}=await verifyContract(next);
    if(type===9)next.peerLock={txid:plan.lock.txid,vout:plan.lock.vout};
  }
  check(await alive(raw,s,live));
  return save(raw,next,live);
}

export async function scanMoneroLock(raw,s,live){
  check(s.acceptedAt&&await alive(raw,s,live));
  const lock=await observeMonero(raw,s);
  if(lock&&(lock.txid!==s.xmrTxid||s.xmrDepth!==lock.confirmations)){
    s.xmrTxid=lock.txid;
    s.xmrDepth=lock.confirmations;
    await save(raw,s,live);
  }
  return lock;
}

// The contract adapter supplies fresh evidence twice, including after
// backup. Only the observed peer witness can unlock the joint wallet.
export async function payMonero(raw,s,kind,feeLimit,withEvidence,live,observedEvmLock){
  const locking=kind==="lock",field=locking?"payment":"sweep";
  check((locking||kind==="sweep")&&s.acceptedAt&&!s.outbox.length&&s.route==="nostr-peer"&&
    (locking?!s.xmrTxid:s.xmrTxid)&&await alive(raw,s,live));
  const run=draft=>withEvidence(s,async share=>xmrOperation(raw,s,kind,share,feeLimit,
    ()=>alive(raw,s,live),draft));
  if(!s[field]){
    const prepared=await run();
    check(prepared?.sealed&&await alive(raw,s,live));
    if(locking&&observedEvmLock)s.observedEvmLock=observedEvmLock;
    s[field]=prepared;
    s.stage="monero "+kind+" prepared";
    await save(raw,s,live);
  }
  check(s.stage==="monero "+kind+" prepared");
  await savedCopy(raw,s,live);
  const receipt=await run(s[field]);
  check(receipt.txid===s[field].txid);
  if(locking)s.xmrTxid=receipt.txid;
  s.stage="monero "+kind+" submitted";
  return save(raw,s,live);
}
export async function confirmMoneroSweep(raw,s,live){
  check(s.stage==="monero sweep submitted"&&await alive(raw,s,live));
  const result=await moneroStatus(s.sweep.txid);
  if(!result||result.confirmations===s.sweepDepth)return s;
  s.sweepDepth=result.confirmations;
  if(result.confirmations>=10)s.stage=s.approved.kind===7?"evm payout":s.approved.get==="XMR"?"XMR received":"recovered";
  return save(raw,s,live);
}
