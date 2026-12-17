// Local BasicSwap shared wallet. Transcript scalars are big endian. Only
// the local wallet RPC consumes the little-endian form.
import {secp256k1 as ec} from "./crypto-lib.js";
import {ed25519} from "./monero-lib.mjs";
import {deriveOperatorKeys} from "./engine.mjs";
import {sharedMoneroAddress} from "./monero-keys.mjs";
import {decode} from "./peer.mjs";
import {hex,unhex} from "./transaction.mjs";
import {reviewMoneroRounds} from "./monero-bid.mjs";

const P=ed25519.Point;
const scalar=b=>BigInt("0x"+hex(b));
const point=b=>P.BASE.multiply(scalar(b));
const local=msg=>chrome.runtime.sendNativeMessage("xyz.paperclip.dex_wallet",msg);
const check=value=>{if(!value)throw Error("Monero settlement keys do not match the bid")};
const publicKey=bytes=>hex(ec.getPublicKey(bytes));
const bytes=n=>unhex(n.toString(16).padStart(64,"0"),32);
const sum=(a,b)=>bytes((scalar(a)+scalar(b))%P.Fn.ORDER);
export const verifyLocalProof=proof=>local({type:"verify-dleag",proof:hex(proof)});

export async function withMoneroBidKeys(raw,nonce,offer,fn){
  unhex(offer,28);
  const keys=await deriveOperatorKeys(raw,nonce,offer);
  try{
    // Distinct HKDF labels for identity, spend, view and the script lock.
    // A DLEAG witness has to fit in 252 bits on both curves.
    for(const key of [keys.share,keys.view]){
      key[0]&=15;
      check(scalar(key)>=65536n);
    }
    check(hex(keys.share)!==hex(keys.view));
    return await fn(keys);
  }finally{for(const k of Object.values(keys))k.fill(0)}
}

export async function moneroProposal(keys,kind,prover=local){
  check(kind===5||kind===7);
  const result=await prover({type:"prove-dleag",share:hex(keys.share)});
  const proof=unhex(result.proof,48893);
  check(hex(proof.subarray(0,33))===publicKey(keys.share)&&
    hex(proof.subarray(33,65))===point(keys.share).toHex());
  return {proof,viewShare:keys.view.slice(),...(kind===5?{lockKey:publicKey(keys.lock)}:{})};
}

function readView(history,pin){
  const raw=history.find(row=>row.id===pin.parent)?.payload;
  const type=parseInt(raw?.slice(0,2),16);
  const schema=({17:"ibiiibbbb",18:"bbbbb",13:"bbbbb"})[type];
  const value=decode(raw,type,schema,false)[type===5||type===17?7:3];
  check(point(value).toHex()===pin.view);
  return value;
}

// Revalidate the full transcript after a restart too. Never use an expired
// negotiation for a new bid. Existing locks need recovery after bid expiry.
export async function withJointWallet(raw,session,revealed,fn,verify=verifyLocalProof){
  const {approved:a,nonce,messages}=structuredClone(session);
  const {pins,next,proofsChecked}=await reviewMoneroRounds(a,messages,verify);
  check(!next&&proofsChecked===2&&a.bid===pins.bid&&a.offer===session.offer);
  return withMoneroBidKeys(raw,nonce,a.offer,async keys=>{
    const leader=a.get==="XMR";
    const mine=leader?pins.leader:pins.follower,other=leader?pins.follower:pins.leader;
    check(a.taker===publicKey(keys.identity)&&mine.adaptor===publicKey(keys.share)&&
      mine.spend===point(keys.share).toHex()&&mine.view===point(keys.view).toHex()&&
      (a.kind===7||mine.lockKey===publicKey(keys.lock)));
    const peerView=readView(messages,other);
    const view=sum(keys.view,peerView);
    let spend;
    try{
      const jointSpend=point(keys.share).add(P.fromBytes(unhex(other.spend,32)));
      const address=sharedMoneroAddress(jointSpend,point(view));
      check(!session.joint||session.joint===address);
      if(revealed!==undefined){
        // An XMR receiver spends after the contract claim. Its counterparty
        // gets the opposite share when the contract is refunded.
        check(revealed instanceof Uint8Array&&revealed.length===32&&scalar(revealed)>8n&&
          scalar(revealed)<P.Fn.ORDER&&publicKey(revealed)===other.adaptor&&
          point(revealed).toHex()===other.spend);
        spend=sum(keys.share,revealed);
        check(point(spend).equals(jointSpend));
      }
      return await fn({address,view:view.reverse(),spend:spend?.reverse(),
        amount:leader?a.receive:a.send,bid:pins.bid,role:leader?"leader":"follower"});
    }finally{view.fill(0);peerView.fill(0);spend?.fill(0)}
  });
}
