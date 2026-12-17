import { ripemd160, sha256, secp256k1 as ec } from "./crypto-lib.js";
import { hex, unhex } from "./transaction.mjs";
import { accountPaths, layout, withFundingAccount, publicAccounts } from "./vault.mjs";

// Native witness version 0 only. Bitcoin and Bitcoin Blake2b share the bc prefix.
const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
export function segwit(program,coin="XBT") {
  if (!(program instanceof Uint8Array) || program.length !== 20) throw Error("Expected a key hash");
  if(!["XBT","BTC","LTC"].includes(coin))throw Error("Unknown network");
  const prefix=coin==="LTC"?"ltc":"bc";
  const hrp=Array.from(prefix,c=>c.charCodeAt(0));
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const data = [0];
  let accumulator = 0, bits = 0, checksum = 1;
  for (const byte of program) {
    accumulator = ((accumulator << 8) | byte) & 4095;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((accumulator >>> bits) & 31);
    }
  }
  for (const value of [...hrp.map(n=>n>>5),0,...hrp.map(n=>n&31),...data,0,0,0,0,0,0]) {
    const high = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; ++i) if ((high >> i) & 1) checksum ^= generators[i];
  }
  checksum ^= 1;
  for (let i = 5; i >= 0; --i) data.push((checksum >>> (5*i)) & 31);
  return prefix+"1" + data.map(x => alphabet[x]).join("");
}

export function destination(coin,address) {
  const data=address.slice(-38,-6);
  if(data.length!==32)throw Error("Invalid address length");
  let n=0n;
  for(const c of data){
    const v=alphabet.indexOf(c);
    if(v<0)throw Error("Invalid address character");
    n=(n<<5n)|BigInt(v);
  }
  const program=unhex(n.toString(16).padStart(40,"0"),20);
  if(segwit(program,coin)!==address)throw Error("Wrong network or checksum");
  return "0014"+hex(program);
}

export async function addresses(raw){
  const all=await publicAccounts(raw);
  const distinct=new Set();
  for(const [coin,pair] of Object.entries(all)){
    for(const item of pair.flat()){
      item.address=segwit(item.program,coin);
      item.script=destination(coin,item.address);
      item.hash=hex(sha256(unhex(item.script)).reverse());
      if(distinct.has(item.hash))throw Error("Repeated key");
      distinct.add(item.hash);
      delete item.program;
    }
  }
  return all;
}

const digest = (path, address) => sha256(new TextEncoder().encode(
  "Paperclip DEX | XBT | mainnet receive check v1 | " + path + " | " + address
));
const opts = { prehash:false, lowS:true, format:"compact" };
export function receiveScript(record) {
  verifyAddress(record);
  return "0014" + hex(ripemd160(sha256(unhex(record.publicKey,33))));
}
export function verifyAddress(record) {
  const {path, address, publicKey, signature} = record;
  const pub = unhex(publicKey,33);
  if (record.network !== "XBT" || ![1,2].some(v => path === accountPaths(v).XBT + "/0/0") ||
      segwit(ripemd160(sha256(pub))) !== address ||
      !ec.verify(unhex(signature,64),digest(path,address),pub,opts)) throw Error("Invalid XBT proof");
  return address;
}
export async function receiveProof(entropy, tracked) {
  return withFundingAccount(entropy, "XBT", (key) => {
    const pub = ec.getPublicKey(key);
    const program = ripemd160(sha256(pub));
    const address = segwit(program);
    const path = accountPaths(layout(entropy)).XBT + "/0/0";
    const watched = hex(sha256(Uint8Array.of(0,20,...program)).reverse());
    if (watched !== tracked.XBT[0] || tracked.BTC.includes(watched)) throw Error("Account mismatch");
    const signature = hex(ec.sign(digest(path,address),key,opts));
    const record = {network:"XBT",address,path,publicKey:hex(pub),signature};
    verifyAddress(record);
    return record;
  });
}
