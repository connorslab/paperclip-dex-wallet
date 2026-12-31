// Require two independent observations, including on a rate-limited read.
import {check,hash,integer,reverse,sha} from "./bytes.mjs";
import {origins} from "./blocks.mjs";
import {mapLimit,read,Unavailable,independentXbtRead,defaults} from "./transport.mjs";
import {parseTransaction} from "./transaction.mjs";

export const xbtPeer="https://mempool.kilombino.com/api/";
const primary=origins.XBT+"/";
const json=async url=>JSON.parse(await read(url,undefined,4000000));

function references(tx,script) {
  check(hash(tx.txid)&&Array.isArray(tx.vin)&&Array.isArray(tx.vout));
  const funds=[],spends=[];
  tx.vout.forEach((out,index)=>{
    if(out.scriptpubkey===script){
      check(integer(index,0,65535)&&integer(out.value,0,2100000000000000));
      funds.push({index,value:out.value});
    }
  });
  tx.vin.forEach((input,vin)=>{
    if(input.prevout?.scriptpubkey===script){
      check(hash(input.txid)&&integer(input.vout,0,65535)&&integer(input.prevout.value,0,2100000000000000));
      spends.push({vin,txid:input.txid,index:input.vout,value:input.prevout.value});
    }
  });
  check(funds.length+spends.length>0);
  return {txid:tx.txid,funds,spends};
}

async function list(base,key,script) {
  // Both Electrum adapters return a reversed hash and a combined
  // history. Use the pending count even when TXO counters are zero.
  const path=base+"scripthash/"+key;
  const stats=await json(path);
  check(stats.scripthash===reverse(key));
  const count=stats.mempool_stats.tx_count;
  check(integer(count,0,50));
  // Never classify a partial report of pending transactions as unavailable.
  let rows;
  try{rows=await json(path+"/txs")}
  catch(error){check(count===0);throw error}
  check(Array.isArray(rows)&&rows.length<=75);
  const seen=new Set(),pending=[];
  for(const row of rows){
    check(hash(row.txid)&&!seen.has(row.txid)&&typeof row.status.confirmed==="boolean");
    seen.add(row.txid);
    if(!row.status.confirmed)pending.push(references(row,script));
  }
  check(pending.length===count);
  return pending.sort((a,b)=>a.txid.localeCompare(b.txid));
}

// Electrum cannot replace a full absence scan. Only use it for a known
// confirmed contract, with no pending activity on either surviving index.
export async function confirmQuietLock(net,key,{tip,height,txid,index,amount}){
  check(hash(tip)&&net.tip===tip&&integer(height,1,net.height)&&hash(txid)&&
    integer(index,0,65535)&&typeof amount==="bigint"&&amount>0n);
  const [history,unspent]=await Promise.all([net.history(key),net.unspent(key)]);
  check(Array.isArray(history)&&history.length>0&&history.length<=128&&
    history.every(r=>hash(r.tx_hash)&&integer(r.height,1,net.height))&&
    new Set(history.map(r=>r.tx_hash)).size===history.length&&
    history.some(r=>r.tx_hash===txid&&r.height===height));
  check(Array.isArray(unspent)&&unspent.length<=128&&unspent.every(r=>
    hash(r.tx_hash)&&integer(r.tx_pos,0,65535)&&integer(r.height,1,net.height)&&
    integer(r.value,1,2100000000000000)));
  const matches=unspent.filter(r=>r.tx_hash===txid&&r.tx_pos===index);
  check(matches.length===1&&matches[0].height===height&&BigInt(matches[0].value)===amount);
}

export async function snapshot(script,lock) {
  check(typeof script==="string"&&script.length>0&&script.length<=20000);
  const key=await sha(script);
  async function observe(base){
    try{return await list(base,key,script)}
    catch(error){
      if(!lock||!(error instanceof Unavailable||error.name==="AbortError"))throw error;
      return null;
    }
  }
  const [a,b]=await Promise.all([observe(primary),observe(xbtPeer)]);
  if(a&&b){
    check(JSON.stringify(a)===JSON.stringify(b));
    return a;
  }
  check((a??b)?.length===0);
  const {servers={}}=await (globalThis.browser??chrome).storage.local.get("servers");
  // Do not redirect a custom server selection or count an unknown operator twice.
  check(!servers.XBT||servers.XBT===defaults.XBT);
  await independentXbtRead(a?"Lazarus":"Kilombino",net=>confirmQuietLock(net,reverse(key),lock));
  return [];
}

export async function pendingTransactions(net,script,rows,confirmed,budget) {
  const used=new Set();
  const parsed=await mapLimit(rows,async row=>{
    budget();
    check(!confirmed.has(row.txid));
    const tx=await parseTransaction(await net.raw(row.txid),row.txid);
    check(!tx.coinbase&&tx.outputs.reduce((n,o)=>n+o.amount,0n)<=2100000000000000n);
    for(const input of tx.inputs){
      const key=input.txid+":"+input.vout;
      check(!used.has(key));
      used.add(key);
    }
    const outputs=tx.outputs.flatMap((o,index)=>o.script===script?[{index,value:Number(o.amount)}]:[]);
    check(JSON.stringify(outputs)===JSON.stringify(row.funds));
    for(const ref of row.spends){
      const input=tx.inputs[ref.vin];
      check(input?.txid===ref.txid&&input.vout===ref.index);
    }
    return tx;
  });
  // Validate spend-only entries against the actual parent output, including
  // parents older than the anchor. Never infer a match from JSON prevout data.
  const parents=new Map(parsed.map(tx=>[tx.txid,tx]));
  const refs=rows.flatMap(row=>row.spends);
  await mapLimit([...new Set(refs.map(r=>r.txid))],async id=>{
    budget();
    if(!parents.has(id))parents.set(id,await parseTransaction(await net.raw(id),id));
  });
  for(const r of refs){
    const out=parents.get(r.txid).outputs[r.index];
    check(out?.script===script&&out.amount===BigInt(r.value));
  }
  return parsed;
}
