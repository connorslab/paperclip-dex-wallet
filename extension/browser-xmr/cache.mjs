// Persist only the encrypted scan cache for the owner. Recreate keys from
// the vault for each operation. Joint wallets never use this cache.
const enc=new TextEncoder();
async function store(account,value){
  const db=await new Promise((resolve,reject)=>{
    const req=indexedDB.open("paperclip-xmr-cache",1);
    req.onupgradeneeded=()=>req.result.createObjectStore("scan");
    req.onsuccess=()=>resolve(req.result);
    req.onerror=()=>reject(req.error);
  });
  try{
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction("scan",value?"readwrite":"readonly"),s=tx.objectStore("scan");
      const req=value?s.put(value,account):s.get(account);
      tx.oncomplete=()=>resolve(req.result);
      tx.onabort=()=>reject(tx.error);
    });
  }finally{db.close()}
}
export function cacheFor(account,password){
  // Each successful write has a fresh IV. Use it locally to invalidate
  // the display shortcut if a send or swap has changed this wallet.
  let revision;
  const additionalData=enc.encode("Paperclip/XMR/scan/v1/"+account);
  async function key(){
    const base=await crypto.subtle.importKey("raw",enc.encode(password),"HKDF",false,["deriveKey"]);
    return crypto.subtle.deriveKey({name:"HKDF",hash:"SHA-256",salt:additionalData,info:enc.encode("cache")},
      base,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  }
  return {
    get revision(){return revision},
    async restore(w,m){
      revision=undefined;
      let keysData,cacheData,restored;
      try{
        const record=await store(account);
        if(!record)return w;
        const raw=await crypto.subtle.decrypt({name:"AES-GCM",iv:record.iv,additionalData},await key(),record.data);
        cacheData=new Uint8Array(raw);
        const [keys,empty]=await w.getData();
        keysData=keys; empty.fill(0);
        restored=await m.openWalletFull({networkType:"mainnet",password,keysData,cacheData,proxyToWorker:false});
        const height=await restored.getHeight();
        if(!Number.isSafeInteger(height)||height<0||height>=1e7||
           await restored.getPrimaryAddress()!==await w.getPrimaryAddress()||
           await restored.isViewOnly()!==await w.isViewOnly())throw Error("Invalid scan checkpoint");
        await w.close(false);
        revision=Array.from(record.iv).join(".");
        return restored;
      }catch{
        try{await restored?.close(false)}catch{/* Discard an unusable checkpoint. */}
        return w;
      }
      finally{keysData?.fill(0);cacheData?.fill(0)}
    },
    async save(w){
      revision=undefined;
      let data;
      try{
        const [keys,cache]=await w.getData();
        keys.fill(0);data=cache;
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const sealed=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData},await key(),data);
        await store(account,{iv,data:sealed});
        revision=Array.from(iv).join(".");
      }catch{/* Storage quota does not invalidate a completed scan. */}
      finally{data?.fill(0)}
    }
  };
}
