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
// Keep the authenticated label for existing 24-word vaults byte-for-byte.
function context(version, size, slot) {
  if (slot !== undefined && !/^[a-f0-9]{32}$/.test(slot)) throw Error("Invalid wallet");
  return encode("Paperclip DEX | BIP39 English | " + (size * 8) + " bits | v" + version + (slot ? " | " + slot : ""));
}
const random = (length) => crypto.getRandomValues(new Uint8Array(length));
export const defaultWordCount = 12;
export const validEntropy = raw => raw instanceof Uint8Array && (raw.length === 16 || raw.length === 32);
export function generate(count = defaultWordCount) {
  if (count !== 12 && count !== 24) throw Error("Expected 12 or 24 words");
  return random(count === 12 ? 16 : 32);
}
export const words = (raw) => entropyToMnemonic(raw, wordlist).split(" ");
export const recover = (entries) => {
  if (entries.length !== 12 && entries.length !== 24) throw Error("Expected 12 or 24 words");
  return mnemonicToEntropy(entries.join(" "), wordlist);
};
export const knownWord = (word) => wordlist.includes(word);

// AES-GCM appends a 16-byte tag. The legacy preview only created 24-word wallets.
function vaultSize(record) {
  const size = record?.data?.byteLength - 16;
  if (size === 32 || (size === 16 && record.version === 2)) return size;
  throw Error("Invalid vault");
}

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

export async function seal(raw, password, version = layout(raw), slot = scopes.get(raw)) {
  accountPaths(version);
  if (!validEntropy(raw) || (version === 1 && raw.length !== 32) || password.trim().length < minPasswordLength)
    throw Error("Invalid input");
  const salt = random(32),
    iv = random(12);
  const key = await keyFor(password, salt);
  const data = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: context(version, raw.length, slot) },
    key,
    raw,
  );
  return { version, salt, iv, data, ...(slot ? {slot} : {}) };
}

export async function open(record, password) {
  if (
    ![1, 2].includes(record?.version) ||
    record.salt?.length !== 32 ||
    record.iv?.length !== 12
  )
    throw Error("Invalid vault");
  const size = vaultSize(record);
  const key = await keyFor(password, record.salt);
  const raw = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: record.iv, additionalData: context(record.version, size, record.slot) },
    key,
    record.data,
  );
  return attach(new Uint8Array(raw), record);
}

// Preserve the original root and all its database names. Additional wallets
// get independent encrypted records and a random, authenticated storage scope.
const initialList = () => ({active:"root", wallets:[{id:"root", name:"Wallet 1"}]});
const slotOf = record => record.slot ?? "root";
const newSlot = () => crypto.randomUUID().replaceAll("-", "");
const scopes = new WeakMap();
function attach(raw, record) {
  if (record.version === 1) legacy.add(raw);
  if (record.slot) scopes.set(raw, record.slot);
  return raw;
}
export function journalName(raw, network) {
  const slot = scopes.get(raw);
  return "paperclip-" + network + "-recovery" + (slot ? "-" + slot : "");
}
export const walletSlot = raw => scopes.get(raw);
export function backupKey(raw) {
  const slot = scopes.get(raw);
  return slot ? "backupGroup-" + slot : "backupGroup";
}

// Resolve the selected root and compare any expected record in the same
// transaction as the write. Never move, replace or re-encrypt a root to switch.
export function vaultTx(write, run, transfer = false) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("paperclip-vault", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("wallet");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction("wallet", write ? "readwrite" : "readonly", {durability:"strict"});
      const store = tx.objectStore("wallet");
      let result, failure;
      const abort = message => {
        failure = Error(message);
        tx.abort();
      };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = () => { db.close(); reject(failure ?? tx.error ?? Error("Wallet changed")); };
      const list = store.get("wallets");
      list.onsuccess = () => {
        const catalog = list.result ?? initialList();
        const root = store.get(catalog.active);
        root.onsuccess = () => {
          if ((list.result && !root.result) || (root.result && slotOf(root.result) !== catalog.active))
            return abort("Invalid wallet selection");
          const pending = store.get("migration-pending");
          pending.onsuccess = () => {
            if (write && !transfer && pending.result) return abort("Finish importing the wallet file first.");
            run({store, catalog, current:root.result, abort, done:value => { result = value; }});
          };
        };
      };
    };
  });
}

function walletRecord(record, expected) {
  return vaultTx(!!record, ({store, current, catalog, abort, done}) => {
    if (!record) return done(current);
    if (expected) {
      if (!current || binding(current) !== expected || slotOf(record) !== catalog.active)
        return abort("Wallet changed");
      store.put(record, catalog.active);
      store.delete("session-wrap");
      return;
    }
    const draft = store.get("setup");
    draft.onsuccess = () => {
      if (draft.result || current || record.slot) return abort("Wallet already exists");
      savePrimary(store, catalog, record);
    };
  });
}
export const storage = record => walletRecord(record);
export const walletList = () => vaultTx(false, ({catalog,done}) => done(catalog));

export async function prepareAddition(record) {
  const raw = await sessionRaw(record);
  try {
    const fp = await fingerprint(raw);
    return vaultTx(true, ({store, catalog, current, abort}) => {
      if (!current || binding(current) !== binding(record)) return abort("Wallet changed");
      catalog.wallets.find(item => item.id === catalog.active).fingerprint = fp;
      store.put(catalog, "wallets");
    });
  } finally { raw.fill(0); }
}

export function checkName(list, name, except) {
  if (!name || name.length > 24 || /[\p{C}]/u.test(name) ||
      list.wallets.some(item => item.id !== except && item.name.toLowerCase() === name.toLowerCase()))
    throw Error("Choose a different name.");
}
function savePrimary(store, catalog, record) {
  const {nickname, ...saved} = record;
  if (nickname) {
    checkName(catalog, nickname, "root");
    catalog.wallets[0].name = nickname;
    store.put(catalog, "wallets");
  }
  store.add(saved, "root");
}

export function renameWallet(record, name) {
  return vaultTx(true, ({store, catalog, current, abort}) => {
    if (!current || binding(current) !== binding(record)) return abort("Wallet changed");
    name = name.trim();
    try { checkName(catalog, name, catalog.active); }
    catch (error) { return abort(error.message); }
    catalog.wallets.find(item => item.id === catalog.active).name = name;
    store.put(catalog, "wallets");
  });
}

function addRecord({store, catalog, current, abort}, record, fp) {
  if (!current || !record.slot || !/^[a-f0-9]{32}$/.test(record.slot) ||
      !/^[a-f0-9]{8}$/.test(fp) || !catalog.wallets.every(item => item.fingerprint))
    return abort("Unlock the current wallet before adding another.");
  if (catalog.wallets.some(item => item.fingerprint === fp))
    return abort("This wallet is already in your list.");
  let number = catalog.wallets.length + 1;
  while (catalog.wallets.some(item => item.name.toLowerCase() === "wallet " + number)) number++;
  const {nickname, ...saved} = record;
  const name = nickname || "Wallet " + number;
  try { checkName(catalog, name); }
  catch (error) { return abort(error.message); }
  catalog.wallets.push({id:record.slot, name, fingerprint:fp});
  store.add(saved, record.slot);
  store.put(catalog, "wallets");
  return true;
}

export function addRestoredWallet(record, fp) {
  return vaultTx(true, ctx => {
    const pending = ctx.store.get("setup");
    pending.onsuccess = () => {
      if (pending.result) return ctx.abort("Finish the saved setup first.");
      addRecord(ctx, record, fp);
    };
  });
}

// An unfinished wallet stays separate until its entire backup is confirmed.
export function setupRecord(action="read", record, fp) {
  return vaultTx(action !== "read", ctx => {
    const {store, current, abort, done} = ctx;
    const draft = store.get("setup");
    draft.onsuccess = () => {
      if (action === "read") return done(draft.result);
      if (record?.version !== 2 || !!current !== !!record.slot) return abort("Setup changed");
      try { vaultSize(record); } catch { return abort("Invalid vault"); }
      if (action === "begin") {
        store.add(record, "setup");
        return;
      }
      if (!draft.result || binding(draft.result) !== binding(record)) return abort("Setup changed");
      if (action === "finish") {
        if (current && !addRecord(ctx, draft.result, fp)) return;
        if (!current) savePrimary(store, ctx.catalog, draft.result);
      } else if (action !== "discard") return abort("Setup changed");
      store.delete("setup");
    };
  });
}

export const sealAdditional = (raw, password, version) => seal(raw, password, version, newSlot());


// Switch only between idle wallets. Serialize with reviews, journal updates
// and unlocks. A failed write can leave the old wallet locked, never unlocked
// under another name. Don't drop the old session on a refused switch.
export function switchWallet(record, target) {
  const busy = "Finish the current wallet action before switching.";
  const reserve = (name, fn) => navigator.locks.request(name, {ifAvailable:true}, lock => {
    if (!lock) throw Error(busy);
    return fn();
  });
  return reserve("paperclip-review", () => reserve("paperclip-swap-attention", () => locked(async () => {
    const list = await walletList();
    if (!record || list.active !== slotOf(record) || list.active === target ||
        !list.wallets.some(item => item.id === target) || binding(await storage()) !== binding(record))
      throw Error("Wallet changed. Reopen the list.");
    const session = chrome.storage.session;
    const state = await session.get([...sessionFields, "pending", "activeSwap"]);
    const {swapAttention} = await chrome.storage.local.get("swapAttention");
    const {swapHold, swapIndicator, xmrSync, lockGrants={}, depositBids={}} = state;
    const now = Date.now();
    if (swapAttention || swapIndicator?.active || swapIndicator?.attention || swapIndicator?.checking ||
        swapHold?.until > now || [...Object.values(lockGrants), ...Object.values(depositBids)].some(g => g.until > now))
      throw Error("Finish the active swap or check recovery in Swaps before switching.");
    if (state.pending?.expires > now || state.activeSwap) throw Error("Close the open review first.");
    if (xmrSync && !xmrSync.result && !xmrSync.error && now-xmrSync.at < 660000)
      throw Error("Wait for Monero sync to finish before switching.");
    const {held} = await navigator.locks.query();
    if (held.some(({name}) => /^(addresses-|xmr-last-|paperclip-(swap-panel-|smart-decision|evm-|xmr-funding|journal-backup|swap-watch))/.test(name)))
      throw Error(busy);
    await session.remove([...sessionFields, "watchTargets", "lastSwapCheck", "pending", "challenge", "peerEvents"]);
    await vaultTx(true, ({store, catalog, current, abort}) => {
      if (!current || binding(current) !== binding(record)) return abort("Wallet changed");
      const next = store.get(target);
      next.onsuccess = () => {
        if (!next.result || slotOf(next.result) !== target) return abort("Wallet unavailable");
        catalog.active = target;
        store.put(catalog, "wallets");
        store.delete("session-wrap");
        store.delete("public-watch");
      };
    });
    // Wake other extension windows only after IndexedDB has committed.
    await session.set({walletSelection:crypto.randomUUID()});
  })));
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
// Background holds can extend viewUntil, but never change the initial unlock.
export function unlockedAt(unlock){
  return Number.isSafeInteger(unlock?.manualUntil)?unlock.manualUntil-lifetime:Infinity;
}
const locked=fn=>navigator.locks.request("paperclip-wallet-view",fn);
const binding=r=>(r.slot ? r.slot + "." : "") + [r.version,...r.salt,...r.iv,...new Uint8Array(r.data)].join(".");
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
  const state=await chrome.storage.session.get(["swapUnlock","viewUntil","swapHold"]);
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
    await chrome.storage.session.remove(["lockGrants","swapHold","xmrSync","walletPortfolio","depositBids","returnChecks","swapIndicator","lastSwapCheck"]);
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
    if(!latest||String(v.iv)!==String(latest.iv)||!validEntropy(raw)||raw.length!==vaultSize(record)||manual&&!recentLogin(latest))throw Error("Wallet locked");
    if(extend)await chrome.storage.session.set({viewUntil:Date.now()+lifetime});
    return attach(raw, record);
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
