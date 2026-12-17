// Read-only Litecoin settlement sidecar. No URLs, wallet scripts or transaction
// bytes are accepted from callers. Both witnesses must independently agree.
import {check,hash,integer,reverse,sha} from "../browser-net/bytes.mjs";
import {origins} from "../browser-net/blocks.mjs";
import {genesis} from "../browser-net/headers.mjs";
import {connect,defaults,read} from "../browser-net/transport.mjs";
import {START,END,verifyHeaders} from "./headers.mjs";
import {branchFor,inclusion,transaction} from "./proof.mjs";

const SPACE="https://litecoinspace.org/api", CYPHER="https://api.blockcypher.com/v1/ltc/main";
const active=new Map();

// The extension can ask for several outpoints concurrently. Share only
// in-flight public reads. A completed observation is never a readiness token.
function shared(key,fn){
  if(!active.has(key))active.set(key,fn().finally(()=>active.delete(key)));
  return active.get(key);
}
const json=url=>shared(url,async()=>JSON.parse(await read(url,undefined,1600000)));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let nextRead=0;
function cypher(path,until){
  const url=CYPHER+path;
  return shared(url,async()=>{
    const slot=Math.max(nextRead,performance.now());
    check(slot<until);
    nextRead=slot+370;
    const wait=slot-performance.now();
    if(wait>0)await sleep(wait);
    check(performance.now()<until);
    return JSON.parse(await read(url,undefined,1600000));
  });
}

function sats(n){
  check(Number.isFinite(n)&&n>0&&n<=1000000);
  return Math.ceil(n);
}
async function open(until,display){
  check(origins.LTC===SPACE);
  const [net,base,head]=await Promise.all([
    connect("LTC",defaults.LTC),cypher("/blocks/0?limit=1",until),cypher("",until)
  ]);
  check(base.height===0&&base.hash===genesis.LTC&&head.name==="LTC.main"&&
    integer(net.height,START,END)&&head.height===net.height&&head.hash===net.tip);
  const finish=async()=>{
    const [tip,other]=await Promise.all([read(SPACE+"/blocks/tip/hash"),cypher("",until)]);
    check(tip===net.tip&&other.name==="LTC.main"&&other.hash===tip&&other.height===net.height);
  };
  if(display)return {net,finish};
  const fees=await json(SPACE+"/v1/fees/recommended");
  check(typeof fees.minimumFee==="number"&&typeof fees.hourFee==="number");
  const floor=sats(fees.minimumFee*1000);
  const rate=Math.max(floor,sats(fees.hourFee*1000),sats(head.medium_fee_per_kb),sats(head.low_fee_per_kb));
  return {net,floor,rate,finish};
}

async function secondBranch(block,at,txid,pos,until){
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
  return branchFor(ids,txid,pos,block.root);
}

async function availability(net,chain,m,at,output,other){
  const {txid,index}=m;
  const key=reverse(await sha(output.script));
  const [rows,state]=await Promise.all([
    net.unspent(key),json(SPACE+"/tx/"+txid+"/outspend/"+index)
  ]);
  check(Array.isArray(rows)&&rows.length<=512);
  const match=rows.filter(r=>r.tx_hash===txid&&r.tx_pos===index);
  if(state.spent===false){
    check(!Object.hasOwn(other,"spent_by")&&match.length===1&&
      match[0].height===at&&match[0].value===Number(output.amount));
    return true;
  }
  // A mempool spend or missing UTXO alone must never authorize recovery.
  check(m.type==="ltc-spend"&&state.spent===true&&match.length===0&&hash(state.txid)&&
    other.spent_by===state.txid&&state.status.confirmed===true&&
    integer(state.status.block_height,m.height,net.height)&&
    state.status.block_hash===chain.block(state.status.block_height).digest);
  const [stats,raw,proof]=await Promise.all([
    json(SPACE+"/scripthash/"+reverse(key)),net.raw(state.txid),net.proof(state.txid,state.status.block_height)
  ]);
  check(stats.mempool_stats.tx_count===0&&proof.block_height===state.status.block_height);
  const spend=await transaction(raw,state.txid);
  check(integer(state.vin,0,spend.inputs.length-1)&&spend.inputs[state.vin].txid===txid&&
    spend.inputs[state.vin].vout===index);
  await inclusion(state.txid,proof.merkle,proof.pos,chain.block(proof.block_height).root);
  return false;
}

function validate(m){
  const display=m.type==="swap-confirmations", spend=m.type==="ltc-spend";
  check(display||spend||m.type==="ltc-output");
  const names=["type","txid","index"];
  if(display){names.push("coin");check(m.coin==="LTC")}
  if(spend){names.push("height");check(integer(m.height,START,END))}
  check(Object.keys(m).length===names.length&&names.every(name=>Object.hasOwn(m,name))&&
    hash(m.txid)&&m.txid!=="0".repeat(64)&&integer(m.index,0,65535));
  return display;
}

async function observe(m,observed,until){
  const display=validate(m), {txid,index}=m;
  const {net,finish,floor,rate}=await open(until,display);
  const {height,tip}=net;
  const [raw,status,tx]=await Promise.all([
    net.raw(txid),json(SPACE+"/tx/"+txid+"/status"),
    cypher("/txs/"+txid+"?includeHex=true&limit=512",until)
  ]);
  check(tx.hash===txid&&tx.hex===raw&&tx.double_spend===false&&typeof status.confirmed==="boolean");
  const parsed=await transaction(raw,txid), output=parsed.outputs[index], other=tx.outputs[index];
  check(tx.vout_sz===parsed.outputs.length&&tx.vin_sz===parsed.inputs.length&&
    other.script===output.script&&other.value===Number(output.amount));
  const at=status.confirmed?status.block_height:0;
  if(status.confirmed){
    check(integer(at,START,height)&&tx.block_height===at&&hash(status.block_hash)&&
      status.block_hash===tx.block_hash&&tx.confirmations===height-at+1);
  }else check(display&&[-1,0].includes(tx.block_height)&&tx.confirmations===0);
  const depth=at?height-at+1:0;
  if(display){
    await finish();
    return {observed,coin:"LTC",txid,index,count:depth};
  }
  check(depth>=6&&(m.type==="ltc-output"||m.height===at));
  const [chain,proof]=await Promise.all([
    shared("chain:"+tip,()=>verifyHeaders(net)),net.proof(txid,at)
  ]);
  const origin=chain.block(at),parentMtp=chain.parentTime(at),mtp=chain.mtp;
  check(origin.digest===tx.block_hash&&proof.block_height===at&&proof.pos===tx.block_index);
  await inclusion(txid,proof.merkle,proof.pos,origin.root);
  const [branch,available]=await Promise.all([
    secondBranch(origin,at,txid,proof.pos,until),
    availability(net,chain,m,at,output,other)
  ]);
  check(branch.length===proof.merkle.length&&branch.every((s,i)=>s===proof.merkle[i]));
  await finish();
  return {observed,LTC:{chain:"LTC",hash:tip,height,depth,block:origin.digest,parentMtp,tipMtp:mtp,
    origin:origin.raw,txid,index,raw,script:output.script,amount:String(output.amount),coinbase:false,
    floor,rate,branch,pos:proof.pos,headerVerified:true,utxo:[available,available],source:"public-https-quorum"}};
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
  try{return await bounded(45000,(start,end)=>observe(structuredClone(message),start,end))}
  catch{throw Error("Litecoin evidence unavailable")}
}
export async function readiness(){
  try{
    return await bounded(24000,async(_,until)=>{
      const {net,finish}=await open(until,false);
      await shared("chain:"+net.tip,()=>verifyHeaders(net));
      await finish();
      return true;
    });
  }catch{return false}
}
