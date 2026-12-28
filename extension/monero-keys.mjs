import {validEntropy} from "./vault.mjs";
// Paperclip XMR v1. Input is the entropy from the English recovery words.
// Domain separation keeps wallet RPC unable to derive any sibling key.
import {ed25519,keccak_256 as k} from "./monero-lib.mjs";
import {hex} from "./transaction.mjs";
const utf=s=>new TextEncoder().encode(s);
export const subaddressCount=100, maxSubaddress=50000;
const order=ed25519.Point.Fn.ORDER;
const alphabet="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const scalar=b=>BigInt("0x"+hex(b.slice().reverse()))%order;
const bytes=n=>Uint8Array.from({length:32},(_,i)=>Number((n>>BigInt(8*i))&255n));
function encode(prefix,spend,view){
  const data=Uint8Array.of(prefix,...spend.toBytes(),...view.toBytes());
  const raw=Uint8Array.of(...data,...k(data).slice(0,4));
  let out="";
  for(let i=0;i<raw.length;i+=8){
    const group=raw.slice(i,i+8);
    let n=BigInt("0x"+hex(group)), block="";
    while(n){block=alphabet[Number(n%58n)]+block;n/=58n}
    out+=block.padStart(group.length===8?11:7,"1");
  }
  return out;
}
export function sharedMoneroAddress(spend,view){
  if(spend.is0()||view.is0()||spend.equals(view)||!spend.isTorsionFree()||!view.isTorsionFree())
    throw Error("Invalid shared Monero address");
  return encode(18,spend,view);
}
export async function withMonero(raw,fn){
  if(!validEntropy(raw))throw Error("Invalid XMR wallet");
  const key=await crypto.subtle.importKey("raw",raw,"HKDF",false,["deriveBits"]);
  const material=new Uint8Array(await crypto.subtle.deriveBits({name:"HKDF",hash:"SHA-256",
    salt:utf("Paperclip DEX"),info:utf("Monero/mainnet/account-0/v1")},key,512));
  const spend=bytes(scalar(material.slice(0,32))),view=bytes(scalar(k(spend)));
  try{
    const B=ed25519.Point.BASE.multiply(scalar(spend));
    const primary=encode(18,B,ed25519.Point.BASE.multiply(scalar(view)));
    const account=hex(new Uint8Array(await crypto.subtle.digest("SHA-256",utf(primary))));
    const subaddress=index=>{
      if(!Number.isInteger(index)||index<1||index>maxSubaddress)throw Error("Invalid subaddress index");
      const data=Uint8Array.of(...utf("SubAddr\0"),...view,0,0,0,0,index,index>>>8,index>>>16,index>>>24);
      const m=scalar(k(data));data.fill(0);
      const D=B.add(ed25519.Point.BASE.multiply(m));
      return encode(42,D,D.multiply(scalar(view)));
    };
    return await fn({primary,account,subaddress,spend,view,password:material.subarray(32)});
  }finally{material.fill(0);view.fill(0);spend.fill(0)}
}
export function publicMonero(raw){
  return withMonero(raw,({primary,account,subaddress})=>({
    primary,account,addresses:Array.from({length:subaddressCount},(_,i)=>subaddress(i+1))
  }));
}
