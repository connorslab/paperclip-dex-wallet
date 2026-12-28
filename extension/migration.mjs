import {walletList, open, vaultTx, fingerprint, checkName, addressWindow, setupRecord} from "./vault.mjs";
import {exportJournal, readHistory, operatorOffers} from "./recovery.mjs";
import {historyKey,archivesFor,archivedRow} from "./migration-history.mjs";

const magic = new TextEncoder().encode("Paperclip wallet transfer v1\n");
const limit = 96 * 1024 * 1024;
const random = n => crypto.getRandomValues(new Uint8Array(n));
const hex = b => Array.from(b,x=>x.toString(16).padStart(2,"0")).join("");
const invalid = "The file or transfer code could not be verified.";
const busy = "Finish wallet actions and swaps, then lock the original wallet before transferring.";
const occupied = "This profile already contains wallet data. Use an empty profile.";
const pending = "A different transfer is unfinished. Reopen the original file.";
const check = (ok,text=invalid) => {if (!ok) throw new Error(text)};
const size = n => Number.isSafeInteger(n) && n >= 0;
const identical = (a,b) => JSON.stringify(a)===JSON.stringify(b);
function pack(value) {
  const bytes = new Uint8Array(value);
  let text = "";
  for (let i=0;i<bytes.length;i+=16384) text+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(text);
}
function unpack(text) {
  check(typeof text==="string");
  const s=atob(text), result=new Uint8Array(s.length);
  for(let i=0;i<s.length;i++)result[i]=s.charCodeAt(i);
  return result;
}
const codeKey = bytes => crypto.subtle.importKey("raw",bytes,"AES-GCM",false,["encrypt","decrypt"]);
async function sealTransfer(body) {
  const key=random(32), iv=random(12), bytes=new TextEncoder().encode(JSON.stringify(body));
  try {
    check(bytes.length+magic.length+28<=limit,"Transfer exceeds 96 MB. Keep the original profile.");
    const data=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:magic},await codeKey(key),bytes);
    return {file:new Blob([magic,iv,data],{type:"application/octet-stream"}),code:hex(key).match(/.{8}/g).join("-")};
  } finally {bytes.fill(0);key.fill(0)}
}
export async function decodeTransfer(file,code) {
  code=code.replace(/[\s-]/g,"").toLowerCase();
  check(/^[a-f0-9]{64}$/.test(code)&&file?.size>magic.length+28&&file.size<=limit);
  const data=new Uint8Array(await file.arrayBuffer());
  check(data.length===file.size&&magic.every((v,i)=>data[i]===v));
  const key=Uint8Array.from(code.match(/../g),v=>parseInt(v,16));
  let plain;
  try {
    const iv=data.subarray(magic.length,magic.length+12);
    plain=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv,additionalData:magic},
      await codeKey(key),data.subarray(magic.length+12)));
    const body=JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(plain));
    validateCatalog(body);
    return {body,digest:hex(new Uint8Array(await crypto.subtle.digest("SHA-256",data)))};
  } catch {throw Error(invalid)}
  finally {plain?.fill(0);key.fill(0)}
}

function validateCatalog({active,wallets,metadata}) {
  check(Array.isArray(wallets)&&wallets.length>0&&wallets.length<=256);
  const ids=new Set(), fps=new Set();
  for (const [index,item] of wallets.entries()) {
    const {id,name,fingerprint:fp,archives}=item;
    check(typeof id==="string"&&(index===0?id==="root":/^[a-f0-9]{32}$/.test(id))&&!ids.has(id));
    check(typeof name==="string"&&name.trim()===name&&Array.isArray(archives));
    checkName({wallets},name,id);
    check(/^[a-f0-9]{8}$/.test(fp)&&!fps.has(fp));
    ids.add(id);fps.add(fp);
  }
  check(ids.has(active)&&metadata&&Object.getPrototypeOf(metadata)===Object.prototype);
  check(identical(portable(metadata),metadata));
}

// Only allow address bookkeeping. Never copy remote endpoints, caches,
// setup drafts, unlock material, grants or pending funding instructions.
function portable(state) {
  const result={};
  for(const [k,v] of Object.entries(state)) {
    if (/^addresses-[a-f0-9]{8}-(BTC|XBT|LTC|XMR)(?:-|$)/.test(k)) {
      const suffix=k.split("-").slice(3).join("-");
      if(!suffix||suffix==="change")check(size(v)&&v<=addressWindow);
      else if(/^used-[a-f0-9]{40,100}$/.test(suffix))check(v===true);
      else if(/^label-[\w:.-]{1,160}$/.test(suffix))check(typeof v==="string"&&v.length<=256);
      else if(suffix==="last")check(v?.accepted===true&&/^[0-9a-f]{64}$/.test(v.txid)&&size(v.input),busy);
      else throw Error("An address record needs review. Keep the original profile.");
    } else if (/^xmr-last-[a-f0-9]{64}$/.test(k)) {
      check(v?.accepted===true&&/^[0-9a-f]{64}$/.test(v.txid)&&Object.keys(v).length===2,busy);
    } else if (/^xmr-index-[a-f0-9]{64}(-used)?$/.test(k)) {
      const ok=n=>size(n)&&n<2147483648;
      check(k.endsWith("-used")?Array.isArray(v)&&v.every(ok):ok(v));
    } else if(/^(sent|frozen)-(BTC|XBT|LTC)-[a-f0-9]{64}:\d+$/.test(k)){
      check(k.startsWith("sent-")?typeof v==="string"&&/^[a-f0-9]{64}$/.test(v):v===true);
    } else {
      check(!/^(addresses-|xmr-index-|xmr-last-|sent-|frozen-)/.test(k),"Unexpected address data. Keep the original profile.");
      continue;
    }
    result[k]=v;
  }
  return result;
}

async function idle(fn) {
  const reserve=(name,cb)=>navigator.locks.request(name,{ifAvailable:true},lock=>{
    check(lock,busy);return cb();
  });
  return reserve("paperclip-review",()=>reserve("paperclip-swap-attention",()=>reserve("paperclip-wallet-view",async()=>{
    const state=await chrome.storage.session.get(null);
    check(!state.swapUnlock&&!state.walletView&&!state.activeSwap&&!(state.pending?.expires>Date.now())&&
      !state.swapHold&&!state.swapIndicator?.active&&!state.swapIndicator?.checking&&
      !Object.keys(state.lockGrants??{}).length&&!Object.keys(state.depositBids??{}).length&&
      (!state.xmrSync||state.xmrSync.result||state.xmrSync.error),busy);
    const {held}=await navigator.locks.query();
    check(!held.some(({name})=>/^(addresses-|xmr-last-|paperclip-(swap-panel-|smart-decision|evm-|xmr-funding|journal-backup|swap-watch))/.test(name)),busy);
    check(!await setupRecord(),"Finish the saved wallet setup first.");
    const settings=await chrome.storage.local.get(null);
    check(!Object.keys(settings).some(k=>k.startsWith("deposit-")),busy);
    check(!settings.xmrAccount&&settings.xmrConfig?.mode!=="linked","Linked Monero accounts need separate recovery. Keep this profile.");
    return fn(settings);
  })));
}
function recordFor(id) {
  return vaultTx(false,({store,done})=>{
    const req=store.get(id);
    req.onsuccess=()=>done(req.result);
  });
}
async function finished(s) {
  const row=await archivedRow(s);
  const closed=["recovered","owner refunded","draft cancelled",row.asset+" received"].includes(row.stage);
  const unfunded=["awaiting maker","draft"].includes(row.stage)&&Number.isSafeInteger(row.expires)&&row.expires>0&&row.expires*1000<=Date.now()&&
    !row.settlementAccount&&!row.funding&&!row.makerLock&&!row.lock&&!s.pendingTx&&!s.disclosed&&!row.xmrTxid&&!s.settlement&&
    !s.funding&&!s.fundingProof&&!s.makerProof&&!s.btcLock&&!s.peerLock&&!s.chainTx?.lock&&!s.xmrEvm?.attempt;
  check((closed||unfunded)&&!s.transferPending&&!s.ownerPending&&!row.evmPending&&!row.noticePending&&
    !row.ownerPending&&row.receipt!=="Submission uncertain"&&row.receipt!=="Delivery uncertain",busy);
  if(row.settlementAccount)check(row.monero?row.evmComplete:!!row.withdrawal,busy);
  return row;
}
function parseRecord(item) {
  const {version,salt,iv,data,id}=item;
  return {version,salt:unpack(salt),iv:unpack(iv),data:unpack(data).buffer,...(id==="root"?{}:{slot:id})};
}
async function authenticate(record,pass,name) {
  try{return await open(record,pass)}
  catch{throw Error("Check the original wallet password for "+name+".")}
}

export async function exportWallets(expected,passwords) {
  return idle(async settings=>{
    const list=await walletList();
    check(identical(list,expected),busy);
    const wallets=[];
    for(const {id,name,fingerprint:prior} of list.wallets){
      const r=await recordFor(id);
      check(r&&(r.slot??"root")===id);
      const raw=await authenticate(r,passwords.get(id),name);
      try {
        const fp=await fingerprint(raw);
        check(!prior||prior===fp);
        const archives=await archivesFor(r.slot);
        const current=await exportJournal(raw,true,true);
        if(current)archives.push(new Uint8Array(await current.arrayBuffer()));
        let count=0;
        for(const data of archives)count+=(await readHistory(raw,new Blob([data]),finished)).length;
        wallets.push({id,name,fingerprint:fp,version:r.version,salt:pack(r.salt),iv:pack(r.iv),data:pack(r.data),archives:archives.map(pack),count});
      } finally {raw.fill(0)}
    }
    check(!settings.swapAttention||wallets.some(w=>w.count),busy);
    const body={wallets,active:list.active,metadata:portable(settings)};
    validateCatalog(body);
    check(identical(await walletList(),list)&&identical(portable(await chrome.storage.local.get(null)),body.metadata),busy);
    const result=await sealTransfer(body);
    check(identical((await decodeTransfer(result.file,result.code)).body,body));
    return {...result,wallets:wallets.map(({name,count})=>({name,count}))};
  });
}

// Reserve the empty vault before writing the companion storage area. Only
// the same file may resume. Activation is a single durable IndexedDB commit.
function stage(digest,body,records,commit=false){
  return vaultTx(true,({store,abort})=>{
    const keys=store.getAllKeys();
    keys.onsuccess=()=>{
      if(keys.result.some(k=>k!=="migration-pending"))return abort(occupied);
      const marker=store.get("migration-pending");
      marker.onsuccess=()=>{
        if(marker.result!==undefined&&marker.result!==digest)return abort(pending);
        if(!commit){store.put(digest,"migration-pending");return}
        if(marker.result!==digest)return abort(pending);
        const wallets=body.wallets.map(({id,name,fingerprint})=>({id,name,fingerprint}));
        for(const [i,item] of body.wallets.entries()){
          store.add(records[i],item.id);
          store.add(item.archives.map(unpack),historyKey(records[i].slot));
        }
        store.add({active:body.active,wallets},"wallets");
        store.delete("migration-pending");
      };
    };
  },true);
}

export async function importWallets(file,code,passwords) {
  const {body,digest}=await decodeTransfer(file,code);
  return idle(async settings=>{
    check(!await recordFor("root"),occupied);
    const existing=portable(settings);
    const marker=await recordFor("migration-pending");
    check(!marker||marker===digest,pending);
    check(!settings.swapAttention&&(!Object.keys(existing).length||
      marker===digest&&Object.keys(existing).every(k=>identical(existing[k],body.metadata[k]))),occupied);
    const records=[];
    for(const item of body.wallets){
      const r=parseRecord(item);
      const raw=await authenticate(r,passwords.get(item.id),item.name);
      try {
        check(await fingerprint(raw)===item.fingerprint);
        check(!(await operatorOffers(raw)).length,occupied);
        let count=0;
        for(const text of item.archives)count+=(await readHistory(raw,new Blob([unpack(text)]),finished)).length;
        check(count===item.count);
        records.push(r);
      } finally {raw.fill(0)}
    }
    await stage(digest,body,records);
    await chrome.storage.local.set({...body.metadata,autoRefresh:false,autoXmr:false});
    const read=await chrome.storage.local.get(Object.keys(body.metadata));
    check(Object.keys(body.metadata).every(k=>identical(read[k],body.metadata[k])));
    await stage(digest,body,records,true);
    const saved=await walletList();
    const failed="Wallet data saved. Keep both profiles and check each wallet before use.";
    check(saved.active===body.active&&saved.wallets.length===records.length,failed);
    for(const [i,item] of body.wallets.entries()){
      const r=await recordFor(item.id);
      const {id,name,fingerprint}=saved.wallets[i];
      check(id===item.id&&name===item.name&&fingerprint===item.fingerprint&&r?.version===item.version&&
        r.slot===records[i].slot&&pack(r.salt)===item.salt&&pack(r.iv)===item.iv&&pack(r.data)===item.data&&
        identical((await archivesFor(r.slot)).map(pack),item.archives),failed);
    }
    return body.wallets.map(({name,count})=>({name,count}));
  });
}
