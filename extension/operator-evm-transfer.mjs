import {journalName} from "./vault.mjs";
import {externalGas,returnGas} from "./delegated-return.mjs";
import {minimumLock} from "./lock-policy.mjs";
// Private extension service. The trusted UI supplies live approval and the
// dedicated signer. Neither a destination nor an amount comes from the UI.
import {Transaction,keccak256,toQuantity as q,toUtf8Bytes} from "./evidence/ethers.js";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import {escrow} from "./evidence/engine.mjs";
import {operatorSession,operatorOffers} from "./recovery.mjs";
import {settlementAddress,validateSettlementFunds} from "./operator-evm-account.mjs";
import {feePreview} from "./operator-fees.mjs";

const check=ok=>{if(!ok)throw Error("Unverified transfer")};
const word=x=>typeof x==="string"&&/^0x[0-9a-f]{64}$/.test(x)&&BigInt(x)>0n;
const address=x=>typeof x==="string"&&/^0x[0-9a-f]{40}$/.test(x)&&BigInt(x)>65535n;
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const digest=v=>keccak256(toUtf8Bytes(JSON.stringify(v)));
const stable="0x3600000000000000000000000000000000000000";
const reviews=new Map();
const lock=fn=>navigator.locks.request("paperclip-evm-owner-v1",{ifAvailable:true},held=>{
  check(held);
  return fn();
});
function units(x){
  check(typeof x==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x));
  return BigInt(x);
}
function number(x){
  const n=Number(units(x));
  check(Number.isSafeInteger(n));
  return n;
}
function gasCost(chain,f,action){
  const cap=chain===1?5000000000n:1000000000000n;
  check(f&&Object.keys(f).length===4&&
    ["gasLimit","maxFeePerGas","maxPriorityFeePerGas","maxTotalFee"].every(k=>
      typeof f[k]==="string"&&/^(0|[1-9][0-9]{0,19})$/.test(f[k])));
  const price=BigInt(f.maxFeePerGas),cost=BigInt(f.gasLimit)*price;
  check((f.gasLimit==="21000"||action==="withdraw"&&BigInt(f.gasLimit)===returnGas)&&price>0n&&price<=cap&&BigInt(f.maxPriorityFeePerGas)<=price&&
    cost<=BigInt(f.maxTotalFee)&&BigInt(f.maxTotalFee)<=(chain===1?145000n:180000n)*cap);
  return cost;
}

async function current(raw,expected){
  const s=await operatorSession(raw,expected.offer);
  check(s&&same(s,expected));
  return s;
}
// Bind the stage to the actual transcript. A receiver's maker lock is
// compatible with cancellation only once its UTXO funding window has closed.
function cancellationSource(s,paying){
  check(!s.imported&&!s.funding&&!s.fundingProof&&!s.pendingTx&&!s.ownerHistory&&!s.ready&&
    !s.disclosed&&!s.ownerNotice&&!s.ownerSettlement&&!s.ownerConfirmation&&!s.ownerPayout&&
    !s.settlement&&!s.refundHash&&Array.isArray(s.messages));
  const expired=t=>Number.isSafeInteger(t)&&t>0&&Math.floor(Date.now()/1000)>t;
  if(s.route===undefined){
    check(!s.arc&&!s.lock&&s.messages.length===2);
    return "draft";
  }
  check(s.route==="nostr-peer"&&expired(s.deadline));
  if(!s.arc){
    check(!s.lock&&s.messages.length===2);
    return "awaiting maker";
  }
  check(s.arc.chain===s.settlementAccount.chain);
  if(paying){
    check(s.messages.length===3&&s.arc.owner===s.approved.destination&&
      !s.lock&&!s.arc.start&&!s.arc.deadline);
    return "escrow review";
  }
  if(s.messages.length===3){
    // A missing maker notice does not shorten the approved lock window.
    const duration=s.approved.lock;
    check(s.arc.claimer===s.approved.destination&&s.arc.owner===undefined&&s.lock===undefined&&
      s.arc.start===undefined&&s.arc.deadline===undefined&&!s.makerProof&&!s.btcLock&&!s.outbox&&
      !s.transferHistory?.fee&&Number.isSafeInteger(duration)&&duration>=minimumLock(s.approved)&&duration<=345600&&
      s.arc.duration===duration&&expired(s.deadline+duration));
    return "awaiting escrow";
  }
  check(s.messages.length===4&&s.arc.claimer===s.approved.destination&&
    word(s.lock)&&expired(s.arc.deadline)&&Number.isSafeInteger(s.arc.start)&&
    s.arc.start>0&&s.arc.deadline>s.arc.start);
  return "lock evidence";
}

// The encrypted operator journal marks imports on the outer database row.
// In particular a restored EVM payer draft need not have historyOnly set.
async function requireLocal(raw,s){
  const key=await crypto.subtle.importKey("raw",raw,{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const id="session/"+Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,
    toUtf8Bytes("Paperclip/"+s.network+"/index/"+s.offer))),b=>b.toString(16).padStart(2,"0")).join("");
  const row=await new Promise((resolve,reject)=>{
    const open=indexedDB.open(journalName(raw, s.network),1);
    open.onupgradeneeded=()=>open.transaction.abort();
    open.onerror=open.onblocked=()=>reject(Error());
    open.onsuccess=()=>{
      const db=open.result;
      try{
        const tx=db.transaction("locks","readonly"),request=tx.objectStore("locks").get(id);
        tx.oncomplete=()=>resolve(request.result);
        tx.onabort=()=>reject(Error());
      }catch(e){reject(e)}finally{db.close()}
    };
  });
  check(row?.revision===s.revision&&!row.imported);
}
async function account(raw,s){
  const a=s.approved,d=s.settlementAccount;
  check(!s.historyOnly&&!s.ownerPending&&
    s.verifiedOffer===true&&a.kind===7&&a.network==="main"&&a.offer===s.offer&&a.depth===6&&a.unit===2&&
    (d.chain===1||d.chain===5042)&&Number.isInteger(d.index)&&d.index>=0&&d.index<2147483648&&
    address(d.address)&&address(d.external)&&d.address!==d.external&&a.destination===d.address&&
    await settlementAddress(raw,d.chain,d.index)===d.address);
  const asset=d.chain===1?"ETH":"USDC",paying=a.pay===asset;
  check(["BTC","XBT","LTC"].includes(paying?a.get:a.pay)&&(paying||a.get===asset));
  // Reject a restored or duplicated account assignment shared by two swaps.
  for(const id of await operatorOffers(raw)){
    if(id===s.offer)continue;
    const other=(await operatorSession(raw,id)).settlementAccount;
    check(!other||other.chain!==d.chain||other.index!==d.index&&other.address!==d.address);
  }
  const fee=feePreview(asset,paying?a.send:a.receive);
  check(d.external!==fee.address.toLowerCase()&&![escrow,stable].includes(d.external));
  return {a,d,asset,paying,fee};
}

export async function cancelSettlementDraft(raw,s,live){
  try{
    s=structuredClone(s);
    return await lock(async()=>{
      check(live()===true);
      s=await current(raw,s);
      check(!s.transferPending&&!s.transferHistory);
      const {paying}=await account(raw,s);
      // Rewriting a row clears its outer import marker. Check it before
      // the revision-guarded write, including on EVM-funded offers.
      await requireLocal(raw,s);
      check(s.stage===cancellationSource(s,paying)&&live()===true);
      s.stage="draft cancelled";
      s.receipt="No lock submitted from this wallet";
      delete s.outbox;
      await operatorSession(raw,s.offer,s);
      reviews.delete(s.offer);
      return {offer:s.offer,stage:s.stage,revision:s.revision};
    });
  }catch{throw Error("Transfer cancellation refused")}
}

async function policy(raw,s,action){
  check(action==="fee"||action==="withdraw");
  let witness;
  const {a,d,asset,paying,fee}=await account(raw,s);
  const paid=s.transferHistory?.fee,completed=paying&&s.stage===a.get+" received";
  if(s.stage==="draft cancelled"){
    check(action==="withdraw");
    cancellationSource(s,paying);
    await requireLocal(raw,s);
  }else{
    check(s.route==="nostr-peer"&&s.arc.chain===d.chain&&word(s.lock)&&
      (paying?s.arc.owner:s.arc.claimer)===d.address);
    if(completed){
      check(!s.pendingTx&&!s.disclosed&&s.ownerPayout?.status==="confirmed"&&
        s.ownerSettlement?.outcome==="claimed"&&s.ownerSettlement.lock===s.lock&&
        s.ownerSettlement.chain===d.chain&&word(s.ownerSettlement.settlement)&&
        s.ownerHistory.lock.hash===s.lock&&String(s.arc.atoms)===a.send);
      const release=s.ownerHistory.release;
      if(release&&(Object.hasOwn(release,"sameBlockClaim")||
          release.block===s.ownerSettlement.transfer?.block)){
        const {orderedPayoutWitness}=await import("./operator-owner-payout.mjs");
        witness=await orderedPayoutWitness(raw,s);
      }
    }else if(paying){
      check(!s.pendingTx&&s.stage==="owner refunded"&&word(s.settlement)&&
        s.ownerHistory.refund.hash===s.settlement&&s.ownerHistory.refund.owner===d.address);
    }else{
      check(s.stage===asset+" received"&&word(s.settlement)&&!s.pendingTx||
        s.stage==="recovered"&&(!s.pendingTx||s.pendingTx.plan?.kind==="recovery"&&
          (s.pendingTx.plan.coin===undefined||s.pendingTx.plan.coin===a.pay)));
    }
  }
  const value=fee.amount*10000000000n;
  const destination=action==="fee"?fee.address.toLowerCase():d.external;
  check(address(destination)&&![d.address,escrow,stable].includes(destination));
  if(action==="fee")check(completed&&!paid);
  else if(completed)check(word(paid?.hash)&&paid.amount===String(value)&&
    paid.destination===fee.address.toLowerCase()&&paid.chain===d.chain);
  return {asset,chain:d.chain,address:d.address,index:d.index,destination,fee:value,witness};
}

// finalizedSnapshot pins the chain and escrow runtime. Its provider only
// exposes escrow code, so read EOA code directly at that same anchored height.
async function checkCode(read,p,addr,block){
  if(addr===p.destination&&p.action==="withdraw"){
    check(await externalGas(read,p.chain,addr,block)===BigInt(p.fees.gasLimit));
  }else check(await read("eth_getCode",addr,block)==="0x");
}
async function accounts(read,p,block){
  for(const addr of [p.address,p.destination]){
    await checkCode(read,p,addr,block);
    if(p.chain===5042){
      const data="0xfe575a87"+addr.slice(2).padStart(64,"0");
      check(await read("eth_call",{to:stable,data},block)==="0x"+"0".repeat(64));
    }
  }
}
async function snapshot(p,readers,prior,witness){
  const {height,hash,result}=await finalizedSnapshot(p.chain,readers,async(provider,{head,index})=>{
    if(witness)await witness(provider,head);
    const req=(method,...params)=>provider.request({method,params});
    const read=readers[index],at=head.number;
    if(prior){
      const anchor=await req("eth_getBlockByNumber",q(prior.height),false);
      check(anchor.number===q(prior.height)&&anchor.hash===prior.block);
    }
    await accounts(read,p,at);
    const balance=units(await req("eth_getBalance",p.address,at));
    const nonce=number(await req("eth_getTransactionCount",p.address,at));
    check(nonce<Number.MAX_SAFE_INTEGER&&units(head.gasLimit)>=BigInt(p.fees.gasLimit)&&
      units(head.baseFeePerGas)<=BigInt(p.fees.maxFeePerGas));
    // Unfinalized observations can veto a review but never supply a nonce.
    for(const addr of [p.address,p.destination])await checkCode(read,p,addr,"latest");
    for(const tag of ["latest","pending"])
      check(number(await read("eth_getTransactionCount",p.address,tag))===nonce);
    check(units(await read("eth_getBalance",p.address,"pending"))===balance);
    return {balance:String(balance),nonce};
  });
  return {...result,height,block:hash};
}
function unsigned(p){
  const {gasLimit,maxFeePerGas,maxPriorityFeePerGas}=p.fees;
  return Transaction.from({chainId:p.chain,type:2,nonce:p.nonce,to:p.destination,
    value:p.amount,gasLimit,maxFeePerGas,maxPriorityFeePerGas,accessList:[],data:"0x"});
}
function verify(p,wire){
  const tx=Transaction.from(wire);
  check(tx.isSigned()&&tx.serialized===wire&&tx.hash===keccak256(wire)&&
    tx.unsignedSerialized===unsigned(p).unsignedSerialized&&tx.from?.toLowerCase()===p.address);
  return tx.hash;
}
function pending(s,p){
  const x=s.transferPending;
  check(x.action===p.action&&x.hash===verify(p,x.signed)&&x.hash===p.hash);
  return x;
}
async function build(raw,s,action,io,prior){
  const {fee,witness,...base}=await policy(raw,s,action),x=s.transferPending;
  const fees=structuredClone(x?x.review.fees:io.fees),cost=gasCost(base.chain,fees,action);
  const p={offer:s.offer,revision:s.revision,action,...base,fees,gasCost:String(cost)};
  const view=await snapshot(p,io.readers,prior??x?.review,witness);
  const balance=BigInt(view.balance),nonce=view.nonce;
  const lastWithdrawal=s.transferHistory?.withdraw;
  if(lastWithdrawal)check(action==="withdraw"&&Number.isSafeInteger(lastWithdrawal.nonce)&&
    lastWithdrawal.nonce+1===nonce&&lastWithdrawal.chain===p.chain&&
    lastWithdrawal.destination===p.destination&&word(lastWithdrawal.hash));
  else if(s.stage==="draft cancelled")check(nonce===0);
  // A pre-fee archive must never authorize a second payment at a new nonce.
  if(action==="fee"){
    const last=s.ownerHistory.release??s.ownerHistory.lock;
    check(last.owner===p.address&&last.chain===p.chain&&last.accountNonce===nonce&&
      last.nonce+1===nonce&&last.hash===(s.ready??s.lock));
  }
  const amount=action==="fee"?fee:x?BigInt(x.review.amount):balance-cost;
  check(amount>0n&&amount+cost<=balance);
  Object.assign(p,view,{amount:String(amount),retry:!!x,expires:prior?.expires??Date.now()+60000});
  validateSettlementFunds({address:p.address,action,unsigned:unsigned(p).unsignedSerialized,expires:p.expires},
    {chain:p.chain,address:p.address,nonce,pendingNonce:nonce,balanceWei:p.balance,maxTotalFee:fees.maxTotalFee});
  if(x){p.hash=x.hash;pending(s,p)}
  if(prior){
    check(view.height>=prior.height&&same({...p,height:prior.height,block:prior.block},prior));
  }
  await current(raw,s);
  check(io.live()===true&&Date.now()<p.expires);
  return p;
}
export async function planTransfer(raw,s,action,io){
  try{
    const input={live:io.live,readers:[...io.readers],fees:structuredClone(io.fees)};
    check(input.live()===true);
    s=await current(raw,structuredClone(s));
    const p=await build(raw,s,action,input);
    for(const [id,r] of reviews)if(Date.now()>=r.expires)reviews.delete(id);
    reviews.set(s.offer,{session:digest(s),review:digest(p),expires:p.expires});
    return p;
  }catch{throw Error("Transfer review unavailable")}
}

export async function sendTransfer(raw,s,review,io){
  let attempted=false;
  try{
    s=structuredClone(s);
    const p=structuredClone(review),auth=reviews.get(s.offer);
    const {live,sign,deliverSigned}=io,input={live,readers:[...io.readers],fees:structuredClone(io.fees)};
    const valid=()=>check(live()===true&&Date.now()<p.expires&&reviews.get(s.offer)===auth);
    check(auth&&auth.review===digest(p)&&auth.session===digest(s)&&typeof deliverSigned==="function");
    return await lock(async()=>{
      valid();
      s=await current(raw,s);
      await build(raw,s,p.action,input,p);
      valid();
      let signed;
      if(p.retry)signed=pending(s,p).signed;
      else{
        const tx=unsigned(p);
        const sig=await sign({address:p.address,action:p.action,unsigned:tx.unsignedSerialized,expires:p.expires});
        valid();
        check(typeof sig==="string"&&/^0x[0-9a-f]{128}1[bc]$/.test(sig));
        tx.signature=sig;
        check(tx.signature.serialized===sig);
        signed=tx.serialized;
      }
      const hash=verify(p,signed);
      await build(raw,s,p.action,input,p);
      valid();
      s.transferPending={action:p.action,hash,signed,review:p};
      await operatorSession(raw,s.offer,s);
      attempted=true;
      await current(raw,s);
      valid();
      reviews.delete(s.offer);
      check(await deliverSigned(signed)===hash);
      return hash;
    });
  }catch{throw Error(attempted?"Transfer handoff uncertain. Check confirmation.":"Transfer approval refused")}
}

export async function confirmTransfer(raw,s,io){
  try{
    const {live}=io,readers=[...io.readers];
    s=structuredClone(s);
    return await lock(async()=>{
      check(live()===true);
      s=await current(raw,s);
      const {action,hash,review:p}=s.transferPending;
      const {fee,witness,...base}=await policy(raw,s,action);
      check(p.offer===s.offer&&p.action===action&&p.revision+1===s.revision&&
        Object.keys(base).every(k=>p[k]===base[k])&&
        String(gasCost(p.chain,p.fees,action))===p.gasCost&&(action!=="fee"||p.amount===String(fee)));
      pending(s,{...p,hash});
      const {result}=await finalizedSnapshot(p.chain,readers,async(provider,{index,head})=>{
        if(witness)await witness(provider,head);
        const req=(method,...params)=>provider.request({method,params});
        const r=await req("eth_getTransactionReceipt",hash);
        check(r.status==="0x1"&&r.from?.toLowerCase()===p.address&&r.to?.toLowerCase()===p.destination&&
          number(r.blockNumber)>p.height&&units(r.gasUsed)>=21000n&&units(r.gasUsed)<=BigInt(p.fees.gasLimit));
        const block=await req("eth_getBlockByNumber",r.blockNumber,false);
        check(block.number===r.blockNumber&&block.hash===r.blockHash&&number(block.timestamp)<=number(head.timestamp));
        await accounts(readers[index],p,r.blockNumber);
        const tx=await req("eth_getTransactionByBlockHashAndIndex",r.blockHash,r.transactionIndex);
        check(tx.hash===hash&&tx.blockHash===block.hash&&tx.blockNumber===block.number&&
          tx.transactionIndex===r.transactionIndex&&tx.from?.toLowerCase()===p.address&&
          tx.to?.toLowerCase()===p.destination&&tx.type==="0x2"&&tx.nonce===q(p.nonce)&&
          tx.value===q(p.amount)&&tx.input==="0x"&&tx.gas===q(p.fees.gasLimit)&&
          (tx.accessList==null||Array.isArray(tx.accessList)&&!tx.accessList.length)&&
          tx.authorizationList==null&&tx.blobVersionedHashes==null&&tx.maxFeePerBlobGas==null&&
          tx.maxFeePerGas===q(p.fees.maxFeePerGas)&&tx.maxPriorityFeePerGas===q(p.fees.maxPriorityFeePerGas)&&
          (tx.chainId==null||tx.chainId===q(p.chain)));
        const max=BigInt(p.fees.maxFeePerGas),baseFee=units(block.baseFeePerGas);
        const offered=baseFee+BigInt(p.fees.maxPriorityFeePerGas);
        check(baseFee<=max&&units(r.effectiveGasPrice)===(offered<max?offered:max)&&
          number(await req("eth_getTransactionCount",p.address,head.number))===p.nonce+1);
        return {hash,action,chain:p.chain,asset:p.asset,amount:p.amount,destination:p.destination,
          nonce:p.nonce,block:r.blockHash,height:number(r.blockNumber),index:r.transactionIndex,
          gasCost:String(units(r.gasUsed)*units(r.effectiveGasPrice))};
      });
      await current(raw,s);
      check(live()===true);
      (s.transferHistory??={})[action]=result;
      delete s.transferPending;
      await operatorSession(raw,s.offer,s);
      return result;
    });
  }catch{throw Error("Transfer confirmation unavailable")}
}
