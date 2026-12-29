// Private operator. No page entry point. Read-only nodes establish the evidence.
// A signed record, an attempted submission and a confirmed spend are distinct.
import {hex,unhex,transaction} from "./transaction.mjs";
import {secp256k1} from "./crypto-lib.js";
import {keyScript,spendDigest} from "./swap-sign.mjs";
import {operatorSession,verifyFundingBackup} from "./recovery.mjs";
import {inspectOperator,operatorClaim,utxoMinimum} from "./peer.mjs";
import {isUtxoChain,confirmationAllowance,verifySpend,verifyPayment,verifyDeposit,verifyRecovery} from "./preflight.mjs";
import {recover} from "./adaptor.mjs";
import {jointPayment,recoverJoint,scriptFor} from "./joint-payment.mjs";
import {lockProof} from "./evm-lock-proof.mjs";
import {armed,fundedUtxo,canApprove,checkMakerLock,checkEmptySettlement,checkArcGas,usingKeys,fundingCutoff,sendBy} from "./operator-peer.mjs";
import {checkUtxoDeposit,feeBudget} from "./trusted-input.mjs";
import {walletScript} from "./engine.mjs";
import {verifyRecipient} from "./recipient.mjs";

const check=ok=>{if(!ok)throw Error("Swap verification failed")};
const native=msg=>globalThis.paperclip.dispatch(msg);
async function endpoint(coin){
  const {servers={}}=await chrome.storage.local.get("servers");
  const value=servers[coin]||defaults[coin];
  check(value&&value!=="rpc");
  return value;
}
async function wallet(coin,op,fields,server){
  const reply=await native({type:"wallet",coin,op,endpoint:server||await endpoint(coin),...fields});
  check(reply&&!reply.error);
  return reply;
}
function receiverChain(a){
  check(a.kind===7&&isUtxoChain(a.pay)&&a.depth===6&&BigInt(a.send)>=utxoMinimum(a.pay)&&
    (a.get==="ETH"||a.get==="USDC"));
  return a.get==="ETH"?1:5042;
}
async function terms(s){
  const a=s.approved;
  check(a.network==="main"&&isUtxoChain(a.pay)&&a.pay!==a.get&&a.offer===s.offer&&a.depth===6);
  if(isUtxoChain(a.get))return inspectOperator(a,s.messages);
  check(s.arc.chain===receiverChain(a)&&
    s.arc.claimer===a.destination&&s.arc.atoms===Number(a.receive));
  const funding=s.stage==="funding signed"?s.pendingTx:s.funding;
  if(funding?.plan)check(funding.plan.coin===a.pay);
  const joint=unhex(s.joint,33);
  return {b:a.pay,joint,second:{amount:BigInt(a.send),script:scriptFor(joint)}};
}
class MissingOutput extends Error {}
async function jointOutput(s,t){
  const p={type:t.b.toLowerCase()+"-output",txid:s.funding.txid,index:0};
  const n=await native(p).catch(()=>null);
  if(!n?.[t.b])throw new MissingOutput(t.b+" funding output unavailable");
  const proof=checkUtxoDeposit(t.b,p,t.second.script,n);
  check(proof.amount===t.second.amount&&n[t.b].raw===s.funding.raw);
  return n;
}
// For reconciliation only. A spent output can establish that an archived
// payment happened, but must never authorize a claim, refund or new funding.
async function fundingHistory(funding,t){
  const {rows}=await wallet(t.b,"swap-history",{script:t.second.script});
  const height=rows.find(row=>row.txid===funding.txid)?.height;
  check(Number.isSafeInteger(height)&&height>0);
  const snap=await native({type:t.b.toLowerCase()+"-spend",txid:funding.txid,index:0,height}),n=snap[t.b];
  check(Number.isSafeInteger(snap.observed)&&snap.observed<=Date.now()+5000&&Date.now()-snap.observed<60000&&
    n.raw===funding.raw&&n.txid===funding.txid&&n.index===0&&n.coinbase===false&&
    n.script===t.second.script&&n.amount===String(t.second.amount)&&
    n.depth===n.height-height+1&&n.utxo?.[0]===false&&n.utxo[1]===false);
  verifyDeposit(t.b,{...t.second,txid:funding.txid,vout:0},{
    coin:t.b,raw:n.raw,pos:n.pos,branch:n.branch,height:n.height,tip:n.hash,
    at:n.height-n.depth+1,root:hex(unhex(n.origin,t.b==="XBT"?164:80).slice(36,68).reverse())
  },n,6);
  return {snap,rows};
}
// Only a confirmed spend back to our own derivation resolves a recovery.
// A missing UTXO or a maker redemption is never evidence of a refund.
async function pastRecovery(raw,s,t,rows){
  const prev={...t.second,txid:s.funding.txid,vout:0};
  const candidates=rows.filter(r=>r.txid!==prev.txid&&r.height>0);
  if(candidates.length!==1)return;
  const tx=await confirmedSpend(t.b,prev,candidates[0].txid);
  const [input]=tx.inputs,[out]=tx.outputs;
  if(tx.inputs.length!==1||tx.outputs.length!==1||input.sequence!==0||input.script.length||
    hex(out.script)!==await walletScript(raw,t.b)||out.amount<546n||
    out.amount>=prev.amount||prev.amount-out.amount>maxFee)return;
  const [signature,pub]=input.witness;
  check(input.witness.length===2&&hex(pub)===hex(t.joint)&&signature.at(-1)===(t.b==="XBT"?33:1));
  const digest=spendDigest(t.b,{...tx,...input,script:keyScript(pub),prevAmount:prev.amount});
  check(secp256k1.verify(signature.slice(0,-1),digest,pub,{format:"der",prehash:false,lowS:true}));
  return tx.id;
}
// Electrum only locates candidates. Confirm the exact previous outpoint,
// transaction, block and depth through a separate pinned node.
export async function confirmedSpend(coin,prev,id){
  const history=await wallet(coin,"swap-history",{script:prev.script});
  const candidates=history.rows.filter(r=>r.txid===id);
  check(candidates.length===1);
  const [row]=candidates;
  check(row&&Number.isSafeInteger(row.height)&&row.height>0);
  const snap=await native({type:coin.toLowerCase()+"-spend",txid:id,index:0,height:row.height});
  const n=snap[coin],tx=transaction(unhex(n.raw));
  check(Number.isSafeInteger(snap.observed)&&snap.observed<=Date.now()+5000&&Date.now()-snap.observed<60000&&n.txid===id&&tx.id===id&&
    n.depth===n.height-row.height+1&&n.coinbase===false);
  verifySpend(coin,prev,{coin,raw:n.raw,branch:n.branch,pos:n.pos,at:row.height,height:n.height,
    tip:n.hash,root:hex(unhex(n.origin,coin==="XBT"?164:80).slice(36,68).reverse())},n,6);
  return tx;
}
const lockSources=coin=>({native,history:script=>wallet(coin,"swap-history",{script})});
const timeoutStages=["refund ready","refund signed","refund submitted","timeout waiting","swipe ready","swipe signed","swipe submitted"];
const btcTimeoutKind=kind=>kind==="refund"||kind==="swipe";
async function btcTimeout(raw,s,t,save){
  const {observeBtcRefund,expectedTimeoutPayout}=await import("./operator-btc-refund.mjs");
  const sources=lockSources(s.approved.get),pending=s.pendingTx;
  sources.swipe=await expectedTimeoutPayout(raw,s);
  const result=await observeBtcRefund(t,sources);
  if(result.status==="maker-refund"){
    if(s.stage==="recoverable"&&s.refundHash===result.txid&&!pending)return s.stage;
    s.refundHash=result.txid;
    s.receipt=t.a+" refund spend confirmed";
    delete s.pendingTx;
    return save("recoverable");
  }
  if(result.status==="follower-swipe"){
    s.refundHash=result.refundId;
    s.settlement=result.txid;
    s.receipt=t.a+" timeout payout confirmed";
    return save(t.a+" received");
  }
  if(result.status.endsWith("-spend-pending"))return t.a+" spend pending confirmation";
  if(result.status==="lock-waiting")return result.remaining+" "+result.unit+" left on "+t.a+" lock";
  const first=result.status==="lock-mature";
  const kind=first?"refund":"swipe";
  if(pending?.plan.kind===kind)return "Check the existing "+t.a+" transaction before retrying.";
  // Reconfirming the same mature output must not invalidate the worker's
  // revision between the timeout check and its independently verified plan.
  if(!pending&&!result.remaining&&s.stage===kind+" ready")return s.stage;
  if(first){
    check(!s.refundHash);
    s.receipt=t.a+" lock expired. Review the agreed refund transaction.";
  }else{
    check(result.status==="refund-waiting"||result.status==="refund-mature");
    s.refundHash=t.refund.id;
    s.receipt=result.remaining?result.remaining+" "+result.unit+" until "+t.a+" timeout":t.a+" timeout payout available";
  }
  delete s.pendingTx;
  return save(result.remaining?"timeout waiting":kind+" ready");
}
async function refundShare(raw,s,t,hash){
  if(s.approved.get==="USDC"||s.approved.get==="ETH"){
    const evidence=await checkMakerLock(raw,s.offer,hash);
    check(evidence.asset===s.approved.get&&evidence.outcome==="refunded"&&
      hash===s.refundHash&&evidence.settlement===hash&&/^0x[0-9a-f]{64}$/.test(evidence.refundReveal));
    return unhex(evidence.refundReveal.slice(2),32);
  }
  const {recoverBtcRefundShare}=await import("./operator-btc-refund.mjs");
  return recoverBtcRefundShare(t,lockSources(s.approved.get));
}
// A refund can close a bid only before any local payment was prepared.
// Signed or uncertain submissions must stay on the full recovery path.
export function unfundedFollower(s){
  const a=s.approved;
  // A follower can relay the maker's pre-agreed refund. This is never
  // evidence of a local payment. Require that exact refund ID below.
  const refundOnly=a.pay==="XMR"&&a.kind===5&&s.chainTx?.refund?.txid&&
    Object.keys(s.chainTx).length===1&&["chain refund pending","chain refund submitted"].includes(s.stage);
  if(s.route!=="nostr-peer"||s.historyOnly||s.imported||s.pending||s.pendingTx||s.funding||
     s.fundingInput||s.payout||s.verifiedClaim||s.observedClaim||s.ownerSettlement||
     s.fundingProof||s.payment||s.xmrTxid||s.sweep||s.readySigned||s.ready||s.disclosed||
     s.transferPending||s.transferHistory||s.ownerPending||s.ownerHistory||s.refundHash||
     s.resumeApproval?.fundingStarted||s.resumeApproval?.wire||s.makerRefund||
     !refundOnly&&(s.receipt==="Submission uncertain"||s.receipt==="Electrum acknowledged"||
       Object.keys(s.chainTx??{}).length))return false;
  if(a.pay==="XMR"){
    if(s.xmrVersion!==1||!(s.acceptedAt>0)||s.pending!==false)return false;
    if(a.kind===7)return ["ETH","USDC"].includes(a.get)&&s.stage==="negotiated"&&
      !!s.notice&&!!s.settlementAccount&&!s.settlement&&!s.xmrEvm?.attempt&&!s.xmrEvm?.outcome&&
      !Object.keys(s.xmrEvm?.history??{}).length;
    return a.kind===5&&isUtxoChain(a.get)&&(s.stage==="contract notice"||!!refundOnly)&&
      Array.isArray(s.settlement)&&[1,2].includes(s.settlement.length);
  }
  return isUtxoChain(a.pay)&&!s.settlement&&(
    a.kind===5&&isUtxoChain(a.get)&&!!s.btcLock&&["refund reply","awaiting claim","lock evidence"].includes(s.stage)||
    a.kind===7&&["ETH","USDC"].includes(a.get)&&!!s.lock&&s.stage==="lock evidence");
}
export async function checkUnfundedRefund(raw,s,live){
  if(!unfundedFollower(s)||!live())return false;
  const {get:coin,pay}=s.approved;
  let proof;
  if(isUtxoChain(coin)){
    let t;
    if(pay==="XMR"){
      const {verifyContract}=await import("./operator-xmr.mjs");
      const {plan,a}=await verifyContract(s);
      t={...plan,leader:unhex(a.leader.lockKey,33),follower:unhex(a.follower.lockKey,33)};
      check(plan.chain===coin&&(!s.lock||s.lock===t.lock.txid)&&
        (!s.peerLock||s.peerLock.txid===t.lock.txid&&s.peerLock.vout===t.lock.vout)&&
        (!s.chainTx?.refund||s.chainTx.refund.txid===plan.refund.id));
    }else{
      t=await terms(s);
      check(t.a===coin&&t.lock.txid===s.btcLock.txid&&t.lock.vout===s.btcLock.vout);
    }
    const history=await lockSources(coin).history(t.lock.script).catch(()=>null);
    if(!live())return false;
    const {confirmedMakerRefund}=await import("./operator-btc-refund.mjs");
    proof=await confirmedMakerRefund(coin,t,history===null?null:history.rows,native);
    if(!proof)return false;
    proof.lock=t.lock.txid;
    proof.vout=t.lock.vout;
  }else if(pay==="XMR"){
    const {inspectXmrMaker}=await import("./operator-xmr-evm-steps.mjs");
    const e=await inspectXmrMaker(raw,s,live);
    if(e.outcome!=="refunded")return false;
    await checkEmptySettlement(s);
    proof={txid:e.settlement,lock:e.lock,block:e.block,height:e.height};
  }else{
    const e=await checkMakerLock(raw,s.offer);
    if(e.outcome!=="refunded")return false;
    check(e.asset===coin&&e.refundReveal&&e.settlement);
    if(s.settlementAccount)await checkEmptySettlement(s);
    proof={txid:e.settlement,lock:s.lock,block:e.block,height:e.height};
  }
  check(live()&&(await operatorSession(raw,s.offer)).revision===s.revision&&live());
  // Retain the exact lock and refund for history without inventing a payout.
  await operatorSession(raw,s.offer,{...s,stage:"recovered",makerRefund:proof,
    ...(pay==="XMR"&&!isUtxoChain(coin)?{evmComplete:true,lock:proof.lock,settlement:proof.txid}:{}),
    receipt:"Maker refund confirmed",resumeApproval:false});
  return true;
}
export async function monitor(raw,id,hash){
  const s=await operatorSession(raw,id),t=await terms(s);
  const network=s.approved.get==="ETH"?"Ethereum":"Arc";
  const save=async stage=>{
    // A chain observation can explain an older backup, but it cannot
    // reconstruct missing peer messages or authorize the next step.
    if(s.historyOnly)return {historyOnly:true,stage,revision:s.revision,
      funding:s.funding?.txid,fundingProof:s.fundingProof,settlement:s.settlement,receipt:s.receipt};
    s.stage=stage;
    await operatorSession(raw,id,s);
    return stage;
  };
  // A pre-broadcast archive may have been exported on another browser.
  // Reconcile that exact signed transaction before considering another action.
  if(["funding signed","funding submitted"].includes(s.stage)){
    const funding=s.stage==="funding signed"?s.pendingTx:s.funding;
    let proof,rows;
    try{proof=await jointOutput({...s,funding},t)}
    catch(error){
      if(!(error instanceof MissingOutput))throw error;
      ({snap:proof,rows}=await fundingHistory(funding,t));
    }
    s.funding=funding;
    s.fundingProof={depth:proof[t.b].depth,at:proof.observed,txid:funding.txid};
    delete s.pendingTx;
    s.stage=t.lock?"awaiting release":"awaiting escrow release";
    if(!rows){
      s.receipt=t.b+" funding confirmed";
      return save(s.stage);
    }
    const recovered=await pastRecovery(raw,s,t,rows);
    if(recovered){
      s.settlement=recovered;
      s.receipt=t.b+" recovery confirmed";
      return save("recovered");
    }
    // The backup can predate the claim. Fall through to verify the payout.
  }
  if(!s.funding){
    const lock=await checkMakerLock(raw,id);
    if(s.stage==="lock evidence"){
      s.makerProof=lockProof(s.btcLock?.txid||t.lock?.txid||s.lock,lock);
      await save(s.stage);
    }
    return isUtxoChain(lock.asset)?lock.depth+" "+lock.asset+" confirmations · "+lock.remaining+
      (lock.unit===2?" seconds":" blocks")+" left on the lock":
      "Finalized "+network+" stage "+lock.stage+" · "+lock.remaining+" seconds to funding deadline";
  }
  if(["recovery signed","recovery submitted"].includes(s.stage)){
    await confirmedSpend(t.b,{...t.second,txid:s.funding.txid,vout:0},s.pendingTx.txid);
    s.receipt=t.b+" recovery confirmed";
    return save("recovered");
  }
  if(t.claim&&["awaiting release","released","claim signed","claim submitted",...timeoutStages].includes(s.stage)){
    let claim;
    try{
      claim=await confirmedSpend(t.a,t.lock,t.claim.id);
    }catch{} // A competing refund must still be discoverable.
    if(claim){
      s.settlement=claim.id;
      s.receipt=t.a+" claim confirmed";
      return save(t.a+" received");
    }
  }
  if(s.stage==="awaiting escrow release"||(!t.lock&&s.stage==="recoverable")){
    const e=await checkMakerLock(raw,id,hash||s.refundHash);
    // Older automatic swaps did not journal their maker observation.
    const backfill=!s.makerProof?.lockHeight;
    if(backfill)s.makerProof=lockProof(s.lock,e);
    if(e.outcome==="claimed"){
      check(e.settlement);
      if(s.settlementAccount){
        const {verifyCredit}=await import("./operator-evm.mjs");
        await verifyCredit(raw,s,e.settlement);
      }
      s.receipt="Finalized "+network+" claim";
      s.settlement=e.settlement;
      return save(s.approved.get+" received");
    }
    if(e.outcome==="refunded"){
      check(e.refundReveal&&e.settlement);
      try{await jointOutput(s,t)}catch(error){return restoreRecovery(error)}
      if(s.stage==="recoverable"){
        check(e.settlement===s.refundHash);
        return network+" refund verified · "+t.b+" recovery available";
      }
      s.refundHash=e.settlement;
      s.receipt="Finalized "+network+" refund";
      return save("recoverable");
    }
    check(!hash&&s.stage==="awaiting escrow release");
    await jointOutput(s,t);
    if(backfill)await save(s.stage);
    return t.b+" confirmed · "+network+" stage "+e.stage+" · first deadline "+new Date(e.deadlines[0]*1000).toISOString();
  }
  async function restoreRecovery(error){
    if(!(error instanceof MissingOutput))throw error;
    const {rows}=await fundingHistory(s.funding,t);
    const recovered=await pastRecovery(raw,s,t,rows);
    check(recovered);
    s.settlement=recovered;
    s.receipt=t.b+" recovery confirmed";
    return save("recovered");
  }
  try{await jointOutput(s,t)}catch(error){return restoreRecovery(error)}
  if(timeoutStages.includes(s.stage))return btcTimeout(raw,s,t,save);
  let lock;
  try{lock=await checkMakerLock(raw,id)}
  catch{
    check(t.lock);
    return btcTimeout(raw,s,t,save);
  }
  if(lock.remaining<=0)return btcTimeout(raw,s,t,save);
  return t.b+" confirmed · "+t.a+" lock unspent · "+
    lock.remaining+(lock.unit===2?" seconds":" blocks")+" remaining";
}
const reservation=(coin,prev)=>"sent-"+coin+"-"+prev.txid+":"+prev.vout;
const frozen=(coin,prev)=>"frozen-"+coin+"-"+prev.txid+":"+prev.vout;
const held=async k=>(await chrome.storage.local.get(k))[k];
const maxFee=100000n;
function fee(rate,vbytes){
  check(Number.isSafeInteger(rate)&&rate>0);
  const value=(BigInt(rate)*BigInt(vbytes)+999n)/1000n;
  check(value<=maxFee);
  return value;
}
// Match BasicSwap's confirmation allowance for our six-block policy.
export function fundingTimeLeft(lock,kind="funding"){
  const confirm=confirmationAllowance(lock.coin??"BTC"),margin=3600;
  return [1,2].includes(lock.unit)&&lock.remaining*(lock.unit===2?1:lock.asset==="LTC"?150:600)>
    (kind==="funding"?confirm+margin:margin)+120;
}
export function windowOpen(lock,kind){
  if(isUtxoChain(lock.asset)){
    check(lock.depth>=6&&fundingTimeLeft(lock,kind));
  }else{
    const now=Math.max(lock.now,Date.now()/1000);
    check(["USDC","ETH"].includes(lock.asset)&&kind==="funding"&&lock.stage===1&&!lock.outcome&&
      now<fundingCutoff(lock.now+lock.remaining,lock.deadlines[0],lock.coin));
  }
}
// Check the entire exit path before committing the joint payment. The
// replacement claim pays a buffer that the pre-signed refund does not.
export async function verifyDirectFunding(raw,s,lock){
  check(isUtxoChain(s.approved.get)&&s.messages.length===5);
  const t=await terms(s);
  check(t.claim&&t.refundCipher&&!t.release&&lock.asset===t.a&&lock.unit===s.approved.unit);
  const destination=await walletScript(raw,t.a);
  check(destination==="0014"+s.approved.destination&&hex(t.claim.outputs[0].script)===destination);
  await usingKeys(raw,s,k=>{
    check(hex(secp256k1.getPublicKey(k.lock))===hex(t.follower)&&
      hex(secp256k1.getPublicKey(k.share))===hex(t.x)&&
      hex(secp256k1.getPublicKey(k.identity))===s.approved.taker);
  });
  for(const [tx,size] of [[t.claim,150],[t.refund,150],
    [t.refundSpend,82+Math.ceil((153+t.refundSpend.script.length)/4)]]){
    const paid=tx.prevAmount-tx.outputs[0].amount;
    check(paid>=fee(lock.floor,size)&&paid<=maxFee);
  }
}

// A SegWit txid excludes the witness. Rebuild from the journal and verify
// the actual bytes even on a retry after an uncertain submission.
export async function verifyPayout(raw,s,plan,signed){
  const {kind,coin,destination}=plan;
  check((kind==="claim"||kind==="recovery")&&s.funding&&plan.offer===s.offer);
  const t=await terms(s);
  const claim=kind==="claim";
  check(isUtxoChain(coin)&&coin===(claim?t.a:t.b)&&destination===await walletScript(raw,coin));
  const networkFee=BigInt(plan.fee);
  check(networkFee>0n&&networkFee<=maxFee);
  if(!claim){
    check(t.second.script===scriptFor(t.joint)&&String(t.second.amount-networkFee)===plan.amount);
    const id=verifyRecovery({chain:coin,txid:s.funding.txid,vout:0,joint:t.second.script,
      amount:t.second.amount,destination,networkFee,limit:maxFee},signed.raw);
    check(id===signed.txid);
    return id;
  }
  const tx=transaction(unhex(signed.raw)),[vin]=tx.inputs,[out]=tx.outputs;
  check(t.release&&tx.id===signed.txid&&tx.id===t.claim.id&&
    tx.version===2&&tx.locktime===0&&tx.segwit&&tx.inputs.length===1&&
    hex(vin.txid)===t.lock.txid&&vin.vout===t.lock.vout&&vin.sequence===0&&!vin.script.length&&
    tx.outputs.length===1&&hex(out.script)===destination&&String(out.amount)===plan.amount&&
    out.amount>=546n&&t.lock.amount-out.amount===networkFee);
  const [empty,leader,follower,script]=vin.witness,flag=coin==="XBT"?33:1;
  check(vin.witness.length===4&&!empty.length&&hex(script)===hex(t.claim.script)&&
    leader.at(-1)===flag&&follower.at(-1)===flag);
  const digest=spendDigest(coin,{...tx,...vin,script,prevAmount:t.lock.amount});
  check(secp256k1.verify(follower.slice(0,-1),digest,t.follower,
    {format:"der",prehash:false,lowS:true}));
  // recover verifies the maker's DER signature and that this exact release
  // reveals the committed follower share. Never retain that share here.
  const share=await recover(t.leader,t.x,digest,t.release,leader.slice(0,-1));
  share.fill(0);
  return tx.id;
}
async function makePlan(raw,s,account,kind,input,hash,replay=false){
  if(btcTimeoutKind(kind)){
    check(s.stage===kind+" ready"||s.stage===kind+" signed");
    const {planBtcTimeout}=await import("./operator-btc-refund.mjs");
    return {...await planBtcTimeout(raw,s,kind,lockSources(s.approved.get)),server:await endpoint(s.approved.get)};
  }
  const t=await terms(s),coin=kind==="claim"?t.a:t.b;
  const server=await endpoint(coin);
  const base={kind,coin,server,offer:s.offer,receive:s.approved.receive,asset:s.approved.get};
  if(kind==="funding"){
    check(isUtxoChain(s.approved.get)||s.approved.get==="USDC"||s.approved.get==="ETH"&&s.settlementAccount);
    check(!s.historyOnly&&!s.funding&&["lock evidence","funding signed"].includes(s.stage));
    if(s.settlementAccount){
      const {checkSettlementFunds}=await import("./operator-evm.mjs");
      await checkSettlementFunds(raw,s);
    }else if(s.approved.get==="USDC")await checkArcGas(s.arc.claimer);
    const {budget:q,change,paths,oldest}=await verifyFundingInputs(raw,account,coin,input,t.second.amount);
    let changeIndex=0;
    while(change&&paths.some(k=>k.branch===1&&k.index===changeIndex))changeIndex++;
    const changeScript=await walletScript(raw,coin,{branch:1,index:changeIndex});
    const lock=await checkMakerLock(raw,s.offer);
    check(lock.asset===s.approved.get);
    if(!isUtxoChain(lock.asset))check(lock.coin===undefined||lock.coin===coin);
    windowOpen({...lock,coin},kind);
    check(Date.now()-oldest<60000);
    if(isUtxoChain(s.approved.get))await verifyDirectFunding(raw,s,lock);
    // Save alongside the signed transaction, never in the approved plan.
    // A retry uses a temporary context, and a later head must not change the plan.
    s.makerProof=lockProof(s.btcLock?.txid||t.lock?.txid||s.lock,lock);
    return {...base,input,...(Array.isArray(input)?{paths}:paths[0]),...(changeIndex?{changeIndex}:{}),amount:String(t.second.amount),
      destination:t.second.script,charge:String(q.coordinationFee),feeScript:q.feeScript,
      fee:String(q.networkFee),change:String(change),changeScript};
  }
  check(s.funding&&["claim","recovery"].includes(kind));
  // A submitted claim has already disclosed the share. The maker spending
  // the opposite output must not suppress replay of our exact signed payout.
  // First broadcasts and every recovery still require the joint output.
  const n=replay&&kind==="claim"?null:await jointOutput(s,t);
  if(kind==="claim"){
    check(["released","claim signed"].includes(s.stage)&&t.release);
    const lock=await checkMakerLock(raw,s.offer);
    if(replay)check(isUtxoChain(lock.asset)&&lock.depth>=6&&lock.remaining>0);
    else windowOpen(lock,kind);
    const value=t.claim.outputs[0].amount,networkFee=t.claim.prevAmount-value;
    check(networkFee>=fee(lock.floor,150)&&networkFee<=maxFee&&
      hex(t.claim.outputs[0].script)===await walletScript(raw,coin));
    return {...base,amount:String(value),destination:hex(t.claim.outputs[0].script),fee:String(networkFee)};
  }
  check(["recoverable","recovery signed"].includes(s.stage));
  const reveal=await refundShare(raw,s,t,hash);
  reveal.fill(0);
  const f=fee(Math.max(n[coin].floor,n[coin].rate),112);
  check(t.second.amount-f>=546n);
  return {...base,amount:String(t.second.amount-f),fee:String(f),destination:await walletScript(raw,coin)};
}
const fundingRows=input=>Array.isArray(input)?input:[input];
const outpoint=r=>r.txid+":"+r.vout;
async function available(coin,row,owner){
  const reserved=await held(reservation(coin,row));
  return (!reserved||reserved===owner)&&!await held(frozen(coin,row));
}

async function fundingCandidates(coin,account,progress){
  check(isUtxoChain(coin));
  const keys=account.keys[coin].flat(),scripts=[...new Set(keys.map(k=>k.script))];
  const candidates=new Map();
  let rate=0;
  for(let i=0;i<scripts.length;i+=40){
    progress?.("scan",i/40+1,Math.ceil(scripts.length/40));
    const result=await wallet(coin,"coins",{scripts:scripts.slice(i,i+40),allowRewards:true});
    check(Number.isSafeInteger(result.height)&&Number.isSafeInteger(result.rate)&&result.rate>0);
    rate=Math.max(rate,result.rate);
    for(const r of result.rows){
      if(!Number.isSafeInteger(r.height)||r.height<=0||result.height-r.height<5||
        r.matures!==undefined&&(!Number.isSafeInteger(r.matures)||r.matures>result.height))continue;
      check(scripts.includes(r.script)&&/^[a-f0-9]{64}$/.test(r.txid)&&
        Number.isInteger(r.vout)&&r.vout>=0&&r.vout<65536&&/^[1-9]\d{0,15}$/.test(r.amount));
      check(!candidates.has(outpoint(r)));
      candidates.set(outpoint(r),r);
    }
  }
  return {candidates,rate};
}

// A read-only budget uses the same six-confirmation inventory as bidding.
// Fetch reservation flags together instead of one storage call per output.
export async function fundingPool(coin,account,excluded){
  const {candidates,rate}=await fundingCandidates(coin,account);
  const rows=[...candidates.values()];
  const flags=await chrome.storage.local.get(rows.flatMap(r=>[reservation(coin,r),frozen(coin,r)]));
  const free=[],held=[];
  for(const r of rows){
    if(flags[frozen(coin,r)])continue;
    if(excluded.has(outpoint(r))||flags[reservation(coin,r)])held.push(r);
    else free.push(r);
  }
  return {rate,free,held};
}
export async function fundingInventory(coin,account,excluded){
  const {rate,free,held}=await fundingPool(coin,account,excluded);
  return {rate,values:free.map(r=>BigInt(r.amount)),held:held.length};
}

// Prefer a single output, then take the largest eligible outputs first to
// minimize witness fees. Remember the exact order across refreshes and retries.
async function selectInput(s,{candidates,rate},selected,minRate=0){
  const {pay:coin,send}=s.approved,amount=BigInt(send);
  rate=Math.max(rate,minRate);
  if(selected){
    check(Array.isArray(selected)&&selected.length>0&&selected.length<=32&&new Set(selected).size===selected.length);
    const rows=selected.map(id=>candidates.get(id));
    for(const r of rows)check(r&&await available(coin,r));
    return rows.length===1?rows[0]:rows;
  }
  const rows=[...candidates.values()].sort((a,b)=>Number(BigInt(a.amount)-BigInt(b.amount))||
    outpoint(a).localeCompare(outpoint(b)));
  const target=amount+((amount*200n+9799n)/9800n);
  const minimum=target+fee(rate,172);
  for(const r of rows)if(BigInt(r.amount)>=minimum&&await available(coin,r))return r;
  const chosen=[];
  let total=0n;
  for(const r of rows.reverse()){
    if(chosen.length===32)break;
    if(!await available(coin,r))continue;
    chosen.push(r);total+=BigInt(r.amount);
    if(total>=target+fee(rate,172+69*(chosen.length-1)))return chosen;
  }
  throw Object.assign(Error("Insufficient spendable funds"),{code:"NO_SPENDABLE_INPUTS"});
}

async function verifyFundingInputs(raw,account,coin,input,amount,progress){
  const rows=fundingRows(input),keys=account.keys[coin].flat();
  check(rows.length>0&&rows.length<=32&&new Set(rows.map(outpoint)).size===rows.length);
  const paths=[],checked=new Map();
  let total=0n,oldest=Date.now(),budget,tip;
  for(const r of rows){
    const match=keys.find(k=>k.script===r.script);
    check(match);
    const {branch,index}=match;
    paths.push({branch,index});
    if(!checked.has(r.script)){
      check(r.script===await walletScript(raw,coin,match));
      checked.set(r.script,true);
    }
  }
  // Bound concurrency on the native bridge and reject stale batches.
  for(let i=0;i<rows.length;i+=4){
    progress?.("proof",i/4+1,Math.ceil(rows.length/4));
    await Promise.all(rows.slice(i,i+4).map(async r=>{
      const point={type:coin.toLowerCase()+"-output",txid:r.txid,index:r.vout};
      const snap=await native(coin==="XBT"?{...point,type:"xbt-funding",script:r.script}:point);
      const proof=checkUtxoDeposit(coin,point,r.script,snap,true);
      check(proof.amount===BigInt(r.amount));
      const node=snap[coin];
      check(!tip||(tip.height===node.height&&tip.hash===node.hash));
      tip=node;
      total+=proof.amount;
      oldest=Math.min(oldest,snap.observed);
      const q=feeBudget(coin,snap[coin],amount,maxFee,rows.length);
      if(!budget||q.networkFee>budget.networkFee)budget=q;
    }));
  }
  check(Date.now()-oldest<60000);
  if(total<budget.debit)throw Object.assign(Error("Funding rate changed"),{fundingRate:budget.rate});
  let change=total-budget.debit;
  if(change>0n&&change<546n){
    check(budget.networkFee+change<=maxFee);
    budget={...budget,debit:total,networkFee:budget.networkFee+change};
    change=0n;
  }
  return {budget,change,paths,oldest};
}

// Avoid inviting a maker to lock coins if this wallet cannot cover the bid.
// Funding still rechecks the output and budget after the maker locks.
export async function checkBidFunds(raw,id,account,revision,progress,excluded,batch){
  const s=await operatorSession(raw,id);
  check(canApprove(s)&&s.revision===revision&&["draft","refund reply"].includes(s.stage));
  const {pay:coin,send,get}=s.approved;
  if(!isUtxoChain(get))check(s.settlementAccount&&s.settlementAccount.chain===receiverChain(s.approved)&&
    s.settlementAccount.address===s.approved.destination);
  // A batch shares discovery for one pass only. Every input still goes
  // through its own proof and a fresh check after approval.
  if(batch&&!batch.has(coin))batch.set(coin,fundingCandidates(coin,account,progress));
  const inventory=await (batch?batch.get(coin):fundingCandidates(coin,account,progress));
  const scan=batch?{...inventory,candidates:new Map(inventory.candidates)}:inventory;
  // A Smart Buy leg cannot spend another approved leg's funding output.
  if(excluded)for(const id of excluded)scan.candidates.delete(id);
  progress?.("select");
  let input=await selectInput(s,scan),q;
  try{
    q=(await verifyFundingInputs(raw,account,coin,input,BigInt(send),progress)).budget;
  }catch(err){
    // A node can require a higher rate than Electrum estimated. Reselect
    // only before approval. A saved grant must never acquire another input.
    if(!Number.isSafeInteger(err.fundingRate))throw err;
    // Reuse this read's candidates only. Recheck reservations, ownership,
    // amounts and fresh node proofs for the selection at the higher rate.
    progress?.("select");
    input=await selectInput(s,scan,undefined,err.fundingRate);
    q=(await verifyFundingInputs(raw,account,coin,input,BigInt(send),progress)).budget;
  }
  if(isUtxoChain(get))await endpoint(get);
  return {...q,input,server:await endpoint(coin)};
}
export async function prepare(raw,id,account,selected){
  const s=await operatorSession(raw,id);
  check(!s.historyOnly);
  const kind=({"lock evidence":"funding",released:"claim",recoverable:"recovery",
    "refund ready":"refund","swipe ready":"swipe"})[s.stage];
  check(kind);
  const input=kind==="funding"?await selectInput(s,await fundingCandidates(s.approved.pay,account),selected):undefined;
  const plan=await makePlan(raw,s,account,kind,input,s.refundHash);
  return {plan,revision:s.revision,expires:Date.now()+60000};
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const directSwap=s=>isUtxoChain(s.approved.get)&&isUtxoChain(s.approved.pay);
// A new review may select a different transport, never a different payment.
// Leave the encrypted record untouched until a matching approval commits.
async function selectedPlan(s){
  const {plan}=s.pendingTx;
  return directSwap(s)?{...plan,server:await endpoint(plan.coin)}:plan;
}

// An acknowledgement is not confirmation. A history lookup can veto a retry,
// never authorize one. makePlan still requires independent unspent proofs.
async function checkDropped(s,plan){
  if(!["Electrum acknowledged","Submission uncertain"].includes(s.receipt))return;
  const t=await terms(s),{kind,coin,server}=plan;
  const tx=transaction(unhex(s.pendingTx.raw));
  const scripts=kind==="funding"?fundingRows(plan.input).map(r=>r.script):
    [kind==="recovery"?t.second.script:kind==="swipe"?hex(t.refund.outputs[0].script):t.lock.script];
  check(tx.inputs.length===scripts.length);
  const histories=new Map();
  for(const [i,script] of scripts.entries()){
    if(!histories.has(script)){
      const {rows}=await wallet(coin,"swap-history",{script},server);
      check(Array.isArray(rows)&&rows.length<=128&&rows.every(r=>
        typeof r.txid==="string"&&/^[a-f0-9]{64}$/.test(r.txid)&&
        Number.isSafeInteger(r.height)&&r.height>=-1&&r.txid!==tx.id));
      histories.set(script,rows);
    }
    const parent=hex(tx.inputs[i].txid);
    check(histories.get(script).filter(r=>r.txid===parent&&r.height>0).length===1);
  }
}

// Reconstruct the signing context without rolling back the journal.
function retryContext(s){
  const tx=s.pendingTx,kind=tx?.plan?.kind;
  check(!s.historyOnly&&["funding","claim","recovery","refund","swipe"].includes(kind)&&s.stage===kind+" submitted"&&
    (s.receipt==="Submission uncertain"||directSwap(s)&&s.receipt==="Electrum acknowledged")&&
    transaction(unhex(tx.raw)).id===tx.txid);
  if(kind==="funding")check(s.funding?.txid===tx.txid&&s.funding.raw===tx.raw);
  return {...s,stage:kind+" signed",funding:kind==="funding"?undefined:s.funding};
}
export async function reviewRetry(raw,id,account){
  const s=await operatorSession(raw,id),context=retryContext(s);
  const plan=await selectedPlan(s),{txid}=s.pendingTx;
  await checkDropped(s,plan);
  if(plan.kind==="claim")check(await verifyPayout(raw,s,plan,s.pendingTx)===txid);
  check(same(plan,await makePlan(raw,context,account,plan.kind,plan.input,s.refundHash,true)));
  return {plan,txid,retry:true,revision:s.revision,expires:Date.now()+60000};
}
// Save the exact approved plan and retry pin in the same commit as the
// transaction. A manually signed transaction cannot inherit a worker pin.
async function checkpointGrant(s,autoId){
  if(!autoId||!s.resumeApproval)return;
  const {lockGrants}=await chrome.storage.session.get("lockGrants");
  const grant=lockGrants?.[autoId];
  check(s.resumeApproval.id===autoId&&grant?.mode==="completion"&&grant.until===s.resumeApproval.until);
  s.resumeApproval={...grant,id:autoId};
}
export async function authorize(raw,account,review,live,backup,autoId){
  check(armed||fundedUtxo);
  const {plan,expires,revision,txid,retry:requestedRetry}=structuredClone(review);
  const {offer:id,kind,input,coin,server}=plan;
  return navigator.locks.request("addresses-"+account.fingerprint,async()=>{
    const s=await operatorSession(raw,id);
    const cutoff=kind==="funding"?sendBy(s):undefined;
    if(kind==="funding"&&!isUtxoChain(s.approved.get))check(Number.isSafeInteger(cutoff));
    const valid=()=>live()&&Date.now()<expires&&expires<=Date.now()+60000&&
      (cutoff===undefined||Date.now()<cutoff*1000);
    check(!s.historyOnly&&canApprove(s)&&(armed||s.route==="nostr-peer")&&valid()&&revision===s.revision);
    if(txid&&kind==="funding")await verifyFundingBackup(raw,backup,s);
    const retry=requestedRetry===true;
    if(retry)check(txid&&s.pendingTx.txid===txid);
    const context=retry?retryContext(s):s;
    if(txid){
      check(context.stage===kind+" signed"&&s.pendingTx.txid===txid&&same(plan,await selectedPlan(s)));
      if(retry)await checkDropped(s,plan);
    }
    const fresh=await makePlan(raw,context,account,kind,input,s.refundHash,retry);
    check(valid()&&same(fresh,plan)&&await endpoint(coin)===server);
    if(retry&&kind==="funding")s.makerProof=context.makerProof;
    const t=await terms(s);
    if(!txid){
      check(!s.pendingTx||kind==="recovery"&&s.stage==="recoverable");
      let signed;
      if(kind==="funding"){
        for(const r of fundingRows(input))check(await available(coin,r));
        const prev=Array.isArray(input)?input.map((r,i)=>({...r,...plan.paths[i]})):input;
        signed=await jointPayment(raw,coin,prev,t.joint,t.second.amount,BigInt(plan.fee),maxFee,plan.branch,plan.index,plan.changeIndex);
      }else if(kind==="claim")signed=await usingKeys(raw,s,k=>operatorClaim(s.approved,s.messages,k));
      else if(btcTimeoutKind(kind)){
        const {signBtcTimeout}=await import("./operator-btc-refund.mjs");
        signed=await signBtcTimeout(raw,s,plan,lockSources(s.approved.get),valid);
      }
      else{
        const reveal=await refundShare(raw,s,t,s.refundHash);
        try{signed=await usingKeys(raw,s,k=>recoverJoint(raw,coin,s.funding.txid,t.joint,t.second.amount,
          BigInt(plan.fee),k.share,reveal))}
        finally{reveal.fill(0)}
      }
      check(valid()&&transaction(unhex(signed.raw)).id===signed.txid);
      if(kind==="claim"||kind==="recovery")await verifyPayout(raw,s,plan,signed);
      check(valid());
      s.pendingTx={...signed,plan};
      s.stage=kind+" signed";
      await checkpointGrant(s,autoId);
      check(valid());
      await operatorSession(raw,id,s);
      return s.stage;
    }
    const signed=s.pendingTx;
    check(transaction(unhex(signed.raw)).id===txid);
    if(kind==="claim"||kind==="recovery"){
      check(await verifyPayout(raw,s,plan,signed)===txid);
    }
    if(btcTimeoutKind(kind)){
      const {verifyBtcTimeout}=await import("./operator-btc-refund.mjs");
      check(await verifyBtcTimeout(raw,s,plan,lockSources(s.approved.get),signed)===txid);
    }
    if(kind==="funding"){
      const rows=fundingRows(input);
      check(verifyPayment({chain:coin,input:rows.map(r=>({...r,amount:BigInt(r.amount)})),joint:plan.destination,
        amount:t.second.amount,change:plan.changeScript,networkFee:BigInt(plan.fee),limit:maxFee},signed.raw)===txid);
      for(const r of rows)check(await available(coin,r,txid));
      check(valid());
      await chrome.storage.local.set(Object.fromEntries(rows.map(r=>[reservation(coin,r),txid])));
      s.funding=signed;
    }
    check(valid()&&await endpoint(coin)===server&&valid());
    signed.plan.server=server;
    s.stage=kind+" submitted";
    await checkpointGrant(s,autoId);
    check(valid());
    s.receipt="Submission uncertain";
    await operatorSession(raw,id,s);
    check(valid()&&await endpoint(coin)===server&&valid());
    const reply=await wallet(coin,"swap-broadcast",{txid,raw:signed.raw},server);
    check(reply.txid===txid);
    s.receipt="Electrum acknowledged";
    await operatorSession(raw,id,s);
    return s.receipt;
  });
}
export async function signedReview(raw,id){
  const s=await operatorSession(raw,id);
  check(!s.historyOnly&&s.stage===s.pendingTx.plan.kind+" signed");
  return {plan:await selectedPlan(s),txid:s.pendingTx.txid,revision:s.revision,expires:Date.now()+60000};
}

export async function discardUnsignedAttempt(raw,id,revision){
  const s=await operatorSession(raw,id);
  check(s.revision===revision&&s.stage===s.pendingTx.plan.kind+" signed");
  const kind=s.pendingTx.plan.kind;
  // A restored checkpoint could already be on chain. Do not permit
  // re-funding with a different outpoint from an old signed archive.
  check(kind==="recovery"||kind==="claim");
  s.stage=kind==="claim"?"released":"recoverable";
  delete s.pendingTx;
  await operatorSession(raw,id,s);
  return "Local signature cleared. Recheck the on-chain state.";
}

// Only expose the swap-specific share in the claim call. Once a provider
// sees calldata the share must be treated as disclosed, even after rejection.
export async function arcRelease(raw,id,revision,live){
  check(armed&&live());
  const s=await operatorSession(raw,id);
  check(!s.historyOnly&&s.approved.get==="USDC"&&s.revision===revision&&s.stage==="awaiting escrow release"&&!s.disclosed);
  const proof=await chrome.runtime.sendMessage({type:"arc-request"});
  check(proof?.address===s.arc.claimer&&proof.id===null&&proof.asset==="USDC");
  await verifyRecipient({recipient:proof,expires:proof.expires},{});
  await checkArcGas(s.arc.claimer);
  const t=await terms(s),n=await jointOutput(s,t);
  const e=await checkMakerLock(raw,id);
  const valid=()=>live()&&Date.now()<proof.expires&&Date.now()-n.observed<60000;
  check(valid()&&e.stage===2&&!e.outcome&&e.deadlines[1]-Math.max(e.now,Date.now()/1000)>3600);
  const [{Interface,AbiCoder,keccak256},{default:abi},{escrow,commitment}]=await Promise.all([
    import("./evidence/ethers.js"),import("./evidence/abi.mjs"),import("./evidence/engine.mjs")]);
  const a=s.arc,contract=new Interface(abi),type=contract.getFunction("claim").inputs[0];
  const tuple=[a.owner,a.claimer,a.claim,a.refund,...e.deadlines,BigInt(a.atoms)*10000000000n,a.nonce];
  check(keccak256(AbiCoder.defaultAbiCoder().encode([type],[tuple]))===e.swap);
  await usingKeys(raw,s,async k=>{
    const secret="0x"+hex(k.share);
    check(valid()&&commitment(secret)===a.claim);
    const data=contract.encodeFunctionData("claim",[tuple,secret]);
    check(/^0x5193161c[a-f0-9]{640}$/.test(data));
    s.disclosed={swap:e.swap,contract:escrow,at:Date.now()};
    s.receipt="Arc claim requested. Treat the swap share as exposed";
    await operatorSession(raw,id,s);
    check(valid());
    const result=await chrome.runtime.sendMessage({type:"arc-release",nonce:proof.nonce,from:a.claimer,data});
    check(result?.ok);
  });
  return "Review the claim in your EVM wallet. Verify the transaction hash here after finalization.";
}

