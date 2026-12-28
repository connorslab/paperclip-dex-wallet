import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {witness} from "../extension/browser-core/witness.mjs";
import {decode,genesis} from "../extension/browser-net/headers.mjs";
import {parseTransaction} from "../extension/browser-net/transaction.mjs";
import {checkUtxoDeposit} from "../extension/trusted-input.mjs";
import {confirmationTarget,confirmationCount} from "../extension/operator-progress.mjs";
import btc from "../extension/browser-net/seed-BTC.mjs";
import xbt from "../extension/browser-net/seed-XBT.mjs";

// Public transaction at position 1 in Bitcoin block 980496. Replay the real
// inclusion proof against bundled headers, with simulated provider responses.
const {split,id,raw,proof}=JSON.parse(await readFile(new URL("btc-confirmations.json",import.meta.url)));
const point={txid:id,index:0}, output={type:"btc-output",...point};
const display={type:"swap-confirmations",coin:"BTC",...point};
test("the progress meter checks the exact saved funding output on every refresh",()=>{
  const row={pay:"BTC",stage:"funding submitted",funding:id};
  assert.equal(confirmationTarget(row).index,0);
  const target=confirmationTarget({...row,fundingVout:2});
  assert.equal(target.index,2);
  const reply={...target,count:6,observed:100000};
  assert.equal(confirmationCount(target,reply,100001),6);
  assert.equal(confirmationCount(target,{...reply,index:0},100001),undefined);
  assert.equal(confirmationCount(target,reply,160000),undefined);
  assert.equal(confirmationTarget({...row,fundingVout:-1}),undefined);
});
const {script,amount}=(await parseTransaction(raw,id)).outputs[0];
const at=proof.block_height;
const header=h=>btc[h-979766];
const block=(await decode("BTC",at,header(at))).digest;
const status={confirmed:true,block_hash:block,block_height:at};
const heads={};
// Public BTC header immediately following the embedded history.
const nextBlock={
  "id": "00000000000000000000924385fad0fb113bcfdeed6d3acf09fd5859e9916256",
  "height": 980502,
  "version": 577773568,
  "previousblockhash": "0000000000000000000162b66367d2b795584f12b31744b034e8fb0abaa9e52f",
  "merkle_root": "22afb5839200894dbe0dad33926885a13d959564d230725c5dfbf7d79bf569c5",
  "timestamp": 1797475071,
  "bits": 386012937,
  "nonce": 583283577
};
heads[nextBlock.height]=nextBlock.id;
for(const [c,h] of [["BTC",980500],["BTC",980501],["XBT",986449]]){
  heads[h]=(await decode(c,h,c==="BTC"?header(h):xbt[h-985813])).digest;
}
const forks={};
for(const coin of ["BTC","XBT"])forks[coin]=(await decode(coin,961640,split[coin])).digest;

function replay(t){
  const state={height:980501,status,proof,spent:false,emzy:200,cypher:0,checks:0};
  const startPerf=performance.now();
  t.mock.method(Date,"now",()=>1797474014000+Math.floor(performance.now()-startPerf));
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(options.method,undefined);
    const {hostname,pathname}=new URL(url);
    const coin=["mempool.lazarus-xbt.xyz","mempool.kilombino.com"].includes(hostname)?"XBT":"BTC";
    const h=coin==="BTC"?state.height:986449;
    const path=pathname.slice(5);
    if(hostname==="mempool.emzy.de"){
      state.checks++;
      if(state.emzy==="offline")throw new TypeError("fetch failed");
      if(state.emzy==="invalid")return new Response("{");
      if(state.lag&&path==="blocks/tip/hash")return new Response(heads[980501]);
      if(state.emzy!==200)return new Response("",{status:state.emzy});
      if(path.endsWith("outspend/0")&&state.disagree)return Response.json({spent:true});
    }
    if(hostname==="api.blockcypher.com"){
      state.cypher++;
      if(pathname==="/v1/btc/main")return Response.json({name:"BTC.main",height:h,hash:state.badTip?block:heads[h],low_fee_per_kb:1200,medium_fee_per_kb:3000});
      assert.equal(pathname,"/v1/btc/main/txs/"+id);
      const out={script,value:Number(amount)};
      if(state.spent)out.spent_by="ab".repeat(32);
      return Response.json({hash:id,block_height:at,block_hash:block,confirmations:h-at+1,
        double_spend:false,outputs:[out]});
    }
    switch(path){
      case "block-height/0":return new Response(genesis[coin]);
      case "block-height/961640":return new Response(forks[coin]);
      case "block/"+forks[coin]+"/header":return new Response(split[coin]);
      case "block-height/"+at:return new Response(block);
      case "block/"+block+"/header":return new Response(header(at));
      case "blocks":return Response.json([h===nextBlock.height?nextBlock:{height:h,id:heads[h]}]);
      case "blocks/tip/hash":
        if(coin==="BTC"&&state.advance&&hostname==="mempool.space"){
          state.height=nextBlock.height;
          return new Response(nextBlock.id);
        }
        return new Response(heads[h]);
      case "fee-estimates":
        if(coin==="BTC"&&state.feeError==="timeout")throw new DOMException("timeout","AbortError");
        if(coin==="BTC"&&state.feeError==="invalid")return Response.json({6:0});
        return Response.json({6:1});
      case "v1/fees/recommended":return Response.json({minimumFee:1,hourFee:1});
      case "tx/"+id+"/hex":return new Response(raw);
      case "tx/"+id+"/status":return Response.json(state.status);
      case "tx/"+id+"/merkle-proof":return Response.json(state.proof);
      case "tx/"+id+"/outspend/0":
        state.checks++;
        state.spendChecks=(state.spendChecks||0)+1;
        return Response.json({spent:!!state.newSpend&&h===nextBlock.height});
      default:throw Error("Unexpected fixture request: "+url);
    }
  });
  return state;
}

test("display follows mempool, five and six confirmations without requiring spend data",async t=>{
  const state=replay(t);
  state.status={confirmed:false};
  assert.equal((await witness(display)).count,0);
  state.status=status;
  state.height=980500;
  assert.equal((await witness(display)).count,5);
  state.height++;
  const view=await witness(display);
  assert.equal(view.count,6);
  assert.equal(view.BTC,undefined);
  assert.equal(state.checks+state.cypher,0);
  state.proof={...proof,merkle:[]};
  await assert.rejects(witness(display));
  state.proof=proof;
  await assert.rejects(witness({...display,index:65535}));
});

test("BTC fee fallback requires the verified tip and never replaces invalid data",async t=>{
  const state=replay(t);
  state.feeError="invalid";
  await assert.rejects(witness(output));
  assert.equal(state.cypher,0);
  state.feeError="timeout";
  const snap=await witness(output);
  assert.equal(snap.BTC.rate,3000);
  assert.equal(state.cypher,1);
  state.badTip=true;
  await assert.rejects(witness(output));
});

test("BTC settlement enforces depth and never retries contrary evidence",async t=>{
  const state=replay(t);
  state.height=980500;
  await assert.rejects(witness(output));
  state.height++;
  state.disagree=true;
  await assert.rejects(witness(output));
  state.disagree=false;
  const snap=await witness(output);
  assert.equal(checkUtxoDeposit("BTC",point,script,snap).depth,6);
  assert.equal(state.cypher,0);
});

test("a block arriving during funding requires a fresh proof at the agreed tip",async t=>{
  const state=replay(t);
  state.advance=true;
  const snap=await witness(output);
  assert.equal(checkUtxoDeposit("BTC",point,script,snap).depth,7);
  assert.equal(state.spendChecks,4);
  state.height=980501;
  state.newSpend=true;
  await assert.rejects(witness(output));
  state.height=980501;
  state.lag=true;
  state.newSpend=false;
  await assert.rejects(witness(output));
  assert.equal(state.cypher,0);
});

test("only an unavailable BTC response can switch peers",async t=>{
  const state=replay(t);
  state.emzy="invalid";
  await assert.rejects(witness(output));
  assert.equal(state.cypher,0);
  state.emzy="offline";
  const snap=await witness(output);
  assert.equal(checkUtxoDeposit("BTC",point,script,snap).depth,6);
  assert.equal(state.cypher,2);
});

test("rate-limited peer requires independent matching BTC output and tip",async t=>{
  const state=replay(t);
  state.emzy=429;
  const snap=await witness(output);
  assert.equal(checkUtxoDeposit("BTC",point,script,snap).depth,6);
  assert.equal(state.cypher,2);
  state.spent=true;
  await assert.rejects(witness(output));
  state.spent=false;
  state.badTip=true;
  await assert.rejects(witness(output));
});
