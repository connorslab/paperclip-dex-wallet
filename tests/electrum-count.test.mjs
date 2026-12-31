import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {witness} from "../extension/browser-core/witness.mjs";
import {decode,genesis,fork} from "../extension/browser-net/headers.mjs";
import btc from "../extension/browser-net/seed-BTC.mjs";
import xbt from "../extension/browser-net/seed-XBT.mjs";
import ltc from "../extension/browser-ltc/seed.mjs";

const load=file=>readFile(new URL(file,import.meta.url),"utf8").then(JSON.parse);
const {split,id,raw,proof}=await load("btc-confirmations.json");
// Public transactions against real pinned header chains. The LTC fixture is
// transaction 1 from block 3237441. The network responses below are simulated.
const fixtures={BTC:{txid:id,raw,proof,index:0},XBT:await load("xbt-funding.json"),LTC:await load("ltc-count.json")};

for(const [coin,fixture] of Object.entries(fixtures)){
  test(coin+" confirmation display uses the selected Electrum server before public explorers",async t=>{
    const {txid,index,proof,raw}=fixture,at=proof.block_height;
    const msg={type:"swap-confirmations",coin,txid,index};
    const header=h=>coin==="BTC"?btc[h-979766]:coin==="LTC"?ltc[h-3227605]:xbt[h-985813];
    const tip=await decode(coin,at+5,header(at+5)),block=await decode(coin,at,header(at));
    const forkId=coin==="BTC"?(await decode(coin,961640,split.BTC)).digest:fork;
    const servers=coin==="LTC"?{LTC:"wss://custom.invalid/"}:{},requests=[],sockets=[];
    const original={chrome:globalThis.chrome,WebSocket:globalThis.WebSocket};
    t.after(()=>{for(const [k,v] of Object.entries(original))if(v===undefined)delete globalThis[k];else globalThis[k]=v});
    t.mock.method(Date,"now",()=>tip.time*1000);
    let failure="",height=at,lag=0;
    globalThis.chrome={storage:{local:{get:async()=>({servers})}}};
    globalThis.WebSocket=class {
      constructor(url){
        sockets.push(url);
        this.readyState=1;
        queueMicrotask(()=>failure==="offline"?this.onerror():this.onopen());
      }
      close(){this.readyState=3}
      send(text){
        const {id,method}=JSON.parse(text);
        const result={
          "server.version":["test",coin==="XBT"?"1.8":"1.4"],
          "server.features":{genesis_hash:genesis[coin]},
          "blockchain.block.header":split[coin],
          "blockchain.headers.subscribe":{height:at+5-lag,hex:header(at+5-lag)},
          "blockchain.transaction.get":failure==="raw"?"ffff":raw,
          "blockchain.scripthash.get_history":failure==="missing"||failure==="stale"?[]:[{tx_hash:txid,height}],
          "blockchain.transaction.get_merkle":failure==="proof"?{...proof,pos:0}:proof
        }[method];
        const error=failure==="rpc"&&method==="blockchain.transaction.get"?{code:-32601}:null;
        queueMicrotask(()=>this.onmessage({data:JSON.stringify(error?{id,error}:{id,result})}));
      }
    };
    const publicHost=coin==="BTC"?"mempool.space":"mempool.lazarus-xbt.xyz";
    const backup=coin==="BTC"?"mempool.emzy.de":"mempool.kilombino.com";
    t.mock.method(globalThis,"fetch",async(url,options)=>{
      const {hostname,pathname}=new URL(url);
      requests.push(hostname);
      if(coin==="LTC")throw Error("Simulated public outage");
      assert.ok(!options.method&&[publicHost,backup].includes(hostname));
      const path=pathname.slice(5);
      if(path==="block-height/0")return new Response(genesis[coin]);
      if(path==="block-height/961640")return new Response(forkId);
      if(path==="block/"+forkId+"/header")return new Response(split[coin]);
      if(path==="blocks")return Response.json([{height:at+5,id:tip.digest}]);
      if(path==="blocks/tip/hash"){
        if(failure==="offline"&&hostname===publicHost)return new Response("",{status:429});
        return new Response(failure==="stale"?block.digest:tip.digest);
      }
      if(path==="tx/"+txid+"/status")return Response.json({confirmed:true,block_height:at,block_hash:block.digest});
      if(path==="tx/"+txid+"/hex")return new Response(raw);
      if(path==="tx/"+txid+"/merkle-proof")return Response.json(proof);
      throw Error("Unexpected explorer request "+path);
    });
    lag=3;
    assert.deepEqual(await witness(msg),{observed:Date.now(),coin,txid,index,count:3});
    if(coin!=="LTC")assert.ok(sockets[0].endsWith("/electrum/"+coin.toLowerCase()));
    servers[coin]="wss://custom.invalid/";
    lag=0;
    assert.equal((await witness(msg)).count,6);
    assert.equal(sockets.at(-1),servers[coin]);
    height=-1;
    assert.equal((await witness(msg)).count,0);
    height=at;
    for(failure of ["raw","proof"])await assert.rejects(witness(msg));
    assert.deepEqual(requests,[]);
    if(coin==="LTC"){
      failure="offline";
      await assert.rejects(witness(msg));
      assert.ok(requests.includes("litecoinspace.org"));
      return;
    }
    // Public reads also stop on corrupt evidence, but can still reach
    // the explorer after every Electrum provider lacks the transaction.
    const custom=servers[coin];
    delete servers[coin];
    sockets.length=0;
    failure="proof";
    await assert.rejects(witness(msg));
    assert.equal(sockets.length,1);
    assert.deepEqual(requests,[]);
    sockets.length=0;
    failure="missing";
    assert.equal((await witness(msg)).count,6);
    assert.equal(new Set(sockets).size,3);
    assert.equal(requests[0],publicHost);
    servers[coin]=custom;
    for(failure of ["missing","rpc"])assert.equal((await witness(msg)).count,6);
    failure="stale";
    await assert.rejects(witness(msg));
    assert.ok(requests.length&&requests.every(h=>h===publicHost));
    failure="offline";
    assert.equal((await witness(msg)).count,6);
    assert.equal(requests.at(-1),backup);
  });
}
