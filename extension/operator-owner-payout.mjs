// Private extension only. The UI supplies separate live approvals for signing
// and each submission. Only the encrypted operator journal holds signed bytes.
import {secp256k1 as ec,sha256} from "./crypto-lib.js";
import {hex,unhex,transaction} from "./transaction.mjs";
import {operatorSession} from "./recovery.mjs";
import {deriveOperatorKeys,walletScript} from "./engine.mjs";
import {decode} from "./peer.mjs";
import {scriptFor,recoverJoint,fundingCoordinator} from "./joint-payment.mjs";
import {keyScript,signJointSpend,signedBytes,spendDigest,spendId} from "./swap-sign.mjs";
import {isUtxoChain,verifyRecovery,verifyInclusion} from "./preflight.mjs";
import {checkUtxoDeposit} from "./trusted-input.mjs";
import {confirmedSpend} from "./operator-settle.mjs";
import {confirmOwnerSettlement,verifyPayerTranscript} from "./operator-evm-notice.mjs";
import {minedResponse,orderedTransfer,orderedTransferAt,indexedTransfer} from "./operator-evm-owner-rpc.mjs";
import {importedRow} from "./operator-evm-owner-journal.mjs";
import {validIndex} from "./operator-evm-owner.mjs";
import {Interface} from "./evidence/ethers.js";
import {escrow,observeClaimTransfer} from "./evidence/engine.mjs";
import {finalizedSnapshot,finalizedSwap} from "./evidence/finalized.mjs";
import arcAbi,{ethAbi} from "./evidence/abi.mjs";

const check=ok=>{if(!ok)throw Error("Unverified owner payout")};
const label=s=>isUtxoChain(s?.approved?.get)?s.approved.get:"Owner";
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const abi=s=>s.arc.chain===1?ethAbi:arcAbi;
const digest=x=>hex(sha256(new TextEncoder().encode(JSON.stringify(x))));
const reviews=new Map();
const exclusive=fn=>navigator.locks.request("paperclip-evm-owner-v1",fn);
const cap=100000n;
const summary=s=>({offer:s.offer,stage:s.stage,revision:s.revision,
  status:s.ownerPayout.status,txid:s.ownerPayout.txid});

function sources(readers){
  check(readers.length===2&&readers[0]!==readers[1]&&readers.every(r=>typeof r==="function"));
  return readers.map(read=>async(method,...params)=>minedResponse(method,await read(method,...params)));
}
function ordered(s){
  const release=s.ownerHistory?.release;
  if(!release)return false;
  const paired=release.block===s.ownerSettlement.transfer.block;
  check(paired===Object.hasOwn(release,"sameBlockClaim"));
  return paired;
}
function anchor(s,snap){
  check(snap.height>=s.ownerConfirmation.height&&
    (snap.height!==s.ownerConfirmation.height||snap.hash===s.ownerConfirmation.block));
}

// The authenticated approval selects the chain. Neither a recovery record
// nor a native response can select a different wallet or signature scheme.
async function checkRecovery(raw,s){
  const {get:coin,pay,depth,receive}=s.approved,p=s.ownerSettlement.recovery;
  check(isUtxoChain(coin)&&depth===6&&
    (pay==="ETH"&&s.arc.chain===1||pay==="USDC"&&s.arc.chain===5042)&&
    p.coin===coin&&validIndex(p.vout)&&p.vout===(s.funding.vout??0)&&
    p.txid===s.funding.txid&&p.amount===receive&&p.script===scriptFor(unhex(s.joint,33))&&
    p.destination===await walletScript(raw,coin)&&p.destination!==p.script);
}

// Ready and Claimed in the same block have no intermediate numbered Ready
// state. Replay both signed calls, their order and the exact payment evidence.
// Used again after the joint outpoint has been spent, including EVM transfers.
async function orderedRecord(raw,s){
  const r=s.ownerSettlement,p=r.recovery,release=s.ownerHistory.release;
  await checkRecovery(raw,s);
  check(ordered(s)&&release.sameBlockClaim.hash===r.settlement&&
    release.sameBlockClaim.index===r.transfer.index&&r.outcome==="claimed"&&
    r.bid===s.messages[1].id&&r.lock===s.lock&&r.chain===s.arc.chain&&
    !await importedRow(raw,s));
  await verifyPayerTranscript(raw,{...s,ownerSettlement:undefined},"release");
  const proof=decode(s.messages[2].payload,18,"bbbbbi",false)[4];
  check(hex(proof.subarray(0,33))===p.claimKey&&r.swap===r.transfer.id);
}
async function verifyOrderedPayout(raw,s,readers){
  await orderedRecord(raw,s);
  const snap=await orderedTransfer(raw,s,readers);
  anchor(s,snap);
  check(snap.claimKey===s.ownerSettlement.recovery.claimKey&&same(snap.result,s.ownerSettlement.transfer));
}

// Only use inside finalizedSnapshot. Bind the pair to the same finalized
// head as the signing reveal or the subsequent fee / withdrawal evidence.
export async function orderedPayoutWitness(raw,s){
  await orderedRecord(raw,s);
  const coin=s.approved.get;
  if(s.stage===coin+" received")verifySigned(s);
  else check(s.stage==="owner "+coin+" recoverable");
  return async(provider,head)=>{
    anchor(s,{height:Number(head.number),hash:head.hash});
    const transfer=await orderedTransferAt(raw,s,provider,head);
    check(same(transfer,s.ownerSettlement.transfer));
  };
}

async function session(raw,expected){
  const s=await operatorSession(raw,expected.offer);
  check(s&&same(s,expected)&&s.stage==="owner "+s.approved.get+" recoverable"&&!s.historyOnly&&
    !s.pendingTx&&!s.ownerPending&&!s.disclosed&&!s.settlement&&s.route==="nostr-peer");
  const r=s.ownerSettlement;
  check(r?.outcome==="claimed"&&r.lock===s.lock&&r.chain===s.arc.chain&&r.bid===s.messages[1].id&&
    r.swap===s.ownerHistory.lock.swap&&r.transfer?.settlement===r.settlement&&
    r.transfer.recipient===s.arc.claimer&&r.transfer.id===r.swap);
  await checkRecovery(raw,s);
  if(s.ownerPayout!==undefined)verifySigned(s);
  return s;
}
function verifySigned(s){
  const coin=s.approved.get,p=s.ownerSettlement.recovery,x=s.ownerPayout;
  check((s.stage===coin+" received"?x.status==="confirmed":["signed","submitted","acknowledged"].includes(x.status))&&
    typeof x.fee==="string"&&/^[1-9][0-9]{0,5}$/.test(x.fee)&&
    x.destination===p.destination&&x.amount===String(BigInt(p.amount)-BigInt(x.fee))&&
    x.wireHash===hex(sha256(unhex(x.raw))));
  if(p.vout===0){
    check(verifyRecovery({chain:coin,txid:p.txid,vout:0,joint:p.script,amount:BigInt(p.amount),
      destination:p.destination,networkFee:BigInt(x.fee),limit:cap},x.raw)===x.txid);
    return;
  }
  // The shared recovery verifier only accepts output zero. Independently
  // decode the exact signed outpoint, sole payout and chain-specific witness.
  const tx=transaction(unhex(x.raw)),vin=tx.inputs[0],out=tx.outputs[0];
  check(validIndex(p.vout)&&p.vout===s.funding.vout&&p.txid===s.funding.txid&&
    tx.id===x.txid&&tx.version===2&&tx.locktime===0&&tx.segwit&&tx.inputs.length===1&&
    hex(vin.txid)===p.txid&&vin.vout===p.vout&&!vin.script.length&&vin.sequence===0&&
    vin.witness.length===2&&tx.outputs.length===1&&hex(out.script)===p.destination&&
    /^0014[0-9a-f]{40}$/.test(p.destination)&&p.destination!==p.script&&
    out.amount===BigInt(x.amount)&&out.amount>=546n&&BigInt(p.amount)<=2100000000000000n&&BigInt(x.fee)<=cap);
  const [sig,pub]=vin.witness;
  check(sig.at(-1)===(coin==="XBT"?0x21:0x01)&&pub.length===33&&hex(pub)===s.joint&&scriptFor(pub)===p.script);
  const hash=spendDigest(coin,{...tx,txid:vin.txid,vout:vin.vout,sequence:vin.sequence,
    prevAmount:BigInt(p.amount),script:keyScript(pub)});
  check(ec.verify(sig.slice(0,-1),hash,pub,{prehash:false,lowS:true,format:"der"}));
}

// Only called inside the same approval, finalized claim and fresh output
// checks as recoverJoint. Never select an input from caller-supplied bytes.
function indexedPayout(s,plan,share,reveal){
  const coin=s.approved.get,p=s.ownerSettlement.recovery,joint=unhex(s.joint,33),fee=BigInt(plan.fee);
  const amount=BigInt(p.amount),destination=unhex(p.destination,22);
  check(plan.coin===coin&&plan.vout===p.vout&&plan.funding===p.txid&&plan.destination===p.destination&&
    fee>0n&&fee<=cap&&amount-fee>=546n&&amount-fee===BigInt(plan.amount)&&
    ec.utils.isValidSecretKey(share)&&ec.utils.isValidSecretKey(reveal));
  // Exercise the same provisioning pin as recoverJoint. Use the minimum
  // non-dust quote for the pin check only. No fee output on recovery.
  fundingCoordinator(coin,((546n*9800n+199n)/200n));
  const combined=ec.Point.Fn.add(BigInt("0x"+hex(share)),BigInt("0x"+hex(reveal)));
  const key=unhex(combined.toString(16).padStart(64,"0"),32);
  try{
    const tx={version:2,txid:unhex(p.txid,32),vout:p.vout,prevAmount:amount,sequence:0,locktime:0,
      script:keyScript(joint),outputs:[{amount:amount-fee,script:destination}]};
    const sig=signJointSpend(coin,tx,key,{chain:coin,joint,txid:unhex(plan.funding,32),
      vout:plan.vout,prevAmount:amount,sequence:0,destination,maxFee:fee});
    return {txid:hex(spendId(tx)),raw:hex(signedBytes(tx,[sig,joint]))};
  }finally{key.fill(0)}
}

async function endpoint(coin){
  const {servers={}}=await chrome.storage.local.get("servers");
  const server=servers[coin]||defaults[coin];
  check(typeof server==="string"&&server.length>0&&server!=="rpc");
  return server;
}
function fresh(io,expires){
  check(io.live()===true&&Date.now()<expires);
}

// confirmOwnerSettlement reopens the local row, rejects imported records,
// validates the bid proofs and replays the finalized lock and claim. An
// existing ownerSettlement makes this a read-only comparison.
async function review(raw,s,io,expires,signing=false){
  const coin=s.approved.get,r=s.ownerSettlement,p=r.recovery,x=s.ownerPayout;
  let witness;
  const point={type:coin.toLowerCase()+"-output",txid:p.txid,index:p.vout};
  const proof=structuredClone(await io.native(point)),n=proof[coin];
  check(n.headerVerified===true&&n.raw===s.funding.raw&&
    checkUtxoDeposit(coin,point,p.script,proof).amount===BigInt(p.amount));
  if(ordered(s)||p.vout!==0){
    verifyInclusion(coin,{txid:p.txid,vout:p.vout,amount:BigInt(p.amount),script:p.script},{
      coin,raw:n.raw,pos:n.pos,branch:n.branch,height:n.height,tip:n.hash,
      at:n.height-n.depth+1,root:hex(unhex(n.origin,coin==="XBT"?164:80).slice(36,68).reverse())
    },n,6);
    if(!ordered(s)){
      check(!await importedRow(raw,s));
      await verifyPayerTranscript(raw,{...s,ownerSettlement:undefined},"release");
      const snap=await indexedTransfer(raw,s,sources(io.readers),r.settlement);
      anchor(s,snap);
      check(snap.claimKey===p.claimKey&&same(snap.result,r.transfer));
    }else if(signing)witness=await orderedPayoutWitness(raw,s);
    else await verifyOrderedPayout(raw,s,io.readers);
  }else{
    const evidence=await confirmOwnerSettlement(raw,s.offer,s.revision,sources(io.readers),{hash:r.settlement,xbt:proof});
    check(evidence.revision===s.revision&&evidence.outcome==="claimed"&&same(evidence.recovery,p)&&
      same(evidence.transfer,r.transfer)&&evidence.swap===r.swap);
  }
  const action=!x?"sign":x.status==="signed"?"broadcast":"retry";
  const server=x?await endpoint(coin):undefined;
  if(action==="retry"){
    const history=await io.native({type:"wallet",coin,endpoint:server,op:"swap-history",script:p.script});
    check(!history.error&&Array.isArray(history.rows)&&history.rows.length===1&&
      history.rows[0].txid===p.txid&&history.rows[0].height===n.height-n.depth+1);
  }
  // Same 112 vB budget as joint recovery. Never bump a signed fee or
  // charge coordination again. A higher relay floor can veto a retry.
  const cost=rate=>{
    check(Number.isSafeInteger(rate)&&rate>0&&rate<=1000000);
    return (112n*BigInt(rate)+999n)/1000n;
  };
  const floor=cost(n.floor);
  const estimate=x||n.rate===null?floor:cost(n.rate);
  const fee=x?BigInt(x.fee):estimate>floor?estimate:floor;
  const net=BigInt(p.amount)-fee;
  check(fee>=floor&&fee<=cap&&net>=546n);
  await session(raw,s);
  const until=Math.min(expires,proof.observed+60000);
  fresh(io,until);
  const plan={action,coin,offer:s.offer,revision:s.revision,expires,
    funding:p.txid,vout:p.vout,settlement:r.settlement,destination:p.destination,
    amount:String(net),fee:String(fee),...(x?{txid:x.txid,wireHash:x.wireHash,server}:{})};
  return {plan,until,witness};
}

export async function planOwnerPayout(raw,s,io){
  try{
    check(io.live()===true);
    s=await session(raw,structuredClone(s));
    const {plan,until}=await review(raw,s,io,Date.now()+60000);
    plan.expires=until;
    for(const [key,r] of reviews)if(r.expires<=Date.now())reviews.delete(key);
    reviews.set(s.offer,{session:digest(s),plan:digest(plan),expires:plan.expires});
    return Object.freeze(plan);
  }catch{throw Error(label(s)+" payout review unavailable")}
}

async function approved(raw,expected,plan,io,sign){
  const saved=reviews.get(expected.offer);
  check(saved&&saved.plan===digest(plan)&&saved.session===digest(expected)&&
    (sign?plan.action==="sign":["broadcast","retry"].includes(plan.action)));
  reviews.delete(expected.offer);
  fresh(io,plan.expires);
  const s=await session(raw,expected);
  const current=await review(raw,s,io,plan.expires,sign);
  check(same(plan,current.plan));
  return {s,until:current.until,witness:current.witness};
}

// The public transfer record deliberately omits the scalar. Read it from
// the same finalized state as the transfer, compare both readers and the
// committed public key, then use it only inside this approval.
async function sign(raw,s,plan,io,{until,witness}){
  const r=s.ownerSettlement,p=r.recovery,contract=new Interface(abi(s));
  const call={to:escrow,data:contract.encodeFunctionData("secrets",[r.swap])};
  const snap=await finalizedSnapshot(s.arc.chain,sources(io.readers),async(provider,{head})=>{
    if(ordered(s))await witness(provider,head);
    else check(same(await observeClaimTransfer(s.arc,abi(s),provider,s.lock,r.settlement),r.transfer));
    const word=await provider.request({method:"eth_call",params:[call,head.number]});
    check(typeof word==="string"&&/^0x[0-9a-f]{64}$/.test(word));
    return word;
  });
  anchor(s,snap);
  const reveal=unhex(snap.result.slice(2),32);
  let keys;
  try{
    check(hex(ec.getPublicKey(reveal))===p.claimKey);
    keys=await deriveOperatorKeys(raw,s.nonce,s.offer);
    await session(raw,s);
    fresh(io,until);
    if(p.vout!==0)return indexedPayout(s,plan,keys.share,reveal);
    return await recoverJoint(raw,s.approved.get,p.txid,unhex(s.joint,33),BigInt(p.amount),
      BigInt(plan.fee),keys.share,reveal);
  }finally{
    reveal.fill(0);
    if(keys)for(const k of Object.values(keys))k.fill(0);
  }
}

export async function signOwnerPayout(raw,s,plan,io){
  [s,plan]=structuredClone([s,plan]);
  return exclusive(async()=>{
    try{
      const approval=await approved(raw,s,plan,io,true);
      s=approval.s;
      const signed=await sign(raw,s,plan,io,approval);
      s.ownerPayout={...signed,status:"signed",amount:plan.amount,fee:plan.fee,
        destination:plan.destination,wireHash:hex(sha256(unhex(signed.raw)))};
      verifySigned(s);
      fresh(io,approval.until);
      await operatorSession(raw,s.offer,s);
      return summary(s);
    }catch{throw Error(label(s)+" payout signing unavailable")}
  });
}

export async function broadcastOwnerPayout(raw,s,plan,io){
  [s,plan]=structuredClone([s,plan]);
  return exclusive(async()=>{
    try{
      const approval=await approved(raw,s,plan,io,false);
      s=approval.s;
      const coin=s.approved.get;
      check(await endpoint(coin)===plan.server);
      const x=s.ownerPayout;
      x.status="submitted";
      s.receipt=coin+" submission uncertain";
      fresh(io,approval.until);
      await operatorSession(raw,s.offer,s);
      await session(raw,s);
      check(await endpoint(coin)===plan.server);
      fresh(io,approval.until);
      const reply=await io.native({type:"wallet",coin,endpoint:plan.server,
        op:"swap-broadcast",txid:x.txid,raw:x.raw});
      check(!reply.error&&reply.txid===x.txid);
      x.status="acknowledged";
      s.receipt=coin+" payout acknowledged";
      await operatorSession(raw,s.offer,s);
      return summary(s);
    }catch{throw Error(label(s)+" payout unconfirmed. Reload the journal before retrying.")}
  });
}

export async function confirmOwnerPayout(raw,s,io){
  s=structuredClone(s);
  return exclusive(async()=>{
    try{
      check(io.live()===true);
      s=await session(raw,s);
      const x=s.ownerPayout,r=s.ownerSettlement,p=r.recovery;
      // No unspent lookup here. A restored signed checkpoint may already
      // be mined. Require the exact input, payout and witness at depth six.
      if(ordered(s))await verifyOrderedPayout(raw,s,io.readers);
      else{
        const snap=await finalizedSwap(s.arc,abi(s),sources(io.readers),s.lock,r.settlement);
        anchor(s,snap);
        check(snap.result.stage===3&&snap.result.outcome==="claimed"&&snap.result.id===r.swap&&
          snap.result.settlement===r.settlement);
      }
      const coin=s.approved.get,tx=await confirmedSpend(coin,p,x.txid);
      const signed=transaction(unhex(x.raw));
      check(tx.id===x.txid&&same(tx.inputs[0].witness,signed.inputs[0].witness)&&io.live()===true);
      s.stage=coin+" received";
      x.status="confirmed";
      s.receipt=coin+" payout confirmed";
      await operatorSession(raw,s.offer,s);
      return summary(s);
    }catch{throw Error(label(s)+" payout confirmation unavailable")}
  });
}
