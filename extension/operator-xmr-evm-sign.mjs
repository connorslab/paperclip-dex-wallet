import {transferReserve,returnLimit} from "./delegated-return.mjs";
// Private local drafts only. The caller holds the journal lock, reserves
// (chain,address,nonce), and stores signed bytes privately before any handoff.
// caps is the independent, preapproved per-action budget, never a page quote:
// {bid,revision,action,chain,address,nonce,until,gasLimit,maxFeePerGas,
//  maxPriorityFeePerGas,maxTotalFee}. Nonce and expiry (Unix seconds) are
// integers. Gas units and wei are decimal strings. io.live() is synchronous.
// Session adds network, offer, nonce and settlementAccount to openXmrEvm's
// journal. The identity and spend share are always derived from this wallet.
import {HDKey,entropyToMnemonic,mnemonicToSeedWebcrypto,wordlist,secp256k1 as ec} from "./crypto-lib.js";
import {ed25519} from "./monero-lib.mjs";
import {withMoneroBidKeys} from "./monero-joint.mjs";
import {reviewMoneroOffer,inspectMoneroNegotiation} from "./monero-negotiation.mjs";
import {layout} from "./vault.mjs";
import {hex,unhex} from "./transaction.mjs";
import {Transaction,Signature,toQuantity} from "./evidence/ethers.js";
import {finalizedSnapshot} from "./evidence/finalized.mjs";
import {escrow} from "./evidence/engine.mjs";
import {settlementAddress,validateSettlementFunds} from "./operator-evm-account.mjs";
import {feePreview,claimGasRequest} from "./operator-fees.mjs";
import {gasMarket,checkReviewedGas,fundingHold} from "./operator-evm-gas.mjs";
import {openXmrEvm} from "./operator-xmr-evm.mjs";

const check=ok=>{if(!ok)throw Error("Invalid XMR settlement draft")};
const now=()=>Math.floor(Date.now()/1000);
function quantity(x){
  check(typeof x==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x));
  return BigInt(x);
}
const priority=x=>x==="0"?0n:limit(x);
function limit(x){
  check(typeof x==="string"&&/^[1-9][0-9]{0,77}$/.test(x));
  return BigInt(x);
}

// signSettlement's session gate is specific to UTXO proofs. Keep it intact.
// Match its BIP39 m/44'/60'/account'/0/index path and invalid-child rule,
// then require the recovered signer to equal settlementAddress independently.
async function sign(raw,{chain,index,address},tx,active){
  const seed=await mnemonicToSeedWebcrypto(entropyToMnemonic(raw,wordlist));
  const hard=0x80000000;
  let node,key;
  try{
    node=HDKey.fromMasterSeed(seed);
    for(const i of [hard+44,hard+60,hard+(chain===1?1:2),0,index]){
      const child=node.deriveChild(i);
      node.wipePrivateData();
      node=child;
      check(node.index===i);
    }
    active();
    key=node.privateKey;
    const sig=ec.sign(unhex(tx.unsignedHash.slice(2),32),key,{prehash:false,format:"recovered",lowS:true});
    check(sig[0]<2);
    tx.signature=Signature.from({yParity:sig[0],r:"0x"+hex(sig.slice(1,33)),s:"0x"+hex(sig.slice(33))});
    const signed=Transaction.from(tx.serialized);
    check(signed.from.toLowerCase()===address&&signed.unsignedSerialized===tx.unsignedSerialized);
    return signed;
  }finally{key?.fill(0);node?.wipePrivateData();seed.fill(0)}
}

// One finalized account view. Latest and pending can only veto. The
// review header may have advanced during backup, but must remain canonical.
export async function xmrEvmFunds(d,readers,{anchor,destinations=[],transfer=false,prior,reviewPending=false,
  unusedAfter}={}){
  const {chain,address}=d;
  const {height,hash,result}=await finalizedSnapshot(chain,readers,async(provider,{head})=>{
    if(unusedAfter!==undefined)check(quantity(head.timestamp)>=BigInt(unusedAfter));
    if(anchor){
      const block=await provider.request({method:"eth_getBlockByNumber",params:[toQuantity(anchor.height),false]});
      check(block.number===toQuantity(anchor.height)&&block.hash===anchor.block);
    }
    const read=method=>provider.request({method,params:[address,head.number]});
    const [nonce,balance]=await Promise.all([read("eth_getTransactionCount"),read("eth_getBalance")]);
    return {nonce,balance,base:head.baseFeePerGas,gas:head.gasLimit};
  });
  const nonce=Number(quantity(result.nonce));
  check(Number.isSafeInteger(nonce));
  if(unusedAfter!==undefined)check(nonce===0&&!reviewPending);
  const balance=quantity(result.balance);
  // Pending/latest veto a stale finalized view. They never choose a nonce
  // or provide additional spendable balance. Never simulate secret calldata.
  let payoutGas=21000n,unsettled=false;
  if(d.external&&d.external!==address&&destinations.includes(d.external)){
    payoutGas=await returnLimit(readers,chain,d.external,toQuantity(height));
    check(payoutGas===await returnLimit(readers,chain,d.external));
  }
  await Promise.all(readers.map(async read=>{
    for(const to of destinations){
      if(to===address||to!==d.external)check(await read("eth_getCode",to,toQuantity(height))==="0x"&&await read("eth_getCode",to,"latest")==="0x");
      if(chain===5042){
        const data="0xfe575a87"+to.slice(2).padStart(64,"0");
        check(await read("eth_call",{to:"0x3600000000000000000000000000000000000000",data},
          toQuantity(height))==="0x"+"0".repeat(64));
      }
    }
    const [code,current,pending,available]=await Promise.all([
      read("eth_getCode",address,"latest"),
      read("eth_getTransactionCount",address,"latest"),read("eth_getTransactionCount",address,"pending"),
      read("eth_getBalance",address,"pending")]);
    check(code==="0x"&&(reviewPending||current===result.nonce&&pending===current&&quantity(available)>=balance));
    if(quantity(available)!==balance)unsettled=true;
    if(unusedAfter!==undefined)check(quantity(available)===balance);
  }));
  const market=await gasMarket(chain,readers),gas=transfer?payoutGas:market.gas;
  // Recheck the reviewed ceiling against fresh prices. Applying the initial
  // 2x reserve again at every step would stall on a one-wei price increase.
  const max=prior?limit(prior.maxFeePerGas):market.ceiling;
  const tip=prior?priority(prior.maxPriorityFeePerGas):market.tip,total=max*gas;
  check(gas<=quantity(result.gas)&&max>=quantity(result.base)+tip);
  const fees={gasLimit:String(gas),maxFeePerGas:String(max),
    maxPriorityFeePerGas:String(tip),maxTotalFee:String(total)};
  checkReviewedGas(market,fees);
  return {height,block:hash,nonce,fees,balanceWei:String(balance),market,unsettled};
}

async function budget(plan,d,caps,readers,prior){
  check(limit(caps.gasLimit)*limit(caps.maxFeePerGas)===limit(caps.maxTotalFee));
  const view=plan.funds??await xmrEvmFunds(d,readers,{anchor:prior??plan,prior:prior?.fees??caps});
  const {fees,balanceWei,nonce}=view;
  const total=limit(fees.maxTotalFee),max=limit(fees.maxFeePerGas);
  check(nonce===caps.nonce&&limit(fees.gasLimit)<=limit(caps.gasLimit)&&max<=limit(caps.maxFeePerGas)&&
    priority(fees.maxPriorityFeePerGas)<=priority(caps.maxPriorityFeePerGas)&&total<=limit(caps.maxTotalFee));
  // Match the payer funding quote: preserve gas for release, refund and
  // both transfers, plus the existing service fee. No fee transfer is signed.
  const value=BigInt(plan.tx.value);
  if(plan.action==="lock"){
    const net=String(value/10000000000n);
    const charge=feePreview(d.chain===1?"ETH":"USDC",net).amount*10000000000n;
    const refund=prior?total:fundingHold(view.market,true,max);
    const drip=caps.gasBudget?BigInt(caps.gasBudget)+
      (BigInt(caps.gasBudget)>0n?21000n*max:0n):0n;
    check(BigInt(balanceWei)>=value+charge+2n*total+refund+transferReserve*max+drip);
  }
  return {fees,balanceWei};
}

// Before acceptance there is only a type 17 parent and its four splits.
// Replay at the original bid time. Sealed partial replies cannot supply
// terms, extend the deadline or establish any on-chain state.
export async function verifyExpiredXmrEvmBid(raw,s,verifyProof){
  const {approved:a,settlementAccount:d,messages,deadline,xmrEvm:e}=s;
  const owner=a.get==="XMR",role=owner?"leader":"follower",bid=messages[0];
  check(s.xmrVersion===1&&s.network==="main-v1-"+layout(raw)&&!s.historyOnly&&!s.imported&&
    a.kind===7&&a.offer===s.offer&&s.local===a.taker&&a.bid===bid.id&&messages.length===5&&
    Number.isSafeInteger(deadline)&&deadline===bid.sent+600&&now()>=deadline&&
    s.acceptedAt===undefined&&s.joint===undefined&&s.readySigned===false&&
    !s.lock&&!s.notice&&!s.start&&!s.payment&&!s.xmrTxid&&!s.sweep&&!s.settlement&&
    !s.pendingTx&&!s.transferPending&&!s.ownerPending&&!s.disclosed&&!s.funding&&!s.transferHistory&&
    a[role]?.parent===a.bid&&!a[owner?"follower":"leader"]&&
    (owner?a.claimer===undefined:a.claimer===s.account)&&s.account===d.address&&
    d.chain===((owner?a.pay:a.get)==="ETH"?1:5042)&&
    d.address===await settlementAddress(raw,d.chain,d.index));
  if(e){
    check(e.expiredBid===true&&e.outcome==="unused"&&e.terminal==="draft cancelled"&&
      Object.keys(e.history).length===0&&!s.outbox.length&&s.route==="nostr-peer"&&
      (e.attempt?e.attempt.action==="withdraw"&&e.attempt.nonce===0&&
        ["evm withdraw pending","evm withdraw submitted"].includes(s.stage):
        s.stage==="evm unused deposit"&&s.pending===false));
  }else check(s.pending===false&&[0,5].includes(s.outbox.length)&&
    (s.stage==="awaiting maker"&&s.route==="nostr-peer"||s.stage==="draft"&&!s.route));
  const signed=await reviewMoneroOffer({...a,id:s.offer},s.offerEvent,a.maker,s.local,bid.sent);
  check(Object.entries(signed).every(([k,v])=>a[k]===v));
  const review=await inspectMoneroNegotiation(a,messages,bid.sent,verifyProof);
  check(review.deadline===deadline&&review.next?.type===18&&!review.next.fromTaker&&
    review.proofsChecked===1&&review.pins.bid===a.bid);
  await withMoneroBidKeys(raw,s.nonce,s.offer,keys=>{
    const point=k=>ed25519.Point.BASE.multiply(BigInt("0x"+hex(k))).toHex();
    check(hex(ec.getPublicKey(keys.identity))===s.local&&
      hex(ec.getPublicKey(keys.share))===a[role].adaptor&&
      point(keys.share)===a[role].spend&&point(keys.view)===a[role].view);
  });
  return {unused:true,expiredBid:true,chain:d.chain,role};
}

// Only terminal, independently re-observed settlements or unused deposits can transfer.
// The claim receiver pays its service fee on the XMR side.
async function transferPlan(api,s,action,readers,prior,caps){
  const {settlementAccount:d,approved:a}=s,owner=api.role==="leader";
  const {chain,address,external}=d;
  const history=s.xmrEvm.history;
  const state=api.unused?{outcome:"unused"}:await api.inspect();
  if(api.unused)check(action==="withdraw"&&Object.keys(history).length===0);
  else check(state.stage===3&&state.settlement===s.settlement&&state.outcome===s.xmrEvm.outcome&&
    !history[action]&&["claimed","refunded"].includes(state.outcome));
  const success=state.outcome==="claimed";
  if(owner===success&&(owner||s.xmrTxid||s.payment))
    check(s.sweep?.txid&&s.sweepDepth>=10);
  const charge=feePreview(chain===1?"ETH":"USDC",owner?a.send:a.receive);
  const fee=charge.amount*10000000000n,destination=charge.address.toLowerCase();
  const payingFee=owner&&success&&!history.fee;
  check(action===(payingFee?"fee":"withdraw")&&/^0x[0-9a-f]{40}$/.test(external)&&
    BigInt(external)>65535n&&![address,destination,escrow,"0x3600000000000000000000000000000000000000"].includes(external));
  const to=payingFee?destination:external;
  const funds=await xmrEvmFunds(d,readers,{transfer:true,anchor:prior??(api.unused?undefined:state),
    prior:prior?.fees??caps,destinations:[address,to],unusedAfter:api.expiredBid?s.deadline:undefined});
  const value=payingFee?fee:BigInt(funds.balanceWei)-BigInt(funds.fees.maxTotalFee);
  check(value>0n&&funds.nonce===Object.keys(history).length);
  return {chain,action,revision:s.revision,bid:a.bid,swap:state.id,height:funds.height,block:funds.block,
    until:now()+60,funds,tx:{from:address,to,value:toQuantity(value),data:"0x"}};
}

// A BasicSwap XMR maker may ask for claim gas when the extension owns the EVM
// lock. Fund only this claim's bounded shortfall, never the aggregate request
// for the maker's other swaps. The address is pinned in the signed acceptance.
async function dripPlan(api,s,readers,prior,caps,observeXmr){
  const {approved:a,settlementAccount:d}=s,asset=a.pay;
  const budget=BigInt(claimGasRequest(asset)),target=a.claimer?.toLowerCase();
  check(a.get==="XMR"&&a.pay===asset&&a.gasRequest&&
    BigInt(a.gasRequest)>0n&&BigInt(a.gasRequest)<=20n*budget&&
    /^0x[0-9a-f]{40}$/.test(target)&&
    ![d.address,d.external.toLowerCase(),escrow.toLowerCase(),
      feePreview(asset,a.send).address.toLowerCase()].includes(target),"claim gas target");
  check(s.lock&&s.xmrTxid&&s.xmrDepth>=10&&!s.readySigned&&
    !s.xmrEvm?.history?.drip,"claim gas stage");
  const lock=await observeXmr({address:s.joint,amount:a.receive,txid:s.xmrTxid});
  check(lock?.ready&&lock.txid===s.xmrTxid,"unconfirmed Monero lock");
  const state=await api.inspect();
  check(state.stage===1&&state.lock===s.lock&&
    state.finalized<state.deadlines[0]-3600,"claim gas deadline");
  const funds=await xmrEvmFunds(d,readers,{transfer:true,anchor:prior??state,
    prior:prior?.fees??caps,destinations:[d.address,target]});
  const {result}=await finalizedSnapshot(d.chain,readers,async(provider,{head})=>({
    balance:await provider.request({method:"eth_getBalance",params:[target,head.number]})}));
  const balance=BigInt(result.balance),shortfall=budget>balance?budget-balance:0n;
  check(shortfall>0n&&shortfall<=BigInt(a.gasRequest)&&
    BigInt(funds.balanceWei)>=shortfall+BigInt(funds.fees.maxTotalFee),"claim gas shortfall");
  return {chain:d.chain,action:"drip",revision:s.revision,bid:a.bid,swap:state.id,
    height:funds.height,block:funds.block,until:now()+60,funds,gasBudget:String(budget),
    tx:{from:d.address,to:target,value:toQuantity(shortfall),data:"0x"}};
}

// Passing the journal's existing draft revalidates it without signing again.
export async function signXmrEvmDraft(raw,session,action,caps,io,prior){
  let copy;
  try{
    const s=structuredClone(session),{approved:a,settlementAccount:d}=s;
    caps=structuredClone(caps);
    prior=structuredClone(prior);
    const {live,current,verifyProof,observeXmr}=io,readers=[...io.readers];
    const {chain,index,address}=d,{nonce}=caps;
    let until=caps.until;
    const active=()=>check(live()===true&&Number.isSafeInteger(until)&&now()<until);
    active();
    if(prior){
      check(s.pending===true&&JSON.stringify(prior)===JSON.stringify(s.xmrEvm.attempt)&&
        prior.action===action&&prior.bid===a.bid&&prior.nonce===nonce&&prior.address===address&&
        prior.chain===chain&&prior.revision<s.revision);
      s.pending=false;
    }else check(!s.xmrEvm?.attempt&&s.pending===false);
    check(raw instanceof Uint8Array&&raw.length===32&&raw.buffer instanceof ArrayBuffer&&
      s.network==="main-v1-"+layout(raw)&&s.offer===a.offer&&!s.historyOnly&&
      !s.pendingTx&&!s.transferPending&&!s.ownerPending&&!s.disclosed&&
      caps.bid===a.bid&&caps.revision===s.revision&&caps.action===action&&
      caps.chain===chain&&caps.address===address&&Number.isSafeInteger(nonce)&&nonce>=0);
    copy=Uint8Array.from(raw);
    check(address===await settlementAddress(copy,chain,index));
    const role=s.local===(a.get==="XMR"?a.taker:a.maker)?"leader":"follower";
    async function derive(keys){
      check(hex(ec.getPublicKey(keys.identity))===s.local&&
        hex(ec.getPublicKey(keys.share))===a[role].adaptor&&
        ed25519.Point.BASE.multiply(BigInt("0x"+hex(keys.view))).toHex()===a[role].view);
      return keys.share.slice();
    }
    const scalar=()=>withMoneroBidKeys(copy,s.nonce,s.offer,derive);
    // Release does not carry a scalar, but must still belong to this wallet.
    if(["release","drip","fee","withdraw"].includes(action))(await scalar()).fill(0);
    const expired=s.xmrEvm?.expiredBid===true;
    if(expired)check(action==="withdraw"&&caps.offer===s.offer&&caps.external===d.external&&nonce===0);
    const api=expired?await verifyExpiredXmrEvmBid(raw,s,verifyProof):
      await openXmrEvm(s,{current,readers,verifyProof,observeXmr,scalar});
    check(!api.unused||action==="withdraw");
    check(api.chain===chain&&api.role===role);
    active();
    async function draft(plan){
      until=Math.min(until,plan.until);
      active();
      check(plan.tx.from===address&&plan.chain===chain&&plan.bid===caps.bid&&
        plan.action===action&&plan.revision===caps.revision);
      const {fees,balanceWei}=await budget(plan,d,caps,readers,prior);
      const {gasLimit,maxFeePerGas,maxPriorityFeePerGas}=fees;
      const tx=Transaction.from({type:2,chainId:chain,nonce,gasLimit,maxFeePerGas,maxPriorityFeePerGas,
        to:plan.tx.to,value:plan.tx.value,data:plan.tx.data,accessList:[]});
      const request={address,action,unsigned:tx.unsignedSerialized,expires:until*1000};
      validateSettlementFunds(request,{chain,address,nonce,pendingNonce:nonce,balanceWei,
        maxTotalFee:caps.maxTotalFee});
      check(await current(s.revision,a.bid)===true);
      if(prior){
        const signed=Transaction.from(prior.signed);
        check(signed.from.toLowerCase()===address&&signed.unsignedSerialized===request.unsigned&&
          signed.hash===prior.hash&&signed.serialized===prior.signed&&plan.xmrTxid===prior.xmrTxid);
        active();
        return {...prior,until};
      }
      const signed=await sign(copy,d,tx,active);
      check(await current(s.revision,a.bid)===true);
      active();
      const {tx:call,funds,...metadata}=plan;
      return {...metadata,address,nonce,until,fees,signed:signed.serialized,hash:signed.hash};
    }
    if(action==="fee"||action==="withdraw")return await draft(await transferPlan(api,s,action,readers,prior,caps));
    if(action==="drip")return await draft(await dripPlan(api,s,readers,prior,caps,observeXmr));
    return await (action==="claim"||action==="refund"?api.plan(action,draft):
      draft(await api.plan(action,undefined,prior?.start)));
  }catch{throw Error("XMR settlement signature refused")}
  finally{copy?.fill(0)}
}
