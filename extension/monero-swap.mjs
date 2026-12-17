// Offline public-data checks only. No secrets, RPC, wallet or funding entry point.
// BasicSwap calls its secp256k1 / Ed25519 cross-group proof DLEAG. Its first
// 65 bytes are public keys. Even a correct header says nothing about the proof.
import { secp256k1, sha256 } from "./crypto-lib.js";
import { ed25519, keccak_256 } from "./monero-lib.mjs";
import { concat, hex, unhex } from "./transaction.mjs";
import { decode } from "./peer.mjs";

const proofSize = 48893;
const blocked = Object.freeze({
  proofVerified: false,
  lockVerified: false,
  lockAllowed: false,
  reason: "BasicSwap secp256k1/Ed25519 DLEAG proofs require native verification",
});

function check(ok, why) {
  if (!ok) throw Error(why);
}

// Already authenticated, ordered Nostr messages from one sender. The pinned
// bid and parent IDs must come from the local transcript, not the split rows.
// XmrSplitMessage (type 6), parent-bound protocol, ordinary bid direction.
export function assembleMoneroProof({ bid, parent, role }, initial, splits) {
  unhex(bid, 28);
  unhex(parent, 28);
  check(role === "follower" || role === "leader", "Invalid proof role");
  const follower = role === "follower";
  check(follower === (parent === bid), "Wrong proof parent");
  const first = 9000, chunk = 11000;
  check(initial instanceof Uint8Array && initial.length === first &&
    Array.isArray(splits) && splits.length === Math.ceil((proofSize-first)/chunk),
    "Incomplete proof fragments");
  const proof = new Uint8Array(proofSize);
  proof.set(initial);
  let offset = first;
  for (let i = 0; i < splits.length; i++) {
    const raw = splits[i];
    check(typeof raw === "string" && raw.length <= (chunk+96)*2, "Oversized proof fragment");
    const [, id, type, sequence, part, source] = decode(raw, 6, "biibb");
    check(hex(id) === bid && hex(source) === parent && type === (follower ? 1n : 2n) &&
      sequence === BigInt(i+1), "Unbound proof fragment");
    check(part.length === Math.min(chunk, proofSize-offset), "Invalid proof fragment size");
    proof.set(part, offset);
    offset += part.length;
  }
  check(offset === proofSize, "Incomplete proof");
  return proof; // unverified bytes only
}

function edPoint(bytes) {
  const point = ed25519.Point.fromBytes(bytes, false);
  check(!point.is0() && point.isTorsionFree() && point.toHex() === hex(bytes),
    "Invalid Monero public point");
  return point;
}

export function inspectMoneroShare(expected, proof) {
  check(proof instanceof Uint8Array && proof.length === proofSize, "Invalid DLEAG length");
  const header = new Uint8Array(proof.subarray(0, 65));
  const adaptor = header.subarray(0, 33), spend = header.subarray(33);
  check(hex(adaptor) === expected.adaptor && hex(spend) === expected.spend,
    "DLEAG header differs from transcript");
  check((adaptor[0] === 2 || adaptor[0] === 3) &&
    secp256k1.Point.fromBytes(adaptor).toHex(true) === expected.adaptor,
    "Invalid adaptor point");
  return { spend: edPoint(spend), view: edPoint(unhex(expected.view, 32)) };
}

function joint(a, b) {
  check(!a.equals(b), "Duplicate Monero share");
  const sum = a.add(b);
  check(!sum.is0(), "Cancelling Monero shares");
  return sum.toBytes();
}

// Inputs are independently pinned public keys (canonical lowercase hex) and
// the 69 decoded bytes of the proposed mainnet standard address. No address
// is issued here. Monero stores spend then view, followed by Keccak checksum.
export function inspectMoneroSwap(expected, proofs, addressBytes) {
  check(addressBytes instanceof Uint8Array && addressBytes.length === 69,
    "Invalid Monero address size");
  const body = inspectMoneroParticipants(expected, proofs);
  check(hex(addressBytes) === hex(concat(body, keccak_256(body).subarray(0, 4))),
    "Monero lock address mismatch");
  return blocked;
}

// A negotiation can check the joint points before a separate address pin is
// available. These public bytes alone attest neither a proof nor a payment.
export function inspectMoneroParticipants(expected, proofs) {
  const leader = inspectMoneroShare(expected.leader, proofs.leader);
  const follower = inspectMoneroShare(expected.follower, proofs.follower);
  check(expected.leader.adaptor !== expected.follower.adaptor, "Duplicate adaptor point");
  // View shares are disclosed to the peer and must not double as spend shares.
  for (const party of [leader, follower])
    check(!party.spend.equals(leader.view) && !party.spend.equals(follower.view),
      "Monero spend and view share reuse");
  const spend = joint(leader.spend, follower.spend);
  const view = joint(leader.view, follower.view);
  check(hex(spend) !== hex(view), "Shared view key equals spend key");
  return concat(Uint8Array.of(18), spend, view);
}

// Negative checks only, for a single expected output. The local observer must
// supply a synced tip (last block index), the decoded shared wallet address,
// incoming_transfers and get_transfer_by_txid.transfer with atomic amounts
// normalized to decimal strings before JS number conversion. These reports
// cannot prove inclusion, RingCT amounts or unspent status independently.
export function inspectMoneroLock(expected, proofs, observation) {
  const { txid, amount, firstHeight, minConfirmations } = expected;
  const { addressBytes, synced, tipHeight, transfers, transfer } = observation;
  inspectMoneroSwap(expected, proofs, addressBytes);
  check(unhex(txid, 32).some(Boolean), "Invalid expected lock transaction");
  check(typeof amount === "string" && /^[1-9][0-9]{0,19}$/.test(amount) &&
    BigInt(amount) < 2n**64n, "Invalid atomic amount");
  check([firstHeight, minConfirmations, tipHeight].every(n => Number.isSafeInteger(n) && n > 0) &&
    synced === true, "Invalid lock height or unsynced observer");
  check(Array.isArray(transfers), "Missing incoming outputs");
  const matches = transfers.filter(row => row?.tx_hash === txid);
  check(matches.length === 1 && transfer?.txid === txid, "Missing or ambiguous lock transaction");
  const [output] = matches;
  check(output.amount === amount && transfer.amount === amount &&
    output.spent === false && output.unlocked === true && transfer.type === "in" &&
    transfer.double_spend_seen === false && transfer.unlock_time === 0, "Unsafe lock output");
  const height = output.block_height;
  check(Number.isSafeInteger(height) && height >= firstHeight && height <= tipHeight &&
    transfer.height === height && transfer.confirmations === tipHeight-height+1 &&
    transfer.confirmations >= minConfirmations, "Inconsistent or immature lock");
  return blocked;
}

// Never substitute point validity, matching addresses, a peer-supplied flag,
// or a same-group proof for verification of BOTH entire cross-group proofs.
export function verifyMoneroSwap(expected, proofs, addressBytes) {
  const result = inspectMoneroSwap(expected, proofs, addressBytes);
  throw Error(result.reason);
}

// Only the local operator host may return a proof digest. Snapshot both
// fragments before awaiting I/O. This cannot establish that XMR was locked.
export async function verifyMoneroShares(expected, proofs, addressBytes) {
  const pair={};
  for(const role of ["leader","follower"]){
    check(proofs[role] instanceof Uint8Array && proofs[role].length===proofSize,"Invalid DLEAG length");
    pair[role]=new Uint8Array(proofs[role]);
  }
  inspectMoneroSwap(expected,pair,addressBytes);
  for(const proof of Object.values(pair)){
    const reply=await chrome.runtime.sendNativeMessage("xyz.paperclip.dex_wallet",
      {type:"verify-dleag",proof:hex(proof)});
    check(reply?.digest===hex(sha256(proof)),"Unverified DLEAG proof");
  }
  return Object.freeze({proofVerified:true,lockVerified:false,lockAllowed:false});
}
