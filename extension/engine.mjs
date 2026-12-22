// Independent BTC/XBT taker. Live offers can be reviewed offline. Interactive
// settlement requires regtest nodes and the isolated relay.
import { secp256k1 as ec } from "./crypto-lib.js";
import { channel } from "./broadcast.mjs";
import { minimumLock } from "./lock-policy.mjs";
import { unhex, hex, transaction } from "./transaction.mjs";
import { withAddressKey } from "./vault.mjs";
import { keyScript, signedBytes } from "./swap-sign.mjs";
import { exchange, sealMessage, seconds } from "./relay.mjs";
import { session, resumeJointSpend } from "./recovery.mjs";
import {
  createBid,
  hasOfferTime,
  decode,
  fillAmount,
  verifyOfferEvent,
  inspect,
  refundReply,
  prepareFunding,
  resumeClaim,
  recordId,
} from "./peer.mjs";
import { Monitor, RefreshRequired } from "./monitor.mjs";
import { negotiate as bidProtocol, needsHeader, negotiated } from "./negotiated.mjs";
import { coordination } from "./preflight.mjs";

function check(ok, message) {
  if (!ok) throw Error(message);
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const scriptHash = (pub) => hex(keyScript(pub).slice(3, 23));
export function walletScript(entropy, coin, {branch=0,index=0}={}) {
  return withAddressKey(
    entropy,
    coin,
    branch,index,
    (key) => "0014" + scriptHash(ec.getPublicKey(key)),
  );
}
export function deriveOperatorKeys(entropy,nonce,offer) {
  return derive(entropy,nonce,offer,"main");
}
async function derive(entropy, nonce, offer, network="regtest") {
  const base = await crypto.subtle.importKey("raw", entropy, "HKDF", false, [
    "deriveBits",
  ]);
  const keys = {};
  for (const name of ["identity", "share", "view", "lock"]) {
    const info = new TextEncoder().encode(
      "Paperclip/"+network+"/taker/v1/" + offer + "/" + name,
    );
    const bits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: unhex(nonce, 32), info },
      base,
      256,
    );
    const k = new Uint8Array(bits);
    check(ec.utils.isValidSecretKey(k), "Key derivation failed");
    keys[name] = k;
  }
  return keys;
}
function safeLock(a) {
  return Number.isSafeInteger(a.lock) && Number.isSafeInteger(a.depth) &&
    a.depth >= 2 && a.depth <= 6 &&
    ((a.unit === 1 && a.lock >= 4 * a.depth + 4 && a.lock <= 65535) ||
     (a.unit === 2 && a.lock >= minimumLock(a) && a.lock <= 65535 * 512));
}

// The public event supplies the maker, amount bounds and contract. Never
// accept an address, bid payload, key or network selection from the site.
export async function reviewSettlement(offer, event, requested) {
  const o = structuredClone(offer);
  const maker = await verifyOfferEvent(o, event);
  const {utxoProtocol, utxoMinimum, matchesProtocol} = await import("./peer.mjs");
  const protocol = utxoProtocol(o.get, o.pay);
  check((protocol || o.pay === "XBT") && !o.flexible, "Expected fixed price");
  const receive = requested ?? (o.variable ? o.minimum : o.receive);
  check(typeof receive==="string"&&/^[1-9][0-9]{0,18}$/.test(receive),"Invalid requested amount");
  const amount = fillAmount(BigInt(o.receive), BigInt(o.send), BigInt(o.minimum),
    o.variable, BigInt(receive));
  if (protocol) check(amount >= utxoMinimum(o.pay), "Payment below chain minimum");
  const fee = coordination(o.pay, amount).amount;
  const fill = {...o, receive, send:String(amount)};
  const depth = 6;
  const utxoEligible = matchesProtocol(o.get,o.pay,o.protocol) && o.kind === 5 &&
    o.unit === 2 && o.lock <= 96 * 3600 && safeLock({...o, depth}) && hasOfferTime(o.expires, seconds());
  // Existing popup/rehearsal gate only supports receiving BTC for XBT.
  const eligible = utxoEligible && o.get === "BTC" && o.pay === "XBT";
  let claimFee=null;
  if(utxoEligible){
    const {openEvent}=await import("./envelope.mjs");
    const msg=await openEvent(event,unhex(channel,32),seconds());
    check(msg.id === o.id && msg.signer === maker, "Changed offer event");
    const {15:rate,16:secondRate}=decode(msg.payload,1);
    check(rate>0n&&rate<=100000n&&secondRate>0n&&secondRate<=100000n,"Unsupported fee rates");
    // Both maker refund transactions cost 150 vbytes for a time-based CSV.
    // The claim instead replaces the first refund with a 12-atom buffer.
    const refundFee=(rate*150n+999n)/1000n;
    check(BigInt(receive)-2n*refundFee>=546n,"Insufficient refund after fees");
    claimFee=refundFee+12n;
    check(BigInt(receive)-claimFee>=546n,"Insufficient claim after fees");
  }
  return {fill, maker, depth, fee, eligible, utxoEligible, claimFee};
}

// Rehearse the actual negotiation encoder locally. Deliberately return no
// transportable bid, private material or reusable approval to the caller.
export async function rehearseBid(offer, event) {
  const {fill, maker, eligible} = await reviewSettlement(offer, event);
  check(eligible, "Unsupported swap or insufficient time");
  const {openEvent} = await import("./envelope.mjs");
  const msg = await openEvent(event, unhex(channel,32), seconds());
  const entropy = crypto.getRandomValues(new Uint8Array(32));
  const keys = await derive(entropy, hex(ec.utils.randomSecretKey()), fill.id);
  try {
    const plan = {...fill, network:"regtest", offer:fill.id, maker,
      maxRate:100000, taker:hex(ec.getPublicKey(keys.identity)),
      destination:(await walletScript(entropy,fill.get)).slice(4)};
    const bid = createBid(plan, {...msg,src:maker}, keys, 600, seconds());
    check(bid.startsWith("05"), "Invalid bid encoding");
    return fill;
  } finally {
    entropy.fill(0);
    for (const k of Object.values(keys)) k.fill(0);
  }
}

async function send(s, keys, payload) {
  const { mid, event } = await sealMessage(
    keys.identity,
    unhex(s.approved.maker, 33),
    payload, seconds(), s.approved.kind === 5 && needsHeader(s.approved),
  );
  s.messages.push({
    id: mid,
    src: s.approved.taker,
    dst: s.approved.maker,
    payload,
  });
  s.outbox = event;
}
async function nextPeer(s, relay, key, timeout) {
  const { maker, taker } = s.approved;
  const type = { 2: "07", 4: "09", 5: "0a" }[s.messages.length];
  check(type, "Unexpected stage");
  const match = await exchange(
    relay,
    s.since,
    key,
    async (m) => {
      if (
        m.signer !== maker ||
        (s.approved.kind === 5 && !negotiated(s.approved, m)) ||
        !m.payload.startsWith(type) ||
        s.messages.some((p) => p.id === m.id)
      )
        return false;
      const incoming = { ...m, src: maker, dst: taker };
      try {
        await inspect(s.approved, [...s.messages, incoming]);
      } catch {
        return false;
      }
      return true;
    },
    s.outbox,
    timeout,
  );
  if (!match) return false;
  s.messages.push({ ...match, src: maker, dst: taker });
  delete s.outbox;
  return true;
}

async function negotiate(entropy, s, keys, relay, save, onBid, signal) {
  const a = s.approved;
  if (!s.messages.length) {
    let makerOffer;
    for (let i = 0; i < 4 && !makerOffer; i++) {
      if (i) await pause(1500);
      makerOffer = await exchange(
        relay,
        s.since,
        unhex(channel, 32),
        (m) => m.id === s.offer,
        null,
      );
    }
    check(
      makerOffer && makerOffer.payload.startsWith("01"),
      "Signed offer unavailable",
    );
    a.maker = makerOffer.signer;
    const wire = decode(makerOffer.payload, 1);
    a.kind = Number(wire[10]);
    a.protocol = Number(wire[1]);
    check(a.kind === 5, "Expected adaptor swap");
    a.bidProtocol = await bidProtocol(a, makerOffer);
    a.taker = hex(ec.getPublicKey(keys.identity));
    a.destination = (await walletScript(entropy, a.get)).slice(4);
    const offer = { ...makerOffer, src: a.maker };
    s.messages.push(offer);
    await send(s, keys, createBid(a, offer, keys, 600, seconds()));
    await save();
    await onBid?.(s.messages[1].id);
  }
  while (s.messages.length < 5) {
    if (signal?.aborted) return;
    check(seconds() < s.deadline, "Negotiation expired");
    if (s.messages.length === 3) {
      await send(s, keys, await refundReply(a, s.messages, keys));
    } else if (!(await nextPeer(s, relay, keys.identity, 8000))) {
      await pause(1000);
      continue;
    }
    await save();
  }
}

async function tick(entropy, s, keys, A, B, relay, save, signal) {
  const a = s.approved,
    bid = s.messages[1].id;
  const t = await inspect(a, s.messages);
  const bLock = s.funding && {
    ...t.second,
    txid: transaction(unhex(s.funding)).id,
    vout: 0,
  };
  await Promise.all([
    A.refresh([t.lock.txid, t.refund.id], signal),
    B.refresh([a.funding.txid, ...(bLock ? [bLock.txid] : [])], signal),
  ]);
  const lock = A.find(t.lock.txid);
  if (!lock) return s.funding ? "first lock missing" : "waiting for first lock";
  const firstSpend = await A.spender(t.lock);
  if (firstSpend) {
    if (!bLock) return "closed before funding";
    const spent = await B.spender(bLock);
    if (firstSpend.txid === t.claim.id) {
      return spent ? "settled" : "waiting for maker redemption";
    }
    check(firstSpend.txid === t.refund.id, "Unexpected first lock spend");
    const released = await A.spender({ txid: t.refund.id, vout: 0 });
    if (!released) return "waiting for refund spend";
    check(released.txid === t.refundSpend.id, "Unexpected refund spend");
    if (!s.recovery) {
      s.recovery = hex(
        await resumeJointSpend(entropy, recordId(bid), released),
      );
      await save();
    }
    if (spent) {
      check(
        spent.txid === transaction(unhex(s.recovery)).id,
        "Unexpected second lock spend",
      );
      return "recovered";
    }
    if (!(await B.observe(bLock))) return "awaiting recovery confirmation";
    await A.freshTip();
    signal?.throwIfAborted();
    await B.submit(s.recovery, () => recordSubmission(s, "recovery", B.chain, s.recovery, save));
    return "recovery submitted";
  }
  const first = await A.observe(t.lock);
  if (!first)
    return bLock
      ? "checking first lock spend"
      : "waiting for first lock confirmation";
  const remaining = await A.remaining(lock, t.refund.sequence);
  if (!bLock || !B.find(bLock.txid)) {
    if (bLock && (await B.rpc("getrawmempool")).includes(bLock.txid))
      return "waiting for second lock confirmation";
    if (remaining <= a.margin || seconds() >= s.deadline)
      return "funding paused";
    const p = a.funding;
    const deposit = await B.observe({
      txid: p.txid,
      vout: p.vout,
      amount: BigInt(p.amount),
      script: await walletScript(entropy, a.pay, p),
    }, true);
    if (!deposit)
      return bLock
        ? "checking previous submission"
        : "waiting for wallet input";
    if (!s.funding) {
      s.funding = await prepareFunding(
        entropy,
        a,
        s.messages,
        [first],
        deposit,
        keys,
      );
      await save();
    }
    await A.freshTip();
    if (seconds() >= s.deadline) return "funding paused";
    signal?.throwIfAborted();
    await B.submit(s.funding, () => recordSubmission(s, "fund", B.chain, s.funding, save));
    return "funded";
  }
  const second = await B.observe(bLock);
  if (!second) return "waiting for second lock confirmation";
  if (remaining <= a.margin) return "waiting for refund";
  if (s.messages.length === 5) {
    if (await nextPeer(s, relay, keys.identity, 1700)) await save();
    return "waiting for release";
  }
  const sigs = await resumeClaim(entropy, bid, s.messages[5], [first, second]);
  const raw = hex(
    signedBytes(t.claim, [
      new Uint8Array(),
      ...sigs.map((v) => unhex(v)),
      t.claim.script,
    ]),
  );
  await B.freshTip();
  signal?.throwIfAborted();
  await A.submit(raw, () => recordSubmission(s, "claim", A.chain, raw, save));
  return "claim submitted";
}

// Persist the exact transaction before the first outbound call. A transport
// timeout or restart cannot distinguish a dropped reply from a dropped send.
// Keep watching for confirmations, but never send a second time on absence.
export async function recordSubmission(state, action, chain, raw, save) {
  check(["fund","claim","recovery"].includes(action) &&
    chain === (action==="claim"?state.approved.get:state.approved.pay), "Wrong submission");
  const txid=transaction(unhex(raw)).id;
  const receipts=state.submissions??={};
  const prior=receipts[action];
  if(prior){
    check(prior.chain===chain && prior.txid===txid && prior.raw===raw, "Changed submission");
    throw new RefreshRequired("Submission outcome unknown");
  }
  const receipt = {chain,txid,raw};
  receipts[action] = receipt;
  await save();
  // This callback is only valid inside the preflight, before submission.
  return async () => {
    check(receipts[action] === receipt, "Changed submission");
    delete receipts[action];
    try {
      await save();
    } catch (error) {
      receipts[action] = receipt;
      throw error;
    }
  };
}

// No secret or raw transaction is returned to the caller. Resume uses only
// the saved terms. All irreversible decisions are rebuilt from the two nodes.
export async function run(
  entropy,
  offer,
  { relay, rpc, report, approval, signal, onBid, submitRegtest },
) {
  return navigator.locks.request(
    "paperclip-regtest/" + offer,
    { ifAvailable: true },
    async (lock) => {
      check(lock, "Swap already running");
      let s = await session(entropy, offer);
      const save = () => session(entropy, offer, s);
      if (!s) {
        const a = structuredClone(approval);
        check(
          a?.network === "regtest" &&
            a.offer === offer &&
            safeLock(a) &&
            ["XBT", "BTC", "LTC"].includes(a.get) &&
            ["XBT", "BTC", "LTC"].includes(a.pay) &&
            a.pay !== a.get &&
            Number.isSafeInteger(a.expires) &&
            a.expires > seconds(),
          "Expected approved relative-lock regtest terms",
        );
        const start = {};
        for (const coin of [a.get, a.pay]) {
          const info = await rpc(coin, "getblockchaininfo", []);
          check(
            info.chain === "regtest" && !info.initialblockdownload,
            "Regtest only",
          );
          start[coin] = Math.max(1, info.blocks - 16);
          if(coin===a.pay){
            const p=a.funding;
            const coinInfo=await rpc(coin,"gettxout",[p.txid,p.vout,true]);
            check(coinInfo && Number.isSafeInteger(coinInfo.confirmations) &&
              coinInfo.confirmations>=0 && coinInfo.confirmations<=info.blocks &&
              coinInfo.scriptPubKey.hex===await walletScript(entropy,coin,p) &&
              Math.round(coinInfo.value*1e8)===Number(p.amount),"Funding input unavailable");
            start[coin]=Math.min(start[coin],info.blocks-coinInfo.confirmations+1);
          }
        }
        a.margin = (2 * a.depth + 1) * (a.unit === 2 ? 600 : 1);
        s = {
          network: "regtest",
          revision: 0,
          offer,
          approved: a,
          start,
          messages: [],
          nonce: hex(crypto.getRandomValues(new Uint8Array(32))),
          since: seconds() - 600,
          deadline: Math.min(a.expires, seconds() + 3600),
        };
        await save();
      }
      const keys = await derive(entropy, s.nonce, offer);
      try {
        await negotiate(entropy, s, keys, relay, save, onBid, signal);
        if (signal?.aborted) return "paused";
        const { get, pay, depth } = s.approved;
        const A = new Monitor(get, rpc, s.start[get], depth, submitRegtest);
        const B = new Monitor(pay, rpc, s.start[pay], depth, submitRegtest);
        let last;
        while (!signal?.aborted) {
          let status;
          try {
            status = await tick(entropy, s, keys, A, B, relay, save, signal);
          } catch (e) {
            if (!(e instanceof RefreshRequired)) throw e;
            status = e.message==="Submission outcome unknown"
              ? "submission uncertain · monitoring without resending"
              : "rechecking local chains";
          }
          if (status !== last) await report(status);
          last = status;
          if (
            ["settled", "recovered", "closed before funding"].includes(status)
          )
            return status;
          await pause(1200);
        }
        return "paused";
      } finally {
        for (const key of Object.values(keys)) key.fill(0);
      }
    },
  );
}
