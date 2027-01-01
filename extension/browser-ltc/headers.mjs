// Litecoin branch of helper/headers.py. See ../browser-net/BASICSWAP-LICENSE.
import {bytes,check,hash,hex,integer} from "../browser-net/bytes.mjs";
import {decode} from "../browser-net/headers.mjs";
import {scrypt} from "./scrypt.mjs";
import seed from "./seed.mjs";

// Retain every historical anchor for in-flight swaps. Each new retarget
// boundary is also verified from START in the offline upgrade tests.
export const START=3227616, RECENT=3239712, END=RECENT+32*2016-1;
const pins=new Map([
  [START,"2faa8c391930b2d9071ca5f2066b55220f78aa5ae6fbef24738403e33f7bf6b9"],
  [3235680,"3a076d350659bb21304215d8afcf35d19d687aae03561395a0e2e6376914fffa"],
  [3237696,"c8fcaaa10b268dccb50e9ac561254a16d556e0e01cd09154f5f9d272822071df"],
  [RECENT,"98e71271c5147944c737a9c4c4632366eacc310d9dc36b4ccbff39005953f566"],
]);
const checkpoints=[...pins.keys()].reverse();
export const checkpointFor=h=>checkpoints.find(height=>height<=h)??START;
const LIMIT=(1n<<236n)-1n, PERIOD=2016*150;

function compact(target){
  let size=Math.ceil(target.toString(2).length/8);
  let high=Number((target<<24n)>>BigInt(size*8));
  if(high&0x800000){size++;high>>>=8}
  return size*0x1000000+high;
}
export function target(bits){
  check(integer(bits,1,0xffffffff));
  const n=(BigInt(bits&0x7fffff)<<BigInt(8*(bits>>>24)))>>24n;
  check(n>0n&&n<=LIMIT&&compact(n)===bits);
  return n;
}
export function retarget(bits,span){
  const next=target(bits)*BigInt(Math.max(PERIOD/4,Math.min(span,PERIOD*4)))/BigInt(PERIOD);
  return compact(next>LIMIT?LIMIT:next);
}
export function work(raw){
  const header=bytes(raw,80);
  return BigInt("0x"+hex(scrypt(header,header,{N:1024,r:1,p:1,dkLen:32}).reverse()));
}
const median=times=>times.slice().sort((a,b)=>a-b)[times.length>>1];

// The checkpoint commits to the 11 earlier SHA256d links used for parent
// median time. Authenticate every header's work separately with scrypt.
const cache=new Map();
// Retain individual proof-of-work checks across interrupted batch reads.
// Only the completed chain cache may skip fetching a header. Always repeat
// linkage, difficulty, timestamps and tip checks before returning evidence.
const partial=new Map();
async function checked(h,raw){
  const old=cache.get(h);
  if(old&&old.raw===raw)return old;
  const prior=partial.get(h);
  if(prior&&prior.raw===raw)return prior;
  const block=await decode("LTC",h,raw);
  const limit=target(block.bits);
  check(work(raw)<=limit);
  const result=Object.freeze({...block,raw});
  partial.set(h,result);
  return result;
}

export async function verifyHeaders(net,at,now=Math.floor(Date.now()/1000)){
  const {height,tip}=net;
  check(integer(height,START,END)&&hash(tip)&&(at===undefined||integer(at,START,height)));
  const blocks=[];
  const checkpoint=checkpointFor(at??height);
  const base=checkpoint-11,from=START-11+seed.length;
  async function append(start,list){
    for(let i=0;i<list.length;i+=32){
      const group=list.slice(i,i+32);
      const known=group.map((raw,j)=>cache.get(start+i+j));
      if(known.every((b,j)=>b&&b.raw===group[j])){
        blocks.push(...known);
        continue;
      }
      blocks.push(...await Promise.all(group.map((s,j)=>checked(start+i+j,s))));
      if(i+32<list.length)await new Promise(resolve=>setTimeout(resolve,0));
    }
  }
  // Never use a cached suffix after a reorg. A reorg through the bundled
  // seed itself requires a refreshed seed, not a weaker checkpoint.
  async function download(start){
    blocks.length=start-base;
    for(let h=start;h<=height;){
      const n=Math.min(512,height-h+1), list=await net.batch(h,n);
      check(Array.isArray(list)&&integer(list.length,Math.min(n,64),n));
      await append(h,list);
      h+=list.length;
    }
  }
  await append(base,seed.slice(checkpoint-START,height-START+12));
  let cursor=from;
  while(cursor<=height&&cache.has(cursor))blocks.push(cache.get(cursor++));
  if(cursor<=height)await download(cursor);
  if(cursor>from&&(blocks.at(-1).digest!==tip||
      (cursor<=height&&blocks[cursor-base].prev!==blocks[cursor-base-1].digest))){
    await download(from);
  }

  const times=[];
  let last,epoch;
  const medians=[];
  for(const [i,b] of blocks.entries()){
    const h=base+i;
    check((!last||b.prev===last.digest)&&b.time<=now+7200);
    if(pins.has(h))check(b.digest===pins.get(h));
    const parent=times.length===11?median(times):null;
    medians.push(parent);
    if(h>checkpoint){
      const expected=h%2016===0?retarget(last.bits,last.time-epoch):last.bits;
      check(b.bits===expected&&b.time>parent);
    }
    // Litecoin retargets over 2016 intervals from the previous epoch's
    // last block. Using the first block of this epoch is one interval short.
    if(h%2016===0)epoch=last.time;
    times.push(b.time);
    if(times.length>11)times.shift();
    last=b;
  }
  const mtp=median(times);
  check(last.digest===tip&&last.time>=now-10800&&mtp>=now-21600);
  blocks.forEach((b,i)=>{
    cache.set(base+i,b);
    partial.delete(base+i);
  });
  const block=h=>blocks[h-base], parentTime=h=>medians[h-base];
  return {height,tip,mtp,block,parentTime,origin:block(at),parentMtp:parentTime(at)};
}
