import { ripemd160, sha256, secp256k1 as ec } from "./crypto-lib.js";
import { hex, unhex } from "./transaction.mjs";
import { accountPaths, layout, withFundingAccount, publicAccounts } from "./vault.mjs";

import {alphabet,segwit} from "./browser-net/segwit.mjs";
export {segwit};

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
