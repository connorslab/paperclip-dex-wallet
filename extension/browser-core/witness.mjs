import {esplora,read,readBlock,mapLimit,Unavailable,btcPeerCoolingDown,defaults,walletServer} from '../browser-net/transport.mjs';
import {cypher,shared} from '../browser-net/blockcypher.mjs';
import {origins,btcFallback} from '../browser-net/blocks.mjs';
import {decode,verify,proof,minimum,lastHeight} from '../browser-net/headers.mjs';
import {check,hash,hex,integer,reverse,sha} from '../browser-net/bytes.mjs';
import {blockTransactions,parseTransaction} from '../browser-net/transaction.mjs';
import {xbtPeer,snapshot,pendingTransactions} from '../browser-net/xbt-index.mjs';
import {lockScan,root} from "./lock-scan.mjs";
import {canAnchor} from "./windows.mjs";
import {inclusion,transaction as ltcTransaction} from "../browser-ltc/proof.mjs";
import {START,END,verifyHeaders} from "../browser-ltc/headers.mjs";
import {ltc,lockChain,readiness as ltcReady} from '../browser-ltc/index.mjs';

const lookup=async (coin,path,max)=>JSON.parse(await read(origins[coin]+'/'+path,undefined,max));
const keyFor=async s=>reverse(await sha(s));
// Switch only on explicit service unavailability. Never retry bad data or a
// disagreement with a different witness. Keep the choice for this observation.
function btcPeer(until){
  let fallback=false;
  async function emzy(path){
    if(!fallback&&!btcPeerCoolingDown()){
      try{return await read(btcFallback+'/'+path)}
      catch(e){if(!(e instanceof Unavailable)&&e.name!=="AbortError")throw e}
    }
    fallback=true;
  }
  return {
    async estimates(chain){
      let data;
      try{data=await read(origins.BTC+"/fee-estimates",undefined,900000,6000)}
      catch(error){
        if(!(error instanceof Unavailable||error.name==="AbortError"))throw error;
        const head=await cypher("",until,"btc");
        check(head.name==="BTC.main"&&head.hash===chain.tip&&head.height===chain.height&&
          integer(head.medium_fee_per_kb,1,1000000));
        return {6:head.medium_fee_per_kb/1000};
      }
      return JSON.parse(data);
    },
    async fees(){
      const data=await emzy('v1/fees/recommended');
      return data===undefined?lookup('BTC','v1/fees/recommended'):JSON.parse(data);
    },
    async outspend(path,txid,index,at,chain,out,first){
      const data=await emzy(path);
      if(data!==undefined)return JSON.parse(data);
      const tx=await cypher('/txs/'+txid+'?limit=512',until,'btc');
      const other=tx.outputs?.[index];
      check(tx.hash===txid&&tx.double_spend===false&&tx.block_height===at&&
        tx.block_hash===chain.blocks.get(at).digest&&tx.confirmations===chain.height-at+1&&
        Array.isArray(tx.outputs)&&other?.script===out.script&&other.value===Number(out.amount));
      if(!Object.hasOwn(other,'spent_by'))return {spent:false};
      // The spender's raw input and inclusion proof are checked in output().
      check(hash(other.spent_by)&&first.spent===true&&other.spent_by===first.txid&&first.status.confirmed===true);
      return first;
    },
    async finish(row){
      const tip=await emzy('blocks/tip/hash');
      if(tip!==undefined)return check(tip===row.hash);
      const head=await cypher('',until,'btc');
      check(head.name==='BTC.main'&&head.hash===row.hash&&head.height===row.height);
      check(integer(head.low_fee_per_kb,1,1000000));
      if(row.rate!==undefined)row.rate=Math.max(row.rate,head.low_fee_per_kb);
    }
  };
}
async function currentTip(row,peer,allowAdvance){
  const tip=await read(origins[row.chain]+'/blocks/tip/hash');
  let head=row;
  if(tip!==row.hash){
    check(allowAdvance&&hash(tip));
    const blocks=await lookup(row.chain,'blocks');
    check(Array.isArray(blocks)&&blocks[0]?.id===tip&&integer(blocks[0].height,row.height+1,0x7fffffff));
    head={...row,hash:tip,height:blocks[0].height};
  }
  // A display count is never an unspent-output or signing proof.
  if(row.chain==='BTC')await peer?.finish(head);
  else check(await read(xbtPeer+'blocks/tip/hash')===tip);
  return head===row?[row]:[row,head];
}
// Cache only complete blocks authenticated against the selected header chain.
// Never cache mempool snapshots, availability or fee decisions.
const recent=new Map();
let cachedBytes=0;
// The full blocks expire quickly. For a known outpoint we can rule out
// spends in later verified blocks using only their input transaction IDs.
// Retain every txid for duplicate and mempool checks. No wallet identifiers,
// spend decisions or scripts are recorded in this index.
const summaries=new Map();
let entries=0;
function remember(digest,data){
  if(summaries.has(digest))return;
  const ids=data.map(tx=>tx.txid),parents=new Set();
  for(const tx of data)for(const input of tx.inputs)parents.add(input.txid);
  const size=ids.length+parents.size;
  summaries.set(digest,{ids,parents,size});
  entries+=size;
  while(entries>150000||summaries.size>2049){
    const first=summaries.keys().next().value;
    entries-=summaries.get(first).size;
    summaries.delete(first);
  }
}
async function fullBlock(block,height){
  if(recent.has(block.digest))return recent.get(block.digest).data;
  return shared('xbt-block:'+block.digest,()=>verifiedBlock(block,height));
}
async function verifiedBlock(block,height){
  const raw=await readBlock(origins.XBT+'/block/'+block.digest+'/raw');
  const header=await decode('XBT',height,hex(raw.subarray(0,164)));
  check(header.digest===block.digest&&header.root===block.root);
  const data=await blockTransactions(raw);
  check(await root(data.map(tx=>tx.txid))===block.root);
  remember(block.digest,data);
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
async function confirmedHistory(chain,start,inspect,budget,target){
  check(integer(start,minimum.XBT,chain.height)&&chain.height-start<=2048);
  const confirmed=new Set();
  for(let first=start;first<=chain.height;first+=4){
    budget();
    const heights=Array.from({length:Math.min(4,chain.height-first+1)},(_,i)=>first+i);
    const batch=await mapLimit(heights,async h=>{
      const block=chain.blocks.get(h);
      check(block&&hash(block.digest));
      const summary=target&&h>start&&summaries.get(block.digest);
      if(summary&&!summary.parents.has(target.txid))return {ids:summary.ids};
      return {txs:await fullBlock(block,h)};
    });
    batch.forEach(({txs,ids},i)=>{
      if(ids){
        for(const id of ids){
          check(!confirmed.has(id));
          confirmed.add(id);
        }
        return;
      }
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
  const lock=target?.amount&&{...target,height:start,tip:chain.tip};
  const [before,confirmed]=await Promise.all([
    snapshot(script,lock),
    confirmedHistory(chain,start,(tx,h)=>{
      inputs(tx,h);
      tx.outputs.forEach((o,index)=>{
        if(o.script===script&&wanted(tx.txid,index))add(tx.txid,index,h,o.amount,tx.coinbase);
      });
    },budget,target)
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
    const mined=local.get(pointKey(p.txid,p.index));
    return availability('XBT',chain,p.txid,p.index,{mined});
  });
  const first=await reports();
  const pending=await pendingTransactions(net,script,before,confirmed,budget);
  for(const tx of pending)inputs(tx,0);
  await fullPool(net,confirmed,script,points,before,budget);
  budget();
  const [after,last]=await Promise.all([snapshot(script,lock),reports()]);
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
async function availability(coin,chain,txid,index,{peer,at,out,mined}={}){
  const path='tx/'+txid+'/outspend/'+index;
  // Lazarus reports the complete output list. Select the exact index and
  // require the independent per-output report to agree as before.
  const primary=coin==='BTC'?lookup(coin,path):
    lookup(coin,'tx/'+txid+'/outspends').then(rows=>{
      check(Array.isArray(rows)&&Object.hasOwn(rows,index));
      return rows[index];
    });
  const secondary=coin==='BTC'?primary.then(first=>peer.outspend(path,txid,index,at,chain,out,first)):
    read(xbtPeer+path).then(JSON.parse);
  return agreeingSpend(coin,chain,await Promise.all([primary,secondary]),mined);
}
export function agreeingSpend(coin,chain,[first,second],mined){
  // Lazarus sometimes returns exactly {spent:true}. Only the input found
  // for this outpoint in a locally verified full block can supply the details.
  // The other explorer must independently identify the same confirmed spend.
  if(coin==='XBT'&&first?.spent===true&&Object.keys(first).length===1){
    check(mined&&integer(mined.height,minimum.XBT,chain.height));
    first={spent:true,txid:mined.txid,vin:mined.vin,status:{confirmed:true,
      block_height:mined.height,block_hash:chain.blocks.get(mined.height)?.digest}};
  }
  for(const r of [first,second]){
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
// Local wallet inputs have an exact outpoint and a locally derived script.
// Check the current index and both spend reports. Contract discovery, spends
// and refunds still go through history(), including the pending-spend scan.
async function walletInput(net,chain,txid,index,at,out){
  const [rows,report]=await Promise.all([
    net.unspent(await keyFor(out.script)),
    availability("XBT",chain,txid,index)
  ]);
  const matches=rows.filter(r=>r.tx_hash===txid&&r.tx_pos===index);
  check(!report.spent&&matches.length===1&&matches[0].height===at&&
    integer(matches[0].value,1,2100000000000000)&&BigInt(matches[0].value)===out.amount);
  return report;
}
async function output(net,chain,coin,{type,txid,index,height,script},budget,peer){
  check(hash(txid)&&integer(index,0,65535));
  const spend=type.endsWith('-spend'), count=type==='swap-confirmations';
  const status=count?await net.txStatus(txid):await lookup(coin,'tx/'+txid+'/status');
  if(count&&status.confirmed===false){
    const tx=await parseTransaction(await net.raw(txid),txid);
    check(!tx.coinbase&&tx.outputs[index]&&!tx.outputs[index].script.startsWith('6a')&&
      status.block_height===undefined&&status.block_hash===undefined);
    return {coin,txid,index,count:0};
  }
  const at=status.block_height;
  check(status.confirmed===true&&integer(at,minimum[coin],chain.height)&&chain.blocks.get(at)?.digest===status.block_hash);
  if(spend)check(height===at);
  const depth=chain.height-at+1;
  check(count||depth>=6);
  const funding=type==='xbt-funding';
  const header=funding?chain.blocks.get(at).wire:null;
  const [raw,origin,path]=await Promise.all([net.raw(txid),count?null:header??net.header(at),proof(net,chain,coin,txid,at)]);
  if(!count)check((await decode(coin,at,origin)).digest===status.block_hash);
  const tx=await parseTransaction(raw,txid),out=tx.outputs[index];
  check(out&&tx.coinbase===(path.pos===0)&&(!tx.coinbase||(!spend&&!count)));
  check(tx.outputs.reduce((sum,o)=>sum+o.amount,0n)<=2100000000000000n);
  check(!out.script.startsWith('6a'));
  // A later spend of the payout does not undo the claim's inclusion.
  // Never use this display-only result for an unspent or settlement check.
  if(count)return {coin,txid,index,count:depth};
  const {pos,branch,parentMtp}=path;
  let spent;
  if(funding){
    check(coin==='XBT'&&script===out.script);
    spent=await walletInput(net,chain,txid,index,at,out);
  }else if(coin==='XBT'){
    const {points}=await history(net,chain,at,out.script,budget,{txid,index,amount:spend?undefined:out.amount});
    const point=points.get(pointKey(txid,index));
    check(point.height===at&&point.amount===out.amount&&point.coinbase===tx.coinbase);
    spent=point.spent;
  }else spent=await availability(coin,chain,txid,index,{peer,at,out});
  if(spent.spent&&spent.status.confirmed)check(spent.status.block_height>=at);
  const utxo=[!spent.spent||!spent.status.confirmed,!spent.spent];
  if(!spend)check(utxo.every(Boolean));
  if(coin==='BTC'&&spent.spent){
    const other=await parseTransaction(await net.raw(spent.txid),spent.txid);
    const input=other.inputs[spent.vin];
    check(!other.coinbase&&input?.txid===txid&&input.vout===index);
    if(spent.status.confirmed)check((await proof(net,chain,coin,spent.txid,spent.status.block_height)).pos>0);
  }
  check(integer(parentMtp,1,chain.mtp));
  return {...(funding?{walletInput:true}:{}),txid,index,origin,raw,block:status.block_hash,amount:String(out.amount),script:out.script,
    pos,branch,depth,parentMtp,tipMtp:chain.mtp,utxo,coinbase:tx.coinbase};
}
function perKvb(rate){
  check(typeof rate==='number'&&rate>0&&rate<=1000);
  return Math.ceil(rate*1000);
}
async function policy(coin,peer,chain){
  const [estimates,fees]=await Promise.all([
    coin==='BTC'?peer.estimates(chain):read(xbtPeer+'fee-estimates').then(JSON.parse),
    coin==='BTC'?peer.fees():lookup(coin,'v1/fees/recommended')
  ]);
  const floor=Math.max(coin==='BTC'?1000:1,perKvb(fees.minimumFee));
  const rate=Math.max(floor,perKvb(estimates[6]),perKvb(fees.hourFee));
  return {floor,rate};
}
async function observe(coin,msg,selected,budget,peer,prior){
  // Concurrent funding inputs can share in-flight public chain and fee
  // reads. Every input still gets fresh spend reports and a final tip check.
  const funding=msg.type==="xbt-funding";
  const net=await (funding?shared("xbt-funding:net",()=>esplora(coin)):esplora(coin));
  try{
    const chain=await (funding?shared("xbt-funding:"+net.tip,()=>verify(net,coin)):verify(net,coin));
    if(prior)for(const anchor of prior)check(chain.blocks.get(anchor.height)?.digest===anchor.hash);
    budget();
    check(Math.abs(Date.now()/1000-chain.blocks.get(chain.height).time)<7200);
    const row={chain:coin,height:chain.height,hash:chain.tip,headerVerified:true};
    if(funding)Object.assign(row,await shared("xbt-funding:fees",()=>policy(coin,peer,chain)));
    else Object.assign(row,await policy(coin,peer,chain));
    if(selected)Object.assign(row,msg.type.startsWith('xbt-lock-')?await scan(net,chain,msg,budget):await output(net,chain,coin,msg,budget,peer));
    return row;
  }finally{net.close()}
}
function exact(obj,fields){
  check(obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===fields.length&&
    fields.every(k=>Object.hasOwn(obj,k)));
}
async function payerWitness(msg,coin){
  const observed=Date.now(),until=performance.now()+24000;
  const btc=coin==="BTC",anchor=msg.type.endsWith("-anchor");
  const first=btc?minimum.BTC:START,last=btc?lastHeight("BTC"):END;
  if(anchor)exact(msg,["type"]);
  else{
    exact(msg,["type","script","anchor"]);
    exact(msg.anchor,["height","hash"]);
    check(integer(msg.anchor.height,first,last)&&hash(msg.anchor.hash)&&
      typeof msg.script==="string"&&/^0014[0-9a-f]{40}$/.test(msg.script));
  }
  const inspect=async(chain,net,backup)=>{
    const {height,tip}=chain;
    const head=btc?chain.blocks.get(height):chain.block(height);
    check(head.digest===tip&&Math.abs(Date.now()/1000-head.time)<7200);
    const row={chain:coin,height,hash:tip,headerVerified:true};
    // Leave room for the longest supported contract through its last exit.
    // Never apply the new-start guard to an already funded recovery.
    if(anchor)check(canAnchor(coin,height));
    else Object.assign(row,await lockScan(coin,chain,msg,until,net,backup));
    if(btc)await currentTip(row,btcPeer(until),false);
    return row;
  };
  let row;
  if(btc){
    const net=await esplora("BTC");
    try{row=await inspect(await verify(net,"BTC"),net)}
    finally{net.close()}
  }else row=await lockChain(until,msg.anchor?.height,inspect);
  check(performance.now()<until&&integer(Date.now()-observed,0,25000));
  return {observed,[coin]:row};
}
// Read-only popup count. Never return raw transactions, spendability or a
// settlement snapshot. The approval worker still requires full evidence.
async function electrumCount({coin,txid,index}){
  const store=(globalThis.browser??globalThis.chrome)?.storage?.local;
  if(!store)return;
  const {servers={}}=await store.get("servers");
  const endpoint=servers[coin]||defaults[coin];
  if(endpoint==="rpc"||coin==="LTC"&&endpoint===defaults.LTC)return;
  const observed=Date.now();
  return walletServer(coin,endpoint,async net=>{
    const raw=await net.raw(txid);
    const tx=coin==="LTC"?await ltcTransaction(raw,txid):await parseTransaction(raw,txid,coin);
    const out=tx.outputs[index];
    check(!tx.coinbase&&out&&!out.script.startsWith("6a"));
    const items=await net.history(await keyFor(out.script));
    check(Array.isArray(items)&&items.every(row=>hash(row?.tx_hash)&&integer(row.height,-1,net.height)));
    const matches=items.filter(row=>row.tx_hash===txid);
    if(!matches.length)throw new Unavailable("Transaction not indexed");
    check(matches.length===1);
    const at=matches[0].height;
    const chain=coin==="LTC"?await verifyHeaders(net,at>0?at:undefined):await verify(net,coin);
    const head=coin==="LTC"?chain.block(chain.height):chain.blocks.get(chain.height);
    check(Math.abs(Date.now()/1000-head.time)<7200);
    if(at>0){
      if(coin==="LTC"){
        const path=await net.proof(txid,at);
        check(path.block_height===at);
        await inclusion(txid,path.merkle,path.pos,chain.block(at).root);
      }else{
        check(at>=minimum[coin]&&(await proof(net,chain,coin,txid,at)).pos>0);
      }
    }
    if(Date.now()-observed>24000)throw new Unavailable("Electrum display timeout");
    check(Date.now()>=observed);
    return {observed,coin,txid,index,count:at>0?chain.height-at+1:0};
  },10000);
}
// Restart the complete display lookup on a single explorer. Do not mix a
// transaction, block height or proof from one server with another's tip.
async function explorerCount(msg,base){
  const {coin}=msg,observed=Date.now();
  const net=await esplora(coin,base);
  const chain=await verify(net,coin);
  check(Math.abs(Date.now()/1000-chain.blocks.get(chain.height).time)<7200);
  const result=await output(net,chain,coin,msg);
  check(await net.latestTip()===chain.tip&&integer(Date.now()-observed,0,25000));
  return {observed,...result};
}
// A mined refund is conclusive for a taker who never funded. Its output may
// already have been spent. This read cannot authorize a payment or recovery.
async function refundProof(msg){
  const {coin,txid,height}=msg;
  exact(msg,['type','coin','txid','height']);
  check(hash(txid)&&['BTC','XBT','LTC'].includes(coin));
  if(coin==='LTC')return ltc(msg);
  const observed=Date.now(),peer=coin==='BTC'?btcPeer(performance.now()+24000):null;
  const net=await esplora(coin);
  try{
    // A failed Electrum history request leaves no height hint. Look up only
    // the known refund ID, then bind the block to the verified header chain.
    const status=height===0?await net.txStatus(txid):null;
    const at=status?.block_height??height;
    check(integer(at,minimum[coin],net.height-5));
    const chain=await verify(net,coin);
    check(!status||status.confirmed===true&&status.block_hash===chain.blocks.get(at)?.digest);
    check(Math.abs(observed/1000-chain.blocks.get(chain.height).time)<7200);
    const [raw,origin,path]=await Promise.all([net.raw(txid),net.header(at),proof(net,chain,coin,txid,at)]);
    const block=chain.blocks.get(at).digest;
    check(path.pos>0&&(await decode(coin,at,origin)).digest===block);
    const tip={chain:coin,height:chain.height,hash:chain.tip};
    await currentTip(tip,peer,false);
    check(integer(Date.now()-observed,0,24000));
    return {observed,[coin]:{...tip,at,headerVerified:true,raw,origin,block,pos:path.pos,branch:path.branch}};
  }finally{net.close()}
}
export async function witness(request){
  const msg=structuredClone(request);
  check(typeof msg.type==='string');
  if(/^(btc|ltc)-lock-(scan|anchor)$/.test(msg.type))return payerWitness(msg,msg.type.slice(0,3).toUpperCase());
  if(msg.type==='maker-refund')return refundProof(msg);
  if(msg.type==='ltc-ready')return ltcReady();
  const count=msg.type==='swap-confirmations',preview=msg.type==='xbt-lock-preview';
  check(count||preview||msg.type==='xbt-funding'||msg.type==='tips'||msg.type==='xbt-lock-scan'||/^(btc|xbt|ltc)-(output|spend)$/.test(msg.type));
  const coin=count?msg.coin:msg.type==='tips'?null:msg.type.slice(0,3).toUpperCase();
  if(coin==='LTC'&&!count)return ltc(msg);
  check(msg.type==='tips'||['BTC','XBT','LTC'].includes(coin));
  if(msg.type==='tips')exact(msg,['type']);
  else if(msg.type.startsWith('xbt-lock-')){
    exact(msg,['type','anchor','script']);
    exact(msg.anchor,['height','hash']);
    check(integer(msg.anchor.height,minimum.XBT,9999999)&&hash(msg.anchor.hash)&&
      typeof msg.script==='string'&&/^0014[0-9a-f]{40}$/.test(msg.script));
  }else{
    const fields=['type','txid','index'];
    if(count)fields.push('coin');
    if(msg.type==='xbt-funding'){
      fields.push('script');
      check(typeof msg.script==='string'&&/^0014[0-9a-f]{40}$/.test(msg.script));
    }
    if(msg.type.endsWith('-spend')){
      fields.push('height');
      check(integer(msg.height,minimum[coin],9999999));
    }
    exact(msg,fields);
    check(hash(msg.txid)&&integer(msg.index,0,65535));
  }
  if(count){
    check(msg.txid!=='0'.repeat(64));
    try{
      const result=await electrumCount(msg);
      if(result)return result;
    }catch(error){
      // An unavailable read can use the existing public explorer path.
      // Malformed transactions, headers or proofs must fail closed.
      if(!(error instanceof Unavailable))throw error;
    }
    if(coin==='LTC')return ltc(msg);
    try{return await explorerCount(msg,origins[coin])}
    catch(error){
      if(!(error instanceof Unavailable||error.name==='AbortError'))throw error;
      return explorerCount(msg,coin==='XBT'?xbtPeer.slice(0,-1):btcFallback);
    }
  }
  return observation(msg,coin,preview);
}
async function observation(msg,coin,preview,prior){
  const observed=Date.now(),start=performance.now();
  const budget=()=>check(performance.now()-start<=24000&&integer(Date.now()-observed,0,25000));
  const funding=msg.type==='xbt-funding',single=preview||funding;
  const peer=single?null:btcPeer(start+24000);
  const rows=await Promise.all((single?[coin]:['XBT','BTC']).map((c,i)=>observe(c,msg,c===coin,budget,peer,prior?.[i])));
  budget();
  // Recheck both tips after the slowest observation, including a full scan.
  const allowAdvance=!prior&&(funding||msg.type==='xbt-output'||msg.type==='btc-output');
  const anchors=await Promise.all(rows.map(r=>currentTip(r,peer,allowAdvance)));
  budget();
  // Both providers must see the same higher tip. Discard the entire old
  // observation, verify continuity and obtain fresh fee and spend evidence.
  if(anchors.some(a=>a.length>1))return observation(msg,coin,preview,anchors);
  if(funding)return {observed,XBT:rows[0]};
  if(single){
    const {txid,index,count,script,amount}=rows[0];
    return {observed,coin,txid,index,count,...(preview?{script,amount}:{})};
  }
  return {observed,XBT:rows[0],BTC:rows[1]};
}
