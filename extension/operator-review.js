"use strict";
// Some browser profiles do not expose chrome.runtime to web pages.
// Limit responses to review status and a receiving-account proof nonce.
if (window === top && location.origin === "https://dex.paperclip-xbt.xyz") {
  const documentKey=crypto.randomUUID();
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
  max.title="Fill in your estimated spendable amount after fees. Paperclip DEX can see this amount.";
  max.setAttribute("aria-label","Max · "+max.title);
  max.style.cssText="font-size:12px;min-height:28px;padding:3px 11px;color:var(--rust);background:var(--tint);border:0;box-shadow:none";
  clear.style.marginLeft="auto";
  clear.after(max);
  note.id="max-status";
  note.setAttribute("role","status");
  note.style.cssText="display:block;font-size:12px;line-height:1.4;margin:6px 0 8px";
  note.hidden=true;
  box.append(note);
  let revision=0;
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
    layout();
    revision++;
    status();
    max.disabled=false;
    max.textContent="Max";
    max.removeAttribute("aria-busy");
  }
  for(const id of ["amount","target"])byId(id)?.addEventListener("input",reset);
  for(const id of ["targetMode","singleMode","smartMode","planSettings"])byId(id)?.addEventListener("click",reset);
  const pair=()=>symbol("pay")+"/"+symbol("get");
  let direction=pair();
  const observe=new MutationObserver(()=>{
    const next=pair();
    if(next!==direction){direction=next;reset()}
  });
  for(const id of ["pay","get"])observe.observe(byId(id),{childList:true});
  max.addEventListener("click",async event=>{
    if(!event.isTrusted||document.hidden||max.disabled||!box.contains(max)||!max.getClientRects().length)return;
    const rect=max.getBoundingClientRect();
    if(rect.width>120||rect.height>64||rect.width<24||rect.height<20||
       !max.checkVisibility({opacityProperty:true,visibilityProperty:true})||
       !max.matches(":focus-visible")&&event.detail===0&&document.activeElement!==max||
       event.detail!==0&&document.elementFromPoint(event.clientX,event.clientY)!==max)return;
    const pay=symbol("pay"),get=symbol("get"),ticket=++revision;
    const initial=input.value,target=byId("target")?.value;
    const valid=()=>ticket===revision&&!document.hidden&&box.contains(max)&&box.isConnected&&
      pay===symbol("pay")&&get===symbol("get")&&input.value===initial&&byId("target")?.value===target;
    const retry="Couldn’t check the balance and fees. Try Max again.";
    const keyboard=event.detail===0&&document.activeElement===max;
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
        return status(messages[result?.error]||retry,true);
      }
      const digits=pay==="XMR"?12:8;
      const format=n=>{
        const s=n.padStart(digits+1,"0");
        return (s.slice(0,-digits)+"."+s.slice(-digits)).replace(/\.?0+$/,"");
      };
      const wasTarget=input.readOnly;
      if(wasTarget)byId("targetMode").click();
      if(input.readOnly)return status("Choose Set budget first.",true);
      // The site computes the route synchronously. A split can require more
      // network fees. Only lower the estimate, even if the route changes.
      let count=1;
      for(;;){
        const atoms=result.amounts[count-1];
        if(!atoms||atoms==="0"){
          // Discard the trial budget if it required more locks than we can fund.
          if(wasTarget)byId("targetMode").click();
          const field=wasTarget?targetField:input;
          field.value=wasTarget?target:initial;
          field.dispatchEvent(new Event("input",{bubbles:true}));
          restoreFocus(max);
          return status("Max can’t cover this split. Try Single.",true);
        }
        input.value=format(atoms);
        input.dispatchEvent(new Event("input",{bubbles:true}));
        const strip=byId("routeStrip");
        const legs=strip&&!strip.hidden?strip.querySelectorAll(".plan-bar > span").length:0;
        if(legs<=count)break;
        count=legs;
      }
      status("Estimated max · "+(pay==="ETH"||pay==="USDC"?"Gas reserved":"Network fees reserved"));
      restoreFocus(input);
    }catch{if(valid())status(retry,true)}
    finally{
      clearTimeout(timer);
      if(ticket===revision){
        max.disabled=false;
        max.textContent="Max";
        max.removeAttribute("aria-busy");
        if(!valid())status();
        else restoreFocus(max);
      }
    }
  });
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",installPayMax,{once:true});
else installPayMax();
