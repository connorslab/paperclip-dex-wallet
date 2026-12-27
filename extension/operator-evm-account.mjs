import {returnGas} from "./delegation.mjs";
import {assistedClaimGas} from "./operator-evm-gas.mjs";
import {bidVersion,negotiated} from "./negotiated.mjs";
import {minimumLock,startRestriction,boundAnchor} from "./lock-policy.mjs";
// Extension-local only. No RPC, storage, provider, or arbitrary digest signer.
// The operator supplies its authenticated, pre-execution journal and retains
// the review, live authorization, nonce reservation and chain evidence.
import {HDKey,entropyToMnemonic,mnemonicToSeedWebcrypto,wordlist,secp256k1 as ec} from "./crypto-lib.js";
import {layout} from "./vault.mjs";
import {deriveOperatorKeys} from "./engine.mjs";
import {hex,unhex} from "./transaction.mjs";
import {decode,proven,utxoMinimum} from "./peer.mjs";
import {confirmationAllowance} from "./preflight.mjs";
import {feePreview} from "./operator-fees.mjs";
import {Interface,AbiCoder,Transaction,Signature,ZeroAddress,keccak256} from "./evidence/ethers.js";
import {escrow} from "./evidence/engine.mjs";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";

const check=ok=>{if(!ok)throw Error("Invalid settlement account")};
const hard=0x80000000,scale=10000000000n;
const validChain=c=>c===1||c===5042;
const word=x=>typeof x==="string"&&/^0x[0-9a-f]{64}$/.test(x)&&BigInt(x)!==0n;
const address=x=>typeof x==="string"&&/^0x[0-9a-f]{40}$/.test(x)&&BigInt(x)>65535n&&
  x!==escrow&&x!=="0x3600000000000000000000000000000000000000";
const decimal=x=>typeof x==="string"&&/^(0|[1-9][0-9]{0,77})$/.test(x);
const hashPoint=p=>keccak256(p.toBytes(false).subarray(1));
const networks={
  1:{account:1,asset:"ETH",abi:new Interface(ethAbi),min:500000,max:1000000000,
    price:5000000000n,gas:145000n,lock:60000n,release:40000n,refund:75000n},
  5042:{account:2,asset:"USDC",abi:new Interface(arcAbi),min:100000000,max:1500000000000,
    price:1000000000000n,gas:180000n,lock:100000n,release:45000n,refund:115000n}
};

function entropy(raw){
  check(raw instanceof Uint8Array&&raw.length===32&&raw.buffer instanceof ArrayBuffer);
  return Uint8Array.from(raw);
}

// BIP39 English, empty passphrase, m/44'/60'/account'/0/index.
// Reject BIP32's rare invalid-child skip so two allocations cannot alias.
async function withAccount(raw,chain,index,fn){
  check(validChain(chain)&&Number.isSafeInteger(index)&&index>=0&&index<hard);
  const seed=await mnemonicToSeedWebcrypto(entropyToMnemonic(raw,wordlist));
  let node;
  try{
    node=HDKey.fromMasterSeed(seed);
    for(const n of [hard+44,hard+60,hard+networks[chain].account,0,index]){
      const child=node.deriveChild(n);
      node.wipePrivateData();
      node=child;
      check(node.index===n);
    }
    const account="0x"+hashPoint(ec.Point.fromBytes(node.publicKey)).slice(-40);
    return fn(account,node);
  }finally{seed.fill(0);node?.wipePrivateData()}
}

export async function settlementAddress(raw,chain,index){
  const copy=entropy(raw);
  try{return await withAccount(copy,chain,index,account=>account)}
  catch{throw Error("Invalid settlement account")}
  finally{copy.fill(0)}
}

function envelope(request,chain){
  const {address:from,action,unsigned,expires}=request;
  const now=Date.now();
  check(Object.keys(request).sort().join()==="action,address,expires,unsigned"&&
    validChain(chain)&&address(from)&&Number.isSafeInteger(expires)&&now<expires&&expires<=now+60000&&
    ["lock","release","refund","claim","drip","fee","withdraw"].includes(action)&&
    typeof unsigned==="string"&&unsigned.length<=1026&&/^0x02(?:[a-f0-9]{2})+$/.test(unsigned));
  const tx=Transaction.from(unsigned),net=networks[chain];
  const simple=action==="drip"||action==="fee"||action==="withdraw";
  const floor=simple?21000n:action==="claim"?net.gas:net[action];
  const assisted=action==="claim"&&tx.gasLimit===assistedClaimGas(chain);
  check(tx.type===2&&!tx.isSigned()&&tx.unsignedSerialized===unsigned&&tx.chainId===BigInt(chain)&&
    tx.to&&tx.accessList.length===0&&Number.isSafeInteger(tx.nonce)&&tx.nonce>=0&&tx.nonce<Number.MAX_SAFE_INTEGER&&
    (assisted||tx.gasLimit>=floor)&&(simple?(tx.gasLimit===21000n||action==="withdraw"&&tx.gasLimit===returnGas):tx.gasLimit<=net.gas)&&
    tx.maxFeePerGas>0n&&tx.maxFeePerGas<=net.price&&tx.maxPriorityFeePerGas>=0n&&
    tx.maxPriorityFeePerGas<=tx.maxFeePerGas&&tx.value>=0n&&
    (simple?tx.data==="0x"&&tx.value>0n:tx.to.toLowerCase()===escrow));
  return tx;
}

// Use with fresh, independent IO evidence. Amounts are decimal wei strings,
// nonces are JS safe integers. No balance or nonce is inferred from a journal.
export function validateSettlementFunds(request,view){
  try{
    const {chain,address,nonce,pendingNonce,balanceWei,maxTotalFee}=view;
    const tx=envelope(request,chain),fee=tx.gasLimit*tx.maxFeePerGas;
    check(address===request.address&&nonce===tx.nonce&&pendingNonce===nonce&&
      decimal(balanceWei)&&decimal(maxTotalFee)&&BigInt(balanceWei)<(1n<<256n)&&
      fee<=BigInt(maxTotalFee)&&BigInt(maxTotalFee)<=networks[chain].gas*networks[chain].price&&
      tx.value+fee<=BigInt(balanceWei));
    return true;
  }catch{throw Error("Invalid settlement funds or nonce")}
}

// Mirror the transfer service's terminal-state restrictions. A recovered
// UTXO journal can retain the completed recovery transaction for replay checks.
function transfer(s,action,tx,net,payer){
  const a=s.approved,d=s.settlementAccount,paid=s.transferHistory?.fee;
  const completed=payer&&s.stage===a.get+" received";
  check(["BTC","XBT","LTC"].includes(payer?a.get:a.pay)&&s.verifiedOffer===true&&!s.transferPending);
  const prior=s.transferHistory?.withdraw;
  if(prior)check(action==="withdraw"&&prior.chain===d.chain&&prior.destination===d.external&&
    word(prior.hash)&&Number.isSafeInteger(prior.nonce)&&prior.nonce+1===tx.nonce);
  if(s.stage==="draft cancelled"){
    check(action==="withdraw"&&(prior||tx.nonce===0)&&!s.imported&&!s.funding&&!s.fundingProof&&
      !s.pendingTx&&!s.disclosed&&!s.ownerHistory&&!s.ready&&!s.ownerNotice&&!s.ownerSettlement&&
      !s.ownerPayout&&!s.settlement&&!s.refundHash);
    const expired=t=>Number.isSafeInteger(t)&&t>0&&Math.floor(Date.now()/1000)>t;
    if(s.route!==undefined)check(s.route==="nostr-peer"&&expired(s.deadline));
    if(!s.arc)check(!s.lock&&s.messages.length===2);
    else{
      check(s.route==="nostr-peer"&&s.arc.chain===d.chain);
      if(payer)check(s.messages.length===3&&s.arc.owner===d.address&&!s.lock&&!s.arc.start&&!s.arc.deadline);
      else if(s.messages.length===3){
        const duration=a.lock;
        check(s.arc.claimer===d.address&&s.arc.owner===undefined&&s.lock===undefined&&
          s.arc.start===undefined&&s.arc.deadline===undefined&&!s.makerProof&&!s.btcLock&&!s.outbox&&
          !s.ownerConfirmation&&!paid&&Number.isSafeInteger(duration)&&duration>=minimumLock(a)&&duration<=345600&&
          s.arc.duration===duration&&expired(s.deadline+duration));
      }
      else check(s.messages.length===4&&s.arc.claimer===d.address&&word(s.lock)&&
        expired(s.arc.deadline)&&Number.isSafeInteger(s.arc.start)&&s.arc.start>0&&s.arc.deadline>s.arc.start);
    }
  }else{
    check(s.route==="nostr-peer"&&s.arc.chain===d.chain&&word(s.lock)&&
      (payer?s.arc.owner:s.arc.claimer)===d.address);
    if(completed){
      check(!s.pendingTx&&!s.disclosed&&s.ownerPayout?.status==="confirmed"&&
        s.ownerSettlement?.outcome==="claimed"&&s.ownerSettlement.lock===s.lock&&
        s.ownerSettlement.chain===d.chain&&word(s.ownerSettlement.settlement)&&
        s.ownerHistory.lock.hash===s.lock&&String(s.arc.atoms)===a.send);
    }else if(payer){
      check(!s.pendingTx&&s.stage==="owner refunded"&&word(s.settlement)&&
        s.ownerHistory.refund.hash===s.settlement&&s.ownerHistory.refund.owner===d.address);
    }else{
      check(s.stage===net.asset+" received"&&word(s.settlement)&&!s.pendingTx||
        s.stage==="recovered"&&(!s.pendingTx||s.pendingTx.plan?.kind==="recovery"&&
          (s.pendingTx.plan.coin===undefined||s.pendingTx.plan.coin===a.pay)));
    }
  }
  const fee=feePreview(net.asset,payer?a.send:a.receive),destination=fee.address.toLowerCase(),amount=fee.amount*scale;
  check(fee.chain===d.chain&&d.external!==destination);
  if(action==="fee"){
    check(completed&&!paid&&tx.to.toLowerCase()===destination&&tx.value===amount);
    const last=s.ownerHistory.release??s.ownerHistory.lock;
    check(last.owner===d.address&&last.chain===d.chain&&last.accountNonce===tx.nonce&&
      last.nonce+1===tx.nonce&&last.hash===(s.ready??s.lock));
  }else{
    check(action==="withdraw"&&tx.to.toLowerCase()===d.external);
    if(completed)check(word(paid?.hash)&&paid.amount===String(amount)&&
      paid.destination===destination&&paid.chain===d.chain);
  }
}

function session(s,req,tx){
  const a=s.approved,{chain,address:from,external}=s.settlementAccount,net=networks[chain];
  const payer=a.pay===net.asset;
  check(!s.historyOnly&&!s.ownerPending&&!s.transferPending&&Number.isSafeInteger(s.revision)&&s.revision>0&&
    a.network==="main"&&a.kind===7&&a.depth===6&&a.unit===2&&
    /^[0-9a-f]{56}$/.test(s.offer)&&a.offer===s.offer&&a.destination===from&&req.address===from&&
    address(external)&&from!==external&&(payer||a.get===net.asset)&&decimal(a.send)&&decimal(a.receive));
  const atoms=BigInt(payer?a.send:a.receive),coin=payer?a.get:a.pay;
  const jointAmount=BigInt(payer?a.receive:a.send);
  check(atoms>=net.min&&atoms<=net.max&&jointAmount>=utxoMinimum(coin)&&jointAmount<=2100000000000000n);
  if(req.action==="withdraw"||req.action==="fee"){
    transfer(s,req.action,tx,net,payer);
  }else{
    check(!s.pendingTx&&payer===(req.action!=="claim")&&!s.settlement&&!s.disclosed&&!s.refundHash&&!s.ownerSettlement&&
      s.arc.chain===chain&&Number(atoms)===s.arc.atoms&&
      (payer?s.arc.owner:s.arc.claimer)===from&&address(s.arc.owner)&&address(s.arc.claimer)&&
      s.arc.owner!==s.arc.claimer&&a.lock===s.arc.duration&&Number.isSafeInteger(a.lock)&&
      a.lock>=14400&&a.lock<=345600);
  }
}

function escrowCall(s,action,tx,k){
  const {approved:a,arc:t,messages:m}=s,net=networks[t.chain],abi=net.abi;
  const claim=action==="claim",locking=action==="lock",arc=t.chain===5042;
  if(claim)check(tx.gasLimit===(a.gasRequest?assistedClaimGas(t.chain):net.gas));
  const bid=m[1],reply=m[2],pub=ec.getPublicKey(k.share);
  check(m[0].id===s.offer&&/^[0-9a-f]{56}$/.test(bid.id)&&word(t.nonce)&&
    t.nonce==="0x"+bid.id.padStart(64,"0")&&bid.src===a.taker&&bid.dst===a.maker&&
    reply.src===a.maker&&reply.signer===a.maker&&reply.dst===a.taker&&
    a.taker===hex(ec.getPublicKey(k.identity))&&a.maker!==a.taker);
  const b=decode(bid.payload,17,claim?"ibiiibbbbi":"ibiii-bbb",false);
  check(b[10]?.toString()===a.gasRequest);
  const r=decode(reply.payload,18,claim?"b-bbb":"bbbbbi",false);
  const text=bytes=>new TextDecoder("utf-8",{fatal:true}).decode(bytes).toLowerCase();
  check(m.slice(1).every(x=>negotiated(a,x))&&b[1]===BigInt(bidVersion(a))&&hex(b[2])===s.offer&&b[3]===600n&&b[4]===BigInt(a.receive)&&
    b[5]===BigInt(a.send)&&text(claim?b[6]:r[2])===t.claimer&&hex(b[7])===hex(k.view)&&
    text(b[9])==="nostr"&&hex(r[1])===bid.id&&text(r[5])===escrow&&!r[6]&&
    hex(proven(b[8],claim?"kbsf":"kbsl",s.offer))===hex(pub));
  const own=ec.Point.fromBytes(pub),peer=ec.Point.fromBytes(proven(r[4],claim?"kbsl":"kbsf",s.offer));
  check(t.claim!==t.refund&&hashPoint(claim?own:peer)===t.claim&&hashPoint(claim?peer:own)===t.refund&&
    hex(own.add(peer).toBytes(true))===s.joint);
  const now=Math.floor(Date.now()/1000),d=t.duration,value=BigInt(t.atoms)*scale;
  check(tx.value===(locking?value:0n));
  if(locking){
    check(!startRestriction(a)&&boundAnchor(a.get,s.xbtAnchor));
    check(s.stage==="escrow review"&&!s.lock&&!s.ready&&!s.ownerHistory&&!s.funding&&!t.start&&!t.deadline&&
      d>=minimumLock(a)&&s.deadline>now&&a.expires>now);
    if(!arc){
      check(tx.data===abi.encodeFunctionData("newSwap",[t.claim,t.refund,t.claimer,d,d,d,ZeroAddress,value,t.nonce]));
      return;
    }
  }else check(word(s.lock));
  // Only the Arc lock timestamp is chosen at review rather than recorded
  // on inclusion. Derive the entire tuple and deadline from this one field.
  const start=locking?Number(abi.decodeFunctionData("lock",tx.data)[0][4])-d:t.start;
  check(Number.isSafeInteger(start)&&start>0&&start<=now+5);
  const times=[start+d,start+2*d,start+3*d],[first,second,third]=times;
  const tuple=[t.owner,t.claimer,t.claim,t.refund,...times,...(arc?[]:[ZeroAddress]),value,t.nonce];
  const deadline=claim?t.deadline:Math.min(start+7200+confirmationAllowance(a.get),first-7200);
  const swap=keccak256(AbiCoder.defaultAbiCoder().encode([abi.getFunction("claim").inputs[0]],[tuple]));
  if(locking){
    check(now-start<60&&tx.data===abi.encodeFunctionData("lock",[tuple,deadline]));
    return;
  }
  if(claim){
    const notice=decode(m[3].payload,19,"bbiiibi");
    check(s.stage==="awaiting escrow release"&&s.funding&&m.length===4&&
      m[3].signer===a.maker&&m[3].dst===a.taker&&hex(notice[1])===bid.id&&text(notice[2])===t.owner&&
      times.every((v,i)=>notice[3+i]===BigInt(v))&&"0x"+hex(notice[6])===s.lock&&
      notice[7]===BigInt(t.deadline)&&t.deadline>start+1800&&t.deadline<=first-7200&&
      (now<second-3600||now>=third));
  }else{
    const lock=s.ownerHistory.lock;
    check(lock.hash===s.lock&&lock.chain===t.chain&&lock.owner===t.owner&&lock.swap===swap&&
      lock.start===start&&lock.deadline===deadline&&t.deadline===deadline&&!s.ownerHistory[action]&&
      (s.stage==="owner locked"&&!s.ready&&!s.ownerHistory.release||
       s.stage==="owner released"&&word(s.ready)&&s.ownerHistory.release.hash===s.ready&&action==="refund"));
    if(action==="release")check(now<first-3600);
    else check(!s.ready&&!s.funding&&now>=deadline&&now<first-3600||now>=second&&now<third-3600);
  }
  const data=action==="release"?abi.encodeFunctionData("setReady",[tuple]):
    abi.encodeFunctionData(action,[tuple,"0x"+hex(k.share)]);
  check(tx.data===data);
}

// io.sign = request => signSettlement(raw, reviewedSession, request, live).
// The caller has already checked live chain state and the exact user budget.
export async function signSettlement(raw,s,request,live){
  let copy;
  try{
    const active=()=>check(live()===true&&Date.now()<request.expires);
    s=structuredClone(s);
    request=structuredClone(request);
    active();
    check(s.network==="main-v1-"+layout(raw));
    copy=entropy(raw);
    const {chain,index}=s.settlementAccount;
    const tx=envelope(request,chain);
    session(s,request,tx);
    if(request.action!=="withdraw"&&request.action!=="fee"){
      const k=await deriveOperatorKeys(copy,s.nonce,s.offer);
      try{escrowCall(s,request.action,tx,k)}
      finally{for(const key of Object.values(k))key.fill(0)}
    }
    active();
    return await withAccount(copy,chain,index,(account,node)=>{
      check(account===request.address);
      active();
      const key=node.privateKey;
      try{
        const sig=ec.sign(unhex(tx.unsignedHash.slice(2),32),key,{prehash:false,format:"recovered",lowS:true});
        check(sig[0]<2);
        tx.signature=Signature.from({yParity:sig[0],r:"0x"+hex(sig.slice(1,33)),s:"0x"+hex(sig.slice(33))});
        check(tx.from.toLowerCase()===account&&tx.unsignedSerialized===request.unsigned);
        active();
        return tx.signature.serialized;
      }finally{key.fill(0)}
    });
  }catch{throw Error("Settlement signature refused")}
  finally{copy?.fill(0)}
}
