"use strict";
// Some browser profiles do not expose chrome.runtime to web pages.
// Keep per-review Smart Buy preferences separate from account proofs.
if (window === top && location.origin === "https://dex.paperclip-xbt.xyz") {
  const documentKey=crypto.randomUUID();
  // Separate from the external API. Grant a single request per real review
  // gesture, bound to the visible pair. No automatic lookups on page load.
  function preferences(){
    const review=document.getElementById("review");
    if(!review||!["/","/dex/","/dex/index.html"].includes(location.pathname))return;
    const symbol=id=>document.getElementById(id)?.textContent.trim().split(" ")[0];
    review.dataset.localOffers="1";
    let permit;
    review.addEventListener("click",e=>{
      if(e.isTrusted&&!document.hidden&&document.getElementById("smartMode")?.getAttribute("aria-pressed")==="true")
        permit={until:performance.now()+600,pay:symbol("pay"),get:symbol("get")};
    },true);
    window.addEventListener("message",async e=>{
      if(e.source!==window||e.origin!==location.origin||e.data?.type!=="paperclip-smart-preferences"||
          e.ports.length!==1||!permit||performance.now()>permit.until)return;
      const {pay,get}=permit;
      permit=null;
      const port=e.ports[0],offers=e.data.offers;
      try{
        if(!pay||!get||pay===get||!Array.isArray(offers)||offers.length>128||
          !offers.every(o=>o?.offer?.pay===pay&&o.offer.get===get&&o.event?.kind===4859)||
          JSON.stringify(offers).length>524288)return;
        const result=await chrome.runtime.sendMessage({type:"smart-preferences",offers});
        port.postMessage(result?{skip:result.skip,preferLast:result.preferLast}:null);
      }catch{}finally{port.close()}
    });
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",preferences,{once:true});
  else preferences();
  chrome.runtime.onMessage.addListener((message,sender,respond)=>{
    if(sender.id!==chrome.runtime.id||message?.type!=="paperclip-budget")return;
    const symbol=id=>document.getElementById(id)?.textContent.trim().split(" ")[0];
    respond({pay:symbol("pay"),get:symbol("get"),amount:document.getElementById("amount")?.value.trim()});
  });
  window.addEventListener("message", event => {
    if (event.source !== window || event.origin !== location.origin ||
        event.data?.type !== "paperclip-dex-wallet-v1" || event.ports.length !== 1 ||
        !["/", "/dex/", "/dex/index.html"].includes(location.pathname)) return;
    const port=event.ports[0];
    const timer=setTimeout(()=>port.close(),5000);
    port.onmessage=async ({data:request})=>{
      port.onmessage=null;
      try {
        if (!["ping","offer","smart-buy","challenge","recipient"].includes(request?.type))return;
        const result=await chrome.runtime.sendMessage({type:"dex-review",documentKey,request});
        port.postMessage({ok:result?.ok===true,feeBasisPoints:result?.feeBasisPoints,nonce:result?.nonce,expires:result?.expires,
          version:request.type==="ping"?result?.version:undefined,role:result?.role,reason:result?.reason==="pending"?"pending":undefined});
      } catch {
        // A reload invalidates the document. Let the page time out.
      } finally {
        clearTimeout(timer);
        port.close();
      }
    };
  });
}

// Max is an isolated, user-initiated edit. The public message bridge above
// never accepts balance requests. Only the final pay field is shared with the DEX.
function installPayMax(){
  if(window!==top||location.origin!=="https://dex.paperclip-xbt.xyz"||
     !["/","/dex/","/dex/index.html"].includes(location.pathname))return;
  const byId=id=>document.getElementById(id);
  const input=byId("amount"),clear=byId("clear-amount"),box=input?.closest("#swap .box");
  if(!box||!box.contains(clear)||byId("max-amount"))return;
  const max=document.createElement("button"),note=document.createElement("small");
  max.type="button";
  max.id="max-amount";
  max.textContent="Max";
  max.title="Update your spendable amount after fees as you change coins or settings. Paperclip DEX sees each estimate. Edit the amount to stop.";
  max.setAttribute("aria-label","Max · "+max.title);
  max.style.cssText="font-size:12px;min-height:28px;padding:3px 11px;color:var(--rust);background:var(--tint);border:0;box-shadow:none";
  clear.style.marginLeft="auto";
  clear.after(max);
  note.id="max-status";
  note.setAttribute("role","status");
  note.style.cssText="display:block;font-size:12px;line-height:1.4;margin:6px 0 8px";
  note.hidden=true;
  box.append(note);
  let revision=0,estimate,writing=false,changing;
  const symbol=id=>byId(id)?.textContent.trim().split(" ")[0];
  function status(text="",warn=false){
    note.textContent=text;
    note.style.color=warn?"var(--rust)":"var(--muted)";
    note.hidden=!text;
  }
  const receipt=byId("receive"),targetField=byId("target");
  // A market change can preserve the budget and replace just the quote.
  // Size both rows from the visible values, including edits after Max.
  function fit(field,text){
    if(!field)return;
    const row=field.parentElement;
    row.style.flexWrap=text?"wrap":"";
    row.lastElementChild.style.marginLeft=text?"auto":"";
    field.style.flex=text?"1 1 "+Math.max(3,text.length)+"ch":"";
    field.style.maxWidth=text?"100%":"";
  }
  function layout(){
    fit(input,input.value);
    if(targetField&&!targetField.hidden)fit(targetField,targetField.value);
    else fit(receipt,receipt?.textContent.trim());
  }
  if(receipt)new MutationObserver(layout).observe(receipt,{childList:true,characterData:true,subtree:true});
  layout();
  function reset(){
    if(writing)return;
    estimate=undefined;
    changing=undefined;
    layout();
    revision++;
    status();
    max.disabled=false;
    max.textContent="Max";
    max.removeAttribute("aria-busy");
  }
  for(const id of ["amount","target"])byId(id)?.addEventListener("input",reset);
  byId("targetMode")?.addEventListener("click",reset);
  const strip=byId("routeStrip"),modal=byId("modal");
  const legs=()=>strip&&!strip.hidden?strip.querySelectorAll(".plan-bar > span").length:0;
  const automatic=()=>estimate&&!input.readOnly&&estimate.pay===symbol("pay")&&
    estimate.value===input.value&&!document.hidden&&box.isConnected;
  // Only trusted user changes can request a fresh estimate. A background
  // order book repaint may resize a split using the existing fee table.
  function selection(event){
    if(!event.isTrusted||!automatic())return;
    const target=event.target;
    const enter=event.type==="keydown";
    if(enter&&(event.key!=="Enter"||event.isComposing))return;
    const market=target.closest?.(enter?"#modal .choice-search":
      "#modal .choice-list .pick,#watchlist .quick,#rows tr,#leaders .leader,#flip,#modal .offer-sides button,.depth-line");
    const settings=target.closest?.(enter?".plan-options .premium-field":
      ".plan-options > .primary,.plan-options > .plan-link");
    const mode=!enter&&target.closest?.("#singleMode,#smartMode")?.getAttribute("aria-pressed")==="false";
    const offers=!enter&&target.closest?.("#routeStrip .plan-link,#modal .plan-remove");
    if(!market&&!settings&&!mode&&!offers)return;
    const basis=target.closest?.('.choice-list[aria-label="Price basis"]');
    const before=estimate;
    changing=before;
    // The DEX commits the pair, quote and applied settings synchronously.
    // Search Enter and premium Enter both trigger a nested button click.
    setTimeout(()=>{
      if(changing!==before)return;
      changing=undefined;
      if(estimate!==before)return;
      const newPay=before.pay!==symbol("pay");
      if(newPay){
        // select() clears the old unit. Never treat text in the new
        // currency as a Max request or follow a scripted coin change.
        if(!market||input.value||input.readOnly||document.hidden||!box.isConnected)return reset();
      }else if(!automatic())return reset();
      if(market&&!basis&&!newPay&&before.get===symbol("get"))return;
      if(settings&&modal?.open)return;
      if(offers&&modal?.open&&modal.querySelector(".plan-review")){
        // Removing a leg rebuilds the open review immediately. Recalculate
        // locally and retire that review only if its budget changed.
        if(before.amounts)fitRoute(before.amounts);
        if(input.value!==before.value){
          modal.close();
          byId("review")?.focus({preventScroll:true});
        }
        return;
      }
      calculate(false,true);
    },0);
  }
  document.addEventListener("click",selection,true);
  document.addEventListener("keydown",selection,true);
  byId("rate")?.addEventListener("change",event=>{
    if(event.isTrusted&&automatic())calculate(false,true);
  });
  function resize(){
    if(!estimate||changing===estimate)return;
    if(estimate.pay!==symbol("pay")||estimate.get!==symbol("get")||
       input.readOnly||estimate.value!==input.value)return reset();
    if(!automatic()||!estimate.amounts||modal?.open)return;
    const count=legs();
    if(count===estimate.legs)return;
    if(!count){estimate.legs=0;return}
    fitRoute(estimate.amounts);
  }
  const observe=new MutationObserver(resize);
  for(const id of ["pay","get","routeStrip"])if(byId(id))observe.observe(byId(id),{childList:true});
  modal?.addEventListener("close",resize);
  document.addEventListener("visibilitychange",resize);
  function edit(field,value){
    writing=true;
    try{
      field.value=value;
      field.dispatchEvent(new Event("input",{bubbles:true}));
    }finally{writing=false}
    layout();
  }
  function fitRoute(amounts,restore=""){
    const pay=symbol("pay"),get=symbol("get"),digits=pay==="XMR"?12:8;
    // Start at the single-lock budget so a narrower route can grow again.
    // Within this pass only decrease the budget, even if the split changes.
    let count=1;
    for(;;){
      const atoms=amounts[count-1];
      if(!atoms||atoms==="0"){
        // A smaller split or Single can become fundable on the next edit.
        estimate=restore?undefined:{pay,get,value:""};
        edit(input,restore);
        status("Max can’t cover this split. Try Single.",true);
        return false;
      }
      const s=atoms.padStart(digits+1,"0");
      edit(input,(s.slice(0,-digits)+"."+s.slice(-digits)).replace(/\.?0+$/,""));
      const needed=legs();
      if(needed<=count){
        estimate={pay,get,value:input.value,amounts,legs:needed};
        status("Estimated max · "+(pay==="ETH"||pay==="USDC"?"Gas reserved":"Network fees reserved"));
        return true;
      }
      count=needed;
    }
  }
  max.addEventListener("click",event=>{
    if(!event.isTrusted||document.hidden||max.disabled||!box.contains(max)||!max.getClientRects().length)return;
    const rect=max.getBoundingClientRect();
    if(rect.width>120||rect.height>64||rect.width<24||rect.height<20||
       !max.checkVisibility({opacityProperty:true,visibilityProperty:true})||
       !max.matches(":focus-visible")&&event.detail===0&&document.activeElement!==max||
       event.detail!==0&&document.elementFromPoint(event.clientX,event.clientY)!==max)return;
    calculate(event.detail===0&&document.activeElement===max);
  });
  async function calculate(keyboard,refresh=false){
    const pay=symbol("pay"),get=symbol("get"),ticket=++revision;
    // Don't leave a stale estimate available for review on failure.
    if(refresh)edit(input,"");
    const initial=input.value,target=byId("target")?.value;
    const pending={pay,get,value:initial};
    estimate=pending;
    const valid=()=>ticket===revision&&!document.hidden&&box.contains(max)&&box.isConnected&&
      pay===symbol("pay")&&get===symbol("get")&&input.value===initial&&byId("target")?.value===target;
    const retry="Couldn’t check the balance and fees. Try Max again.";
    // Disabling Max can drop keyboard focus. Respect navigation during the check.
    function restoreFocus(field){
      if(keyboard&&document.hasFocus()&&[document.body,max].includes(document.activeElement))
        field.focus({preventScroll:true});
    }
    max.disabled=true;
    max.setAttribute("aria-busy","true");
    max.textContent="•••";
    status("Checking balance and fees…");
    let timer;
    try{
      const result=await Promise.race([
        chrome.runtime.sendMessage({type:"dex-pay-max",pay,get}),
        new Promise(resolve=>{timer=setTimeout(()=>resolve(null),25000)})
      ]);
      if(!valid())return;
      if(!result?.amounts){
        const messages={
          locked:"Unlock Paperclip DEX Wallet, then choose Max.",
          connect:"Connect your "+(pay==="ETH"?"Ethereum":"Arc")+" wallet, then choose Max.",
          sync:"Sync XMR in Paperclip and wait for any XMR payments to finish.",
          empty:"No spendable "+pay+" after network fees.",
          reserved:pay+" is reserved. Check Swaps or wait for the next wallet check.",
          offers:"Refresh the DEX to check current Monero offer fees, then choose Max.",
          pair:"Max is unavailable for this pair."
        };
        // The user can switch back from an unavailable asset. Keep only
        // the intent, never an old balance, and stop on wallet lock.
        if(refresh&&result?.error!=="locked")estimate={pay,get,value:""};
        return status(messages[result?.error]||retry,true);
      }
      const wasTarget=input.readOnly;
      if(wasTarget){
        writing=true;
        try{byId("targetMode").click()}finally{writing=false}
      }
      if(input.readOnly)return status("Choose Set budget first.",true);
      if(fitRoute(result.amounts,initial))restoreFocus(input);
      else if(wasTarget){
        byId("targetMode").click();
        edit(targetField,target);
        status("Max can’t cover this split. Try Single.",true);
      }
    }catch{if(valid())status(retry,true)}
    finally{
      clearTimeout(timer);
      if(ticket===revision){
        max.disabled=false;
        max.textContent="Max";
        max.removeAttribute("aria-busy");
        if(estimate===pending&&changing!==pending){
          estimate=undefined;
          if(!valid())status();
        }
        restoreFocus(max);
      }
    }
  }
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",installPayMax,{once:true});
else installPayMax();
