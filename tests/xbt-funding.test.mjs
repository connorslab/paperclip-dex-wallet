import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {witness} from "../extension/browser-core/witness.mjs";
import {decode,genesis} from "../extension/browser-net/headers.mjs";
import {sha} from "../extension/browser-net/bytes.mjs";
import {checkUtxoDeposit} from "../extension/trusted-input.mjs";
import headers from "../extension/browser-net/seed-XBT.mjs";

// Public transaction at position 1 in XBT block 986583. Only the inclusion
// proof and headers are real. Spend reports and the script index are fixtures.
const fixture=async file=>JSON.parse(await readFile(new URL(file,import.meta.url)));
const {txid,index,script,value,height,raw,proof}=await fixture("xbt-funding.json");
const {split}=await fixture("btc-confirmations.json");
const req={type:"xbt-funding",txid,index,script};
const key=await sha(script);
const at=h=>headers[h-985813];
const fork=(await decode("XBT",961640,split.XBT)).digest;
const anchor=(await decode("XBT",height,at(height))).digest;
const status={confirmed:true,block_hash:anchor,block_height:height};

test("XBT wallet funding checks the exact output without walking blocks or trusting old spend reports",async t=>{
  let tip,rows,spent,lag,badProof,missing,checks=0,opens=0,fees=0;
  async function head(h){
    const {time,digest}=await decode("XBT",h,at(h));
    return {height:h,id:digest,time};
  }
  tip=await head(height+4);
  t.mock.method(Date,"now",()=>tip.time*1000);
  const unexpected=[];
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(options.method,undefined);
    const {hostname,pathname}=new URL(url);
    const secondary=hostname==="mempool.kilombino.com";
    assert.ok(secondary||hostname==="mempool.lazarus-xbt.xyz");
    switch(pathname.slice(5)){
      case "block-height/0":return new Response(genesis.XBT);
      case "block-height/961640":return new Response(fork);
      case "block/"+fork+"/header":return new Response(split.XBT);
      case "blocks":opens++;return Response.json([tip]);
      case "blocks/tip/hash":return new Response(secondary&&lag?anchor:tip.id);
      case "fee-estimates":assert.ok(secondary);fees++;return Response.json({6:1.25});
      case "v1/fees/recommended":return Response.json({hourFee:1,minimumFee:1});
      case "tx/"+txid+"/status":return Response.json(status);
      case "tx/"+txid+"/hex":return new Response(raw);
      case "tx/"+txid+"/merkle-proof":return Response.json(badProof?{...proof,pos:2}:proof);
      case "scripthash/"+key+"/utxo":return Response.json(rows);
      case "tx/"+txid+"/outspends":
        assert.ok(!secondary);
        checks++;
        return Response.json(Array.from({length:missing?index:index+1},(_,i)=>({spent:i!==index})));
      case "tx/"+txid+"/outspend/"+index:
        assert.ok(secondary);
        checks++;
        return Response.json({spent:!!spent&&secondary});
      default:unexpected.push(pathname);throw Error("Unexpected read");
    }
  });
  const match={txid,vout:index,value,status};
  rows=[match];
  await assert.rejects(witness(req)); // Five confirmations.
  tip=await head(987144);
  const snap=await witness(req);
  assert.equal(checks,2);
  assert.equal(snap.XBT.rate,1250);
  const point={txid,index};
  const actual=checkUtxoDeposit("XBT",point,script,snap,true);
  assert.equal(actual.depth,tip.height-height+1);
  assert.equal(actual.amount,BigInt(value));
  assert.throws(()=>checkUtxoDeposit("XBT",point,script,snap));
  spent=true;
  await assert.rejects(witness(req));
  assert.equal(checks,4);
  spent=false;
  missing=true;
  await assert.rejects(witness(req));
  missing=false;
  for(const candidates of [[],[match,match],[{...match,value:value+1}],[{...match,vout:index+1}],
    [{...match,status:{confirmed:false}}],[{...match,status:{...status,block_height:height-1}}]]){
    rows=candidates;
    await assert.rejects(witness(req));
  }
  rows=[match];
  lag=true;
  await assert.rejects(witness(req));
  lag=false;
  badProof=true;
  await assert.rejects(witness(req));
  badProof=false;
  await assert.rejects(witness({...req,script:"0014"+"00".repeat(20)}));
  await assert.rejects(witness({...req,type:"xbt-output"}));
  opens=fees=checks=0;
  await Promise.all([witness(req),witness(req)]);
  assert.deepEqual([opens,fees,checks],[1,1,4]);
  await witness(req);
  assert.deepEqual([opens,fees,checks],[2,2,6]);
  assert.deepEqual(unexpected,[]);
});

test("XBT mempool pages provide full 164-byte headers and bounded batches",async t=>{
  const {esplora}=await import("../extension/browser-net/transport.mjs");
  const page=[];
  for(let h=height;h>height-15;h--){
    const s=at(h), {digest,prev,root}=await decode("XBT",h,s);
    page.push({height:h,id:digest,previousblockhash:prev,merkle_root:root,extras:{header:s}});
  }
  t.mock.method(globalThis,"fetch",async (url,options)=>{
    assert.equal(options.redirect,"error");
    const path=new URL(url).pathname.slice(5);
    if(path==="blocks")return Response.json(page);
    if(path==="block-height/0")return new Response(genesis.XBT);
    if(path==="block-height/961640")return new Response(fork);
    if(path==="block/"+fork+"/header")return new Response(split.XBT);
    throw Error("Unexpected read");
  });
  const connect=()=>esplora("XBT");
  const net=await connect();
  assert.deepEqual(await net.batch(height-9,10),page.slice(0,10).reverse().map(r=>r.extras.header));
  page[0].extras.header=page[0].extras.header.slice(0,160);
  await assert.rejects(connect().then(n=>n.batch(height,1)));
  page.push(page[0]);
  await assert.rejects(connect());
});

test("XBT script snapshots require both providers to account for pending transactions",async t=>{
  const {snapshot}=await import("../extension/browser-net/xbt-index.mjs");
  const {reverse}=await import("../extension/browser-net/bytes.mjs");
  const pending={txid,vin:[],vout:[{scriptpubkey:script,value}],status:{confirmed:false}};
  let omit=false;
  t.mock.method(globalThis,"fetch",async url=>{
    const {hostname,pathname}=new URL(url);
    if(pathname.endsWith("/txs")){
      const rows=[{txid:"ab".repeat(32),status:{confirmed:true}}];
      if(!omit||hostname==="mempool.kilombino.com")rows.push(pending);
      return Response.json(rows);
    }
    assert.equal(pathname,"/api/scripthash/"+key);
    return Response.json({scripthash:reverse(key),mempool_stats:{tx_count:1}});
  });
  assert.equal((await snapshot(script))[0].txid,txid);
  omit=true;
  await assert.rejects(snapshot(script));
});
