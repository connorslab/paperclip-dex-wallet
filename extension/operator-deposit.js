"use strict";
// Private worker only. The page cannot initiate a request through the review
// bridge. The selected EIP-1193 provider owns approval and network fees.
async function requestNativeDeposit({from,to,chainId,value,expires,calls}) {
  const asset=chainId==="0x1"?"ETH":"USDC";
  const matches=()=>window===top&&location.origin==="https://dex.paperclip-xbt.xyz"&&
    ["/","/dex/","/dex/index.html"].includes(location.pathname)&&!document.hidden&&
    Date.now()<expires&&typeof evmWallet!=="undefined"&&evmWallet.receivingAddress(asset)===from;
  let requested=false;
  try{
    if(!matches())return "connect";
    const preferred=sessionStorage.getItem("paperclip.evmProvider");
    const candidates=new Set();
    const collect=({detail})=>{
      if(preferred&&detail?.info?.rdns===preferred&&detail.provider?.request)candidates.add(detail.provider);
    };
    window.addEventListener("eip6963:announceProvider",collect);
    try{window.dispatchEvent(new Event("eip6963:requestProvider"))}
    finally{window.removeEventListener("eip6963:announceProvider",collect)}
    if(!preferred){
      const p=window.ethereum;
      for(const item of p?.providers??[p])if(item?.request)candidates.add(item);
    }
    if(candidates.size!==1)return "connect";
    const [provider]=candidates;
    const accounts=await provider.request({method:"eth_accounts"});
    const chain=await provider.request({method:"eth_chainId"});
    if(!matches()||chain!==chainId||!Array.isArray(accounts)||accounts[0]?.toLowerCase()!==from)return "connect";
    if(calls){
      let capabilities;
      try{capabilities=await provider.request({method:"wallet_getCapabilities",params:[from,[chainId]]})}
      catch(error){return error?.code===4001?"declined":error?.code===4100?"connect":"unsupported"}
      // A "ready" account still needs approval in the external wallet.
      // Keep atomicRequired set even when it offers an account upgrade.
      if(!["supported","ready"].includes(capabilities?.[chainId]?.atomic?.status))return "unsupported";
      // A wallet can change accounts or networks during the capability check.
      const current=await provider.request({method:"eth_accounts"});
      if(current?.[0]?.toLowerCase()!==from||await provider.request({method:"eth_chainId"})!==chainId)return "connect";
      if(!matches())return "expired";
      requested=true;
      const result=await provider.request({method:"wallet_sendCalls",
        params:[{version:"2.0.0",chainId,from,atomicRequired:true,calls}]});
      return typeof result?.id==="string"&&result.id.length>0?"sent":"unknown";
    }
    requested=true;
    const hash=await provider.request({method:"eth_sendTransaction",params:[{chainId,from,to,value}]});
    return typeof hash==="string"&&/^0x[a-f0-9]{64}$/i.test(hash)?"sent":"unknown";
  }catch(error){
    return !requested?"connect":error?.code===4001?"declined":"unknown";
  }
}

// Firefox can suspend the event page while a wallet prompt is open.
// Refresh only the pending prompt's liveness, never the login or approval.
async function duringFunding(details){
  if(typeof browser==="undefined"||!browser.runtime?.getBrowserInfo)
    return chrome.scripting.executeScript(details);
  const session=browser.storage.session;
  const stop=Date.now()+120000;
  const timer=setInterval(()=>{
    if(Date.now()>=stop)return clearInterval(timer);
    session.set({externalPromptAt:Date.now()}).catch(()=>{});
  },15000);
  try{return await browser.scripting.executeScript(details)}
  finally{
    clearInterval(timer);
    session.remove("externalPromptAt").catch(()=>{});
  }
}

async function routeDeposit(message){
  const {from,to,chain,value,expires,key,required}=message;
  const address=a=>typeof a==="string"&&/^0x[a-f0-9]{40}$/.test(a)&&BigInt(a)>0n;
  if(![1,5042].includes(chain)||!address(from)||!address(to)||from===to||
    !/^[1-9][0-9]{0,76}$/.test(value)||!/^[1-9][0-9]{0,76}$/.test(required)||BigInt(value)>BigInt(required)||
    !/^deposit-[a-f0-9]{64}$/.test(key)||!Number.isSafeInteger(expires)||expires>Date.now()+60000)return "invalid";
  return navigator.locks.request(key,async()=>{
    const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
    if(!tab?.url||!/^https:\/\/dex\.paperclip-xbt\.xyz\/(?:dex\/(?:index\.html)?)?$/.test(tab.url))return "connect";
    const store=chrome.storage.local;
    // Store a one-way account identifier and target balance before opening the
    // external wallet. A popup closing mid-prompt must never lead to a retry.
    if((await store.get(key))[key])return "pending";
    if(expires<=Date.now())return "expired";
    await store.set({[key]:required});
    const [frame]=await duringFunding({target:{tabId:tab.id},world:"MAIN",
      func:requestNativeDeposit,args:[{from,to,chainId:"0x"+chain.toString(16),value:"0x"+BigInt(value).toString(16),expires}]});
    const state=frame?.result;
    if(["connect","declined"].includes(state))await store.remove(key);
    // Keep the wallet approval inside the extension. The page sees only
    // the external transfer request. A provider response is never proof of funds.
    const consent=message.consent;
    if(state==="sent"&&consent){
      return navigator.locks.request("paperclip-wallet-view",async()=>{
        const session=chrome.storage.session;
        const {swapUnlock,viewUntil,depositBids={}}=await session.get(["swapUnlock","viewUntil","depositBids"]);
        if(!swapUnlock||!(viewUntil>Date.now())||consent.login!==String(swapUnlock.iv)||
           consent.total!==required||!/^[a-f0-9]{56}$/.test(consent.offer)||
           !Number.isSafeInteger(consent.until)||consent.until<=Date.now())return "sent";
        depositBids[consent.offer]=consent;
        await session.set({depositBids});
        return "approved";
      });
    }
    return ["connect","declined","sent"].includes(state)?state:"unknown";
  });
}

chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(message?.type!=="fund-settlement"||sender.id!==chrome.runtime.id||
     !["popup.html","wallet.html"].some(file=>sender.url?.split("#")[0]===chrome.runtime.getURL(file)))return;
  // Brave can omit both IDs for a toolbar popup. Verify the extension
  // document before routing it. A subframe or an unverified tab cannot fund.
  if(sender.frameId===0)routeDeposit(message).then(reply,()=>reply("unknown"));
  else{
    if(sender.frameId!==undefined||sender.tab||!chrome.runtime.getContexts)return;
    const filter={contextTypes:["POPUP"],documentUrls:[sender.url],frameIds:[0]};
    if(sender.documentId)filter.documentIds=[sender.documentId];
    chrome.runtime.getContexts(filter).then(
      views=>views.length===1&&views[0].documentUrl===sender.url
        ?routeDeposit(message):"invalid",()=>"invalid"
    ).then(reply,()=>reply("unknown"));
  }
  return true;
});

// Only the extension's internal Smart Buy worker can call this function.
// Never split an unsupported batch into a series of transfer prompts.
globalThis.requestSmartFunding=async({calls,from,chain,expires})=>{
  const store=chrome.storage.local,keys=calls.map(c=>c.key);
  if(new Set(keys).size!==keys.length||!calls.every(c=>c.value===c.consent.total))throw Error();
  const lock=i=>i<keys.length?navigator.locks.request(keys[i],()=>lock(i+1)):submit();
  async function submit(){
    if(Object.keys(await store.get(keys)).length)return "pending";
    const [tab]=await chrome.tabs.query({active:true,lastFocusedWindow:true});
    if(!tab?.url||!/^https:\/\/dex\.paperclip-xbt\.xyz\/(?:dex\/(?:index\.html)?)?$/.test(tab.url))return "connect";
    if(expires<=Date.now())return "expired";
    await store.set(Object.fromEntries(calls.map(c=>[c.key,c.value])));
    const params={chainId:"0x"+chain.toString(16),from,expires,
      calls:calls.map(c=>({to:c.to,value:"0x"+BigInt(c.value).toString(16)}))};
    const [frame]=await duringFunding({target:{tabId:tab.id},world:"MAIN",func:requestNativeDeposit,args:[params]});
    const result=frame?.result;
    if(["connect","declined","unsupported","expired"].includes(result)){
      await store.remove(keys);
      return result;
    }
    if(result!=="sent")return "unknown";
    // Do not trust a provider response as evidence of a deposit. The watcher
    // independently verifies every finalized balance against its signed cap.
    return navigator.locks.request("paperclip-wallet-view",async()=>{
      const session=chrome.storage.session;
      const {swapUnlock,viewUntil,depositBids={}}=await session.get(["swapUnlock","viewUntil","depositBids"]);
      if(!swapUnlock||!(viewUntil>Date.now())||!calls.every(({consent:c})=>
        c.login===String(swapUnlock.iv)&&c.until>Date.now()&&!depositBids[c.offer]))return "unknown";
      for(const {consent} of calls)depositBids[consent.offer]=consent;
      await session.set({depositBids});
      return "funding";
    });
  }
  keys.sort();
  return lock(0);
};
