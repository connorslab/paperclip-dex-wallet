// One trusted extension caller per dedicated worker. No page/runtime message listener.
self.onmessage=async ({data})=>{
  self.onmessage=null;
  const progress=event=>postMessage({progress:event});
  function review(draft){
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error()),50000);
      self.onmessage=event=>{clearTimeout(timer);self.onmessage=null;resolve(event.data)};
      postMessage({draft});
    });
  }
  try{
    if(!(data?.type==="monero-settlement"&&["tip","status"].includes(data.op)||
         data?.type==="monero"&&data.op==="test"))importScripts("monero.js");
    const result=data?.type==="monero-settlement"
      ?await (await import("../browser-joint/settlement.mjs")).settlement(data)
      :await (await import("./wallet.mjs")).walletRequest(data,progress,review);
    postMessage({result});
  }catch{postMessage({failed:true})}
  finally{self.close()}
};
