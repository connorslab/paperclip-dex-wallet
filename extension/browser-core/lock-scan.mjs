// BTC/LTC EVM payer recovery only. An empty history, an RPC error, and an
// unsuccessful maker-output lookup can never establish confirmed absence.
import {bytes,check,hash,hex,integer,reverse,sha,txHash} from "../browser-net/bytes.mjs";
import {origins} from "../browser-net/blocks.mjs";
import {read,readBlock,mapLimit} from "../browser-net/transport.mjs";
import {cypher,shared} from "../browser-net/blockcypher.mjs";
import {blockTransactions} from "../browser-net/transaction.mjs";
import {segwit} from "../browser-net/segwit.mjs";

export async function root(ids){
  check(Array.isArray(ids)&&ids.length>0&&ids.length<=32768&&new Set(ids).size===ids.length&&ids.every(hash));
  let layer=ids;
  while(layer.length>1){
    if(layer.length%2)layer.push(layer.at(-1));
    layer=await mapLimit(layer.filter((_,i)=>i%2===0),async (v,i)=>txHash(reverse(v)+reverse(layer[i*2+1])),12);
  }
  return layer[0];
}

export async function inspectBlock(coin,raw,block,script){
  check((coin==="BTC"||coin==="LTC")&&hash(block.digest)&&hash(block.root));
  const header=hex(raw.subarray(0,80));
  check(await txHash(header)===block.digest&&reverse(header.slice(72,136))===block.root);
  const txs=await blockTransactions(raw,coin);
  check(await root(txs.map(t=>t.txid))===block.root);
  check(!txs.some(t=>t.outputs.some(o=>o.script===script)));
}

// A pending payment is a veto even if unconfirmed, spent or the wrong size.
// Read fresh before and after the block walk. Neither index result is cached.
export function checkIndexes(stats,account,key,address){
  check(stats.scripthash===key&&account.address===address);
  for(const group of [stats.chain_stats,stats.mempool_stats])
    for(const field of ["tx_count","funded_txo_count","funded_txo_sum","spent_txo_count","spent_txo_sum"])
      check(group[field]===0);
  for(const field of ["n_tx","unconfirmed_n_tx","final_n_tx","balance","unconfirmed_balance","final_balance","total_received","total_sent"])
    check(account[field]===0);
  for(const field of ["txrefs","unconfirmed_txrefs"])
    if(field in account)check(Array.isArray(account[field])&&account[field].length===0);
  check(!account.hasMore);
}

const inspected=new Set();
export async function lockScan(coin,chain,{anchor,script},until){
  const block=h=>coin==="BTC"?chain.blocks.get(h):chain.block(h);
  check(integer(chain.height,anchor.height,anchor.height+2048)&&
    block(anchor.height)?.digest===anchor.hash&&block(chain.height)?.digest===chain.tip);
  const key=await sha(script),address=segwit(bytes(script.slice(4),20),coin);
  const indexes=async()=>{
    check(performance.now()<until);
    const [status,account]=await Promise.all([
      read(origins[coin]+"/scripthash/"+key,undefined,8192),
      cypher("/addrs/"+address+"?limit=1",until,coin.toLowerCase())
    ]);
    checkIndexes(JSON.parse(status),account,key,address);
  };
  await indexes();
  // Include the anchor itself. Reuse only immutable authenticated work for
  // the exact same chain, block and script. Walk new fork blocks from scratch.
  for(let h=anchor.height;h<=chain.height;h+=2){
    check(performance.now()<until);
    await Promise.all([h,h+1].filter(i=>i<=chain.height).map(async i=>{
      const b=block(i);
      check(hash(b.digest)&&hash(b.root));
      const id=coin+":"+b.digest+":"+key;
      if(inspected.has(id))return;
      await shared("lock:"+id,async()=>{
        const raw=await readBlock(origins[coin]+"/block/"+b.digest+"/raw");
        await inspectBlock(coin,raw,b,script);
        if(inspected.size>=8192)inspected.delete(inspected.values().next().value);
        inspected.add(id);
      });
    }));
  }
  await indexes();
  return {anchor,script,matches:[]};
}
