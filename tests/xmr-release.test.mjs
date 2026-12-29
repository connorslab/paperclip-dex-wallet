import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {secp256k1 as ec,sha256} from "../extension/crypto-lib.js";
import {hex,unhex} from "../extension/transaction.mjs";
import {encode,decode} from "../extension/peer.mjs";
import {encrypt,verifyEncrypted} from "../extension/adaptor.mjs";
import {sealMoneroMessage,seconds} from "../extension/relay.mjs";
import {nostr} from "../extension/browser-relays/relay.mjs";
import {walletScript,deriveOperatorKeys} from "../extension/engine.mjs";
import {fingerprint} from "../extension/vault.mjs";

// Keep the real wire format, peer identities, signature checks and grant
// comparison. Substitute an in-memory journal and isolated chain fixtures.
const fixtures={
  "./recovery.mjs":"export const operatorSession=(...args)=>fixture.journal(...args);",
  "./operator-xmr-utxo.mjs":`export const xmrUtxoRate=()=>2000,
    openXmrUtxo=s=>fixture.contract(s);`,
  "./operator-xmr-chain.mjs":`export const readXmrChain=()=>fixture.chain(),
    planXmrChain=async(_raw,_s,kind)=>{throw Error("plan "+kind)};`
};
const hooks=registerHooks({resolve(name,ctx,next){
  if(Object.hasOwn(fixtures,name)&&/\/operator-xmr(-steps)?\.mjs$/.test(ctx.parentURL)){
    const src='export * from "' +new URL(name,ctx.parentURL).href+'";'+fixtures[name];
    return {url:"data:text/javascript,"+encodeURIComponent(src),shortCircuit:true};
  }
  return next(name,ctx);
}});
const {advanceXmrChain,quoteXmrChain}=await import("../extension/operator-xmr-steps.mjs");
const {receiveMoneroNotice}=await import("../extension/operator-xmr.mjs");
hooks.deregister();

const bytes=(n,k=32)=>new Uint8Array(k).fill(n);
const maker=bytes(3),raw=bytes(7),offer=hex(bytes(2,28)),bid=hex(bytes(4,28)),nonce=hex(bytes(8));
const identity=(await deriveOperatorKeys(raw,nonce,offer)).identity;
const recipient=ec.getPublicKey(identity),point=ec.getPublicKey(bytes(5)),digest=bytes(6);
const signature=await encrypt(maker,point,digest);
const payload=encode(10,unhex(bid),signature);
const event=async (body=payload,key=maker,signed=true)=>
  (await sealMoneroMessage(key,recipient,body,seconds()-30,signed)).event;

async function swap(t,coin="XBT"){
  const lock=hex(bytes(9)),txid=hex(bytes(10)),taker=hex(recipient);
  let saved={network:"main-v1-2",xmrVersion:1,offer,nonce,local:taker,pending:false,
    approved:{maker:hex(ec.getPublicKey(maker)),taker,offer,bid,kind:5,protocol:9,bidProtocol:9,
      pay:"XMR",get:coin,send:"100000000000",receive:"200000",minimum:"200000",unit:2,
      variable:false,flexible:false,lock:28800,destination:(await walletScript(raw,coin)).slice(4)},
    stage:"monero lock submitted",xmrTxid:txid,payment:{txid},messages:[{id:bid,sent:seconds()-7000}],
    outbox:[],route:"nostr-peer",settlement:[{payload:"08"},{payload:"09"}],
    lock,lockDepth:6,offerRow:{payload:"01"},acceptedAt:seconds()-6990,firstHeight:1,revision:7};
  saved.deadline=saved.messages[0].sent+600;
  globalThis.chrome={storage:{local:{get:async()=>({servers:{[coin]:"test"}})}}};
  const io=globalThis.fixture={
    journal:async(_,id,next)=>{
      assert.equal(id,offer);
      if(next){
        assert.equal(next.revision,saved.revision);
        next.revision++;
        saved=structuredClone(next);
      }
      return structuredClone(saved);
    },
    contract:async s=>{
      const payloads=s.settlement.map(m=>m.payload);
      if(payloads.length===3){
        const [,id,sig]=decode(payloads[2],10);
        assert.equal(hex(id),bid);
        await verifyEncrypted(ec.getPublicKey(maker),point,digest,sig);
      }
      return {plan:{next:payloads.length===2?10:null,lock:{txid:lock,script:"00"}},payloads};
    },
    chain:async()=>({status:"lock",lockTxid:lock,remaining:0,available:true}),
    history:()=>{throw Error("Electrum offline")},
    events:[],reads:0
  };
  globalThis.paperclip={dispatch:async req=>{
    if(req.type==="nostr-peer"&&req.release===true&&!req.event){
      io.reads++;
      return {events:io.events};
    }
    if(req.op==="swap-history")return io.history(lock);
    throw Error("Unexpected dispatch");
  }};
  t.after(()=>{delete globalThis.chrome;delete globalThis.paperclip;delete globalThis.fixture});
  const chain=await quoteXmrChain(raw,saved,{fingerprint:await fingerprint(raw)});
  const grant={chain,xmrFee:"1000000"};
  io.advance=()=>advanceXmrChain(raw,saved,grant,()=>true);
  io.saved=()=>structuredClone(saved);
  return io;
}

for(const coin of ["BTC","LTC","XBT"])test(coin+" release retries while Electrum is down and survives a maker resend",async t=>{
  const io=await swap(t,coin);
  await assert.rejects(io.advance(),/Electrum offline/);
  io.events=[await event(payload,bytes(12)),await event(payload,maker,false),
    await event(encode(10,bytes(11,28),signature))];
  await assert.rejects(io.advance(),/Electrum offline/);
  assert.equal(io.saved().settlement.length,2);
  io.events=[await event(),await event()];
  assert.notEqual(io.events[0].id,io.events[1].id);
  const result=await io.advance();
  assert.equal(result.settlement[2].payload,payload);
  assert.equal(io.saved().revision,8);
  assert.equal(io.saved().stage,"monero lock submitted");
  // A release cannot substitute for fresh chain evidence or trigger a send.
  await assert.rejects(io.advance(),/Electrum offline/);
  assert.equal(io.reads,3);
  assert.equal(io.saved().chainTx,undefined);
});

test("conflicting, invalid or cancelled release checks cannot change the journal or block recovery",async t=>{
  const io=await swap(t),other=await event(encode(10,unhex(bid),bytes(1,196)));
  io.events=[await event(),other];
  const read=live=>receiveMoneroNotice(raw,io.saved(),10,live);
  await assert.rejects(read(()=>true),/Conflicting maker replies/);
  io.events=[other];
  await assert.rejects(read(()=>true));
  io.history=lock=>({rows:[{txid:lock}]});
  await assert.rejects(io.advance(),/plan refund/);
  io.events=[await event()];
  let active=true;
  globalThis.paperclip.dispatch=async()=>{active=false;return {events:io.events}};
  await assert.rejects(read(()=>active));
  assert.equal(io.saved().revision,7);
  assert.equal(io.saved().settlement.length,2);
});

test("a busy shared feed resumes across alarm ticks without exposing the bid to relays",async t=>{
  const wanted=await event(),end=wanted.created_at+1400,feed=[wanted];
  // The transport checks the public event hash. The unrelated traffic
  // never enters the authenticated message handler.
  for(let i=1;i<=1400;i++){
    const e={...wanted,created_at:wanted.created_at+i,content:"AA=="};
    e.id=hex(sha256(new TextEncoder().encode(JSON.stringify([0,e.pubkey,e.created_at,e.kind,e.tags,e.content]))));
    feed.unshift(e);
  }
  const requests=[],storage={};
  t.mock.method(Date,"now",()=>end*1000);
  globalThis.chrome={storage:{session:{get:async()=>structuredClone(storage),set:async v=>Object.assign(storage,v)}}};
  const original=globalThis.WebSocket;
  globalThis.WebSocket=class{
    constructor(){queueMicrotask(()=>this.onopen())}
    close(){}
    send(frame){
      const [op,id,filter]=JSON.parse(frame);
      if(op==="CLOSE")return;
      requests.push(filter);
      const {since,until,limit}=filter;
      const emit=row=>this.onmessage({data:JSON.stringify(row)});
      for(const e of feed.filter(e=>e.created_at>=since&&e.created_at<=until).slice(0,limit))
        emit(["EVENT",id,e]);
      emit(["EOSE",id]);
    }
  };
  t.after(()=>{globalThis.WebSocket=original;delete globalThis.chrome});
  const req={type:"nostr-peer",since:wanted.created_at-60,release:true};
  assert.deepEqual(await nostr(req),{events:[],complete:false});
  assert.ok(Object.keys(storage.releaseReplay).length);
  assert.deepEqual(await nostr(req),{events:[wanted],complete:false});
  assert.deepEqual(storage.releaseReplay,{});
  for(const filter of requests){
    assert.deepEqual(Object.keys(filter).sort(),["#t","kinds","limit","since","until"]);
    assert.deepEqual(filter["#t"],["bsx"]);
    assert.deepEqual(filter.kinds,[4859]);
  }
  assert.equal(requests.filter(f=>f.until===end+60).length,6);
  await assert.rejects(nostr({...req,bid}),/Invalid interval/);
  // Ordinary lookups retain the full range of envelope sizes.
  const recent=await nostr({type:"nostr-peer",since:end-1});
  assert.equal(recent.complete,true);
  assert.equal(recent.events.length,2);
});
