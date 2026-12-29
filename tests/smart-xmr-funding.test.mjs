import test from "node:test";
import assert from "node:assert/strict";
import {planXmrLocks,fitXmrBuy} from "../extension/operator-xmr-chain.mjs";
import {moneroFill} from "../extension/monero-negotiation.mjs";
import {coordination} from "../extension/preflight.mjs";
import {smartFailure} from "../extension/smart-failure.mjs";
import {fundingPool} from "../extension/operator-settle.mjs";

const txid="a".repeat(64),point=i=>txid+":"+i;
const rows=(...values)=>values.map((n,vout)=>({txid,vout,amount:String(n)}));
const terms=(...values)=>values.map(n=>({send:String(n),feeRate:"2000"}));

for(const coin of ["XBT","BTC","LTC"]){
  test(coin+" Smart Buy fits signed Monero offers within the original Max budget",()=>{
    const leg=(id,send,requested,variable=true)=>{
      const offer={id,pay:coin,get:"XMR",send:String(send),receive:String(BigInt(send)*4000n),
        minimum:String(variable?20000000000n:BigInt(send)*4000n),variable,flexible:false};
      const request={offer,requested:String(BigInt(requested)*4000n)};
      return {request,fill:moneroFill(offer,request.requested),feeRate:"2000"};
    };
    const legs=[leg("small",10000000,10000000),leg("large",35000000,16589776)];
    const fit=(free,held=[],order=legs)=>fitXmrBuy(coin,order,{free,held});
    const free=rows(11636019,15498120);
    const original=structuredClone(legs);
    const full=fit(free);
    assert.deepEqual(full.requests,[{id:"large",requested:String(26589776n*4000n)}]);
    assert.deepEqual(full.groups,[[point(1),point(0)]]);
    assert.deepEqual(fit(rows(27134139)).groups,[[point(0)]]);
    assert.deepEqual(legs,original);
    assert.equal(fit(rows(12000000,18000000)).requests,undefined);
    assert.throws(()=>fit([],free),/reserved/);
    assert.throws(()=>fit(rows(1,2)),/budget/);
    assert.throws(()=>fit(rows(4000000,4000000),[],[
      leg("a",10000000,10000000,false),leg("b",17000000,17000000,false)
    ]),/budget/);
    const smaller=fit(rows(10000000,13000000),[],[legs[0],leg("large",17000000,16589776)]);
    assert.equal(smaller.requests.length,2);
    assert.equal(new Set(smaller.groups.flat()).size,2);
    let spend=0n,receive=0n;
    for(const {id,requested} of smaller.requests){
      const offer=legs.find(l=>l.request.offer.id===id).request.offer;
      const net=BigInt(moneroFill(offer,requested).send);
      spend+=net+coordination(coin,net).amount;
      receive+=BigInt(requested);
    }
    assert.ok(spend<=BigInt(smaller.original.budget)&&receive<BigInt(smaller.original.receive));
  });
  test(coin+" Smart Buy keeps each Monero lock separate, including multi-input locks",()=>{
    const plan=(terms,free,held=[])=>planXmrLocks(coin,terms,{free,held});
    const order=terms(10000000,16589776);
    const free=rows(11636019,15498120);
    assert.throws(()=>plan(order,free),/inputs/);
    assert.throws(()=>plan(order,rows(27134139)),/inputs/);
    assert.throws(()=>plan(order,rows(7000000,8000000)),/budget/);
    const valid=rows(12000000,10000000,8000000);
    assert.deepEqual(plan(order,valid),[[point(0)],[point(1),point(2)]]);
    assert.throws(()=>plan(order,valid.slice(0,1),valid.slice(1)),/reserved/);
    const extra={...rows(25000000)[0],vout:3};
    assert.deepEqual(plan(order,valid,[extra]),[[point(0)],[point(1),point(2)]]);
    assert.throws(()=>plan(order,[],free),/reserved/);
    const split=rows(9000000,9000000,7000000,4000000);
    assert.deepEqual(plan(terms(15000000,12500000),split),
      [[point(1),point(2)],[point(0),point(3)]]);
  });
  test(coin+" Smart Buy checks exact fees, minimum change and per-offer rates",()=>{
    const order=terms(980000,980000);
    order[1].feeRate="3000";
    const plan=n=>planXmrLocks(coin,order,{free:rows(1000306,n),held:[]});
    assert.deepEqual(plan(1000459),[[point(0)],[point(1)]]);
    assert.throws(()=>plan(1000460),/inputs/);
    assert.throws(()=>plan(1001097),/inputs/);
    assert.deepEqual(plan(1001098),[[point(0)],[point(1)]]);
  });
}

test("Smart Buy filters frozen and immature funds and keeps reservations separate",async t=>{
  const script="0014"+"ab".repeat(20);
  const account={keys:{XBT:[[{script}]]}};
  const outputs=rows(100,200,300,400,500,600).map(r=>({...r,script,height:95}));
  outputs[4].height=96;
  outputs[5].matures=101;
  const flags={["sent-XBT-"+point(1)]:"pending",["frozen-XBT-"+point(2)]:true};
  globalThis.chrome={storage:{local:{get:async()=>({...flags,servers:{XBT:"local"}})}}};
  globalThis.paperclip={dispatch:async()=>({rate:2000,height:100,rows:outputs})};
  t.after(()=>{delete globalThis.chrome;delete globalThis.paperclip});
  const pool=await fundingPool("XBT",account,new Set([point(3)]));
  assert.deepEqual(pool.free,[outputs[0]]);
  assert.deepEqual(pool.held,[outputs[1],outputs[3]]);
});

test("Smart Buy explains funding errors without returning internal details",()=>{
  for(const [code,reason] of Object.entries({XMR_LOCK_INPUTS:"inputs",XMR_LOCK_BUDGET:"budget",
    NO_SPENDABLE_INPUTS:"inputs",SAVED_MONERO_SWAP:"existing",XMR_TIP:"setup",unknown:"changed"})){
    assert.equal(smartFailure({code,message:"private details"}),reason);
  }
  assert.equal(smartFailure(Error("reserved")),"reserved");
});
