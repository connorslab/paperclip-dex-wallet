// The caller holds the per-offer lock and has matched the session grant to
// this bid. Only a newly signed transaction can be submitted by this call.
import {armed,fundedUtxo,canApprove} from "./operator-peer.mjs";
import {prepare,authorize,signedReview} from "./operator-settle.mjs";
import {operatorSession,backupLimit} from "./recovery.mjs";
import {fingerprint} from "./vault.mjs";
import {walletScript} from "./engine.mjs";
import {inspectOperator,utxoProtocol} from "./peer.mjs";
import {isUtxoChain} from "./preflight.mjs";
import {hex,transaction,unhex} from "./transaction.mjs";

const actions=new Map([
  ["released","claim"],["recoverable","recovery"],
  ["refund ready","refund"],["swipe ready","swipe"]
]);
const check=ok=>{if(!ok)throw Error("Automatic UTXO settlement unavailable")};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
function atoms(value){
  check(typeof value==="string"&&/^[1-9][0-9]{0,18}$/.test(value));
  return BigInt(value);
}

const evmHash=value=>typeof value==="string"&&/^0x[0-9a-f]{64}$/.test(value)&&BigInt(value)>0n;
function matches(s,r){
  const a=s?.approved;
  if(!a||!canApprove(s))return false;
  if(a.kind===7){
    // Only the UTXO sender recovers here. prepare and both authorize calls
    // recheck the finalized refund and its revealed share against the lock.
    const chain=a.get==="ETH"?1:a.get==="USDC"?5042:0;
    if(!chain||!isUtxoChain(a.pay)||a.depth!==6||!Number.isSafeInteger(s.fundingProof?.depth)||
      s.stage!=="recoverable"||s.arc?.chain!==chain||s.settlementAccount?.chain!==chain||
      s.settlementAccount.address!==a.destination||s.arc.claimer!==a.destination||
      !evmHash(s.refundHash)||!evmHash(s.lock)||s.refundHash===s.lock||
      s.lock!==r.makerLock||s.transferPending||s.ownerPending)return false;
  }else if(a.kind!==5||utxoProtocol(a.get,a.pay)===null||s.settlementAccount||
    s.btcLock?.txid!==r.makerLock||s.btcLock?.vout!==r.makerVout)return false;
  return !s.historyOnly&&!s.pendingTx&&!s.settlement&&
    s.receipt!=="Submission uncertain"&&s.receipt!=="Delivery uncertain"&&
    s.route==="nostr-peer"&&r.route===s.route&&r.approvals===true&&!r.historyOnly&&
    s.offer===r.offer&&s.stage===r.stage&&s.revision===r.revision&&s.receipt===r.receipt&&
    s.messages[1].id===r.bid&&a.get===r.asset&&a.pay===r.pay&&
    a.send===r.send&&a.receive===r.receive&&a.destination===r.destination&&
    s.funding&&s.funding.txid===r.funding&&s.fundingProof?.txid===r.funding&&
    s.fundingProof.depth>=a.depth&&s.refundHash===r.refund;
}

async function validatePlan(raw,s,kind,p,limit){
  const a=s.approved,recovery=kind==="recovery",swipe=kind==="swipe";
  const coin=recovery?a.pay:a.get;
  check(p.kind===kind&&p.offer===s.offer&&p.asset===a.get&&p.receive===a.receive&&
    p.coin===coin&&typeof p.server==="string"&&p.server.length>0);
  const amount=atoms(p.amount),fee=atoms(p.fee),gross=atoms(recovery?a.send:a.receive);
  // The swipe spends the refund output. Both fees reduce the original payout.
  check(amount>=546n&&fee<=100000n&&gross-amount<=limit&&
    amount+fee===(swipe?atoms(p.prevAmount):gross));
  if(a.kind===7){
    check(recovery&&isUtxoChain(coin)&&p.destination===await walletScript(raw,coin));
    return;
  }
  const t=await inspectOperator(a,s.messages);
  check(t.a===a.get&&t.b===a.pay&&t.lock.amount===atoms(a.receive)&&
    t.second.amount===atoms(a.send)&&s.btcLock?.txid===t.lock.txid&&s.btcLock.vout===t.lock.vout);
  if(kind==="refund"||swipe){
    check(p.sequence===t.refund.sequence&&p.prevTxid===(swipe?t.refund.id:t.lock.txid)&&
      p.prevVout===(swipe?0:t.lock.vout)&&atoms(p.prevAmount)===(swipe?t.refund.outputs[0].amount:t.lock.amount));
    if(!swipe){
      // The first timeout pays the agreed script, never a wallet address.
      check(!s.refundHash&&p.expectedTxid===t.refund.id&&amount===t.refund.outputs[0].amount&&
        p.destination===hex(t.refund.outputs[0].script));
      return t.refund.id;
    }
    check(s.refundHash===t.refund.id&&atoms(p.prevAmount)<gross);
  }
  check(p.destination===await walletScript(raw,coin));
  if(!recovery)check(p.destination==="0014"+a.destination);
  if(kind==="claim"){
    check(t.release&&t.claim.outputs[0].amount===amount);
    return t.claim.id;
  }
  return swipe?p.expectedTxid:undefined;
}

export async function advanceUtxo(raw,row,account,grant,live,backup,rememberSigned){
  const kind=actions.get(row?.stage);
  if(!kind||armed||!fundedUtxo||!grant||typeof backup!=="function")return;
  const {until,payoutLimit,networkFee}=grant;
  const valid=()=>live()===true&&(until===undefined||Number.isSafeInteger(until)&&Date.now()<until);
  if(!valid())return;
  const r=structuredClone(row),s=await operatorSession(raw,r.offer);
  if(!matches(s,r)||!valid())return;
  const limit=atoms(kind==="recovery"?networkFee:payoutLimit);
  check(account?.fingerprint===await fingerprint(raw)&&valid());
  const review=await prepare(raw,r.offer,account);
  check(review.revision===r.revision&&!review.txid&&!review.retry);
  const expected=await validatePlan(raw,s,kind,review.plan,limit);
  check(valid()&&await authorize(raw,account,review,valid)===kind+" signed");
  const signed=await signedReview(raw,r.offer);
  const saved=await operatorSession(raw,r.offer);
  check(valid()&&!signed.retry&&signed.revision===r.revision+1&&saved.revision===signed.revision&&
    saved.stage===kind+" signed"&&same(review.plan,signed.plan)&&same(signed.plan,saved.pendingTx.plan)&&
    signed.txid===saved.pendingTx.txid&&transaction(unhex(saved.pendingTx.raw)).id===signed.txid&&
    (expected===undefined||expected===signed.txid));
  // backup exports the current journal and returns its Blob only after the
  // native host has synced it and verified the digest by reading it back.
  await rememberSigned?.(saved.pendingTx);
  const archive=await backup(raw);
  check(archive instanceof Blob&&archive.size>60&&archive.size<=backupLimit&&
    same(saved,await operatorSession(raw,r.offer))&&valid());
  return authorize(raw,account,signed,valid,archive,row.autoId);
}
