export function check(ok) {
  if (!ok) throw new Error("Wallet check failed");
}
export const integer = (x, lo, hi) => Number.isSafeInteger(x) && x >= lo && x <= hi;
export const hash = s => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export const hex = a => Array.from(a, n => n.toString(16).padStart(2, "0")).join("");
export function bytes(s, size) {
  check(typeof s === "string" && !(s.length % 2) && !/[^a-f0-9]/.test(s) &&
        (size === undefined || s.length === 2 * size));
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; ++i) out[i] = parseInt(s.slice(2*i, 2*i+2), 16);
  return out;
}
export const reverse = s => hex(bytes(s).reverse());
export function little(n, width = 4) {
  check(integer(n, 0, 2 ** (width * 8) - 1));
  return reverse(n.toString(16).padStart(width * 2, "0"));
}
export const sha = async s => hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(s))));
export const txHash = async s => reverse(await sha(await sha(s)));
