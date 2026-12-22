"use strict";
// Shared by the operator worker and its trusted review tab. No free-form text.
const dexOrigins=["https://dex.paperclip-xbt.xyz"];
globalThis.recipientMessage=function({address,asset,id,expires,nonce,origin=dexOrigins[0],role="receive",ids}){
  if(!["pay","receive"].includes(role))throw Error();
  if(!dexOrigins.includes(origin))throw Error();
  if(!["ETH","USDC"].includes(asset)||!/^0x[0-9a-f]{40}$/.test(address)||
      /^0x0{40}$/.test(address)||(id!==null&&!/^[0-9a-f]{56}$/.test(id))||
      !/^[0-9a-f-]{36}$/.test(nonce)||!Number.isSafeInteger(expires))throw Error();
  if(ids!==undefined&&(!Array.isArray(ids)||ids.length<2||ids.length>15||
     ids.some(x=>typeof x!=="string"||!/^[a-f0-9]{56}$/.test(x))||!ids.includes(id)||
     new Set(ids).size!==ids.length))throw Error();
  return ["Paperclip DEX | "+origin+"/dex/",
    "Verify my "+(role==="pay"?"paying":"receiving")+" account only. No bid, payment or allowance.",
    asset==="ETH"?"ETH on Ethereum (1)":"Native USDC on Arc (5042)",
    "Account "+address,ids?"Smart Buy offers "+ids.join(", "):"Offer "+(id??"none"),
    "Expires "+new Date(expires).toISOString(),"Challenge "+nonce].join("\n");
};
