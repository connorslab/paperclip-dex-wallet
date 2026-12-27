// Wallet chain policy ported from helper/headers.py. See BASICSWAP-LICENSE.
import btc from "./seed-BTC.mjs";
import xbt from "./seed-XBT.mjs";
import {bytes, check, hash, integer, reverse, txHash} from "./bytes.mjs";
import {extendedHash} from "./extended.mjs";

export const genesis = {
  BTC:"000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f",
  LTC:"12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2"
};
genesis.XBT = genesis.BTC;
export const fork = "0000000000000050c1e5f69672f459293be14f46e5a494e7a8c8541396f18eeb";
export const minimum = {BTC:979776, XBT:985824, LTC:1};
export const lastHeight=coin=>minimum[coin]+(coin==="XBT"?32:10)*2016-1;
const pins = {
  BTC:"00000000000000000000c067ef208d790c0c7412a13491415298d39117cb8324",
  XBT:"000000000000000061feabaca0b1e92811bad9274de134deef0fa2a54a06b224"
};
export const rewardFloor = coin => coin === "XBT" ? 961640 : minimum[coin]-25920;
export function depth(coin,h,parent) {
  if (coin !== "XBT") return 100;
  if (h < 979919) return 6480;
  return parent >= 1819756800 ? 100 : 25920;
}
const limit = (1n<<224n)-1n;
function compact(target) {
  let size = Math.ceil(target.toString(2).length/8);
  let high = Number((target<<24n)>>BigInt(size*8));
  if (high & 0x800000) { size++; high >>>= 8; }
  return size*0x1000000+high;
}
function target(bits) {
  const n = (BigInt(bits & 0x7fffff) << BigInt(8*(bits>>>24))) >> 24n;
  check(n > 0n && n <= limit && bits === compact(n));
  return n;
}
function retarget(bits,span) {
  const n = target(bits)*BigInt(Math.max(302400,Math.min(span,4838400)))/1209600n;
  return compact(n > limit ? limit : n);
}
function median(times) {
  return times.length ? times.slice().sort((a,b)=>a-b)[times.length>>1] : null;
}

export async function decode(coin,h,s) {
  const x = coin==="XBT";
  const data = bytes(s,x ? 164 : 80);
  const u32 = i => new DataView(data.buffer).getUint32(i,true);
  let time = u32(68);
  if (x) {
    check((data[3]&128) && u32(128)===h);
    if (data[110]&4) time = (time+u32(104))>>>0;
  }
  const digest = x ? await extendedHash(s) : await txHash(s);
  const bits = u32(72);
  if (coin!=="LTC") check(BigInt("0x"+digest)<=target(bits));
  return {digest,time,bits,prev:reverse(s.slice(8,72)),root:reverse(s.slice(72,136))};
}

// Cache only public header data. Revalidate all links, time and difficulty
// against the selected endpoint's tip even when a digest is reused.
const cache = {BTC:new Map(),XBT:new Map()};
// Popups have separate module caches. Keep only public, serialized headers
// between opens. Decode again and verify against the live tip on every load.
const maxSaved = 8192;
async function readSuffix(store,key,coin,first,height,previous,blocks) {
  try {
    const saved=(await store.get(key))[key];
    if(saved?.first!==first || !Array.isArray(saved.headers) || saved.headers.length>maxSaved)return first;
    const list=saved.headers.slice(0,height-first+1);
    let cursor=first;
    for(let i=0;i<list.length;i+=64){
      const chunk=await Promise.all(list.slice(i,i+64).map(async (wire,j)=>({
        ...await decode(coin,cursor+j,wire),wire
      })));
      for(const block of chunk){
        check(block.prev===previous);
        blocks.set(cursor++,block);
        previous=block.digest;
      }
    }
    return cursor;
  } catch {
    // Corrupt or unavailable storage is a cache miss.
    return first;
  }
}
export async function verify(net,coin,at) {
  const {height,tip} = net;
  check(integer(height,1,0x7fffffff) && hash(tip));
  if (coin==="LTC") return {height,tip,blocks:new Map()};
  const start = minimum[coin], x = coin==="XBT";
  check(integer(height,start,lastHeight(coin)));
  const base = start-(x?11:10);
  if (at!==undefined) check(integer(at,rewardFloor(coin),height));
  const first = at < start ? (x ? Math.max(rewardFloor(coin),at-11) : Math.min(at,base)) : base;
  check(first>=rewardFloor(coin));
  const seed = x ? xbt : btc, known = cache[coin], blocks = new Map();
  const seededEnd = base+seed.length-1;
  const fetchRange = async (lo,hi) => {
    while (lo<=hi) {
      const n = Math.min(512,hi-lo+1);
      const batch = await net.batch(lo,n);
      check(Array.isArray(batch) && integer(batch.length,Math.min(n,64),n));
      for (let i=0;i<batch.length;i+=64) {
        const chunk = await Promise.all(batch.slice(i,i+64).map((s,j)=>decode(coin,lo+j,s)));
        for (const [j,block] of chunk.entries()) blocks.set(lo++,{...block,wire:batch[i+j]});
      }
    }
  };
  if (first<base) await fetchRange(first,base-1);
  for (let h=Math.max(first,base);h<=Math.min(height,seededEnd);h+=64) {
    const list = seed.slice(h-base,Math.min(height+1,h+64)-base);
    const chunk = await Promise.all(list.map((s,i)=>known.get(h+i) ?? decode(coin,h+i,s)));
    chunk.forEach((b,i)=>blocks.set(h+i,{...b,wire:list[i]}));
  }
  let cursor=seededEnd+1;
  while (cursor<=height && known.has(cursor)) {
    blocks.set(cursor,known.get(cursor));
    cursor++;
  }
  const store=(globalThis.browser??globalThis.chrome)?.storage?.local;
  const key="publicHeaders-"+coin;
  if(store && cursor===seededEnd+1 && cursor<=height){
    cursor=await readSuffix(store,key,coin,cursor,height,blocks.get(seededEnd).digest,blocks);
  }
  // Refresh the unpinned suffix after a reorg, including a same-height change.
  if (cursor>height && blocks.get(height).digest!==tip) cursor=seededEnd+1;
  if (cursor<=height) {
    await fetchRange(cursor,height);
    if (cursor>seededEnd+1 && blocks.get(cursor).prev!==blocks.get(cursor-1).digest)
      await fetchRange(seededEnd+1,cursor-1);
  }
  let last,epoch;
  const times=[], now=Math.floor(Date.now()/1000);
  for (let h=first;h<=height;h++) {
    const b=blocks.get(h);
    check((!last || b.prev===last.digest) && b.time<=now+7200);
    if (h===start) check(b.digest===pins[coin]);
    const parentMtp=median(times);
    if (h>start) {
      const expected=h%2016 ? last.bits : retarget(last.bits,last.time-epoch);
      check(b.bits===expected && b.time>parentMtp);
    }
    if (!(h%2016)) epoch=b.time;
    times.push(b.time);
    if (times.length>11) times.shift();
    blocks.set(h,{...b,parentMtp});
    last=b;
  }
  const mtp=median(times);
  check(last.digest===tip && mtp>=now-21600 && last.time>=now-10800);
  for (const [h,b] of blocks) if (h>=base) known.set(h,Object.freeze(b));
  if(store && cursor<=height && height-seededEnd<=maxSaved){
    const headers=Array.from({length:height-seededEnd},(_,i)=>blocks.get(seededEnd+1+i).wire);
    try { await store.set({[key]:{first:seededEnd+1,headers}}); }
    catch { /* Storage is optional. Verification above is mandatory. */ }
  }
  return {height,tip,mtp,blocks};
}

export async function proof(net,chain,coin,txid,h) {
  check(hash(txid) && integer(h,1,chain.height));
  let block=chain.blocks.get(h);
  if (!block) {
    check(coin==="LTC" || h<minimum[coin]);
    const s=await net.header(h);
    bytes(s,coin==="XBT" && h>=961640 ? 164 : 80);
    block={root:reverse(s.slice(72,136)),parentMtp:null};
    chain.blocks.set(h,block);
  }
  const {block_height,pos,merkle:branch}=await net.proof(txid,h);
  check(block_height===h && Array.isArray(branch) && branch.length<=24 &&
        integer(pos,0,2**branch.length-1));
  let id=txid;
  for (let i=0;i<branch.length;i++) {
    const other=branch[i];
    check(hash(other));
    id=await txHash((pos>>i)&1 ? reverse(other)+reverse(id) : reverse(id)+reverse(other));
  }
  check(id===block.root);
  return {pos,branch,root:block.root,parentMtp:block.parentMtp};
}
