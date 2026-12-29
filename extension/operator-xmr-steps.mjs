// Private taker worker. The caller serializes by offer, owns the live grant,
// publishes the exact saved outbox and monitors the submitted Monero sweep.
// One advance can make several durable writes. Reload the journal on errors.
import {sha256} from "./crypto-lib.js";
import {hex,unhex,transaction} from "./transaction.mjs";
import {fingerprint,layout} from "./vault.mjs";
import {walletScript} from "./engine.mjs";
import {segwit} from "./receive.mjs";
import {operatorSession,verifyOperatorBackup} from "./recovery.mjs";
import {verifyLocalProof} from "./monero-joint.mjs";
import {prepareMoneroAcceptance} from "./monero-session.mjs";
import {seconds} from "./relay.mjs";
import {coordination,spends} from "./preflight.mjs";
import {feePreview} from "./operator-fees.mjs";
import {observeMonero,moneroStatus} from "./operator-xmr-wallet.mjs";
import {xmrUtxoRate,xmrFundingInputs,xmrFundingSize} from "./operator-xmr-utxo.mjs";
import {selectXmrFunding,prepareXmrFunding,pendingXmrInputs,planXmrChain,signXmrChain,readXmrChain,recoverXmrChainShare}
  from "./operator-xmr-chain.mjs";

const check=(ok,reason)=>{if(!ok)throw Error("Monero settlement: "+reason)};
// Session storage can return the grant's object keys in a different order.
function same(a,b) {
  if(a===b)return true;
  if(!a||!b||typeof a!=="object"||typeof b!=="object"||Array.isArray(a)!==Array.isArray(b))return false;
  const keys=Object.keys(a);
  return keys.length===Object.keys(b).length&&keys.every(k=>Object.hasOwn(b,k)&&same(a[k],b[k]));
}
const hash=s=>typeof s==="string"&&/^[a-f0-9]{64}$/.test(s)&&!/^0+$/.test(s);
const atoms=s=>typeof s==="string"&&/^[1-9][0-9]{0,18}$/.test(s);
const pin=data=>hex(sha256(new TextEncoder().encode(JSON.stringify(data))));
const native=req=>globalThis.paperclip.dispatch(req);
const local=()=>chrome.storage.local;
const fee=(rate,size)=>(BigInt(rate)*BigInt(size)+999n)/1000n;
const sent=(coin,input)=>"sent-"+coin+"-"+input.txid+":"+input.vout;
async function endpoint(coin) {
  const {servers={}}=await local().get("servers");
  const server=servers[coin]||defaults[coin];
  check(typeof server==="string"&&server.length>0&&server!=="rpc","wallet endpoint");
  return server;
}
async function available(coin,funding,owner) {
  const keys=xmrFundingInputs(funding).map(i=>[sent(coin,i),"frozen-"+coin+"-"+i.txid+":"+i.vout]);
  const flags=await local().get(keys.flat());
  return keys.every(([key,frozen])=>!flags[frozen]&&(!flags[key]||(hash(owner)&&flags[key]===owner)));
}
const sources=server=>({native,endpoint:server,verifyProof:verifyLocalProof,available,coordination:true});
function terms(raw,s) {
  const a=s.approved, leader=a.get==="XMR", coin=leader?a.pay:a.get;
  check(s.xmrVersion===1 && !s.historyOnly && !s.imported && s.pending===false && s.local===a.taker &&
    s.network==="main-v1-"+layout(raw) && s.offer===a.offer && s.messages[0].id===a.bid &&
    s.deadline===s.messages[0].sent+600 && a.kind===5 && a.unit===2 &&
    (leader||a.pay==="XMR") && ["BTC","LTC","XBT"].includes(coin) &&
    a.minimum===a.receive && a.variable===false && a.flexible===false &&
    atoms(a.send)&&atoms(a.receive)&&Number.isSafeInteger(s.firstHeight)&&s.firstHeight>0,
    "wrong journal");
  return {coin,leader,rate:xmrUtxoRate(a,s.offerRow),amount:leader?a.send:a.receive};
}
async function preview(raw,s,input) {
  const {coin,leader,rate,amount}=terms(raw,s), a=s.approved;
  const script=await walletScript(raw,coin), server=await endpoint(coin);
  check(script==="0014"+(leader?a.refundDestination:a.destination),"wallet destination");
  const address=segwit(unhex(script.slice(4),20),coin);
  const fp=await fingerprint(raw);
  const role=leader?"leader":"follower";
  const service=feePreview(a.pay,a.send), charge=String(service.amount);
  let fundingAddress=null;
  if(leader) {
    const expected=coordination(coin,BigInt(amount));
    const inputs=xmrFundingInputs(input);
    check(inputs.every(i=>hash(i.txid)&&Number.isInteger(i.vout)&&i.vout>=0&&i.vout<65536&&
      /^0014[0-9a-f]{40}$/.test(i.script)&&i.script!==expected.script&&atoms(i.amount))&&
      atoms(input.amount)&&atoms(input.fee)&&BigInt(input.amount)<=2100000000000000n&&
      inputs.reduce((sum,i)=>sum+BigInt(i.amount),0n)===BigInt(input.amount)&&
      input.charge===charge && expected.amount===service.amount && input.feeScript===expected.script &&
      segwit(unhex(expected.script.slice(4),20),coin)===service.address,
      "funding quote");
    const change=BigInt(input.amount)-BigInt(amount)-BigInt(input.fee)-service.amount;
    check((change===0n||change>=546n)&&BigInt(input.fee)<=100000n&&
      BigInt(input.fee)===fee(rate,xmrFundingSize(inputs.length,true,change)),"funding fee");
    if(inputs.every(i=>i.script===inputs[0].script))
      fundingAddress=segwit(unhex(inputs[0].script.slice(4),20),coin);
  } else check(input===null,"unexpected funding input");
  const fundingFee=input?.fee??"0";
  // Exact BasicSwap budgets, including the 12-atom claim buffer. The
  // time-based CSV script has 118 bytes at all supported delays.
  const refund=fee(rate,150), claim=refund+12n;
  const refundSpend=fee(rate,150), swipe=fee(rate,131);
  const timeoutFee=refund+(leader?refundSpend:swipe);
  const payoutLimit=timeoutFee>claim?timeoutFee:claim;
  check(payoutLimit<=100000n && payoutLimit+546n<=BigInt(amount),"payout fee cap");
  const binding=pin([s.offer,a.bid,a.maker,a.taker,s.nonce,s.network,s.firstHeight,
    s.deadline,s.offerRow.payload,a.get,a.pay,a.send,a.receive,a.lock,script]);
  return {offer:s.offer,bid:a.bid,binding,coin,role,fingerprint:fp,server,input,amount,
    get:a.get,pay:a.pay,send:a.send,receive:a.receive,
    fundingAddress,
    feeRate:String(rate),address,script,fundingFee,networkFee:String(BigInt(fundingFee)+payoutLimit),
    charge,feeAddress:service.address,feeScript:input?.feeScript??null,
    feeAsset:a.pay,total:String(BigInt(a.send)+BigInt(fundingFee)+service.amount),
    payoutLimit:String(payoutLimit),claimFee:String(claim),refundFee:String(refund),
    refundSpendFee:String(refundSpend),swipeFee:String(swipe)};
}

export async function quoteXmrChain(raw,session,account,excluded) {
  const s=structuredClone(session), {coin,leader}=terms(raw,s);
  check(same(s,await operatorSession(raw,s.offer)),"stale quote");
  const server=await endpoint(coin);
  const io=sources(server);
  if(excluded)io.available=(coin,input)=>!excluded.has(input.txid+":"+input.vout)&&available(coin,input);
  const input=leader?(s.funding??await selectXmrFunding(raw,s,io)):null;
  const q=await preview(raw,s,input);
  check(q.server===server && q.fingerprint===account.fingerprint &&
    same(s,await operatorSession(raw,s.offer)),"quote changed");
  return q;
}

// Only a specifically requested, already-broadcast lock can migrate from a
// build that predates encrypted consent. Normal builds have no migration pin.
const legacyPin="";
export function pinnedLock(s){
  const a=s.approved,r=s.chainTx?.lock;
  return !!legacyPin&&s.resumeApproval===undefined&&a.kind===5&&a.pay==="XBT"&&a.get==="XMR"&&
    s.stage==="contract notice"&&s.acceptedAt>0&&s.settlement?.length===2&&s.outbox?.length===0&&
    s.receipt==="Relay acknowledged"&&r?.state==="acknowledged"&&hash(s.lock)&&r.txid===s.lock&&
    pin([a.pay,s.lock,a.send,a.receive])===legacyPin;
}
export async function priorLockQuote(raw,s){
  check(pinnedLock(s)&&s.funding,"unknown lock");
  const r=s.chainTx.lock,p=r.plan,q=await preview(raw,s,s.funding);
  const reservations=xmrFundingInputs(q.input).map(i=>sent(q.coin,i));
  const flags=await local().get(reservations);
  check(reservations.every(key=>flags[key]===s.lock)&&p.kind==="lock"&&
    p.expectedTxid===s.lock&&transaction(unhex(r.raw)).id===s.lock&&p.receive===q.receive&&
    p.send===q.send&&p.lockSeconds===s.approved.lock,"funding record");
  checkPlan(p,q);
  const {verifyContract}=await import("./operator-xmr.mjs");
  const {plan,payloads}=await verifyContract(s);
  check(payloads.length===2&&plan.lock.txid===s.lock&&plan.lock.vout===0&&
    String(plan.lock.amount)===q.amount,"contract lock");
  return q;
}

function checkPlan(plan,q) {
  const {kind}=plan;
  check(plan.coin===q.coin && plan.offer===q.offer && plan.bid===q.bid &&
    plan.role===q.role && String(plan.feeRate)===q.feeRate,"wrong chain plan");
  if(kind==="contract"||kind==="lock") {
    check(q.role==="leader"&&same(plan.funding,q.input)&&plan.fee===q.fundingFee&&
      plan.amount===q.amount && plan.refundDestination===q.script.slice(4),"funding cap");
  } else {
    const spend=kind==="refundReply"?"refund":
      ["xmrLock","release","claimNotice"].includes(kind)?"claim":kind;
    check(plan.fee===q[spend+"Fee"] && BigInt(q.amount)-BigInt(plan.amount)<=BigInt(q.payoutLimit),
      "payout cap");
    if(kind==="claim"||kind==="swipe"||kind==="refundSpend")
      check(plan.destination===q.script,"payout destination");
  }
}

// A history hit is only a reason to wait. Only readXmrChain can confirm it.
async function scriptHistory(q,script) {
  const r=await native({type:"wallet",coin:q.coin,endpoint:q.server,op:"swap-history",script});
  check(!r?.error && Array.isArray(r?.rows)&&r.rows.length<=128,"wallet history");
  return r.rows;
}
async function seen(q,script,txid) {
  return (await scriptHistory(q,script)).some(row=>row.txid===txid);
}

// A wallet reservation or history row is only a hint. Ask the independent
// witness about a spender only after matching the exact prevout locally.
async function conflictingSpend(q,inputs,lock,live){
  const flags=await local().get(inputs.map(i=>sent(q.coin,i)));
  const scripts=[...new Set(inputs.map(i=>i.script))];
  const tick=Math.floor(Date.now()/60000);
  const script=scripts[tick%scripts.length];
  const rows=await scriptHistory(q,script);
  if(rows.some(r=>r.txid===lock))return;
  const candidates=rows.filter(r=>hash(r.txid)&&Number.isSafeInteger(r.height)&&r.height>0&&
    !inputs.some(i=>i.txid===r.txid)).sort((a,b)=>b.height-a.height);
  // Bound work for reused addresses. Rotate through older transactions too.
  if(!candidates.length)return;
  const hints=new Set(Object.values(flags));
  const first=candidates.find(r=>hints.has(r.txid))??candidates[0];
  const offset=Math.floor(tick/scripts.length)*2%candidates.length;
  for(const {txid,height} of new Set([first,...candidates.slice(offset,offset+2)])){
    if(!live())return;
    const prev=await native({type:"wallet",coin:q.coin,endpoint:q.server,op:"previous",txid,height});
    if(!prev?.raw||prev.error)continue;
    const input=inputs.find(i=>i.script===script&&spends(prev.raw,i)===txid);
    if(input)return {input,txid,height};
  }
}

// Called under the offer lock, including after a monitoring grant expires.
// This path can only retire a lock that can no longer be mined.
export async function checkFundingConflict(raw,s,live){
  const a=s.approved,record=s.chainTx?.lock;
  if(!live()||s.stage!=="chain lock pending"||s.route!=="nostr-peer"||!s.acceptedAt||
    s.historyOnly||s.imported||s.pending||s.outbox?.length||s.lockObserved||s.lockDepth||
    s.xmrTxid||s.payment||s.sweep||s.observedClaim||s.verifiedClaim||s.payout||
    s.receipt!=="Submission uncertain"||record?.state!=="uncertain"||record.txid!==s.lock||
    Object.keys(s.chainTx).length!==1||!s.funding||a.kind!==5||a.get!=="XMR"||
    !Number.isSafeInteger(s.deadline)||s.deadline>seconds())return false;
  const {coin,leader}=terms(raw,s);
  const inputs=xmrFundingInputs(s.funding),signed=transaction(unhex(record.raw));
  check(leader&&signed.id===s.lock&&signed.inputs.length===inputs.length&&
    inputs.every((i,k)=>hex(signed.inputs[k].txid)===i.txid&&signed.inputs[k].vout===i.vout&&
      /^0014[0-9a-f]{40}$/.test(i.script)),"changed lock inputs");
  const q={coin,server:await endpoint(coin)};
  const candidate=await conflictingSpend(q,inputs,s.lock,live);
  if(!candidate||!live())return false;
  const {verifyContract}=await import("./operator-xmr.mjs");
  const {plan,payloads}=await verifyContract(s);
  const lock=plan.lock;
  check(payloads.length===1&&plan.chain===coin&&lock.txid===signed.id&&lock.vout===0&&
    hex(signed.outputs[0].script)===lock.script&&record.plan.destination===lock.script,"changed lock");
  const {confirmedInputSpend}=await import("./operator-btc-refund.mjs");
  const {input,txid,height}=candidate;
  const {tx,proof}=await confirmedInputSpend(coin,input,txid,height,native);
  if(tx.id===s.lock||tx.outputs.some(o=>hex(o.script)===lock.script)||!live()||
    (await scriptHistory(q,lock.script)).length)return false;
  check(live()&&await endpoint(coin)===q.server&&same(s,await operatorSession(raw,s.offer))&&
    seconds()>=s.deadline&&live(),"stale funding check");
  await operatorSession(raw,s.offer,{...s,stage:"funding expired",fundingClosed:true,
    inputsUnspentAt:null,resumeApproval:false,receipt:"Funding input spent elsewhere",
    fundingConflict:{...proof,input:input.txid,vout:input.vout}});
  return true;
}

// Only the authenticated background poll can distinguish a monitoring
// grant from a funding reservation. Never infer this from a hidden alert.
export function checkedUnusedFunding(s,grant,now=Date.now()){
  const at=s?.inputsUnspentAt,a=s?.approved,q=grant?.chain;
  if(s?.fundingClosed!==true||s.lockObserved||s.historyOnly||s.imported||s.pending||
     s.stage!=="chain lock pending"||s.route!=="nostr-peer"||s.receipt!=="Submission uncertain"||
     s.chainTx?.lock?.state!=="uncertain"||!s.lock||s.chainTx.lock.txid!==s.lock||
     Object.keys(s.chainTx).length!==1||s.lockDepth||s.xmrTxid||s.payment||s.outbox?.length||
     a?.kind!==5||a.get!=="XMR"||!["BTC","XBT","LTC"].includes(a.pay)||
     !s.funding||!q||q.bid!==a.bid||q.offer!==s.offer||q.pay!==a.pay||!same(q.input,s.funding)||
     !Number.isSafeInteger(s.deadline)||s.deadline<=0||!Number.isSafeInteger(at)||
     at<s.deadline*1000||at>now||now-at>=300000)return;
  const points=(q.input.inputs??[q.input]).map(i=>i.txid+":"+i.vout);
  return {bid:a.bid,offer:s.offer,pay:a.pay,at,until:grant.until,points};
}

export async function advanceXmrChain(raw,session,grant,live) {
  let s=structuredClone(session);
  const {chain:q,xmrFee}=structuredClone(grant);
  const {leader,coin}=terms(raw,s);
  check(live()===true && s.route==="nostr-peer" && s.outbox.length===0 &&
    atoms(xmrFee) && BigInt(xmrFee)<=10000000000n &&
    same(q,await preview(raw,s,q.input)) && (!s.funding||same(s.funding,q.input)),
    "changed grant or journal");
  const io=sources(q.server);
  // Keep the worker / auto-backup import cycle out of module initialization.
  const {queueMoneroMessage,receiveMoneroNotice,verifyContract,
    scanMoneroLock,payMonero}=await import("./operator-xmr.mjs");
  async function current() {
    check(live()===true && same(s,await operatorSession(raw,s.offer)) &&
      await endpoint(coin)===q.server && live()===true,"grant or revision expired");
    return true;
  }
  async function save(fields) {
    await current();
    const next={...s,...fields};
    await operatorSession(raw,s.offer,next);
    s=next;
    return next;
  }
  async function plan(kind) {
    const p=await planXmrChain(raw,s,kind,io);
    checkPlan(p,q);
    return p;
  }
  async function message(kind) {
    const p=await plan(kind);
    const {payload}=await signXmrChain(raw,s,p,io,current);
    if(kind==="release") {
      await ready(s);
      await plan(kind);
    }
    await current();
    return queueMoneroMessage(raw,s,payload,live);
  }
  async function ready(state) {
    const lock=await observeMonero(raw,state);
    check(lock?.ready===true && lock.txid===state.xmrTxid && lock.unlocked===true &&
      lock.confirmations>=10 && lock.inclusionVerified===true && lock.address===state.joint &&
      lock.amount===(leader?state.approved.receive:state.approved.send),"Monero payment not ready");
    return lock;
  }
  async function pay(kind) {
    // payMonero calls this both before preparation and after backup, passing
    // the new revision on each invocation. Never persist a recovered scalar.
    return payMonero(raw,s,kind,xmrFee,async(state,use)=>{
      await current();
      if(kind==="lock") {
        check(!leader&&!state.xmrTxid&&!await observeMonero(raw,state),"existing Monero payment");
        await plan("xmrLock");
        await current();
        return use();
      }
      await ready(state);
      const share=await recoverXmrChainShare(raw,state,leader?"claim":"refundSpend",io,current);
      try {return await use(share)} finally {share.fill(0)}
    },live);
  }
  async function submit(kind) {
    const funding=kind==="lock", old=s.chainTx?.[kind];
    if(old?.state==="acknowledged")return s;
    // Funding history was just checked under the offer lock. Other spends
    // have their own history and remain eligible after the bid deadline.
    if(!funding&&old&&await seen(q,old.plan.destination,old.txid))return s;
    const guard=async()=>{
      if(funding)check(await available(coin,q.input,s.chainTx?.lock?.txid),"reserved or frozen input");
      return current();
    };
    await guard();
    let p,signed;
    if(funding){
      ({plan:p,signed}=await prepareXmrFunding(raw,s,io,review=>{
        checkPlan(review,q);
        if(old)check(same({...old.plan,revision:s.revision},review),"changed funding plan");
        return guard;
      }));
    }else{
      p=await plan(kind);
      signed=await signXmrChain(raw,s,p,io,guard);
    }
    check(transaction(unhex(signed.raw)).id===p.expectedTxid && signed.txid===p.expectedTxid,
      "signed transaction mismatch");
    const prepared=funding&&(!old||old.state==="prepared");
    if(old)check((prepared||old.state==="uncertain") && old.raw===signed.raw && old.txid===signed.txid &&
      same({...old.plan,revision:p.revision},p),"different retry transaction");
    const record={...signed,plan:p,state:prepared?"prepared":"uncertain"};
    // A signed backup is not evidence of a broadcast. Never downgrade a
    // previous attempt, including journals from before the prepared state.
    if(!old||!funding)await save({chainTx:{...s.chainTx,[kind]:record},stage:"chain "+kind+" pending",
      receipt:prepared?"Signed locally":"Submission uncertain",...(funding?{lock:signed.txid}:{})});
    const {backup}=await import("./operator-auto.mjs");
    const file=await backup(raw);
    await verifyOperatorBackup(raw,file,s);
    await guard();
    if(kind==="claim")await ready(s);
    const fresh=await plan(kind);
    check(same({...p,revision:s.revision},fresh),"changed chain after backup");
    if(funding) {
      await guard();
      check(seconds()<s.deadline,"funding deadline");
      if(prepared){
        await save({chainTx:{...s.chainTx,lock:{...record,state:"uncertain"}},receipt:"Submission uncertain"});
        await guard();
        check(seconds()<s.deadline,"funding deadline");
      }
      const reservations=xmrFundingInputs(q.input).map(i=>[sent(coin,i),signed.txid]);
      await local().set(Object.fromEntries(reservations));
    }
    await guard();
    if(funding)check(seconds()<s.deadline,"funding deadline");
    const result=await native({type:"wallet",op:"swap-broadcast",coin,endpoint:q.server,
      txid:signed.txid,raw:signed.raw,...(funding?{sendBy:s.deadline}:{})});
    check(!result?.error && result?.txid===signed.txid,"missing broadcast acknowledgement");
    return save({chainTx:{...s.chainTx,[kind]:{...record,state:"acknowledged"}},
      stage:"chain "+kind+" submitted",receipt:"Electrum acknowledged"});
  }

  await current();
  if(s.stage==="needs contract") {
    check(leader && !s.acceptedAt && !s.funding && await available(coin,q.input),"funding unavailable");
    const draft={...s,funding:q.input};
    const p=await planXmrChain(raw,draft,"contract",io);
    checkPlan(p,q);
    const {contract}=await signXmrChain(raw,draft,p,io,current);
    const next=await prepareMoneroAcceptance(raw,s,{now:seconds(),verifyProof:verifyLocalProof,
      prover:native,contract:()=>contract});
    await verifyContract(next);
    check(await available(coin,q.input),"input no longer available");
    await current();
    return save({...next,revision:s.revision,funding:q.input});
  }
  check(s.acceptedAt && (!leader||s.funding),"missing contract or input");
  if(["funding expired","monero sweep submitted","XMR received","recovered",coin+" received","counterparty swipe"].includes(s.stage))return s;
  if(s.stage==="monero sweep prepared" && s.sweep && await moneroStatus(s.sweep.txid))
    return save({stage:"monero sweep submitted",receipt:"Monero sweep observed"});
  const {plan:t,payloads}=await verifyContract(s);
  if(!payloads.length)return leader?receiveMoneroNotice(raw,s,8,live):message("refundReply");
  if(payloads.length===1) {
    if(!leader)return receiveMoneroNotice(raw,s,9,live);
    const record=s.chainTx?.lock;
    if(record?.state==="acknowledged") {
      check(record.txid===t.lock.txid && s.lock===record.txid,"wrong acknowledged lock");
      return message("claimNotice");
    }
    if(record)check(record.txid===t.lock.txid&&s.lock===record.txid&&
      record.plan.destination===t.lock.script,"wrong pending lock");
    if(record && await seen(q,t.lock.script,t.lock.txid)) {
      // A history match is display evidence only. Never turn it into an
      // acknowledgement or send a notice without the verified contract.
      if(s.receipt!=="Lock seen")await save({receipt:"Lock seen",lockObserved:true,inputsUnspentAt:null,chainTx:{...s.chainTx,
        lock:{...record,state:"uncertain"}}});
      const proof=await readXmrChain(raw,s,io);
      check(proof.lockTxid===record.txid,"wrong recovered lock");
      if(proof.status==="lock"&&proof.available&&proof.remaining>0)return message("claimNotice");
    } else {
      // No new funding after expiry. Keep watching any possible submission
      // so a late lock still takes the normal proof and recovery path.
      if(record&&s.receipt==="Lock seen")await save({receipt:"Submission uncertain",lockObserved:true});
      // Once inputs can be selected again, even a clock rollback must not
      // let this grant submit its old lock. Continue checking for a late lock.
      if(s.fundingClosed||seconds()>=s.deadline){
        // Only the new pre-handoff state proves that this wallet never
        // attempted a broadcast. Absence alone cannot close an older bid.
        if(record?.state==="prepared"&&s.receipt==="Signed locally"&&
          s.stage==="chain lock pending"&&!s.xmrTxid&&!s.payment&&!s.lockDepth&&
          Object.keys(s.chainTx).length===1&&await available(coin,q.input)){
          return save({stage:"funding expired",receipt:"Lock not sent"});
        }
        if(record?.state==="uncertain"&&!s.lockObserved&&s.receipt==="Submission uncertain"){
          if(await available(coin,q.input)){
            // Check lock history every tick. Refresh the more expensive
            // input proofs before their ten-minute display window expires.
            const at=s.inputsUnspentAt;
            if(s.fundingClosed&&Number.isSafeInteger(at)&&at>=s.deadline*1000&&at<=Date.now()&&Date.now()-at<300000)return s;
            let observed;
            try{observed=await pendingXmrInputs(raw,s,io)}
            catch(error){
              if(at)await save({inputsUnspentAt:null});
              throw error;
            }
            if(await available(coin,q.input))return save({fundingClosed:true,inputsUnspentAt:observed});
          }
          if(s.inputsUnspentAt)return save({inputsUnspentAt:null});
        }
        return s;
      }
      return navigator.locks.request("addresses-"+q.fingerprint,()=>submit("lock"));
    }
  }
  // Collect the signed release even if Electrum or a proof service is down.
  // Only the inbox writes here. The next pass must still prove both locks
  // and check the remaining time before it can sign a claim.
  let releaseError;
  if(!leader&&payloads.length===2&&s.stage==="monero lock submitted"&&s.xmrTxid){
    check(s.payment?.txid===s.xmrTxid,"unbound Monero payment");
    try{
      const next=await receiveMoneroNotice(raw,s,10,live);
      if(next.settlement.length===3)return next;
    }catch(error){
      // A failed inbox read must not prevent a timeout refund or recovery.
      await current();
      releaseError=error;
    }
  }
  const rows=await scriptHistory(q,t.lock.script);
  if(!rows.some(row=>row.txid===t.lock.txid))return s;
  // Display only the exact contract spend. A history hit never authorizes
  // collection. readXmrChain still verifies depth, inclusion and witness.
  if(leader&&payloads.length===3){
    const observed=rows.some(row=>row.txid===t.claim.id)&&!rows.some(row=>row.txid===t.refund.id);
    const claim=observed?t.claim.id:null;
    if((s.observedClaim??null)!==claim)await save({observedClaim:claim,verifiedClaim:null});
  }
  const state=await readXmrChain(raw,s,io);
  check(state.lockTxid===t.lock.txid&&(!s.lock||s.lock===t.lock.txid),"changed script lock");
  // Record the first verified depth for display. Every settlement decision
  // still uses the fresh proof above, never the saved count.
  if(!s.lock||s.lockDepth===undefined)await save({lock:t.lock.txid,lockDepth:state.lockDepth});
  if(leader&&state.status==="claim"&&s.verifiedClaim!==state.txid)
    await save({verifiedClaim:state.txid});
  if(state.status==="claim"||state.status==="refundSpend") {
    const sweep=leader===(state.status==="claim");
    if(!sweep)return save({stage:leader?"recovered":coin+" received",payout:state.txid,
      receipt:"Contract payout confirmed"});
    if(!leader&&!s.payment&&!s.xmrTxid)return save({stage:"recovered",receipt:"Unfunded swap refunded"});
    const lock=await scanMoneroLock(raw,s,live);
    if(!lock?.ready||lock.txid!==s.xmrTxid)return s;
    check(leader||s.payment?.txid===lock.txid,"recovery payment mismatch");
    return pay("sweep");
  }
  if(state.status==="swipe") {
    return save({stage:leader?"counterparty swipe":coin+" received",payout:state.txid,
      receipt:"Timeout payout confirmed"});
  }
  if(!state.available)return s;
  if(state.status==="refund") {
    if(leader)return state.remaining?submit("refundSpend"):s;
    if(!state.remaining&&s.xmrTxid&&s.payment?.txid===s.xmrTxid)return submit("swipe");
    return s;
  }
  check(state.status==="lock","unexpected contract state");
  if(!state.remaining)return submit("refund");
  if(leader) {
    if(payloads.length!==2||state.remaining<=3720)return s;
    const lock=await scanMoneroLock(raw,s,live);
    if(!lock?.ready||lock.txid!==s.xmrTxid)return s;
    return message("release");
  }
  if(!s.xmrTxid) {
    check(payloads.length===2,"unexpected release before payment");
    if(state.remaining<=7320)return s;
    const lock=await scanMoneroLock(raw,s,live);
    if(lock) {
      check(s.payment?.txid===lock.txid,"unexpected Monero lock");
      return s;
    }
    return pay("lock");
  }
  check(s.payment?.txid===s.xmrTxid,"unbound Monero payment");
  if(payloads.length===2){
    if(releaseError)throw releaseError;
    return s.stage==="monero lock submitted"?s:receiveMoneroNotice(raw,s,10,live);
  }
  if(state.remaining<=3720)return s;
  if(!(await scanMoneroLock(raw,s,live))?.ready)return s;
  return submit("claim");
}
