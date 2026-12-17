// XBT header hashing ported from helper/headers.py. See BASICSWAP-LICENSE.
import {bytes, check, hex, reverse, sha} from "./bytes.mjs";

// BLAKE2b-256 for the short inputs in XBT header hashing.
const IV = [
  0x6a09e667f3bcc908n,0xbb67ae8584caa73bn,0x3c6ef372fe94f82bn,0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,0x9b05688c2b3e6c1fn,0x1f83d9abfb41bd6bn,0x5be0cd19137e2179n
];
const schedule = [
  "0123456789abcdef","ea489fd61c02b753","b8c052fdae367194","7931dcbe265a40f8",
  "905724afe1bc683d","2c6a0b834d75fe19","c51fed4a0763928b","db7ec13950f4862a",
  "6fe9b308c2d714a5","a2847615fb9e3cd0"
].map(s => Array.from(s,c => parseInt(c,16)));
const word = n => BigInt.asUintN(64,n);
const rot = (n,r) => word((n >> r) | (n << (64n-r)));
export function blake(s) {
  const input = bytes(s);
  check(input.length > 0 && input.length <= 160);
  const h = IV.slice();
  h[0] ^= 0x01010020n;
  for (let p=0; p<input.length; p+=128) {
    const block = new DataView(new ArrayBuffer(128));
    new Uint8Array(block.buffer).set(input.subarray(p,p+128));
    const m = Array.from({length:16},(_,i)=>block.getBigUint64(i*8,true));
    const v = h.concat(IV);
    v[12] ^= BigInt(Math.min(input.length,p+128));
    if (p+128 >= input.length) v[14] = word(~v[14]);
    function mix(a,b,c,d,x,y) {
      v[a]=word(v[a]+v[b]+m[x]); v[d]=rot(v[d]^v[a],32n);
      v[c]=word(v[c]+v[d]); v[b]=rot(v[b]^v[c],24n);
      v[a]=word(v[a]+v[b]+m[y]); v[d]=rot(v[d]^v[a],16n);
      v[c]=word(v[c]+v[d]); v[b]=rot(v[b]^v[c],63n);
    }
    for (let r=0; r<12; r++) {
      const z=schedule[r%10];
      for (let i=0; i<4; i++) mix(i,4+i,8+i,12+i,z[2*i],z[2*i+1]);
      for (let i=0; i<4; i++) mix(i,4+(i+1)%4,8+(i+2)%4,12+(i+3)%4,z[8+2*i],z[9+2*i]);
    }
    for (let i=0;i<8;i++) h[i] ^= v[i]^v[i+8];
  }
  return h.slice(0,4).map(n=>reverse(n.toString(16).padStart(16,"0"))).join("");
}

const tags = new Map();
async function tagged(tag, payload) {
  if (!tags.has(tag)) tags.set(tag,sha(hex(new TextEncoder().encode(tag))));
  return sha((await tags.get(tag)).repeat(2)+payload);
}
export async function extendedHash(s) {
  const raw = bytes(s,164);
  const prev = reverse(s.slice(8,72)), key = s.slice(224,256);
  const h1 = await tagged("Bitcoin block header 1",s.slice(0,8)+prev+s.slice(256,264)+
    s.slice(72,144)+"00"+s.slice(144,152)+s.slice(216,220)+"0000"+s.slice(220,224)+
    await tagged("Bitcoin block hash PoW XOR key",key));
  const hook = await tagged("Merge-mining hook",h1+"00".repeat(32)+s.slice(264));
  const inner = blake("00000000"+hook+s.slice(176,208));
  const nonce = s.slice(152,168), third = s.slice(168,176), offset = s.slice(208,216);
  const tail = nonce+offset+third+inner, profile = raw[110]&3;
  let payload;
  if (!profile) {
    const hidden = await tagged("Bitcoin prevblock header, hashed",prev);
    payload = "00".repeat(6)+hidden.slice(12)+tail;
  } else if (profile===1) payload = nonce+third+offset+inner+hook;
  else payload = "00".repeat(profile===2 ? 48 : 80)+hook+tail;
  const digest = blake(payload);
  if (!/[1-9a-f]/.test(key)) return digest;
  const mask = BigInt("0x"+await tagged("Bitcoin block hash PoW XOR mask",key));
  return (BigInt("0x"+digest)^BigInt.asUintN(256-raw[111],mask)).toString(16).padStart(64,"0");
}
