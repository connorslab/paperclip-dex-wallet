// One toolbar decision, separate authenticated BasicSwap journals.
// No credentials or authorization data are sent to the DEX page.
import {storage,sessionRaw,watch} from "./vault.mjs";
import {addresses} from "./receive.mjs";
import {operatorSession} from "./recovery.mjs";
import {openBidDraft,retryableBid} from "./operator-peer.mjs";
import {reviewMarket} from "./trusted-input.mjs";
import {lockQuote,approveSwap,fundingConsent} from "./operator-auto.mjs";
import {reviewMoneroEntry,openMoneroDraft} from "./operator-xmr-entry.mjs";
import {xmrAnchor,unlockedMoneroBalance} from "./operator-xmr-wallet.mjs";
import {quoteMonero,approveMonero,moneroFundingConsent} from "./operator-xmr-auto.mjs";
import {withSwapLock} from "./operator-poll.mjs";
import {fundingQuote} from "./operator-evm.mjs";
import {fundingStillFits} from "./operator-evm-gas.mjs";
import {compatible} from "./operator-capability.mjs";
import {checkListing} from "./listing.mjs";
import {depositKey} from "./settlement-deposit.mjs";
import {feePreview} from "./operator-fees.mjs";
import {fundingPool} from "./operator-settle.mjs";
import {fitXmrBuy} from "./operator-xmr-chain.mjs";

const check=(ok,reason="changed")=>{if(!ok)throw Error(reason)};
const evm=c=>c==="ETH"||c==="USDC";
const session=()=>chrome.storage.session;
const active=s=>s.swapUnlock&&s.viewUntil>Date.now()&&String(s.swapUnlock.iv);
const native=m=>globalThis.paperclip.dispatch(m);
const outpoints=input=>input?(input.inputs??[input]).map(r=>r.txid+":"+r.vout):[];
const points=q=>q.outpoints??outpoints(q.chain?.input);
// Active Monero grants pin the selected UTXOs in chain.input. Other
// grants store their outpoints directly. Reserve both before each phase.
export function reservedInputs(grants={},last){
  const used=new Set();
  const now=Date.now();
  for(const [id,grant] of Object.entries(grants))if(grant.until>now){
    const check=last?.activity?.[id],unused=check?.unused,q=grant.chain;
    if(last?.complete===true&&last.locked===false&&check?.verified===true&&unused&&
       grant.id===id&&grant.mode==="completion"&&!grant.outpoints&&q?.role==="leader"&&
       q.get==="XMR"&&q.pay===unused.pay&&q.bid===unused.bid&&q.offer===unused.offer&&
       grant.until===unused.until&&Number.isSafeInteger(unused.at)&&
       unused.at<=now&&now-unused.at<300000&&same(points(grant),unused.points))continue;
    for(const id of points(grant))used.add(id);
  }
  return used;
}
async function currentReservations(){
  const {lockGrants,lastSwapCheck}=await session().get(["lockGrants","lastSwapCheck"]);
  return reservedInputs(lockGrants,lastSwapCheck);
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const unit=10000000000n;
let prepared;

export function reserve(points,used){
  for(const id of points){
    check(/^[a-f0-9]{64}:\d+$/.test(id)&&!used.has(id),"inputs");
    used.add(id);
  }
}

export function totals(legs){
  let debit=0n,receive=0n,charge=0n,claim=0n,gas=0n;
  const pay=legs[0].row.pay,get=legs[0].row.asset;
  const factor=evm(pay)?unit:1n;
  const ids=new Set(),used=new Set();
  for(const {row:r,q} of legs){
    check(!ids.has(r.offer)&&r.pay===pay&&r.asset===get&&r.stage==="draft"&&!r.route&&r.approvals);
    ids.add(r.offer);
    reserve(points(q),used);
    const fee=feePreview(pay,r.send).amount;
    const max=pay==="XMR"?q.xmrRequired:q.chain?.total??q.total;
    check(BigInt(max)>=(BigInt(r.send)+fee)*factor);
    if(pay==="XMR")check(q.xmrShortfall==="0");
    else check(BigInt(q.chain?.charge??q.charge)===fee*factor);
    debit+=BigInt(max);charge+=fee*factor;receive+=BigInt(r.receive);
    claim+=BigInt(get==="XMR"?q.xmrFee:q.payoutLimit??q.chain?.payoutLimit??0);
    if(evm(get))gas+=BigInt(q.chain?.required??q.gasLimit??0);
  }
  if(pay==="XMR")check(legs.every(l=>BigInt(l.q.xmrAvailable)>=debit),"balance");
  return {pay,get,receive:String(receive),debit:String(debit),charge:String(charge),
    fees:String(debit-charge-legs.reduce((s,l)=>s+BigInt(l.row.send)*factor,0n)),
    claim:String(claim),gas:String(gas)};
}

async function review(pending,events){
  const legs=[];
  for(const l of pending.legs){
    const o=l.offer,event=events[o.id];
    const request={...l,expires:pending.expires};
    if(pending.recipient)request.recipient={...pending.recipient,id:o.id};
    const xmr=[o.pay,o.get].includes("XMR");
    const result=xmr?await reviewMoneroEntry(request,event):await reviewMarket(request,event);
    check(result.fill&&!result.reason&&!result.needsAccount&&result.fill.receive===l.requested,"offer");
    if(!xmr)check(await compatible(o,event,result.maker,Math.floor(Date.now()/1000),true,l.requested),"offer");
    legs.push({request,event,xmr,fill:result.fill,feeRate:result.feeRate});
  }
  return legs;
}
async function prepare(raw,account,state,live){
  const {pending,peerEvents}=state;
  const {pay,get}=pending.offer;
  let verified=await review(pending,peerEvents);
  check(live());
  const ready=await native({type:"wallet-readiness",pay,get});
  check(ready?.ready,"setup");
  const selected=new Set(),legs=[],batch=new Map();
  let groups,pool,original;
  if(get==="XMR"&&["XBT","BTC","LTC"].includes(pay)&&verified.length>1){
    const reserved=await currentReservations();
    pool=await fundingPool(pay,account,reserved);
    check(live());
    const fit=fitXmrBuy(pay,verified,pool);
    groups=fit.groups;
    if(fit.requests){
      original=fit.original;
      const legs=fit.requests.map(({id,requested})=>({
        offer:pending.legs.find(l=>l.offer.id===id).offer,requested
      }));
      verified=await review({...pending,legs},peerEvents);
      check(live());
    }
  }
  let firstHeight;
  for(const {request,event,xmr,fill} of verified){
    const id=fill.id;
    const leg=await withSwapLock(id,async()=>{
      check(live());
      const s=await operatorSession(raw,id);
      check(!s||retryableBid(s)||s.stage==="draft"&&!s.historyOnly&&!s.route&&!s.resumeApproval&&!s.transferPending&&!s.imported,"existing");
      let row;
      if(!xmr)row=await openBidDraft(raw,request,event,fill);
      else{
        // New legs can scan from the same verified height. Saved drafts keep
        // their original anchor. Never accept a height from the site.
        if(!s)firstHeight??=await xmrAnchor();
        check(live());
        const draft=openMoneroDraft(raw,request,event,live,firstHeight);
        if(!s&&pay==="XMR"&&!legs.length){
          // Run the wallet worker alongside the first proof. Join both before
          // releasing the offer lock or clearing raw. quoteMonero still enforces
          // the account, daemon, 10-second freshness and per-leg funding checks.
          const [opened,balance]=await Promise.allSettled([draft,unlockedMoneroBalance(raw,account)]);
          if(opened.status==="rejected")throw opened.reason;
          if(balance.status==="rejected")throw balance.reason;
          row=opened.value;
        }else row=await draft;
      }
      check(row?.approvals&&row.stage==="draft"&&!row.route&&!row.autoId&&!row.historyOnly&&
        row.send===fill.send&&row.receive===fill.receive&&row.asset===get&&row.pay===pay&&
        row.offer===id&&(!request.recipient||row.settlementAccount?.external===request.recipient.address),"existing");
      check(live());
      // A retry may just have retired the previous bid's reservation.
      const used=await currentReservations();
      reserve(selected,used);
      if(groups){
        const wanted=new Set(groups[legs.length]);
        for(const r of pool.free){
          const key=r.txid+":"+r.vout;
          if(!wanted.has(key))used.add(key);
        }
      }
      const excluded=[...used];
      let q,deposit;
      if(evm(pay)&&!xmr){
        const journal=await operatorSession(raw,id);
        deposit=await fundingQuote(raw,journal);
        check(!deposit.unsettled&&deposit.available===0n&&deposit.shortfall===deposit.required,"deposit");
        q=await fundingConsent(journal,row,deposit);
      }else if(xmr){
        q=await quoteMonero(raw,row,account,undefined,used);
        check(!q.chain.returnOnly,"deposit");
        if(row.settlementAccount){
          check(!q.chain.unsettled&&q.chain.available==="0"&&q.chain.shortfall===q.chain.required,"deposit");
          deposit=q.chain;
        }
      }else q=await lockQuote(raw,row,account,undefined,undefined,used,batch);
      if(!evm(pay)&&pay!=="XMR")check(points(q).length,"inputs");
      if(groups)check(same(points(q),groups[legs.length]),"inputs");
      reserve(points(q),used);
      for(const id of points(q))selected.add(id);
      return {row,q,deposit,excluded};
    });
    check(leg&&live());legs.push(leg);
  }
  return {legs,original};
}

async function externalFunding(raw,legs,live,expires){
  const calls=[];
  const from=legs[0].row.settlementAccount.external;
  const login=active(await session().get(["swapUnlock","viewUntil"]));
  check(login);
  for(const {row,q,deposit} of legs){
    const s=await operatorSession(raw,row.offer);
    check(live()&&s.stage==="draft"&&s.revision===row.revision&&
      s.settlementAccount.address===deposit.address&&s.settlementAccount.external===from);
    let consent=q;
    if(row.monero){
      consent=await moneroFundingConsent(raw,row,q,login);
    }else{
      const fresh=await fundingQuote(raw,s);
      check(fundingStillFits(deposit,fresh)&&same(q,await fundingConsent(s,row,deposit)));
    }
    const key=depositKey(deposit);
    calls.push({to:deposit.address,key,value:String(deposit.shortfall),consent});
  }
  const {deposit}=legs[0];
  check(live()&&legs.every(l=>l.deposit.chain===deposit.chain));
  return globalThis.requestSmartFunding({calls,from,chain:deposit.chain,expires});
}

// Session storage can reorder fields and omit undefined optional fields.
// Compare the complete flat quote, allowing only the finalized balance to change.
export function sameFundedQuote(fresh,approved){
  if(fresh.shortfall!=="0"||BigInt(fresh.available)<BigInt(approved.required))return false;
  const expected={...approved,available:fresh.available,shortfall:"0"};
  const keys=new Set([...Object.keys(fresh),...Object.keys(expected)]);
  for(const key of keys)if(fresh[key]!==expected[key])return false;
  return true;
}

// Only the finalized balance may change. Never raise an approved gas
// ceiling, substitute another account, or re-submit the batch deposit.
export async function approveFundedMonero(raw,row,consent,live){
  const approved=consent.quote;
  const fresh=await quoteMonero(raw,row,null,approved.chain);
  check(live()&&consent.until>Date.now()&&approved.id===fresh.id&&fresh.id===consent.id&&
    fresh.xmrFee===approved.xmrFee&&fresh.xmrRequired===approved.xmrRequired&&
    sameFundedQuote(fresh.chain,approved.chain));
  await approveMonero(raw,row,null,fresh,()=>live()&&consent.until>Date.now());
}

async function execute(raw,account,plan,live){
  const {legs,expires}=plan;
  check(live()&&same(totals(legs),plan.total));
  const used=await currentReservations();
  for(const l of legs)reserve(points(l.q),used);
  // Check the entire set before any leg is handed to the existing approver.
  for(const {row} of legs){
    const s=await operatorSession(raw,row.offer);
    check(live()&&s.stage==="draft"&&!s.route&&s.revision===row.revision);
    await checkListing(s,native);
  }
  if(legs[0].deposit)return {result:await externalFunding(raw,legs,live,expires)};
  const batch=new Map();
  const results=await Promise.allSettled(legs.map(({row,q,excluded})=>
    withSwapLock(row.offer,async()=>{
      check(live());
      if(row.monero)await approveMonero(raw,row,account,q,live,new Set(excluded));
      else await approveSwap(raw,row,account,q,live,expires,new Set(excluded),batch);
      return true;
    })));
  return {result:"processed",count:results.filter(r=>r.status==="fulfilled"&&r.value).length};
}

export async function smartAction(message){
  const state=await session().get(["pending","peerEvents","viewUntil","swapUnlock"]);
  const login=active(state),p=state.pending;
  check(login&&p?.legs&&p.expires===message.review&&p.expires>Date.now());
  let cancelled=false,raw;
  function monitor(changes,area){
    if(area==="session"&&(changes.swapUnlock||changes.viewUntil&&!(changes.viewUntil.newValue>Date.now())))cancelled=true;
  }
  chrome.storage.onChanged.addListener(monitor);
  try{
    const live=()=>!cancelled&&Date.now()<state.viewUntil&&Date.now()<p.expires&&p.legs.every(l=>l.offer.expires-Math.floor(Date.now()/1000)>=120);
    check(live());
    const plan=prepared;
    prepared=undefined;
    if(message.action==="approve")check(plan&&message.token===plan.token&&plan.login===login&&same(plan.pending,p)&&plan.expires>Date.now());
    raw=await sessionRaw(await storage());
    const account=await watch(raw);
    account.keys=await addresses(raw);
    if(message.action==="approve"){
      const valid=()=>live()&&Date.now()<plan.expires;
      check(valid());
      return await execute(raw,account,plan,valid);
    }
    check(message.action==="quote");
    const {legs,original}=await prepare(raw,account,state,live);
    const expires=Math.min(p.expires,state.viewUntil,Date.now()+60000,
      ...p.legs.map(l=>(l.offer.expires-119)*1000),
      ...legs.map(l=>Math.min(l.q.until,l.row.expires*1000)));
    const total=totals(legs),token=crypto.randomUUID();
    if(original)check(BigInt(total.debit)-BigInt(total.fees)<=BigInt(original.budget)&&
      BigInt(total.receive)<=BigInt(original.receive));
    check(live()&&expires>Date.now()+3000&&same((await session().get("pending")).pending,p));
    prepared={pending:p,login,expires,legs,total,token};
    return {result:"quote",total,expires,token,original,external:!!legs[0].deposit,
      rows:legs.map(({row,deposit})=>({send:row.send,receive:row.receive,offer:row.offer,
        to:row.settlementAccount?.address,deposit:deposit?String(deposit.shortfall):undefined}))};
  }finally{chrome.storage.onChanged.removeListener(monitor);raw?.fill(0)}
}
