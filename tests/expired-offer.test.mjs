import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {retryableBid,checkRetryAccount} from "../extension/operator-peer.mjs";
import {confirmationTarget,progress} from "../extension/operator-progress.mjs";

const address="0x"+"12".repeat(20),external="0x"+"34".repeat(20);
const evm=c=>["ETH","USDC"].includes(c);
function expired(pay,get){
  const deadline=Math.floor(Date.now()/1000)-1;
  const pair=[pay,get],asset=pair.find(evm),kind=asset?7:5;
  const approved={pay,get,kind,network:"main",maker:"maker",taker:"taker",offer:"offer",bid:"bid",
    expires:deadline+900,lock:28800,unit:2,depth:6,protocol:asset?2:9,flexible:false};
  const s={offer:approved.offer,stage:"awaiting maker",route:"nostr-peer",receipt:"Relay acknowledged",
    deadline,approved,verifiedOffer:true,outbox:{id:"event",created_at:deadline-600},
    messages:[{id:"offer",signer:"maker",bound:true},{id:"bid"}]};
  if(asset){
    s.settlementAccount={chain:asset==="ETH"?1:5042,address,external,index:1};
    approved.destination=address;
  }
  if(pair.includes("XMR")){
    const n=kind===5&&get==="XMR"?1:5;
    Object.assign(s,{xmrVersion:1,local:approved.taker,initialEvent:"event",outbox:[],
      messages:Array.from({length:n},(_,i)=>({id:i?String(i):approved.bid,sent:deadline-600})),
      account:asset?address:undefined,pending:false,readySigned:false,fragments:[]});
  }
  if(evm(pay)){
    s.stage="draft cancelled";
    if(s.xmrVersion){
      s.evmComplete=true;
      s.xmrEvm={expiredBid:true,expiredFrom:"awaiting maker",outcome:"unused",history:{}};
    }else{
      delete s.outbox;
      s.receipt="No lock submitted from this wallet";
    }
  }
  return s;
}

test("only an expired pre-reply bid is a retry candidate across all 28 directions",()=>{
  const assets=["BTC","XBT","LTC","XMR","ETH","USDC"];
  let checked=0;
  for(const pay of assets)for(const get of assets){
    if(pay===get||evm(pay)&&evm(get))continue;
    const s=expired(pay,get),label=pay+" to "+get;
    assert.equal(retryableBid(s),true,label);
    assert.equal(retryableBid(s,s.deadline-1),false,label);
    for(const patch of [{stage:"contract notice"},{imported:true},{historyOnly:true},{funding:{}},
      {transferPending:{}},{pendingTx:{}},{arc:{}},{readySigned:true},{lock:"lock"},{ownerPending:{}},
      {xmrTxid:"lock"},{chainTx:{}},{joint:{}},{acceptedAt:1},{fragments:[{}]},
      {messages:[...s.messages,{}]},{approved:{...s.approved,expires:s.deadline+100}}])
      assert.equal(retryableBid({...s,...patch}),false,label+" "+Object.keys(patch)[0]);
    if(s.xmrEvm){
      const returning={...s,stage:"evm unused deposit",evmComplete:false};
      assert.ok(retryableBid(returning));
      returning.xmrEvm={...s.xmrEvm,attempt:{action:"withdraw"}};
      assert.equal(retryableBid(returning),false);
    }
    checked++;
  }
  assert.equal(checked,28);
});

test("an EVM retry must have no remaining funds or pending deposits on either provider",async()=>{
  // Replace snapshot I/O only. Run the actual balance and nonce policy.
  const mock=`export async function finalizedSnapshot(chain,readers,task){
    for(const read of readers)await task({request:({method,params})=>read(method,...params)},
      {head:{number:"0x42",timestamp:Math.floor(Date.now()/1000)}});
  }`;
  const hook=registerHooks({resolve(name,ctx,next){
    if(name==="./evidence/finalized.mjs"&&ctx.parentURL.endsWith("/operator-peer.mjs"))
      return {url:"data:text/javascript,"+encodeURIComponent(mock),shortCircuit:true};
    return next(name,ctx);
  }});
  let stale,marker,bids,nonce;
  globalThis.chrome={storage:{local:{get:async k=>({[k]:marker})},session:{get:async()=>({depositBids:bids})}}};
  globalThis.paperclip={dispatch:async({source,method,params})=>{
    if(method==="eth_blockNumber")return {result:"0x43"};
    assert.equal(params[0],address);
    if(method==="eth_getTransactionCount")return {result:nonce??"0x0"};
    assert.equal(method,"eth_getBalance");
    assert.ok(["0x42","0x43","pending"].includes(params[1]));
    return {result:source===1&&params[1]===stale?"0x1":"0x0"};
  }};
  try{
    for(const asset of ["ETH","USDC"])for(const coin of ["BTC","XBT","LTC","XMR"])
      for(const row of [expired(asset,coin),expired(coin,asset)]){
        await checkRetryAccount(row,external);
        await assert.rejects(checkRetryAccount(row,address));
        for(stale of ["0x42","0x43","pending"])await assert.rejects(checkRetryAccount(row,external));
        stale=undefined;
        marker="1";await assert.rejects(checkRetryAccount(row,external));marker=null;
        bids={offer:{}};await assert.rejects(checkRetryAccount(row,external));bids=null;
        nonce="0x1";await assert.rejects(checkRetryAccount(row,external));
        if(evm(row.approved.pay)){
          const history=row.xmrVersion?row.xmrEvm.history:(row.transferHistory={});
          history.withdraw={hash:"withdraw",nonce:0,destination:external};
          await checkRetryAccount(row,external);
        }
        nonce=null;
      }
  }finally{hook.deregister()}
});

test("a detected maker claim has its own confirmation target and never marks the swap paid",()=>{
  for(const pay of ["BTC","LTC","XBT"]){
    const row={pay,asset:"XMR",monero:true,stage:"contract notice",lock:"aa".repeat(32),
      lockDepth:6,xmrTxid:"bb".repeat(32),xmrDepth:10,noticeCount:3};
    assert.equal(progress(row).title,"Waiting for the maker to claim");
    row.observedClaim="cc".repeat(32);
    assert.deepEqual(confirmationTarget(row),{coin:pay,txid:row.observedClaim,index:0});
    assert.equal(progress(row).locks.at(-1).id,row.observedClaim);
    assert.equal(progress(row).checked[3],false);
    row.verifiedClaim=row.observedClaim;
    assert.equal(confirmationTarget(row),undefined);
    assert.equal(progress(row).title,"Collecting XMR");
    assert.equal(progress(row).complete,false);
    assert.equal(progress({...row,stage:"recovered"}).locks.length,2);
  }
});
