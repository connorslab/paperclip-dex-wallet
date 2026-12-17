import {check,hash} from "./evidence.mjs";

export const hex=data=>Array.from(data,x=>x.toString(16).padStart(2,"0")).join("");
export const bytes=text=>Uint8Array.from(text.match(/../g),p=>parseInt(p,16));
const utf=text=>new TextEncoder().encode(text);

function encode(data){
  let binary="";
  for(let i=0;i<data.length;i+=8192)binary+=String.fromCharCode(...data.subarray(i,i+8192));
  return btoa(binary);
}

// Recover the same key after restarting the worker. Bind every term, except
// server selection, to the authenticated ciphertext. Use a fresh IV per draft.
export async function protect(m,txid,metadata){
  const locking=!!m.keys;
  const terms=locking
    ? ["lock",m.account,m.keys.primary,m.keys.first,m.keys.last,m.keys.count,m.feeAddress]
    : ["sweep",m.lockTxid,m.firstHeight,m.minConfirmations,m.destination];
  const context=utf(JSON.stringify(["Paperclip/XMR/browser-draft/v1",...terms,m.address,m.amount,hash(txid)]));
  const secret=bytes(locking?m.keys.password+m.keys.spend+m.keys.view:m.spendKey+m.viewKey);
  let clear;
  try{
    const material=await crypto.subtle.importKey("raw",secret,"HKDF",false,["deriveKey"]);
    const key=await crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:bytes(txid),info:context},
      material,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
    if(metadata!==undefined){
      check(typeof metadata==="string"&&metadata.length>0&&metadata.length<=524288&&
        metadata.length%2===0&&/^[a-f0-9]+$/.test(metadata));
      const iv=crypto.getRandomValues(new Uint8Array(12));
      clear=bytes(metadata);
      const ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:context},key,clear);
      const out=new Uint8Array(12+ciphertext.byteLength);
      out.set(iv);out.set(new Uint8Array(ciphertext),12);
      return encode(out);
    }
    const payload=Uint8Array.from(atob(m.sealed),x=>x.charCodeAt(0));
    check(payload.length>28&&payload.length<=262144+28&&encode(payload)===m.sealed);
    clear=new Uint8Array(await crypto.subtle.decrypt({
      name:"AES-GCM",iv:payload.subarray(0,12),additionalData:context
    },key,payload.subarray(12)));
    return hex(clear);
  }finally{secret.fill(0);clear?.fill(0)}
}
