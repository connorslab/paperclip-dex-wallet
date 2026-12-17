import {
  coordination,
  verifyPayment,
  verifySpend,
  spends,
} from "./preflight.mjs";
import { hex, unhex } from "./transaction.mjs";
import { sha256, secp256k1 as ec } from "./crypto-lib.js";
import { fundLock, keyScript } from "./swap-sign.mjs";

const dest = (pub) => "0014" + hex(keyScript(pub).slice(3, 23));
const digest = (s) => hex(sha256(new TextEncoder().encode(s)));
const encode = (x) =>
  JSON.stringify(x, (_, v) => (typeof v === "bigint" ? v.toString() : v));
function requireCheck(value) {
  if (!value) throw Error("Payment review rejected");
}

// Bind a one-shot decision to a local plan, signed offer, input and chain tip.
// No runtime messaging handler. Only the test network has a submit path.
export function reviewPayment(network, offer, plan, tip, expires) {
  const o = structuredClone(offer),
    p = structuredClone(plan),
    anchor = structuredClone(tip);
  const { chain, amount, input, networkFee, limit } = p;
  const fee = coordination(chain, amount);
  const total = amount + networkFee + fee.amount,
    change = input.amount - total;
  unhex(o.id, 28);
  unhex(input.txid, 32);
  unhex(anchor.hash, 32);
  requireCheck(
    ["main", "regtest", "practice"].includes(network) &&
      o.pay === chain &&
      o.get === (chain === "BTC" ? "XBT" : "BTC") &&
      o.send === String(amount) &&
      /^[1-9][0-9]{0,15}$/.test(o.receive) &&
      Number.isSafeInteger(o.lock) &&
      o.lock > 0 &&
      [1, 2].includes(o.unit) &&
      anchor.chain === chain &&
      Number.isSafeInteger(anchor.height) &&
      anchor.height >= 0 &&
      Number.isSafeInteger(input.vout) &&
      input.vout >= 0 &&
      input.vout < 0xffffffff &&
      networkFee > 0n &&
      networkFee <= limit &&
      limit <= 100000n &&
      (change === 0n || change >= 546n) &&
      Number.isSafeInteger(o.expires) &&
      Number.isSafeInteger(expires) &&
      expires <= o.expires * 1000 &&
      expires <= Date.now() + 60000 &&
      expires > Date.now(),
  );
  const details = encode({
    network,
    offer: o,
    plan: p,
    tip: anchor,
    expires,
    fee,
    total,
    change,
  });
  const id = digest(details);
  let used = false,
    canceled = false;
  function guard() {
    requireCheck(!canceled && Date.now() < expires);
  }
  return Object.freeze({
    id,
    details,
    cancel() {
      canceled = true;
    },
    async approve(decision, sign, transport) {
      requireCheck(!used);
      used = true;
      guard();
      requireCheck(
        decision?.accept === true && decision.id === id && network !== "main",
      );
      const raw = await sign();
      const txid = verifyPayment(p, raw);
      guard();
      if (network === "practice") return { state: "practice", txid };
      const request = JSON.parse(
        encode({
          network,
          chain,
          input,
          tip: anchor,
          networkFee,
          expires,
          raw,
          txid,
        }),
      );
      const receipt = {
        id,
        txid,
        chain,
        input: structuredClone(request.input),
        network,
        expires,
      };
      const key = digest(encode([network, chain, input.txid, input.vout]));
      if (typeof indexedDB !== "undefined") await journal(key, receipt);
      else await transport.reserve(key, receipt);
      guard();
      try {
        const reply = await transport.submit(request);
        if (reply?.txid === txid && reply.state === "accepted")
          return { state: "accepted", txid };
        if (reply?.state === "rejected") return { state: "rejected", txid };
      } catch {
        /* Lost acknowledgement. Reconcile the outpoint before any further action. */
      }
      return { state: "unknown", txid };
    },
  });
}

// Atomic add prevents simultaneous extension windows and restarts from
// submitting twice, even if the node's acknowledgement was lost.
function journal(key, receipt) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("paperclip-regtest-receipts", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("inputs");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction(
          "inputs",
          receipt ? "readwrite" : "readonly",
          {
            durability: "strict",
          },
        );
        const inputs = tx.objectStore("inputs");
        const request = receipt ? inputs.add(receipt, key) : inputs.getAll();
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () =>
          reject(Error("Input reserved or storage unavailable"));
      } catch (e) {
        reject(e);
      } finally {
        db.close();
      }
    };
  });
}

// Restore observation only. A missing or conflicting spend never triggers
// another submission, even after a browser restart.
export async function reconcile(chain, inspect) {
  const rows = await journal();
  const results = [];
  for (const r of rows) {
    if (r.network !== "regtest" || r.chain !== chain) continue;
    const entry = await inspect(structuredClone(r.input));
    requireCheck(entry.tip.chain === chain);
    let state = "unknown";
    if (entry.state === "mempool" || entry.state === "confirmed") {
      const found = spends(entry.raw, r.input);
      requireCheck(
        found &&
          found === entry.txid &&
          Number.isSafeInteger(entry.depth) &&
          (entry.state === "mempool" ? entry.depth === 0 : entry.depth >= 1),
      );
      state = found === r.txid ? entry.state : "conflict";
    }
    results.push({ id: r.id, txid: r.txid, state });
  }
  return results;
}

// Disposable signatures only. None of these keys come from wallet storage.
export function practice(o, deadline, networkFee = 500n) {
  const chain = o.pay,
    amount = BigInt(o.send),
    fee = coordination(chain, amount);
  const key = ec.utils.randomSecretKey(),
    pub = () => ec.getPublicKey(ec.utils.randomSecretKey());
  const joint = pub(),
    changeKey = pub();
  const coordinator = unhex(
    chain === "BTC"
      ? "03dc2d402ca28cced7cf1155422fe4283ed4e9868b636444802b41f8ca95052ad1"
      : "03a828d1e1a7ea55939d1135849c6867a75b2abab49cd3ff946f36f99d956d9c86",
  );
  const input = {
    txid: hex(crypto.getRandomValues(new Uint8Array(32))),
    vout: 0,
    script: dest(ec.getPublicKey(key)),
    amount: amount + fee.amount + networkFee + 1000n,
  };
  const plan = {
    chain,
    input,
    amount,
    joint: dest(joint),
    change: dest(changeKey),
    networkFee,
    limit: networkFee,
  };
  const review = reviewPayment(
    "practice",
    o,
    plan,
    { chain, height: 0, hash: "00".repeat(32) },
    Math.min(deadline, o.expires * 1000, Date.now() + 60000),
  );
  return {
    details: review.details,
    id: review.id,
    cancel() {
      review.cancel();
      key.fill(0);
    },
    async approve(decision) {
      try {
        return await review.approve(decision, () => {
          const prev = {
            ...input,
            txid: unhex(input.txid),
            script: unhex(input.script),
          };
          return hex(
            fundLock(chain, key, prev, {
              chain,
              joint,
              changeKey,
              coordinator,
              coordinationFee: fee.amount,
              fee: networkFee,
              maxFee: networkFee,
              prevAmount: input.amount,
              txid: prev.txid,
              vout: 0,
              amount,
            }).raw,
          );
        });
      } finally {
        key.fill(0);
      }
    },
  };
}

// Supply the tip independently. Script history is discovery only. Re-read
// after restarts or reorgs, never turn missing evidence into "unspent".
export async function monitorSpend(chain, outpoint, tip, depth, query) {
  const watch = hex(sha256(unhex(outpoint.script)).reverse());
  const list = await query({ watch });
  requireCheck(
    list.coin === chain &&
      tip.chain === chain &&
      list.tip === tip.hash &&
      list.height === tip.height &&
      Array.isArray(list.candidates) &&
      list.candidates.length <= 32,
  );
  let result = null;
  for (const inclusion of list.candidates) {
    if (inclusion.txid === outpoint.txid || inclusion.height < 1) continue;
    const response = await query({ inclusion });
    requireCheck(response.at === inclusion.height);
    if (!spends(response.raw, outpoint)) continue;
    const proof = verifySpend(chain, outpoint, response, tip, 1);
    requireCheck(
      proof.txid === inclusion.txid &&
        !result &&
        Number.isSafeInteger(depth) &&
        depth > 0,
    );
    result = {
      ...proof,
      state: proof.depth >= depth ? "confirmed" : "confirming",
    };
  }
  return result ?? { state: "unknown" };
}
