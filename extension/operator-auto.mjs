// A wallet button can authorize one verified swap through payout or recovery.
// A new browser session can resume only the exact saved local approval.
import {operatorSession,exportJournal,backupLimit} from "./recovery.mjs";
import {canApprove,deliver,retryEnvelope,fundedUtxo,armed,sendBy} from "./operator-peer.mjs";
import {authorize,checkBidFunds,prepare,signedReview,reviewRetry} from "./operator-settle.mjs";
import {hex} from "./transaction.mjs";

const check=ok=>{if(!ok)throw Error("Automatic lock unavailable")};
const digest=async data=>hex(new Uint8Array(await crypto.subtle.digest("SHA-256",data)));
const pin=value=>digest(new TextEncoder().encode(JSON.stringify(value)));
const identity=s=>pin([s.offer,s.messages[1].id,s.approved,s.settlementAccount,s.deadline]);
const fields=r=>[r.txid,r.vout,r.amount,r.script];
const inputPin=(input,server)=>pin(Array.isArray(input)?[input.map(fields),server]:[...fields(input),server]);
const selected=input=>(Array.isArray(input)?input:[input]).map(r=>r.txid+":"+r.vout);
const session=()=>chrome.storage.session;
const guarded=fn=>navigator.locks.request("paperclip-wallet-view",fn);
const current=(s,row)=>fundedUtxo&&!armed&&canApprove(s)&&s.offer===row.offer&&
  s.revision===row.revision&&s.stage===row.stage&&s.messages[1].id===row.bid&&
  s.approved.pay===row.pay&&s.approved.get===row.asset&&
  s.approved.send===row.send&&s.approved.receive===row.receive;

// The encrypted local journal holds the approval, never the unlock key.
// Imported archives and old records without a grant cannot authorize a spend.
const horizon=s=>(s.deadline+4*s.approved.lock+86400)*1000;
async function saveApproval(raw,s,id,grant){
  check(!s.imported&&!s.historyOnly&&s.route==="nostr-peer"&&canApprove(s)&&
    id===await identity(s)&&grant.until===horizon(s)&&grant.until>Date.now());
  s.resumeApproval={...grant,id};
  await operatorSession(raw,s.offer,s);
}

export async function savedApproval(s){
  const grant=s.resumeApproval;
  if(!grant||s.historyOnly||s.imported||s.route!=="nostr-peer"||s.stage==="draft"||
    !canApprove(s)||grant.until!==horizon(s)||!Number.isSafeInteger(grant.until)||grant.id!==await identity(s))return;
  if(await permitFor(s,grant.id,grant))return grant;
}
export async function restoreApproval(raw,row,login,live){
  if(!row.resumePending||!login||!live()||row.historyOnly||row.monero)return;
  const s=await operatorSession(raw,row.offer);
  if(!current(s,row)||s.historyOnly||s.imported||s.route!=="nostr-peer"||s.stage==="draft")return;
  const grant=await savedApproval(s);
  if(!grant)return;
  const {id}=grant;
  return guarded(async()=>{
    const {lockGrants={},viewUntil,swapUnlock}=await session().get(["lockGrants","viewUntil","swapUnlock"]);
    if(!live()||!swapUnlock||swapUnlock.id!==login.id||String(swapUnlock.iv)!==String(login.iv)||
        !(viewUntil>Date.now())||lockGrants[id]||grant.until<=Date.now())return;
    lockGrants[id]=grant;
    await session().set({lockGrants});
    return grant;
  });
}

const previews=new WeakMap();
// Native responses may reorder object keys. Bind every economic field,
// including the selected outpoint, without hashing RPC presentation metadata.
// Change is recomputed from the fixed input, amount, charge and capped fee.
const directPlanPin=p=>pin([p.kind,p.coin,p.server,p.offer,p.receive,p.asset,
  ...(Array.isArray(p.input)?[p.input.map(fields),p.paths.map(k=>[k.branch,k.index]),p.changeIndex??0]:
    [...fields(p.input),p.branch,p.index]),
  p.amount,p.destination,p.charge,p.feeScript,p.changeScript]);

// An older direct swap can have verified maker evidence but no saved approval.
// Quote the existing contract without sending another bid or creating a lock.
export async function directQuote(raw,row,account,live){
  const {swapUnlock,viewUntil}=await session().get(["swapUnlock","viewUntil"]);
  check(swapUnlock?.iv?.length&&viewUntil>Date.now());
  const login={id:swapUnlock.id,iv:String(swapUnlock.iv)};
  const s=await operatorSession(raw,row.offer);
  check(live()&&current(s,row)&&s.approved.kind===5&&s.stage==="lock evidence"&&
    s.route==="nostr-peer"&&!s.imported&&!s.funding&&!s.pendingTx&&!s.settlement&&
    !s.resumeApproval&&s.btcLock?.txid===row.makerLock&&s.btcLock.vout===row.makerVout&&
    s.messages.length===5&&!await automatic(s));
  const {checkMakerLock}=await import("./operator-peer.mjs");
  const {fundingTimeLeft}=await import("./operator-settle.mjs");
  const lock=await checkMakerLock(raw,s.offer);
  check(live()&&lock.asset===row.asset&&lock.unit===s.approved.unit);
  if(lock.depth<6)return {waiting:true};
  if(!fundingTimeLeft(lock)||Date.now()>=horizon(s))return {closed:true};
  const {plan:p,revision,expires}=await prepare(raw,s.offer,account);
  check(live()&&revision===s.revision&&p.kind==="funding"&&p.offer===row.offer&&
    p.coin===row.pay&&p.amount===row.send&&p.receive===row.receive&&p.asset===row.asset);
  const quote=Object.freeze({id:await identity(s),mode:"completion",until:horizon(s),expires,
    input:await inputPin(p.input,p.server),outpoints:selected(p.input),charge:p.charge,networkFee:p.fee,feeScript:p.feeScript,
    payoutLimit:payoutCap(row),planPin:await directPlanPin(p),revision,planVersion:2});
  check(live()&&Date.now()<expires);
  previews.set(quote,{login,account,lock:s.btcLock.txid,vout:s.btcLock.vout});
  return quote;
}

// Only the original short-lived popup quote is eligible. Save the limits
// under the offer lock. The worker independently rebuilds the plan and checks
// both chains, spendability and the refund window before signing and sending.
export async function resumeDirect(raw,row,account,quote,live){
  const preview=previews.get(quote);
  check(preview&&preview.account===account&&live());
  const s=await operatorSession(raw,row.offer);
  check(current(s,row)&&s.revision===quote.revision&&s.approved.kind===5&&s.stage==="lock evidence"&&
    !s.resumeApproval&&!s.funding&&!s.pendingTx&&!s.settlement&&s.messages.length===5&&
    s.btcLock?.txid===preview.lock&&s.btcLock.vout===preview.vout&&await identity(s)===quote.id);
  await guarded(async()=>{
    const {lockGrants={},viewUntil,swapUnlock:v}=await session().get(["lockGrants","viewUntil","swapUnlock"]);
    const {login}=preview;
    check(live()&&Date.now()<quote.expires&&viewUntil>Date.now()&&v&&
      v.id===login.id&&String(v.iv)===String(login.iv)&&!lockGrants[quote.id]);
    await saveApproval(raw,s,quote.id,quote);
    previews.delete(quote);
    lockGrants[quote.id]=s.resumeApproval;
    await session().set({lockGrants});
  });
}

export function payoutCap(row){
  const amount=BigInt(row.receive);
  return ["BTC","LTC","XBT"].includes(row.asset)?
    String(amount/20n<100000n?amount/20n:100000n):null;
}

// Called from the trusted approval button before the external wallet opens.
// The deposit itself confers no signing rights. Bind consent to this exact
// draft, fee ceilings and login. A replacement bid requires a new approval.
export async function fundingConsent(s,row,q){
  check(current(s,row)&&s.stage==="draft"&&!s.route&&row.event===s.outbox.id&&
    !q.unsettled&&q.shortfall>0n&&q.required===q.shortfall+q.available&&
    row.expires===Math.min(s.deadline,s.approved.expires)&&Date.now()<row.expires*1000);
  const {payerCost}=await import("./operator-auto-evm.mjs");
  const cost=payerCost(s,q);
  const {swapUnlock,viewUntil}=await session().get(["swapUnlock","viewUntil"]);
  check(swapUnlock?.iv?.length&&viewUntil>Date.now());
  return {offer:row.offer,bid:row.bid,event:row.event,revision:row.revision,
    login:String(swapUnlock.iv),until:row.expires*1000,id:await identity(s),
    payoutLimit:payoutCap(row),...cost};
}

export async function lockQuote(raw,row,account,depositTotal){
  const s=await operatorSession(raw,row.offer);
  check(current(s,row)&&row.stage==="draft"&&!s.route&&row.event===s.outbox.id);
  const id=await identity(s);
  // Limit deductions from a UTXO payout (including both timeout spends).
  const payoutLimit=payoutCap(row);
  let gasLimit;
  if(s.settlementAccount){
    const {evmQuote}=await import("./operator-auto-evm.mjs");
    const cost=await evmQuote(raw,s,depositTotal);
    if(["ETH","USDC"].includes(row.pay))return {...cost,id,payoutLimit,until:Date.now()+60000};
    gasLimit=cost.gasLimit;
  }
  const q=await checkBidFunds(raw,row.offer,account,row.revision);
  return {id,payoutLimit,gasLimit,input:await inputPin(q.input,q.server),outpoints:selected(q.input),
    networkFee:String(q.networkFee),charge:String(q.coordinationFee),feeScript:q.feeScript,
    total:String(q.debit),until:Date.now()+60000};
}

export async function approveSwap(raw,row,account,quote,live,expires){
  const valid=()=>live()&&Date.now()<expires&&expires<=quote.until;
  check(valid());
  if(quote.login){
    const {swapUnlock}=await session().get("swapUnlock");
    check(quote.login===String(swapUnlock?.iv)&&quote.offer===row.offer&&quote.event===row.event&&
      quote.bid===row.bid&&quote.revision===row.revision&&row.expires*1000===quote.until&&
      ["ETH","USDC"].includes(row.pay)&&["XBT","BTC","LTC"].includes(row.asset));
  }
  const next=await lockQuote(raw,row,account,quote.login?quote.total:undefined);
  check(next.id===quote.id&&next.input===quote.input&&next.feeScript===quote.feeScript&&
    next.charge===quote.charge&&next.payoutLimit===quote.payoutLimit&&
    BigInt(next.gasLimit??0)<=BigInt(quote.gasLimit??0)&&BigInt(next.total)<=BigInt(quote.total)&&
    BigInt(next.networkFee)<=BigInt(quote.networkFee)&&valid());
  const {swapUnlock}=await session().get("swapUnlock");
  check(swapUnlock&&(!quote.login||quote.login===String(swapUnlock.iv))&&valid());
  const s=await operatorSession(raw,row.offer);
  check(current(s,row)&&await identity(s)===quote.id);
  let xbtAnchor;
  if(row.asset==="XBT"&&["ETH","USDC"].includes(row.pay)){
    const {observed,XBT}=await chrome.runtime.sendNativeMessage("xyz.paperclip.dex_wallet",{type:"tips"});
    check(XBT.chain==="XBT"&&XBT.headerVerified===true&&Number.isSafeInteger(XBT.height)&&XBT.height>0&&
      /^[a-f0-9]{64}$/.test(XBT.hash)&&Number.isSafeInteger(observed)&&observed<=Date.now()&&
      Date.now()-observed<30000&&valid());
    xbtAnchor={height:XBT.height,hash:XBT.hash};
  }
  // Install the exact approval after journaling but before the first relay
  // handoff. Until a relay or the maker answers, only that event may retry.
  const onQueued=async queued=>guarded(async()=>{
    const {lockGrants={},viewUntil,swapUnlock:now}=await session().get(["lockGrants","viewUntil","swapUnlock"]);
    check(valid()&&viewUntil>Date.now()&&now&&String(now.iv)===String(swapUnlock.iv));
    check(await identity(queued)===quote.id&&queued.outbox.id===row.event);
    lockGrants[quote.id]={relay:{event:row.event,next:Date.now()+30000,attempts:1},input:quote.input,outpoints:next.outpoints,networkFee:quote.networkFee,charge:quote.charge,
      feeScript:quote.feeScript,payoutLimit:quote.payoutLimit,gasLimit:quote.gasLimit,
      mode:"completion",xbtAnchor,until:horizon(s)};
    await saveApproval(raw,queued,quote.id,lockGrants[quote.id]);
    await session().set({lockGrants});
  });
  await deliver(raw,row.offer,{offer:row.offer,event:row.event,revision:row.revision,
    route:"nostr-peer",expires,xbtAnchor,onQueued},valid);
}

// An older or explicitly locked session may no longer have an approval.
// Resume only an existing finalized escrow, never originate another payment.
export async function completionQuote(raw,row,live){
  const s=await operatorSession(raw,row.offer);
  check(live()&&current(s,row)&&s.stage==="owner locked"&&s.route==="nostr-peer"&&
    s.ownerHistory?.lock?.hash===s.lock&&s.lock&&s.ownerNotice?.delivery&&
    !s.disclosed&&!s.ownerPending&&!s.ready&&!s.settlement&&!await automatic(s));
  const {planAction}=await import("./operator-evm.mjs");
  const {feePreview}=await import("./operator-fees.mjs");
  const {plan:p,fees}=await planAction(raw,row,live,"release");
  const d=s.settlementAccount,spent=s.ownerHistory.lock;
  check(live()&&p.offer===row.offer&&p.bid===row.bid&&p.revision===s.revision&&p.action==="release"&&
    p.owner===d.address&&p.chain===d.chain&&p.lock===s.lock&&p.asset===row.pay&&p.atoms===row.send&&
    p.receive===row.receive&&d.external===row.recipient&&/^[0-9a-f]{64}$/.test(p.xbt));
  const gas=BigInt(fees.maxTotalFee),remaining=2n*gas+42000n*BigInt(fees.maxFeePerGas);
  const paid=BigInt(spent.gas)*BigInt(spent.price),limit=BigInt(row.receive)/20n;
  check(gas>0n&&paid>0n&&limit>0n&&p.expires*1000>Date.now());
  return {id:await identity(s),releasePoint:{lock:s.lock,txid:p.xbt,index:p.xbtVout??0},
    gasLimit:String(gas),remaining:String(remaining),networkFee:String(remaining+paid),
    charge:String(feePreview(row.pay,row.send).amount*10000000000n),
    payoutLimit:String(limit>100000n?100000n:limit),expires:p.expires*1000,
    mode:"completion",xbtAnchor:s.xbtAnchor,until:(s.deadline+4*s.approved.lock+86400)*1000};
}
export async function resumeCompletion(raw,row,quote,live){
  const before=await session().get("swapUnlock");
  const valid=()=>live()&&Date.now()<quote.expires&&Date.now()<quote.until;
  check(valid()&&before.swapUnlock);
  const next=await completionQuote(raw,row,valid);
  check(next.id===quote.id&&JSON.stringify(next.releasePoint)===JSON.stringify(quote.releasePoint)&&
    next.charge===quote.charge&&next.payoutLimit===quote.payoutLimit&&
    BigInt(next.networkFee)<=BigInt(quote.networkFee)&&BigInt(next.gasLimit)<=BigInt(quote.gasLimit));
  await guarded(async()=>{
    const {lockGrants={},viewUntil,swapUnlock:v}=await session().get(["lockGrants","viewUntil","swapUnlock"]);
    check(valid()&&viewUntil>Date.now()&&v&&v.id===before.swapUnlock.id&&
      String(v.iv)===String(before.swapUnlock.iv)&&!lockGrants[next.id]);
    const saved=await operatorSession(raw,row.offer);
    check(current(saved,row)&&valid());
    await saveApproval(raw,saved,next.id,next);
    lockGrants[next.id]=next;
    await session().set({lockGrants});
  });
}

// Serialize journal snapshots across the popup and the alarm worker.
export function backup(raw){
  return navigator.locks.request("paperclip-journal-backup",async()=>{
    const storage=chrome.storage.local;
    let {backupGroup}=await storage.get("backupGroup");
    if(!backupGroup){
      backupGroup=hex(crypto.getRandomValues(new Uint8Array(16)));
      await storage.set({backupGroup});
    }
    check(/^[a-f0-9]{32}$/.test(backupGroup));
    return saveJournal(raw,backupGroup);
  });
}

const backupChunk=524288, backupHost="xyz.paperclip.dex_wallet";
function encodeBackup(bytes){
  let binary="";
  for(let i=0;i<bytes.length;i+=16384)binary+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(binary);
}

// One native process per snapshot. Only send the next chunk when requested,
// keeping every frame within the original native message budget.
async function streamBackup(header,bytes){
  const port=chrome.runtime.connectNative(backupHost);
  let timeout;
  try{
    return await new Promise((resolve,reject)=>{
      let offset=0,done=false;
      function fail(){
        done=true;
        reject(Error("Backup unavailable"));
      }
      function receive(msg){
        if(done)return;
        if(offset===bytes.length){
          done=true;
          return resolve(msg);
        }
        if(msg?.offset!==offset||Object.keys(msg).length!==1)return fail();
        try{
          const chunk=bytes.subarray(offset,offset+backupChunk);
          const frame={type:"swap-backup",offset,data:encodeBackup(chunk)};
          offset+=chunk.length;
          port.postMessage(frame);
        }catch{fail()}
      }
      timeout=setTimeout(fail,60000);
      port.onDisconnect.addListener(()=>{
        void chrome.runtime.lastError;
        if(!done)fail();
      });
      port.onMessage.addListener(receive);
      try{port.postMessage({...header,size:bytes.length})}catch{fail()}
    });
  }finally{
    clearTimeout(timeout);
    port.disconnect();
  }
}

async function saveJournal(raw,group){
  const file=await exportJournal(raw,true);
  check(file instanceof Blob&&file.size>60&&file.size<=backupLimit);
  const bytes=new Uint8Array(await file.arrayBuffer());
  check(bytes.length===file.size);
  const sha256=await digest(bytes),header={type:"swap-backup",sha256,group};
  const receipt=bytes.length<=backupChunk?
    await chrome.runtime.sendNativeMessage(backupHost,{...header,data:encodeBackup(bytes)}):
    await streamBackup(header,bytes);
  check(receipt?.ok===true&&receipt.sha256===sha256);
  return file;
}

export async function automatic(s){
  if(!s||!canApprove(s)||s.route!=="nostr-peer"||s.historyOnly||!chrome.storage.session)return;
  const id=await identity(s);
  const {lockGrants,viewUntil,swapUnlock}=await session().get(["lockGrants","viewUntil","swapUnlock"]);
  if(!swapUnlock||!(viewUntil>Date.now()))return;
  return permitFor(s,id,lockGrants?.[id]);
}
async function permitFor(s,id,grant){
  const now=Date.now(),stage=s.stage;
  if(grant?.mode!=="completion"||!(grant.until>now)||
      grant.xbtAnchor?.height!==s.xbtAnchor?.height||grant.xbtAnchor?.hash!==s.xbtAnchor?.hash)return;
  const payer=!!s.settlementAccount&&["ETH","USDC"].includes(s.approved.pay);
  if(stage==="recovered"||stage==="draft cancelled"&&!payer||s.transferHistory?.withdraw||
      stage.endsWith(" received")&&!s.settlementAccount||
      stage==="awaiting maker"&&!payer&&s.deadline*1000<=now||
      stage==="refund reply"&&Math.min(s.deadline+600,s.outbox.created_at+600)*1000<=now||
      ["awaiting escrow","awaiting claim"].includes(stage)&&(s.deadline+s.approved.lock)*1000<=now||
      ["lock evidence","funding signed"].includes(stage)&&sendBy(s)*1000<=now)return;
  // Only an exact, session-pinned, never-submitted lock may resume.
  const signing=grant.signing;
  const staged=stage==="lock evidence"&&signing?.revision===s.revision&&!s.funding&&!s.pendingTx;
  const resumable=stage==="funding signed"&&grant.fundingStarted&&!s.funding&&
    s.pendingTx?.plan?.kind==="funding"&&(grant.resume?
      grant.resume.pin===await pin([s.revision,s.pendingTx]):
      signing?.revision+1===s.revision&&signing.plan===await pin(s.pendingTx.plan));
  const envelope=s.receipt==="Delivery uncertain"&&s.outbox?.id&&grant.relay?.event===s.outbox.id&&
    ["awaiting maker","awaiting claim"].includes(stage);
  const replay=s.pendingTx&&grant.wire&&stage===s.pendingTx.plan.kind+" submitted"&&
    ["Submission uncertain","Electrum acknowledged"].includes(s.receipt)&&grant.wire.digest===await pin(s.pendingTx);
  const payoutSigned=stage.endsWith(" signed")&&s.pendingTx&&grant.wire&&
    s.pendingTx.plan.kind!=="funding"&&grant.wire.digest===await pin(s.pendingTx);
  const paused=stage.endsWith(" signed")&&!resumable&&!payoutSigned||
    s.receipt==="Delivery uncertain"&&!envelope||stage==="lock evidence"&&!!grant.fundingStarted&&!staged;
  return {id,grant,paused,resumable,envelope,replay,payoutSigned};
}

// Called under the same per-offer lock as the worker. Revoking consent
// never changes a transaction or the authority for any other bid.
export async function stopAutomatic(raw,row){
  const s=await operatorSession(raw,row.offer);
  check(current(s,row)&&await identity(s)===row.autoId);
  return guarded(async()=>{
    const {lockGrants={}}=await session().get("lockGrants");
    if(lockGrants[row.autoId]?.until!==row.autoUntil)return;
    s.resumeApproval=false;
    await operatorSession(raw,s.offer,s);
    delete lockGrants[row.autoId];
    await session().set({lockGrants});
  });
}

// Back off up to five minutes. A write is eligible only after independent
// reconciliation, with the same grant and exact bytes, under the offer lock.
async function rememberAttempt(id,grant,key,entry,valid){
  return guarded(async()=>{
    const {lockGrants}=await session().get("lockGrants");
    const g=lockGrants?.[id];
    check(valid()&&g?.until===grant.until);
    const old=g[key];
    const attempts=(old&&(entry.event?entry.event===old.event:entry.digest===old.digest)?old.attempts:0)+1;
    g[key]={...entry,attempts,next:Date.now()+Math.min(300000,30000*2**(attempts-1))};
    await session().set({lockGrants});
    return g;
  });
}

// Caller holds the per-offer lock. Resume only pinned work.
export async function advanceSwap(raw,row,live){
  if(!live())return;
  const s=await operatorSession(raw,row.offer);
  if(!current(s,row))return;
  const permit=await automatic(s);
  if(!permit||permit.paused)return;
  const {id,grant}=permit;
  const cutoff=sendBy(s);
  const valid=()=>live()&&Date.now()<grant.until&&
    (!["lock evidence","funding signed"].includes(row.stage)||cutoff===undefined||Date.now()<cutoff*1000);
  if(row.stage==="refund reply"){
    check(s.messages.length===4&&s.outbox.id===row.event&&valid());
    return deliver(raw,row.offer,{offer:row.offer,event:row.event,revision:row.revision,
      route:"nostr-peer",expires:Date.now()+60000,
      onQueued:async queued=>{
        const updated=await rememberAttempt(id,grant,"relay",{event:row.event},valid);
        if(queued.resumeApproval)await saveApproval(raw,queued,id,updated);
      }},valid);
  }
  if(permit.envelope){
    if(Date.now()<grant.relay.next)return;
    const {event}=grant.relay;
    await rememberAttempt(id,grant,"relay",{event},valid);
    return retryEnvelope(raw,s,event,valid);
  }
  const {walletView}=await session().get("walletView"),account=walletView?.account;
  check(account&&valid());
  if(permit.replay||permit.payoutSigned){
    const {digest,next}=grant.wire;
    if(Date.now()<next)return;
    await rememberAttempt(id,grant,"wire",{digest},valid);
    const review=permit.replay?await reviewRetry(raw,s.offer,account):await signedReview(raw,s.offer);
    check(valid()&&review.revision===s.revision&&review.txid===s.pendingTx.txid&&
      JSON.stringify(review.plan)===JSON.stringify(s.pendingTx.plan));
    const archive=await backup(raw);
    check(valid()&&await pin((await operatorSession(raw,s.offer)).pendingTx)===digest);
    return authorize(raw,account,review,valid,archive,id);
  }
  if(permit.resumable){
    if(Date.now()<grant.resume?.next)return;
    const signed=await signedReview(raw,row.offer);
    check(signed.revision===s.revision&&signed.txid===s.pendingTx.txid&&
      JSON.stringify(signed.plan)===JSON.stringify(s.pendingTx.plan)&&valid());
    return submitPinned(raw,account,signed,id,grant,valid,grant.resume?.pin??await pin([s.revision,s.pendingTx]));
  }
  if(["released","recoverable","refund ready","swipe ready"].includes(row.stage)){
    const {advanceUtxo}=await import("./operator-auto-utxo.mjs");
    return advanceUtxo(raw,row,account,grant,valid,backup,async pending=>{
      await rememberAttempt(id,grant,"wire",{digest:await pin(pending)},valid);
    });
  }
  if(row.stage!=="lock evidence"){
    if(!s.settlementAccount)return;
    const {advanceEvm}=await import("./operator-auto-evm.mjs");
    return advanceEvm(raw,row,account,grant,valid,backup);
  }
  if(s.pendingTx||s.funding)return;
  const review=await prepare(raw,row.offer,account,grant.outpoints);
  const p=review.plan;
  check(p.kind==="funding"&&p.offer===row.offer&&review.revision===row.revision&&p.coin===row.pay&&
    p.asset===row.asset&&p.receive===row.receive&&p.amount===row.send&&p.charge===grant.charge&&
    p.feeScript===grant.feeScript&&BigInt(p.fee)<=BigInt(grant.networkFee)&&
    await inputPin(p.input,p.server)===grant.input&&
    (!grant.planPin||grant.planPin===(grant.planVersion===2?await directPlanPin(p):await pin(p)))&&valid());
  // A worker interruption can only resume the original plan at the same revision.
  const signing={plan:await pin(p),revision:s.revision};
  await guarded(async()=>{
    const {lockGrants}=await session().get("lockGrants");
    check(valid()&&lockGrants?.[id]?.until===grant.until);
    const g=lockGrants[id];
    if(g.fundingStarted){
      check(g.signing?.plan===signing.plan&&g.signing.revision===signing.revision&&!g.resume);
      return;
    }
    g.signing=signing;
    g.fundingStarted=true;
    await session().set({lockGrants});
  });
  check(await authorize(raw,account,review,valid,undefined,id)==="funding signed");
  const signed=await signedReview(raw,row.offer);
  check(JSON.stringify(signed.plan)===JSON.stringify(p)&&valid());
  const saved=await operatorSession(raw,row.offer);
  check(saved.stage==="funding signed"&&saved.revision===review.revision+1&&
    saved.revision===signed.revision&&saved.pendingTx.txid===signed.txid&&!saved.funding&&valid());
  return submitPinned(raw,account,signed,id,grant,valid,await pin([saved.revision,saved.pendingTx]));
}

// Count attempts before disk/network reads. authorize persists "submitted"
// before the first network send, so a lost acknowledgement cannot re-enter.
async function submitPinned(raw,account,signed,id,grant,valid,fingerprint){
  await guarded(async()=>{
    const {lockGrants}=await session().get("lockGrants");
    const current=lockGrants?.[id],prior=current?.resume;
    check(valid()&&current?.fundingStarted&&current.until===grant.until&&
      (!prior||prior.pin===fingerprint&&Date.now()>=prior.next));
    const attempts=(prior?.attempts??0)+1;
    current.resume={pin:fingerprint,attempts,next:Date.now()+Math.min(300000,30000*2**(attempts-1))};
    await session().set({lockGrants});
  });
  const archive=await backup(raw);
  const saved=await operatorSession(raw,signed.plan.offer);
  check(saved.stage==="funding signed"&&!saved.funding&&
    await pin([saved.revision,saved.pendingTx])===fingerprint&&valid());
  await rememberAttempt(id,grant,"wire",{digest:await pin(saved.pendingTx)},valid);
  return authorize(raw,account,signed,valid,archive,id);
}

// Keep the normal idle timer rolling only for a live, authenticated journal
// entry. Never revive an expired or manually locked wallet, or remove an
// approval that was created while the worker was reading the journal.
// Keeping an authenticated monitor visible never grants permission to sign.
// This also covers swaps reopened after a deliberate lock or worker restart.
export function needsSession(row,now){
  if(!row.approvals||row.historyOnly||row.route!=="nostr-peer"||
    !Number.isSafeInteger(row.monitorUntil)||row.monitorUntil<=now||
    ["draft","draft cancelled","recovered"].includes(row.stage)||row.withdrawal)return false;
  if(row.stage.endsWith(" received")||row.stage==="owner refunded")
    return !!row.transfer;
  if(["awaiting maker","refund reply"].includes(row.stage))return row.expires*1000>now;
  if(["funding signed","lock evidence"].includes(row.stage)&&row.sendBy*1000<=now)return false;
  return true;
}
export function maintainSession(rows,before,live,{complete=true}={}){
  return guarded(async()=>{
    const {lockGrants={},viewUntil,swapUnlock}=await session().get(["lockGrants","viewUntil","swapUnlock"]);
    const now=Date.now();
    if(!live()||!swapUnlock||!before.swapUnlock||!(viewUntil>now)||
      swapUnlock.id!==before.swapUnlock.id||String(swapUnlock.iv)!==String(before.swapUnlock.iv))return 0;
    let hold=0,changed=false;
    for(const row of rows)if(needsSession(row,now))hold=Math.max(hold,row.monitorUntil);
    for(const [id,grant] of Object.entries(before.lockGrants??{})){
      const current=lockGrants[id];
      if(!grant||!current||current.until!==grant.until||current.mode!==grant.mode||current.id!==grant.id)continue;
      if(grant.mode==="completion"&&grant.until>now&&rows.some(r=>{
        if(!r.approvals||r.historyOnly)return false;
        const active=r.autoId===id&&r.autoUntil===grant.until;
        if(!r.route&&r.monero&&r.returnOnly)return active;
        return r.route==="nostr-peer"&&(active||
          r.pausedGrant?.id===id&&r.pausedGrant.until===grant.until);
      })){
        if(Number.isSafeInteger(grant.until))hold=Math.max(hold,grant.until);
      }else if(complete){
        // An unreadable journal cannot prove that an unmatched grant is stale.
        delete lockGrants[id];
        changed=true;
      }
    }
    const next=hold?now+1200000:viewUntil;
    const patch=changed?{lockGrants}:{};
    if(hold){
      patch.swapHold={id:swapUnlock.id,iv:String(swapUnlock.iv),until:hold};
      patch.viewUntil=next;
    }else if(before.swapHold)await session().remove("swapHold");
    if(changed||hold)await session().set(patch);
    return next;
  });
}
