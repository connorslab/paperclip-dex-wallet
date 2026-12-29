import {handle} from '../browser-net/index.mjs';
import {evm} from '../browser-relays/evm.mjs';
import {gasMarket} from '../operator-evm-gas.mjs';
import {nostr,listing} from '../browser-relays/relay.mjs';
import {witness} from './witness.mjs';
import {checkStorage,saveSnapshot} from './backup.mjs';
import {dleag} from '../xmr-dleag.mjs';
import {request} from '../browser-xmr/client.mjs';
import {withMonero,subaddressCount} from '../monero-keys.mjs';
import {storage,sessionRaw} from '../vault.mjs';
import {hex} from '../transaction.mjs';

const api=globalThis.browser??chrome;
const check=ok=>{if(!ok)throw Error("Wallet verification unavailable")};
const managedPage=api.runtime.getURL('browser-core/offscreen.html');
let running=0;
async function offscreen(message,progress,signal){
  // MV3 service workers lack dedicated workers. Only Chromium needs a local
  // offscreen document, which has no network bridge to the website.
  await navigator.locks.request('paperclip-xmr-engine',async()=>{
    if(!await api.offscreen.hasDocument())
      await api.offscreen.createDocument({url:managedPage,reasons:['WORKERS'],justification:'Run the wallet WASM worker during an approved Monero task.'});
    running++;
  });
  try{
    return await new Promise((resolve,reject)=>{
      const port=api.runtime.connect({name:'xmr-worker'});
      const stop=()=>{clearTimeout(timer);signal?.removeEventListener('abort',fail);port.disconnect()};
      function fail(){stop();reject(Error('Monero unavailable'))}
      const timer=setTimeout(fail,1200000);
      port.onDisconnect.addListener(fail);
      signal?.addEventListener('abort',fail,{once:true});
      port.onMessage.addListener(row=>{
        if(row.pulse)return;
        if(row.progress)return progress(row.progress);
        if(!row.result)return fail();
        stop();resolve(row.result);
      });
      if(signal?.aborted)return fail();
      port.postMessage(message);
    });
  }finally{
    await navigator.locks.request('paperclip-xmr-engine',async()=>{
      if(!--running&&await api.offscreen.hasDocument())await api.offscreen.closeDocument();
    }).catch(()=>{});
  }
}
async function scanKeys({scan,account}){
  const {walletView}=await api.storage.session.get('walletView');
  check(scan&&walletView?.ticket?.scan===scan&&walletView.account.monero.account===account);
  const raw=await sessionRaw(await storage());
  try{
    return await withMonero(raw,k=>{
      check(k.account===account);
      return {primary:k.primary,first:k.subaddress(1),count:subaddressCount,last:k.subaddress(subaddressCount),
        spend:hex(k.spend),view:hex(k.view),password:hex(k.password)};
    });
  }finally{raw.fill(0)}
}
async function monero(message,progress=()=>{},review,signal){
  const m={...message};
  if(m.type==='monero'){
    if(m.op==='seal-scan')return {scan:crypto.randomUUID()};
    if(m.op==='renew-scan'){
      const {walletView}=await api.storage.session.get('walletView');
      check(m.scan&&walletView?.ticket?.scan===m.scan&&walletView.account.monero.account===m.account);
      return {scan:crypto.randomUUID()};
    }
    if(m.op==='balance'&&!m.keys)m.keys=await scanKeys(m);
  }
  if(typeof Worker==='function')return request(m,progress,review,signal);
  check(!review&&m.op!=='prepare');
  return offscreen(m,progress,signal);
}
async function readiness({pay,get},progress){
  const coins=new Set([pay,get]);
  let reason='backup';
  // Check storage first. Independent chains can then verify in parallel.
  const verify=async (key,task)=>{
    progress?.(key,'checking');
    try{await task()}
    catch(error){progress?.(key,'failed');throw error}
    progress?.(key,'passed');
  };
  try{
    check(coins.size===2&&[...coins].every(c=>['BTC','LTC','XBT','ETH','USDC','XMR'].includes(c)));
    check(!(coins.has('ETH')&&coins.has('USDC')));
    await verify('backup',checkStorage);
    const checks=[];
    if(coins.has('XMR')){
      reason='xmr';
      const {xmrConfig,xmrAccount}=await api.storage.local.get(['xmrConfig','xmrAccount']);
      const server=xmrConfig?.mode??(xmrAccount?'linked':'default');
      if(server!=='default'){progress?.('monero','failed');return {ready:false,reason}}
      checks.push(verify('monero',async()=>{
        const head=await monero({type:'monero-settlement',op:'tip',server});
        check(head?.verified===true&&head.height-head.firstHeight===10);
      }));
    }
    reason='nodes';
    for(const [asset,type,chain] of [['ETH','eth-read',1],['USDC','arc-read',5042]]){
      if(coins.has(asset))checks.push(verify(asset,()=>gasMarket(chain,[0,1].map(source=>async(method,...params)=>
        (await evm({type,source,method,params})).result))));
    }
    if(coins.has('XBT')||coins.has('BTC'))checks.push(verify('tips',()=>witness({type:'tips'})));
    if(coins.has('LTC'))checks.push(verify('litecoin',async()=>check(await witness({type:'ltc-ready'})===true)));
    const results=await Promise.allSettled(checks);
    if(coins.has('XMR')&&results[0].status==='rejected')return {ready:false,reason:'xmr-nodes'};
    check(results.every(result=>result.status==='fulfilled'));
    return {ready:true};
  }catch{return {ready:false,reason}}
}
async function dispatch(m,progress){
  switch(m.type){
    case 'wallet-readiness':return readiness(m,typeof progress==='function'?progress:undefined);
    case 'monero':case 'monero-settlement':return monero(m,progress);
    case 'verify-dleag':case 'prove-dleag':return dleag(m);
    case 'arc-read':case 'eth-read':case 'evm-submit':return evm(m);
    case 'nostr-offer':return listing(m);
    case 'nostr-peer':return nostr(m);
    case 'prices':case 'wallet':case undefined:return handle(m);
    default:return witness(m);
  }
}
// Preserve the existing progress, cancellation and explicit relay protocol.
// A review only exists in the document that created the draft.
function stream(){
  const controller=new AbortController();
  function listeners(){
    const list=new Set();
    return {addListener:f=>list.add(f),removeListener:f=>list.delete(f),emit:v=>{for(const f of [...list])f(v)}};
  }
  const onMessage=listeners(),onDisconnect=listeners();
  let approve,started=false;
  const send=v=>{if(!controller.signal.aborted)onMessage.emit(v)};
  function disconnect(){controller.abort();approve?.(null);approve=null}
  function postMessage(m){
    check(!controller.signal.aborted&&m.type==='monero');
    if(started){
      check(approve&&m.op==='relay');
      const fn=approve;approve=null;fn(m);return;
    }
    started=true;
    const review=m.op==='prepare'?draft=>new Promise(resolve=>{
      approve=reply=>resolve(reply?.account===m.account?reply.txid:null);
      send(draft);
    }):null;
    monero(m,send,review,controller.signal).then(send,()=>{
      if(!controller.signal.aborted){disconnect();onDisconnect.emit()}
    });
  }
  return {onMessage,onDisconnect,postMessage,disconnect};
}
globalThis.paperclip=Object.freeze({dispatch,stream,saveSnapshot});
