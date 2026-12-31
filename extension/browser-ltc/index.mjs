// Read-only Litecoin settlement sidecar. No URLs, wallet scripts or transaction
// bytes are accepted from callers. Both witnesses must independently agree.
import {check,hash,integer,reverse,sha} from "../browser-net/bytes.mjs";
import {origins} from "../browser-net/blocks.mjs";
import {genesis,decode} from "../browser-net/headers.mjs";
import {defaults,read,walletServer,Unavailable} from "../browser-net/transport.mjs";
import {START,checkpointFor,END,verifyHeaders} from "./headers.mjs";
import {verifiedOrder,inclusion,transaction} from "./proof.mjs";

import {cypher,CypherUnavailable,shared} from "../browser-net/blockcypher.mjs";
import * as book from "./blockbook.mjs";

const SPACE=origins.LTC;
const json=url=>shared(url,async()=>JSON.parse(await read(url,undefined,1600000,5000)));

let cypherGenesis=false;
async function checkGenesis(until){
  if(cypherGenesis)return;
  const base=await cypher("/blocks/0?limit=1",until);
  check(base.height===0&&base.hash===genesis.LTC);
  cypherGenesis=true;
}

function sats(n){
  check(Number.isFinite(n)&&n>0&&n<=1000000);
  return Math.ceil(n);
}
async function withWitness(until,display,operation){
  return walletServer("LTC",defaults.LTC,async net=>{
    // Restart the entire observation with a fresh second witness. Never
    // replace a disagreement, a bad proof or a reported spend with a retry.
    try{return await verifyWith(net,false)}
    catch(error){
      if(!(error instanceof CypherUnavailable))throw error;
      return verifyWith(net,true);
    }
  },until-performance.now());
  async function verifyWith(net,backup){
    const head=backup?await book.head(until):await shared("cypher-head",async()=>{
      await checkGenesis(until);
      return cypher("",until);
    });
    check((backup||head.name==="LTC.main")&&integer(net.height,START,END)&&integer(head.height,START,END)&&hash(head.hash));
    if(net.height<head.height)throw new Unavailable("Litecoin provider behind");
    check(head.height===net.height&&head.hash===net.tip);
    let floor,rate;
    if(!display){
      if(net.protocol)({floor,rate}=await net.feePolicy());
      else{
        const fees=await json(SPACE+"/v1/fees/recommended");
        check(typeof fees.minimumFee==="number"&&typeof fees.hourFee==="number");
        floor=sats(fees.minimumFee*1000);
        rate=sats(fees.hourFee*1000);
      }
      const estimate=backup?await book.rate(until):Math.max(sats(head.medium_fee_per_kb),sats(head.low_fee_per_kb));
      rate=Math.max(floor,rate,estimate);
    }
    const result=await operation(net,{floor,rate,backup});
    const [tip,other]=await Promise.all([net.latestTip(),backup?book.tip(until):cypher("",until)]);
    check(tip===net.tip&&(backup||other.name==="LTC.main")&&other.hash===tip&&other.height===net.height);
    return result;
  }
}

// Same two independently observed tips and scrypt checks as a confirmed output.
function verifiedChain(net,at=net.height){
  // Concurrent reads may share a chain only when it covers both proofs.
  const pin=checkpointFor(at);
  return shared("chain:"+net.tip+":"+pin,()=>verifyHeaders(net,pin));
}
export function lockChain(until,at,operation){
  return withWitness(until,true,async(net,{backup})=>operation(await verifiedChain(net,at),net,backup));
}

const orders=new Map();
async function secondBranch(block,at,txid,pos,until,backup){
  const key="order:"+backup+":"+at+":"+block.digest+":"+block.root;
  const order=orders.get(key)??await shared(key,async()=>{
    const verified=await (backup?book.order:fetchOrder)(block,at,until);
    if(orders.size>=4)orders.delete(orders.keys().next().value);
    orders.set(key,verified);
    return verified;
  });
  return order(txid,pos);
}

async function fetchOrder(block,at,until){
  const ids=[];
  let count;
  do{
    const b=await cypher("/blocks/"+block.digest+"?txstart="+ids.length+"&limit=500",until);
    check(b.chain==="LTC.main"&&b.hash===block.digest&&b.height===at&&b.mrkl_root===block.root&&
      integer(b.n_tx,2,20000)&&(!count||b.n_tx===count)&&Array.isArray(b.txids)&&
      b.txids.length===Math.min(500,b.n_tx-ids.length));
    count=b.n_tx;
    ids.push(...b.txids);
  }while(ids.length<count);
  return verifiedOrder(ids,block.root);
}

async function electrumHistory(net,key){
  const rows=await net.history(key);
  check(Array.isArray(rows)&&rows.length<=512&&rows.every(r=>hash(r?.tx_hash)&&integer(r.height,-1,net.height)));
  return rows;
}

function historyHeight(rows,txid){
  const match=rows.filter(r=>r.tx_hash===txid);
  check(match.length===1);
  return Math.max(0,match[0].height);
}

async function availability(net,chain,m,at,output,other,history){
  const {txid,index}=m;
  const key=reverse(await sha(output.script));
  const [rows,state]=await Promise.all([
    net.unspent(key),history?null:json(SPACE+"/tx/"+txid+"/outspend/"+index)
  ]);
  check(Array.isArray(rows)&&rows.length<=512);
  const match=rows.filter(r=>r.tx_hash===txid&&r.tx_pos===index);
  if(history?match.length===1:state.spent===false){
    check(!Object.hasOwn(other,"spent_by")&&match.length===1&&
      match[0].height===at&&match[0].value===Number(output.amount));
    return true;
  }
  // A mempool spend or missing UTXO alone must never authorize recovery.
  const id=other.spent_by;
  check(m.type==="ltc-spend"&&match.length===0&&hash(id));
  const height=history?historyHeight(history,id):state.status.block_height;
  check(integer(height,m.height,net.height));
  if(history)check(history.every(row=>row.height>0));
  else check(state.spent===true&&state.txid===id&&state.status.confirmed===true&&
    state.status.block_hash===chain.block(height).digest);
  const [stats,raw,proof]=await Promise.all([
    history?null:json(SPACE+"/scripthash/"+reverse(key)),net.raw(id),net.proof(id,height)
  ]);
  check((history||stats.mempool_stats.tx_count===0)&&proof.block_height===height);
  const spend=await transaction(raw,id);
  const vin=spend.inputs.findIndex(input=>input.txid===txid&&input.vout===index);
  check(vin>=0&&(history||vin===state.vin));
  await inclusion(id,proof.merkle,proof.pos,chain.block(height).root);
  return false;
}

function validate(m){
  const display=m.type==="swap-confirmations", spend=m.type==="ltc-spend";
  if(m.type==="maker-refund"){
    check(m.coin==="LTC"&&Object.keys(m).length===4&&hash(m.txid)&&(m.height===0||integer(m.height,START,END)));
    return false;
  }
  check(display||spend||m.type==="ltc-output");
  const names=["type","txid","index"];
  if(display){names.push("coin");check(m.coin==="LTC")}
  if(spend){names.push("height");check(integer(m.height,START,END))}
  check(Object.keys(m).length===names.length&&names.every(name=>Object.hasOwn(m,name))&&
    hash(m.txid)&&m.txid!=="0".repeat(64)&&integer(m.index,0,65535));
  return display;
}

async function observe(m,observed,until,display,net,{floor,rate,backup}){
  const {txid,index=0}=m;
  const {height,tip}=net;
  const [raw,status,tx]=await Promise.all([
    net.raw(txid),net.protocol?null:net.txStatus(txid),
    backup?book.lookup(txid,until):cypher("/txs/"+txid+"?includeHex=true&limit=512",until)
  ]);
  check(tx.hex===raw&&(backup||tx.hash===txid&&tx.double_spend===false));
  const parsed=await transaction(raw,txid), output=parsed.outputs[index], other=tx.outputs[index];
  check(tx.vout_sz===parsed.outputs.length&&tx.vin_sz===parsed.inputs.length&&
    other.script===output.script&&other.value===Number(output.amount));
  const history=net.protocol?await electrumHistory(net,reverse(await sha(output.script))):null;
  if(!history)check(typeof status.confirmed==="boolean");
  const at=history?historyHeight(history,txid):status.confirmed?status.block_height:0;
  if(history?at>0:status.confirmed){
    check(integer(at,START,height)&&tx.block_height===at&&hash(tx.block_hash)&&tx.confirmations===height-at+1);
    const block=history?(await decode("LTC",at,await net.header(at))).digest:status.block_hash;
    check(block===tx.block_hash);
  }else check(display&&[-1,0].includes(tx.block_height)&&tx.confirmations===0);
  const depth=at?height-at+1:0;
  if(display){
    return {observed,coin:"LTC",txid,index,count:depth};
  }
  check(depth>=6&&(m.type==="ltc-output"||m.height===at||m.type==="maker-refund"&&m.height===0));
  const [chain,proof]=await Promise.all([
    verifiedChain(net,at),net.proof(txid,at)
  ]);
  const origin=chain.block(at),parentMtp=chain.parentTime(at),mtp=chain.mtp;
  // Blockbook verifies position from its full raw block in secondBranch.
  check(origin.digest===tx.block_hash&&proof.block_height===at&&(backup||proof.pos===tx.block_index));
  await inclusion(txid,proof.merkle,proof.pos,origin.root);
  const [branch,available]=await Promise.all([
    secondBranch(origin,at,txid,proof.pos,until,backup),
    m.type==="maker-refund"?null:availability(net,chain,m,at,output,other,history)
  ]);
  check(branch.length===proof.merkle.length&&branch.every((s,i)=>s===proof.merkle[i]));
  if(m.type==="maker-refund")return {observed,LTC:{chain:"LTC",hash:tip,height,at,block:origin.digest,
    origin:origin.raw,raw,branch,pos:proof.pos,headerVerified:true}};
  return {observed,LTC:{chain:"LTC",hash:tip,height,depth,block:origin.digest,parentMtp,tipMtp:mtp,
    origin:origin.raw,txid,index,raw,script:output.script,amount:String(output.amount),coinbase:false,
    floor,rate,branch,pos:proof.pos,headerVerified:true,utxo:[available,available],source:net.protocol?"public-electrum-quorum":"public-https-quorum"}};
}

async function bounded(ms,run){
  const observed=Date.now(),until=performance.now()+ms;
  let timer;
  try{
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Litecoin timeout")),ms)});
    const result=await Promise.race([run(observed,until),timeout]);
    check(performance.now()<until&&integer(Date.now()-observed,0,ms-1));
    return result;
  }finally{clearTimeout(timer)}
}

export async function ltc(message){
  try{
    const m=structuredClone(message), display=validate(m);
    return await bounded(45000,(start,end)=>withWitness(end,display,
      (net,policy)=>observe(m,start,end,display,net,policy)));
  }
  catch{throw Error("Litecoin evidence unavailable")}
}
export async function readiness(){
  try{
    return await bounded(24000,(_,until)=>withWitness(until,false,async net=>{
      await verifiedChain(net);
      return true;
    }));
  }catch{return false}
}
