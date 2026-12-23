import {hex} from "./transaction.mjs";
import {sha256} from "./crypto-lib.js";

export const depositKey=d=>"deposit-"+hex(sha256(new TextEncoder().encode(d.chain+"/"+d.address)));

// A closed popup, delayed provider reply or pending balance must not offer
// another transfer. Only a finalized balance can clear the saved target.
export async function depositPending(key,q){
  const store=chrome.storage.local;
  const target=(await store.get(key))[key];
  if(!target||q.unsettled||BigInt(q.available)<BigInt(target))return !!target||!!q.unsettled;
  return navigator.locks.request(key,async()=>{
    const current=(await store.get(key))[key];
    if(current!==target)return !!current;
    await store.remove(key);
    return false;
  });
}

export function requestDeposit(d,q,expires,consent){
  return chrome.runtime.sendMessage({type:"fund-settlement",key:depositKey(d),consent,chain:d.chain,
    from:d.external,to:d.address,value:String(q.shortfall),required:String(q.required),
    expires:Math.min(Date.now()+60000,expires)});
}
