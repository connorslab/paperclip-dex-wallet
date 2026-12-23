import {assistedClaimGas} from "./operator-evm-gas.mjs";
import {bidVersion,negotiated} from "./negotiated.mjs";
// Private extension boundary. All callbacks must be local, trusted capabilities.
// No page messages, provider signing, estimation, or submission in this module.
import {Interface,AbiCoder,Transaction,ZeroAddress,keccak256,toQuantity} from "./evidence/ethers.js";
import {escrow,commitment,arcPayout,observe,observeClaimTransfer} from "./evidence/engine.mjs";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";
import {secp256k1 as ec,sha256} from "./crypto-lib.js";
import {deriveOperatorKeys} from "./engine.mjs";
import {hex,unhex} from "./transaction.mjs";
import {scriptFor} from "./joint-payment.mjs";
import {checkUtxoDeposit} from "./trusted-input.mjs";
import {isUtxoChain} from "./preflight.mjs";
import {decode,proven,utxoMinimum} from "./peer.mjs";

const check=ok=>{if(!ok)throw Error("Unverified receiver claim")};
const id=x=>typeof x==="string"&&/^[0-9a-f]{56}$/.test(x);
const word=x=>typeof x==="string"&&/^0x[0-9a-f]{64}$/.test(x)&&BigInt(x)>0n;
const text=b=>new TextDecoder("utf-8",{fatal:true}).decode(b).toLowerCase();
const amount=x=>typeof x==="string"&&/^[1-9][0-9]{0,29}$/.test(x);
const qty=x=>{
  check(typeof x==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x));
  return BigInt(x);
};

// Only accept the encrypted operator journal, after its normal authentication
// and approval checks. Bind both share proofs and the maker's lock notice again.
function transcript(s,k,observing=false){
  const {approved:a,arc:t,messages:m}=s,arc=a.get==="USDC";
  check(/^main-v1-[12]$/.test(s.network)&&s.stage==="awaiting escrow release"&&
    !s.historyOnly&&!s.pendingTx&&(observing||!s.disclosed)&&!s.settlement&&!s.refundHash&&
    Number.isSafeInteger(s.revision)&&s.revision>0&&a.network==="main"&&a.depth===6&&
    id(s.offer)&&s.offer===a.offer&&a.kind===7&&a.unit===2&&a.lock===t.duration&&
    isUtxoChain(a.pay)&&(arc||a.get==="ETH")&&t.chain===(arc?5042:1)&&a.destination===t.claimer&&
    amount(a.receive)&&a.receive===String(t.atoms)&&amount(a.send)&&BigInt(a.send)>=utxoMinimum(a.pay));
  // BTC and LTC use the same joint script format. Keep the journal's
  // reviewed payment chain bound even when reconciling a spent output.
  if(s.funding?.plan)check(s.funding.plan.coin===a.pay);
  if(s.fundingProof)check(s.fundingProof.txid===s.funding.txid&&
    Number.isSafeInteger(s.fundingProof.depth)&&s.fundingProof.depth>=a.depth);
  check(m.length===4&&m[0].id===s.offer&&id(m[1].id)&&word(s.lock)&&
    t.nonce==="0x"+m[1].id.padStart(64,"0")&&hex(ec.getPublicKey(k.identity))===a.taker&&
    m[1].src===a.taker&&m[1].dst===a.maker&&m.slice(2).every(x=>
      x.signer===a.maker&&x.src===a.maker&&x.dst===a.taker));
  const d=s.settlementAccount;
  if(d!==undefined||(!observing&&s.verifiedOffer===true)){
    check(d&&d.chain===t.chain&&d.address===t.claimer&&Number.isInteger(d.index)&&
      d.index>=0&&d.index<0x80000000&&/^0x[0-9a-f]{40}$/.test(d.external)&&d.external!==d.address&&
      s.route==="nostr-peer"&&s.verifiedOffer===true&&m[0].signer===a.maker&&m[1].bound===true&&
      (m[0].bound===true||m[0].bound===false&&a.stockBid===m[1].id));
  }
  // Stock 2.1 replies sign the local bid ID but not the envelope timestamp.
  // Anchor the receipt window to the timestamp in our own sealed bid ID.
  if(m.slice(2).some(message=>message.bound!==true)){
    const sent=Number(BigInt("0x"+m[1].id.slice(0,16)));
    check(d&&m[0].bound===false&&m.slice(2).every(message=>
      typeof message.bound==="boolean"&&Number.isSafeInteger(message.received))&&
      Number.isSafeInteger(s.deadline)&&s.deadline===sent+600&&
      m[2].received>=sent&&m[2].received<s.deadline&&
      m[3].received>=m[2].received&&m[3].received<t.deadline);
  }
  const bid=decode(m[1].payload,17,"ibiiibbbbi",false);
  check(bid[10]?.toString()===a.gasRequest);
  const accept=decode(m[2].payload,18,"b-bbb",false);
  const lock=decode(m[3].payload,19,"bbiiibi");
  check(m.slice(1).every(x=>negotiated(a,x))&&bid[1]===BigInt(bidVersion(a))&&hex(bid[2])===s.offer&&bid[3]===600n&&bid[4]===BigInt(a.receive)&&bid[5]===BigInt(a.send)&&
    text(bid[6])===t.claimer&&hex(bid[7])===hex(k.view)&&text(bid[9])==="nostr"&&
    ec.utils.isValidSecretKey(accept[3])&&hex(accept[3])!==hex(k.view)&&
    hex(accept[1])===m[1].id&&text(accept[5])===escrow&&hex(lock[1])===m[1].id&&
    text(lock[2])===t.owner&&"0x"+hex(lock[6])===s.lock&&lock[7]===BigInt(t.deadline));
  const claim=proven(bid[8],"kbsf",s.offer),refund=proven(accept[4],"kbsl",s.offer);
  const other=ec.Point.fromBytes(refund);
  check(hex(ec.getPublicKey(k.share))===hex(claim)&&commitment("0x"+hex(k.share))===t.claim&&
    keccak256(other.toBytes(false).slice(1))===t.refund&&
    hex(other.add(ec.Point.fromBytes(claim)).toBytes(true))===s.joint);
  const deadlines=[1,2,3].map(i=>t.start+i*t.duration);
  check(deadlines.every((v,i)=>Number.isSafeInteger(v)&&lock[i+3]===BigInt(v)));
  const abi=arc?arcAbi:ethAbi,contract=new Interface(abi);
  const tuple=[t.owner,t.claimer,t.claim,t.refund,...deadlines,...(arc?[]:[ZeroAddress]),
    BigInt(t.atoms)*10000000000n,t.nonce];
  const swap=keccak256(AbiCoder.defaultAbiCoder().encode([contract.getFunction("claim").inputs[0]],[tuple]));
  return {abi,contract,tuple,swap,deadlines,gas:a.gasRequest?Number(assistedClaimGas(t.chain)):arc?180000:145000};
}

async function funding(s,native){
  const coin=s.approved.pay,point={type:coin.toLowerCase()+"-output",txid:s.funding.txid,index:0};
  const snap=await native({...point}),n=snap[coin];
  const header=unhex(n.origin,coin==="XBT"?164:80);
  unhex(n.block,32);
  check(coin==="XBT"?n.headerVerified===true:n.block===hex(sha256(sha256(header)).reverse()));
  const proof=checkUtxoDeposit(coin,point,scriptFor(unhex(s.joint,33)),snap);
  check(n.raw===s.funding.raw&&proof.amount===BigInt(s.approved.send));
  return snap.observed;
}

// Use only public reads. A pending transaction, delegated account code or
// insufficient gas could cause a valid signature to reveal a share without pay.
async function account(read,t,fees,gas){
  const call=(method,tag)=>read(method,t.claimer,tag);
  const [chain,code,current,pending,balance,price]=await Promise.all([
    read("eth_chainId"),call("eth_getCode","latest"),call("eth_getTransactionCount","latest"),
    call("eth_getTransactionCount","pending"),call("eth_getBalance","pending"),read("eth_gasPrice")]);
  check(chain===toQuantity(t.chain)&&code==="0x"&&current===pending&&
    qty(current)<BigInt(Number.MAX_SAFE_INTEGER)&&qty(price)>0n&&qty(price)<=BigInt(fees.maxFeePerGas)&&
    qty(balance)>=BigInt(gas)*BigInt(fees.maxFeePerGas));
  return Number(qty(current));
}

async function prepare(raw,s,fees,io,expires){
  const {maxFeePerGas,maxPriorityFeePerGas,limit}=fees;
  check(io.live()===true&&amount(maxFeePerGas)&&(maxPriorityFeePerGas==="0"||amount(maxPriorityFeePerGas))&&amount(limit)&&
    BigInt(maxPriorityFeePerGas)<=BigInt(maxFeePerGas));
  const k=await deriveOperatorKeys(raw,s.nonce,s.offer);
  let ctx,data;
  try{
    ctx=transcript(s,k);
    data=ctx.contract.encodeFunctionData("claim",[ctx.tuple,"0x"+hex(k.share)]);
  }finally{for(const key of Object.values(k))key.fill(0)}
  const {abi,gas,swap,deadlines:[first,second,third]}=ctx,t=s.arc;
  const cost=BigInt(gas)*BigInt(maxFeePerGas);
  check(cost<=BigInt(limit));
  const [{result:e},observed,nonces]=await Promise.all([
    finalizedSnapshot(t.chain,io.readers,async(provider,{head})=>{
      const result=await observe(t,abi,provider,s.lock);
      if(s.approved.gasRequest){
        const settled=await provider.request({method:"eth_getBalance",params:[t.claimer,head.number]});
        check(qty(settled)>=cost);
      }
      // Check every Arc participant at the very same finalized escrow state.
      if(t.chain===5042&&s.settlementAccount){
        for(const address of [escrow,t.owner,t.claimer,arcPayout(swap)]){
          const data="0xfe575a87"+address.slice(2).padStart(64,"0");
          const r=await provider.request({method:"eth_call",params:[
            {to:"0x3600000000000000000000000000000000000000",data},head.number]});
          check(r==="0x"+"0".repeat(64));
        }
      }
      return result;
    }),funding(s,io.native),
    Promise.all(io.readers.map(r=>account(r,t,fees,gas)))]);
  const now=Date.now(),clock=Math.max(e.now,now/1000);
  check(e.id===swap&&!e.outcome&&(e.stage===1||e.stage===2)&&
    e.deadlines.every((d,i)=>d===ctx.deadlines[i])&&nonces[0]===nonces[1]&&e.now>=t.start);
  if(t.chain===5042)check(e.payout.toLowerCase()===arcPayout(swap));
  // BasicSwap _evmClaimable: finality opens a window. Wall time closes it
  // even if the common finalized head lags. Never expose in the refund gap.
  const late=e.now>=third;
  check(late||((e.stage===2||e.now>=first)&&clock<second-3600));
  const until=Math.min(now+60000,observed+60000,late?Infinity:(second-3600)*1000);
  expires??=until;
  check(Number.isSafeInteger(expires)&&expires>now&&expires<=until&&io.live()===true);
  const tx=Transaction.from({type:2,chainId:t.chain,nonce:nonces[0],gasLimit:gas,maxFeePerGas,
    maxPriorityFeePerGas,to:escrow,value:0,data,accessList:[]});
  const plan=Object.freeze({offer:s.offer,revision:s.revision,chain:t.chain,contract:escrow,
    claimer:t.claimer,asset:s.approved.get,receive:s.approved.receive,pay:s.approved.pay,
    send:s.approved.send,funding:s.funding.txid,lock:s.lock,swap,stage:e.stage,first,second,third,
    nonce:tx.nonce,gas,maxFeePerGas,maxPriorityFeePerGas,limit,cost:String(cost),
    digest:tx.unsignedHash,expires});
  return {plan,tx};
}

export async function planReceiverClaim(raw,session,fees,io){
  const s=structuredClone(session),quote=structuredClone(fees);
  if(s.approved.gasRequest){
    // A maker may send only the shortfall of its buffered claim estimate.
    // Keep our full gas limit and cap the price at the lower observed balance.
    // prepare() checks finalized funds, pending funds and price again at signing.
    check(io.live()&&io.readers.length===2&&amount(quote.maxFeePerGas));
    const balances=await Promise.all(io.readers.map(r=>r("eth_getBalance",s.settlementAccount.address,"pending")));
    const gas=assistedClaimGas(s.arc.chain),cap=BigInt(quote.maxFeePerGas);
    const price=balances.map(qty).reduce((n,v)=>v/gas<n?v/gas:n,cap);
    if(price<cap/2n)throw Error("Waiting for claim gas");
    quote.maxFeePerGas=String(price);
    quote.limit=String(price*gas);
    check(price*gas<=BigInt(fees.limit));
  }
  try{return (await prepare(raw,s,quote,io)).plan}
  catch{throw Error("Receiver claim review unavailable")}
}

// Before recording "received", verify the finalized native credit. The joint
// output may already be spent. Never use this read as permission to sign again.
export async function verifyReceiverTransfer(raw,session,io,hash){
  try{
    const s=structuredClone(session);
    const k=await deriveOperatorKeys(raw,s.nonce,s.offer);
    let ctx;
    try{ctx=transcript(s,k,true)}
    finally{for(const key of Object.values(k))key.fill(0)}
    if(s.disclosed){
      check(s.disclosed.swap===ctx.swap&&s.disclosed.contract===escrow);
      if(s.disclosed.hash!==undefined){
        check(word(s.disclosed.hash)&&(hash===undefined||s.disclosed.hash===hash));
        hash=s.disclosed.hash;
      }
    }
    check(hash===undefined||word(hash));
    const {height,hash:anchor,result}=await finalizedSnapshot(s.arc.chain,io.readers,
      provider=>observeClaimTransfer(s.arc,ctx.abi,provider,s.lock,hash));
    check(result.id===ctx.swap&&result.recipient===s.approved.destination&&
      result.atoms===s.approved.receive&&(!hash||result.settlement===hash));
    return Object.freeze({...result,finalizedHeight:height,anchor});
  }catch{throw Error("Unverified receiver transfer. Reconcile before marking received.")}
}

// The dedicated account must reconstruct the unsigned claim in the wallet.
// Never fall back to digest signing for a settlement account.
export async function handoffReceiverClaim(raw,session,review,io){
  let attempted=false;
  try{
    const s=structuredClone(session),plan=structuredClone(review);
    const recheck=async()=>{
      const fresh=await prepare(raw,s,plan,io,plan.expires);
      check(JSON.stringify(fresh.plan)===JSON.stringify(plan));
      return fresh.tx;
    };
    const candidate=await recheck();
    check(s.settlementAccount?typeof io.sign==="function":io.sign===undefined);
    const signature=s.settlementAccount?await io.sign({action:"claim",address:plan.claimer,
      unsigned:candidate.unsignedSerialized,expires:plan.expires}):await io.signDigest(plan.digest);
    check(typeof signature==="string"&&/^0x[0-9a-f]{128}1[bc]$/.test(signature));
    const tx=await recheck();
    tx.signature=signature;
    const signed=tx.serialized,verified=Transaction.from(signed);
    check(verified.unsignedHash===plan.digest&&verified.from.toLowerCase()===plan.claimer&&
      verified.serialized===signed&&verified.signature.serialized===signature);
    const hash=verified.hash;
    check(io.live()===true&&Date.now()<plan.expires);
    // Atomic, durable compare-and-set by offer and revision, across restarts.
    // Persist only public identifiers, never a scalar, calldata or signed bytes.
    attempted=true;
    check(await io.commit({offer:s.offer,revision:s.revision,hash,
      disclosed:{swap:plan.swap,contract:escrow,at:Date.now(),hash}})===true);
    check(io.live()===true&&Date.now()<plan.expires);
    check(await io.deliverSigned(signed)===hash);
    return hash;
  }catch{
    // Never propagate an encoder, signer or transport error containing data.
    throw Error(attempted?"Receiver handoff uncertain. Reconcile before retry.":"Receiver claim refused");
  }
}
