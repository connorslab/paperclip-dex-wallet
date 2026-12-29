import {transferReserve,returnGas} from "./delegation.mjs";
// Extension-local only. The worker owns the grant lifetime, outbox delivery
// and sweep confirmation. Keep advancing after that confirmation until
// evmComplete. Never expose a journal (particularly attempt.signed) to a page.
import {operatorSession,operatorAccounts,verifyOperatorBackup} from "./recovery.mjs";
import {verifyLocalProof,withMoneroBidKeys} from "./monero-joint.mjs";
import {hex,unhex} from "./transaction.mjs";
import {sha256} from "./crypto-lib.js";
import {Transaction,toQuantity as q} from "./evidence/ethers.js";
import {escrow} from "./evidence/engine.mjs";
import {lockProof} from "./evm-lock-proof.mjs";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import {feePreview} from "./operator-fees.mjs";
import {claimGasRequest} from "./operator-fees.mjs";
import {fundingHold} from "./operator-evm-gas.mjs";
import {settlementAddress} from "./operator-evm-account.mjs";
import {openXmrEvm} from "./operator-xmr-evm.mjs";
import {xmrEvmFunds,signXmrEvmDraft,verifyExpiredXmrEvmBid} from "./operator-xmr-evm-sign.mjs";
import {observeMonero} from "./operator-xmr-wallet.mjs";

const check=(ok,reason="journal")=>{if(!ok)throw Error("Monero EVM "+reason)};
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const now=()=>Math.floor(Date.now()/1000);
const scale=10000000000n;
const stable="0x3600000000000000000000000000000000000000";
const address=x=>typeof x==="string"&&/^0x[0-9a-f]{40}$/.test(x)&&BigInt(x)>65535n;
function amount(x){
  check(typeof x==="string"&&/^(0|[1-9][0-9]{0,77})$/.test(x),"amount");
  return BigInt(x);
}
function quantity(x){
  check(typeof x==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x),"quantity");
  return BigInt(x);
}
export async function xmrEvmReaders(chain){
  const {reader}=await import("./operator-peer.mjs");
  const readers=[reader(0,chain),reader(1,chain)];
  check(readers[0]!==readers[1]&&readers.every(r=>typeof r==="function"),"independent readers");
  return readers.map(read=>async(method,...args)=>{
    const result=await read(method,...args);
    if(method!=="eth_getTransactionByBlockHashAndIndex"||result?.type!=="0x2")return result;
    const v=result.yParity??result.v;
    check(["0x0","0x1"].includes(v)&&(result.v==null||result.v===v),"signature");
    return {...result,v};
  });
}

async function binding(raw,s){
  const {approved:a,settlementAccount:d}=s;
  const {address:from,index,chain,external}=d,asset=chain===1?"ETH":"USDC";
  const owner=a.get==="XMR",net=owner?a.send:a.receive;
  const fee=feePreview(asset,net),feeAddress=fee.address.toLowerCase();
  check(s.xmrVersion===1&&!s.historyOnly&&!s.imported&&s.offer===a.offer&&s.local===a.taker&&
    a.bid===s.messages[0].id&&a.kind===7&&a.unit===2&&a.variable===false&&a.flexible===false&&
    a.minimum===a.receive&&fee.chain===chain&&(owner?a.pay===asset:a.pay==="XMR"&&a.get===asset)&&
    address(from)&&from===s.account&&from===await settlementAddress(raw,chain,index)&&
    address(external)&&![from,escrow,stable,feeAddress].includes(external),"account binding");
  const gasBudget=owner&&a.gasRequest?claimGasRequest(asset):"0";
  const gasTarget=owner&&a.gasRequest?a.claimer?.toLowerCase():undefined;
  if(gasTarget)check(address(gasTarget)&&![from,external,escrow,stable,feeAddress].includes(gasTarget)&&
    amount(a.gasRequest)>0n&&amount(a.gasRequest)<=20n*amount(gasBudget),"claim gas binding");
  for(const {offer,account:other} of await operatorAccounts(raw)){
    if(offer===s.offer)continue;
    check(!other||other.chain!==chain||other.index!==index&&other.address!==from,"duplicate account");
  }
  return {offer:s.offer,bid:a.bid,chain,index,address:from,external,asset,owner,gasBudget,gasTarget,
    pay:a.pay,get:a.get,send:a.send,receive:a.receive,duration:a.lock,feeAddress,
    principal:String(owner?amount(net)*scale:0n),charge:String(owner?fee.amount*scale:0n)};
}

function costs(b,fees,payoutGas=returnGas){
  const gas=b.chain===1?145000n:180000n,price=amount(fees.maxFeePerGas);
  check(price>0n&&price<=(b.chain===1?5000000000n:1000000000000n)&&
    amount(fees.maxPriorityFeePerGas)<=price&&amount(fees.gasLimit)===gas&&
    amount(fees.maxTotalFee)===gas*price,"budget");
  const networkFee=price*(b.owner?3n*gas+21000n+payoutGas+(b.gasTarget?21000n:0n):gas+payoutGas);
  // A reserve increases the deposit only. Keep the existing aggregate
  // and per-action spending caps, including grants saved before 0.19.6.
  const hold=fees.fundingReserve===undefined?gas*price:amount(fees.fundingReserve);
  check(hold>=gas*price,"funding reserve");
  const required=b.owner?amount(b.principal)+amount(b.charge)+networkFee-gas*price+hold+
    amount(b.gasBudget):hold;
  return {networkFee:String(networkFee),required:String(required),total:String(required)};
}

function unused(s,b){
  return s.acceptedAt&&!s.lock&&!s.payment&&!s.xmrTxid&&!s.settlement&&!s.pending&&
    !s.xmrEvm?.attempt&&!s.readySigned&&!s.sweep&&now()>=s.deadline+(b.owner?0:b.duration);
}

// Routing only. Keep the original grant checks in the worker and dispatch
// this case before publishing a stale outbox or fetching more maker replies.
export function expiredXmrEvmBid(s){
  const a=s?.approved;
  return s?.xmrVersion===1&&a?.kind===7&&["draft","awaiting maker"].includes(s.stage)&&
    !s.historyOnly&&s.acceptedAt===undefined&&Number.isSafeInteger(s.deadline)&&now()>=s.deadline&&
    (a.get==="XMR"&&["ETH","USDC"].includes(a.pay)||a.pay==="XMR"&&["ETH","USDC"].includes(a.get));
}

// account is the common worker's unlocked wallet view. Only the separately
// derived and journal-pinned EVM account may be used as the deposit address.
export async function quoteXmrEvm(raw,s,account,reviewedFees){
  s=structuredClone(s);
  const b=await binding(raw,s),readers=await xmrEvmReaders(b.chain);
  const e=s.xmrEvm;
  if(expiredXmrEvmBid(s)||e?.expiredBid){
    await verifyExpiredXmrEvmBid(raw,s,verifyLocalProof);
    const {balanceWei:available,fees,nonce}=await xmrEvmFunds(s.settlementAccount,readers,{
      transfer:true,prior:reviewedFees,destinations:[b.address,b.external],reviewPending:!!e?.attempt,
      unusedAfter:e?.attempt?undefined:s.deadline});
    const remaining=amount(available)-amount(fees.maxTotalFee);
    check(same(s,await operatorSession(raw,s.offer)),"stale return quote");
    return {...b,...fees,returnOnly:true,principal:"0",charge:"0",required:"0",shortfall:"0",
      available,nonce,networkFee:fees.maxTotalFee,total:fees.maxTotalFee,
      returnAmount:String(remaining>0n?remaining:0n)};
  }
  const {balanceWei:available,fees,nonce,market,unsettled}=await xmrEvmFunds(s.settlementAccount,readers,
    {prior:reviewedFees,reviewPending:!!e?.attempt,destinations:[b.address,b.external,...(b.owner?[b.feeAddress]:[])]});
  const minimum=fundingHold(market,b.owner,amount(fees.maxFeePerGas));
  const hold=reviewedFees?.fundingReserve===undefined?minimum:amount(reviewedFees.fundingReserve);
  check(hold>=minimum,"reserve changed");
  const fundingReserve=String(hold),cost=costs(b,{...fees,fundingReserve});
  // A restart must not ask the user to deposit a locked principal again.
  // Never depend on fresh deposits to reconcile an already signed action.
  let required=amount(cost.required);
  if(e?.attempt||s.evmComplete||s.settlement||unused(s,b))required=0n;
  else if(b.owner&&s.lock){
    const ready=s.readySigned?0n:amount(fees.maxTotalFee);
    required=amount(b.charge)+ready+hold+transferReserve*amount(fees.maxFeePerGas)+
      (e?.history?.drip?0n:amount(b.gasBudget));
  }
  const delta=required-amount(available);
  check(same(s,await operatorSession(raw,s.offer)),"stale quote");
  return {...b,...fees,fundingReserve,...cost,required:String(required),available,nonce,shortfall:String(delta>0n?delta:0n),
    ...(s.stage==="draft"&&unsettled?{unsettled:true}:{})};
}

function authorize(b,c,expired){
  if(c?.returnOnly===true){
    const price=amount(c.maxFeePerGas);
    check(expired&&Object.entries({...b,principal:"0",charge:"0"}).every(([k,v])=>c[k]===v)&&
      c.shortfall==="0"&&c.required==="0"&&(c.gasLimit==="21000"||c.gasLimit===String(returnGas))&&price>0n&&
      price<=(b.chain===1?5000000000n:1000000000000n)&&amount(c.maxPriorityFeePerGas)<=price&&
      amount(c.maxTotalFee)===amount(c.gasLimit)*price&&c.total===c.maxTotalFee&&c.networkFee===c.total,"return approval");
    return;
  }
  // Existing grants retain their original exact limits. The submission
  // path still charges each transfer against the saved aggregate cap.
  check(c&&Object.entries(b).every(([k,v])=>c[k]===v)&&c.shortfall==="0"&&
    amount(c.available)>=amount(c.required)&&[returnGas,21000n].some(limit=>{
      const cost=costs(b,c,limit);
      return c.networkFee===cost.networkFee&&c.total===cost.total;
    }),"approval mismatch");
}

// The two readers must include the identical signed call in a canonical
// finalized block. A relay acknowledgement is never confirmation.
async function mined(d,readers){
  const hints=await Promise.all(readers.map(read=>read("eth_getTransactionReceipt",d.hash)));
  if(hints.every(r=>r===null))return null;
  if(hints.some(r=>!r))return false;
  const signed=Transaction.from(d.signed);
  check(signed.hash===d.hash&&signed.serialized===d.signed&&signed.chainId===BigInt(d.chain)&&
    signed.from.toLowerCase()===d.address&&signed.type===2&&signed.nonce===d.nonce,"draft");
  const {result}=await finalizedSnapshot(d.chain,readers,async(provider,{head})=>{
    if(hints.some(r=>quantity(r.blockNumber)>quantity(head.number)))return false;
    const req=(method,...params)=>provider.request({method,params});
    const r=await req("eth_getTransactionReceipt",d.hash);
    const block=await req("eth_getBlockByNumber",r.blockNumber,false);
    check(r.status==="0x1"&&block.hash===r.blockHash&&block.number===r.blockNumber&&
      quantity(block.number)>BigInt(d.height)&&quantity(block.timestamp)<=quantity(head.timestamp)&&
      r.from?.toLowerCase()===d.address&&r.to?.toLowerCase()===signed.to.toLowerCase(),"receipt");
    const tx=await req("eth_getTransactionByBlockHashAndIndex",block.hash,r.transactionIndex);
    check(tx.hash===d.hash&&tx.blockHash===block.hash&&tx.blockNumber===block.number&&
      tx.transactionIndex===r.transactionIndex&&tx.from?.toLowerCase()===d.address&&
      tx.to?.toLowerCase()===signed.to.toLowerCase()&&tx.input===signed.data&&tx.type==="0x2"&&
      (tx.chainId==null||tx.chainId===q(d.chain))&&tx.nonce===q(d.nonce)&&
      tx.gas===q(signed.gasLimit)&&tx.value===q(signed.value)&&
      tx.maxFeePerGas===q(signed.maxFeePerGas)&&tx.maxPriorityFeePerGas===q(signed.maxPriorityFeePerGas)&&
      (!tx.accessList||Array.isArray(tx.accessList)&&!tx.accessList.length)&&
      /^0x[0-9a-f]{1,64}$/.test(tx.r)&&/^0x[0-9a-f]{1,64}$/.test(tx.s)&&
      BigInt(tx.r)===BigInt(signed.signature.r)&&BigInt(tx.s)===BigInt(signed.signature.s)&&
      tx.v===q(signed.signature.yParity),"mined call");
    const used=quantity(r.gasUsed),price=quantity(r.effectiveGasPrice),base=quantity(block.baseFeePerGas);
    const offered=base+signed.maxPriorityFeePerGas;
    check(used>=21000n&&used<=signed.gasLimit&&price>0n&&base<=signed.maxFeePerGas&&
      price===(offered<signed.maxFeePerGas?offered:signed.maxFeePerGas)&&
      await req("eth_getTransactionCount",d.address,head.number)===q(d.nonce+1),"receipt cost");
    return {hash:d.hash,nonce:d.nonce,height:Number(block.number),block:block.hash,
      destination:signed.to.toLowerCase(),amount:String(signed.value),gasCost:String(used*price)};
  });
  return result;
}

// A read-only check after a restart has no signing grant. Bind the account
// and replay the same negotiation and finalized escrow as normal settlement.
export async function inspectXmrMaker(raw,s,live){
  const b=await binding(raw,s);
  check(!b.owner&&live(),"unexpected owner");
  const api=await openXmrEvm(s,{readers:await xmrEvmReaders(b.chain),
    verifyProof:verifyLocalProof,current:live});
  return api.inspect();
}

async function run(raw,input,grant,live){
  const s=await operatorSession(raw,input.offer);
  check(s&&same(s,input)&&live()===true,"stale session");
  const b=await binding(raw,s),c=grant.chain;
  const expired=expiredXmrEvmBid(s)||s.xmrEvm?.expiredBid===true;
  authorize(b,c,expired);
  check((expired||s.route==="nostr-peer"&&s.acceptedAt&&s.outbox.length===0)&&
    s.deadline===s.messages[0].sent+600&&amount(grant.xmrFee)>0n&&
    amount(grant.xmrFee)<=10000000000n&&amount(grant.xmrFee)<=amount(b.owner?b.receive:b.send)/20n,
    "negotiation");
  const {queueMoneroMessage,receiveMoneroNotice,scanMoneroLock,payMonero}=await import("./operator-xmr.mjs");
  const readers=await xmrEvmReaders(b.chain);
  const current=async()=>live()===true&&same(s,await operatorSession(raw,s.offer))&&live()===true;
  const io={readers,live,current,verifyProof:verifyLocalProof,observeXmr:()=>observeMonero(raw,s),
    scalar:()=>withMoneroBidKeys(raw,s.nonce,s.offer,keys=>keys.share.slice())};
  const open=(row=s)=>openXmrEvm(row,io);
  const save=async stage=>{
    check(live()===true,"expired authorization");
    s.stage=stage;
    await operatorSession(raw,s.offer,s);
    check(await current(),"journal changed");
    return s;
  };
  check(await current(),"stale session");
  if(s.evmComplete||s.stage==="monero sweep submitted")return s;
  const e=s.xmrEvm??{history:{}},history=e.history;
  if(expired){
    await verifyExpiredXmrEvmBid(raw,s,verifyLocalProof);
    check(await current(),"expired bid changed");
    if(!e.expiredBid){
      const view=await xmrEvmFunds(s.settlementAccount,readers,{transfer:true,
        destinations:[b.address,b.external],unusedAfter:s.deadline});
      check(view.nonce===0&&await current(),"unused deposit");
      s.xmrEvm={...e,expiredBid:true,expiredFrom:s.stage,outcome:"unused",terminal:"draft cancelled"};
      // Retire only unsent envelopes from this expired local bid. Never
      // publish an old outbox when resuming the withdrawal.
      s.route="nostr-peer";
      s.outbox=[];
      return save("evm unused deposit");
    }
  }
  const caps=action=>({...c,action,nonce:Object.keys(history).length,revision:s.revision,until:now()+60});
  const reserved=Object.values(history).reduce((n,x)=>n+amount(x.gasCost),0n);
  async function relay(){
    const d=e.attempt;
    check(s.pending===true&&d&&d.nonce===Object.keys(history).length&&!history[d.action]&&
      d.address===b.address&&d.chain===b.chain&&d.bid===b.bid,"attempt");
    const {backup}=await import("./operator-auto.mjs");
    const archive=await backup(raw);
    await verifyOperatorBackup(raw,archive,s);
    check(await current(),"stale backup");
    // Rebuild from the current transcript and both networks after backup.
    // Never replace a potentially submitted transaction with a new signature.
    const verified=await signXmrEvmDraft(raw,s,d.action,caps(d.action),io,d);
    check(reserved+amount(verified.fees.maxTotalFee)<=amount(c.networkFee)&&
      await current()&&now()<verified.until,"submission expired");
    const reply=await globalThis.paperclip.dispatch({
      type:"evm-submit",chain:d.chain,signed:d.signed,hash:d.hash,
      approval:hex(sha256(unhex(d.signed.slice(2))))});
    check(reply?.hash===d.hash&&await current(),"submission uncertain");
    s.receipt="EVM submission acknowledged";
    return save("evm "+d.action+" submitted");
  }
  async function submit(action){
    check(!e.attempt&&!history[action]&&s.pending===false&&await current(),"already pending");
    const draft=await signXmrEvmDraft(raw,s,action,caps(action),io);
    check(reserved+amount(draft.fees.maxTotalFee)<=amount(c.networkFee)&&await current(),"fee reserve");
    s.xmrEvm=e;
    if(action==="lock")e.timingVersion=2;
    e.attempt=draft;
    s.pending=true;
    s.receipt="EVM submission uncertain";
    await save("evm "+action+" pending");
    return relay();
  }
  if(e.attempt){
    const d=e.attempt,action=d.action;
    check(s.pending===true&&d.address===b.address&&d.chain===b.chain&&d.bid===b.bid&&
      !history[action]&&d.nonce===Object.keys(history).length,"pending binding");
    const evidence=await mined(d,readers);
    if(evidence===null){
      // A pending nonce is a veto, never a reason to sign a replacement.
      const counts=await Promise.all(readers.map(read=>read("eth_getTransactionCount",b.address,"pending")));
      if(counts.some(n=>quantity(n)>BigInt(d.nonce)))return s;
      return relay();
    }
    if(!evidence)return s;
    const row={...s};
    if(action==="lock"){
      row.lock=d.hash;
      if(b.chain===5042)row.start=d.start;
    }else if(action==="claim"||action==="refund")row.settlement=d.hash;
    const api=expired?await verifyExpiredXmrEvmBid(raw,row,verifyLocalProof):await open(row);
    const state=api.unused?null:await api.inspect();
    if(api.unused)check(action==="withdraw","unused deposit");
    if(expired)check(evidence.destination===b.external&&evidence.nonce===0,"return destination");
    if(action==="release")check(state.stage>=2&&state.id===d.swap,"release");
    if(action==="drip")check(b.gasTarget&&evidence.destination===b.gasTarget&&
      amount(evidence.amount)>0n&&amount(evidence.amount)<=amount(b.gasBudget),"claim gas transfer");
    if(action==="claim"||action==="refund")
      check(state.settlement===d.hash&&state.outcome===(action==="claim"?"claimed":"refunded"),"settlement");
    check(await current(),"stale confirmation");
    Object.assign(s,row);
    history[action]=evidence;
    if(action==="lock"){
      s.makerProof=lockProof(state.lock,{...state,asset:b.asset});
      s.makerProof.refundCutoff=state.deadlines[0]-3600;
    }
    if(action==="release"){s.readySigned=true;s.xmrTxid=d.xmrTxid}
    delete e.attempt;
    s.pending=false;
    s.receipt="EVM transaction finalized";
    if(action==="withdraw"){
      s.evmComplete=true;
      return save(e.terminal);
    }
    return save("evm "+action+" confirmed");
  }
  check(s.pending===false,"unrecognized pending action");
  async function withdraw(){
    const view=await xmrEvmFunds(s.settlementAccount,readers,{transfer:true,prior:c,destinations:[b.address,b.external],
      unusedAfter:expired?s.deadline:undefined});
    check(view.nonce===Object.keys(history).length&&await current(),"withdrawal nonce");
    if(amount(view.balanceWei)<=amount(view.fees.maxTotalFee)){
      check(amount(view.fees.maxFeePerGas)<=amount(c.maxFeePerGas),"withdrawal cap");
      e.remainder=view.balanceWei;
      s.evmComplete=true;
      return save(e.terminal);
    }
    return submit("withdraw");
  }
  if(expired)return withdraw();
  if(unused(s,b)){
    check(!Object.keys(history).length,"unused account");
    if(e.outcome==="unused")return withdraw();
    s.xmrEvm=e;
    e.outcome="unused";
    e.terminal="draft cancelled";
    return save("evm unused deposit");
  }
  if(b.owner&&!s.lock){
    check(s.stage==="negotiated"&&!history.lock,"lock stage");
    return submit("lock");
  }
  if(!b.owner&&!s.notice)return receiveMoneroNotice(raw,s,19,live);
  const api=await open(),state=await api.inspect();
  check(await current()&&(!b.owner||history.lock?.hash===state.lock),"lock history");
  if(!b.owner&&!s.makerProof){
    s.makerProof=lockProof(state.lock,{...state,asset:b.asset});
    await save(s.stage);
  }
  if(state.outcome){
    const claimed=state.outcome==="claimed";
    if(!e.outcome){
      s.xmrEvm=e;
      e.outcome=state.outcome;
      s.settlement=state.settlement;
      s.lock=state.lock;
      return save("evm "+state.outcome);
    }
    check(e.outcome===state.outcome&&s.settlement===state.settlement,"changed settlement");
    const sweep=b.owner===claimed&&(b.owner||s.payment||s.xmrTxid);
    if(sweep&&!(s.sweep&&s.sweepDepth>=10)){
      if(!s.xmrTxid){
        const lock=await scanMoneroLock(raw,s,live);
        check(lock&&(!s.payment||lock.txid===s.payment.txid),"missing joint payment");
        return s;
      }
      return payMonero(raw,s,"sweep",grant.xmrFee,async(row,consume)=>
        (await open(row)).withRevealed(bytes=>consume(bytes)),live);
    }
    if(!e.terminal){
      if(!b.owner&&state.outcome==="refunded"&&!s.payment&&!s.xmrTxid&&!s.sweep)
        s.makerRefund={txid:state.settlement,lock:state.lock,height:state.height,block:state.block};
      e.terminal=claimed?b.get+" received":b.owner?"owner refunded":"recovered";
      return save("evm payout");
    }
    if(b.owner&&claimed&&!history.fee)return submit("fee");
    return withdraw();
  }
  const [first,second,third]=state.deadlines,time=Math.max(now(),state.finalized);
  if(b.owner){
    if(state.noticePayload&&!e.notified){
      if(s.stage!=="contract notice")return queueMoneroMessage(raw,s,state.noticePayload,live);
      e.notified=true;
      return save("awaiting monero lock");
    }
    if(state.finalized>=second&&time<third-3600)return submit("refund");
    if(state.stage===1&&time<first-3600){
      const lock=await scanMoneroLock(raw,s,live);
      if(lock?.ready){
        if(b.gasTarget&&!history.drip){
          const {result}=await finalizedSnapshot(b.chain,readers,async(provider,{head})=>({
            balance:await provider.request({method:"eth_getBalance",params:[b.gasTarget,head.number]})}));
          if(quantity(result.balance)<amount(b.gasBudget))return submit("drip");
        }
        return submit("release");
      }
      if(!lock&&!s.xmrTxid&&state.finalized>=first-7200)return submit("refund");
    }
    return s;
  }
  if(!s.xmrTxid){
    if(await scanMoneroLock(raw,s,live)){
      check(!s.payment||s.xmrTxid===s.payment.txid,"recovered payment");
      return s;
    }
    return payMonero(raw,s,"lock",grant.xmrFee,async(row,consume)=>{
      const plan=await (await open(row)).funding();
      const view=await xmrEvmFunds(row.settlementAccount,readers,{anchor:plan,prior:c,destinations:[b.address,b.external]});
      check(view.nonce===0&&amount(view.balanceWei)>=fundingHold(view.market,false,amount(c.maxFeePerGas))&&
        amount(view.fees.maxFeePerGas)<=amount(c.maxFeePerGas)&&
        amount(view.fees.maxPriorityFeePerGas)<=amount(c.maxPriorityFeePerGas),"claim reserve");
      check(plan.swap===state.id&&plan.until>now()&&await current(),"funding deadline");
      return consume();
    },live,state.lock);
  }
  if((state.stage===2||state.finalized>=first)&&time<second-3600||state.finalized>=third){
    const lock=await scanMoneroLock(raw,s,live);
    if(lock?.ready)return submit("claim");
  }
  return s;
}

export async function advanceXmrEvm(raw,s,grant,live){
  const input=structuredClone(s),approval=structuredClone(grant);
  return navigator.locks.request("paperclip-evm-owner-v1",()=>run(raw,input,approval,live));
}
