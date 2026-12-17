import {request} from '../browser-xmr/client.mjs';
// Accept a background-owned channel only. There is no content script listener.
const api=globalThis.browser??chrome;
api.runtime.onConnect.addListener(port=>{
  if(port.name!=='xmr-worker'||port.sender?.id!==api.runtime.id||port.sender.tab||
     port.sender.url!==api.runtime.getURL('worker.js'))return;
  const abort=new AbortController();
  port.onDisconnect.addListener(()=>abort.abort());
  const send=row=>{if(!abort.signal.aborted)port.postMessage(row)};
  const accept=async msg=>{
    port.onMessage.removeListener(accept);
    const pulse=setInterval(()=>send({pulse:true}),15000);
    try{send({result:await request(msg,ev=>send({progress:ev}),null,abort.signal)})}
    catch{send({failed:true})}
    finally{clearInterval(pulse)}
  };
  port.onMessage.addListener(accept);
});
