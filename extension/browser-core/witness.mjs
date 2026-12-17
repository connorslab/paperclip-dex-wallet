import {connect,defaults,read,readBlock,mapLimit} from '../browser-net/transport.mjs';
import {origins} from '../browser-net/blocks.mjs';
import {decode,verify,proof,minimum} from '../browser-net/headers.mjs';
import {check,hash,hex,integer,reverse,txHash,sha} from '../browser-net/bytes.mjs';
import {blockTransactions,parseTransaction} from '../browser-net/transaction.mjs';
import {xbtPeer,snapshot,pendingTransactions} from '../browser-net/xbt-index.mjs';
import {ltc,readiness as ltcReady} from '../browser-ltc/index.mjs';

const lookup=async (coin,path,max)=>JSON.parse(await read(origins[coin]+'/'+path,undefined,max));
const keyFor=async s=>reverse(await sha(s));
const btcPeer='https://mempool.space/api/';
async function currentTip(coin,tip){
  const bases=[origins[coin]+'/'];
  bases.push(coin==='BTC'?btcPeer:xbtPeer);
  await Promise.all(bases.map(async base=>check(await read(base+'blocks/tip/hash')===tip)));
}
async function root(ids){
  check(Array.isArray(ids)&&ids.length>0&&ids.length<=32768&&new Set(ids).size===ids.length&&ids.every(hash));
  let layer=ids;
  while(layer.length>1){
    if(layer.length%2)layer.push(layer.at(-1));
    layer=await mapLimit(layer.filter((_,i)=>i%2===0),async (v,i)=>txHash(reverse(v)+reverse(layer[i*2+1])),12);
  }
  return layer[0];
}
// Cache only complete blocks authenticated against the selected header chain.
// Never cache mempool snapshots, availability or fee decisions.
const recent=new Map();
let cachedBytes=0;
async function fullBlock(block,height){
  if(recent.has(block.digest))return recent.get(block.digest).data;
  const raw=await readBlock(origins.XBT+'/block/'+block.digest+'/raw');
  const header=await decode('XBT',height,hex(raw.subarray(0,164)));
  check(header.digest===block.digest&&header.root===block.root);
  const data=await blockTransactions(raw);
  check(await root(data.map(tx=>tx.txid))===block.root);
  if(!recent.has(block.digest)){
    recent.set(block.digest,{data,size:raw.length});
    cachedBytes+=raw.length;
    while(recent.size>32||cachedBytes>8000000){
      const oldest=recent.keys().next().value;
      cachedBytes-=recent.get(oldest).size;
      recent.delete(oldest);
    }
  }
  return data;
}
async function confirmedHistory(chain,start,inspect,budget){
  check(integer(start,minimum.XBT,chain.height)&&chain.height-start<=2048);
  const confirmed=new Set();
  for(let first=start;first<=chain.height;first+=4){
    budget();
    const heights=Array.from({length:Math.min(4,chain.height-first+1)},(_,i)=>first+i);
    const batch=await mapLimit(heights,async h=>{
      const block=chain.blocks.get(h);
      check(block&&hash(block.digest));
      return fullBlock(block,h);
    });
    batch.forEach((txs,i)=>{
      for(const tx of txs){
        check(!confirmed.has(tx.txid));
        confirmed.add(tx.txid);
        inspect(tx,heights[i]);
      }
    });
  }
  return confirmed;
}

const pointKey=(txid,index)=>txid+':'+index;
async function fullPool(net,confirmed,script,points,rows,budget){
  // A small pool still gets the full raw scan. A failure is never a
  // reason to switch modes. Only an explicit oversized count selects indexing.
  const summary=await lookup('XBT','mempool');
  check(integer(summary.count,0,Number.MAX_SAFE_INTEGER));
  if(summary.count>2000)return;
  const ids=await lookup('XBT','mempool/txids',8000000);
  check(Array.isArray(ids)&&ids.length===summary.count&&new Set(ids).size===ids.length&&
    ids.every(id=>hash(id)&&!confirmed.has(id)));
  const indexed=new Set(rows.map(r=>r.txid));
  check(rows.every(r=>ids.includes(r.txid)));
  const inputs=new Set();
  await mapLimit(ids,async id=>{
    budget();
    const tx=await parseTransaction(await net.raw(id),id);
    check(!tx.coinbase&&tx.outputs.reduce((sum,o)=>sum+o.amount,0n)<=2100000000000000n);
    if(tx.outputs.some(o=>o.script===script))check(indexed.has(id));
    for(const input of tx.inputs){
      const key=pointKey(input.txid,input.vout);
      check(!inputs.has(key));
      inputs.add(key);
      if(points.has(key))check(indexed.has(id));
    }
  });
  const [after,last]=await Promise.all([lookup('XBT','mempool/txids',8000000),lookup('XBT','mempool')]);
  check(Array.isArray(after)&&last.count===ids.length&&after.length===ids.length&&
    JSON.stringify(after.sort())===JSON.stringify(ids.sort()));
}

async function history(net,chain,start,script,budget,target){
  const matches=[],points=new Map(),local=new Map();
  function add(txid,index,height,amount,coinbase){
    check(integer(index,0,65535)&&matches.length<65536);
    const key=pointKey(txid,index);
    check(!points.has(key));
    const point={txid,index,height,amount,coinbase};
    points.set(key,point);
    matches.push({txid,index,height});
  }
  function inputs(tx,height){
    tx.inputs.forEach((input,vin)=>{
      const key=pointKey(input.txid,input.vout);
      if(!points.has(key))return;
      check(!local.has(key));
      local.set(key,{txid:tx.txid,vin,height});
    });
  }
  const wanted=(id,index)=>!target||(id===target.txid&&index===target.index);
  const [before,confirmed]=await Promise.all([
    snapshot(script),
    confirmedHistory(chain,start,(tx,h)=>{
      inputs(tx,h);
      tx.outputs.forEach((o,index)=>{
        if(o.script===script&&wanted(tx.txid,index))add(tx.txid,index,h,o.amount,tx.coinbase);
      });
    },budget)
  ]);
  if(target)check(points.has(pointKey(target.txid,target.index)));
  // Discover all pending outpoints before interpreting any inputs. A child
  // may appear first. Earlier parents are checked but are not scan matches.
  for(const row of before){
    for(const f of row.funds)if(wanted(row.txid,f.index))add(row.txid,f.index,0,BigInt(f.value),false);
  }
  for(const row of before)for(const ref of row.spends){
    const key=pointKey(ref.txid,ref.index);
    if(!points.has(key))points.set(key,{txid:ref.txid,index:ref.index});
  }
  const reports=()=>mapLimit([...points.values()],p=>{
    budget();
    return availability('XBT',chain,p.txid,p.index);
  });
  const first=await reports();
  const pending=await pendingTransactions(net,script,before,confirmed,budget);
  for(const tx of pending)inputs(tx,0);
  await fullPool(net,confirmed,script,points,before,budget);
  budget();
  const [after,last]=await Promise.all([snapshot(script),reports()]);
  check(JSON.stringify(before)===JSON.stringify(after));
  let i=0;
  for(const [key,point] of points){
    const found=local.get(key),a=first[i],b=last[i++];
    for(const r of [a,b]){
      check(r.spent===Boolean(found));
      if(found)check(r.txid===found.txid&&r.vin===found.vin&&r.status.confirmed===(found.height>0)&&
        (!found.height||r.status.block_height===found.height));
    }
    point.spent=b;
  }
  return {points,matches};
}

async function scan(net,chain,{anchor,script,type},budget){
  check(chain.blocks.get(anchor.height)?.digest===anchor.hash);
  const {matches,points}=await history(net,chain,anchor.height,script,budget);
  if(type==='xbt-lock-scan')return {anchor,script,matches};
  check(matches.length===1);
  const [{txid,index,height}]=matches;
  const point=points.get(pointKey(txid,index));
  check(!point.coinbase&&!point.spent.spent);
  const utxos=await net.unspent(await keyFor(script));
  const hits=utxos.filter(o=>o.tx_hash===txid&&o.tx_pos===index);
  check(hits.length===1&&hits[0].height===height&&integer(hits[0].value,1,2100000000000000)&&
    BigInt(hits[0].value)===point.amount);
  return {coin:'XBT',txid,index,script,amount:String(point.amount),count:height?chain.height-height+1:0};
}
async function availability(coin,chain,txid,index){
  const path='tx/'+txid+'/outspend/'+index;
  const reads=[lookup(coin,path)];
  reads.push(read((coin==='BTC'?btcPeer:xbtPeer)+path).then(JSON.parse));
  const reports=await Promise.all(reads);
  const [first]=reports;
  for(const r of reports){
    check(typeof r.spent==='boolean'&&r.spent===first.spent);
    if(!r.spent){
      check(r.txid===undefined&&r.vin===undefined&&r.status===undefined);
      continue;
    }
    check(hash(r.txid)&&r.txid===first.txid&&integer(r.vin,0,99999)&&r.vin===first.vin&&
      typeof r.status.confirmed==='boolean'&&r.status.confirmed===first.status.confirmed);
    if(r.status.confirmed){
      const h=r.status.block_height;
      check(integer(h,minimum[coin],chain.height)&&h===first.status.block_height&&
        hash(r.status.block_hash)&&r.status.block_hash===chain.blocks.get(h)?.digest);
    }else check(r.status.block_height===undefined&&r.status.block_hash===undefined);
  }
  return first;
}
async function output(net,chain,coin,{type,txid,index,height},budget){
  check(hash(txid)&&integer(index,0,65535));
  const status=await lookup(coin,'tx/'+txid+'/status');
  const at=status.block_height;
  check(status.confirmed===true&&integer(at,minimum[coin],chain.height)&&chain.blocks.get(at)?.digest===status.block_hash);
  const spend=type.endsWith('-spend'), count=type==='swap-confirmations';
  if(spend)check(height===at);
  const depth=chain.height-at+1;
  check(count||depth>=6);
  const [raw,origin,path]=await Promise.all([net.raw(txid),net.header(at),proof(net,chain,coin,txid,at)]);
  check((await decode(coin,at,origin)).digest===status.block_hash);
  const tx=await parseTransaction(raw,txid),out=tx.outputs[index];
  check(out&&tx.coinbase===(path.pos===0)&&(!tx.coinbase||(!spend&&!count)));
  check(tx.outputs.reduce((sum,o)=>sum+o.amount,0n)<=2100000000000000n);
  const {pos,branch,parentMtp}=path;
  let spent;
  if(coin==='XBT'&&!count){
    const {points}=await history(net,chain,at,out.script,budget,{txid,index});
    const point=points.get(pointKey(txid,index));
    check(point.height===at&&point.amount===out.amount&&point.coinbase===tx.coinbase);
    spent=point.spent;
  }else spent=await availability(coin,chain,txid,index);
  if(spent.spent&&spent.status.confirmed)check(spent.status.block_height>=at);
  const utxo=[!spent.spent||!spent.status.confirmed,!spent.spent];
  check(!out.script.startsWith('6a'));
  if(!spend)check(utxo.every(Boolean));
  if(count)return {coin,txid,index,count:depth};
  if(coin==='BTC'&&spent.spent){
    const other=await parseTransaction(await net.raw(spent.txid),spent.txid);
    const input=other.inputs[spent.vin];
    check(!other.coinbase&&input?.txid===txid&&input.vout===index);
    if(spent.status.confirmed)check((await proof(net,chain,coin,spent.txid,spent.status.block_height)).pos>0);
  }
  check(integer(parentMtp,1,chain.mtp));
  return {txid,index,origin,raw,block:status.block_hash,amount:String(out.amount),script:out.script,
    pos,branch,depth,parentMtp,tipMtp:chain.mtp,utxo,coinbase:tx.coinbase};
}
function perKvb(rate){
  check(typeof rate==='number'&&rate>0&&rate<=1000);
  return Math.ceil(rate*1000);
}
async function policy(coin){
  // Blockstream has fee-estimates, but no v1/fees/recommended endpoint.
  const [estimates,fees]=await Promise.all([
    lookup(coin,'fee-estimates'),
    read((coin==='BTC'?btcPeer:origins.XBT+'/')+'v1/fees/recommended').then(JSON.parse)
  ]);
  const floor=Math.max(coin==='BTC'?1000:1,perKvb(fees.minimumFee));
  const rate=Math.max(floor,perKvb(estimates[6]),perKvb(fees.hourFee));
  return {floor,rate};
}
async function observe(coin,msg,selected,budget){
  const net=await connect(coin,defaults[coin]);
  try{
    const chain=await verify(net,coin);
    budget();
    check(Math.abs(Date.now()/1000-chain.blocks.get(chain.height).time)<7200);
    const row={chain:coin,height:chain.height,hash:chain.tip,headerVerified:true};
    if(msg.type!=='swap-confirmations')Object.assign(row,await policy(coin));
    if(selected)Object.assign(row,msg.type.startsWith('xbt-lock-')?await scan(net,chain,msg,budget):await output(net,chain,coin,msg,budget));
    return row;
  }finally{net.close()}
}
function exact(obj,fields){
  check(obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===fields.length&&
    fields.every(k=>Object.hasOwn(obj,k)));
}
export async function witness(request){
  const msg=structuredClone(request);
  check(typeof msg.type==='string');
  if(msg.type==='ltc-ready')return ltcReady();
  const count=msg.type==='swap-confirmations',preview=msg.type==='xbt-lock-preview';
  check(count||preview||msg.type==='tips'||msg.type==='xbt-lock-scan'||/^(btc|xbt|ltc)-(output|spend)$/.test(msg.type));
  const coin=count?msg.coin:msg.type==='tips'?null:msg.type.slice(0,3).toUpperCase();
  if(coin==='LTC')return ltc(msg);
  check(coin===null||['BTC','XBT'].includes(coin));
  if(msg.type==='tips')exact(msg,['type']);
  else if(msg.type.startsWith('xbt-lock-')){
    exact(msg,['type','anchor','script']);
    exact(msg.anchor,['height','hash']);
    check(integer(msg.anchor.height,minimum.XBT,9999999)&&hash(msg.anchor.hash)&&
      typeof msg.script==='string'&&/^0014[0-9a-f]{40}$/.test(msg.script));
  }else{
    const fields=['type','txid','index'];
    if(count)fields.push('coin');
    if(msg.type.endsWith('-spend')){
      fields.push('height');
      check(integer(msg.height,minimum[coin],9999999));
    }
    exact(msg,fields);
    check(hash(msg.txid)&&integer(msg.index,0,65535));
  }
  const observed=Date.now(),start=performance.now();
  const budget=()=>check(performance.now()-start<=24000&&integer(Date.now()-observed,0,25000));
  const single=count||preview;
  const rows=await Promise.all((single?[coin]:['XBT','BTC']).map(c=>observe(c,msg,c===coin,budget)));
  budget();
  // Recheck both tips after the slowest observation, including a full scan.
  await Promise.all(rows.map(r=>currentTip(r.chain,r.hash)));
  budget();
  if(single){
    const {txid,index,count,script,amount}=rows[0];
    return {observed,coin,txid,index,count,...(preview?{script,amount}:{})};
  }
  return {observed,XBT:rows[0],BTC:rows[1]};
}
