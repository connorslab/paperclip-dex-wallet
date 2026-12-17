// Exercise the cryptography without a wallet, spendable outpoint or peer.
import { sha256, secp256k1 as ec } from "./crypto-lib.js";
import {
  lockScript,
  spendDigest,
  spendId,
  fundLock,
  signLockSpend,
  keyScript,
  signJointSpend,
} from "./swap-sign.mjs";
import { encrypt, decrypt, recover, verifyEncrypted } from "./adaptor.mjs";

const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const p2wpkh = (pub) => Uint8Array.of(0, 20, ...keyScript(pub).slice(3, 23));
function sequence(offer) {
  const n = offer.unit === 2 ? Math.ceil(offer.lock / 512) : offer.lock;
  if (![1, 2].includes(offer.unit) || !Number.isInteger(n) || n < 1 || n > 65535)
    throw Error("Unsupported lock");
  return offer.unit === 2 ? n + 0x400000 : n;
}

export function refundScript(a, b, lock) {
  const n = [];
  for (let i = lock; i; i >>>= 8) n.push(i & 255);
  if (n.at(-1) & 128) n.push(0);
  const csv = lock < 17 ? [0x50 + lock] : [n.length, ...n];
  return Uint8Array.of(
    0x63,
    0x51,
    0xb2,
    0x75,
    ...lockScript(a, b),
    0x67,
    ...csv,
    0xb2,
    0x75,
    33,
    ...b,
    0xac,
    0x68,
  );
}

export async function rehearse(offer) {
  if (
    !["BTC", "XBT"].includes(offer.get) ||
    !["BTC", "XBT"].includes(offer.pay) ||
    offer.get === offer.pay ||
    offer.protocol !== 9 ||
    offer.kind !== 5
  )
    throw Error("Unsupported pair or protocol");
  const csv = sequence(offer);
  const newKey = () => ec.utils.randomSecretKey();
  const inputA = newKey(),
    inputB = newKey();
  const [leader, follower, share, refundShare] = Array.from({ length: 4 }, () =>
    ec.utils.randomSecretKey(),
  );
  const a = ec.getPublicKey(leader),
    b = ec.getPublicKey(follower);
  const script = lockScript(a, b),
    refund = refundScript(a, b, csv);
  const keys = [leader, follower, share, refundShare, inputA, inputB];
  function destination() {
    const key = newKey();
    keys.push(key);
    return p2wpkh(ec.getPublicKey(key));
  }
  function fund(chain, k, amount, terms) {
    const prev = {
      txid: random(32),
      vout: 0,
      amount: amount + 5000n,
      script: p2wpkh(ec.getPublicKey(k)),
    };
    const change = newKey();
    keys.push(change);
    return fundLock(chain, k, prev, {
      chain,
      txid: prev.txid,
      vout: 0,
      prevAmount: prev.amount,
      amount,
      fee: 500n,
      maxFee: 500n,
      changeKey: ec.getPublicKey(change),
      ...terms,
    }).id;
  }
  try {
    const joint = ec.Point.BASE.multiply(ec.Point.Fn.fromBytes(share))
      .add(ec.Point.BASE.multiply(ec.Point.Fn.fromBytes(refundShare)))
      .toBytes(true);
    const otherAmount = BigInt(offer.send);
    const chain = offer.get,
      prevAmount = BigInt(offer.receive);
    const outpoint = fund(chain, inputA, prevAmount, { leader: a, follower: b });
    const jointOutpoint = fund(offer.pay, inputB, otherAmount, { joint });
    const tx = (txid, script, sequence, prevAmount, destination) => ({
      txid,
      vout: 0,
      version: 2,
      locktime: 0,
      sequence,
      script,
      prevAmount,
      outputs: [{ script: destination, amount: prevAmount - 500n }],
    });
    const approve = (spend) => ({
      chain,
      leader: a,
      follower: b,
      txid: outpoint.slice(),
      vout: 0,
      prevAmount,
      sequence: spend.sequence,
      destination: spend.outputs[0].script.slice(),
      maxFee: 500n,
    });
    const back = tx(outpoint, script, csv, prevAmount, Uint8Array.of(0, 32, ...sha256(refund)));
    for (const k of [leader, follower]) signLockSpend(chain, back, k, approve(back));

    // Successful settlement releases the follower's share. In the refund
    // path the encrypted refund spend reveals the leader's share instead.
    const claim = tx(outpoint, script, 0, prevAmount, destination());
    signLockSpend(chain, claim, follower, approve(claim));
    const refundSpend = tx(spendId(back), refund, 1, prevAmount - 500n, destination());
    for (const [spend, k, sk] of [
      [claim, leader, share],
      [refundSpend, follower, refundShare],
    ]) {
      const hash = spendDigest(chain, spend);
      const signer = ec.getPublicKey(k),
        encryption = ec.getPublicKey(sk);
      const ct = await encrypt(k, encryption, hash);
      await verifyEncrypted(signer, encryption, hash, ct);
      const sig = await decrypt(signer, sk, hash, ct);
      const decrypted = await recover(signer, encryption, hash, ct, sig);
      keys.push(decrypted);
      const fn = ec.Point.Fn;
      const own = spend === claim ? refundShare : share;
      const jointKey = fn.toBytes(fn.add(fn.fromBytes(own), fn.fromBytes(decrypted)));
      keys.push(jointKey);
      const dest = destination();
      const other = tx(jointOutpoint, keyScript(joint), 0, otherAmount, dest);
      signJointSpend(offer.pay, other, jointKey, {
        chain: offer.pay,
        joint,
        txid: jointOutpoint,
        vout: 0,
        prevAmount: otherAmount,
        sequence: 0,
        destination: dest,
        maxFee: 500n,
      });
    }
    return { chain, sequence: csv };
  } finally {
    keys.forEach((key) => key.fill(0));
  }
}
