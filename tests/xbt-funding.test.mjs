import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {agreeingSpend,witness} from "../extension/browser-core/witness.mjs";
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

test("a spent-only XBT report needs a mined input and independent agreement",()=>{
  const chain={height:height+5,blocks:new Map([[height,{digest:anchor}]])};
  const mined={txid,vin:0,height};
  const full={spent:true,txid,vin:0,status};
  const abbreviated={spent:true};
  const verify=(primary,secondary,found)=>agreeingSpend("XBT",chain,[primary,secondary],found);
  assert.deepEqual(verify(abbreviated,full,mined),full);
  assert.deepEqual(verify(full,full),full);
  for(const found of [undefined,{...mined,height:0},{...mined,vin:1},
    {...mined,txid:"ad".repeat(32)},{...mined,height:height-1}]){
    assert.throws(()=>verify(abbreviated,full,found));
  }
  for(const other of [abbreviated,{spent:false},{...full,vin:1},{...full,txid:"ad".repeat(32)},
    {...full,status:{confirmed:false}},{...full,status:{...status,block_hash:"cd".repeat(32)}},
    {...full,status:{...status,block_height:height+1}}]){
    assert.throws(()=>verify(abbreviated,other,mined));
  }
  assert.throws(()=>verify({...abbreviated,vin:0},full,mined));
  assert.throws(()=>agreeingSpend("BTC",chain,[abbreviated,full],mined));
});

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

test("Electrum fallback binds a confirmed XBT lock to its tip, history and exact unspent value",async()=>{
  const {confirmQuietLock}=await import("../extension/browser-net/xbt-index.mjs");
  const history={tx_hash:txid,height},out={...history,tx_pos:index,value:Number(value)};
  const lock={tip:anchor,height,txid,index,amount:BigInt(value)};
  const net={tip:anchor,height:height+5,history:async()=>[history],unspent:async()=>[out]};
  await confirmQuietLock(net,key,lock);
  for(const patch of [{tip:"cd".repeat(32)},{height:height-1},{history:async()=>[]},
    {history:async()=>[history,{tx_hash:"ba".repeat(32),height:0}]},
    {history:async()=>[history,history]},{unspent:async()=>[]},{unspent:async()=>[out,out]},
    {unspent:async()=>[{...out,value:out.value+1}]},{unspent:async()=>[{...out,tx_pos:index+1}]}])
    await assert.rejects(confirmQuietLock({...net,...patch},key,lock));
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

test("XBT script fallback only substitutes for a single unavailable quiet index on a known lock",async t=>{
  const {snapshot}=await import("../extension/browser-net/xbt-index.mjs");
  const {reverse}=await import("../extension/browser-net/bytes.mjs");
  const lock={tip:anchor,height,txid,index,amount:BigInt(value)};
  const original={chrome:globalThis.chrome,WebSocket:globalThis.WebSocket};
  t.after(()=>{for(const [k,v] of Object.entries(original))if(v===undefined)delete globalThis[k];else globalThis[k]=v});
  const servers={},queries=[],urls=[];
  let now=(await decode("XBT",height,at(height))).time*1000;
  t.mock.method(Date,"now",()=>now);
  let down=false;
  globalThis.chrome={storage:{local:{get:async()=>({servers})}}};
  globalThis.WebSocket=class {
    constructor(url){
      urls.push(url);
      this.readyState=1;
      queueMicrotask(()=>down&&(down==="all"||!url.includes("?"))?this.onerror():this.onopen());
    }
    close(){this.readyState=3}
    send(raw){
      const {id,method,params}=JSON.parse(raw);
      const result={
        "server.version":["test","1.8"],"server.features":{genesis_hash:genesis.XBT},
        "blockchain.block.header":split.XBT,"blockchain.headers.subscribe":{height,hex:at(height)},
        "blockchain.scripthash.get_history":[{tx_hash:txid,height}],
        "blockchain.scripthash.listunspent":[{tx_hash:txid,height,tx_pos:index,value:Number(value)}]
      }[method];
      if(method.startsWith("blockchain.scripthash."))queries.push(params);
      queueMicrotask(()=>this.onmessage({data:JSON.stringify({id,result})}));
    }
  };
  let mode="limited";
  t.mock.method(globalThis,"fetch",async url=>{
    const {hostname,pathname}=new URL(url);
    const limited=hostname===(mode==="other"?"mempool.kilombino.com":"mempool.lazarus-xbt.xyz");
    if(pathname.endsWith("/txs")){
      if(limited&&mode==="malformed")return Response.json({});
      if(limited||mode==="both")return new Response("",{status:429});
      return Response.json([]);
    }
    const count=limited&&mode==="pending"?1:0;
    return Response.json({scripthash:reverse(key),mempool_stats:{tx_count:count}});
  });
  await assert.rejects(snapshot(script));
  for(mode of ["both","malformed","pending"])await assert.rejects(snapshot(script,lock));
  mode="limited";
  servers.XBT="wss://custom.invalid";
  await assert.rejects(snapshot(script,lock));
  assert.deepEqual(queries,[]);
  delete servers.XBT;
  assert.deepEqual(await snapshot(script,lock),[]);
  assert.deepEqual(queries,[[reverse(key)],[reverse(key)]]);
  const primary="wss://dex.paperclip-xbt.xyz/electrum/xbt";
  for(const [failure,independent] of [["limited","lazarus"],["other","kilombino"]]){
    mode=failure;
    for(down of ["primary","all"]){
      now+=46000;
      urls.length=0;
      if(down==="primary")assert.deepEqual(await snapshot(script,lock),[]);
      else await assert.rejects(snapshot(script,lock));
      assert.deepEqual(urls,[primary,primary+"?provider="+independent]);
    }
  }
});
