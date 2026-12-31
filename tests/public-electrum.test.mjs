import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {handle} from "../extension/browser-net/index.mjs";
import {defaults,Unavailable,walletServer} from "../extension/browser-net/transport.mjs";
import {decode,genesis} from "../extension/browser-net/headers.mjs";
import btc from "../extension/browser-net/seed-BTC.mjs";
import xbt from "../extension/browser-net/seed-XBT.mjs";

const {split}=JSON.parse(await readFile(new URL("btc-confirmations.json",import.meta.url)));
for(const [coin,peers] of [["BTC",["acinq","bluewallet"]],["XBT",["lazarus","kilombino"]]]){
  test(coin+" public routes retry whole reads, isolate failures and submit only once",async t=>{
    const primary="wss://dex.paperclip-xbt.xyz/electrum/"+coin.toLowerCase();
    const urls=[primary,...peers.map(p=>primary+"?provider="+p)];
    const endpoint=defaults[coin],base=coin==="BTC"?979766:985813;
    const headers=coin==="BTC"?btc:xbt,height=base+headers.length-1;
    const tip=await decode(coin,height,headers.at(-1));
    const old=globalThis.WebSocket;
    t.after(()=>{globalThis.WebSocket=old});
    let now=tip.time*1000,sockets=[],closed=0,mode,posts=0;
    t.mock.method(Date,"now",()=>now);
    const reset=value=>{mode=value;now+=46000;sockets=[];closed=0};
    globalThis.WebSocket=class {
      constructor(url){
        sockets.push(url);
        this.i=urls.indexOf(url);
        this.readyState=1;
        const drop=mode==="outage"||mode==="offline"&&this.i<2||mode==="custom";
        queueMicrotask(()=>drop?this.onerror():this.onopen());
      }
      close(){closed++;this.readyState=3}
      send(line){
        const {method,id,params}=JSON.parse(line);
        const frigate=coin==="XBT"&&this.i===2;
        if(method==="server.version")assert.deepEqual(params[1],frigate?["1.4","1.8"]:coin==="XBT"?"1.8":"1.4");
        if(method==="blockchain.transaction.broadcast"){posts++;this.onclose();return}
        if(mode==="mid-read"&&this.i===0&&method==="blockchain.scripthash.listunspent"){
          this.onclose();return;
        }
        const lag=mode==="stale"&&this.i===0?100:0;
        const result={
          "server.version":["test",frigate?"1.6":coin==="XBT"?"1.8":"1.4"],
          "server.features":{genesis_hash:mode==="wrong-chain"?genesis.LTC:genesis[coin]},
          "blockchain.headers.subscribe":{height:height-lag,hex:headers.at(-1-lag)},
          "blockchain.block.header":split[coin],
          "blockchain.block.headers":frigate?{headers:[headers.at(-1)],count:1}:{hex:headers.at(-1),count:1},
          "blockchain.scripthash.listunspent":mode==="malformed"?{}:[],
          "blockchain.scripthash.get_history":[],
          "blockchain.relayfee":0.00001,"blockchain.estimatefee":0.00002
        }[method];
        const error=mode==="rpc"&&this.i===0&&method==="blockchain.scripthash.get_history";
        queueMicrotask(()=>this.onmessage({data:JSON.stringify(error?{id,error:{code:-32601}}:{id,result})}));
      }
    };
    const probe=()=>handle({type:"wallet",coin,endpoint,op:"test"});
    const op=net=>net.batch(height,1);
    reset("healthy");
    assert.equal((await probe()).height,height);
    assert.deepEqual(sockets,[primary]);
    for(const reason of ["mid-read","rpc","stale"]){
      reset(reason);
      assert.equal((await probe()).provider.toLowerCase(),peers[0]);
      assert.deepEqual(sockets,urls.slice(0,2));
      assert.equal(closed,2);
    }
    reset("offline");
    assert.deepEqual(await walletServer(coin,endpoint,op),[headers.at(-1)]);
    assert.deepEqual(sockets,urls);
    assert.equal(closed,3);
    mode="healthy";
    assert.equal((await probe()).provider.toLowerCase(),peers[1]);
    assert.deepEqual(sockets,[...urls,urls[2]]);
    now+=46000;
    assert.equal((await probe()).height,height);
    assert.equal(sockets.at(-1),primary);
    for(const reason of ["wrong-chain","malformed"]){
      reset(reason);
      assert.ok((await probe()).error);
      assert.deepEqual(sockets,[primary]);
    }
    reset("custom");
    await assert.rejects(walletServer(coin,"wss://custom.invalid/",op),Unavailable);
    assert.deepEqual(sockets,["wss://custom.invalid/"]);
    reset("outage");
    await assert.rejects(walletServer(coin,endpoint,op),Unavailable);
    assert.deepEqual(sockets,urls);
    for(const send of [(_,send)=>send("mock"),net=>net.broadcast("mock")]){
      reset("lost-reply");
      posts=0;
      await assert.rejects(walletServer(coin,endpoint,send),Unavailable);
      assert.equal(posts,1);
      assert.deepEqual(sockets,[primary]);
    }
  });
}
