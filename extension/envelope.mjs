// Verify both layers. A relay event signer can differ from the inner SMSG maker.
import { sha256, ripemd160, secp256k1 as ec, schnorr } from "./crypto-lib.js";
import { hex, unhex, concat } from "./transaction.mjs";

const utf8 = (s) => new TextEncoder().encode(s);
const read = (b) => b.reduceRight((v, n) => v * 256 + n, 0);
const hash160 = (b) => ripemd160(sha256(b));
const check = (ok) => {
  if (!ok) throw Error("Invalid BasicSwap envelope");
};

export async function openEvent(event, recipient, now) {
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
  const bound = raw[9] === 2;
  check(
    raw.length >= 124 &&
      raw[8] === 2 &&
      (bound || raw[9] === 1) &&
      raw[10] === 0 &&
      read(raw.slice(104, 108)) === raw.length - 108 &&
      raw[39] >= 2 &&
      raw[39] <= 3,
  );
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
      String(sent + ttl) === tag("expiration")[0],
  );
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
  const body = bound
    ? concat(raw.slice(8, 10), stamp, ec.getPublicKey(recipient), payload)
    : payload;
  const digest = sha256(sha256(body));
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
  return {
    id: hex(concat(stamp.reverse(), ripemd160(raw.slice(8)))),
    sent,
    ttl,
    signer: hex(signer),
    payload: hex(payload),
    bound,
  };
}
