"use strict";
if(typeof importScripts==="function")importScripts("runtime.js","calc.js","offer.js","recipient.js");
// Some browsers keep a background process alive after the last window closes.
// Never carry an unlocked view into the next window in that case.
function forgetWalletView(){
  return navigator.locks.request("paperclip-wallet-view",()=>
    chrome.storage.session.remove(["walletView","viewUntil","swapUnlock","lockGrants","watchTargets","lastSwapCheck","swapIndicator","xmrSync","walletPortfolio","depositBids","returnChecks"]));
}
chrome.runtime.onStartup.addListener(forgetWalletView);
function refreshBadge(){
  return navigator.locks.request("paperclip-toolbar",async()=>{
    const {pending,swapIndicator,swapUnlock}=await chrome.storage.session.get(["pending","swapIndicator","swapUnlock"]);
    const resume=!swapUnlock&&!swapIndicator&&(await chrome.storage.local.get("swapAttention")).swapAttention;
    const review=pending?.expires>Date.now(),active=swapIndicator?.active||0;
    const {attention,checking,incomplete}=swapIndicator||{};
    const label=active+" active swap"+(active===1?"":"s");
    const status=resume?"Unlock to recheck swaps":incomplete?"Couldn’t check all swaps":attention?(active?"Another swap needs review":"Swap needs review"):
      review?"Request ready for review":active?label:checking?"Expired bid balance check pending":"";
    await chrome.action.setTitle({title:"Paperclip DEX Wallet"+(status?" · "+status:"")});
    await chrome.action.setBadgeBackgroundColor({color:attention||resume?"#A3420C":review?"#2254AB":"#00775B"});
    await chrome.action.setBadgeText({text:attention||resume?"!":review?"1":active?String(Math.min(active,999)):""});
  });
}
chrome.runtime.onStartup.addListener(refreshBadge);
chrome.runtime.onInstalled.addListener(refreshBadge);
// A toolbar popup disappears on blur without a windows.onRemoved event.
chrome.runtime.onConnect.addListener(port=>{
  if(port.sender?.id!==chrome.runtime.id||port.sender.url!==chrome.runtime.getURL("popup.html")||
     !port.name.startsWith("review:"))return;
  port.onDisconnect.addListener(()=>navigator.locks.request("paperclip-review",async()=>{
    const storage=chrome.storage.session;
    const {reviewWindow,pending}=await storage.get(["reviewWindow","pending"]);
    if(reviewWindow!=="toolbar"||!pending||port.name!=="review:"+pending.expires)return;
    await storage.remove(["reviewWindow","pending","peerEvents"]);
    await refreshBadge();
  }));
});
chrome.storage.onChanged.addListener((changes,area)=>{
  if(area==="local"&&Object.keys(changes).some(k=>/^sent-(BTC|XBT|LTC)-/.test(k)))
    navigator.locks.request("paperclip-portfolio",()=>chrome.storage.session.remove("walletPortfolio")).catch(()=>{});
  if(area==="session"&&(changes.pending||changes.swapIndicator||changes.swapUnlock)||
     area==="local"&&changes.swapAttention)refreshBadge().catch(()=>{});
});
chrome.windows.onRemoved.addListener(async id=>{
  if(claim?.windowId===id){
    const closed=claim;
    claim=null;
    closed.reply({ok:false,reason:"closed"});
  }
  if(!(await chrome.windows.getAll()).length)await forgetWalletView();
});
const sameDocument=(c,sender)=>c?.origin===sender.origin&&c.documentId===sender.documentId;
let busy=false;
// A request can open the wallet, never authorize a claim. Keep the response
// bound to the requesting document and discard it on worker shutdown.
let claim;
// Never turn a wallet review into a tab or a standalone browser window.
// If a browser requires a user gesture the badge leads to the same ticket.
async function reviewPopup(tab,queued=false){
  if(!Number.isInteger(tab?.windowId))throw Error("Missing offer window");
  const [active]=await chrome.tabs.query({windowId:tab.windowId,active:true});
  if(active?.id!==tab.id)throw Error("Return to the offer tab");
  const open=async()=>chrome.action.openPopup({windowId:tab.windowId});
  if(!queued)return open();
  // The ticket is already stored. Don't hold the review lock or the page
  // reply open while the browser loads the popup. A blocked popup still has
  // the same single-use ticket in the toolbar.
  open().catch(async()=>{
    const {pending}=await chrome.storage.session.get("pending");
    if(pending)setTimeout(()=>navigator.locks.request("paperclip-review",existingReview),
      Math.max(0,pending.expires-Date.now()+1));
  }).catch(()=>{});
}
async function existingReview(){
  const storage=chrome.storage.session;
  const {pending,reviewWindow}=await storage.get(["pending","reviewWindow"]);
  if(!pending)return false;
  if(pending.expires>Date.now()&&reviewWindow==="toolbar")return true;
  await storage.remove(["pending","peerEvents","reviewWindow"]);
  await refreshBadge();
  return false;
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(sender.id!==chrome.runtime.id||sender.url!==chrome.runtime.getURL("wallet.html")||sender.frameId!==0||
    !claim||!Number.isInteger(claim.windowId)||sender.tab||!sender.documentId||claim.proof.expires<=Date.now())return;
  const current=claim;
  chrome.runtime.getContexts({contextTypes:["POPUP"],documentIds:[sender.documentId],windowIds:[current.windowId]}).then(views=>{
    if(views.length!==1||claim!==current||current.proof.expires<=Date.now())return reply({ok:false});
    answerClaim(msg,reply);
  }).catch(()=>reply({ok:false}));
  return true;
});
function answerClaim(msg,reply){
  if(msg?.type==="arc-request"){reply(claim.proof);return}
  if(msg?.type!=="arc-release"||msg.nonce!==claim.proof.nonce||msg.from!==claim.proof.address||
    !/^0x5193161c[a-f0-9]{640}$/.test(msg.data))return;
  const session=claim;claim=null;
  session.reply({ok:true,from:msg.from,data:msg.data,expires:session.proof.expires});
  reply({ok:true});
}
function fromDex(sender){
  if(sender.frameId!==0 || !sender.documentId || !dexOrigins.includes(sender.origin) || !sender.url)return false;
  const url=new URL(sender.url);
  return url.origin===sender.origin && ["/","/dex/","/dex/index.html"].includes(url.pathname);
}
// The isolated content script supplies its own per-document nonce on browsers
// that omit sender.documentId. Never accept an Arc release on this channel.
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(sender.id!==chrome.runtime.id||!sender.url||message?.type!=="dex-review"||
     !Number.isSafeInteger(sender.tab?.id)||!/^[a-f0-9-]{36}$/.test(message.documentKey))return;
  const source={...sender,origin:new URL(sender.url).origin,documentId:"review-"+message.documentKey};
  if(source.origin!=="https://dex.paperclip-xbt.xyz"||!fromDex(source))return;
  const msg=message.request;
  if(!["ping","offer","smart-buy","challenge","recipient"].includes(msg?.type))return;
  return handleDex(msg,source,reply);
});
chrome.runtime.onMessageExternal?.addListener((msg,sender,reply)=>{
  if(fromDex(sender))return handleDex(msg,sender,reply);
});
// A page can only propose a bounded list of public advertisements.
function smartRequest(msg){
  if(!Array.isArray(msg.legs)||msg.legs.length<2||msg.legs.length>15||
     !["legs,type","legs,signature,type"].includes(Object.keys(msg).sort().join()))throw Error();
  const events={},items=[];
  for(const leg of msg.legs){
    if(Object.keys(leg).sort().join()!=="event,offer,requested")throw Error();
    const {offer,event,requested}=leg;
    checkOffer(offer);
    if(offer.flexible||events[offer.id]||!event||JSON.stringify(event).length>4096||
       typeof requested!=="string"||!/^[1-9][0-9]{0,18}$/.test(requested)||
       offer.expires-Math.floor(Date.now()/1000)<120||
       items.length&&(offer.pay!==items[0].offer.pay||offer.get!==items[0].offer.get))throw Error();
    const {low,high,outside}=tradeBounds(offer);
    if(outside||BigInt(requested)<low||BigInt(requested)>high)throw Error();
    items.push({offer,requested});events[offer.id]=event;
  }
  return {items,events};
}
function handleDex(msg,sender,reply){
  if(msg?.type==="ping"){reply({ok:true,feeBasisPoints:200,version:chrome.runtime.getManifest().version});return}
  if(msg?.type==="arc-claim"&&!busy&&!claim){
    busy=true;
    (async()=>{
      const {challenge:c}=await chrome.storage.session.get("challenge");
      if(!sameDocument(c,sender)||c.asset!=="USDC"||c.role!=="receive"||c.id!==null||c.tab!==sender.tab?.id||!Number.isSafeInteger(c.tab)||
        c.expires<=Date.now()||!/^0x[0-9a-f]{130}$/i.test(msg.signature))throw Error();
      await chrome.storage.session.remove("challenge");
      const proof={...c,signature:msg.signature};
      claim={proof,reply};
      setTimeout(()=>{if(claim?.proof===proof){claim=null;reply({ok:false})}},Math.max(0,c.expires-Date.now()));
      // Legacy loopback reviews must also stay inside the toolbar.
      if(sender.origin==="https://dex.paperclip-xbt.xyz"||!chrome.runtime.getContexts)throw Error();
      claim.windowId=sender.tab.windowId;
      await reviewPopup(sender.tab);
    })().catch(()=>{claim=null;reply({ok:false})}).finally(()=>{busy=false});
    return true;
  }
  if(!["challenge","offer","smart-buy","recipient"].includes(msg?.type))return;
  if(busy){reply({ok:false,reason:"pending"});return}
  busy=true;
  (async()=>{
    const tab=sender.tab?.id;
    if(!Number.isSafeInteger(tab))return false;
    if(msg.type==="challenge"){
      if(await navigator.locks.request("paperclip-review",{ifAvailable:true},lock=>!lock||existingReview()))
        return {ok:false,reason:"pending"};
      const {asset,address,id,role="receive"}=msg;
      const challenge={asset,address,id,role,expires:Date.now()+90000,
        nonce:crypto.randomUUID(),tab,origin:sender.origin,documentId:sender.documentId};
      if(msg.ids!==undefined)challenge.ids=msg.ids;
      const text=recipientMessage(challenge);
      await chrome.storage.session.set({challenge});
      return {ok:true,text,role,nonce:challenge.nonce,expires:challenge.expires};
    }
    if(msg.type==="offer"&&!["event,offer,type","event,offer,signature,type","event,offer,requested,type","event,offer,requested,signature,type"].includes(Object.keys(msg).sort().join()))return false;
    const batch=msg.type==="smart-buy"?smartRequest(msg):null;
    const offer=batch?batch.items[0].offer:msg.type==="offer"?checkOffer(msg.offer):null;
    // Both fields are untrusted. The extension independently checks the signature
    // and reconstructs every offer term before displaying a settlement estimate.
    const event=batch?batch.events[offer.id]:msg.event;
    if(offer&&(!event||JSON.stringify(event).length>4096))return false;
    const pending={offer,expires:Math.min(offer?offer.expires*1000:Infinity,Date.now()+120000)};
    if(batch){
      pending.legs=batch.items;
      pending.expires=Math.min(pending.expires,...batch.items.map(i=>i.offer.expires*1000));
    }else if(offer&&"requested" in msg){
      const n=msg.requested;
      if(typeof n!=="string"||!/^[1-9][0-9]{0,18}$/.test(n)||BigInt(n)<BigInt(offer.minimum)||
        BigInt(n)>BigInt(offer.receive)||!offer.variable&&n!==offer.receive)return false;
      pending.requested=n;
    }else if(offer&&sender.origin==="https://dex.paperclip-xbt.xyz"){
      // Older invite pages sent only the signed advertisement. Read the
      // matching trade form as a suggestion, never as an authorization.
      const form=await chrome.tabs.sendMessage(tab,{type:"paperclip-budget"},{frameId:0}).catch(()=>null);
      if(form?.pay===offer.pay&&form.get===offer.get&&typeof form.amount==="string"&&form.amount){
        pending.budget=form.amount.length<=32?form.amount:"";
        try{pending.requested=receiveForBudget(offer,pending.budget)}
        catch{pending.invalidBudget=true}
      }
    }
    // Legacy pages may omit both the budget and the selected amount. Pin a
    // single explicit minimum for every reviewer, including Monero.
    if(!batch&&offer&&!offer.flexible&&!pending.requested&&!pending.invalidBudget)
      pending.requested=String(tradeBounds(offer).low);
    if(msg.signature!==undefined||!offer||batch&&offer.kind===7){
      const {challenge}=await chrome.storage.session.get("challenge");
      if(!sameDocument(challenge,sender)||challenge.tab!==tab||challenge.expires<=Date.now()||
        challenge.id!==(offer?.id??null)||JSON.stringify(challenge.ids)!==JSON.stringify(batch?.items.map(i=>i.offer.id))||(offer&&challenge.asset!==(challenge.role==="pay"?offer.pay:offer.get))||
        typeof msg.signature!=="string"||!/^0x[0-9a-f]{130}$/i.test(msg.signature))return false;
      await chrome.storage.session.remove("challenge");
      pending.recipient={...challenge,signature:msg.signature};
      pending.expires=Math.min(pending.expires,challenge.expires);
    }
    return navigator.locks.request("paperclip-review",{ifAvailable:true},async lock=>{
      if(!lock||await existingReview())return {ok:false,reason:"pending"};
      const storage=chrome.storage.session;
      await storage.set({reviewWindow:"toolbar",pending,peerEvents:batch?batch.events:offer?{[offer.id]:event}:{}});
      try{
        // storage.onChanged updates the badge independently.
        await reviewPopup(sender.tab,true);
        return true;
      }catch{
        await storage.remove(["pending","peerEvents","reviewWindow"]);
        await refreshBadge();
        return false;
      }
    });
  })().then(ok=>reply(typeof ok==="object"?ok:{ok}),()=>reply({ok:false})).finally(()=>{busy=false});
  return true;
}

// A balance read belongs to the unlock session, not to a particular popup.
// Only the worker owns the native port. It never requests or renews an unlock.
;(()=>{
  const session=chrome.storage.session,local=chrome.storage.local;
  const alarm="paperclip-monero-sync";
  const locked=fn=>navigator.locks.request("paperclip-wallet-view",fn);
  const configKeys=["xmrConfig","xmrAccount","autoXmr"];
  let active;
  function disconnect(job){
    if(!job||active!==job)return;
    active=null;
    clearTimeout(job.timer);
    job.port?.disconnect();
  }
  async function reset(){
    disconnect(active);
    await chrome.alarms.clear(alarm);
    await session.remove("xmrSync");
  }
  async function current(){
    const {walletView,viewUntil}=await session.get(["walletView","viewUntil"]);
    if(!walletView?.scanId||!Number.isSafeInteger(viewUntil)||viewUntil<=Date.now())return;
    return walletView;
  }
  async function record(job,data){
    if(active!==job)return;
    const view=await current();
    if(!view||view.scanId!==job.id)return reset();
    const state={id:job.id,at:job.at,external:job.external,server:job.server,...data};
    if(data.result)state.checked=Date.now();
    else if(job.previous)state.previous=job.previous;
    if(data.result||data.error){
      disconnect(job);
      if(!job.external&&data.result?.used?.length){
        const key="xmr-index-"+view.account.monero.account+"-used";
        await navigator.locks.request(key,async()=>{
          const before=(await local.get(key))[key]||[];
          await local.set({[key]:[...new Set([...before,...data.result.used])]});
        }).catch(()=>{state.historyError=true});
      }
    }
    await session.set({xmrSync:state});
  }
  function receive(job,r){
    if(!r||r.error)return record(job,{error:["daemon","wallet"].includes(r?.error)?r.error:"failed"});
    if(r.progress){
      const {progress,start,target,origin,since}=r;
      if(!["node","open","scan","verify","unlock"].includes(progress))return;
      if(progress==="scan"&&[start,target,origin,since].every(Number.isSafeInteger))
        return record(job,{progress,start,target,origin,since,updated:Date.now(),extended:r.extended===true});
      return record(job,{progress});
    }
    const {amount,height,locked:held,pending}=r;
    if(typeof amount!=="string"||!/^\d{1,30}$/.test(amount)||!Number.isSafeInteger(height)||height<0)
      return record(job,{error:"failed"});
    const result={amount,height};
    if(!job.external&&r.verified===true){
      result.balance=r.balance;
      result.server=r.server;
      result.verified=true;
    }
    if(typeof held==="string"&&/^\d{1,30}$/.test(held))result.locked=held;
    if(typeof pending==="string"&&/^\d{1,30}$/.test(pending))result.pending=pending;
    if(!job.external&&Array.isArray(r.used)){
      const through=r.scanned??job.count;
      if(!Number.isInteger(through)||through<job.count||through>50000)
        return record(job,{error:"failed"});
      result.used=r.used.filter(i=>Number.isInteger(i)&&i>=0&&i<through);
      result.scanned=through;
    }
    return record(job,{result,...(!job.external&&r.checkpoint?{checkpoint:r.checkpoint}:{})});
  }
  async function start(automatic,scanId){
    const view=await current();
    if(!view){await reset();return false}
    if(scanId&&view.scanId!==scanId)return false;
    const {xmrConfig,xmrAccount,autoXmr}=await local.get(configKeys);
    if(automatic&&autoXmr!==true){await chrome.alarms.clear(alarm);return false}
    if(active?.id===view.scanId)return true;
    const {xmrSync}=await session.get("xmrSync");
    if(automatic){
      if(xmrSync?.id===view.scanId&&xmrSync.error!=="ticket"&&Date.now()-xmrSync.at<115000)return true;
    }
    disconnect(active);
    const mode=xmrConfig?.mode??(xmrAccount?"linked":"default");
    const external=mode==="linked";
    const account=external?xmrAccount:view.account.monero.account;
    if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]}))return false;
    const job={id:view.scanId,at:Date.now(),external,server:mode,count:external?0:view.account.monero.addresses.length};
    if(xmrSync?.id===job.id&&xmrSync.external===external&&xmrSync.server===mode){
      if(!external&&xmrSync.result)job.balanceCheckpoint=xmrSync.checkpoint;
      // Keep only the last completed amount for display while a new scan runs.
      job.previous=xmrSync.result?{amount:xmrSync.result.amount,checked:xmrSync.checked??xmrSync.at}:xmrSync.previous;
    }
    if(autoXmr===true)await chrome.alarms.create(alarm,{periodInMinutes:2,delayInMinutes:2});
    active=job;
    if(!account||(!external&&!view.ticket?.scan)){
      await record(job,{error:external?"failed":"ticket"});
      return true;
    }
    // A swap may hold the unlock longer than the scan ticket lifetime.
    // Refresh only the scan ticket. Never extend viewUntil or a swap grant.
    if(!external&&Date.now()-view.ticket.created>=600000){
      const renewed=await globalThis.paperclip.dispatch({type:"monero",op:"renew-scan",account,scan:view.ticket.scan}).catch(()=>null);
      if(!renewed?.scan){await record(job,{error:"ticket"});return true}
      if((await current())?.scanId!==job.id){await reset();return false}
      view.ticket={scan:renewed.scan,created:Date.now()};
      await session.set({walletView:view});
    }
    await record(job,{progress:"unlock"});
    if(active!==job)return false;
    const accept=r=>locked(()=>receive(job,r)).catch(()=>disconnect(job));
    try{
      const port=job.port=globalThis.paperclip.stream();
      port.onMessage.addListener(accept);
      port.onDisconnect.addListener(()=>{void chrome.runtime.lastError;accept(null)});
      job.timer=setTimeout(()=>accept(null),605000);
      port.postMessage({type:"monero",op:"balance",account,...(external?
        {port:xmrConfig?.port??18083}:{server:mode,scan:view.ticket.scan,progress:true,balanceCheckpoint:job.balanceCheckpoint})});
    }catch{await record(job,{error:"failed"})}
    return true;
  }
  chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
    if(msg?.type!=="xmr-sync"||sender.id!==chrome.runtime.id||!msg.scanId)return;
    const page=sender.url?.split("#")[0];
    if(page!==chrome.runtime.getURL("popup.html")&&page!==chrome.runtime.getURL("wallet.html"))return;
    // Brave omits frameId for the toolbar popup because it has no tab.
    // Returning from Connections can put wallet.html in that same popup.
    if(sender.frameId!==0&&(sender.tab||sender.frameId!==undefined))return;
    locked(()=>start(msg.automatic===true,msg.scanId)).then(reply,()=>reply(false));
    return true;
  });
  chrome.alarms.onAlarm.addListener(event=>{
    if(event.name===alarm)locked(()=>start(true)).catch(()=>{});
  });
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(area==="session"&&((changes.walletView?.oldValue&&changes.walletView.oldValue.scanId!==changes.walletView.newValue?.scanId)||
        (changes.viewUntil&&!changes.viewUntil.newValue))||
        area==="local"&&(changes.xmrConfig||changes.xmrAccount)){
      locked(reset).catch(()=>{});
    }else if(area==="local"&&changes.autoXmr&&!changes.autoXmr.newValue)
      chrome.alarms.clear(alarm).catch(()=>{});
  });
})();


importScripts("servers.js","watch.js","operator-deposit.js");
