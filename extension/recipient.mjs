import "./recipient.js";
import {secp256k1 as ec} from "./crypto-lib.js";
import {keccak_256} from "./monero-lib.mjs";
import {hex,unhex} from "./transaction.mjs";
import {verifyOfferEvent} from "./peer.mjs";

export async function verifyRecipient(pending,events,now=Date.now()){
  const r=pending.recipient, offer=pending.offer;
  if(!r||r.expires<=now||r.expires>now+90000||pending.expires<=now||
      r.id!==(offer?.id??null)||(offer&&(offer.kind!==7||(r.role==="pay"?offer.pay:offer.get)!==r.asset)))throw Error();
  if(offer)await verifyOfferEvent(offer,events[offer.id],Math.floor(now/1000));
  const text=globalThis.recipientMessage(r);
  const utf=new TextEncoder();
  const digest=keccak_256(utf.encode("\x19Ethereum Signed Message:\n"+utf.encode(text).length+text));
  const sig=unhex(r.signature.slice(2),65);
  const recovery=sig[64]>=27?sig[64]-27:sig[64];
  if(recovery>1)throw Error();
  const signature=ec.Signature.fromBytes(sig.slice(0,64)).addRecoveryBit(recovery);
  if(signature.hasHighS())throw Error();
  const key=signature.recoverPublicKey(digest).toBytes(false);
  if("0x"+hex(keccak_256(key.slice(1)).slice(-20))!==r.address)throw Error();
  return {network:r.asset==="ETH"?"Ethereum · 1":"Arc · 5042",address:r.address,asset:r.asset,role:r.role??"receive"};
}
