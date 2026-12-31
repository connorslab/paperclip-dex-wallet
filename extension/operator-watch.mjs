// The alarm can advance session-authorized swaps, never create a new bid.
import {sessionRaw,storage,unlocked,unlockedAt,watchTargets,sessionFields,sessionDeadline} from "./vault.mjs";
import {swapIndicator,watchingUnspent} from "./operator-progress.mjs";
import {pollOrder,urgentDeadline,checkResult,coalesced} from "./watch-health.mjs";
import {operatorOffers} from "./recovery.mjs";
import {resumeDrafts,reader} from "./operator-peer.mjs";
import {canPoll,pollSwap,withSwapLock} from "./operator-poll.mjs";

import {dashboardBalances} from "./portfolio.mjs";
import {smartFailure} from "./smart-failure.mjs";
import {finishResponses,observe,rankOffers} from "./maker-responses.mjs";

// Only the isolated script on a real Smart Buy review click can ask. A
// document gets positions in its own public candidate list, never identities,
// outcomes, balances, deadlines or a reason for an empty result.
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(msg?.type!=="smart-preferences"||sender.id!==chrome.runtime.id||sender.frameId!==0||
     !Number.isSafeInteger(sender.tab?.id)||!sender.url)return;
  const url=new URL(sender.url);
  if(url.origin!=="https://dex.paperclip-xbt.xyz"||!["/","/dex/","/dex/index.html"].includes(url.pathname)||
    !Array.isArray(msg.offers)||!msg.offers.length||msg.offers.length>128||
    JSON.stringify(msg.offers).length>524288)return;
  async function read(){
    const record=await storage();
    if(!record||!await unlocked(record))return null;
    const raw=await sessionRaw(record);
    try{
      const result=await rankOffers(raw,msg.offers);
      return await unlocked(record)?result:null;
    }finally{raw.fill(0)}
  }
  read().then(reply,()=>reply(null));
  return true;
});


// Let a requested read finish if the user closes the popup. Resolve both the
// account and the servers here. Never take addresses or endpoints from a caller.
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(msg?.type!=="wallet-balances"||sender.id!==chrome.runtime.id||
     !["wallet.html","popup.html"].some(page=>sender.url?.split("#")[0]===chrome.runtime.getURL(page))||
     !msg.scanId||!["restore","auto","manual"].includes(msg.mode))return;
  async function read(){
    const {walletView,viewUntil}=await chrome.storage.session.get(["walletView","viewUntil"]);
    if(walletView?.scanId!==msg.scanId||!(viewUntil>Date.now()))return;
    const {servers}=await chrome.storage.local.get("servers");
    // Only display totals while slower chains finish. Never include scripts or outputs.
    const progress=msg.requestId?(coin,balance)=>{
      chrome.runtime.sendMessage({type:"balance-progress",requestId:msg.requestId,coin,balance}).catch(()=>{});
    }:undefined;
    const result=await dashboardBalances(walletView.account,{...defaults,...servers},msg.scanId,msg.mode,progress);
    const state=await chrome.storage.session.get(["walletView","viewUntil"]);
    if(state.walletView?.scanId===msg.scanId&&state.viewUntil>Date.now())return result;
  }
  read().then(result=>reply(result??null),()=>reply(null));
  return true;
});

// Only our isolated content script can request this estimate. Keep this
// outside handleDex and the page's postMessage channel.
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(message?.type!=="dex-pay-max"||sender.id!==chrome.runtime.id||sender.frameId!==0||
     !Number.isSafeInteger(sender.tab?.id)||!sender.tab.active||!sender.url)return;
  const url=new URL(sender.url);
  if(url.origin!=="https://dex.paperclip-xbt.xyz"||!["/","/dex/","/dex/index.html"].includes(url.pathname))return;
  import("./swap-max.mjs").then(({maxEstimate})=>maxEstimate(message.pay,message.get,sender.tab.id))
    .then(reply,()=>reply({error:"retry"}));
  return true;
});

// Only a trusted popup can quote or commit a Smart Buy. Never accept
// an approval from the content bridge or an external message.
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(msg?.type!=="smart-decision"||sender.id!==chrome.runtime.id||
    sender.url!==chrome.runtime.getURL("popup.html")||sender.tab||
    (sender.frameId!==undefined&&sender.frameId!==0))return;
  navigator.locks.request("paperclip-smart-decision",{ifAvailable:true},async lock=>{
    if(!lock)return {result:"busy"};
    const {smartAction}=await import("./smart-buy.mjs");
    return smartAction(msg);
  }).then(reply,error=>reply({result:"failed",reason:smartFailure(error)}));
  return true;
});

const alarm="paperclip-swap-watch";
const local=chrome.storage.local,session=chrome.storage.session;
async function needed(){
  const {swapAttention}=await local.get("swapAttention");
  if(swapAttention)return true;
  // A confirmed claim can still need a payout or a return of unused gas.
  const {lockGrants={},depositBids={}}=await session.get(["lockGrants","depositBids"]);
  return Object.keys(lockGrants).length>0||Object.keys(depositBids).length>0;
}
async function schedule(){
  if(!await needed()){
    await chrome.alarms.clear(alarm);
    await navigator.locks.request("paperclip-wallet-view",async()=>{
      if(!await needed())await session.remove(["swapHold","watchTargets","lastSwapCheck","swapIndicator"]);
    });
    return;
  }
  if(!await chrome.alarms.get(alarm))
    await chrome.alarms.create(alarm,{delayInMinutes:0.5,periodInMinutes:0.5});
}
function targets(rows){
  const result=[];
  for(const r of rows){
    if(r.historyOnly||!r.route||r.stage==="draft"||r.stage==="recovered"||r.stage.endsWith(" received")&&!r.transfer)continue;
    const add=(coin,txid,index)=>{
      if(["BTC","XBT","LTC"].includes(coin)&&/^[a-f0-9]{64}$/.test(txid)&&Number.isSafeInteger(index)&&index>=0)
        result.push({coin,txid,index});
      if(["ETH","USDC"].includes(coin)&&/^0x[a-f0-9]{64}$/.test(txid))
        result.push({coin,txid});
    };
    add(r.asset,r.makerLock,r.makerVout);
    if(r.fundingProof||r.stage==="funding submitted")add(r.pay,r.funding,0);
    if(r.settlementAccount)add(r.settlementAccount.chain===1?"ETH":"USDC",r.transferHash||r.evmHash);
  }
  return result;
}

async function readRows(raw,live){
  let complete=true;
  const offers=await operatorOffers(raw,()=>{complete=false});
  const rows=[];
  for(const offer of offers){
    if(!live())break;
    try{
      // resumeDrafts performs the normal authenticated read and validation.
      // Do not pass a falsy ID, which requests an unrestricted bulk read.
      if(typeof offer!=="string"||!offer)throw Error("Missing offer");
      const batch=await resumeDrafts(raw,offer);
      if(batch.length!==1||batch[0].offer!==offer||typeof batch[0].stage!=="string")
        throw Error("Wrong swap row");
      rows.push(batch[0]);
    }catch{complete=false}
  }
  return {rows,complete};
}
async function updateTargets(rows,complete,live){
  let points=targets(rows);
  if(!complete){
    // Public targets contain no offer ID. Only a full scan can remove one.
    if(!points.length)return;
    const previous=await watchTargets();
    const key=p=>JSON.stringify([p.coin,p.txid,p.index]);
    const seen=new Set(previous.map(key));
    const combined=previous.slice();
    for(const point of points){
      const id=key(point);
      if(!seen.has(id)){seen.add(id);combined.push(point)}
    }
    if(combined.length===previous.length)return;
    points=combined;
  }
  if(live())await watchTargets(points);
}
async function publicCheck(){
  // No private bid reads or journal transitions while locked. A receipt
  // is only a hint. The wallet must verify both chains again on unlock.
  const points=await watchTargets();
  let confirmed=0;
  for(const {coin,txid,index} of points){
    try{
      if(coin==="ETH"||coin==="USDC"){
        const receipts=await Promise.all([0,1].map(i=>reader(i,coin==="ETH"?1:5042)("eth_getTransactionReceipt",txid)));
        if(receipts.every(r=>r?.transactionHash===txid&&r.blockHash&&r.blockHash===receipts[0].blockHash))confirmed++;
      }else{
        const evidence=await globalThis.paperclip.dispatch({type:coin.toLowerCase()+"-output",txid,index});
        if(evidence?.[coin]?.txid===txid&&evidence[coin].depth>=1)confirmed++;
      }
    }catch{} // Never interpret an unavailable output as settlement.
  }
  if(points.length)await session.set({lastSwapCheck:{at:Date.now(),locked:true,confirmed,total:points.length}});
}
// A funded draft may advance only with consent saved before leaving the
// wallet. Once deliver journals its event, normal swap recovery owns it.
async function fundedDrafts(raw,rows,before,live,complete){
  for(const [offer,q] of Object.entries(before.depositBids??{})){
    if(!live())return;
    const row=rows.find(r=>r.offer===offer);
    if(!row&&!complete)continue;
    const eligible=row?.stage==="draft"&&row.approvals&&!row.route&&!row.historyOnly&&
      q?.offer===offer&&row.bid===q.bid&&(row.monero?q.monero===true:!q.monero&&row.event===q.event)&&
      row.revision===q.revision&&q.until===row.expires*1000&&q.until>Date.now()&&
      before.swapUnlock?.iv&&q.login===String(before.swapUnlock.iv)&&
      (row.monero?!!row.settlementAccount:
        ["ETH","USDC"].includes(row.pay)&&["XBT","BTC","LTC"].includes(row.asset));
    if(eligible){
      const sent=await withSwapLock(offer,async()=>{
        const {approveSwap}=await import("./operator-auto.mjs");
        const {depositBids}=await session.get("depositBids");
        if(!live()||depositBids?.[offer]?.id!==q.id)return false;
        if(row.monero){
          const {approveFundedMonero}=await import("./smart-buy.mjs");
          await approveFundedMonero(raw,row,q,live);
        }else await approveSwap(raw,row,null,q,live,Math.min(q.until,Date.now()+60000));
        return true;
      }).catch(()=>false);
      // A failed balance, fee, tip or transport check cannot authorize
      // another payment. Re-read the journal on the next pass.
      if(!sent)continue;
    }
    await navigator.locks.request("paperclip-wallet-view",async()=>{
      const {depositBids={}}=await session.get("depositBids");
      if(depositBids[offer]?.id!==q?.id)return;
      delete depositBids[offer];
      await session.set({depositBids});
    });
  }
}
let lastOffline=0;
globalThis.addEventListener?.("offline",()=>{lastOffline=Date.now()});
async function checkSwaps(){
  const cutoff=Math.floor(Date.now()/1000);
  if(!await needed())return schedule();
  const native=await chrome.permissions.contains({permissions:["unlimitedStorage"]});
  const record=await storage();
  if(!record||!await unlocked(record))return native?publicCheck():undefined;
  const before=await session.get(["swapUnlock","lockGrants","viewUntil","swapHold","depositBids","lastSwapCheck"]);
  let {viewUntil}=before, cancelled=false,raw;
  const revoked=new Set();
  const changed=(changes,area)=>{
    if(area!=="session")return;
    if(changes.swapUnlock||changes.viewUntil&&!(changes.viewUntil.newValue>Date.now()))cancelled=true;
    if(changes.lockGrants){
      // A removal stays revoked for this tick, even if re-added during a
      // backup. Other grants and retry counters may change independently.
      const grants=changes.lockGrants.newValue;
      for(const [id,prior] of Object.entries(before.lockGrants??{})){
        const next=grants?.[id];
        if(!prior||!next||next.mode!==prior.mode||next.until!==prior.until||next.id!==prior.id)
          revoked.add(id);
      }
    }
  };
  const live=()=>!cancelled&&Date.now()<viewUntil;
  chrome.storage.onChanged.addListener(changed);
  try{
    raw=await sessionRaw(record);
    if(!live())return;
    const {rows,complete}=await readRows(raw,live);
    // The login event wakes the worker even if the popup is closed. A busy
    // journal can safely retry at the next alarm. Never restore a draft.
    if(native&&before.swapUnlock)for(const row of rows){
      if(!live())return;
      if(!row.resumePending||!row.approvals||row.autoId||row.historyOnly||
        row.stage==="draft"||row.route!=="nostr-peer"||row.returnOnly)continue;
      await withSwapLock(row.offer,async()=>{
        const restore=row.monero?(await import("./operator-xmr-auto.mjs")).resumeMonero:
          (await import("./operator-auto.mjs")).restoreApproval;
        const grant=await restore(raw,row,before.swapUnlock,live);
        if(!grant||!live())return;
        const [latest]=await resumeDrafts(raw,row.offer);
        if(latest?.offer!==row.offer||latest.bid!==row.bid||latest.autoId!==grant.id)return;
        (before.lockGrants??={})[grant.id]=grant;
        Object.assign(row,latest);
        delete row.resumePending;
      }).catch(()=>{});
    }
    if(live()){
      const {maintainSession}=await import("./operator-auto.mjs");
      viewUntil=await maintainSession(rows,before,live,{complete});
    }
    // Only the session gets a display count. The durable reminder remains
    // a conservative wake-up flag, independent of presentation.
    const publish=()=>navigator.locks.request("paperclip-wallet-view",async()=>{
      if(live()&&await needed())await session.set({swapIndicator:swapIndicator(rows,complete)});
    });
    await publish().catch(()=>{});
    if(!live()||!native)return;
    await fundedDrafts(raw,rows,before,live,complete);
    await updateTargets(rows,complete,live).catch(()=>{});
    let checked=0,changedRows=false;
    const activity={};
    const samples={};
    const prior=before.lastSwapCheck?.samples;
    const online=()=>live()&&navigator.onLine!==false&&lastOffline<=cutoff*1000;
    for(const [index,previous] of pollOrder(rows)){
      if(!live())return;
      let row=previous;
      const returning=!row.route&&row.monero&&row.returnOnly&&row.autoId;
      if((row.route!=="nostr-peer"&&!returning)||!canPoll(row,true))continue;
      const {autoId:id,autoUntil:until}=row;
      const grant=before.lockGrants?.[id];
      if(id&&(!row.approvals||grant?.mode!=="completion"||grant.until!==until||
        !Number.isSafeInteger(until)))continue;
      const current=()=>live()&&(!id||!revoked.has(id)&&Date.now()<until);
      if(!current())continue;
      const status=await pollSwap(raw,row,current,true).catch(()=>null);
      if(!current())continue;
      if(row.stage==="awaiting maker"){
        const start=(row.expires-600)*1000;
        observe(row,prior,samples,complete&&status?.inbox===true&&online()&&
          lastOffline<start&&unlockedAt(before.swapUnlock)<start);
      }
      if(id)activity[id]=checkResult(before.lastSwapCheck?.activity?.[id],status?.checked);
      if(id&&complete&&status?.unused&&status.row.autoId===id)activity[id].unused=status.unused;
      if(status?.checked)checked++;
      if(status?.row&&status.row.revision!==row.revision){
        // Replace transient fields too. A terminal row has no live grant.
        row=status.row;
        rows[index]=row;
        changedRows=true;
      }
      if(!status?.checked&&watchingUnspent(row)){
        delete row.inputsUnspentAt;
        changedRows=true;
      }
    }
    if(changedRows&&live()){
      await publish().catch(()=>{});
      await updateTargets(rows,complete,live).catch(()=>{});
    }
    if(live())await session.set({lastSwapCheck:{at:Date.now(),locked:false,checked,activity,complete,samples}});
    if(live()&&complete)remind(urgentDeadline(rows)).catch(()=>{});
    // Prioritize active settlement. Revisit at most one expired account per
    // idle tick, oldest first, without acquiring a signing grant.
    if(live()&&complete&&!rows.some(r=>r.autoId&&!watchingUnspent(r))&&!Object.keys(before.depositBids??{}).length&&
       rows.some(r=>r.monero&&r.returnOnly)){
      const {checkableReturn,checkReturn}=await import("./operator-xmr-auto.mjs");
      const due=r=>!r.returnChecked||Date.now()-r.returnChecked>=(r.emptyReturnUntil?540000:60000);
      const row=rows.filter(checkableReturn).filter(due).sort((a,b)=>(a.returnChecked||0)-(b.returnChecked||0))[0];
      if(row){
        await withSwapLock(row.offer,async()=>{
          if(!live())return;
          try{await checkReturn(raw,row,live)}
          finally{await publish()}
        }).catch(()=>{});
      }
    }
    if(complete&&prior&&online()){
      const ended=rows.filter(r=>lastOffline<(r.expires-600)*1000);
      await finishResponses(raw,ended,prior,before.lockGrants,cutoff,online).catch(()=>{});
    }
  }finally{
    cancelled=true;
    chrome.storage.onChanged.removeListener(changed);
    raw?.fill(0);
  }
}
const tick=coalesced(()=>navigator.locks.request(alarm,{ifAvailable:true},lock=>lock&&checkSwaps()).catch(()=>{}));
const reminder="paperclip-swap-reminder";
async function remind(due){
  if(!(await local.get("swapReminders")).swapReminders||!chrome.notifications)return;
  const {lastReminder}=await session.get("lastReminder");
  if(!due){
    if(lastReminder){await chrome.notifications.clear(reminder);await session.remove("lastReminder")}
    return;
  }
  if(lastReminder===due||!await needed())return;
  if(due==="locked"&&(await session.get("swapUnlock")).swapUnlock)return;
  await chrome.notifications.create(reminder,{type:"basic",iconUrl:chrome.runtime.getURL("mark-128.png"),
    title:"Paperclip DEX Wallet",message:due==="locked"?"Unlock to recheck pending swaps.":
      "A swap deadline is less than an hour away. Open Swap activity."});
  await session.set({lastReminder:due});
}
const expiry="paperclip-wallet-expiry";
function setExpiry(){
  return navigator.locks.request("paperclip-wallet-view",async()=>{
    const state=await session.get(sessionFields);
    if(!state.viewUntil)return chrome.alarms.clear(expiry);
    const viewUntil=await sessionDeadline(state);
    if(!viewUntil)return session.remove(sessionFields);
    return chrome.alarms.create(expiry,{when:viewUntil});
  }).catch(()=>{});
}
chrome.alarms.onAlarm.addListener(event=>{
  if(event.name===alarm)tick();
  if(event.name===expiry)setExpiry();
});
chrome.runtime.onInstalled.addListener(schedule);
chrome.runtime.onStartup.addListener(()=>schedule().then(()=>remind("locked")).catch(()=>{}));
globalThis.addEventListener?.("online",()=>schedule().then(()=>tick(true)).catch(()=>{}));
chrome.storage.onChanged.addListener((changes,area)=>{
  // An outgoing transfer can invalidate a displayed balance before the next
  // interval. Serialize with in-flight dashboard reads, including popup close.
  if(area==="local"&&Object.keys(changes).some(k=>/^addresses-[0-9a-f]{8}-(BTC|XBT|LTC)-last$/.test(k))){
    navigator.locks.request("paperclip-portfolio",()=>chrome.storage.session.remove("walletPortfolio")).catch(()=>{});
  }
  if(area==="local"&&changes.swapAttention){
    schedule().catch(()=>{});
    if(!changes.swapAttention.newValue)remind(null).catch(()=>{});
  }
  if(area==="session"&&changes.viewUntil)setExpiry();
  if(area==="session"&&changes.returnChecks?.newValue)tick();
  if(area==="session"&&(changes.lockGrants||changes.depositBids))schedule().catch(()=>{});
  if(area==="session"&&changes.depositBids&&Object.keys(changes.depositBids.newValue??{}).length)tick();
  if(area==="session"&&changes.swapUnlock?.newValue)schedule().catch(()=>{});
  if(area==="session"&&(changes.swapUnlock?.newValue||changes.lockGrants?.newValue))tick(!!changes.swapUnlock?.newValue);
});
