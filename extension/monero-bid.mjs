import {bidVersion,negotiated} from "./negotiated.mjs";
// Offline BasicSwap adaptor messages only. Callers authenticate envelopes
// separately and pin terms and parent IDs independently of the fragments.
import {secp256k1, sha256} from "./crypto-lib.js";
import {ed25519, keccak_256} from "./monero-lib.mjs";
import {hex, unhex} from "./transaction.mjs";
import {encode, decode, utxoMinimum} from "./peer.mjs";
import {inspectMoneroShare, inspectMoneroParticipants, inspectMoneroSwap} from "./monero-swap.mjs";
import {claimGasRequest} from "./operator-fees.mjs";

const first = 9000, chunk = 11000, size = 48893;
const count = Math.ceil((size - first) / chunk);
const route = new TextEncoder().encode("nostr");
const contractFields = ["lockTx", "lockScript", "refundTx", "refundScript", "refundSpendTx", "refundSignature"];
function check(ok, reason) {
  if (!ok) throw Error(reason);
}
function key(s) {
  const k = unhex(s, 33);
  check(secp256k1.utils.isValidPublicKey(k), "Invalid compressed key");
  return k;
}
function amount(value, coin) {
  check(typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value), "Invalid amount");
  const n = BigInt(value);
  if (coin === "ETH" || coin === "USDC") {
    check(coin === "ETH" ? n >= 500000n && n <= 1000000000n :
      n >= 100000000n && n <= 1500000000000n, "Amount outside EVM limits");
    return n;
  }
  check(coin === "XMR" ? n >= 1000000000n && n <= 0x7fffffffffffffffn :
    n >= utxoMinimum(coin) && n <= 1000000000000000n, "Amount outside chain limits");
  return n;
}
function terms(a) {
  const reverse = a.get === "XMR";
  check(reverse !== (a.pay === "XMR") && ["BTC","XBT","LTC"].includes(reverse?a.pay:a.get) &&
    a.kind === 5 && [8,9].includes(a.protocol) &&
    a.flexible === false, "Unsupported Monero offer");
  // ADS intent uses the original offer order, despite reversed internal bid storage.
  return {reverse, fields:[bidVersion(a), unhex(a.offer,28), 600, amount(a.receive,a.get), amount(a.send,a.pay)]};
}
function viewPoint(share) {
  check(share instanceof Uint8Array && share.length === 32, "Invalid view share");
  // The disclosed swap view share is a big-endian scalar, not a public point.
  const n = BigInt("0x" + hex(share));
  check(n > 8n && n < ed25519.Point.Fn.ORDER, "Invalid view scalar");
  return ed25519.Point.BASE.multiply(n).toHex();
}
function checkProof(proof) {
  check(proof instanceof Uint8Array && proof.length === size, "Invalid DLEAG size");
}
function participant({lockKey, viewShare, proof}) {
  checkProof(proof);
  viewPoint(viewShare);
  return [key(lockKey), viewShare, proof.subarray(0,first)];
}
function destination(s) {
  const hash = unhex(s,20);
  check(hash.some(Boolean), "Invalid script-chain destination");
  return hash;
}

// Type 5 carries the follower proof prefix. The reverse type 12 intent
// carries no keys or proof. Its authenticated ID becomes the bid ID.
export function buildMoneroBid(approved, follower) {
  const {reverse,fields} = terms(approved);
  if (reverse) {
    check(follower === undefined, "Unexpected proof on reverse intent");
    return encode(12,...fields,route);
  }
  return encode(5,...fields,...participant(follower),destination(approved.destination),route);
}

export function buildMoneroFollowerAccept(approved,bid,follower) {
  check(terms(approved).reverse && bid !== approved.offer, "Expected reverse intent");
  return encode(13,unhex(bid,28),...participant(follower),destination(approved.destination));
}

// Type 7 is always the leader, including when the bidder is the leader.
// Contract bytes are supplied verbatim. This codec never signs or approves them.
function contractBytes(contract) {
  return contractFields.map(name => unhex(contract[name]));
}

export const moneroEscrow = "0x7df19AD2321ad2dA0F20e9c1d51378D9eb100eA6";
const text = s => new TextEncoder().encode(s);
function evmTerms(a) {
  const asset = a.pay === "XMR" ? a.get : a.pay;
  check((a.get === "XMR") !== (a.pay === "XMR") && ["ETH","USDC"].includes(asset) &&
    a.kind === 7 && [1,2].includes(a.protocol) && a.flexible === false &&
    (a.gasRequest === undefined || a.get === "XMR" &&
      /^[1-9][0-9]{0,17}$/.test(a.gasRequest) &&
      BigInt(a.gasRequest) <= 20n*BigInt(claimGasRequest(asset))), "Unsupported EVM Monero offer");
  return [bidVersion(a), unhex(a.offer,28), 600, amount(a.receive,a.get), amount(a.send,a.pay)];
}

function evmShare({viewShare,proof}) {
  checkProof(proof);
  viewPoint(viewShare);
  return [viewShare, proof.subarray(0,first)];
}
function claimer(address) {
  check(typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address) &&
    BigInt(address) > 0n, "Invalid EVM claimer");
  return text(address);
}

// Only the XMR payer supplies a claimer. Both directions use bid/accept,
// never ADS intent. Gas requests are outside this fixed-price subset.
export function buildMoneroEvmBid(a,share) {
  return encode(17,...evmTerms(a),a.pay==="XMR"?claimer(a.claimer):null,...evmShare(share),route);
}
export function buildMoneroEvmAccept(a,bid,share) {
  evmTerms(a);
  return encode(18,unhex(bid,28),a.get==="XMR"?claimer(a.claimer):null,
    ...evmShare(share),text(moneroEscrow),a.get==="XMR"&&a.gasRequest?BigInt(a.gasRequest):null);
}
export function buildMoneroLeaderAccept(bid,leader,contract) {
  const payload = encode(7,unhex(bid,28),...participant(leader),...contractBytes(contract));
  check(payload.length <= 65536*2, "Oversized acceptance");
  return payload;
}

function splitType({bid,parent,role,reverse}) {
  unhex(bid,28);
  unhex(parent,28);
  check(typeof reverse === "boolean" && ["follower","leader"].includes(role) &&
    (bid === parent) === (role === "follower" && !reverse), "Wrong split parent");
  return role === "follower" ? 1 : 2;
}

// Build only after sealing the parent, since its ID is a hash of the ciphertext.
export function buildMoneroSplits(context,proof) {
  checkProof(proof);
  const type = splitType(context);
  const bid = unhex(context.bid,28), parent = unhex(context.parent,28);
  return Array.from({length:count},(_,i) => {
    const start = first+i*chunk;
    return encode(6,bid,type,i+1,proof.subarray(start,start+chunk),parent);
  });
}

export function assembleMoneroBidProof(context,prefix,splits) {
  const type = BigInt(splitType(context));
  check(prefix instanceof Uint8Array && prefix.length === first &&
    Array.isArray(splits) && splits.length === count, "Incomplete proof");
  const proof = new Uint8Array(size);
  proof.set(prefix);
  for (let i=0; i<count; i++) {
    const raw = splits[i], start = first+i*chunk;
    check(typeof raw === "string" && raw.length <= (chunk+96)*2, "Oversized split");
    const [,bid,kind,sequence,part,parent] = decode(raw,6,"biibb");
    check(hex(bid) === context.bid && hex(parent) === context.parent && kind === type &&
      sequence === BigInt(i+1) && part.length === Math.min(chunk,size-start), "Wrong proof fragment");
    proof.set(part,start);
  }
  return proof; // framing only
}

// Role always follows the coin paid. Split type follows the message, so an
// EVM-paying bidder is a leader sending BID (1), not BID_ACCEPT (2).
export function moneroRounds(a) {
  if (a.kind === 7) {
    evmTerms(a);
    const paying = a.get === "XMR";
    return [
      {type:17, fromTaker:true, role:paying?"leader":"follower"},
      {type:18, fromTaker:false, role:paying?"follower":"leader"},
    ];
  }
  const {reverse} = terms(a);
  return [
    ...(reverse ? [{type:12, fromTaker:true}] : []),
    {type:reverse?13:5, fromTaker:!reverse, role:"follower"},
    {type:7, fromTaker:reverse, role:"leader"},
  ];
}

export function moneroSplitContext(type,bid,parent) {
  check([5,7,13,17,18].includes(type), "Unexpected proof parent");
  return {bid,parent,reverse:type===13,role:[5,13,17].includes(type)?"follower":"leader"};
}

export function moneroParent(type,a,bid,share) {
  switch (type) {
    case 5: case 12: return buildMoneroBid(a,share);
    case 13: return buildMoneroFollowerAccept(a,bid,share);
    case 7: return buildMoneroLeaderAccept(bid,share,a.contract);
    case 17: return buildMoneroEvmBid(a,share);
    case 18: return buildMoneroEvmAccept(a,bid,share);
    default: throw Error("Unexpected Monero message");
  }
}

function commitment(point) {
  return "0x"+hex(keccak_256(secp256k1.Point.fromHex(point).toBytes(false).subarray(1)));
}

// Decode one complete parent and compare its canonical encoding, including
// fields that must be absent. Return public proposals only. Contract bytes
// are opaque and must be checked independently before pinning them.
function readParent(a,round,bid,parent,raw,splits,proposals) {
  const {type,role} = round;
  const evm = type===17 || type===18;
  const fields = evm ? decode(raw,type,type===17?"ibiiibbbb":"bbbbbi",false) :
    decode(raw,type,type===13?"bbbbb":undefined);
  const index = type===5 || type===17 ? 7 : 3;
  const viewShare = fields[index];
  try {
    const view = viewPoint(viewShare);
    const proof = assembleMoneroBidProof(moneroSplitContext(type,bid,parent),fields[index+1],splits);
    const share = {viewShare,proof};
    const pin = {parent,view,adaptor:hex(proof.subarray(0,33)),spend:hex(proof.subarray(33,65))};
    if (evm) {
      if (role==="follower") {
        proposals.claimer = new TextDecoder().decode(fields[index-1]);
        check(a.claimer===undefined || a.claimer===proposals.claimer, "Changed EVM claimer");
        if(type===18&&fields[6]!==undefined){
          const asset=a.pay==="XMR"?a.get:a.pay;
          check(a.get==="XMR"&&fields[6]>0n&&fields[6]<=20n*BigInt(claimGasRequest(asset)),
            "Excessive EVM claim gas request");
          proposals.gasRequest=String(fields[6]);
        }
      }
    } else {
      pin.lockKey = share.lockKey = hex(fields[index-1]);
      if (role==="follower") {
        proposals.destination = hex(fields[index+2]);
        check(a.destination===undefined || a.destination===proposals.destination, "Changed destination");
      } else {
        proposals.contract = Object.fromEntries(contractFields.map((k,i)=>[k,hex(fields[5+i])]));
        if (a.contract) for (const k of contractFields)
          check(proposals.contract[k]===a.contract[k], "Changed contract");
      }
    }
    if (a[role]) for (const k of Object.keys(pin))
      check(a[role][k]===pin[k], "Changed swap keys or parent");
    check(raw===moneroParent(type,{...a,...proposals},bid,share), "Changed proof parent");
    proposals[role] = pin;
    return proof;
  } finally {
    viewShare?.fill(0);
  }
}

// Ordered authenticated inner messages only. The negotiation layer checks
// time and opens envelopes. Each complete proof must pass the local verifier
// before the next round. Partial batches never advance the transcript.
// Stock makers sign the payload only. Each reply (including each proof
// fragment) must explicitly reference this wallet's authenticated first bid.
// An advertised 2.2 session can never switch formats on a missing reply.
export function moneroEnvelope(a,m) {
  if (!negotiated(a,m)) return false;
  if (m?.bound===true) return true;
  return m?.bound===false && typeof a.offer==="string" && /^[0-9a-f]{56}$/.test(a.offer) && a.stockOffer===a.offer && a.stockBid===a.bid &&
    typeof a.bid==="string" && /^[0-9a-f]{56}$/.test(a.bid) &&
    m.signer===a.maker && m.src===a.maker && m.dst===a.taker &&
    Number.isSafeInteger(m.received) && m.received>=Number.parseInt(a.bid.slice(0,16),16) &&
    typeof m.payload==="string" && m.payload.slice(2,62)==="0a1c"+a.bid;
}

export async function reviewMoneroRounds(a,messages,verifyProof,addressBytes) {
  const rounds = moneroRounds(a);
  check(Array.isArray(messages) && messages.length<=11 && typeof verifyProof==="function",
    "Missing verifier or messages");
  key(a.maker);
  key(a.taker);
  check(a.maker!==a.taker, "Repeated peer");
  const ids = new Set([a.offer]), pins = {}, proofs = {};
  let index=0, completed=0;
  function next(fromTaker) {
    const m=messages[index++];
    check(m, "Incomplete proof batch");
    unhex(m.id,28);
    check(!ids.has(m.id) && moneroEnvelope(a,m) && m.signer===m.src &&
      m.src===(fromTaker?a.taker:a.maker) && m.dst===(fromTaker?a.maker:a.taker),
      "Unexpected envelope");
    ids.add(m.id);
    return m;
  }
  for (const round of rounds) {
    if (index===messages.length) break;
    const {role,fromTaker} = round;
    const m = next(fromTaker);
    if (!completed) {
      check(m.bound===true && (a.stockBid===undefined || a.stockBid===m.id),"Changed local bid");
      pins.bid=m.id;
      check(a.bid===undefined || a.bid===pins.bid, "Wrong bid");
    }
    if (!role) check(m.payload===buildMoneroBid(a), "Changed reverse intent");
    else proofs[role]=readParent(a,round,pins.bid,m.id,m.payload,
      Array.from({length:count},()=>next(fromTaker).payload),pins);
    completed++;
  }
  check(index===messages.length, "Unexpected extra messages");
  const complete=completed===rounds.length;
  if (complete) {
    const keys=[pins.leader.adaptor,pins.follower.adaptor];
    if (a.kind===5) keys.push(pins.leader.lockKey,pins.follower.lockKey);
    check(new Set(keys.map(k=>k.slice(2))).size===keys.length, "Repeated swap key");
    if (addressBytes!==undefined) inspectMoneroSwap(pins,proofs,addressBytes);
    else inspectMoneroParticipants(pins,proofs);
  } else {
    for (const role of Object.keys(proofs)) inspectMoneroShare(pins[role],proofs[role]);
  }
  const evm = complete && a.kind===7 ? {
    chain:[a.pay,a.get].includes("ETH")?1:5042, escrow:moneroEscrow.toLowerCase(),
    claim:commitment(pins.follower.adaptor), refund:commitment(pins.leader.adaptor),
    nonce:"0x"+pins.bid.padStart(64,"0"),
  } : undefined;
  for (const proof of Object.values(proofs)) {
    const digest=hex(sha256(proof));
    const reply=await verifyProof(proof.slice());
    check(reply?.digest===digest, "Unverified DLEAG proof");
  }
  return {pins,evm,next:rounds[completed]??null,proofsChecked:Object.keys(proofs).length,
    lockVerified:false,lockAllowed:false};
}

// Final comparison requires independent pins and a decoded address. Do not
// treat the proposed fields returned by reviewMoneroRounds as approval.
export async function verifyMoneroBid(a,messages,addressBytes,verifyProof) {
  const length=moneroRounds(a).reduce((n,r)=>n+(r.role?1+count:1),0);
  check(Array.isArray(messages) && messages.length===length, "Incomplete Monero bid");
  check(a.bid && a.follower && a.leader && addressBytes instanceof Uint8Array &&
    (a.kind===7 ? a.claimer : a.destination && a.contract), "Missing Monero pins");
  const result=await reviewMoneroRounds(a,messages,verifyProof,addressBytes);
  check(!result.next, "Incomplete Monero bid");
  return Object.freeze({proofVerified:true,lockVerified:false,lockAllowed:false});
}
