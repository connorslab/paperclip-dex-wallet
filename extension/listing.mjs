import {secp256k1 as ec, sha256} from "./crypto-lib.js";
import {channel} from "./broadcast.mjs";
import {openEvent} from "./envelope.mjs";
import {decode} from "./peer.mjs";
import {concat,hex,unhex} from "./transaction.mjs";

const bytes = s => new TextEncoder().encode(s);
const field = s => concat(Uint8Array.of(s.length),bytes(s));

// PARTInterface uses Bitcoin message magic. A valid outer envelope alone
// does not withdraw a listing. The signed offer reference must match too.
export function revokedId(m,now) {
  const [,ref,sig] = decode(m.payload,11,"bb");
  if(ref.length!==28||sig.length!==65||sig[0]<27||sig[0]>34) return;
  const id=hex(ref), created=Number.parseInt(id.slice(0,16),16);
  if(!Number.isSafeInteger(created)||created>now+60||created+173400<=now)return;
  const hash=sha256(sha256(concat(field("Bitcoin Signed Message:\n"),field(id+"_revoke"))));
  const rec=concat(Uint8Array.of((sig[0]-27)&3),sig.slice(1));
  if(hex(ec.recoverPublicKey(rec,hash,{prehash:false}))===m.signer)return id;
}

export async function activeListing(events,id,maker,now) {
  const key=unhex(channel,32);
  let found=false;
  for(const e of events){
    if(e.content?.length>3400)continue;
    try {
      const m=await openEvent(e,key,now);
      if(m.signer!==maker)continue;
      if(m.payload.startsWith("0b")&&revokedId(m,now)===id)return false;
      if(m.id===id&&m.payload.startsWith("01")){
        const f=decode(m.payload,1,"iiiiiiiiii----iiii-ibb");
        // Same SMSG ID commits to the original encrypted terms.
        found=f[7]>=600n&&f[7]<=172800n&&m.sent+Number(f[7])>now;
      }
    }catch{} // Other recipients and malformed events are not evidence.
  }
  return found;
}

export async function checkListing(s,dispatch) {
  const {offer:id,approved:a}=s;
  const result=await dispatch({type:"nostr-offer",id,maker:a.maker});
  if(result?.active!==true||result.id!==id||result.maker!==a.maker||
     a.expires<=Math.floor(Date.now()/1000))throw Error("Refresh the signed offer before bidding");
}
