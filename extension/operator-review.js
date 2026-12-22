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
          role:result?.role,reason:result?.reason==="pending"?"pending":undefined});
      } catch {
        // A reload invalidates the document. Let the page time out.
      } finally {
        clearTimeout(timer);
        port.close();
      }
    };
  });
}
