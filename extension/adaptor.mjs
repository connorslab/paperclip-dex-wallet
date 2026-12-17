// Single-use instances. No imported host functions, shared memory or I/O.
import binary from "./adaptor-wasm.mjs";
import { secp256k1 } from "./crypto-lib.js";
const compiled = WebAssembly.compile(Uint8Array.from(atob(binary), (c) => c.charCodeAt(0)));
const same = (a, b) => a.length === b.length && a.every((v, i) => b[i] === v);

async function operation(op, signer, encryption, digest, secret, ciphertext, signature) {
  const { exports: wasm } = await WebAssembly.instantiate(await compiled);
  const start = wasm.buffer();
  const write = (offset, data, length) => {
    if (!(data instanceof Uint8Array) || data.length !== length) throw Error("Invalid length");
    new Uint8Array(wasm.memory.buffer, start + offset, length).set(data);
  };
  const read = (offset, length) =>
    new Uint8Array(wasm.memory.buffer, start + offset, length).slice();
  try {
    write(0, crypto.getRandomValues(new Uint8Array(32)), 32);
    if (op === 1 || op === 2) write(32, secret, 32);
    write(64, signer, 33);
    write(97, encryption, 33);
    write(130, digest, 32);
    if (op !== 1) write(162, ciphertext, 196);
    if (op === 3) {
      if (signature.length < 8 || signature.length > 72) throw Error("Invalid DER length");
      write(358, signature, signature.length);
    }
    const result = wasm.execute(op, signature?.length || 0);
    if (!result) throw Error("Adaptor signature check failed");
    if (op === 1) return read(162, 196);
    if (op === 2 && result <= 72) return read(358, result);
    if (op === 3) return read(32, 32);
    if (op === 4) return true;
    throw Error("Invalid adaptor result");
  } finally {
    new Uint8Array(wasm.memory.buffer).fill(0);
  }
}
export const encrypt = (secret, encryption, digest) =>
  operation(1, secp256k1.getPublicKey(secret), encryption, digest, secret);
export const verifyEncrypted = (signer, encryption, digest, ciphertext) =>
  operation(4, signer, encryption, digest, null, ciphertext);
const verify = (sig, digest, signer) => {
  if (!secp256k1.verify(sig, digest, signer, { prehash: false, format: "der", lowS: true }))
    throw Error("Invalid revealed signature");
};
export async function decrypt(signer, secret, digest, ciphertext) {
  const sig = await operation(
    2,
    signer,
    secp256k1.getPublicKey(secret),
    digest,
    secret,
    ciphertext,
  );
  verify(sig, digest, signer);
  return sig;
}
export async function recover(signer, encryption, digest, ciphertext, sig) {
  verify(sig, digest, signer);
  const key = await operation(3, signer, encryption, digest, null, ciphertext, sig);
  if (!same(secp256k1.getPublicKey(key), encryption)) {
    key.fill(0);
    throw Error("Recovered key mismatch");
  }
  return key;
}
