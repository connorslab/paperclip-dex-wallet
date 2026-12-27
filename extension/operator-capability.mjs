import {minimumLock,startRestriction} from "./lock-policy.mjs";
// Read-only transport eligibility. Pass the original offer, before partial-fill
// sizing, and the maker recovered during independent review. Never authorizes funds.
import { channel } from "./broadcast.mjs";
import { secp256k1 as ec, sha256 } from "./crypto-lib.js";
import { openEvent } from "./envelope.mjs";
import { fundingCoordinator } from "./joint-payment.mjs";
import { decode, hasDirectNostr, hasOfferTime, fillAmount, utxoMinimum, utxoProtocol, verifyOfferEvent } from "./peer.mjs";
import { concat, unhex } from "./transaction.mjs";

const domain = new TextEncoder().encode("bsx/nostr/bound-replies/2.2\0");
const evm = coin => coin === "ETH" || coin === "USDC";
const utxo = coin => ["BTC", "XBT", "LTC"].includes(coin);

// Mirror the operator's fixed-price fill, CSV and fee checks. Recipient
// ownership, node evidence, approval and operational gates remain separate.
function supported(o, fields, direct, requested) {
  if (startRestriction(o) || o.unit !== 2 || o.lock > 345600 || o.flexible !== false ||
      typeof o.variable !== "boolean") return false;
  const full = BigInt(o.receive), payment = BigInt(o.send), minimum = BigInt(o.minimum);
  if (minimum < 1n || minimum > full || payment < 1n) return false;
  let receive = o.variable ? minimum : full;
  if (direct) {
    if(requested!==undefined)receive=BigInt(requested);
    if (o.lock < minimumLock(o) || fields[15] > 100000n || fields[16] > 100000n) return false;
    const fee = (fields[15] * 150n + 999n) / 1000n;
    if (receive - 2n * fee < 546n || receive - fee - 12n < 546n) return false;
    const send = fillAmount(full, payment, minimum, o.variable, receive);
    if (send < utxoMinimum(o.pay)) return false;
    fundingCoordinator(o.pay, send);
    return true;
  }
  return Boolean(evmOfferFill(o,requested));
}

// The signed offer may be larger than the fill shown in the DEX review.
export function evmOfferFill(o,requested) {
  const full = BigInt(o.receive), payment = BigInt(o.send), minimum = BigInt(o.minimum);
  let receive = o.variable ? minimum : full;
  const paying = evm(o.pay);
  const asset = paying ? o.pay : o.get, coin = paying ? o.get : o.pay;
  if (!evm(asset) || !utxo(coin) || o.lock < minimumLock(o)) return false;
  const floor = asset === "ETH" ? 500000n : 100000000n;
  if(requested!==undefined)receive=BigInt(requested);
  else if (o.variable) {
    const needed = ((paying ? floor : utxoMinimum(coin)) * full + payment - 1n) / payment;
    if (paying && receive < utxoMinimum(coin)) receive = utxoMinimum(coin);
    if (receive < needed) receive = needed;
  }
  const send = fillAmount(full, payment, minimum, o.variable, receive);
  const atoms = paying ? send : receive;
  if (!paying) fundingCoordinator(coin, send);
  if ((paying ? receive : send) < utxoMinimum(coin) || atoms < floor ||
      atoms > (asset === "ETH" ? 1000000000n : 1500000000000n)) return false;
  return {...o, receive:String(receive), send:String(send)};
}

// Stock 2.1 offers have no extra tags. verifyOfferEvent authenticates
// the exact terms and a direct Nostr route. Never downgrade a bound offer.
export async function compatible(terms,event,maker,now,settlement=false,requested) {
  try {
    const o=structuredClone(terms),e=structuredClone(event);
    const direct=utxo(o.pay)&&utxo(o.get);
    if(!direct&&!(settlement&&o.kind===7&&o.lock>=minimumLock(o)&&
      (utxo(o.pay)&&evm(o.get)||utxo(o.get)&&evm(o.pay))))return false;
    if(o.pay===o.get||!hasOfferTime(o.expires,now))return false;
    if(e.tags.some(t=>t[0]==="bsx-bound"))return eligible(o,e,maker,now,requested);
    const msg=await openEvent(e,unhex(channel,32),now);
    const fields=direct?decode(msg.payload,1):decode(msg.payload,1,"iiiiiiiiii------ii-ibb");
    return !msg.bound&&msg.id===o.id&&msg.signer===maker&&
      msg.ttl===Math.max(3600,Number(fields[7]))&&fields[7]<=172800n&&
      await verifyOfferEvent(o,e,now)===maker&&supported(o,fields,direct,requested);
  }catch{return false}
}

export async function eligible(terms, event, maker, now, requested) {
  try {
    // Snapshot both inputs before awaiting crypto. Neither the caller nor an
    // outer relay signature can assert the inner sender's capabilities.
    const o = structuredClone(terms), e = structuredClone(event);
    if (!Number.isSafeInteger(now) || now <= 0 || !Number.isSafeInteger(o.expires) ||
        !hasOfferTime(o.expires,now) || typeof maker !== "string" ||
        !/^(02|03)[0-9a-f]{64}$/.test(maker)) return false;
    const tags = e.tags.filter(t => t[0] === "bsx-bound");
    if (tags.length !== 1 || tags[0].length !== 3 || tags[0][1] !== "2.2") return false;
    const msg = await openEvent(e, unhex(channel, 32), now);
    if (!msg.bound || msg.signer !== maker || msg.id !== o.id ||
        await verifyOfferEvent(o, e, now) !== maker) return false;
    const direct = utxoProtocol(o.get, o.pay) !== null;
    const fields = decode(msg.payload, 1,
      direct ? "iiiiiiiiii----iiii-ib" : "iiiiiiiiii------ii-ibb");
    if (!hasDirectNostr(fields[21]) || fields[7] < 600n || fields[7] > 172800n ||
        msg.ttl !== Math.max(3600, Number(fields[7])) || !supported(o, fields, direct, requested)) return false;

    // The offer channel is public. The maker's additional compact signature
    // commits to this exact ciphertext ID and Nostr publisher.
    const digest = sha256(concat(domain, unhex(msg.id, 28), unhex(e.pubkey, 32)));
    return ec.verify(unhex(tags[0][2], 64), digest, unhex(maker, 33),
      {prehash: false, lowS: true, format: "compact"}) === true;
  } catch {
    return false;
  }
}
