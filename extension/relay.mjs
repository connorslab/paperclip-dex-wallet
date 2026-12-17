// Private regtest transport. Only the disposable test build allows a loopback socket.
import { sha256, ripemd160, secp256k1 as ec, schnorr } from "./crypto-lib.js";
import { concat, hex, unhex } from "./transaction.mjs";
import { openEvent, signedHash } from "./envelope.mjs";

const le = (n) => Uint8Array.of(n, n >>> 8, n >>> 16, n >>> 24);

const digest = (b) => sha256(sha256(b));
export const seconds = () => Math.floor(Date.now() / 1000);

// BasicSwap bound SMSG authenticates the recipient, send time and payload.
// Use unrelated one-time transport keys for the outer Nostr signatures.
export async function sealMessage(from, to, payload, now = seconds(), headerSigned = false) {
  const data = unhex(payload);
  if (![5, 8].includes(data[0])) throw Error("Unexpected outgoing message");
  return seal(from,to,data,now,4096,headerSigned);
}

// The largest split is 11,000 proof bytes plus protobuf fields. With an
// 11 KiB payload, SMSG padding and base64 fit the 16,000-byte event budget.
const moneroProofTypes = [5, 6, 7, 13, 17, 18];
const moneroProofLimit = 11 * 1024;
export async function sealMoneroMessage(from, to, payloadHex, now = seconds(), headerSigned = false) {
  if (typeof payloadHex !== "string" || payloadHex.length > 2 * moneroProofLimit)
    throw Error("Unexpected outgoing Monero message");
  const data = unhex(payloadHex);
  const proof = moneroProofTypes.includes(data[0]);
  if (!proof && ![8, 9, 10, 12, 19].includes(data[0]))
    throw Error("Unexpected outgoing Monero message");
  // prepareMoneroRound supplies the compressed destination as hex.
  const recipient = typeof to === "string" ? unhex(to, 33) : to;
  if (!(recipient instanceof Uint8Array) || recipient.length !== 33)
    throw Error("Expected compressed Monero peer key");
  return seal(from, recipient, data, now, proof ? moneroProofLimit : 4096,headerSigned);
}

export function sealArcBid(from,to,payload,now,headerSigned=false) {
  const data=unhex(payload);
  if(data[0]!==17)throw Error("Expected EVM bid");
  return seal(from,to,data,now,4096,headerSigned);
}
export function sealEscrowTest(from, to, payload, network) {
  const data = unhex(payload);
  if (network !== "regtest" || ![1,17,18,19].includes(data[0]))
    throw Error("Unexpected escrow message");
  return seal(from,to,data,seconds());
}

async function seal(from,to,data,now,limit = 4096,headerSigned=false) {
  if (data.length > limit || now !== now >>> 0)
    throw Error("Unexpected outgoing message");
  const stamp = concat(le(now), le(0)),
    ttl = 3600;
  const r = ec.utils.randomSecretKey(),
    outer = ec.utils.randomSecretKey();
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const version = Uint8Array.of(2, headerSigned ? 3 : 2);
  const header = concat(version, Uint8Array.of(0), stamp, le(ttl), iv, ec.getPublicKey(r));
  const hashToSign = headerSigned ? signedHash(header,to,data) : digest(concat(version,stamp,to,data));
  const signature = ec.sign(hashToSign, from, {
    prehash: false,
    format: "recovered",
    lowS: true,
  });
  signature[0] += 31;
  const plain = concat(
    Uint8Array.of(249, 0),
    ripemd160(sha256(ec.getPublicKey(from))),
    signature,
    le(data.length),
    data,
  );
  const point = ec.getSharedSecret(r, to);
  let material;
  try {
    material = new Uint8Array(
      await crypto.subtle.digest("SHA-512", sha256(point)),
    );
    const aes = await crypto.subtle.importKey(
      "raw",
      material.subarray(0, 32),
      "AES-CBC",
      false,
      ["encrypt"],
    );
    const mac = await crypto.subtle.importKey(
      "raw",
      material.subarray(32),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const cipher = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-CBC", iv }, aes, plain),
    );
    const body = concat(le(cipher.length), cipher);
    const auth = new Uint8Array(
      await crypto.subtle.sign("HMAC", mac, concat(header, body)),
    );
    const wire = concat(header, auth, body);
    const mid = hex(concat(stamp.reverse(), ripemd160(wire)));
    // This private relay does not bridge messages into the Particl network.
    const content = btoa(String.fromCharCode(...new Uint8Array(8), ...wire));
    const pubkey = hex(schnorr.getPublicKey(outer)),
      kind = 4859;
    const tags = [
      ["t", "bsx"],
      ["expiration", String(now + ttl)],
    ];
    const hash = sha256(
      new TextEncoder().encode(
        JSON.stringify([0, pubkey, now, kind, tags, content]),
      ),
    );
    const event = {
      id: hex(hash),
      pubkey,
      created_at: now,
      kind,
      tags,
      content,
      sig: hex(schnorr.sign(hash, outer)),
    };
    return { mid, event };
  } finally {
    r.fill(0);
    outer.fill(0);
    point.fill(0);
    plain.fill(0);
    material?.fill(0);
  }
}

// Each connection requests replay before waiting for a fresh response. Retry
// the same sealed event after disconnects so the peer sees the same bid id.
export function exchange(
  url,
  since,
  recipient,
  accept,
  outgoing,
  timeout = 10000,
) {
  if (
    !/^ws:\/\/127\.0\.0\.1:[1-9]\d{3,4}$/.test(url) ||
    !Number.isSafeInteger(since)
  )
    throw Error("Private relay required");
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const sub = hex(crypto.getRandomValues(new Uint8Array(12)));
    let done = false,
      replayed = false,
      pending = Promise.resolve();
    const seen = new Set();
    const finish = (value, err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.close();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeout);
    ws.onopen = () =>
      ws.send(
        JSON.stringify([
          "REQ",
          sub,
          { kinds: [4859], "#t": ["bsx"], since, limit: 256 },
        ]),
      );
    ws.onclose = ws.onerror = () => finish(null);
    ws.onmessage = ({ data }) => {
      if (typeof data !== "string" || data.length > 100000) return finish(null);
      pending = pending
        .then(async () => {
          if (done) return;
          let frame;
          try {
            frame = JSON.parse(data);
          } catch {
            return;
          }
          if (!Array.isArray(frame) || frame[1] !== sub) return;
          if (frame[0] === "EOSE" && !replayed) {
            replayed = true;
            if (outgoing && outgoing.created_at + 3600 > seconds())
              ws.send(JSON.stringify(["EVENT", outgoing]));
            return;
          }
          if (frame[0] !== "EVENT" || !frame[2] || seen.has(frame[2].id))
            return;
          if (seen.size >= 512) return finish(null);
          let msg;
          try {
            msg = await openEvent(frame[2], recipient, seconds());
          } catch {
            return;
          }
          seen.add(frame[2].id);
          if (msg.sent >= since && (await accept(msg))) finish(msg);
        })
        .catch((e) => finish(null, e));
    };
  });
}
