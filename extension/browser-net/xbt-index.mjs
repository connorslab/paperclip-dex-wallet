// Public XBT script index. Both providers are mandatory for each observation.
import {check,hash,integer,reverse,sha} from "./bytes.mjs";
import {origins} from "./blocks.mjs";
import {mapLimit,read} from "./transport.mjs";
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
  // Kilombino's Electrum adapter returns a reversed hash and a combined
  // history. Its tx_count is populated even when its TXO counters are zero.
  const path=base+"scripthash/"+key;
  const [stats,rows]=await Promise.all([json(path),json(path+(base===primary?"/txs/mempool":"/txs"))]);
  check(stats.scripthash===(base===primary?key:reverse(key)));
  const count=stats.mempool_stats.tx_count;
  check(integer(count,0,50)&&Array.isArray(rows)&&rows.length<=75);
  const seen=new Set(),pending=[];
  for(const row of rows){
    check(hash(row.txid)&&!seen.has(row.txid)&&typeof row.status.confirmed==="boolean");
    seen.add(row.txid);
    if(row.status.confirmed)check(base!==primary);
    else pending.push(references(row,script));
  }
  check(pending.length===count);
  return pending.sort((a,b)=>a.txid.localeCompare(b.txid));
}

export async function snapshot(script) {
  check(typeof script==="string"&&script.length>0&&script.length<=20000);
  const key=await sha(script);
  const [a,b]=await Promise.all([list(primary,key,script),list(xbtPeer,key,script)]);
  check(JSON.stringify(a)===JSON.stringify(b));
  return a;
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
