// Offline script-chain primitives for BasicSwap b9c54fa. Sibling imports
// resolve inside the operator extension. Call only with authenticated terms,
// independently pinned destinations and verified negotiation/DLEAG pins.
// feeRate is the signed script-chain rate (field 15, or 16 on reverse ADS).
// payloads are authenticated inner hex in order, follower 8 then leader 9/10.
// Nothing here checks chain inclusion, maturity, unspent status or grants.
// In particular, issuing 10 requires separate evidence of the XMR payment.
import {secp256k1 as ec, sha256} from "./crypto-lib.js";
import {ed25519} from "./monero-lib.mjs";
import {concat, hex, unhex, transaction, lockOutput} from "./transaction.mjs";
import {keyScript, lockScript, spendDigest, spendId, signedBytes, signLockSpend,
  fundingBytes, fundingDigest, signFundingInput} from "./swap-sign.mjs";
import {coordination} from "./preflight.mjs";
import {refundScript} from "./rehearsal.mjs";
import {minimumLock} from "./lock-policy.mjs";
import {encrypt, verifyEncrypted, decrypt, recover} from "./adaptor.mjs";
import {encode, decode, proven, proofHash, hasDirectNostr} from "./peer.mjs";
import {moneroRounds,moneroEnvelope} from "./monero-bid.mjs";
import {inspectMoneroNegotiation,signedMoneroAmounts} from "./monero-negotiation.mjs";
import {sharedMoneroAddress} from "./monero-keys.mjs";

const bytes = (...values) => Uint8Array.of(...values);
const der = {prehash:false, lowS:true, format:"der"};
const p2wsh = script => concat(bytes(0,32),sha256(script));
function check(ok, why) {
  if (!ok) throw Error(why);
}
function destination(hash) {
  const h = unhex(hash,20);
  check(h.some(Boolean),"Empty payout hash");
  return concat(bytes(0,20),h);
}
function atoms(value) {
  check(["string","number","bigint"].includes(typeof value) &&
    (typeof value!=="number" || Number.isSafeInteger(value)) &&
    /^[1-9][0-9]{0,18}$/.test(String(value)), "Invalid atomic amount");
  return BigInt(value);
}
function terms(a) {
  check(a.kind===5 && a.unit===2 && Number.isSafeInteger(a.lock) &&
    a.lock>=minimumLock(a) && a.lock<=345600 && a.minimum===a.receive && a.variable===false,
    "Unsupported Monero contract terms");
  moneroRounds(a); // fixed fill, supported pair, amount bounds and protocol
  const reverse = a.get==="XMR";
  const chain = reverse?a.pay:a.get, amount = atoms(reverse?a.send:a.receive);
  const bid = unhex(a.bid,28), rate = atoms(a.feeRate);
  check(a.bid!==a.offer && rate<=100000n,"Invalid bid or fee rate");
  const keys = [a.leader.lockKey,a.follower.lockKey,a.leader.adaptor,a.follower.adaptor];
  check(new Set(keys.map(k=>k.slice(2))).size===4 &&
    keys.every(k=>ec.utils.isValidPublicKey(unhex(k,33))),"Invalid or repeated contract key");
  const [leader,follower,y,x] = keys.map(k=>unhex(k));
  const csv = 0x400000 + Math.ceil(a.lock/512);
  const script = lockScript(leader,follower), back = refundScript(leader,follower,csv);
  const fee = size => (BigInt(size)*rate+999n)/1000n;
  return {chain,amount,bid,leader,follower,y,x,csv,script,back,fee,
    payout:destination(a.destination),flag:chain==="XBT"?33:1};
}

function local(pin,keys,needShare=false) {
  check(keys?.lock instanceof Uint8Array && hex(ec.getPublicKey(keys.lock))===pin.lockKey,
    "Wrong lock key");
  if (needShare || keys.share!==undefined) checkShare(pin,keys.share);
}
function checkShare(pin,key) {
  check(key instanceof Uint8Array && key.length===32 && hex(ec.getPublicKey(key))===pin.adaptor,
    "Wrong adaptor share");
  const n = BigInt("0x"+hex(key));
  check(n>=65536n && n<2n**252n && ed25519.Point.BASE.multiply(n).toHex()===pin.spend,
    "Wrong Monero spend share");
}

// offer is the authenticated openEvent row from reviewMoneroOffer's event.
// The offer review currently verifies both rates but omits them from its result.
export function xmrUtxoRate(a,offer) {
  check(a.kind===5 && (offer.bound===true ? !a.stockOffer : offer.bound===false && a.stockOffer===a.offer && a.stockBid===a.bid) && offer.id===a.offer &&
    offer.signer===a.maker && offer.sent===a.offered,"Wrong Monero offer");
  const f = decode(offer.payload,1,"iiiiiiiiii----iiii-ib");
  check([0n,1n,2n].includes(f[20]??0n),"Unsupported maker policy");
  const coins = {BTC:2,LTC:3,XBT:22,XMR:6};
  const expected = [a.protocol,coins[a.get],coins[a.pay],...signedMoneroAmounts(a,f),
    a.expires-a.offered,a.unit,a.lock,a.kind];
  const rate = f[a.get==="XMR"?16:15];
  check(expected.every((v,i)=>BigInt(v)===f[i+1]) && f[15]>0n && f[16]>0n &&
    rate<=100000n && hasDirectNostr(f[21]) &&
    (a.feeRate===undefined || atoms(a.feeRate)===rate),"Changed offer or fee rate");
  return Number(rate);
}

// Replay authenticated local journal rows at original acceptance, including
// after expiry. No network input here can stand in for envelope authentication.
// approved includes the independent pins and messages ends at the type 7 batch.
export async function openXmrUtxo(session,{verifyProof}) {
  const {approved:a,offer,messages,acceptedAt,settlement=[],joint} = structuredClone(session);
  a.feeRate = xmrUtxoRate(a,offer);
  check(a.leader && a.follower && a.contract && a.bid && a.destination &&
    Array.isArray(settlement) && settlement.length<=3,"Missing Monero journal pins");
  const review = await inspectMoneroNegotiation(a,messages,acceptedAt,verifyProof);
  check(review.proofsChecked===2 && !review.next && review.pins.bid===a.bid,
    "Incomplete Monero negotiation");
  const point = name => ed25519.Point.fromBytes(unhex(a.leader[name],32))
    .add(ed25519.Point.fromBytes(unhex(a.follower[name],32)));
  check(sharedMoneroAddress(point("spend"),point("view"))===joint,"Wrong joint address");
  const [leader,follower] = a.get==="XMR"?[a.taker,a.maker]:[a.maker,a.taker];
  const seen = new Set([a.offer,...messages.map(m=>m.id)]);
  const payloads = settlement.map((row,i)=>{
    unhex(row.id,28);
    check(!seen.has(row.id) && moneroEnvelope(a,row) && row.signer===row.src &&
      row.src===(i?leader:follower) && row.dst===(i?follower:leader),"Wrong settlement envelope");
    seen.add(row.id);
    return row.payload;
  });
  return {a,payloads,plan:await inspectXmrUtxo(a,payloads)};
}

// Use the extension serializer for both forms. Remove marker/flag and
// the zero stack count for the single unsigned native SegWit input.
function unsigned(tx) {
  const raw = signedBytes(tx,[]);
  return concat(raw.slice(0,4),raw.slice(6,-5),raw.slice(-4));
}
function spend(prev,script,sequence,fee,to) {
  const amount = prev.amount-fee;
  check(amount>=546n,"Dust contract payout");
  const tx = {version:2,locktime:0,txid:unhex(prev.txid,32),vout:prev.vout,
    prevAmount:prev.amount,script,sequence,outputs:[{amount,script:to}]};
  return {...tx,id:hex(spendId(tx))};
}
function plan(t,raw,refundTo) {
  const {amount,script,back,csv,fee,payout} = t;
  const parent = transaction(raw);
  check(!parent.segwit && parent.locktime===0 && parent.inputs.every(i=>!i.script.length),
    "Expected unsigned native lock");
  const lock = lockOutput(raw,hex(p2wsh(script)),amount);
  // BasicSwap dummy witness sizes include marker, flag, count and item lengths.
  const refund = spend(lock,script,csv,fee(150),p2wsh(back));
  const prev = {txid:refund.id,vout:0,amount:refund.outputs[0].amount};
  const refundSpend = spend(prev,back,1,fee(82+Math.ceil((153+back.length)/4)),refundTo);
  const swipe = spend(prev,back,csv,fee(82+Math.ceil((78+back.length)/4)),payout);
  const claim = spend(lock,script,0,fee(150)+12n,payout);
  return {...t,lock,refund,refundSpend,swipe,claim};
}
function signLock(t,tx,key) {
  return signLockSpend(t.chain,tx,key,{chain:t.chain,leader:t.leader,follower:t.follower,
    txid:tx.txid,vout:tx.vout,prevAmount:tx.prevAmount,sequence:tx.sequence,
    destination:tx.outputs[0].script,maxFee:tx.prevAmount-tx.outputs[0].amount});
}
function verify(t,tx,pub,sig) {
  check(sig.at(-1)===t.flag && ec.verify(sig.slice(0,-1),spendDigest(t.chain,tx),pub,der),
    "Invalid contract signature");
}

// Keep the original flat journal for one outpoint. A set pins the ordered
// prevouts separately from its total, change key and transaction-wide fees.
export function xmrFundingInputs(funding) {
  if (funding.inputs===undefined) return [funding];
  const inputs = funding.inputs;
  check(Array.isArray(inputs) && inputs.length>=2 &&
    inputs.length<=32 && new Set(inputs.map(i=>i.txid+":"+i.vout)).size===inputs.length,
    "Invalid funding inputs");
  return inputs;
}
// Each additional P2WPKH input costs 41 stripped bytes + 108 witness bytes.
export const xmrFundingSize = (count,service,change) =>
  122 + 68*(count-1) + (service?31:0) + (change?31:0);

function fundingPlan(t,funding) {
  const amount = atoms(funding.amount), fee = atoms(funding.fee);
  const inputs = xmrFundingInputs(funding).map(i=>{
    const script = unhex(i.script,22);
    check(script.slice(2).some(Boolean) && i.script!==funding.feeScript,"Bad wallet input");
    return {txid:unhex(i.txid,32),vout:i.vout,script,prevAmount:atoms(i.amount),sequence:0xfffffffe};
  });
  check(amount<=2100000000000000n && inputs.reduce((n,i)=>n+i.prevAmount,0n)===amount,
    "Wrong funding total");
  const outputs = [{amount:t.amount,script:p2wsh(t.script)}];
  const service = funding.charge===undefined ? null : coordination(t.chain,t.amount);
  check(funding.feeScript===service?.script && (!service || funding.charge===String(service.amount)),
    "Wrong coordinator payment");
  if (service) outputs.push({amount:service.amount,script:unhex(service.script,22)});
  const change = amount-t.amount-fee-(service?.amount??0n);
  if (change!==0n) {
    const script = concat(bytes(0,20),keyScript(unhex(funding.changeKey,33)).slice(3,23));
    check(change>=546n && hex(script)!==funding.feeScript,"Invalid change");
    outputs.push({amount:change,script});
  }
  const maxFee = t.fee(xmrFundingSize(inputs.length,service,change));
  check(fee<=maxFee && fee<=100000n,"Funding fee exceeds signed rate");
  const tx = {version:2,locktime:0,inputs,outputs};
  return {raw:fundingBytes(tx),tx,change};
}

export function xmrFundingParent(a,funding) {
  return fundingPlan(terms(a),funding);
}

export function createXmrContract(a,funding,keys) {
  const t = terms(a);
  local(a.leader,keys,true);
  const {raw} = fundingPlan(t,funding);
  const p = plan(t,raw,destination(a.refundDestination));
  return {lockTx:hex(raw),lockScript:hex(t.script),refundTx:hex(unsigned(p.refund)),
    refundScript:hex(t.back),refundSpendTx:hex(unsigned(p.refundSpend)),
    refundSignature:hex(signLock(t,p.refund,keys.lock))};
}

async function inspect(a,payloads) {
  const t = terms(a), c = a.contract;
  check(Array.isArray(payloads) && payloads.length<=3,"Unexpected settlement messages");
  check(c.lockScript===hex(t.script) && c.refundScript===hex(t.back),"Wrong contract script");
  // The follower checks the exact type 7 proposal. The leader additionally
  // pins the refund wallet independently before committing the funding.
  const proposed = transaction(unhex(c.refundSpendTx)).outputs[0].script;
  check(proposed.length===22 && proposed[0]===0 && proposed[1]===20,"Wrong refund destination");
  const refundTo = destination(a.refundDestination??hex(proposed.slice(2)));
  const p = plan(t,unhex(c.lockTx),refundTo);
  check(c.refundTx===hex(unsigned(p.refund)) && c.refundSpendTx===hex(unsigned(p.refundSpend)),
    "Wrong refund transaction");
  p.leaderSig = unhex(c.refundSignature);
  verify(t,p.refund,t.leader,p.leaderSig);
  for (let i=0;i<payloads.length;i++) {
    const [,bid,value,sig] = decode(payloads[i],8+i);
    check(hex(bid)===a.bid,"Wrong settlement bid");
    if (i===0) {
      verify(t,p.refund,t.follower,sig);
      await verifyEncrypted(t.follower,t.y,spendDigest(t.chain,p.refundSpend),value);
      p.followerSig = sig;
      p.refundCipher = value;
    } else if (i===1) {
      check(hex(proven(sig,"key",a.bid))===a.leader.lockKey &&
        hex(value)===hex(unsigned(p.claim)),"Wrong claim transaction or leader");
    } else {
      await verifyEncrypted(t.leader,t.x,spendDigest(t.chain,p.claim),value);
      p.release = value;
    }
  }
  return p;
}

export async function inspectXmrUtxo(a,payloads=[]) {
  payloads = structuredClone(payloads);
  const {chain,lock,csv,refund,refundSpend,claim,swipe} =
    await inspect(structuredClone(a),payloads);
  return {chain,lock,csv,refund,refundSpend,claim,swipe,next:[8,9,10,null][payloads.length],
    lockAllowed:false};
}

export async function xmrRefundReply(a,keys) {
  a = structuredClone(a);
  const t = await inspect(a,[]);
  local(a.follower,keys,true);
  const signature = signLock(t,t.refund,keys.lock);
  const encrypted = await encrypt(keys.lock,t.y,spendDigest(t.chain,t.refundSpend));
  return encode(8,t.bid,encrypted,signature);
}

export async function signXmrLock(a,payloads,funding,keys) {
  check(payloads.length===1,"Expected follower signatures");
  a = structuredClone(a);
  funding = structuredClone(funding);
  destination(a.refundDestination);
  const t = await inspect(a,structuredClone(payloads));
  local(a.leader,keys,true);
  const {raw,tx} = fundingPlan(t,funding);
  check(hex(raw)===a.contract.lockTx,"Changed lock funding");
  // The wallet derives and wipes one key at a time. Keep the original
  // single-key interface for callers with a single flat funding record.
  const witnesses = [];
  for (const [i,input] of tx.inputs.entries()) {
    const sign = key=>{
      // Legacy coordinated locks used the first deterministic DER signature.
      // Grinding those for low R would change an uncertain submission on retry.
      if (tx.inputs.length>1 || !funding.charge) return signFundingInput(t.chain,tx,i,key);
      const digest = fundingDigest(t.chain,tx,i);
      const pub = ec.getPublicKey(key);
      check(hex(input.script)==="0014"+hex(keyScript(pub).slice(3,23)),"Wrong funding key");
      const sig = ec.sign(digest,key,der);
      check(ec.verify(sig,digest,pub,der),"Invalid funding signature");
      return [concat(sig,bytes(t.flag)),pub];
    };
    witnesses.push(keys.withFundingKey ? await keys.withFundingKey(i,sign) : sign(keys.funding));
  }
  const signed = fundingBytes(tx,witnesses);
  check(transaction(signed).id===t.lock.txid,"Signed lock mismatch");
  return {txid:t.lock.txid,raw:hex(signed)};
}

export async function xmrClaimNotice(a,payloads,keys) {
  check(payloads.length===1,"Expected follower signatures");
  a = structuredClone(a);
  const t = await inspect(a,structuredClone(payloads));
  local(a.leader,keys,true);
  const signature = ec.sign(proofHash("key",t.leader,a.bid),keys.lock,
    {prehash:false,lowS:true,format:"compact"});
  return encode(9,t.bid,unsigned(t.claim),concat(t.leader,signature));
}

export async function xmrRelease(a,payloads,keys) {
  check(payloads.length===2,"Expected claim notice");
  a = structuredClone(a);
  const t = await inspect(a,structuredClone(payloads));
  local(a.leader,keys,true);
  const encrypted = await encrypt(keys.lock,t.x,spendDigest(t.chain,t.claim));
  return encode(10,t.bid,encrypted);
}

function verifyWitness(t,kind,raw) {
  const tx = t[kind], actual = transaction(unhex(raw));
  const w = actual.inputs[0].witness;
  check(actual.id===tx.id && actual.segwit && hex(w.at(-1))===hex(tx.script),
    "Wrong spend transaction or witness script");
  if (kind==="swipe") {
    check(w.length===3 && !w[1].length,"Wrong swipe branch");
    verify(t,tx,t.follower,w[0]);
  } else {
    check(!w[0].length && (kind==="refundSpend" ? w.length===5 && hex(w[3])==="01" :
      w.length===4),"Wrong multisig witness");
    verify(t,tx,t.leader,w[1]);
    verify(t,tx,t.follower,w[2]);
  }
  return w;
}

// Either side can assemble the first timeout from the exchanged signatures.
// Publishing a claim or a cooperative refund spend reveals a Monero share.
export async function xmrSpend(a,payloads,kind,keys) {
  a = structuredClone(a);
  const t = await inspect(a,structuredClone(payloads));
  check(t.refundCipher && ["refund","refundSpend","claim","swipe"].includes(kind),
    "Unexpected spend or missing refund signatures");
  const tx = t[kind], empty = bytes();
  let witness;
  if (kind==="refund") {
    witness = [empty,t.leaderSig,t.followerSig,tx.script];
  } else if (kind==="claim") {
    check(t.release,"Missing release");
    local(a.follower,keys,true);
    const sig = signLock(t,tx,keys.lock);
    const revealed = await decrypt(t.leader,keys.share,spendDigest(t.chain,tx),t.release);
    witness = [empty,concat(revealed,bytes(t.flag)),sig,tx.script];
  } else {
    const cooperative = kind==="refundSpend";
    local(cooperative?a.leader:a.follower,keys,cooperative);
    const digest = spendDigest(t.chain,tx);
    if (cooperative) destination(a.refundDestination);
    const sig = concat(ec.sign(digest,keys.lock,der),bytes(t.flag));
    if (cooperative) {
      const revealed = await decrypt(t.follower,keys.share,digest,t.refundCipher);
      witness = [empty,sig,concat(revealed,bytes(t.flag)),bytes(1),tx.script];
    } else witness = [sig,empty,tx.script];
  }
  const raw = hex(signedBytes(tx,witness));
  verifyWitness(t,kind,raw);
  return {txid:tx.id,raw};
}

// raw must come from the caller's independently observed transaction.
// Return only the revealed big-endian share. Caller wipes it after use.
export async function recoverXmrShare(a,payloads,kind,raw) {
  a = structuredClone(a);
  const t = await inspect(a,structuredClone(payloads));
  const claim = kind==="claim";
  check(claim?t.release:kind==="refundSpend" && t.refundCipher,"Missing adaptor context");
  const w = verifyWitness(t,kind,raw);
  const key = await recover(claim?t.leader:t.follower,claim?t.x:t.y,spendDigest(t.chain,t[kind]),
    claim?t.release:t.refundCipher,w[claim?1:2].slice(0,-1));
  try {
    checkShare(claim?a.follower:a.leader,key);
    return key;
  } catch (error) {
    key.fill(0);
    throw error;
  }
}
