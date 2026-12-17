import {bidVersion,negotiated} from "./negotiated.mjs";
// Direct UTXO fixed-rate taker bids. The transport must first authenticate the
// encrypted envelope. No web page or native messaging entry point can sign.
import { secp256k1 as ec, sha256 } from "./crypto-lib.js";
import {
  concat,
  hex,
  unhex,
  transaction,
  lockOutput,
  confirmedLock,
  confirmedDeposit,
} from "./transaction.mjs";
import {
  keyScript,
  lockScript,
  spendDigest,
  signLockSpend,
  fundLock,
} from "./swap-sign.mjs";
import { refundScript } from "./rehearsal.mjs";
import { encrypt, verifyEncrypted, decrypt } from "./adaptor.mjs";
import { withAddressKey } from "./vault.mjs";
import { verifyPayment } from "./preflight.mjs";
import { checkpoint, withCheckpoint } from "./recovery.mjs";

const utf8 = (s) => new TextEncoder().encode(s);
const bytes = (...xs) => Uint8Array.of(...xs);
const directCoins = { 2: "BTC", 22: "XBT", 3: "LTC" };
const reviewCoins = { ...directCoins, 6: "XMR", 19: "ETH", 21: "USDC" };
// The fork's participant-reporting version applies only to XBT with a
// market.QUOTES coin. LTC pairs retain the adaptor offer version.
export function utxoProtocol(get, pay) {
  const supported = Object.values(directCoins);
  if (get === pay || !supported.includes(get) || !supported.includes(pay)) return null;
  return get === "LTC" || pay === "LTC" ? 8 : 9;
}
// Version 9 changes fill reporting. Live LTC makers also publish it with
// the same adaptor payload. Keep the signed offer version pinned throughout.
export function matchesProtocol(get,pay,version) {
  const standard=utxoProtocol(get,pay);
  return standard!==null && (version===standard || version===9);
}
export function utxoMinimum(chain) {
  requireThat(Object.values(directCoins).includes(chain), "Unsupported UTXO chain");
  return chain === "LTC" ? 100000n : 25000n;
}
const maximum = 10000000n * 100000000n;
function validAmounts(a, b, o, payment) {
  return o[6] >= utxoMinimum(a) && o[6] <= o[4] && o[4] <= maximum &&
    o[5] >= utxoMinimum(b) && o[5] <= maximum && payment >= utxoMinimum(b);
}
const types = [1, 5, 7, 8, 9, 10];
const options = { prehash: false, lowS: true, format: "compact" };
function requireThat(ok, why) {
  if (!ok) throw Error(why);
}
function varint(n) {
  const out = [];
  n = BigInt(n);
  requireThat(n >= 0n && n <= 0x7fffffffffffffffn, "Bad integer");
  while (n > 127n) {
    out.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  return bytes(...out, Number(n));
}
function encode(type, ...values) {
  const chunks = [bytes(type)];
  values.forEach((v, i) => {
    if (v === null) return;
    const tag = (i + 1) * 8;
    if (v instanceof Uint8Array)
      chunks.push(varint(tag + 2), varint(v.length), v);
    else chunks.push(varint(tag), varint(v));
  });
  return hex(concat(...chunks));
}

// Only the canonical subset emitted by the fork. Reject duplicates, unknown
// fields, non-minimal integers and type changes before interpreting a message.
const schema = {
  1: "iiiiiiiiii----iii--ib",
  5: "ibiiibbbbb",
  7: "bbbbbbbbbb",
  8: "bbb",
  9: "bbb",
  10: "bb",
};
function decode(raw, type, layout = schema[type], required = type !== 1) {
  const b = unhex(raw);
  requireThat(b[0] === type && b.length <= 65536, "Unexpected swap message");
  let at = 1,
    last = 0;
  function read() {
    let n = 0n;
    for (let i = 0; i < 9 && at < b.length; i++) {
      const x = b[at++];
      n |= BigInt(x & 127) << BigInt(i * 7);
      if (x < 128) {
        requireThat(!i || x !== 0, "Nonminimal integer");
        return n;
      }
    }
    throw Error("Malformed integer");
  }
  const fields = [];
  while (at < b.length) {
    const tag = Number(read()),
      field = Math.floor(tag / 8),
      wire = tag % 8;
    requireThat(
      field > last &&
        layout[field - 1] === (wire === 0 ? "i" : wire === 2 ? "b" : "!"),
      "Unexpected field",
    );
    last = field;
    const value = read();
    requireThat(value > 0n, "Default field");
    if (!wire) fields[field] = value;
    else {
      requireThat(value <= BigInt(b.length - at), "Truncated field");
      fields[field] = b.slice(at, at + Number(value));
      at += Number(value);
    }
  }
  if (required)
    for (let i = 1; i <= layout.length; i++)
      requireThat(fields[i] !== undefined, "Missing field");
  return fields;
}
function proofHash(label, pub, id) {
  return sha256(
    concat(utf8("proof " + label + " owned for swap"), pub, unhex(id, 28)),
  );
}
export { encode, decode, proofHash, proven };

// BasicSwap advertises distinct comma-separated networks. A b. prefix
// denotes a bridge and cannot satisfy our direct Nostr route requirement.
export function hasDirectNostr(field) {
  if (!field || field.length > 256) return false;
  const routes = String.fromCharCode(...field).split(",");
  const seen = new Set();
  for (const route of routes) {
    const name = route.startsWith("b.") ? route.slice(2) : route;
    if (!["smsg", "simplex", "nostr"].includes(name) || seen.has(name))
      return false;
    seen.add(name);
  }
  return routes.includes("nostr");
}

// Read-only public channel check. A signed historical offer is not evidence
// of current availability or a confirmed funding transaction.
export async function verifyOfferEvent(
  o,
  event,
  now = Math.floor(Date.now() / 1000),
) {
  const { openEvent } = await import("./envelope.mjs");
  const { channel } = await import("./broadcast.mjs");
  const msg = await openEvent(event, unhex(channel, 32), now);
  const evmCount = [o.pay,o.get].filter(c=>c==="ETH"||c==="USDC").length;
  const m = decode(msg.payload, 1, evmCount ? "iiiiiiiiii------ii-ibb" : "iiiiiiiiii----iiii-ib");
  const text = new TextDecoder("utf-8", {fatal:true});
  const escrow = "0x7df19ad2321ad2da0f20e9c1d51378d9eb100ea6";
  const direct = utxoProtocol(o.get, o.pay);
  const xmr = o.get === "XMR" || o.pay === "XMR";
  const matchProtocol = evmCount
    ? evmCount === 1 && (o.protocol === 1 || o.protocol === 2 ||
        (o.protocol === 9 && [o.pay,o.get].includes("XBT"))) &&
      o.kind === 7 && text.decode(m[22]).toLowerCase() === escrow
    : (direct ? matchesProtocol(o.get,o.pay,o.protocol) : xmr && [8,9].includes(o.protocol)) && o.kind === 5 && m[15] > 0n && m[16] > 0n &&
      (!direct || (m[7] >= 600n && m[7] <= 172800n && validAmounts(o.get, o.pay, m, m[5])));
  requireThat(
    msg.id === o.id &&
      matchProtocol &&
      Number(m[1]) === o.protocol &&
      reviewCoins[m[2]] === o.get &&
      reviewCoins[m[3]] === o.pay &&
      o.pay !== o.get &&
      String(m[4]) === o.receive &&
      String(m[5]) === o.send &&
      String(m[6]) === o.minimum &&
      msg.sent + Number(m[7]) === o.expires &&
      o.expires > now &&
      Number(m[8]) === o.unit &&
      Number(m[9]) === o.lock &&
      Number(m[10]) === o.kind &&
      (m[17] ?? 0n) === BigInt(o.variable) &&
      (m[18] ?? 0n) === BigInt(o.flexible) &&
      hasDirectNostr(m[21]),
    "Signed offer differs from displayed terms",
  );
  return msg.signer;
}
function proven(proof, label, id) {
  const pub = proof.slice(0, 33);
  requireThat(
    proof.length === 97 &&
      ec.verify(proof.slice(33), proofHash(label, pub, id), pub, options),
    "Invalid " + label + " ownership proof",
  );
  return pub;
}
// Round the payment up by less than one atom, never below the advertised
// ratio. Reject a rounded partial outside the maker's 1 bp rate tolerance.
export function fillAmount(full, payment, min, variable, requested) {
  requireThat(min > 0n && payment > 0n && requested >= min && requested <= full &&
    (requested === full || variable === true), "Invalid fill size");
  const amount = (payment * requested + full - 1n) / full;
  requireThat((amount * full - payment * requested) * 10000n <= payment * requested,
    "Partial fill outside fixed rate");
  return amount;
}
function terms(approved, offer, network="regtest") {
  const o = decode(offer.payload, 1);
  const ids = directCoins;
  const a = ids[o[2]], b = ids[o[3]];
  const protocol = utxoProtocol(a, b);
  requireThat(
    approved.network === network &&
      approved.offer === offer.id &&
      o[7] > 0n &&
      (network !== "main" || (
        (approved.minimum === undefined || BigInt(approved.minimum) === o[6]) &&
        (approved.variable === undefined || approved.variable === (o[17] === 1n)) &&
        (approved.flexible === undefined || approved.flexible === false))) &&
      (offer.sent === undefined || (Number.isSafeInteger(offer.sent) &&
        BigInt(approved.expires) <= BigInt(offer.sent)+o[7])) &&
      approved.maker === offer.src &&
      !!approved.maker &&
      !!approved.taker &&
      approved.maker !== approved.taker &&
      a &&
      b &&
      a !== b &&
      a === approved.get &&
      b === approved.pay &&
      (network==="main" ? matchesProtocol(a,b,Number(o[1])) &&
        (approved.protocol??protocol)===Number(o[1]) : matchesProtocol(a,b,Number(o[1])) &&
        (approved.protocol ?? protocol) === Number(o[1])) &&
      o[10] === 5n &&
      !o[18] &&
      (!o[17] || o[17] === 1n) &&
      fillAmount(o[4],o[5],o[6],o[17] === 1n,BigInt(approved.receive)) === BigInt(approved.send) &&
      validAmounts(a, b, o, BigInt(approved.send)) &&
      o[8] === BigInt(approved.unit) &&
      o[9] === BigInt(approved.lock) &&
      o[15] > 0n &&
      o[16] > 0n &&
      o[15] <= BigInt(approved.maxRate) &&
      o[16] <= BigInt(approved.maxRate) &&
      hasDirectNostr(o[21]),
    "Offer outside approval",
  );
  const n = o[8] === 1n ? o[9] : (o[9] + 511n) / 512n;
  requireThat(
    [1n, 2n].includes(o[8]) && n > 0n && n <= 65535n,
    "Unsafe relative lock",
  );
  return { a, b, csv: Number(n) + (o[8] === 2n ? 0x400000 : 0), rate: o[15] };
}

export function createBid(approved, offer, keys, validFor, now) {
  terms(approved, offer);
  return bidPayload(approved,offer,keys,validFor,now);
}
// A maker must still be advertising when we bid. BasicSwap's 600-second
// bid lifetime is independent of the remaining offer lifetime.
export function hasOfferTime(expires, now = Math.floor(Date.now() / 1000)) {
  return Number.isSafeInteger(expires) && Number.isSafeInteger(now) && expires - now >= 120;
}

export function operatorBid(approved, offer, keys, now) {
  operatorTerms(approved, offer);
  requireThat(Number.isSafeInteger(now) && now >= 0 && hasOfferTime(approved.expires, now) &&
    (offer.sent === undefined || now >= offer.sent - 60) &&
    (keys.identity === undefined || hex(ec.getPublicKey(keys.identity)) === approved.taker),
    "Invalid operator bid deadline or identity");
  return bidPayload(approved,offer,keys,600,now);
}

// SMSG IDs start with the inner signed time in big endian, independent of
// when a relay republishes an event. Never use today's clock during recovery.
function messageTime(id) {
  unhex(id, 28);
  const time = Number(BigInt("0x" + id.slice(0, 16)));
  requireThat(Number.isSafeInteger(time) && time > 0, "Invalid SMSG time");
  return time;
}
function hasEnvelope(offer) {
  return offer.ttl !== undefined || offer.bound !== undefined;
}
function operatorTerms(approved, offer) {
  // Also used to replay encrypted journals. New-offer CSV policy belongs in
  // reviewSettlement. Rebuild either original relative lock exactly here.
  const protocol = utxoProtocol(approved.get, approved.pay);
  if (hasEnvelope(offer)) {
    requireThat(offer.signer === approved.maker && offer.sent === messageTime(offer.id) &&
      Number.isSafeInteger(offer.ttl) && offer.ttl > 0 && offer.ttl <= 7 * 86400 &&
      Number.isSafeInteger(approved.expires) && approved.expires > offer.sent,
      "Invalid offer envelope");
  }
  requireThat(protocol && approved.maxRate === 100000 &&
    (approved.protocol === undefined || matchesProtocol(approved.get,approved.pay,approved.protocol)) &&
    (approved.kind === undefined || approved.kind === 5) &&
    (approved.id === undefined || approved.id === offer.id) &&
    (offer.signer === undefined || offer.signer === offer.src) &&
    [1,2].includes(approved.unit) && Number.isSafeInteger(approved.lock) &&
    unhex(approved.destination, 20).some(Boolean) &&
    ec.utils.isValidPublicKey(unhex(approved.maker, 33)) &&
    ec.utils.isValidPublicKey(unhex(approved.taker, 33)),
    "Unsupported operator terms");
  return terms(approved, offer, "main");
}
function bidPayload(approved, offer, keys, validFor, now) {
  requireThat(
    Number.isSafeInteger(now) &&
      Number.isSafeInteger(approved.expires) &&
      now < approved.expires &&
      Number.isSafeInteger(validFor) &&
      validFor >= 600 &&
      validFor <= 3600,
    "Invalid bid time",
  );
  requireThat(ec.utils.isValidSecretKey(keys.view), "Invalid view key");
  const pub = ec.getPublicKey(keys.share);
  const lock = ec.getPublicKey(keys.lock);
  // The view scalar travels in plaintext inside the private message. It
  // must never also be a signing key (including its additive inverse).
  const local = [pub, lock, ec.getPublicKey(keys.view)];
  if (keys.identity !== undefined) local.push(ec.getPublicKey(keys.identity));
  checkSwapKeys(local);
  const proof = concat(
    pub,
    ec.sign(proofHash("kbsf", pub, offer.id), keys.share, options),
  );
  return encode(
    5,
    approved.kind===5 ? bidVersion(approved) : 8,
    unhex(offer.id, 28),
    validFor,
    approved.receive,
    approved.send,
    lock,
    keys.view,
    proof,
    unhex(approved.destination, 20),
    utf8("nostr"),
  );
}

function checkSwapKeys(keys) {
  requireThat(keys.every(k => k.length === 33 && ec.utils.isValidPublicKey(k)) &&
    new Set(keys.map(k => hex(k.slice(1)))).size === keys.length, "Repeated or invalid swap key");
}

function checkSpend(raw, prev, script, sequence, fee, destination) {
  const t = transaction(raw),
    [input] = t.inputs,
    [out] = t.outputs;
  requireThat(
    t.version === 2 &&
      !t.segwit &&
      t.locktime === 0 &&
      t.inputs.length === 1 &&
      !input.script.length &&
      hex(input.txid) === prev.txid &&
      input.vout === prev.vout &&
      input.sequence === sequence &&
      t.outputs.length === 1 &&
      out.amount >= 546n &&
      prev.amount - out.amount === fee &&
      (destination
        ? hex(out.script) === destination
        : /^0014[0-9a-f]{40}$/.test(hex(out.script))),
    "Invalid spend outpoint, sequence, destination or fee",
  );
  return {
    ...t,
    txid: input.txid,
    vout: input.vout,
    sequence,
    prevAmount: prev.amount,
    script,
  };
}
function verifySig(chain, tx, pub, sig) {
  requireThat(
    sig.at(-1) === (chain === "XBT" ? 33 : 1) &&
      ec.verify(sig.slice(0, -1), spendDigest(chain, tx), pub, {
        ...options,
        format: "der",
      }),
    "Invalid refund signature",
  );
}
const p2wsh = (s) => "0020" + hex(sha256(s));

// Rebuild the state from the authenticated transcript rather than trusting a
// peer-supplied stage or reusing cached validation across different bids.
export async function inspect(approved, messages) {
  return inspectTranscript(approved,messages,"regtest");
}
export async function inspectOperator(approved,messages) {
  return inspectTranscript(approved,messages,"main");
}
export { inspectOperator as inspectUtxo };
// Stock BasicSwap 2.1 signs the typed payload, including the exact locally
// generated bid ID. Its envelope time and recipient are not signed. Require
// a local receipt time, never infer a deadline from a 2.1 reply.
function stockReply(approved,offer,bid,m) {
  return offer.bound===false && approved.stockBid===bid.id && m.bound===false &&
    m.signer===approved.maker && Number.isSafeInteger(m.received) &&
    m.received>=messageTime(bid.id) && m.payload.slice(2,62)==="0a1c"+bid.id;
}
function checkTimeline(approved, messages) {
  const [offer, bid] = messages;
  if (approved.kind===5) requireThat(messages.slice(1).every(m=>negotiated(approved,m)), "Wrong SMSG version");
  const start = messageTime(bid.id);
  requireThat(start >= offer.sent - 60 && hasOfferTime(approved.expires, start),
    "Bid outside offer lifetime");
  let prior = start;
  for (let i = 2; i < messages.length; i++) {
    const m = messages[i], stock=i!==3 && stockReply(approved,offer,bid,m);
    const time = stock ? m.received : messageTime(m.id);
    // Local outbox rows have only the SMSG ID. Maker replies come from
    // openEvent and must have authenticated both recipient and timestamp.
    if (i !== 3 && !stock) requireThat(m.bound === true && m.signer === approved.maker &&
      m.sent === time && Number.isSafeInteger(m.ttl) && m.ttl > 0 && m.ttl <= 7 * 86400,
      "Unauthenticated maker reply");
    requireThat(time >= prior - 60 && (i !== 2 || time < start + 600 + 60),
      "Out-of-order swap message");
    prior = Math.max(prior, time);
  }
}
async function inspectTranscript(approved,messages,network) {
  requireThat(
    messages.length >= 3 && messages.length <= 6,
    "Incomplete transcript",
  );
  const [offer, bid] = messages;
  const { a, b, csv, rate } = network === "main"
    ? operatorTerms(approved, offer) : terms(approved, offer);
  // Older compact journals have no envelope metadata. They still require
  // the same scripts, amounts, key proofs, signatures and exact message IDs.
  const authenticated = network === "main" && hasEnvelope(offer);
  if (authenticated) checkTimeline(approved, messages);
  const ids = new Set();
  const [, f, l, s, c, r] = messages.map(({ id, src, dst, payload, signer, bound }, i) => {
    unhex(id, 28);
    requireThat(!ids.has(id), "Duplicate envelope");
    ids.add(id);
    const forward = i === 1 || i === 3;
    if (i)
      requireThat(
        src === (forward ? approved.taker : approved.maker) &&
          (network !== "main" || ((signer === undefined || signer === src) &&
            (bound === undefined || bound === true ||
              (!forward && authenticated && stockReply(approved,offer,bid,messages[i]))))) &&
          dst === (forward ? approved.maker : approved.taker),
        "Unexpected peer",
      );
    const m = decode(payload, types[i]);
    if (i > 1) requireThat(hex(m[1]) === bid.id, "Wrong bid");
    return m;
  });
  requireThat(
    f[1] === BigInt(approved.kind===5 ? bidVersion(approved) : 8) &&
      hex(f[2]) === offer.id &&
      f[3] >= 600n &&
      f[3] <= (authenticated ? 600n : 3600n) &&
      f[4] === BigInt(approved.receive) &&
      f[5] === BigInt(approved.send) &&
      hex(f[9]) === approved.destination &&
      f[9].length === 20 &&
      hex(f[10]) === hex(utf8("nostr")) &&
      ec.utils.isValidSecretKey(f[7]) &&
      ec.utils.isValidSecretKey(l[3]),
    "Changed bid",
  );
  const follower = f[6],
    leader = l[2];
  const x = proven(f[8], "kbsf", offer.id),
    y = proven(l[4], "kbsl", bid.id);
  checkSwapKeys([x, y, follower, leader, ec.getPublicKey(f[7]), ec.getPublicKey(l[3])]);
  const joint = ec.Point.fromBytes(x).add(ec.Point.fromBytes(y)).toBytes(true);
  const script = lockScript(leader, follower),
    back = refundScript(leader, follower, csv);
  requireThat(
    hex(script) === hex(l[6]) && hex(back) === hex(l[8]),
    "Bad lock or refund script",
  );
  const lock = lockOutput(l[5], p2wsh(script), f[4]);
  const fee = (vsize) => (BigInt(vsize) * rate + 999n) / 1000n;
  const refund = checkSpend(l[7], lock, script, csv, fee(150), p2wsh(back));
  verifySig(a, refund, leader, l[10]);
  const vsize = 82 + Math.ceil((153 + back.length) / 4);
  const refundSpend = checkSpend(
    l[9],
    { txid: refund.id, vout: 0, amount: refund.outputs[0].amount },
    back,
    1,
    fee(vsize),
  );
  const second = {
    chain: b,
    amount: f[5],
    script: "0014" + hex(keyScript(joint).slice(3, 23)),
  };
  if (s) {
    verifySig(a, refund, follower, s[3]);
    await verifyEncrypted(follower, y, spendDigest(a, refundSpend), s[2]);
  }
  let claim;
  if (c) {
    requireThat(
      hex(proven(c[3], "key", bid.id)) === hex(leader),
      "Wrong leader",
    );
    claim = checkSpend(
      c[2],
      lock,
      script,
      0,
      fee(150) + 12n,
      "0014" + approved.destination,
    );
    if (r) await verifyEncrypted(leader, x, spendDigest(a, claim), r[2]);
  }
  return {
    a,
    b,
    lock,
    second,
    joint,
    leader,
    follower,
    x,
    y,
    refund,
    refundSpend,
    refundCipher: s?.[2],
    claim,
    release: r?.[2],
  };
}

// Fresh observations must come from local nodes. Never use a counterparty's
// proof as the source of the chain root, depth, or UTXO status.
export async function verifyLocks(approved, messages, locks) {
  requireThat(
    [5, 6].includes(messages.length) && locks.length === messages.length - 4,
    "Missing lock proof",
  );
  const t = await inspect(approved, messages);
  for (const [i, { raw, proof, anchor }] of locks.entries()) {
    const expected = i
      ? lockOutput(unhex(raw), t.second.script, t.second.amount)
      : t.lock;
    confirmedLock(expected, i ? t.b : t.a, raw, proof, anchor, approved.depth);
  }
  return t;
}

export async function fundSecond(approved, messages, locks, deposit, key, changeKey) {
  requireThat(messages.length === 5, "Unexpected funding stage");
  const { b, second, joint } = await verifyLocks(approved, messages, locks);
  const { raw, proof, anchor } = deposit;
  const { txid, vout, fee, coordinator, coordinationFee } = approved.funding;
  const amount = BigInt(approved.funding.amount);
  const script = concat(
    bytes(0, 20),
    keyScript(ec.getPublicKey(key)).slice(3, 23),
  );
  confirmedDeposit(
    { txid, vout, amount, script: hex(script) },
    b,
    raw,
    proof,
    anchor,
    approved.depth,
  );
  const change = amount - second.amount - BigInt(fee) - BigInt(coordinationFee);
  requireThat(change === 0n || (change >= 546n && changeKey?.length === 33 &&
    ec.utils.isValidPublicKey(changeKey)), "Invalid wallet change");
  const prev = { txid: unhex(txid, 32), vout, amount, script };
  const signed = fundLock(b, key, prev, {
    chain: b,
    joint,
    txid: prev.txid,
    vout,
    prevAmount: amount,
    amount: second.amount,
    fee: BigInt(fee),
    maxFee: BigInt(approved.funding.maxFee),
    coordinator: unhex(coordinator, 33),
    coordinationFee: BigInt(coordinationFee),
    changeKey,
  });
  const out = lockOutput(signed.raw, second.script, second.amount);
  const outputs = transaction(signed.raw).outputs;
  requireThat(outputs.length === (change ? 3 : 2) &&
    outputs[1].amount === BigInt(coordinationFee) &&
    (!change || (outputs[2].amount === change &&
    hex(outputs[2].script) === "0014" + hex(keyScript(changeKey).slice(3,23)))),
    "Unexpected payment or change");
  requireThat(
    out.txid === hex(signed.id) && out.vout === 0,
    "Unexpected funding output",
  );
  return hex(signed.raw);
}

export function recordId(bid) {
  return hex(sha256(unhex(bid,28)));
}

// Persist the exact negotiation before the signed transaction can be returned.
export async function prepareFunding(entropy, approved, messages, locks, deposit, keys) {
  const t = await verifyLocks(approved, messages, locks);
  requireThat(approved.network === "regtest" && messages.length === 5 &&
    hex(ec.getPublicKey(keys.lock)) === hex(t.follower) &&
    hex(ec.getPublicKey(keys.share)) === hex(t.x), "Wrong funding state");
  const {branch=0,index=0}=approved.funding;
  return withAddressKey(entropy, t.b, branch, index, async (secret, change) => {
    const raw = await fundSecond(approved, messages, locks, deposit, secret, change);
    const jointId = transaction(unhex(raw)).id;
    if(approved.operator){
      const p=approved.funding;
      const input={txid:p.txid,vout:p.vout,amount:BigInt(p.amount),script:deposit.anchor.script};
      const plan={chain:t.b,input,joint:t.second.script,amount:t.second.amount,
        networkFee:BigInt(p.fee),limit:BigInt(p.maxFee),
        change:"0014"+hex(keyScript(change).slice(3,23))};
      requireThat(verifyPayment(plan,raw)===jointId,"Unverified funding transaction");
    }
    const existing = await withCheckpoint(entropy,recordId(messages[1].id),async stored=>{
      requireThat(stored.raw === raw && stored.jointId === jointId, "Conflicting lock");
      return stored.raw;
    },true);
    if (existing) return existing;
    await checkpoint(entropy, recordId(messages[1].id), keys.share, {
      network: "regtest", chain: t.a, branch: "refund", vout: 0, jointId,
      amount: String(t.second.amount), fee: approved.funding.maxFee,
      destination: "0014" + hex(keyScript(change).slice(3,23)),
      spendId: t.refundSpend.id, peer: hex(t.y), signer: hex(t.follower),
      joint: hex(t.joint), digest: hex(spendDigest(t.a,t.refundSpend)),
      encrypted: hex(t.refundCipher), lockKey: hex(keys.lock),
      approved: {...approved, secondTxid: jointId}, messages, raw,
    });
    return raw;
  });
}

export async function resumeClaim(entropy, bid, release, locks) {
  return withCheckpoint(entropy, recordId(bid), async (t,share) => {
    requireThat(t.messages[1].id === bid && t.approved.secondTxid === t.jointId &&
      transaction(unhex(t.raw)).id === t.jointId, "Wrong funding record");
    const lock = unhex(t.lockKey,32);
    try {
      return await claimSignatures(t.approved,[...t.messages,release],locks,{lock,share});
    } finally {
      lock.fill(0);
    }
  });
}

export async function claimSignatures(approved, messages, locks, keys) {
  requireThat(messages.length === 6, "Missing lock release");
  const { a, leader, follower, x, claim, release } = await verifyLocks(
    approved,
    messages,
    locks,
  );
  requireThat(
    locks[1].anchor.txid === approved.secondTxid && locks[1].anchor.vout === 0,
    "Wrong second lock",
  );
  return signClaim(approved,{a,leader,follower,x,claim,release},keys);
}

export async function operatorClaim(approved,messages,keys) {
  requireThat(messages.length===6,"Missing release");
  checkLocalBid(approved,messages,keys);
  const t=await inspectOperator(approved,messages);
  const sigs=await signClaim(approved,t,keys);
  const {signedBytes}=await import("./swap-sign.mjs");
  return {txid:t.claim.id,raw:hex(signedBytes(t.claim,[new Uint8Array(),...sigs.map(s=>unhex(s)),t.claim.script]))};
}

async function signClaim(approved,{a,leader,follower,x,claim,release},keys) {
  requireThat(
    hex(ec.getPublicKey(keys.lock)) === hex(follower) &&
      hex(ec.getPublicKey(keys.share)) === hex(x),
    "Wrong local keys",
  );
  const revealed = await decrypt(
    leader,
    keys.share,
    spendDigest(a, claim),
    release,
  );
  const first = concat(revealed, bytes(a === "XBT" ? 33 : 1));
  verifySig(a, claim, leader, first);
  const last = signLockSpend(a, claim, keys.lock, {
    chain: a,
    leader,
    follower,
    txid: claim.txid,
    vout: claim.vout,
    prevAmount: claim.prevAmount,
    sequence: 0,
    destination: unhex("0014" + approved.destination),
    maxFee: claim.prevAmount - claim.outputs[0].amount,
  });
  return [hex(first), hex(last)];
}

export async function refundReply(approved, messages, keys) {
  return buildReply(approved,messages,keys,inspect);
}
export async function operatorRefundReply(approved,messages,keys) {
  checkLocalBid(approved,messages,keys);
  return buildReply(approved,messages,keys,inspectOperator);
}
function checkLocalBid(approved,messages,keys) {
  // The lock and share are checked against their proven public keys before
  // signing. Also bind the private journal's identity and view when supplied.
  requireThat((keys.identity === undefined || hex(ec.getPublicKey(keys.identity)) === approved.taker) &&
    (keys.view === undefined || hex(keys.view) === hex(decode(messages[1].payload,5)[7])),
    "Wrong local keys");
}
async function buildReply(approved,messages,keys,verify) {
  requireThat(messages.length === 3, "Unexpected negotiation stage");
  const { a, leader, follower, x, y, refund, refundSpend } = await verify(
    approved,
    messages,
  );
  requireThat(
    hex(ec.getPublicKey(keys.lock)) === hex(follower) &&
      hex(ec.getPublicKey(keys.share)) === hex(x),
    "Wrong local keys",
  );
  const signature = signLockSpend(a, refund, keys.lock, {
    chain: a,
    leader,
    follower,
    txid: refund.txid,
    vout: refund.vout,
    prevAmount: refund.prevAmount,
    sequence: refund.sequence,
    destination: refund.outputs[0].script,
    maxFee: refund.prevAmount - refund.outputs[0].amount,
  });
  const encrypted = await encrypt(keys.lock, y, spendDigest(a, refundSpend));
  return encode(8, unhex(messages[1].id, 28), encrypted, signature);
}
