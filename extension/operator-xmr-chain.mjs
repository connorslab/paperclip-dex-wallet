// Private operator only. No storage, transport, permission grant or submission.
// Pass openXmrUtxo's journal plus nonce and revision. With an offer ID use
// ad (or offerRow) for the authenticated event. Local peer defaults to taker.
// Supply selectXmrFunding's result as fundingInput (or funding) before
// planning contract and keep it with the journal through lock signing.
// io = {native,verifyProof,history(script,coin),coins(scripts,coin)}. Instead
// of history/coins callbacks a pinned wallet endpoint may be supplied in io.
// History only locates blocks. Native evidence must be from operator_tips.
// Caller reserves funding and checks frozen inputs, policy and XMR evidence.
// recheck(revision,bid,kind,phase) must return true, including after signing.
import {secp256k1 as ec,sha256} from "./crypto-lib.js";
import {hex,unhex,transaction} from "./transaction.mjs";
import {coordination,isUtxoChain,verifyInclusion,verifySpend} from "./preflight.mjs";
import {remainingLock} from "./monitor.mjs";
import {keyScript,spendDigest} from "./swap-sign.mjs";
import {walletScript} from "./engine.mjs";
import {validEntropy,layout,publicAccounts,withAddressKey} from "./vault.mjs";
import {ed25519} from "./monero-lib.mjs";
import {withMoneroBidKeys} from "./monero-joint.mjs";
import {inspectMoneroNegotiation,moneroFill} from "./monero-negotiation.mjs";
import {checkUtxoDeposit} from "./trusted-input.mjs";
import {openXmrUtxo,xmrUtxoRate,createXmrContract,inspectXmrUtxo,signXmrLock,
  xmrFundingInputs,xmrFundingParent,xmrFundingSize,
  xmrSpend,recoverXmrShare,xmrRefundReply,xmrClaimNotice,xmrRelease} from "./operator-xmr-utxo.mjs";

const check=(ok,why)=>{if(!ok)throw Error("XMR contract: "+why)};
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const pub=k=>hex(ec.getPublicKey(k));
const point=k=>ed25519.Point.BASE.multiply(BigInt("0x"+hex(k))).toHex();
const fee=(rate,size)=>(BigInt(rate)*BigInt(size)+999n)/1000n;
const hash=s=>typeof s==="string" && /^[a-f0-9]{64}$/.test(s) && !/^0+$/.test(s);
const now=()=>Math.floor(Date.now()/1000);
const margin=3600, xmrAllowance=10*120*3;
function fresh(observed) {
  const age=Date.now()-observed;
  check(integer(observed)&&age>=-5000&&age<60000,"stale chain evidence");
}
function context(session) {
  const s=structuredClone(session), a=s.approved;
  if(typeof s.offer==="string") {
    check(s.offer===a.offer,"wrong offer ID");
    s.offer=s.ad??s.offerRow;
  }
  const coin=a.get==="XMR"?a.pay:a.get;
  check(a.kind===5 && isUtxoChain(coin) && (a.get==="XMR" || a.pay==="XMR") &&
    (a.network===undefined||a.network==="main") && (a.depth===undefined||a.depth===6) &&
    integer(s.revision) && a.maker!==a.taker,"invalid session");
  const local=s.local??a.taker;
  check(local===a.taker||local===a.maker,"wrong local peer");
  const role=(a.get==="XMR"?a.taker:a.maker)===local?"leader":"follower";
  a.feeRate=xmrUtxoRate(a,s.offer);
  const amount=BigInt(a.get==="XMR"?a.send:a.receive);
  return {s,a,coin,local,role,amount};
}
async function usingKeys(raw,c,fn) {
  const {s,a,role,local}=c;
  check(validEntropy(raw)&&
    (s.network===undefined||s.network==="main-v1-"+layout(raw)),"wallet layout");
  return withMoneroBidKeys(raw,s.nonce,a.offer,keys=>{
    const mine={lockKey:pub(keys.lock),adaptor:pub(keys.share),view:point(keys.view),spend:point(keys.share)};
    check(pub(keys.identity)===local && (!a[role] ||
      Object.keys(mine).every(k=>a[role][k]===mine[k])),"local bid keys");
    return fn(keys,mine);
  });
}
async function bind(raw,c,io,creating=false) {
  const {s,a,coin,role}=c;
  const destination=(await walletScript(raw,coin)).slice(4);
  if(creating) {
    check(role==="leader" && !a.contract && !s.settlement?.length &&
      (!a.refundDestination||a.refundDestination===destination),"unexpected contract stage");
    const review=await inspectMoneroNegotiation(a,s.messages,now(),io.verifyProof);
    check(review.next?.type===7 && review.proofsChecked===1 &&
      review.pins.bid===a.bid && review.pins.destination===a.destination,"missing follower pins");
    a.follower=review.pins.follower;
    a.leader=await usingKeys(raw,c,(_,pin)=>pin);
    a.refundDestination=destination;
    return;
  }
  const opened=await openXmrUtxo(s,io);
  check(opened.plan.chain===coin && opened.plan.lock.amount===c.amount &&
    integer(s.acceptedAt) && s.acceptedAt<=now()+60,"wrong contract");
  if(role==="leader") {
    check(hex(opened.plan.refundSpend.outputs[0].script)==="0014"+destination,"refund wallet");
    a.refundDestination=destination;
  } else check(destination===a.destination,"claim wallet");
  await usingKeys(raw,c,()=>{});
  c.t=opened.plan;
  c.payloads=opened.payloads;
}

async function wallet(io,coin,op,data) {
  const fn=op==="coins"?io.coins:io.history;
  if(fn) return fn(data.scripts??data.script,coin);
  check(typeof io.endpoint==="string" && io.endpoint && io.endpoint!=="rpc","wallet endpoint");
  return io.native({type:"wallet",coin,op,endpoint:io.endpoint,...data});
}
function header(coin,snapshot) {
  fresh(snapshot.observed);
  const n=snapshot[coin];
  check(!snapshot.error && n?.chain===coin && n.headerVerified===true && hash(n.hash) &&
    hash(n.block) && integer(n.height) && n.height<10000000 && integer(n.floor),"node snapshot");
  const bytes=unhex(n.origin,coin==="XBT"?164:80);
  // operator_tips verifies the extended XBT header and Litecoin PoW.
  check(coin==="XBT"||hex(sha256(sha256(bytes)).reverse())===n.block,"block hash");
  return {n,root:hex(bytes.slice(36,68).reverse())};
}
function quote(amount,total,rate,service,count) {
  if(total>2100000000000000n)return;
  amount+=service?.amount??0n;
  const exact=fee(rate,xmrFundingSize(count,service,false));
  const withChange=fee(rate,xmrFundingSize(count,service,true));
  if(total===amount+exact && exact<=100000n)return exact;
  if(total>=amount+withChange+546n && withChange<=100000n)return withChange;
}

// A split needs independent locks. A different offer cannot use the first
// lock's change. Plan from verified terms before writing any drafts. These
// are selection hints only, never a substitute for deposit() proofs.
export function planXmrLocks(coin,terms,{free,held}){
  const legs=terms.map(({send,feeRate},index)=>{
    const amount=BigInt(send),service=coordination(coin,amount);
    return {index,amount,service,rate:BigInt(feeRate)};
  });
  const point=r=>r.txid+":"+r.vout;
  function choose(leg,available,bestFit){
    const {amount,service,rate}=leg;
    const fits=(value,count)=>quote(amount,value,rate,service,count);
    const single=available.find(r=>fits(BigInt(r.amount),1));
    if(single)return [point(single)];
    let total=0n;
    const group=[];
    while(available.length&&group.length<32){
      // A smaller last input can leave the next lock enough to settle.
      // Use the same descending input order as the transaction builder.
      if(bestFit&&group.length){
        const last=available.find(r=>fits(total+BigInt(r.amount),group.length+1));
        if(last)return [...group,point(last)];
      }
      const r=available.pop();
      group.push(point(r));
      total+=BigInt(r.amount);
      if(fits(total,group.length))return group;
    }
  }
  function allocate(rows){
    if(rows.length<legs.length)return;
    const sorted=rows.slice().sort((a,b)=>Number(BigInt(a.amount)-BigInt(b.amount))||
      a.txid.localeCompare(b.txid)||a.vout-b.vout);
    // Preserve the requested order in the result, even when the largest
    // lock needs first choice to avoid stranding several smaller outputs.
    const largest=legs.slice().sort((a,b)=>Number(b.amount-a.amount));
    for(const [order,bestFit] of [[legs,false],[largest,true],[legs,true]]){
      const groups=[],used=new Set();
      for(const leg of order){
        const available=sorted.filter(r=>!used.has(point(r)));
        const group=choose(leg,available,bestFit);
        if(!group)break;
        groups[leg.index]=group;
        for(const id of group)used.add(id);
      }
      if(groups.filter(Boolean).length===legs.length)return groups;
    }
  }
  const groups=allocate(free);
  if(groups)return groups;
  // Only use held outputs to explain a shortfall. Never return them.
  if(held.length&&(!free.length||allocate(free.concat(held))))throw Error("reserved");
  const total=free.reduce((n,r)=>n+BigInt(r.amount),0n);
  const minimum=legs.reduce((n,l)=>n+l.amount+l.service.amount+fee(l.rate,xmrFundingSize(1,true,false)),0n);
  throw Error(total<minimum?"budget":"inputs");
}

// The site knows the budget, but only the wallet knows which outputs can
// fund independent locks. Keep the original plan whenever possible. Otherwise
// compare a combined fill with splits sized to disjoint groups of free coins.
export function fitXmrBuy(coin,verified,pool){
  const plan=rows=>planXmrLocks(coin,rows.map(({fill,feeRate})=>({send:fill.send,feeRate})),pool);
  let failure;
  try{return {groups:plan(verified)}}catch(e){
    if(!["inputs","budget","reserved"].includes(e.message))throw e;
    failure=e;
  }
  const gross=fill=>BigInt(fill.send)+coordination(coin,BigInt(fill.send)).amount;
  const budget=verified.reduce((n,v)=>n+gross(v.fill),0n);
  const target=verified.reduce((n,v)=>n+BigInt(v.fill.receive),0n);
  const values=pool.free.map(r=>BigInt(r.amount)).sort((a,b)=>Number(b-a));
  let best;
  function consider(offers,buckets){
    let left=budget,received=0n;
    const rows=[];
    for(const [i,{request,feeRate}] of offers.entries()){
      const o=request.offer;
      const limit=buckets[i];
      const network=fee(feeRate,xmrFundingSize(limit.length,true,true));
      const capacity=limit.reduce((n,v)=>n+v,0n)-network-546n;
      if(network>100000n||capacity<=0n)continue;
      const net=(capacity<left?capacity:left)*49n/50n;
      let amount=net*BigInt(o.receive)/BigInt(o.send);
      if(amount>BigInt(o.receive))amount=BigInt(o.receive);
      if(amount>target-received)amount=target-received;
      if(amount<BigInt(o.minimum)||(!o.variable&&amount!==BigInt(o.receive)))continue;
      // Rounding at a partial-fill boundary can invalidate this candidate.
      let fill,cost;
      try{
        fill=moneroFill(o,String(amount));
        cost=gross(fill);
      }catch{continue}
      if(cost>left||cost>capacity)continue;
      rows.push({fill,feeRate});
      left-=cost;
      received+=amount;
    }
    if(!rows.length||best&&(received<best.received||received===best.received&&left<=best.left))return;
    let groups;
    try{groups=plan(rows)}catch(e){
      if(!["inputs","budget","reserved"].includes(e.message))throw e;
      return;
    }
    best={groups,received,left,rows};
  }
  // Try every signed offer alone, including when there is just one input.
  // Also try progressively wider splits. No unconfirmed change is reused.
  if(!values.length)throw failure;
  for(const v of verified)consider([v],[values.slice(0,32)]);
  for(let n=2;n<=Math.min(verified.length,values.length);n++){
    const buckets=Array.from({length:n},()=>[]);
    values.slice(0,n*32).forEach((v,i)=>buckets[i%n].push(v));
    const offers=verified.slice(0,n);
    consider(offers,buckets);
    consider(offers,buckets.reverse());
  }
  if(!best)throw failure;
  return {groups:best.groups,original:{budget:String(budget),receive:String(target)},
    requests:best.rows.map(({fill})=>({id:fill.id,requested:fill.receive}))};
}
async function deposit(raw,c,io,input) {
  const {coin,amount,a}=c;
  const rows=xmrFundingInputs(input);
  const inputs=[],blocks=[];
  let total=0n, observed=Infinity, tip, height;
  async function verify(row) {
    const {txid,vout,branch,index}=row;
    check(hash(txid)&&integer(vout)&&vout<65536&&integer(index)&&integer(branch),"funding outpoint");
    const script=await walletScript(raw,coin,{branch,index});
    const req={type:coin.toLowerCase()+"-output",txid,index:vout};
    const snap=await io.native(coin==="XBT"?{...req,type:"xbt-funding",script}:req);
    const {n}=header(coin,snap);
    const verified=checkUtxoDeposit(coin,req,script,snap,true);
    const prev={txid,vout,branch,index,script,amount:String(verified.amount)};
    for(const k of Object.keys(prev))
      check(row[k]===undefined||row[k]===prev[k],"changed wallet input");
    return {prev,n,at:snap.observed};
  }
  // Bound native calls while keeping all proofs inside one freshness window.
  // Promise.all returns results in the approved order regardless of latency.
  for(let i=0;i<rows.length;i+=4) {
    for(const {prev,n,at} of await Promise.all(rows.slice(i,i+4).map(verify))) {
      check(n.floor<=a.feeRate && (!tip || (tip===n.hash&&height===n.height)),"funding tip or fee floor");
      tip=n.hash;
      height=n.height;
      observed=Math.min(observed,at);
      total+=BigInt(prev.amount);
      inputs.push(prev);
      blocks.push(n.block);
    }
    fresh(observed);
  }
  const service=io.coordination===true?coordination(coin,amount):null;
  const cost=quote(amount,total,a.feeRate,service,inputs.length);
  check(cost,"funding amount or fee floor");
  const single=inputs.length===1;
  const {txid,vout,branch,index,script}=inputs[0];
  const changeKey=await withAddressKey(raw,coin,branch,index,(_,key)=>hex(key));
  const funding=single?{txid,vout,branch,index,script,changeKey,amount:String(total),fee:String(cost)}:
    {inputs,changeKey,amount:String(total),fee:String(cost)};
  if(service)Object.assign(funding,{charge:String(service.amount),feeScript:service.script});
  else check(input.charge===undefined && input.feeScript===undefined,"missing fee policy");
  for(const k of ["changeKey","amount","fee","charge","feeScript"])
    check(input[k]===undefined||input[k]===funding[k],"changed wallet input");
  return {funding,block:single?blocks[0]:blocks,observed};
}

// Prefer the smallest suitable single output. Otherwise take the largest
// available outputs first to minimize the number of witnesses and proofs.
export async function selectXmrFunding(raw,session,io) {
  const c=context(session), {coin,amount,a}=c;
  check(c.role==="leader","only leader funds");
  await usingKeys(raw,c,()=>{});
  const paths=new Map((await publicAccounts(raw))[coin].flat().map(({branch,index,program})=>
    ["0014"+hex(program),{branch,index}]));
  const {rows,height}=await wallet(io,coin,"coins",{scripts:[...paths.keys()],allowRewards:true});
  const service=io.coordination===true?coordination(coin,amount):null;
  check(integer(height)&&Array.isArray(rows)&&rows.length<=512,"wallet inventory");
  const candidates=rows.filter(r=>paths.has(r.script)&&hash(r.txid)&&integer(r.vout)&&r.vout<65536&&
    integer(r.height)&&r.height>0&&height-r.height>=5&&(r.matures===undefined||r.matures<=height)&&
    typeof r.amount==="string"&&/^[1-9][0-9]{0,15}$/.test(r.amount)&&BigInt(r.amount)<=2100000000000000n)
    .sort((x,y)=>Number(BigInt(x.amount)-BigInt(y.amount))||x.txid.localeCompare(y.txid)||x.vout-y.vout);
  check(new Set(candidates.map(r=>r.txid+":"+r.vout)).size===candidates.length,"duplicate wallet output");
  const small=[];
  for(const row of candidates) {
    const input={...row,...paths.get(row.script)};
    if(!quote(amount,BigInt(row.amount),a.feeRate,service,1)) {
      small.push(input);
      continue;
    }
    if(io.available && await io.available(coin,structuredClone(input))!==true)continue;
    return (await deposit(raw,c,io,input)).funding;
  }
  const inputs=[];
  let total=0n;
  while(small.length && inputs.length<32) {
    const input=small.pop();
    if(io.available && await io.available(coin,structuredClone(input))!==true)continue;
    const count=inputs.length+1, next=total+BigInt(input.amount);
    if(quote(amount,next,a.feeRate,service,count))
      return (await deposit(raw,c,io,{inputs:[...inputs,input]})).funding;
    // If the largest remaining output leaves dust, a smaller last input
    // may pay the exact no-change fee without adding another witness.
    const exact=fee(a.feeRate,xmrFundingSize(count,service,false));
    const target=amount+(service?.amount??0n)+exact;
    if(count>1 && next>target && exact<=100000n) {
      for(const last of small) {
        if(total+BigInt(last.amount)!==target)continue;
        if(io.available && await io.available(coin,structuredClone(last))!==true)continue;
        return (await deposit(raw,c,io,{inputs:[...inputs,last]})).funding;
      }
    }
    inputs.push(input);
    total=next;
  }
  const code=total>=amount+(service?.amount??0n)?"XMR_LOCK_BUDGET":"XMR_LOCK_INPUTS";
  throw Object.assign(Error("No suitable confirmed wallet input"),{code});
}

async function history(io,coin,script) {
  const reply=await wallet(io,coin,"swap-history",{script});
  check(!reply.error && Array.isArray(reply.rows)&&reply.rows.length<=128,"history");
  return reply.rows;
}
function locate(rows,ids) {
  const matches=rows.filter(r=>ids.includes(r.txid));
  check(matches.length===1 && integer(matches[0].height) && matches[0].height>0 &&
    matches[0].height<10000000,"missing or ambiguous confirmed transaction");
  return matches[0];
}
async function evidence(io,coin,row,index,prev,parent) {
  const {txid,height:at}=row;
  const snap=await io.native({type:coin.toLowerCase()+"-spend",txid,index,height:at});
  const {n,root}=header(coin,snap);
  check(n.txid===txid && n.index===index && n.coinbase===false &&
    integer(n.parentMtp)&&n.parentMtp>0&&integer(n.tipMtp)&&n.tipMtp>=n.parentMtp &&
    Array.isArray(n.utxo)&&n.utxo.length===2&&n.utxo.every(x=>typeof x==="boolean") &&
    (n.utxo[0]||!n.utxo[1]),"invalid output evidence");
  if(parent) check(parent.tip===n.hash && parent.height===n.height && parent.tipMtp===n.tipMtp &&
    parent.block!==n.block && parent.at<at && parent.parentMtp<=n.parentMtp &&
    !parent.unspent,"inconsistent chain path");
  const proof={coin,raw:n.raw,branch:n.branch,pos:n.pos,at,height:n.height,tip:n.hash,root};
  const result=(parent?verifySpend:verifyInclusion)(coin,prev,proof,n,6);
  const tx=transaction(unhex(n.raw)), out=tx.outputs[index];
  check(result.txid===txid&&result.depth===n.depth && out && n.amount===String(out.amount) &&
    n.script===hex(out.script),"wrong confirmed output");
  return {tx,raw:n.raw,txid,at,depth:n.depth,tip:n.hash,height:n.height,block:n.block,
    observed:snap.observed,parentMtp:n.parentMtp,tipMtp:n.tipMtp,floor:n.floor,
    unspent:n.utxo[0],available:n.utxo[1]};
}
function witness(c,kind,parent,child) {
  const tx=c.t[kind], w=child.tx.inputs[0].witness;
  check(child.txid===tx.id && child.tx.segwit && hex(w.at(-1))===hex(tx.script),"wrong spend witness");
  if(tx.sequence) check(remainingLock(tx.sequence,child.at-parent.at,parent.parentMtp,child.parentMtp)<=0,
    "premature mined spend");
  const digest=spendDigest(c.coin,tx);
  function signature(sig,role) {
    check(sig.at(-1)===(c.coin==="XBT"?33:1) &&
      ec.verify(sig.slice(0,-1),digest,unhex(c.a[role].lockKey,33),
        {prehash:false,lowS:true,format:"der"}),"spend signature");
  }
  if(kind==="swipe") {
    check(w.length===3 && !w[1].length,"swipe branch");
    signature(w[0],"follower");
  } else {
    check(!w[0].length && (kind==="refundSpend"?w.length===5&&hex(w[3])==="01":w.length===4),
      "multisig branch");
    signature(w[1],"leader");
    signature(w[2],"follower");
  }
}
async function trace(c,io) {
  const {coin,t}=c, {lock,refund,claim,refundSpend,swipe}=t;
  const rows=await history(io,coin,lock.script);
  const first=await evidence(io,coin,locate(rows,[lock.txid]),lock.vout,lock);
  let status="lock", last=first;
  if(!first.unspent) {
    const row=locate(rows,[refund.id,claim.id]);
    status=row.txid===refund.id?"refund":"claim";
    last=await evidence(io,coin,row,0,lock,first);
    witness(c,status,first,last);
    if(status==="refund"&&!last.unspent) {
      const script=hex(refund.outputs[0].script);
      const next=locate(await history(io,coin,script),[refundSpend.id,swipe.id]);
      status=next.txid===refundSpend.id?"refundSpend":"swipe";
      const parent=last;
      last=await evidence(io,coin,next,0,{txid:refund.id,vout:0},parent);
      witness(c,status,parent,last);
    }
  }
  fresh(first.observed);
  fresh(last.observed);
  const {txid,depth,at,block,tip,height,unspent,available,floor}=last;
  const remaining=["lock","refund"].includes(status)?
    Math.max(0,remainingLock(t.csv,depth,last.parentMtp,last.tipMtp)):null;
  c.observed=Math.min(first.observed,last.observed);
  c.raw=last.raw;
  return {status,coin,txid,depth,at,block,tip,height,unspent,available,floor,remaining,
    lockTxid:lock.txid,lockDepth:first.depth,observed:c.observed};
}

// Read-only evidence for a legacy pending lock after its funding cutoff.
// Never authorize a late signature, release a reservation or infer finality.
export async function pendingXmrInputs(raw,session,io){
  const c=context(session);
  check(c.role==="leader"&&now()>=session.deadline&&session.stage==="chain lock pending",
    "not an expired funding check");
  const result=await deposit(raw,c,io,session.funding);
  return result.observed;
}

export async function readXmrChain(raw,session,io) {
  const c=context(session);
  await bind(raw,c,io);
  return trace(c,io);
}

function base(c,kind) {
  const {s,a,coin,role}=c;
  return {kind,coin,role,offer:a.offer,bid:a.bid,revision:s.revision,feeRate:a.feeRate,
    destinationHash:a.destination,refundDestination:a.refundDestination??null,
    leader:a.leader.lockKey,follower:a.follower.lockKey,lockSeconds:a.lock,
    send:a.send,receive:a.receive};
}
async function fundingPlan(raw,c,io,kind) {
  const {s,a,amount}=c;
  check(c.role==="leader" && (kind==="contract"||c.payloads.length===1),"funding stage");
  const {funding:f,block,observed}=await deposit(raw,c,io,s.fundingInput??s.funding);
  c.observed=observed;
  const {raw:unsigned,tx,change}=xmrFundingParent(a,f);
  const destination=hex(tx.outputs[0].script);
  const changeScript="0014"+hex(keyScript(unhex(f.changeKey)).slice(3,23));
  check(f.feeScript!==changeScript,"repeated coordinator");
  const txid=transaction(unsigned).id;
  if(kind==="lock")check(c.t.lock.txid===txid && c.t.lock.vout===0,"funding differs from contract");
  return {...base(c,kind),funding:f,block,expectedTxid:txid,destination,amount:String(amount),
    fee:f.fee,change:String(change),changeScript};
}
function spendPlan(c,kind,tx,block,floor) {
  const out=tx.outputs[0],cost=tx.prevAmount-out.amount;
  const size=tx===c.t.refundSpend?82+Math.ceil((153+tx.script.length)/4):
    tx===c.t.swipe?82+Math.ceil((78+tx.script.length)/4):150;
  check(cost>0n && cost<=100000n && cost>=fee(floor,size),"fee below relay floor");
  return {...base(c,kind),block,expectedTxid:tx.id,destination:hex(out.script),
    prevTxid:hex(tx.txid),prevVout:tx.vout,prevAmount:String(tx.prevAmount),
    amount:String(out.amount),fee:String(cost),sequence:tx.sequence};
}
function deadline(c,kind) {
  if(kind==="contract"||kind==="refundReply"||kind==="lock")
    check(now()<c.s.messages[0].sent+600,"bid expired before funding");
  if(c.observed!==undefined)fresh(c.observed);
}
async function prepare(raw,c,kind,io) {
  await bind(raw,c,io,kind==="contract");
  const {role,t,payloads}=c;
  deadline(c,kind);
  if(kind==="contract"||kind==="lock")return fundingPlan(raw,c,io,kind);
  const leader=role==="leader";
  if(kind==="refundReply"||kind==="claimNotice") {
    check(kind==="refundReply"?!leader&&!payloads.length:leader&&payloads.length===1,
      "wrong message stage");
    return spendPlan(c,kind,kind==="refundReply"?t.refund:t.claim,null,0);
  }
  check(payloads.length && ["claim","refund","refundSpend","swipe","release","xmrLock"].includes(kind),
    "unexpected action");
  const state=await trace(c,io);
  const {status,block,remaining,floor}=state;
  check(state.available && status===(["refundSpend","swipe"].includes(kind)?"refund":"lock"),
    "contract output unavailable");
  if(kind==="xmrLock"||kind==="release") {
    check(leader===(kind==="release") && payloads.length===2 &&
      remaining>margin+(leader?0:xmrAllowance)+120,"wrong stage or unsafe lock window");
    for(const tx of [t.refund,t.refundSpend,t.swipe])spendPlan(c,kind,tx,block,floor);
    return spendPlan(c,kind,t.claim,block,floor);
  }
  if(kind==="claim")check(!leader && payloads.length===3 && remaining>margin+120,"claim window");
  if(kind==="refund")check(!remaining,"lock timeout pending");
  if(kind==="refundSpend")check(leader && state.depth>=1 && remaining>0,"leader refund window");
  if(kind==="swipe")check(!leader && !remaining,"swipe timeout pending");
  return spendPlan(c,kind,t[kind],block,floor);
}

// JSON-safe review. xmrLock is a read-only check of the UTXO side before
// funding XMR. release still requires the caller to verify the XMR payment.
export async function planXmrChain(raw,session,kind,io) {
  const c=context(session);
  const plan=await prepare(raw,c,kind,io);
  deadline(c,kind);
  return plan;
}
async function current(c,kind,recheck,phase) {
  check(typeof recheck==="function" &&
    await recheck(c.s.revision,c.a.bid,kind,phase)===true,"approval or revision changed");
  deadline(c,kind);
}

async function sign(raw,c,plan,keys) {
  const {kind,funding:f,expectedTxid}=plan;
  const {a,coin,payloads}=c;
  if(kind==="contract") {
    const contract=createXmrContract(a,f,keys);
    const t=await inspectXmrUtxo({...a,contract});
    check(t.lock.txid===expectedTxid,"constructed lock differs");
    return {contract,funding:f,refundDestination:a.refundDestination};
  }
  if(kind==="refundReply")return {payload:await xmrRefundReply(a,keys)};
  if(kind==="claimNotice")return {payload:await xmrClaimNotice(a,payloads,keys)};
  if(kind==="release")return {payload:await xmrRelease(a,payloads,keys)};
  const inputs=kind==="lock"?xmrFundingInputs(f):null;
  const signed=kind==="lock"?
    await signXmrLock(a,payloads,f,{...keys,withFundingKey:(i,fn)=>{
      const {branch,index}=inputs[i];
      return withAddressKey(raw,coin,branch,index,fn);
    }}):
    await xmrSpend(a,payloads,kind,keys);
  check(signed.txid===expectedTxid&&transaction(unhex(signed.raw)).id===expectedTxid,"signed txid");
  return signed;
}
// On an automatic first funding attempt the user already approved the
// exact inputs, fee and terms. Build one verified plan immediately before
// signing and require the caller to match it to that approval. The worker
// independently rebuilds the plan again after the encrypted backup.
export async function prepareXmrFunding(raw,session,io,approve){
  const c=context(session);
  const plan=await prepare(raw,c,"lock",io);
  const guard=await approve(structuredClone(plan));
  await current(c,"lock",guard,"sign");
  const signed=await usingKeys(raw,c,keys=>sign(raw,c,plan,keys));
  await current(c,"lock",guard,"after");
  return {plan,signed};
}

export async function signXmrChain(raw,session,review,io,recheck) {
  const c=context(session), approved=structuredClone(review), {kind}=approved;
  check(kind!=="xmrLock","XMR lock is read only");
  await current(c,kind,recheck,"before");
  const plan=await prepare(raw,c,kind,io);
  check(JSON.stringify(plan)===JSON.stringify(approved),"review changed");
  await current(c,kind,recheck,"sign");
  const result=await usingKeys(raw,c,keys=>sign(raw,c,plan,keys));
  await current(c,kind,recheck,"after");
  return result;
}

// Return the other party's 32-byte big-endian scalar for withJointWallet.
// Always wipe the result in the caller's finally block.
export async function recoverXmrChainShare(raw,session,kind,io,recheck) {
  const c=context(session);
  check(kind===(c.role==="leader"?"claim":"refundSpend"),"wrong recovery role");
  await current(c,kind,recheck,"before");
  await bind(raw,c,io);
  const state=await trace(c,io);
  check(state.status===kind,"no confirmed share disclosure");
  await current(c,kind,recheck,"recover");
  const share=await recoverXmrShare(c.a,c.payloads,kind,c.raw);
  try {
    await current(c,kind,recheck,"after");
    return share;
  } catch(error) {
    share.fill(0);
    throw error;
  }
}
