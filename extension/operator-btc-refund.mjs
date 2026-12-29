// No submission or message handler. Pass wallet history(script, chain) for height
// hints and the pinned native bridge for evidence. Only signBtcTimeout signs.
// Neither heights nor snapshots may come from a web page or swap peer.
import { sha256, secp256k1 } from "./crypto-lib.js";
import { concat, hex, unhex, transaction } from "./transaction.mjs";
import { isUtxoChain, verifyInclusion, verifySpend } from "./preflight.mjs";
import { lockScript, signedBytes, spendDigest, spendId } from "./swap-sign.mjs";
import { refundScript } from "./rehearsal.mjs";
import { remainingLock } from "./monitor.mjs";
import { recover, verifyEncrypted } from "./adaptor.mjs";
import { decode, inspectOperator } from "./peer.mjs";
import { deriveOperatorKeys, walletScript } from "./engine.mjs";
import { checkUtxoDeposit } from "./trusted-input.mjs";

function check(ok) {
  if (!ok) throw Error("Unverified UTXO refund evidence");
}
const p2wsh = script => "0020" + hex(sha256(script));
const same = (a, b) => hex(a) === hex(b);
const hashType = chain => chain === "XBT" ? 0x21 : 1;

// The extension verifies the extended XBT header. Bitcoin and Litecoin
// both identify their blocks by SHA256d (Litecoin PoW is checked natively).
function verifiedHeader(chain, n) {
  check(isUtxoChain(chain) && n.chain === chain);
  const header = unhex(n.origin, chain === "XBT" ? 164 : 80);
  unhex(n.block, 32);
  check(chain === "XBT" ? n.headerVerified === true :
    n.block === hex(sha256(sha256(header)).reverse()));
  return header;
}

function fresh(observed) {
  const age = Date.now() - observed;
  check(Number.isSafeInteger(observed) && age >= -5000 && age < 60000);
}

function heightOf(history, id) {
  check(Array.isArray(history.rows) && history.rows.length <= 128);
  const matches = history.rows.filter(row => row.txid === id);
  check(matches.length === 1);
  const at = matches[0].height;
  check(Number.isSafeInteger(at) && at > 0 && at < 10000000);
  return at;
}

// The native spend request also returns outputs after a child has spent them.
// The bridge checks PoW, checkpoints, active-chain membership and both UTXO
// views. Bind each Merkle path to its header and require one consistent tip.
async function observe(chain, native, history, id, index, prev, parent) {
  const at = heightOf(history, id);
  const { [chain]: n, observed } = await native({
    type: chain.toLowerCase() + "-spend", txid: id, index, height: at,
  });
  fresh(observed);
  const header = verifiedHeader(chain, n);
  check(n.coinbase === false && n.txid === id && n.index === index &&
    Number.isSafeInteger(n.parentMtp) && n.parentMtp > 0 &&
    Number.isSafeInteger(n.tipMtp) && n.tipMtp >= n.parentMtp);
  if (parent) {
    check(parent.tip === n.hash && parent.height === n.height && parent.tipMtp === n.tipMtp &&
      parent.at < at && parent.parentMtp <= n.parentMtp && parent.block !== n.block);
  }
  const proof = { coin: chain, raw: n.raw, branch: n.branch, pos: n.pos, at,
    height: n.height, tip: n.hash, root: hex(header.slice(36, 68).reverse()) };
  const verify = parent ? verifySpend : verifyInclusion;
  const included = verify(chain, prev, proof, n, 6);
  check(included.txid === id && included.depth === n.depth);
  const tx = transaction(unhex(n.raw)), output = tx.outputs[index];
  check(output && n.script === hex(output.script) && n.amount === String(output.amount));
  check(Array.isArray(n.utxo) && n.utxo.length === 2 &&
    typeof n.utxo[0] === "boolean" && typeof n.utxo[1] === "boolean" &&
    (n.utxo[0] || !n.utxo[1]));
  return { tx, at, observed, floor: n.floor, depth: n.depth, tip: n.hash, height: n.height, block: n.block,
    parentMtp: n.parentMtp, tipMtp: n.tipMtp, unspent: n.utxo[0], available: n.utxo[1] };
}

function signature(chain, sig, digest, key) {
  check(sig.at(-1) === hashType(chain) && secp256k1.verify(sig.slice(0, -1), digest, key,
    { prehash: false, format: "der", lowS: true }));
}

// A txid authenticates the stripped transaction, not its SegWit witness.
function witness(chain, tx, script, sequence, amount, size) {
  const [input] = tx.inputs, w = input.witness;
  check(tx.version === 2 && tx.locktime === 0 && tx.inputs.length === 1 &&
    tx.outputs.length === 1 && !input.script.length && input.sequence === sequence &&
    w?.length === size && same(w.at(-1), script));
  const digest = spendDigest(chain, { ...tx, ...input, script, prevAmount: amount });
  return { w, digest };
}

function mature(parent, child, sequence) {
  // For an already mined child evaluate BIP68 at its parent, not today's tip.
  check(remainingLock(sequence, child.at - parent.at, parent.parentMtp, child.parentMtp) <= 0);
}

async function inspect(t, { history, native, swipe }, purpose) {
  const { a, b, lock, refund, refundSpend, leader, follower } = t;
  const csv = refund.sequence, script = lockScript(leader, follower);
  const back = refundScript(leader, follower, csv);
  check(isUtxoChain(a) && isUtxoChain(b) && a !== b && (!t.second || t.second.chain === b) &&
    t.refundCipher && lock.script === p2wsh(script) &&
    same(refund.script, script) && same(refundSpend.script, back) &&
    refund.id === hex(spendId(refund)) && refundSpend.id === hex(spendId(refundSpend)) &&
    hex(refund.outputs[0].script) === p2wsh(back) && refundSpend.sequence === 1);
  const rows = await history(lock.script, a);
  const first = await observe(a, native, rows, lock.txid, lock.vout, lock);
  const unit = csv & 0x400000 ? "seconds" : "blocks";
  function pending(row, stage) {
    const remaining = Math.max(0, remainingLock(csv, row.depth, row.parentMtp, row.tipMtp));
    const status = !row.available ? stage + "-spend-pending" :
      stage + (remaining ? "-waiting" : "-mature");
    if (purpose === "timeout") {
      check(row.available && remaining === 0);
      return { stage, floor: row.floor, observed: Math.min(first.observed, row.observed) };
    }
    return { status, txid: row.tx.id, depth: row.depth, remaining, unit };
  }
  if (first.unspent) return pending(first, "lock");

  const second = await observe(a, native, rows, refund.id, 0, lock, first);
  mature(first, second, csv);
  const { w, digest } = witness(a, second.tx, script, csv, lock.amount, 4);
  check(!w[0].length);
  signature(a, w[1], digest, leader);
  signature(a, w[2], digest, follower);
  fresh(first.observed);
  if (second.unspent) return pending(second, "refund");
  check(purpose !== "timeout");

  const prev = { txid: refund.id, vout: 0, script: p2wsh(back) };
  const spends = await history(prev.script, a);
  // Only recognize a follower swipe by an independently approved local txid
  // and destination. A swipe never reveals the maker's joint-lock share.
  const maker = spends.rows.some(row => row.txid === refundSpend.id && row.height > 0);
  if (!maker) check(swipe && /^[0-9a-f]{64}$/.test(swipe.txid) && swipe.txid !== refundSpend.id);
  const id = maker ? refundSpend.id : swipe.txid;
  const last = await observe(a, native, spends, id, 0, prev, second);
  const sequence = maker ? 1 : csv;
  mature(second, last, sequence);
  const spend = witness(a, last.tx, back, sequence, second.tx.outputs[0].amount, maker ? 5 : 3);
  const result = { status: maker ? "maker-refund" : "follower-swipe",
    txid: id, depth: last.depth, refundId: refund.id, refundDepth: second.depth };
  if (!maker) {
    check(!spend.w[1].length && /^0014[0-9a-f]{40}$/.test(swipe.destination) &&
      hex(last.tx.outputs[0].script) === swipe.destination);
    signature(a, spend.w[0], spend.digest, follower);
    fresh(first.observed);
    return result;
  }
  check(!spend.w[0].length && hex(spend.w[3]) === "01");
  signature(a, spend.w[1], spend.digest, leader);
  await verifyEncrypted(follower, t.y, spend.digest, t.refundCipher);
  check(spend.w[2].at(-1) === hashType(a));
  // recover() verifies the follower DER signature and the recovered public key.
  const share = await recover(follower, t.y, spend.digest, t.refundCipher, spend.w[2].slice(0, -1));
  try {
    for (const row of [first, second, last]) fresh(row.observed);
    return purpose === "share" ? share.slice() : result;
  } finally {
    share.fill(0);
  }
}

// The maker-refund witness proves inclusion only. Bind the mined transaction
// to an exact input here, even if its own outputs have since been spent.
export async function confirmedInputSpend(chain,input,txid,height,native){
  const snap=await native({type:"maker-refund",coin:chain,txid,height});
  fresh(snap.observed);
  const n=snap[chain],header=verifiedHeader(chain,n),at=n.at;
  check(n.headerVerified===true&&!n.utxo&&(!height||height===at));
  const result=verifySpend(chain,input,{coin:chain,raw:n.raw,branch:n.branch,pos:n.pos,at,
    height:n.height,tip:n.hash,root:hex(header.slice(36,68).reverse())},n,6);
  check(result.txid===txid);
  return {tx:transaction(unhex(n.raw)),proof:{txid,depth:result.depth,block:n.block,height:at}};
}

// Read-only closure for an unfunded follower. The agreed first refund spends
// the lock irrevocably. A funded swap still needs inspect() and the payout.
export async function confirmedMakerRefund(chain,{lock,refund,leader,follower},rows,native){
  check(isUtxoChain(chain)&&refund.id===hex(spendId(refund)));
  let height=0;
  if(rows!==null){
    check(Array.isArray(rows)&&rows.length<=128);
    if(!rows.some(r=>r.txid===refund.id&&r.height>0))return;
    height=heightOf({rows},refund.id);
    check(heightOf({rows},lock.txid)<height);
  }
  const script=lockScript(leader,follower);
  check(lock.script===p2wsh(script)&&same(refund.script,script)&&
    hex(refund.outputs[0].script)===p2wsh(refundScript(leader,follower,refund.sequence)));
  const {tx,proof}=await confirmedInputSpend(chain,lock,refund.id,height,native);
  const {w,digest}=witness(chain,tx,script,refund.sequence,lock.amount,4);
  check(!w[0].length);
  signature(chain,w[1],digest,leader);
  signature(chain,w[2],digest,follower);
  return proof;
}

export function observeBtcRefund(terms, sources) {
  return inspect(terms, sources, "observe");
}

// Recheck the entire path on each use. Caller must wipe the returned bytes.
export async function recoverBtcRefundShare(terms, sources) {
  const share = await inspect(terms, sources, "share");
  if (!(share instanceof Uint8Array)) throw Error("No confirmed maker refund spend");
  return share;
}

// The caller owns the armed gate, session revision, allowed stages, endpoint,
// approval lifetime and journal. Never accept a destination or fee from the UI.
const feeFor = (rate, size) => (BigInt(rate) * BigInt(size) + 999n) / 1000n;
const empty = new Uint8Array();

async function timeoutTerms(raw, s, kind) {
  check(kind === "refund" || kind === "swipe");
  const { approved: a, messages, offer, nonce, funding } = structuredClone(s);
  check(a.network === "main" && a.offer === offer && a.depth === 6 && funding &&
    (messages.length === 5 || messages.length === 6));
  const t = await inspectOperator(a, messages);
  check(isUtxoChain(t.a) && isUtxoChain(t.b) && t.a !== t.b &&
    t.a === a.get && t.b === a.pay && t.second.chain === t.b);
  const destination = await walletScript(raw, t.a);
  check(destination === "0014" + a.destination && hex(t.claim.outputs[0].script) === destination);
  const isRefund = kind === "refund";
  const { refund, refundSpend } = t;
  // The original signatures cover the exact transcript refund. The follower
  // timeout uses the second CSV in the independently reconstructed script.
  const signatures = [decode(messages[2].payload, 7)[10], decode(messages[3].payload, 8)[3]];
  const rate = decode(messages[0].payload, 1)[15];
  // BasicSwap's SegWit dummy swipe witness: marker/flag, count, three lengths,
  // a 72-byte signature, empty ELSE selector and the refund script.
  const size = isRefund ? 150 : 82 + Math.ceil((78 + refundSpend.script.length) / 4);
  const fee = feeFor(rate, size);
  const prevAmount = isRefund ? t.lock.amount : refund.outputs[0].amount;
  check(fee > 0n && fee <= 100000n && prevAmount - fee >= 546n);
  const tx = isRefund ? refund : {
    version: 2, locktime: 0, txid: unhex(refund.id, 32), vout: 0,
    prevAmount, script: refundSpend.script, sequence: refund.sequence,
    outputs: [{ amount: prevAmount - fee, script: unhex(destination, 22) }],
  };
  const out = tx.outputs[0];
  check(out.amount === prevAmount - fee);
  const plan = {
    kind, coin: t.a, offer, asset: a.get, receive: a.receive,
    prevTxid: hex(tx.txid), prevVout: tx.vout, prevAmount: String(prevAmount),
    sequence: tx.sequence, destination: hex(out.script), amount: String(out.amount),
    fee: String(fee), expectedTxid: hex(spendId(tx)),
  };

  return {plan,tx,signatures,t,nonce,funding,isRefund,fee,size};
}

// A pre-broadcast backup lacks the payout record. Only reconstruct the
// deterministic local wallet destination and transaction ID for monitoring.
export async function expectedTimeoutPayout(raw,s){
  const {plan}=await timeoutTerms(raw,s,"swipe");
  return {txid:plan.expectedTxid,destination:plan.destination};
}

async function timeout(raw,s,kind,sources){
  const {plan,tx,signatures,t,nonce,funding,isRefund,fee,size}=await timeoutTerms(raw,s,kind);
  // A recovered journal may already have a spent joint output. Require the
  // exact, confirmed and still unspent joint payment, not a cached receipt.
  unhex(funding.txid, 32);
  const point = { type: t.b.toLowerCase() + "-output", txid: funding.txid, index: 0 };
  const snap = await sources.native(point);
  verifiedHeader(t.b, snap[t.b]);
  const deposit = checkUtxoDeposit(t.b, point, t.second.script, snap);
  check(deposit.amount === t.second.amount && snap[t.b].raw === funding.raw);
  const proof = await inspect(t, sources, "timeout");
  check(proof.stage === (isRefund ? "lock" : "refund") &&
    Number.isSafeInteger(proof.floor) && proof.floor >= 0 && fee >= feeFor(proof.floor, size));
  const observed = Math.min(proof.observed, snap.observed);
  fresh(observed);
  return { plan, tx, signatures, t, nonce, observed };
}

export async function planBtcTimeout(raw, s, kind, sources) {
  return (await timeout(raw, s, kind, sources)).plan;
}

function reviewed(expected, plan) {
  check(Object.keys(expected).every(field => expected[field] === plan[field]));
}

function verifyBytes(context, signed) {
  const { plan, tx, signatures, t } = context;
  const parsed = transaction(unhex(signed.raw));
  check(parsed.id === plan.expectedTxid && signed.txid === parsed.id);
  const isRefund = plan.kind === "refund";
  const { w, digest } = witness(t.a, parsed, tx.script, tx.sequence, tx.prevAmount, isRefund ? 4 : 3);
  if (isRefund) {
    check(!w[0].length && same(w[1], signatures[0]) && same(w[2], signatures[1]));
    signature(t.a, w[1], digest, t.leader);
    signature(t.a, w[2], digest, t.follower);
  } else {
    check(!w[1].length);
    signature(t.a, w[0], digest, t.follower);
  }
  check(hex(signedBytes(tx, w)) === signed.raw);
  return parsed.id;
}

export async function signBtcTimeout(raw, s, plan, sources, valid) {
  check(valid() === true);
  const context = await timeout(raw, s, plan.kind, sources);
  const { t, tx, signatures, observed } = context;
  reviewed(context.plan, plan);
  let stack;
  if (context.plan.kind === "refund") {
    stack = [empty, ...signatures, tx.script];
  } else {
    const keys = await deriveOperatorKeys(raw, context.nonce, context.plan.offer);
    try {
      check(same(secp256k1.getPublicKey(keys.lock), t.follower) &&
        same(secp256k1.getPublicKey(keys.share), t.x));
      reviewed(context.plan, plan);
      fresh(observed);
      check(valid() === true);
      const der = secp256k1.sign(spendDigest(t.a, tx), keys.lock,
        { prehash: false, lowS: true, format: "der" });
      stack = [concat(der, Uint8Array.of(hashType(t.a))), empty, tx.script];
    } finally {
      for (const key of Object.values(keys)) key.fill(0);
    }
  }
  const signed = { txid: context.plan.expectedTxid, raw: hex(signedBytes(tx, stack)) };
  verifyBytes(context, signed);
  fresh(observed);
  check(valid() === true);
  return signed;
}

// Revalidate the journaled witness too, including on an identical retry.
export async function verifyBtcTimeout(raw, s, plan, sources, signed) {
  const context = await timeout(raw, s, plan.kind, sources);
  reviewed(context.plan, plan);
  return verifyBytes(context, signed);
}
