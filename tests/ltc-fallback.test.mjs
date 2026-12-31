import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {walletServer,defaults,Unavailable} from "../extension/browser-net/transport.mjs";
import {handle} from "../extension/browser-net/index.mjs";
import {decode,genesis} from "../extension/browser-net/headers.mjs";
import {bytes,reverse,txHash} from "../extension/browser-net/bytes.mjs";
import {ltc} from "../extension/browser-ltc/index.mjs";
import {inspectBlock,lockScan,root} from "../extension/browser-core/lock-scan.mjs";
import seed from "../extension/browser-ltc/seed.mjs";

const coin="LTC",endpoint=defaults.LTC,script="0014"+"ac".repeat(20);
const {txid,raw,proof,index}=JSON.parse(await readFile(new URL("ltc-count.json",import.meta.url)));
const at=proof.block_height,height=at+5,header=h=>seed[h-3227605];
const tip=await decode(coin,height,header(height)),block=await decode(coin,at,header(at));
const read=op=>handle({type:"wallet",coin,endpoint,op,scripts:[script]});
const servers=["wss://ltc.electrum1.cipig.net:30063/","wss://ltc.electrum2.cipig.net:30063/"];
async function page(h){
  const wire=Buffer.from(header(h),"hex"),b=await decode(coin,h,header(h));
  return {height:h,id:b.digest,previousblockhash:b.prev,merkle_root:b.root,
    version:wire.readUInt32LE(0),timestamp:b.time,bits:b.bits,nonce:wire.readUInt32LE(76)};
}

test("public LTC falls back on stale reads only, keeps custom servers isolated and never repeats a submission",async t=>{
  const old=globalThis.WebSocket;
  t.after(()=>{globalThis.WebSocket=old});
  let now=tip.time*1000,mode="healthy",requests=[],sockets=[],closed=0,posts=0;
  const reset=name=>{mode=name;now+=46000;requests=[];sockets=[];closed=0};
  t.mock.method(Date,"now",()=>now);
  globalThis.WebSocket=class {
    constructor(url){
      sockets.push(url);
      this.readyState=1;
      queueMicrotask(()=>mode==="drop"&&url===servers[0]||mode==="custom"?this.onerror():this.onopen());
    }
    close(){closed++}
    send(data){
      const {id,method,params}=JSON.parse(data);
      if(method==="blockchain.transaction.broadcast"){posts++;this.onclose();return}
      const result={
        "server.version":["test","1.4"],
        "server.features":{genesis_hash:mode==="wrong-chain"?genesis.BTC:genesis.LTC},
        "blockchain.headers.subscribe":{height,hex:header(height)},
        "blockchain.block.header":header(params[0]),
        "blockchain.scripthash.listunspent":[],
        "blockchain.scripthash.get_history":[{tx_hash:txid,height:at}],
        "blockchain.transaction.get":raw,
        "blockchain.estimatefee":0.00002,"blockchain.relayfee":0.00001
      }[method];
      queueMicrotask(()=>this.onmessage({data:JSON.stringify({id,result})}));
    }
  };
  const {transaction}=await import("../extension/browser-ltc/proof.mjs");
  const parsed=await transaction(raw,txid);
  t.mock.method(globalThis,"fetch",async url=>{
    const {hostname,pathname}=new URL(url);
    requests.push(hostname);
    if(hostname==="litecoinspace.org"){
      if(mode==="outage")return new Response("",{status:503});
      if(pathname.endsWith("block-height/0"))return new Response(genesis.LTC);
      if(pathname.endsWith("/blocks")){
        const row=await page(["healthy","mid-read","malformed"].includes(mode)?height:height-120);
        if(mode==="malformed")row.nonce^=1;
        return Response.json([row]);
      }
      if(mode==="mid-read")throw new DOMException("timed out","AbortError");
      if(pathname.endsWith("/utxo"))return Response.json([]);
    }
    if(hostname==="api.blockcypher.com"){
      if(mode==="throttled")return new Response("",{status:429});
      if(pathname.endsWith("/blocks/0"))return Response.json({height:0,hash:genesis.LTC});
      return Response.json({name:"LTC.main",height,hash:"ef".repeat(32)});
    }
    if(hostname==="litecoinblockexplorer.net"){
      if(pathname.endsWith("/block-index/0"))return Response.json({blockHash:genesis.LTC});
      if(pathname.endsWith("/v2/"))return Response.json({blockbook:{coin:"Litecoin",inSync:true},
        backend:{chain:"main",blocks:height,bestBlockHash:tip.digest}});
      if(pathname.includes("/tx/"))return Response.json({txid,hex:raw,vin:parsed.inputs.map(()=>({})),
        vout:parsed.outputs.map((o,n)=>({n,value:String(o.amount),hex:o.script})),
        blockHeight:at,blockHash:block.digest,confirmations:6});
    }
    throw Error("Unexpected request");
  });
  assert.equal((await read("balance")).amount,"0");
  assert.deepEqual(sockets,[]);
  for(const failure of ["stale","mid-read","outage"]){
    reset(failure);
    assert.equal((await read("coins")).rate,2000);
    assert.deepEqual(sockets,servers.slice(0,1));
    assert.equal(closed,1);
  }
  reset("drop");
  assert.equal((await read("balance")).height,height);
  assert.deepEqual(sockets,servers);
  assert.equal(closed,2);
  reset("custom");
  await assert.rejects(walletServer(coin,"wss://custom.invalid/",()=>{}));
  assert.deepEqual(sockets,["wss://custom.invalid/"]);
  assert.deepEqual(requests,[]);
  reset("malformed");
  assert.ok((await read("coins")).error);
  assert.deepEqual(sockets,[]);
  reset("wrong-chain");
  assert.ok((await read("coins")).error);
  assert.equal(sockets.length,1);
  reset("drop-after-send");
  await assert.rejects(walletServer(coin,endpoint,(_,send)=>send("mock-only")),Unavailable);
  assert.equal(posts,1);
  assert.equal(sockets.length,1);
  const msg={type:"swap-confirmations",coin,txid,index};
  reset("disagreement");
  await assert.rejects(ltc(msg));
  assert.ok(requests.includes("api.blockcypher.com"));
  assert.ok(!requests.includes("litecoinblockexplorer.net"));
  assert.equal(sockets.length,1);
  reset("throttled");
  assert.equal((await ltc(msg)).count,6);
  assert.ok(requests.includes("litecoinblockexplorer.net"));
});

test("Litecoin refund scans check both indexes again after walking the block",async t=>{
  const cb="0100000001"+"00".repeat(32)+"ffffffff020101ffffffff01010000000000000016"+script+"00000000";
  const spend="01"+"22".repeat(32)+"0000000000ffffffff010100000000000000225820"+"33".repeat(32);
  const hog="010000000008"+spend+"0000000000";
  const merkle=await root([await txHash(cb),await txHash("01000000"+spend+"00000000")]);
  const hdr="00".repeat(36)+reverse(merkle)+"00".repeat(12),digest=await txHash(hdr);
  const hex=hdr+"02"+cb+hog+"011e"+"00".repeat(165);
  const b={digest,root:merkle},chain={height:30,tip:digest,block:()=>b};
  const request={anchor:{height:30,hash:digest},script:"0014"+"11".repeat(20)};
  await inspectBlock("LTC",bytes(hex),b,request.script,30);
  await assert.rejects(inspectBlock("LTC",bytes(hex),b,script,30));
  await assert.rejects(inspectBlock("LTC",bytes(hex),b,request.script,31));
  await assert.rejects(inspectBlock("BTC",bytes(hex),b,request.script,30));
  let calls=0,pending=false;
  t.mock.method(globalThis,"fetch",async url=>{
    if(url.includes("/rawblock/"))return Response.json({hex});
    return Response.json({address:new URL(url).pathname.split("/").at(-1),balance:"0",
      totalReceived:"0",totalSent:"0",txs:0,unconfirmedTxs:pending?1:0});
  });
  const net={protocol:"1.4",history:async()=>++calls===2?[{tx_hash:txid,height:0}]:[]};
  const scan=()=>lockScan("LTC",chain,request,performance.now()+1000,net,true);
  await assert.rejects(scan());
  assert.equal(calls,2);
  pending=true;
  await assert.rejects(scan());
  pending=false;
  assert.deepEqual((await scan()).matches,[]);
});
