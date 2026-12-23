import {decode} from "./message-decode.mjs";
// Verify both layers. A relay event signer can differ from the inner SMSG maker.
import { sha256, ripemd160, secp256k1 as ec, schnorr } from "./crypto-lib.js";
import { hex, unhex, concat } from "./transaction.mjs";

const utf8 = (s) => new TextEncoder().encode(s);
const read = (b) => b.reduceRight((v, n) => v * 256 + n, 0);
const hash160 = (b) => ripemd160(sha256(b));
const check = (ok) => {
  if (!ok) throw Error("Invalid BasicSwap envelope");
};

const tagHash = sha256(utf8("Particl SMSG 2.3"));
export function signedHash(header, recipient, payload) {
  check(header.length === 64 && header[0] === 2 && header[1] === 3 && recipient.length === 33);
  return sha256(concat(tagHash, tagHash, header, recipient, payload));
}

// Only a locally configured bridge policy can require Particl work. Plain
// Nostr does not relay into Particl. NIP-13 is independent of this work.
export async function verifyWork(raw, compact) {
  check(Number.isInteger(compact) && compact > 0 && compact <= 0xffffffff && raw.length > 108);
  const shift = BigInt(8 * ((compact >>> 24) - 3));
  const target = BigInt.asUintN(256, BigInt(compact & 0x7fffff) << shift);
  const nonce = raw.slice(4, 8);
  const key = await crypto.subtle.importKey("raw", concat(...Array(8).fill(nonce)),
    {name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const work = new Uint8Array(await crypto.subtle.sign("HMAC",key,raw.slice(4)));
  check(target > 0n && hex(work.slice(0,4)) === hex(raw.slice(0,4)) &&
    BigInt("0x"+hex(work.reverse())) <= target);
}
export async function openEvent(event, recipient, now, requiredWork) {
  const { id, pubkey, created_at, kind, tags, content, sig } = event;
  check(
    kind === 4859 &&
      typeof content === "string" &&
      content.length <= 90000 &&
      Number.isSafeInteger(now) &&
      Number.isSafeInteger(created_at) &&
      created_at <= now + 60 &&
      created_at > now - 86400 * 7 &&
      Array.isArray(tags) &&
      tags.length <= 8 &&
      tags.every(
        (t) =>
          Array.isArray(t) &&
          t.length <= 4 &&
          t.every((s) => typeof s === "string" && s.length <= 128),
      ),
  );
  const tag = (k) => tags.filter((t) => t[0] === k).map((t) => t[1]);
  check(
    tag("t").length === 1 &&
      tag("t")[0] === "bsx" &&
      tag("expiration").length === 1,
  );
  const eventHash = sha256(
    utf8(JSON.stringify([0, pubkey, created_at, kind, tags, content])),
  );
  check(
    hex(eventHash) === id &&
      schnorr.verify(unhex(sig, 64), eventHash, unhex(pubkey, 32)),
  );
  const raw = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
  const headerSigned = raw[9] === 3;
  const bound = headerSigned || raw[9] === 2;
  check(
    raw.length >= 124 &&
      raw[8] === 2 &&
      (bound || raw[9] === 1) &&
      raw[10] === 0 &&
      read(raw.slice(104, 108)) === raw.length - 108 &&
      raw[39] >= 2 &&
      raw[39] <= 3,
  );
  const expiration = Number(tag("expiration")[0]);
  const stamp = raw.slice(11, 19),
    sent = read(stamp),
    ttl = read(raw.slice(19, 23));
  check(
    Number.isSafeInteger(sent) &&
      sent <= now + 60 &&
      sent <= created_at + 60 &&
      ttl > 0 &&
      ttl <= 7 * 86400 &&
      sent + ttl > now &&
      Number.isSafeInteger(expiration) &&
      String(expiration) === tag("expiration")[0] &&
      expiration > now && expiration <= sent + ttl,
  );
  if (requiredWork !== undefined) await verifyWork(raw,requiredWork);
  const iv = raw.slice(23, 39),
    cipher = raw.slice(108);
  const point = ec.getSharedSecret(recipient, raw.slice(39, 72));
  const material = new Uint8Array(
    await crypto.subtle.digest("SHA-512", sha256(point)),
  );
  point.fill(0);
  let plain;
  try {
    const mac = await crypto.subtle.importKey(
      "raw",
      material.subarray(32),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const data = bound
      ? concat(raw.slice(8, 72), raw.slice(104))
      : concat(stamp, iv, cipher);
    check(await crypto.subtle.verify("HMAC", mac, raw.slice(72, 104), data));
    const aes = await crypto.subtle.importKey(
      "raw",
      material.subarray(0, 32),
      "AES-CBC",
      false,
      ["decrypt"],
    );
    plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-CBC", iv }, aes, cipher),
    );
  } finally {
    material.fill(0);
  }
  check(
    plain.length > 91 &&
      plain[0] === 249 &&
      plain[1] === 0 &&
      plain[22] >= 31 &&
      plain[22] <= 34 &&
      read(plain.slice(87, 91)) === plain.length - 91,
  );
  const payload = plain.slice(91);
  const body = !headerSigned && bound
    ? concat(raw.slice(8, 10), stamp, ec.getPublicKey(recipient), payload)
    : payload;
  const digest = headerSigned ? signedHash(raw.slice(8,72),ec.getPublicKey(recipient),payload) : sha256(sha256(body));
  const compact = plain.slice(23, 87);
  const signer = ec.recoverPublicKey(
    concat(Uint8Array.of(plain[22] - 31), compact),
    digest,
    { prehash: false },
  );
  check(
    hex(hash160(signer)) === hex(plain.slice(2, 22)) &&
      ec.verify(compact, digest, signer, {
        prehash: false,
        lowS: true,
        format: "compact",
      }),
  );
  if (expiration !== sent + ttl) {
    check(payload[0] === 1);
    const duration = decode(hex(payload), 1, "iiiiiiiiii----iiii-ibb")[7];
    if (duration === BigInt(ttl)) {
      // The maker sets relay expiry before signing the SMSG envelope.
      // Allow up to five seconds of preparation, never a later expiry.
      check(ttl >= 3600 && sent + ttl - expiration <= 5);
    } else {
      // Short offers retain an hour-long envelope and an exact signed cutoff.
      check(ttl === 3600 && duration >= 600n && duration < 3600n &&
        expiration === sent + Number(duration));
    }
  }
  return {
    id: hex(concat(stamp.reverse(), ripemd160(raw.slice(8)))),
    sent,
    ttl,
    signer: hex(signer),
    payload: hex(payload),
    bound,
    ...(headerSigned ? {headerSigned:true} : {}),
  };
}
