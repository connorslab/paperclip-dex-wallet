// Private, wallet-only settlement. The site never supplies a transaction,
// gas policy, signing method, RPC endpoint or withdrawal destination.
import {Transaction} from "./evidence/ethers.js";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import {sha256} from "./crypto-lib.js";
import {hex,unhex} from "./transaction.mjs";
import {operatorSession,verifyEscrowBackup} from "./recovery.mjs";
import {privateEvm,reader,canApprove} from "./operator-peer.mjs";
import {decode} from "./peer.mjs";
import {feePreview,claimGasRequest} from "./operator-fees.mjs";
import {settlementAddress,signSettlement} from "./operator-evm-account.mjs";
import {planReceiverClaim,handoffReceiverClaim,verifyReceiverTransfer} from "./operator-receiver.mjs";
import {reviewPayer,sendPayer,checkPayer,noticePayer,relayPayer,findPayerOutput} from "./operator-evm-flow.mjs";
import {planOwnerPayout,signOwnerPayout,broadcastOwnerPayout,confirmOwnerPayout} from "./operator-owner-payout.mjs";
import {planTransfer,sendTransfer,confirmTransfer,cancelSettlementDraft} from "./operator-evm-transfer.mjs";

const check=ok=>{if(!ok)throw Error("Settlement check failed")};
const native=msg=>chrome.runtime.sendNativeMessage("xyz.paperclip.dex_wallet",msg);
const readersFor=chain=>[reader(0,chain),reader(1,chain)];
const units=q=>{
  check(typeof q==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(q));
  return BigInt(q);
};
async function account(raw,s){
  const d=s.settlementAccount;
  check(privateEvm&&canApprove(s)&&d.address===await settlementAddress(raw,d.chain,d.index));
  return d;
}

async function feesFor(chain,readers){
  const [a,b]=(await Promise.all(readers.map(r=>r("eth_gasPrice")))).map(units);
  const price=a>b?a:b,gas=chain===1?145000n:180000n;
  check(a>0n&&b>0n&&a<=4n*b&&b<=4n*a);
  const cap=price*2n,tip=price/10n+1n;
  check(cap<=(chain===1?5000000000n:1000000000000n));
  return {gasLimit:String(gas),maxFeePerGas:String(cap),maxPriorityFeePerGas:String(tip),
    maxTotalFee:String(gas*cap)};
}

// Allow the original gas reserve to absorb price movement. A new estimate
// normally doubles the observed price. Never raise an approved ceiling or
// plan below the current quote plus its priority fee.
export function fitPayerGas(fees,budget){
  const cap=BigInt(fees.maxFeePerGas),units=BigInt(fees.gasLimit);
  if(budget>=cap)return fees;
  check(budget>=cap/2n+BigInt(fees.maxPriorityFeePerGas));
  return {...fees,maxFeePerGas:String(budget),maxTotalFee:String(budget*units)};
}

export async function fundingQuote(raw,s,approvedTotal){
  const {address,chain,external}=await account(raw,s);
  const readers=readersFor(chain),paying=["ETH","USDC"].includes(s.approved.pay);
  const [fees,balance,checks]=await Promise.all([
    feesFor(chain,readers),
    finalizedSnapshot(chain,readers,async(p,{head})=>{
      const call=(method,...params)=>p.request({method,params});
      if(chain===5042)for(const target of [address,external]){
        const data="0xfe575a87"+target.slice(2).padStart(64,"0");
        check(await call("eth_call",{to:"0x3600000000000000000000000000000000000000",data},head.number)==="0x"+"0".repeat(64));
      }
      return call("eth_getBalance",address,head.number);
    }),
    Promise.all(readers.map(r=>Promise.all([r("eth_getCode",address,"latest"),
      r("eth_getTransactionCount",address,"latest"),r("eth_getTransactionCount",address,"pending"),
      r("eth_getBalance",address,"pending"),r("eth_getCode",external,"latest")]))),
  ]);
  let available=units(balance.result),unsettled=false;
  for(const [code,current,pending,value,destinationCode] of checks){
    check(code==="0x"&&destinationCode==="0x"&&current===pending&&current===checks[0][1]);
    if(units(value)!==units(balance.result))unsettled=true;
    if(units(value)<available)available=units(value);
  }
  const principal=paying?BigInt(s.approved.send)*10000000000n:0n;
  const fee=paying?feePreview(s.approved.pay,s.approved.send).amount*10000000000n:0n;
  // The receiver pays for withdrawal from the proceeds. A new bid can
  // request claim gas, but only an observed balance can fund a signature.
  const requested=!paying&&s.approved.gasRequest!==undefined;
  if(requested){
    const bid=decode(s.messages[1].payload,17,"ibiiibbbbi");
    check(["BTC","XBT","LTC"].includes(s.approved.pay)&&s.approved.gasRequest===claimGasRequest(s.approved.get)&&
      String(bid[10])===s.approved.gasRequest&&new TextDecoder().decode(bid[6])===address);
  }
  // Allow for a lock, release and possible late refund, plus both transfers.
  let gas=paying?BigInt(fees.maxTotalFee)*3n+BigInt(fees.maxFeePerGas)*42000n:
    requested?0n:BigInt(fees.maxTotalFee);
  // Extra credits cannot silently enlarge a previously approved gas budget.
  const budget=approvedTotal!==undefined&&approvedTotal<available?approvedTotal:available;
  const reserve=budget-principal-fee;
  if(paying&&reserve>0n&&reserve<gas){
    const units=3n*BigInt(fees.gasLimit)+42000n;
    const perGas=reserve/units;
    if(perGas>=BigInt(fees.maxFeePerGas)/2n+BigInt(fees.maxPriorityFeePerGas))
      gas=units*perGas;
  }
  const required=principal+fee+gas;
  return {address,chain,principal,fee,gas,required,available,unsettled,shortfall:available<required?required-available:0n};
}
export async function checkSettlementFunds(raw,s){
  check(!s.transferPending&&!(await fundingQuote(raw,s)).shortfall);
}
export async function verifyCredit(raw,s,hash){
  await account(raw,s);
  await verifyReceiverTransfer(raw,s,{readers:readersFor(s.arc.chain)},hash);
}
async function row(raw,offer,revision){
  const s=await operatorSession(raw,offer);
  check(s?.revision===revision);
  await account(raw,s);
  return s;
}
async function capabilities(raw,s,live,quote=false){
  const {chain,address}=await account(raw,s),readers=readersFor(chain);
  const fees=quote?await feesFor(chain,readers):undefined;
  check(live());
  return {live,readers,native,fees,
    sign:request=>signSettlement(raw,s,request,live),
    async commit({offer,revision,hash,disclosed}){
      const state=await row(raw,offer,revision);
      check(live()&&offer===s.offer&&s.revision===revision&&!state.disclosed&&hash===disclosed.hash);
      state.disclosed=disclosed;
      state.receipt="Claim submission uncertain";
      await operatorSession(raw,offer,state);
      return true;
    },
    async deliverSigned(signed){
      const tx=Transaction.from(signed);
      check(live()&&tx.isSigned()&&tx.type===2&&tx.from.toLowerCase()===address&&
        tx.chainId===BigInt(chain)&&tx.serialized===signed);
      const result=await native({type:"evm-submit",chain,signed,hash:tx.hash,
        approval:hex(sha256(unhex(signed.slice(2))))});
      check(result?.hash===tx.hash);
      return tx.hash;
    }};
}

export async function checkStatus(raw,r,live,{hash,xbtTxid}={}){
  const s=await row(raw,r.offer,r.revision),io=await capabilities(raw,s,live);
  if(s.transferPending)return confirmTransfer(raw,s,io);
  if(s.ownerPayout)return confirmOwnerPayout(raw,s,io);
  if(!s.ownerPending&&s.stage!=="owner refunded")xbtTxid=await findPayerOutput(s,io,xbtTxid);
  return checkPayer(raw,s,io,{hash,xbtTxid});
}
export async function cancelDraft(raw,r,live){
  const s=await row(raw,r.offer,r.revision);
  return cancelSettlementDraft(raw,s,live);
}
export async function planAction(raw,r,live,action,xbtTxid,backup,payerGasLimit){
  const s=await row(raw,r.offer,r.revision);
  check(s.route==="nostr-peer"||action==="withdraw"&&s.stage==="draft cancelled");
  if(action==="lock")await verifyEscrowBackup(raw,backup,s);
  const io=await capabilities(raw,s,live,!["notice","payout"].includes(action));
  if(payerGasLimit!==undefined&&io.fees&&["ETH","USDC"].includes(s.approved.pay)&&!s.transferPending)
    io.fees=fitPayerGas(io.fees,BigInt(payerGasLimit)/BigInt(io.fees.gasLimit));
  if(action==="notice")return noticePayer(raw,s,io);
  if(action==="payout")return planOwnerPayout(raw,s,io);
  if(action==="withdraw"||action==="fee"){
    io.fees.gasLimit="21000";
    io.fees.maxTotalFee=String(21000n*BigInt(io.fees.maxFeePerGas));
    return planTransfer(raw,s,action,io);
  }
  if(action==="claim"){
    const {maxFeePerGas,maxPriorityFeePerGas,maxTotalFee:limit}=io.fees;
    return planReceiverClaim(raw,s,{maxFeePerGas,maxPriorityFeePerGas,limit},io);
  }
  if(action==="release")xbtTxid=await findPayerOutput(s,io,xbtTxid);
  if(action==="lock")await checkSettlementFunds(raw,s);
  return reviewPayer(raw,s,action,io,xbtTxid);
}
export async function executeAction(raw,r,live,action,review){
  const revision=action==="notice"?review.revision:r.revision;
  const s=await row(raw,r.offer,revision);
  check(s.route==="nostr-peer"||action==="withdraw"&&s.stage==="draft cancelled");
  const io=await capabilities(raw,s,live);
  if(action==="notice")return relayPayer(raw,s,io,review.eventId);
  if(action==="payout"){
    return review.action==="sign"?signOwnerPayout(raw,s,review,io):broadcastOwnerPayout(raw,s,review,io);
  }
  if(action==="withdraw"||action==="fee"){
    check(action===review.action);
    return sendTransfer(raw,s,review,{...io,fees:review.fees});
  }
  if(action==="claim")return handoffReceiverClaim(raw,s,review,io);
  check(action===review.plan.action);
  return sendPayer(raw,s,review,io);
}
