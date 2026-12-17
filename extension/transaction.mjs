// Decode a bounded BTC/BTCB2 transaction. Hash the non-witness serialization.
import { sha256 } from "./crypto-lib.js";

export const hex = (b) =>
  Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
export function unhex(s, size) {
  if (
    typeof s !== "string" ||
    !s.length ||
    s.length > 800000 ||
    s.length % 2 ||
    (size !== undefined && s.length !== size * 2) ||
    /[^0-9a-f]/.test(s)
  )
    throw Error("Malformed hex");
  return Uint8Array.from(s.match(/../g), (n) => parseInt(n, 16));
}
export function concat(...buffers) {
  const out = new Uint8Array(buffers.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of buffers) {
    out.set(b, at);
    at += b.length;
  }
  return out;
}
const hash256 = (b) => sha256(sha256(b));

// The generating block fixes the policy for the life of the reward.
// Match Knots wallet maturity (height + delay), including the parent MTP.
export function rewardHeight(coin,height,parentMtp) {
  if (!["BTC","XBT"].includes(coin) || !Number.isSafeInteger(height) || height<=0)
    throw Error("Invalid mining reward");
  if (coin==="BTC") return height+100;
  if (height<979919) return height+6480;
  if (!Number.isSafeInteger(parentMtp) || parentMtp<=0) throw Error("Missing parent time");
  return height+(parentMtp>=1819756800?100:25920);
}

export function transaction(raw, reward=false, coin) {
  if (!(raw instanceof Uint8Array) || raw.length > 400000)
    throw Error("Bad transaction size");
  let at = 0;
  const take = (n) => {
    if (at + n > raw.length) throw Error("Truncated transaction");
    at += n;
    return raw.slice(at - n, at);
  };
  const number = (n) => take(n).reduceRight((v, b) => v * 256 + b, 0);
  const count = (max) => {
    const tag = number(1);
    const n = tag < 253 ? tag : tag === 253 ? number(2) : number(4);
    if (tag > 253 || n > max || (tag === 253 && n < 253))
      throw Error("Invalid compact size");
    return n;
  };
  const version = number(4);
  const marker = raw[at] === 0;
  const flags = marker ? (number(1), number(1)) : 0;
  if (marker && flags !== 1 && !(coin === "LTC" && (flags === 8 || flags === 9)))
    throw Error("Invalid witness marker");
  const segwit = !!(flags & 1);
  const start = at;
  const spent = new Set();
  const inputs = Array.from({ length: count(512) }, () => {
    const txid = take(32).reverse(),
      vout = number(4);
    const key = hex(txid) + ":" + vout;
    if ((reward===true ? txid.some(Boolean)||vout!==0xffffffff : !txid.some(Boolean)) || spent.has(key))
      throw Error("Invalid funding input");
    spent.add(key);
    return { txid, vout, script: take(count(10000)), sequence: number(4) };
  });
  if (reward===true && (inputs.length!==1 || inputs[0].script.length<2 || inputs[0].script.length>100))
    throw Error("Malformed mining reward");
  let total = 0n;
  const outputs = Array.from({ length: count(reward===true?4096:512) }, () => {
    const amount = take(8).reduceRight((v, b) => v * 256n + BigInt(b), 0n);
    total += amount;
    if (total > 2100000000000000n) throw Error("Output overflow");
    return { amount, script: take(count(10000)) };
  });
  const end = at;
  if (segwit) {
    for (const input of inputs)
      input.witness = Array.from({ length: count(128) }, () =>
        take(count(10000)),
      );
    if (!inputs.some((i) => i.witness.length)) throw Error("Empty witness");
  }
  if ((flags & 8) && number(1) !== 0) throw Error("Unsupported MWEB body");
  const locktime = number(4);
  if (at !== raw.length || !inputs.length || !outputs.length)
    throw Error("Malformed transaction");
  const stripped = concat(
    raw.slice(0, 4),
    raw.slice(start, end),
    raw.slice(-4),
  );
  return {
    version,
    inputs,
    outputs,
    locktime,
    segwit,
    strippedSize: stripped.length,
    id: hex(hash256(stripped).reverse()),
  };
}

export function lockOutput(raw, script, amount) {
  const tx = transaction(raw);
  const matches = tx.outputs
    .map((o, n) => (hex(o.script) === script ? n : -1))
    .filter((n) => n >= 0);
  if (
    tx.version !== 2 ||
    matches.length !== 1 ||
    tx.outputs[matches[0]].amount !== amount
  )
    throw Error("Lock script, amount or output count mismatch");
  return { txid: tx.id, vout: matches[0], amount, script };
}

// anchor must come from the operator's own synchronized node, never the peer.
// A merkle branch alone cannot establish chain identity or unspent status.
export function confirmedLock(...args) {
  return confirmedOutput(false, ...args);
}

export function confirmedDeposit(...args) {
  return confirmedOutput(true, ...args);
}

function confirmedOutput(deposit, expected, chain, raw, proof, anchor, minDepth) {
  if (
    !["BTC", "XBT", "LTC"].includes(chain) ||
    anchor.chain !== chain ||
    !Number.isSafeInteger(minDepth) ||
    minDepth < 1 ||
    !Number.isSafeInteger(anchor.depth) ||
    anchor.depth < minDepth ||
    anchor.unspent !== true ||
    anchor.txid !== expected.txid ||
    anchor.vout !== expected.vout ||
    anchor.script !== expected.script ||
    anchor.amount !== String(expected.amount)
  )
    throw Error("Unconfirmed or spent lock");
  const lock = deposit ? depositOutput(unhex(raw), expected)
    : lockOutput(unhex(raw), expected.script, expected.amount);
  if (lock.txid !== expected.txid || lock.vout !== expected.vout)
    throw Error("Unexpected lock outpoint");
  let hash = unhex(lock.txid, 32).reverse(),
    pos = proof.pos,
    width = anchor.count;
  if (
    !Number.isSafeInteger(width) ||
    width < 2 ||
    width > 1000000 ||
    !Number.isSafeInteger(pos) ||
    pos < 1 ||
    pos >= width ||
    !Array.isArray(proof.branch) ||
    proof.branch.length > 20
  )
    throw Error("Invalid merkle position");
  for (const item of proof.branch) {
    const sibling = unhex(item, 32).reverse();
    if (width === 1 || (pos ^ 1) >= width !== (hex(sibling) === hex(hash)))
      throw Error("Invalid merkle branch");
    hash = hash256(pos & 1 ? concat(sibling, hash) : concat(hash, sibling));
    pos >>= 1;
    width = Math.ceil(width / 2);
  }
  if (width !== 1 || hex(hash.reverse()) !== anchor.root)
    throw Error("Wrong merkle root");
  return lock;
}

export function depositOutput(raw, expected, reward=false, coin) {
  const tx = transaction(raw,reward,coin);
  const output = tx.outputs[expected.vout];
  if (![1, 2].includes(tx.version) || tx.id !== expected.txid ||
      !Number.isSafeInteger(expected.vout) || !output ||
      output.amount !== expected.amount || hex(output.script) !== expected.script)
    throw Error("Deposit outpoint mismatch");
  return {txid:tx.id, vout:expected.vout, amount:output.amount, script:expected.script};
}
