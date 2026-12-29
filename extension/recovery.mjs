// Extension-only journals. No RPC, broadcast or external message handler.
// A confirmed claim/refund reveals the missing share for the second lock.
import { secp256k1 as ec } from "./crypto-lib.js";
import { verifyEncrypted, recover } from "./adaptor.mjs";
import { keyScript, signJointSpend, signedBytes } from "./swap-sign.mjs";
import {validEntropy,layout,journalName,backupKey} from "./vault.mjs";

const encode = (s) => new TextEncoder().encode(s);
const hex = (b) =>
  Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
function bytes(s, size) {
  if (typeof s !== "string" || !Number.isInteger(size) || s.length !== 2 * size || !/^[0-9a-f]+$/.test(s))
    throw Error("Invalid recovery data");
  return Uint8Array.from(s.match(/../g), (v) => parseInt(v, 16));
}
const random = (n) => crypto.getRandomValues(new Uint8Array(n));

async function keyFor(entropy, id, salt, network="regtest") {
  if (!validEntropy(entropy))
    throw Error("Unlock test vault");
  const base = await crypto.subtle.importKey("raw", entropy, "HKDF", false, [
    "deriveKey",
  ]);
  const info = encode("Paperclip DEX | "+network+" | recovery v1 | " + id);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

// Only transaction completion acknowledges a write. A blocked open may still
// succeed later, so never start work after reporting failure to the caller.
function transact(entropy, network, write, start) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(journalName(entropy, network), 1);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(Error("Swap journal blocked"));
    };
    open.onupgradeneeded = () => {
      if (blocked) return open.transaction.abort();
      open.result.createObjectStore("locks");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      if (blocked) return db.close();
      let tx, failure;
      try {
        tx = db.transaction("locks", write ? "readwrite" : "readonly", {
          durability: "strict",
        });
        tx.onabort = () => reject(failure ?? tx.error ?? Error("Swap journal aborted"));
        const result = start(tx.objectStore("locks"), message => {
          failure = Error(message);
          tx.abort();
        });
        tx.oncomplete = () => resolve(result());
      } catch (error) {
        reject(error);
        tx?.abort();
      } finally {
        db.close();
      }
    };
  });
}

// Funding checkpoints and revision-zero sessions are add-only.
function journal(entropy, id, record, revision, network="regtest") {
  return transact(entropy, network, !!record, (store, abort) => {
    const op = id === null
      ? store.getAllKeys(IDBKeyRange.bound("session/", "session0", false, true))
      : record && (revision === undefined || revision === 0)
        ? store.add(record, id)
        : store.get(id);
    if (record && revision > 0)
      op.onsuccess = () => {
        if (op.result?.revision !== revision) return abort("Stale swap revision");
        // Enforce provenance in the same transaction as the revision check.
        // A caller may hold a pre-restore copy without the display flag.
        if (op.result.imported) return abort("Imported swap is view-only");
        store.put(record, id);
      };
    return () => op.result;
  });
}

function validate(t, share) {
  if (
    t.network !== "regtest" ||
    !["BTC", "XBT", "LTC"].includes(t.chain) ||
    !["claim", "refund"].includes(t.branch) ||
    !Number.isSafeInteger(t.vout) ||
    t.vout < 0 ||
    t.vout > 0xffffffff ||
    !/^0014[0-9a-f]{40}$/.test(t.destination) ||
    !/^[1-9][0-9]{0,15}$/.test(t.amount) ||
    !/^[1-9][0-9]{0,15}$/.test(t.fee) ||
    BigInt(t.amount) > 2100000000000000n ||
    BigInt(t.amount) - BigInt(t.fee) < 546n
  )
    throw Error("Invalid recovery terms");
  bytes(t.spendId, 32);
  bytes(t.jointId, 32);
  const point = ec.Point.fromBytes(ec.getPublicKey(share)).add(
    ec.Point.fromBytes(bytes(t.peer, 33)),
  );
  if (hex(point.toBytes(true)) !== t.joint) throw Error("Wrong lock shares");
  return verifyEncrypted(
    bytes(t.signer, 33),
    bytes(t.peer, 33),
    bytes(t.digest, 32),
    bytes(t.encrypted, 196),
  );
}

export async function checkpoint(entropy, id, share, terms) {
  bytes(id, 32);
  await validate(terms, share);
  const salt = random(32),
    iv = random(12);
  const key = await keyFor(entropy, id, salt);
  const data = Uint8Array.of(...share, ...encode(JSON.stringify(terms)));
  try {
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      data,
    );
    await journal(entropy, id, { salt, iv, sealed });
  } finally {
    data.fill(0);
  }
}

// Keep public offer identifiers inside the encrypted record.
async function sessionId(entropy, offer, network="regtest") {
  if (!validEntropy(entropy))
    throw Error("Invalid vault entropy");
  bytes(offer, 28);
  const key = await crypto.subtle.importKey(
    "raw",
    entropy,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign(
    "HMAC",
    key,
    encode("Paperclip/"+network+"/index/" + offer),
  );
  return "session/" + hex(new Uint8Array(digest));
}

async function readSession(entropy, id, record, network="regtest") {
  if (record === undefined) record = await journal(entropy, id,undefined,undefined,network);
  if (record === undefined) return null;
  if (!Number.isSafeInteger(record?.revision) || record.revision < 1)
    throw Error("Invalid session revision");
  const key = await keyFor(entropy, id, record.salt,network);
  const data = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: record.iv },
      key,
      record.sealed,
    ),
  );
  try {
    const s = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (
      s.revision !== record.revision ||
      (await sessionId(entropy, s.offer, network)) !== id ||
      s.network !== network
    )
      throw Error("Invalid session");
    // No operator archive proves that later steps are absent. This includes
    // signed, submitted and apparently settled records on every route.
    if (record.imported) s.historyOnly = true;
    return s;
  } finally {
    data.fill(0);
  }
}

// On restart the unlocked extension can discover the journal locally,
// even if the website and the relay have both lost the original offer.
export async function savedOffers(entropy) {
  const offers = [];
  for (const id of await journal(entropy, null)) {
    const state = await readSession(entropy, id);
    if (state) offers.push(state.offer);
  }
  return offers;
}

export async function session(entropy, offer, state) {
  return storeSession(entropy, offer, state, "regtest");
}

// Operator offers use their own database, index and keys. They can never
// appear in the test-network recovery list or its portable backup.
export async function operatorSession(entropy, offer, state) {
  const result=await storeSession(entropy, offer, state, "main-v1-"+layout(entropy));
  // Reset on durable success from either the popup or the background watcher.
  // Cache failures must never turn a successful journal commit into an error.
  if(state?.approved&&state.stage===state.approved.get+" received"&&
     state.route==="nostr-peer"&&!state.imported&&!state.historyOnly){
    const maker=state.approved.maker;
    await updateResponses(entropy,entries=>entries.some(e=>e.maker===maker)?
      entries.filter(e=>e.maker!==maker):entries).catch(()=>{});
  }
  return result;
}

// Disposable preferences, separate from the signing journal and swap backups.
// Serialize the watcher's expiry and the popup's completion without holding
// a journal or wallet lock during network requests.
export async function updateResponses(raw,project){
  await navigator.locks.request("paperclip-smart-responses",async()=>{
    const entries=await localResponses(raw);
    const updated=project(entries);
    if(updated!==entries)await localResponses(raw,updated);
  });
}
export async function localResponses(raw,rows){
  const name="smart-responses-"+backupKey(raw),local=chrome.storage.local;
  const cached=rows?null:(await local.get(name))[name];
  if(!rows&&!cached)return [];
  if(rows?.length===0)return local.remove(name);
  const salt=rows?random(32):bytes(cached.salt,32);
  const iv=rows?random(12):bytes(cached.iv,12);
  const key=await keyFor(raw,"smart-responses/v1/"+layout(raw)+"/"+name,salt,"main");
  if(rows){
    const data=await crypto.subtle.encrypt({name:"AES-GCM",iv},key,encode(JSON.stringify(rows)));
    return local.set({[name]:{iv:hex(iv),salt:hex(salt),data:hex(new Uint8Array(data))}});
  }
  if(typeof cached.data!=="string"||cached.data.length>100000)throw Error("Invalid response cache");
  const data=await crypto.subtle.decrypt({name:"AES-GCM",iv},key,bytes(cached.data,cached.data.length/2));
  return JSON.parse(new TextDecoder().decode(data));
}
export function operatorOffers(entropy,onUnreadable) {
  return readOperators(entropy,s=>s.offer,onUnreadable);
}
// Project only the settlement metadata while each journal is already open.
// Do not retain decrypted journals or reuse the results across wallet actions.
export function operatorAccounts(entropy) {
  return readOperators(entropy,s=>({offer:s.offer,account:s.settlementAccount}));
}
// Read a small batch of encrypted records per transaction. Authentication and
// projection still happen for every row. Never cache a decrypted swap.
async function* sessionBatches(entropy,network,project){
  const ids=await journal(entropy,null,undefined,undefined,network);
  for(let i=0;i<ids.length;i+=8){
    const keys=ids.slice(i,i+8);
    const records=await transact(entropy,network,false,store=>{
      const reads=keys.map(key=>store.get(key));
      return ()=>reads.map(read=>read.result);
    });
    yield await Promise.allSettled(records.map(async(record,j)=>{
      if(!record)throw Error("Missing swap record");
      return project(await readSession(entropy,keys[j],record,network));
    }));
  }
}
export async function readOperators(entropy,project,onUnreadable) {
  const sessions=[];
  for await(const rows of sessionBatches(entropy,"main-v1-"+layout(entropy),project)){
    for(const row of rows){
      if(row.status==="fulfilled")sessions.push(row.value);
      else if(typeof onUnreadable==="function")onUnreadable();
      else throw row.reason;
    }
  }
  return sessions;
}

// The only public marker is a boolean. Never put swap IDs, deadlines or
// decryption keys in browser storage for the toolbar or a background task.
const reminderLock="paperclip-swap-attention";
const needsAttention=stage=>!["draft","funding expired","draft cancelled","owner refunded","recovered","BTC received","XBT received","LTC received","ETH received","USDC received","XMR received"].includes(stage);
async function reconcileReminder(entropy,network){
  const storage=globalThis.chrome?.storage?.local;
  if(!storage)return;
  let pending=false;
  try{
    const attention=entry=>entry.transferPending||needsAttention(entry.stage);
    for await(const rows of sessionBatches(entropy,network,attention)){
      if(rows.some(row=>row.status==="rejected"||row.value)){pending=true;break}
    }
  }catch{pending=true}
  await storage.set({swapAttention:pending});
}
export function refreshReminder(entropy){
  return navigator.locks.request(reminderLock,()=>reconcileReminder(entropy,"main-v1-"+layout(entropy)));
}

async function storeSession(entropy, offer, state, network) {
  if (state === undefined)
    return readSession(entropy, await sessionId(entropy, offer, network), undefined, network);
  // Capture the payload and expected revision together before yielding.
  const expected = state.revision;
  const stage=state.stage;
  if (
    !validEntropy(entropy) ||
    state.network !== network ||
    state.offer !== offer ||
    !Number.isSafeInteger(expected) || expected < 0 || expected === Number.MAX_SAFE_INTEGER
  )
    throw Error("Invalid session");
  const salt = random(32),
    iv = random(12),
    revision = expected + 1;
  const data = encode(JSON.stringify({ ...state, revision }));
  // Auto-lock may wipe the caller's buffer between index and key derivation.
  const seed = new Uint8Array(entropy);
  try {
    const id = await sessionId(seed, offer, network);
    const key = await keyFor(seed, id, salt, network);
    const sealed = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv },
      key,
      data,
    );
    if (state.revision !== expected) throw Error("Stale swap revision");
    if (!seed.every((value, i) => value === entropy[i])) throw Error("Vault changed");
    const commit=()=>journal(entropy, id, { salt, iv, sealed, revision }, expected, network);
    if(network==="regtest"||!globalThis.chrome?.storage?.local)await commit();
    else await navigator.locks.request(reminderLock,async()=>{
      // A false positive on crash is safer than losing an outstanding swap.
      if(needsAttention(stage))await chrome.storage.local.set({swapAttention:true});
      if(!seed.every((value,i)=>value===entropy[i]))throw Error("Vault changed");
      await commit();
      if(!needsAttention(stage)&&stage!=="draft")await reconcileReminder(seed,network).catch(()=>{});
    });
    state.revision = revision;
  } finally {
    seed.fill(0);
    data.fill(0);
  }
}

export async function withCheckpoint(entropy, id, use, optional = false) {
  bytes(id, 32);
  const record = await journal(entropy, id);
  if (!record && optional) return null;
  if (!record) throw Error("Recovery record missing");
  return readCheckpoint(entropy, id, record, use);
}

async function readCheckpoint(entropy, id, record, use) {
  const key = await keyFor(entropy, id, record.salt);
  const data = new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: record.iv },
      key,
      record.sealed,
    ),
  );
  try {
    const share = data.subarray(0, 32);
    const t = JSON.parse(new TextDecoder().decode(data.subarray(32)));
    await validate(t, share);
    return await use(t, share);
  } finally {
    data.fill(0);
  }
}

// Snapshot sessions and joint-lock checkpoints in one transaction. Imports
// only populate an empty store, even if another tab writes during validation.
function snapshot(entropy, rows, network) {
  return transact(entropy, network, !!rows, (store, abort) => {
    const result = [];
    const cursor = store.openCursor();
    cursor.onsuccess = () => {
      const c = cursor.result;
      if (rows) {
        if (c) return abort("Cannot replace existing swap records");
        for (const [id, record] of rows) store.add(record, id);
      } else if (c) {
        result.push([c.key, c.value]);
        c.continue();
      }
    };
    return () => result;
  });
}

export const backupLimit = 16 * 1024 * 1024;
async function validateRows(entropy, rows, network) {
  if (!Array.isArray(rows) || !rows.length) throw Error("No swap records");
  const ids = new Set();
  for (const [id, r] of rows) {
    if (typeof id !== "string" || ids.has(id) || r.iv.length !== 12 || r.salt.length !== 32)
      throw Error("Bad record");
    ids.add(id);
    if (id.startsWith("session/")) {
      await readSession(entropy, id, r, network);
    } else {
      if(network!=="regtest")throw Error("Unexpected operator record");
      if (r.revision !== undefined) throw Error("Unexpected checkpoint revision");
      bytes(id, 32);
      await readCheckpoint(entropy, id, r, () => {});
    }
  }
}

// Authenticate the entire set, including record IDs and revisions. The vault,
// seed and password are never included. The same seed and layout are required.
const archiveKey = (entropy, salt, network) => keyFor(entropy, "archive/v1/" + layout(entropy), salt,network);
export async function exportJournal(entropy, operator=false, allowEmpty=false) {
  const network=operator===true?"main-v1-"+layout(entropy):"regtest";
  // Bind the archive key before yielding to IndexedDB or an auto-lock.
  const salt = random(32), iv = random(12);
  const key = await archiveKey(entropy, salt, network);
  const rows = await snapshot(entropy, undefined, network);
  if (allowEmpty && !rows.length) return null;
  await validateRows(entropy, rows,network);
  const data = encode(JSON.stringify(rows.map(([id, r]) =>
    [id, hex(r.salt), hex(r.iv), hex(new Uint8Array(r.sealed)), r.revision ?? null])));
  try {
    if (data.length + 60 > backupLimit) throw Error("Backup too large");
    const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data);
    return new Blob([salt, iv, sealed], { type: "application/octet-stream" });
  } finally {
    data.fill(0);
  }
}

async function readArchive(entropy,file,network) {
  const size = file?.size;
  if (!Number.isSafeInteger(size) || size <= 60 || size > backupLimit) throw Error("Invalid backup size");
  const raw = new Uint8Array(await file.arrayBuffer());
  if (raw.length !== size) throw Error("Invalid backup size");
  const data = new Uint8Array(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: raw.subarray(32,44) },
    await archiveKey(entropy, raw.subarray(0,32),network), raw.subarray(44)));
  try {
    const archive = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data));
    if (!Array.isArray(archive)) throw Error("Invalid backup");
    const rows = archive.map(row => {
      if (!Array.isArray(row) || row.length !== 5) throw Error("Invalid backup row");
      const [id, salt, iv, sealed, revision] = row;
      const record = { salt: bytes(salt,32), iv: bytes(iv,12), sealed: bytes(sealed,sealed.length/2).buffer };
      if (revision !== null) record.revision = revision;
      return [id, record];
    });
    await validateRows(entropy, rows,network);
    return rows;
  } finally {
    data.fill(0);
  }
}

// Decode snapshots solely for display or transfer checks. Never install archive
// rows into the writable settlement journal, even for the same offer.
export async function readHistory(entropy, file, project) {
  const network = "main-v1-" + layout(entropy);
  const rows = await readArchive(entropy, file, network);
  const result = [];
  for (const [id, r] of rows) {
    const state = await readSession(entropy, id, r, network);
    result.push(await project(state));
  }
  return result;
}

export async function savedJournal(entropy){
  const key=backupKey(entropy);
  const backupGroup=(await chrome.storage.local.get(key))[key];
  const {latestSnapshot}=await import("./browser-core/backup.mjs");
  return latestSnapshot(backupGroup,async file=>{
    try{return (await readArchive(entropy,file,"main-v1-"+layout(entropy))).length>0}
    catch{return false}
  });
}

export async function importJournal(entropy, file, operator=false) {
  const network=operator===true?"main-v1-"+layout(entropy):"regtest";
  const rows=await readArchive(entropy,file,network);
  if(operator===true)for(const [,record] of rows)record.imported=true;
  if(operator===true&&globalThis.chrome?.storage?.local){
    await navigator.locks.request(reminderLock,async()=>{
      await chrome.storage.local.set({swapAttention:true});
      try{await snapshot(entropy, rows,network)}
      finally{await reconcileReminder(entropy,network).catch(()=>{})}
    });
  }else await snapshot(entropy, rows,network);
  return rows.length;
}

// EVM owners need both the account seed and the peer transcript to recover.
export async function verifyEscrowBackup(entropy,file,state){
  if(state.stage!=="escrow review"||!state.settlementAccount||state.lock)
    throw Error("A current escrow backup is required");
  await verifyOperatorBackup(entropy,file,state);
}

export async function verifyOperatorBackup(entropy,file,state){
  const network="main-v1-"+layout(entropy),expected=JSON.stringify(state);
  const id=await sessionId(entropy,state.offer,network);
  const found=(await readArchive(entropy,file,network)).find(([key])=>key===id);
  if(!found||state.historyOnly||
    JSON.stringify(await readSession(entropy,id,found[1],network))!==expected||
    JSON.stringify(await readSession(entropy,id,undefined,network))!==expected)
    throw Error("A current escrow backup is required");
}

// Verify the exported, signed funding record without importing or replacing anything.
export async function verifyFundingBackup(entropy,file,state) {
  const network="main-v1-"+layout(entropy);
  const expected = JSON.stringify(state);
  const id=await sessionId(entropy,state.offer,network);
  const rows=await readArchive(entropy,file,network);
  const found=rows.find(([key])=>key===id);
  const acknowledgedFunding=state.receipt==="Electrum acknowledged"&&
    [state.approved?.get,state.approved?.pay].every(c=>["BTC","XBT","LTC"].includes(c))&&
    state.pendingTx?.plan?.kind==="funding"&&state.pendingTx.txid===state.funding?.txid;
  // Another tab can advance the journal while the file is being verified.
  if(!found || state.historyOnly || !(state.stage==="funding signed" ||
     state.stage==="funding submitted"&&(state.receipt==="Submission uncertain"||acknowledgedFunding)&&
     state.pendingTx?.raw&&state.funding?.raw===state.pendingTx.raw) ||
     JSON.stringify(await readSession(entropy,id,found[1],network))!==expected ||
     JSON.stringify(await readSession(entropy,id,undefined,network))!==expected ||
     JSON.stringify(state)!==expected)
    throw Error("A current signed backup is required");
}

// The caller supplies the mined transaction from a regtest node, never a web page.
// A witness alone cannot establish confirmation or finality on mainnet.
export async function resumeJointSpend(entropy, id, observed) {
  return withCheckpoint(entropy, id, async (t, share) => {
    let peer, full;
    try {
      const w = observed.witness,
        refund = t.branch === "refund";
      if (
        observed.chain !== t.chain ||
        observed.network !== t.network ||
        observed.txid !== t.spendId ||
        !Array.isArray(w) ||
        w.length !== (refund ? 5 : 4) ||
        w[0] !== "" ||
        (refund && w[3] !== "01")
      )
        throw Error("Unexpected spend");
      const sig = w[refund ? 2 : 1];
      if (
        typeof sig !== "string" ||
        sig.length < 18 ||
        sig.length > 146 ||
        !sig.endsWith(t.chain === "XBT" ? "21" : "01")
      )
        throw Error("Invalid signature type");
      peer = await recover(
        bytes(t.signer, 33),
        bytes(t.peer, 33),
        bytes(t.digest, 32),
        bytes(t.encrypted, 196),
        bytes(sig.slice(0, -2), sig.length / 2 - 1),
      );
      const fn = ec.Point.Fn;
      full = fn.toBytes(fn.add(fn.fromBytes(share), fn.fromBytes(peer)));
      const chain = t.approved?.pay ?? (t.chain === "BTC" ? "XBT" : "BTC");
      if (chain === t.chain || !["BTC", "XBT", "LTC"].includes(chain))
        throw Error("Invalid recovery chain");
      const joint = bytes(t.joint, 33),
        destination = bytes(t.destination, 22);
      const txid = bytes(t.jointId, 32),
        prevAmount = BigInt(t.amount),
        fee = BigInt(t.fee);
      const tx = {
        version: 2,
        locktime: 0,
        sequence: 0,
        vout: t.vout,
        txid,
        prevAmount,
        script: keyScript(joint),
        outputs: [{ amount: prevAmount - fee, script: destination }],
      };
      const signature = signJointSpend(chain, tx, full, {
        chain,
        joint,
        txid,
        vout: t.vout,
        prevAmount,
        sequence: 0,
        destination,
        maxFee: fee,
      });
      return signedBytes(tx, [signature, joint]);
    } finally {
      peer?.fill(0);
      full?.fill(0);
    }
  });
}
