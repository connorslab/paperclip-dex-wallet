import {bytes, check, hash, integer, reverse} from "./bytes.mjs";
import {decode, genesis, fork} from "./headers.mjs";
import {origins, wire, btcFallback} from "./blocks.mjs";
import {shared} from "./blockcypher.mjs";

export const defaults = Object.freeze({
  BTC:"bitcoin.stackwallet.com:50002:s",
  LTC:"litecoin.stackwallet.com:20063:s",
  XBT:"pool.paperclip-xbt.xyz:50002:s"
});

// Isolate provider cooldowns. Only unavailable reads can switch providers.
const cooldowns=new Map();
const remaining=origin=>Math.max(0,Math.ceil(((cooldowns.get(origin)??0)-Date.now())/1000));
export class Unavailable extends Error {}
export const btcPeerCoolingDown=()=>remaining(btcFallback)>0;
export function retryAfter(coin) {
  const primary=remaining(origins[coin]);
  return coin==="BTC"?Math.min(primary,remaining(btcFallback)):primary;
}

export async function read(url, body, limit=900000, timeout=12000) {
  const raw=await download(url,body,limit,timeout);
  return new TextDecoder("utf-8",{fatal:true}).decode(raw).trim();
}

export async function readBlock(url) {
  return download(url,undefined,4000000,12000);
}

async function download(url,body,limit,timeout) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeout);
  try {
    const response=await fetch(url,{credentials:"omit",redirect:"error",cache:"no-store",
      referrerPolicy:"no-referrer",signal:controller.signal,
      ...(body===undefined ? {} : {method:"POST",body,headers:{"Content-Type":"text/plain"}})}).catch(error=>{
        // Distinguish a failed read from malformed data or a contrary spend.
        if(body===undefined&&error instanceof TypeError&&(
          url.startsWith(btcFallback+"/")||url===origins.BTC+"/fee-estimates"||
          url.startsWith(origins.XBT+"/")||url.startsWith("https://mempool.kilombino.com/api/")
        ))throw new Unavailable();
        throw error;
      });
    if (response.status===429) {
      const base=[...Object.values(origins),btcFallback].find(origin=>url.startsWith(origin+"/"));
      if (base) cooldowns.set(base,Date.now()+45000);
    }
    if (response.status===429||response.status===408||response.status>=500) throw new Unavailable();
    check(response.ok && Number(response.headers.get("Content-Length"))<=limit);
    const reader=response.body.getReader(), chunks=[];
    let size=0;
    while (true) {
      const {done,value}=await reader.read();
      if (done) break;
      size+=value.length;
      check(size<=limit);
      chunks.push(value);
    }
    const raw=new Uint8Array(size);
    let at=0;
    for (const chunk of chunks) { raw.set(chunk,at); at+=chunk.length; }
    return raw;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function mapLimit(list,fn,limit=4) {
  const out=[];
  let next=0;
  async function run() {
    while (next<list.length) {
      const i=next++;
      try { out[i]=await fn(list[i],i); }
      catch (e) { next=list.length; throw e; }
    }
  }
  await Promise.all(Array.from({length:Math.min(limit,list.length)},run));
  return out;
}

function statusHeight(status) {
  check(typeof status.confirmed==="boolean");
  if (!status.confirmed) return 0;
  check(integer(status.block_height,1,0x7fffffff) && hash(status.block_hash));
  return status.block_height;
}
export async function esplora(coin,origin=origins[coin]) {
  if(remaining(origin))throw new Unavailable();
  const base=origin+"/";
  const get=async (path,limit)=>{
    try{return await read(base+path,undefined,limit,coin==="BTC"?25000:12000)}
    catch(e){
      if(coin==="BTC"&&(e instanceof TypeError||e.name==="AbortError"||e instanceof Unavailable)){
        cooldowns.set(origin,Date.now()+45000);
        throw new Unavailable();
      }
      throw e;
    }
  };
  const json=async path=>JSON.parse(await get(path));
  const idAt=async h=>{
    check(integer(h,0,0x7fffffff));
    const id=await get("block-height/"+h);
    check(hash(id));
    return id;
  };
  const header=async h=>{
    const id=await idAt(h), s=await get("block/"+id+"/header");
    const family=coin==="XBT" && h<961640 ? "BTC" : coin;
    check((await decode(family,h,s)).digest===id);
    return s;
  };
  check(await idAt(0)===genesis[coin]);
  if (coin!=="LTC") {
    const s=await header(961640);
    if (coin==="XBT") check((await decode(coin,961640,s)).digest===fork);
  }
  const latest=await json("blocks");
  // Keep ten-block requests compatible with electrs. The XBT mempool API
  // returns up to 15 entries, of which we only consume the requested range.
  const pageLimit=coin==="XBT"?15:10;
  check(Array.isArray(latest) && integer(latest.length,1,pageLimit));
  const {height,id:tip}=latest[0];
  check(integer(height,1,0x7fffffff) && hash(tip));
  if (coin==="LTC") {
    const b=await decode(coin,height,wire(latest[0],coin));
    check(b.digest===tip && Math.abs(Date.now()/1000-b.time)<7200);
  }
  // Electrum uses reversed SHA-256. These Esplora APIs use digest order.
  const path=key=>{
    check(hash(key));
    return "scripthash/"+reverse(key);
  };
  const tx=id=>{
    check(hash(id));
    return "tx/"+id;
  };
  const stats=async key=>{
    const {chain_stats:c,mempool_stats:m}=await json(path(key));
    check([c,m].every(s=>integer(s.tx_count,0,0x7fffffff)));
    return {c,m,count:c.tx_count+m.tx_count};
  };
  return {
    height,tip,header,close(){},
    txStatus:id=>json(tx(id)+"/status"),
    latestTip:()=>get("blocks/tip/hash"),
    async batch(lo,n) {
      check(integer(lo,1,height) && integer(n,1,512) && lo+n-1<=height);
      const ends=[];
      for (let h=lo+n-1;h>=lo;h-=10) ends.push(h);
      const pages=await mapLimit(ends,async h=>{
        const page=h===height ? latest : await shared(base+"blocks/"+h,()=>json("blocks/"+h));
        const len=Math.min(10,h-lo+1);
        check(Array.isArray(page) && integer(page.length,len,pageLimit));
        return page.slice(0,len).map((b,i)=>{
          check(b.height===h-i);
          return wire(b,coin);
        });
      });
      return pages.flat().reverse();
    },
    async confirmed(key) {
      const {c}=await stats(key);
      check(integer(c.funded_txo_sum,0,Number.MAX_SAFE_INTEGER) &&
            integer(c.spent_txo_sum,0,c.funded_txo_sum));
      return c.funded_txo_sum-c.spent_txo_sum;
    },
    async used(key) { return (await stats(key)).count>0; },
    async history(key,max=128) {
      const {c,m,count}=await stats(key);
      check(count<=max && m.tx_count<=50);
      const rows=[];
      const append=(items,confirmed)=>{
        check(Array.isArray(items) && items.length>0 && items.length+rows.length<=count);
        for (const item of items) {
          check(hash(item.txid) && item.status.confirmed===confirmed);
          rows.push({tx_hash:item.txid,height:statusHeight(item.status)});
        }
      };
      let after="";
      while (rows.length<c.tx_count) {
        append(await json(path(key)+"/txs/chain"+after),true);
        after="/"+rows.at(-1).tx_hash;
      }
      check(rows.length===c.tx_count);
      rows.reverse();
      if (m.tx_count) append(await json(path(key)+"/txs/mempool"),false);
      check(rows.length===count);
      return rows;
    },
    async unspent(key) {
      const items=await json(path(key)+"/utxo");
      check(Array.isArray(items) && items.length<=512);
      return items.map(x=>({tx_hash:x.txid,tx_pos:x.vout,value:x.value,height:statusHeight(x.status)}));
    },
    proof:id=>json(tx(id)+"/merkle-proof"),
    // Settlement can inspect whole blocks including large transactions.
    // Wallet "previous" retains its smaller native message bound.
    raw:id=>get(tx(id)+"/hex",8000000),
    broadcast:raw=>read(base+"tx",raw,4096),
    async rate() {
      if (coin==="BTC") {
        const rates=await json("fee-estimates");
        check(typeof rates[6]==="number" && rates[6]>0);
        return Math.ceil(Math.max(1,rates[6])*1000);
      }
      const r=await json("v1/fees/recommended");
      check([r.hourFee,r.minimumFee].every(n=>typeof n==="number" && n>0));
      return Math.ceil(Math.max(r.hourFee,r.minimumFee)*1000);
    }
  };
}

export function wsURL(endpoint) {
  check(typeof endpoint==="string" && endpoint.length<=300);
  const legacy=/^([a-z0-9.-]+|\[[0-9a-f:]+\]):([1-9]\d{0,4}):s$/.exec(endpoint);
  if (legacy) endpoint="wss://"+legacy[1]+":"+legacy[2]+"/";
  // Match the literal authority before URL parsing can normalize alternate IP forms.
  const local=/^ws:\/\/(?:localhost|127\.0\.0\.1):[1-9]\d{0,4}(?:\/[a-zA-Z0-9._/-]*)?$/.test(endpoint);
  check(local || /^wss:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::[1-9]\d{0,4})?(?:\/[a-zA-Z0-9._/-]*)?$/.test(endpoint));
  const url=new URL(endpoint);
  check(!url.hostname.includes("..") && !url.port.startsWith("0") && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(endpoint));
  return url.href;
}

export async function walletServer(coin,endpoint,operation,timeout) {
  const net=await connect(coin,endpoint,timeout);
  try { return await operation(net,net.broadcast); }
  finally { net.close(); }
}

// One socket for the lifetime of a request. No reconnects, provider switching
// or automatic retries, especially after an uncertain broadcast.
const feeCache=new Map();
export function validStatus(value) {
  return value===null || typeof value==="string" && /^[0-9a-f]{64}$/.test(value);
}
export function boundedRate(estimate,relay) {
  check(Number.isFinite(estimate)&&estimate>=0&&Number.isFinite(relay)&&relay>=0);
  const rate=Math.max(1000,Math.round(Math.max(estimate,relay)*1e8));
  check(integer(rate,1000,100000));
  return rate;
}
class EstimateUnavailable extends Error {}
async function electrum(coin,endpoint,publicServer=false,timeout=45000) {
  const ws=new WebSocket(wsURL(endpoint));
  ws.binaryType="arraybuffer";
  let serial=0, stopped=false, stage="socket",failure;
  const pending=new Map();
  let currentTip;
  const timer=setTimeout(close,timeout);
  function close(invalid=false) {
    if (stopped) return;
    stopped=true;
    clearTimeout(timer);
    failure=invalid?Error("Invalid Electrum response"):new Unavailable("Electrum unavailable");
    for (const {reject} of pending.values()) reject(failure);
    pending.clear();
    ws.close();
  }
  ws.onerror=ws.onclose=()=>close();
  ws.onmessage=event=>{
    try {
      const data=event.data;
      check((typeof data==="string" ? data.length : data.byteLength)<=900000);
      const text=typeof data==="string" ? data : new TextDecoder("utf-8",{fatal:true}).decode(data);
      for (const line of text.trim().split("\n")) {
        const msg=JSON.parse(line);
        if (msg.id==null && typeof msg.method==="string") {
          const p=msg.params;
          check(Array.isArray(p));
          if(msg.method==="blockchain.headers.subscribe"){
            check(p.length===1 && integer(p[0]?.height,1,0x7fffffff));
            // Restart reads against a coherent tip on the next pass.
            check(p[0].height===currentTip?.height && p[0].hex===currentTip.hex);
          }else if(msg.method==="blockchain.scripthash.subscribe"){
            check(p.length===2 && hash(p[0]) && validStatus(p[1]));
          }
          continue;
        }
        if(msg.error && pending.get(msg.id)?.method==="blockchain.estimatefee"){
          check(integer(msg.id,1,serial)&&msg.result==null&&Number.isInteger(msg.error.code));
          pending.get(msg.id).reject(new EstimateUnavailable());
          pending.delete(msg.id);
          continue;
        }
        if(msg.error&&integer(msg.id,1,serial)&&pending.has(msg.id)&&msg.result==null&&
            Number.isInteger(msg.error.code)&&["blockchain.transaction.get","blockchain.transaction.get_merkle",
              "blockchain.scripthash.get_history","blockchain.block.headers"].includes(pending.get(msg.id).method)){
          close();
          return;
        }
        check(integer(msg.id,1,serial) && pending.has(msg.id) && !msg.error && "result" in msg);
        pending.get(msg.id).resolve(msg.result);
        pending.delete(msg.id);
      }
    } catch { close(true); }
  };
  const ask=(method,...params)=>new Promise((resolve,reject)=>{
    if(stopped)throw failure;
    check(ws.readyState===1);
    const id=++serial;
    pending.set(id,{resolve,reject,method});
    ws.send(JSON.stringify({id,jsonrpc:"2.0",method,params})+"\n");
  });
  try {
    await new Promise((resolve,reject)=>{
      pending.set(0,{reject});
      ws.onopen=()=>{pending.delete(0);resolve();};
    });
    stage="protocol";
    // Public electrs-pruned negotiates 1.8. Private BLAKE2b Fulcrum
    // implementations can serve full v2 headers at 1.6 or 1.7.
    const requested=coin!=="XBT"?"1.4":publicServer?"1.8":["1.4","1.8"];
    const version=await ask("server.version","Paperclip",requested);
    check(Array.isArray(version) && typeof version[1]==="string");
    const protocol=version[1];
    check(Array.isArray(requested)?/^1\.(4(\.[0-3])?|[5-8](\.0)?)$/.test(protocol):protocol===requested);
    stage="chain";
    const header=h=>ask("blockchain.block.header",h);
    const [features,split,{height,hex}]=await Promise.all([
      ask("server.features"),coin==="LTC"?null:header(961640),ask("blockchain.headers.subscribe")
    ]);
    check(features.genesis_hash===genesis[coin] && (features.hash_function??"sha256")==="sha256");
    if (coin!=="LTC") {
      const b=await decode(coin,961640,split);
      if (coin==="XBT") check(b.digest===fork);
    }
    check(integer(height,1,0x7fffffff));
    currentTip={height,hex};
    const head=await decode(coin,height,hex);
    if (coin==="LTC") check(Math.abs(Date.now()/1000-head.time)<7200);
    const tip=head.digest;
    const history=key=>ask("blockchain.scripthash.get_history",key);
    return {
      height,tip,header,history,close,protocol,parallel:20,
      async batch(lo,n) {
        const {hex,headers,count}=await ask("blockchain.block.headers",lo,n);
        const width=coin==="XBT" ? 328 : 160;
        check(integer(count,Math.min(64,n),n));
        if (headers!==undefined) {
          check(hex===undefined && Array.isArray(headers) && headers.length===count);
          for (const item of headers) bytes(item,width/2);
          return headers;
        }
        bytes(hex,count*width/2);
        return Array.from({length:count},(_,i)=>hex.slice(i*width,(i+1)*width));
      },
      async status(key) {
        if(publicServer)return; // The public bridge supports only one-shot script reads.
        const status=await ask("blockchain.scripthash.subscribe",key);
        check(validStatus(status));
        return status;
      },
      async confirmed(key) {
        const {confirmed,unconfirmed}=await ask("blockchain.scripthash.get_balance",key);
        check(Number.isSafeInteger(confirmed)&&confirmed>=0&&Number.isSafeInteger(unconfirmed));
        return confirmed;
      },
      async used(key) {
        const rows=await history(key);
        check(Array.isArray(rows));
        return rows.length>0;
      },
      unspent:key=>ask("blockchain.scripthash.listunspent",key),
      proof:(id,h)=>ask("blockchain.transaction.get_merkle",id,h),
      raw:id=>ask("blockchain.transaction.get",id,false),
      broadcast:raw=>ask("blockchain.transaction.broadcast",raw),
      async rate() {
        const k=coin+"|"+endpoint;
        const [estimate,relay]=await Promise.all([
          ask("blockchain.estimatefee",6).catch(error=>{
            const cached=feeCache.get(k),age=Date.now()-cached?.time;
            if(!(error instanceof EstimateUnavailable&&age>=0&&age<60000&&cached.tip===tip))throw error;
            return cached;
          }),ask("blockchain.relayfee")]);
        if(estimate && estimate===feeCache.get(k)){
          const cached=feeCache.get(k);
          check(cached?.tip===tip&&Date.now()-cached.time<60000);
          return boundedRate(cached.estimate,relay);
        }
        const rate=boundedRate(estimate,relay);
        if(feeCache.size>=16)feeCache.delete(feeCache.keys().next().value);
        feeCache.set(k,{time:Date.now(),tip,estimate});
        return rate;
      }
    };
  } catch (e) {
    close();
    const error=e instanceof Unavailable?new Unavailable("Electrum connection failed"):new Error("Electrum connection failed");
    throw Object.assign(error,{stage});
  }
}

export function connect(coin,endpoint,timeout) {
  check(Object.hasOwn(defaults,coin));
  // Existing saved public selections retain their identifiers. Custom WebSocket
  // connections always go directly to the selected host, even on failure.
  if (endpoint!==defaults[coin]) return electrum(coin,endpoint,false,timeout);
  if (coin==="LTC") return esplora(coin);
  return electrum(coin,"wss://dex.paperclip-xbt.xyz/electrum/"+coin.toLowerCase(),true,timeout);
}
