import {
  entropyToMnemonic,
  mnemonicToEntropy,
  mnemonicToSeedWebcrypto,
  HDKey,
  wordlist,
} from "./crypto-lib.js";

export const minPasswordLength = 12;
const iterations = 1200000;
const encode = (value) => new TextEncoder().encode(value);
const context = (version) => encode("Paperclip DEX | BIP39 English | 256 bits | v" + version);
const random = (length) => crypto.getRandomValues(new Uint8Array(length));
export const generate = () => random(32);
export const words = (raw) => entropyToMnemonic(raw, wordlist).split(" ");
export const recover = (entries) => {
  if (entries.length !== 24) throw Error("Expected 24 words");
  return mnemonicToEntropy(entries.join(" "), wordlist);
};
export const knownWord = (word) => wordlist.includes(word);

async function withRoot(raw, use) {
  const seed = await mnemonicToSeedWebcrypto(words(raw).join(" "));
  try {
    const root = HDKey.fromMasterSeed(seed);
    try {
      return await use(root);
    } finally {
      root.wipePrivateData();
    }
  } finally {
    seed.fill(0);
  }
}

const id = (root) => root.fingerprint.toString(16).padStart(8, "0");
// New wallets use Shrike's single-signature native SegWit account for XBT.
// Never reuse the same key on both chains or change a preview wallet's paths.
const legacy = new WeakSet();
export function accountPaths(version) {
  if (version !== 1 && version !== 2) throw Error("Unknown wallet layout");
  return {
    BTC: version === 1 ? "m/84'/0'/0'" : "m/84'/0'/1'",
    XBT: version === 1 ? "m/84'/0'/1'" : "m/84'/0'/0'",
    LTC: "m/84'/2'/0'",
  };
}
export const layout = (raw) => legacy.has(raw) ? 1 : 2;
export const fingerprint = (raw) => withRoot(raw, id);

// Preserve the original index-zero watch interface for swap recovery.
export const watch = (raw) => withRoot(raw, async (root) => {
  const accounts = accountPaths(layout(raw));
  const scripts = {};
  for (const [coin, path] of Object.entries(accounts)) {
    const account = root.derive(path);
    scripts[coin] = [];
    try {
      for (const branch of [0, 1]) {
        const key = account.derive("m/" + branch + "/0");
        try {
          const program = new Uint8Array([0, 20, ...key.identifier]);
          const hash = await crypto.subtle.digest("SHA-256", program);
          scripts[coin].push(Array.from(new Uint8Array(hash).reverse(), (v) => v.toString(16).padStart(2, "0")).join(""));
        } finally {
          key.wipePrivateData();
        }
      }
    } finally {
      account.wipePrivateData();
    }
  }
  return { fingerprint: id(root), scripts };
});

// Restrict spending and change to the scripts tracked by the portfolio.
export function withFundingAccount(entropy, coin, fn) {
  if (!["BTC","XBT"].includes(coin)) throw Error("Unsupported funding account");
  return withAddressKey(entropy, coin, 0, 0, fn);
}

export const addressWindow = 20;
export function withAddressKey(entropy,coin,branch,index,fn) {
  if (!["BTC","XBT","LTC"].includes(coin) || ![0,1].includes(branch) ||
      !Number.isInteger(index) || index<0 || index>=addressWindow) throw Error("Invalid address");
  return withRoot(entropy, async root => {
    const accounts = accountPaths(layout(entropy));
    const spend = root.derive(accounts[coin] + "/" + branch + "/" + index);
    const change = root.derive(accounts[coin] + "/1/0");
    const secret = spend.privateKey.slice();
    try {
      return await fn(secret, change.publicKey.slice());
    } finally {
      secret.fill(0);
      spend.wipePrivateData();
      change.wipePrivateData();
    }
  });
}

export function publicAccounts(raw) {
  return withRoot(raw, root => {
    const result = {};
    for(const [coin,path] of Object.entries(accountPaths(layout(raw)))){
      const account=root.derive(path);
      try {
        result[coin]=[0,1].map(branch=>{
          const parent=account.derive("m/"+branch);
          try{
            return Array.from({length:addressWindow},(_,index)=>{
              const child=parent.derive("m/"+index);
              try{return {path:path+"/"+branch+"/"+index,branch,index,program:child.identifier.slice()}}
              finally{child.wipePrivateData()}
            });
          }finally{parent.wipePrivateData()}
        });
      }finally{account.wipePrivateData()}
    }
    return result;
  });
}

async function keyFor(password, salt) {
  const bytes = encode(password);
  try {
    const base = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, [
      "deriveKey",
    ]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", iterations, salt },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    bytes.fill(0);
  }
}

export async function seal(raw, password, version = layout(raw)) {
  accountPaths(version);
  if (raw.length !== 32 || password.trim().length < minPasswordLength)
    throw Error("Invalid input");
  const salt = random(32),
    iv = random(12);
  const key = await keyFor(password, salt);
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: context(version) },
    key,
    raw,
  );
  return { version, salt, iv, data };
}

export async function open(record, password) {
  if (
    ![1, 2].includes(record?.version) ||
    record.salt?.length !== 32 ||
    record.iv?.length !== 12 ||
    record.data?.byteLength !== 48
  )
    throw Error("Invalid vault");
  const key = await keyFor(password, record.salt);
  const raw = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: record.iv, additionalData: context(record.version) },
    key,
    record.data,
  );
  const entropy = new Uint8Array(raw);
  if (record.version === 1) legacy.add(entropy);
  return entropy;
}

// Atomic add protects an existing vault even if two onboarding tabs race.
function walletRecord(record, expected) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("paperclip-vault", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("wallet");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("wallet", record ? "readwrite" : "readonly");
      const store = tx.objectStore("wallet");
      const op = store.get("root");
      if(record&&!expected)op.onsuccess=()=>{
        const draft=store.get("setup");
        draft.onsuccess=()=>{
          if(draft.result||op.result)return tx.abort();
          store.add(record,"root");
        };
      };
      if(expected)op.onsuccess=()=>{
        // Compare and replace in one transaction, including session revocation.
        if(!op.result||binding(op.result)!==expected)return tx.abort();
        store.put(record,"root");
        store.delete("session-wrap");
      };
      tx.oncomplete = () => {
        db.close();
        resolve(op.result);
      };
      tx.onabort = () => {
        db.close();
        reject(tx.error);
      };
    };
  });
}


export const storage=record=>walletRecord(record);

// Only encrypted vault records enter setup storage. Never expose an
// unfinished wallet through storage(), even after a browser restart.
export function setupRecord(action="read",record){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open("paperclip-vault",1);
    request.onupgradeneeded=()=>request.result.createObjectStore("wallet");
    request.onerror=()=>reject(request.error);
    request.onsuccess=()=>{
      const db=request.result;
      const tx=db.transaction("wallet",action==="read"?"readonly":"readwrite",{durability:"strict"});
      const store=tx.objectStore("wallet"),root=store.get("root"),draft=store.get("setup");
      tx.onabort=()=>{db.close();reject(Error("Setup changed"))};
      tx.oncomplete=()=>{db.close();resolve(draft.result)};
      draft.onsuccess=()=>{
        if(root.result)return tx.abort();
        if(action==="read")return;
        if(record?.version!==2||record.data?.byteLength!==48)return tx.abort();
        if(action==="begin"){
          store.add(record,"setup");
          return;
        }
        if(!draft.result||binding(draft.result)!==binding(record))return tx.abort();
        if(action==="finish")store.add(draft.result,"root");
        else if(action!=="discard")return tx.abort();
        store.delete("setup");
      };
    };
  });
}

export async function changePassword(record,oldPass,newPass,live){
  if(oldPass===newPass||newPass.trim().length<minPasswordLength||newPass.length>256)
    throw Error("Invalid password");
  const raw=await open(record,oldPass).catch(()=>{throw Error("Current password")});
  let next,check;
  try{
    next=await seal(raw,newPass,record.version);
    check=await open(next,newPass);
    if(!raw.every((v,i)=>v===check[i]))throw Error("Verification failed");
  }finally{
    raw.fill(0);
    check?.fill(0);
  }
  return locked(async()=>{
    const state=await chrome.storage.session.get(sessionFields);
    if(state.swapUnlock?.id!==binding(record)||!await sessionDeadline(state))
      throw Error("Wallet locked");
    const {lockGrants={},depositBids={},swapHold,xmrSync,swapIndicator}=state;
    if(swapIndicator?.active||swapHold?.until>Date.now()||
        [...Object.values(lockGrants),...Object.values(depositBids)].some(g=>g.until>Date.now()))
      throw Error("Active swap");
    // The scan worker times out after 605 seconds. Allow its final update.
    if(xmrSync&&!xmrSync.result&&!xmrSync.error&&Date.now()-xmrSync.at<660000)
      throw Error("Active scan");
    if(!live())throw Error("Cancelled");
    await walletRecord(next,binding(record));
    await chrome.storage.session.remove(sessionFields).catch(()=>{});
  });
}

// The wrapping key alone cannot open the vault. The only copy of the
// ciphertext it opens lives in extension-only, memory-backed session storage.
// Never store the password or a password-derived key here.
const lifetime=20*60*1000;
const locked=fn=>navigator.locks.request("paperclip-wallet-view",fn);
const binding=r=>[r.version,...r.salt,...r.iv,...new Uint8Array(r.data)].join(".");
function wrappingKey(key,name="session-wrap"){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open("paperclip-vault",1);
    req.onerror=()=>reject(req.error);
    req.onsuccess=()=>{
      const db=req.result,tx=db.transaction("wallet",key?"readwrite":"readonly");
      const store=tx.objectStore("wallet");
      const op=key?store.put(key,name):store.get(name);
      tx.oncomplete=()=>{db.close();resolve(op.result)};
      tx.onabort=()=>{db.close();reject(tx.error)};
    };
  });
}
export const sessionFields=["viewUntil","walletView","swapUnlock","lockGrants","swapHold","xmrSync","walletPortfolio","depositBids","returnChecks","swapIndicator"];
export const lockWallet=()=>locked(()=>chrome.storage.session.remove(sessionFields));
// Called only under paperclip-wallet-view. Alarms can run late after sleep.
// A hold belongs to this unlock, never a replacement login or recovered file.
export async function sessionDeadline(state){
  const {swapUnlock:v,viewUntil:t,swapHold:h}=state;
  const now=Date.now();
  if(!v||!Number.isSafeInteger(t)||t>now+lifetime)return 0;
  if(t>now)return t;
  if(!h||h.id!==v.id||h.iv!==String(v.iv)||!Number.isSafeInteger(h.until)||h.until<=now)return 0;
  const viewUntil=Math.min(h.until,now+lifetime);
  await chrome.storage.session.set({viewUntil});
  return viewUntil;
}
async function current(record){
  const state=await chrome.storage.session.get(sessionFields);
  const v=state.swapUnlock;
  if(!v)return;
  // A stale popup cannot end a newer login after a password change.
  if(v.id!==binding(record))return;
  if(!await sessionDeadline(state)){
    await chrome.storage.session.remove(sessionFields);
    return;
  }
  return v;
}
export const unlocked=record=>locked(async()=>!!await current(record));
export async function remember(record,raw,live,view){
  // A login from swap review must also support dashboard reads and XMR sync.
  if(view&&!view.scanId)view={...view,scanId:crypto.randomUUID()};
  const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  const id=binding(record),iv=random(12);
  const bytes=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encode(id)},key,raw);
  return locked(async()=>{
    if(!live()||binding(await storage())!==id)throw Error("Unlock cancelled");
    await wrappingKey(key);
    if(!live())throw Error("Unlock cancelled");
    const viewUntil=Date.now()+lifetime;
    await chrome.storage.session.remove(["lockGrants","swapHold","xmrSync","walletPortfolio","depositBids","returnChecks","swapIndicator"]);
    await chrome.storage.session.set({swapUnlock:{id,manualUntil:viewUntil,iv:[...iv],data:[...new Uint8Array(bytes)]},
      viewUntil,...(view?{walletView:view}:{})});
    return viewUntil;
  });
}
// Background settlement may extend viewUntil but never this unlock's
// authority to send a new payment. Check again when retrieving the key.
export function recentLogin(v,now=Date.now()){
  return Number.isSafeInteger(v?.manualUntil)&&v.manualUntil>now&&v.manualUntil<=now+lifetime;
}
export const canSend=record=>locked(async()=>recentLogin(await current(record)));
// Each operation gets a disposable copy. Polls must never extend the session.
export const sessionRaw=(record,extend=false,manual=false)=>locked(async()=>{
  const v=await current(record);
  if(!v||manual&&!recentLogin(v))throw Error("Wallet locked");
  const key=await wrappingKey();
  const raw=new Uint8Array(await crypto.subtle.decrypt({name:"AES-GCM",iv:Uint8Array.from(v.iv),
    additionalData:encode(v.id)},key,Uint8Array.from(v.data)));
  try{
    const latest=await current(record);
    if(!latest||String(v.iv)!==String(latest.iv)||raw.length!==32||manual&&!recentLogin(latest))throw Error("Wallet locked");
    if(extend)await chrome.storage.session.set({viewUntil:Date.now()+lifetime});
    if(record.version===1)legacy.add(raw);
    return raw;
  }catch(e){raw.fill(0);throw e}
});

// The background task can follow already-public transactions after idle
// lock. Its separate key has no access to wallet or journal ciphertext.
export async function watchTargets(targets){
  if(targets){
    if(!targets.length)return chrome.storage.session.remove("watchTargets");
    const key=await crypto.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
    const iv=random(12);
    const data=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,encode(JSON.stringify(targets)));
    await wrappingKey(key,"public-watch");
    return chrome.storage.session.set({watchTargets:{iv:[...iv],data:[...new Uint8Array(data)]}});
  }
  const {watchTargets:v}=await chrome.storage.session.get("watchTargets");
  if(!v)return [];
  const key=await wrappingKey(null,"public-watch");
  const data=await crypto.subtle.decrypt({name:"AES-GCM",iv:Uint8Array.from(v.iv)},key,Uint8Array.from(v.data));
  return JSON.parse(new TextDecoder().decode(data));
}
