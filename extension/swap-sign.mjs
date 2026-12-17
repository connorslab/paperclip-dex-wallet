// Local BTC / Bitcoin Blake2b signature primitives for the BasicSwap adaptor
// protocol. No page messages, free-form digest signing or broadcast interface.
import { secp256k1, sha256, ripemd160 } from "./crypto-lib.js";

const text = new TextEncoder();
const tag = sha256(text.encode("UnifiedSighash"));
const hash256 = (bytes) => sha256(sha256(bytes));
function cat(...parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}
const bytes = (...args) => Uint8Array.of(...args);
function le(n, length = 4) {
  if (typeof n !== "bigint" && !Number.isSafeInteger(n)) throw Error("Integer required");
  n = BigInt(n);
  if (n < 0n || n >= 1n << BigInt(length * 8)) throw Error("Integer overflow");
  return Uint8Array.from({ length }, (_, i) => Number((n >> BigInt(i * 8)) & 255n));
}
function field(script) {
  if (!(script instanceof Uint8Array) || !script.length || script.length > 252)
    throw Error("Unsupported script");
  return cat(bytes(script.length), script);
}
function value(n) {
  if (typeof n !== "bigint" || n <= 0n || n > 2100000000000000n)
    throw Error("Invalid satoshi amount");
  return le(n, 8);
}

export function lockScript(leader, follower) {
  for (const key of [leader, follower]) {
    if (key?.length !== 33 || !secp256k1.utils.isValidPublicKey(key))
      throw Error("Invalid lock key");
  }
  if (leader.every((x, i) => x === follower[i])) throw Error("Repeated lock key");
  return cat(bytes(0x52), field(leader), field(follower), bytes(0x52, 0xae));
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const outputsBytes = (outputs) =>
  cat(...outputs.map((o) => cat(value(o.amount), field(o.script))));

// Only for single-input native SegWit spends with an empty scriptSig.
export function spendId(tx) {
  return hash256(
    cat(
      le(tx.version),
      bytes(1),
      Uint8Array.from(tx.txid).reverse(),
      le(tx.vout),
      bytes(0),
      le(tx.sequence),
      bytes(tx.outputs.length),
      outputsBytes(tx.outputs),
      le(tx.locktime),
    ),
  ).reverse();
}

export function signedBytes(tx, witness) {
  return cat(
    le(tx.version),
    bytes(0, 1, 1),
    Uint8Array.from(tx.txid).reverse(),
    le(tx.vout),
    bytes(0),
    le(tx.sequence),
    bytes(tx.outputs.length),
    outputsBytes(tx.outputs),
    bytes(witness.length),
    ...witness.map((w) => (w.length ? field(w) : bytes(0))),
    le(tx.locktime),
  );
}

export function keyScript(pub) {
  if (pub.length !== 33 || !secp256k1.utils.isValidPublicKey(pub))
    throw Error("Invalid spend key");
  return cat(bytes(0x76, 0xa9, 20), ripemd160(sha256(pub)), bytes(0x88, 0xac));
}

// Funding may combine wallet outputs. Contract spends stay single-input.
const outpointOf = i => cat(Uint8Array.from(i.txid).reverse(), le(i.vout));
function fundingInputs(tx) {
  const {inputs, outputs} = tx;
  if (tx.version !== 2 || tx.locktime !== 0 || !Array.isArray(inputs) ||
      !inputs.length || inputs.length > (tx.walletTransfer ? 512 : 32) || !outputs.length || outputs.length > 3 ||
      new Set(inputs.map(i => String(outpointOf(i)))).size !== inputs.length ||
      inputs.some(i => !(i.txid instanceof Uint8Array) || i.txid.length !== 32 || !i.txid.some(Boolean) ||
        !Number.isSafeInteger(i.vout) || i.vout < 0 || i.vout >= 0xffffffff ||
        !(i.script instanceof Uint8Array) || i.script.length !== 22 || i.script[0] !== 0 || i.script[1] !== 20 ||
        typeof i.prevAmount !== "bigint" || i.prevAmount <= 0n || i.prevAmount > 2100000000000000n) ||
      inputs.reduce((sum,i)=>sum+i.prevAmount,0n) <= outputs.reduce((sum,o)=>sum+o.amount,0n))
    throw Error("Invalid wallet funding inputs");
  return inputs;
}
export function fundingBytes(tx, witnesses) {
  const inputs = fundingInputs(tx);
  if (witnesses && (witnesses.length !== inputs.length || witnesses.some(w => w.length !== 2)))
    throw Error("Missing funding witness");
  return cat(le(tx.version), witnesses ? bytes(0,1) : bytes(), inputs.length < 253 ? bytes(inputs.length) : cat(bytes(253),le(inputs.length,2)),
    ...inputs.map(i => cat(outpointOf(i),bytes(0),le(i.sequence))),
    bytes(tx.outputs.length),outputsBytes(tx.outputs),
    ...(witnesses || []).map(w => cat(bytes(2),field(w[0]),field(w[1]))),le(tx.locktime));
}
export function fundingDigest(chain, tx, index) {
  const inputs = fundingInputs(tx), input = inputs[index];
  if (!input || !Number.isInteger(index)) throw Error("Missing funding input");
  const script = cat(bytes(0x76,0xa9,20),input.script.slice(2),bytes(0x88,0xac));
  return digest(chain,{...tx,...input,script},inputs,index);
}
export function signFundingInput(chain,tx,index,key) {
  const pub=secp256k1.getPublicKey(key);
  if(!same(tx.inputs[index].script,cat(bytes(0,20),keyScript(pub).slice(3,23))))
    throw Error("Funding key mismatch");
  return [signHash(chain,fundingDigest(chain,tx,index),key,pub),pub];
}

// txid is in RPC display order.
export function spendDigest(chain, tx) {
  return digest(chain,tx,[tx],0);
}
function digest(chain, tx, inputs, index) {
  const { txid, vout, sequence, version, locktime, script, prevAmount, outputs } = tx;
  if (
    !["BTC", "XBT", "LTC"].includes(chain) ||
    version !== 2 ||
    locktime !== 0 ||
    !(txid instanceof Uint8Array) ||
    txid.length !== 32 ||
    !txid.some(Boolean) ||
    !Array.isArray(outputs) ||
    !outputs.length ||
    outputs.length > 3 // joint lock, coordinator and wallet change
  )
    throw Error("Unsupported swap transaction");
  const outpoint = outpointOf(tx);
  const prevouts = cat(...inputs.map(outpointOf));
  const sequences = cat(...inputs.map(i=>le(i.sequence)));
  const encoded = outputsBytes(outputs);
  const fee = inputs.reduce((sum,i)=>sum+i.prevAmount,0n) - outputs.reduce((sum, o) => sum + o.amount, 0n);
  if (fee <= 0n) throw Error("Invalid fee");
  const code = field(script);
  if (chain === "BTC" || chain === "LTC") {
    return hash256(
      cat(
        le(version),
        hash256(prevouts),
        hash256(sequences),
        outpoint,
        code,
        value(prevAmount),
        le(sequence),
        hash256(encoded),
        le(locktime),
        le(1),
      ),
    );
  }
  // Fork ALL | UNIFIED commits to the witness program and the executed script.
  const pkh =
    script.length === 25 &&
    script[0] === 0x76 &&
    script[1] === 0xa9 &&
    script[2] === 20 &&
    script[23] === 0x88 &&
    script[24] === 0xac;
  const spent = pkh ? cat(bytes(0, 20), script.slice(3, 23)) : cat(bytes(0, 32), sha256(script));
  return sha256(
    cat(
      tag,
      tag,
      bytes(0, 0x21),
      le(version),
      le(locktime),
      bytes(0),
      sha256(prevouts),
      sha256(cat(...inputs.map(i=>value(i.prevAmount)))),
      sha256(cat(...inputs.map(i=>field(inputs.length===1?spent:i.script)))),
      sha256(sequences),
      sha256(encoded),
      bytes(1),
      le(index),
      code,
    ),
  );
}

const der = { prehash: false, lowS: true, format: "der" };
export function signLockSpend(chain, tx, key, expected) {
  // The caller must supply the approved output and the independently stored
  // lock agreement. This signer is never registered as a message handler.
  const pub = secp256k1.getPublicKey(key);
  const script = lockScript(expected.leader, expected.follower);
  if (!same(pub, expected.leader) && !same(pub, expected.follower))
    throw Error("Wrong lock signer");
  return signSpend(chain, tx, key, expected, pub, script);
}

// The scriptless side pays to a public key formed from both parties' shares.
export function signJointSpend(chain, tx, key, expected) {
  const pub = secp256k1.getPublicKey(key);
  if (!same(pub, expected.joint) || tx.sequence !== 0) throw Error("Wrong joint spend");
  return signSpend(chain, tx, key, expected, pub, keyScript(pub));
}

// Single spendable native SegWit input only. Construct the outputs locally.
// Coin selection and independent verification of the input are caller duties.
export function fundLock(chain, key, prev, plan) {
  const pub = secp256k1.getPublicKey(key);
  const script = keyScript(pub);
  if (
    chain !== plan.chain ||
    !same(prev.script, cat(bytes(0, 20), script.slice(3, 23))) ||
    !same(prev.txid, plan.txid) ||
    prev.vout !== plan.vout ||
    prev.amount !== plan.prevAmount ||
    typeof plan.maxFee !== "bigint" ||
    typeof plan.fee !== "bigint" ||
    plan.fee <= 0n ||
    plan.fee > plan.maxFee ||
    plan.amount < 546n
  )
    throw Error("Funding terms mismatch");
  const destination = plan.joint
    ? cat(bytes(0, 20), keyScript(plan.joint).slice(3, 23))
    : cat(bytes(0, 32), sha256(lockScript(plan.leader, plan.follower)));
  const coordination = plan.coordinator ? ((plan.amount*200n+9799n)/9800n) : 0n;
  const change = prev.amount - plan.amount - plan.fee - coordination;
  if (change !== 0n && (change < 546n || plan.changeKey?.length !== 33 ||
      !secp256k1.utils.isValidPublicKey(plan.changeKey))) throw Error("Invalid wallet change");
  const outputs = [{ amount: plan.amount, script: destination }];
  if (plan.coordinator) {
    if (!plan.joint || coordination < 546n || plan.coordinationFee !== coordination ||
        plan.coordinator.length !== 33 || !secp256k1.utils.isValidPublicKey(plan.coordinator) ||
        same(plan.joint, plan.coordinator) || same(pub, plan.coordinator) ||
        (change && same(plan.changeKey, plan.coordinator)))
      throw Error("Invalid coordination fee");
    outputs.push({
      amount: coordination,
      script: cat(bytes(0, 20), keyScript(plan.coordinator).slice(3, 23)),
    });
  }
  if (change)
    outputs.push({
      amount: change,
      script: cat(bytes(0, 20), keyScript(plan.changeKey).slice(3, 23)),
    });
  const tx = {
    version: 2,
    txid: prev.txid,
    vout: prev.vout,
    sequence: 0xfffffffe,
    locktime: 0,
    prevAmount: prev.amount,
    script,
    outputs,
  };
  const sig = signDigest(chain, tx, key, pub);
  return { id: spendId(tx), raw: signedBytes(tx, [sig, pub]) };
}

function signSpend(chain, tx, key, expected, pub, script) {
  if (
    expected.chain !== chain ||
    !same(tx.txid, expected.txid) ||
    tx.vout !== expected.vout ||
    tx.prevAmount !== expected.prevAmount ||
    tx.sequence !== expected.sequence ||
    !same(tx.script, script) ||
    tx.outputs.length !== 1 ||
    !same(tx.outputs[0].script, expected.destination) ||
    typeof expected.maxFee !== "bigint" ||
    tx.prevAmount - tx.outputs[0].amount > expected.maxFee
  )
    throw Error("Spend differs from approved lock");
  return signDigest(chain, tx, key, pub);
}

function signDigest(chain, tx, key, pub) {
  return signHash(chain,spendDigest(chain,tx),key,pub);
}
function signHash(chain,digest,key,pub) {
  for (let i = 0; i < 256; i++) {
    const extraEntropy = i ? cat(le(i), new Uint8Array(28)) : false;
    const sig = secp256k1.sign(digest, key, { ...der, extraEntropy });
    if (sig.length > 70) continue;
    if (!secp256k1.verify(sig, digest, pub, der)) throw Error("Local signature failed");
    return cat(sig, bytes(chain === "XBT" ? 0x21 : 1));
  }
  throw Error("Unable to produce low-R signature");
}
