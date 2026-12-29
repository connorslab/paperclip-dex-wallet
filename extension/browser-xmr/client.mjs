// Use only in a trusted, non-web-accessible extension document.
// This accepts a vault entropy buffer locally. Only derived XMR keys go to the worker.
export async function managed(raw,server,account){
  const {withMonero,subaddressCount}=await import("../monero-keys.mjs");
  const {hex}=await import("../transaction.mjs");
  return withMonero(raw,k=>{
    if(k.account!==account)throw Error("Account changed");
    return {server,keys:{primary:k.primary,first:k.subaddress(1),count:subaddressCount,
      last:k.subaddress(subaddressCount),spend:hex(k.spend),view:hex(k.view),password:hex(k.password)}};
  });
}

// Port adapter for the existing exchange(port, msg, onProgress) calling convention.
// There is no window, runtime, externally connectable, or page message listener.
export function connect(){
  const event=()=>{
    const listeners=new Set();
    return {addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn),
      emit:data=>[...listeners].forEach(fn=>fn(data))};
  };
  const onMessage=event(),onDisconnect=event(),control=new AbortController();
  let pending,started=false,closed=false;
  function disconnect(){
    if(closed)return;
    closed=true;control.abort();pending=null;onDisconnect.emit();
  }
  function postMessage(message){
    if(closed)throw Error("Port closed");
    if(started){
      const expected=pending;
      pending=null;
      if(!expected||message.type!=="monero"||message.op!=="relay"||
        message.account!==expected.account||message.txid!==expected.txid||
        Object.keys(message).length!==4){disconnect();return}
      expected.resolve(message.txid);
      return;
    }
    started=true;
    const msg=structuredClone(message);
    const report=data=>{if(!closed)onMessage.emit(data)};
    const review=draft=>new Promise(resolve=>{
      pending={account:msg.account,txid:draft.txid,resolve};
      report(draft);
    });
    request(msg,msg.progress===true?report:undefined,review,control.signal)
      .then(report,()=>report({error:"wallet"})).finally(disconnect);
  }
  return {postMessage,disconnect,onMessage,onDisconnect};
}

export async function request(message,onProgress=()=>{},onReview,signal){
  if(!/^(chrome|moz)-extension:$/.test(location.protocol))throw Error("Extension context required");
  signal?.throwIfAborted();
  // Public chain checks do not touch a wallet or its encrypted cache. Keep
  // them serialized separately so a balance scan cannot stall a bid.
  const publicRead=message.type==="monero-settlement"&&["tip","status"].includes(message.op)||
    message.type==="monero"&&message.op==="test";
  return navigator.locks.request(publicRead?"browser-xmr-rpc":"browser-xmr",signal?{signal}:{},()=>new Promise((resolve,reject)=>{
    const worker=new Worker((globalThis.browser??chrome).runtime.getURL("browser-xmr/worker.js"));
    let done=false,reviewing=false;
    const timer=setTimeout(fail,20*60*1000);
    function finish(){
      done=true;clearTimeout(timer);signal?.removeEventListener("abort",fail);worker.terminate();
    }
    function fail(){finish();reject(Error("Monero operation unavailable"))}
    signal?.addEventListener("abort",fail,{once:true});
    worker.onerror=event=>{event.preventDefault();fail()};
    worker.onmessageerror=fail;
    worker.onmessage=async ({data})=>{
      try{
        if(data.failed)return fail();
        if(data.progress)return onProgress(data.progress);
        if(data.draft){
          if(reviewing||message.type!=="monero"||message.op!=="prepare"||!onReview)return fail();
          reviewing=true;
          const {txid,amount,to,fee,expires}=data.draft;
          if(to!==message.to||(message.amount==="max"?!/^[1-9]\d{0,19}$/.test(amount):amount!==message.amount)||!/^[0-9a-f]{64}$/.test(txid)||
             !/^[1-9]\d*$/.test(fee)||!Number.isSafeInteger(expires)||Date.now()>=expires)return fail();
          const approved=await onReview(Object.freeze({...data.draft}));
          if(done||approved!==txid||Date.now()>=expires)return fail();
          worker.postMessage({type:"monero",op:"relay",account:message.account,txid});
          return;
        }
        if(!data.result)return fail();
        finish();resolve(data.result);
      }catch{fail()}
    };
    try{worker.postMessage(message)}catch{fail()}
  }));
}
