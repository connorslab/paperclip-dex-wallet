// Only the local Smart Buy quote uses these observations. No grant, signing
// decision, transaction, or offer validity depends on the cache.
import {sha256} from "./crypto-lib.js";
import {hex,unhex} from "./transaction.mjs";
import {localResponses,operatorSession,updateResponses} from "./recovery.mjs";
import {openEvent} from "./envelope.mjs";
import {usingKeys} from "./operator-peer.mjs";
import {verifyOfferEvent} from "./peer.mjs";

const hour=3600,day=24*hour;
const tag=row=>hex(sha256(unhex(row.bid,28)));
const waiting=r=>r.stage==="awaiting maker"&&r.route==="nostr-peer"&&!r.historyOnly&&
  r.receipt==="Relay acknowledged"&&!r.noticePending&&!r.returnOnly&&
  Number.isSafeInteger(r.expires)&&typeof r.bid==="string"&&/^[0-9a-f]{56}$/.test(r.bid);
const recent=(entries,now)=>entries.filter(e=>e.at<=now&&now-e.at<7*day);

// The watcher normally polls every 30 seconds. Never infer connectivity
// from the expiry alone, a successful balance refresh, or a partial feed.
export function sample(row,previous,healthy,now){
  const start=row.expires-600;
  if(!waiting(row)||!row.autoId||!healthy||now<start||now>=row.expires||
     parseInt(row.bid.slice(0,16),16)!==start)return null;
  if(previous===false)return null;
  if(!previous)return now-start<=90?{at:now,start,grant:row.autoId}:null;
  if(previous.grant!==row.autoId||previous.start!==start||previous.at>now||now-previous.at>90)return null;
  return {...previous,at:now};
}

export function due(row,previous,now){
  return waiting(row)&&previous?.start===row.expires-600&&previous.at<row.expires&&
    now>=row.expires&&now-previous.at<=90;
}

// A post-deadline replay is read-only. Even a fragment or an unusable
// reply from this signer is enough to withhold a negative observation.
export async function unanswered(raw,s,feed,now){
  if(feed?.complete!==true||!Array.isArray(feed.events)||feed.events.length>256||s.stage!=="awaiting maker"||
    s.route!=="nostr-peer"||s.imported||s.historyOnly||s.acceptedAt||s.fragments?.length||
    !Number.isSafeInteger(s.approved.expires)||s.approved.expires<s.deadline||
    s.receipt!=="Relay acknowledged"||!Number.isSafeInteger(s.bidAckAt)||
    s.bidAckAt<s.deadline-600||s.bidAckAt>s.deadline-540||now<s.deadline||now-s.deadline>90)return false;
  const id=s.xmrVersion===1?s.initialEvent:s.outbox?.id;
  if(!id||!feed.events.some(e=>e.id===id))return false;
  return usingKeys(raw,s,async keys=>{
    for(const e of feed.events){
      let m;
      try{m=await openEvent(e,keys.identity,now)}catch{continue}
      if(m.signer===s.approved.maker)return false;
    }
    return true;
  });
}

export function outcomes(entries,misses,now){
  const items=recent(entries,now);
  for(const item of misses){
    if(!items.some(e=>e.bid===item.bid))items.push(item);
  }
  return items.sort((a,b)=>a.at-b.at).slice(-128);
}

// Reuse the existing tick's authenticated journal rows. Only expired bids
// with continuous coverage need a final read, shared across simultaneous legs.
export async function finishResponses(raw,rows,prior,grants,cutoff,live){
  const now=Math.floor(Date.now()/1000);
  // A tick that started before expiry might have failed its last read.
  // Never turn that failure into a miss by reusing the previous sample.
  const ended=rows.filter(r=>{
    if(!waiting(r)||r.expires>cutoff||now-r.expires>90)return false;
    const last=prior?.[tag(r)],grant=grants?.[last?.grant];
    return grant?.mode==="completion"&&grant.until>r.expires*1000&&!grant.fundingStarted&&!grant.wire&&
      (grant.id===undefined||grant.id===last.grant)&&due(r,last,now);
  });
  if(!ended.length||!live())return;
  const misses=[],since=Math.min(...ended.map(r=>r.expires))-660;
  const feed=await globalThis.paperclip.dispatch({type:"nostr-peer",since});
  if(feed?.complete!==true)return;
  for(const row of ended){
    if(!live())return;
    const s=await operatorSession(raw,row.offer);
    if(!s||s.revision!==row.revision||s.deadline!==row.expires||
      (s.approved.bid??s.messages[1].id)!==row.bid)continue;
    if(await unanswered(raw,s,feed,Math.floor(Date.now()/1000)))
      misses.push({offer:row.offer,bid:row.bid,maker:s.approved.maker,at:row.expires});
  }
  if(misses.length)await updateResponses(raw,entries=>live()?outcomes(entries,misses,now):entries);
}

export function observe(row,prior,next,healthy){
  if(!waiting(row)||!row.autoId)return;
  const id=tag(row);
  next[id]=sample(row,prior?.[id],healthy,Math.floor(Date.now()/1000))??false;
}

// One missed offer rests for an hour. Repeated misses count only when the
// exact authenticated signing key is reused, never a nickname or relay key.
export function preference(entries,id,maker,now){
  const same=recent(entries,now).filter(e=>e.maker===maker);
  if(!same.length)return 0;
  // Parallel legs from one Smart Buy count as a single missed window.
  same.sort((a,b)=>b.at-a.at);
  let count=0,last=Infinity;
  for(const e of same)if(last-e.at>=600){count++;last=e.at}
  const age=now-same[0].at;
  if(same.some(e=>e.offer===id&&now-e.at<hour)||count>=3&&age<3*day)return 2;
  return count>=2&&age<day?1:0;
}

export async function rankOffers(raw,offers){
  const now=Math.floor(Date.now()/1000),entries=recent(await localResponses(raw),now);
  const skip=[],preferLast=[];
  if(!entries.length)return {skip,preferLast};
  const repeated=entries.some(e=>preference(entries,"",e.maker,now)>0);
  for(const [i,{offer,event}] of offers.entries()){
    if(!repeated&&!entries.some(e=>e.offer===offer.id))continue;
    try{
      const maker=await verifyOfferEvent(offer,event,now);
      const rank=preference(entries,offer.id,maker,now);
      if(rank===2)skip.push(i);
      if(rank===1)preferLast.push(i);
    }catch{} // A malformed ad cannot associate an offer with another signer.
  }
  return {skip,preferLast};
}
