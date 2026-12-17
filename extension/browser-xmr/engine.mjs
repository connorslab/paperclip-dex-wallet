// Worker-only. No filesystem wallet, nested workers, automatic relays or arbitrary RPC.
import monero from "./monero.mjs";
import {check, servers, tip, transport, RESTORE} from "./network.mjs";
export {DAEMONS} from "./network.mjs";

const key=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
export async function create(keys,restoreHeight=RESTORE){
  check(/^4[1-9A-HJ-NP-Za-km-z]{94}$/.test(keys.primary)&&key(keys.view)&&
    (keys.spend===undefined||key(keys.spend))&&key(keys.password)&&
    Number.isSafeInteger(restoreHeight)&&restoreHeight>=0&&restoreHeight<1e7);
  const w=await monero.createWalletFull({networkType:"mainnet",proxyToWorker:false,
    primaryAddress:keys.primary,privateViewKey:keys.view,privateSpendKey:keys.spend,
    password:keys.password,restoreHeight,accountLookahead:1,subaddressLookahead:101});
  try{
    check(await w.getPrimaryAddress()===keys.primary&&await w.isViewOnly()===(keys.spend===undefined));
    return w;
  }catch(e){await w.close(false);throw e}
}

export async function withWallet(keys,{server="default",restoreHeight=RESTORE,onProgress=()=>{},cache},fn){
  // One operation per dedicated worker. No retry once the caller can prepare or relay.
  for(const uri of servers(server)){
    let w,started=false;
    const http=transport(uri);
    globalThis.HttpClient=monero.HttpClient;
    monero.HttpClient.request=http.request;
    try{
      onProgress({progress:"node"});
      const target=await tip(uri);
      check(restoreHeight<target);
      onProgress({progress:"open",target});
      w=await create(keys,restoreHeight);
      if(cache)w=await cache.restore(w,monero);
      check(await w.getPrimaryAddress()===keys.primary);
      if(keys.first!==undefined){
        check([20,100].includes(keys.count??100));
        const count=keys.count??100;
        let subs=await w.getSubaddresses(0);
        for(let i=subs.length;i<=count;i++)await w.createSubaddress(0);
        check(await w.getAddress(0,1)===keys.first&&await w.getAddress(0,count)===keys.last);
      }
      await w.setDaemonConnection(uri,false);
      const listener=new monero.MoneroWalletListener();
      let last=0;
      listener.onSyncProgress=async height=>{
        if(Date.now()-last>400&&Number.isSafeInteger(height)){
          last=Date.now();onProgress({progress:"scan",start:height,target});
        }
      };
      onProgress({progress:"scan",start:Math.max(await w.getHeight(),restoreHeight),target});
      await w.sync(listener);
      onProgress({progress:"verify",target});
      const height=await w.getHeight();
      check(Number.isSafeInteger(height)&&height>=target&&await w.isSynced()&&
        Math.abs(height-await w.getDaemonHeight())<=2);
      if(cache)await cache.save(w);
      const relay=w.relayTx.bind(w);
      w.relayTx=async tx=>{
        const id=await http.relay(()=>relay(tx));
        if(cache)try{await cache.save(w)}catch{/* Relay has already succeeded. */}
        return id;
      };
      started=true;
      return await fn(w,monero,uri);
    }catch{
      if(started)throw Error("Wallet operation failed");
    }finally{
      try{if(w)await w.close(false)}catch{/* The dedicated worker is discarded. */}
      finally{monero.HttpClient.request=async()=>{throw Error("Closed")}}
    }
  }
  throw Error("Monero sync unavailable");
}
