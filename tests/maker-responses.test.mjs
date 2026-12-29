import test from "node:test";
import assert from "node:assert/strict";
import {sample,due,observe,finishResponses,outcomes,preference,rankOffers,unanswered} from "../extension/maker-responses.mjs";
import {localResponses} from "../extension/recovery.mjs";
import {secp256k1 as ec} from "../extension/crypto-lib.js";
import {hex} from "../extension/transaction.mjs";
import {sealMessage} from "../extension/relay.mjs";
import {usingKeys} from "../extension/operator-peer.mjs";
import ads from "./xmr-lock-ads.json" with {type:"json"};

const start=1700000000,expires=start+600;
const offer="ab".repeat(28),maker="02"+"11".repeat(32);
const bid=start.toString(16).padStart(16,"0")+"ba".repeat(20);
const row={offer,bid,expires,stage:"awaiting maker",autoId:"grant",route:"nostr-peer",receipt:"Relay acknowledged"};

test("only continuous, complete coverage qualifies for a final read",()=>{
  let last;
  for(let t=30;t<600;t+=30)last=sample(row,last,true,start+t);
  assert.ok(due(row,last,expires+10));
  assert.ok(!due(row,last,expires-1));
  assert.ok(!due(row,last,expires+61));
  assert.ok(!due(row,undefined,expires));
  for(const changed of [{historyOnly:true},{returnOnly:true},{stage:"refund reply"},{stage:"recovered"},
    {receipt:"Delivery uncertain"},{route:"private-peer"},{noticePending:true}]){
    assert.equal(sample({...row,...changed},last,true,start+580),null);
    assert.ok(!due({...row,...changed},last,expires+1));
  }
  assert.equal(sample(row,last,false,start+580),null);
  assert.equal(sample(row,undefined,true,start+91),null);
  assert.equal(sample(row,false,true,start+50),null);
  assert.equal(sample(row,{...last,at:start+400},true,start+580),null);
  assert.equal(sample({...row,autoId:"new"},last,true,start+580),null);
  assert.equal(sample(row,last,true,start+560),null);
  assert.equal(sample({...row,expires:expires+1},undefined,true,start+40),null);
});

test("expiry rejects revoked grants, failed checks, missed alarms and polls crossing the deadline",async t=>{
  let now=start+25;
  t.mock.method(Date,"now",()=>now*1000);
  const old=globalThis.paperclip,requests=[];
  t.after(()=>{globalThis.paperclip=old});
  globalThis.paperclip={dispatch:async m=>{requests.push(m);return {complete:false}}};
  let prior={},broken={};
  for(;now<expires;now+=30){
    const next={},gap={};
    observe(row,prior,next,true);
    observe(row,broken,gap,now!==start+235);
    prior=next;broken=gap;
  }
  const grant={mode:"completion",until:(expires+90)*1000,id:row.autoId};
  const end=(samples=prior,g=grant,cutoff=now,live=true)=>
    finishResponses(null,[row],samples,{grant:g},cutoff,()=>live);
  await end(broken);
  await end({});
  await end(prior,null);
  await end(prior,{...grant,fundingStarted:true});
  await end(prior,{...grant,id:"replacement"});
  await end(prior,grant,expires-1);
  await end(prior,grant,now,false);
  assert.deepEqual(requests,[]);
  await end();
  assert.deepEqual(requests,[{type:"nostr-peer",since:start-60}]);
  now+=100;
  await end();
  assert.equal(requests.length,1);
});

test("the last relay read must include the original bid and no signed maker response",async()=>{
  const raw=crypto.getRandomValues(new Uint8Array(16));
  const sender=ec.utils.randomSecretKey(), s={...row,nonce:"34".repeat(32),deadline:expires,
    bidAckAt:start+15,approved:{expires:expires+1,maker:hex(ec.getPublicKey(sender))},outbox:{id:"sent"}};
  const feed={events:[{id:"sent"}],complete:true};
  const eligible=(patch={},f=feed,t=expires+1)=>unanswered(raw,{...s,...patch},f,t);
  assert.equal(await eligible(),true);
  for(const patch of [{bidAckAt:undefined},{bidAckAt:start+61},{receipt:"Delivery uncertain"},
    {approved:{...s.approved,expires:expires-1}},{fragments:[{}]},{imported:true},
    {acceptedAt:start+300},{historyOnly:true},{stage:"draft"}])
    assert.equal(await eligible(patch),false);
  assert.equal(await eligible({}, {...feed,complete:false}),false);
  assert.equal(await eligible({}, {...feed,events:[]}),false);
  assert.equal(await eligible({},feed,expires-1),false);
  assert.equal(await eligible({},feed,expires+91),false);
  const variant={xmrVersion:1,initialEvent:"sent",outbox:[]};
  assert.equal(await eligible(variant),true);
  const {event}=await usingKeys(raw,s,k=>sealMessage(sender,ec.getPublicKey(k.identity),"080a1c"+bid,expires-1));
  feed.events.push(event);
  assert.equal(await eligible(),false);
  assert.equal(await eligible(variant),false);
});

test("single offer, repeated maker, time limits and overlapping Smart Buy legs",()=>{
  const now=expires,first={bid,offer,maker,at:now},other="cd".repeat(28);
  const add=(list,item)=>outcomes(list,[item],now);
  let entries=add([],first);
  assert.equal(add(entries,first).length,1);
  assert.equal(preference(entries,offer,maker,now),2);
  assert.equal(preference(entries,other,maker,now),0);
  assert.equal(preference(entries,offer,maker,now+3600),0);
  assert.equal(preference(add(entries,{...first,bid:"2",at:now-599}),other,maker,now),0);
  entries=add(entries,{...first,bid:"2",at:now-600});
  assert.equal(preference(entries,other,maker,now),1);
  assert.equal(preference(entries,other,maker,now+86400),0);
  entries=add(entries,{...first,bid:"3",at:now-1200});
  assert.equal(preference(entries,other,maker,now),2);
  assert.equal(preference(entries,other,"different",now),0);
  assert.equal(preference(entries,other,maker,now+259200),0);
  assert.equal(preference(entries,offer,maker,now-1201),0);
  assert.equal(outcomes(entries,[],now+7*86400).length,0);
  assert.equal(outcomes([],Array.from({length:140},(_,i)=>({...first,bid:String(i)})),now).length,128);
});

test("wallet-bound cache stores ciphertext and returns only verified offer offsets",async t=>{
  const data={},raw=crypto.getRandomValues(new Uint8Array(16));
  const old=globalThis.chrome;
  t.after(()=>{globalThis.chrome=old});
  globalThis.chrome={storage:{local:{get:async()=>data,set:async obj=>Object.assign(data,obj),remove:async k=>delete data[k]}}};
  const [offer,event]=ads[0],now=event.created_at;
  t.mock.method(Date,"now",()=>now*1000);
  const {verifyOfferEvent}=await import("../extension/peer.mjs");
  const maker=await verifyOfferEvent(offer,event,now);
  const misses=[{offer:offer.id,bid,maker,at:now}];
  await localResponses(raw,misses);
  for(const secret of [offer.id,bid,maker])assert.ok(!JSON.stringify(data).includes(secret));
  assert.deepEqual(await localResponses(raw),misses);
  await assert.rejects(localResponses(crypto.getRandomValues(new Uint8Array(16))));
  assert.deepEqual(await rankOffers(raw,[{offer:{...offer,send:"1"},event},{offer,event},
    {offer,event:{...event,sig:"00".repeat(64)}}]),{skip:[1],preferLast:[]});
  await localResponses(raw,[]);
  assert.deepEqual(await localResponses(raw),[]);
});
