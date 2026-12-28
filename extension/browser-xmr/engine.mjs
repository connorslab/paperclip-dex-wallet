// Worker-only. No filesystem wallet, nested workers, automatic relays or arbitrary RPC.
const monero = globalThis.PaperclipMonero;
import {check, servers, chainHead, transport, RESTORE} from "./network.mjs";
export {DAEMONS} from "./network.mjs";

const key=v=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
// Account zero includes the primary at index zero. Receive slots start at one.
const GAP=100,MAX_INDEX=50000;
function windowEnd(rows){
  check(rows.length>0&&rows.length<=MAX_INDEX+1);
  let highest=0;
  for(const [i,row] of rows.entries()){
    check(row.getIndex()===i&&row.getAccountIndex()===0);
    if(row.getIsUsed())highest=i;
  }
  return Math.max(rows.length-1,Math.min(MAX_INDEX,highest+GAP));
}
async function prepareWindow(w,keys,through){
  const count=keys.count??GAP;
  check(count===20||count===GAP);
  const rows=await w.getSubaddresses(0);
  through=Math.max(through,windowEnd(rows));
  for(let i=rows.length;i<=through;i++){
    const row=await w.createSubaddress(0);
    check(row.getIndex()===i&&row.getAccountIndex()===0);
  }
  check(await w.getAddress(0,1)===keys.first&&await w.getAddress(0,count)===keys.last);
  return through;
}
export async function create(keys,restoreHeight=RESTORE){
  check(/^4[1-9A-HJ-NP-Za-km-z]{94}$/.test(keys.primary)&&key(keys.view)&&
    (keys.spend===undefined||key(keys.spend))&&key(keys.password)&&
    Number.isSafeInteger(restoreHeight)&&restoreHeight>=0&&restoreHeight<1e7);
  const w=await monero.createWalletFull({networkType:"mainnet",proxyToWorker:false,
    primaryAddress:keys.primary,privateViewKey:keys.view,privateSpendKey:keys.spend,
    password:keys.password,restoreHeight,accountLookahead:1,subaddressLookahead:GAP+1});
  try{
    check(await w.getPrimaryAddress()===keys.primary&&await w.isViewOnly()===(keys.spend===undefined));
    return w;
  }catch(e){await w.close(false);throw e}
}

export function sameCheckpoint(previous,head,uri,revision,height,through,now=Date.now()){
  return !!previous&&!!revision&&previous.revision===revision&&previous.server===uri&&
    !!head.hash&&previous.hash===head.hash&&previous.height===head.height&&height===head.height&&
    previous.through===through&&Number.isSafeInteger(previous.at)&&now>=previous.at&&now-previous.at<300000;
}

export async function withWallet(keys,{server="default",restoreHeight=RESTORE,onProgress=()=>{},cache,balanceCheckpoint},fn){
  // One operation per dedicated worker. No retry once the caller can prepare or relay.
  for(const uri of servers(server)){
    let w,started=false;
    const http=transport(uri);
    globalThis.HttpClient=monero.HttpClient;
    monero.HttpClient.request=http.request;
    try{
      onProgress({progress:"node"});
      const head=await chainHead(uri),target=head.height;
      check(restoreHeight<target);
      onProgress({progress:"open",target});
      const listener=new monero.MoneroWalletListener();
      let last=0,reported=restoreHeight,pass;
      listener.onSyncProgress=async height=>{
        // Initial hash-chain verification may report height 1 even though
        // the wallet is scanning payments only from the restore height.
        if(Date.now()-last>400&&Number.isSafeInteger(height)&&height>reported){
          reported=height;
          last=Date.now();onProgress({progress:"scan",start:height,target,...pass});
        }
      };
      let through=keys.first===undefined?0:GAP;
      for(;;){
        w=await create(keys,restoreHeight);
        if(cache)w=await cache.restore(w,monero);
        check(await w.getPrimaryAddress()===keys.primary);
        if(through)through=await prepareWindow(w,keys,through);
        await w.setDaemonConnection(uri,false);
        const localHeight=await w.getHeight();
        if(sameCheckpoint(balanceCheckpoint,head,uri,cache?.revision,localHeight,through)){
          onProgress({progress:"verify",target});
          // Only automatic balance requests supply this checkpoint. Still
          // read the live transaction pool and keep the original scan time.
          return await fn(w,monero,uri,balanceCheckpoint);
        }
        const start=Math.max(localHeight,restoreHeight);
        check(Number.isSafeInteger(start));
        reported=start;
        pass={origin:start,since:Date.now(),extended:!!pass};
        onProgress({progress:"scan",start,target,...pass});
        await w.sync(listener,start);
        const height=await w.getHeight();
        check(Number.isSafeInteger(height)&&height>=target&&await w.isSynced()&&
          Math.abs(height-await w.getDaemonHeight())<=2);
        if(!through)break;
        const rows=await w.getSubaddresses(0),next=windowEnd(rows);
        check(rows.length>through);
        if(next===through)break;
        // Newly visible payments can precede the payment that exposed them.
        // Reopen the pre-scan checkpoint and replay only the unsaved blocks.
        // Never clear an established wallet's outgoing or pending history.
        through=next;
        await w.close(false);
        w=undefined;
      }
      onProgress({progress:"verify",target});
      if(cache)await cache.save(w);
      const relay=w.relayTx.bind(w);
      w.relayTx=async tx=>{
        const id=await http.relay(()=>relay(tx));
        if(cache)try{await cache.save(w)}catch{/* Relay has already succeeded. */}
        return id;
      };
      started=true;
      const checkpoint=cache?.revision&&head.hash&&await w.getHeight()===target?
        {...head,server:uri,revision:cache.revision,through,at:Date.now()}:undefined;
      return await fn(w,monero,uri,checkpoint);
    }catch{
      if(started)throw Error("Wallet operation failed");
    }finally{
      try{if(w)await w.close(false)}catch{/* The dedicated worker is discarded. */}
      finally{monero.HttpClient.request=async()=>{throw Error("Closed")}}
    }
  }
  throw Error("Monero sync unavailable");
}
