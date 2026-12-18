// Validate the wallet's bounded native SegWit serializations before any
// submission. Signing and approval remain the caller's responsibility.
import {check, bytes, hex, integer, little, sha, txHash} from "./bytes.mjs";
import {minimumTimedLock} from "../lock-policy.mjs";

const coordinator = {
  BTC:"0014655c537dfab000a3864e926dfbc9c796ea684bde",
  XBT:"0014fa654b8076f0de2315aea28a3a9276e02bd3e571",
  LTC:"001486c4d7e8f7dba28e55e6e65e0e17b2156d61c1ce"
};
const p=2n**256n-2n**32n-977n;
function pubkey(s) {
  check(/^0[23][0-9a-f]{64}$/.test(s));
  const x=BigInt("0x"+s.slice(2));
  check(x<p);
  let y=(x**3n+7n)%p, acc=1n;
  for (let e=(p-1n)/2n; e; e>>=1n) {
    if (e&1n) acc=acc*y%p;
    y=y*y%p;
  }
  check(acc===1n);
}
function lock(s) {
  check(/^5221[0-9a-f]{66}21[0-9a-f]{66}52ae$/.test(s));
  const leader=s.slice(4,70), follower=s.slice(72,138);
  check(leader!==follower);
  pubkey(leader);
  pubkey(follower);
  return follower;
}
function refund(s,seq) {
  check((seq&65535) && !(seq&~0x40ffff));
  const size=seq<128 ? 1 : seq<32768 ? 2 : 3;
  const delay=seq<=16 ? little(80+seq,1) : little(size,1)+little(seq,size);
  return "6351b275"+s+"67"+delay+"b27521"+lock(s)+"ac68";
}
function signature(s,coin) {
  const v=bytes(s);
  check(integer(v.length,9,73) && v[0]===48 && v[1]===v.length-3 && v.at(-1)===(coin==="XBT"?33:1));
  const order=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  let at=2;
  for (const max of [order-1n,order/2n]) {
    check(v[at++]===2);
    const n=v[at++];
    check(integer(n,1,33) && at+n<v.length && v[at]<128 && (n===1 || v[at] || v[at+1]>=128));
    const k=BigInt("0x"+hex(v.subarray(at,at+n)));
    check(k>0n && k<=max);
    at+=n;
  }
  check(at===v.length-1);
}
async function witness(coin,swap,{seq,vout},scripts,amounts,items) {
  const [a,b,c,d,e]=items, [out,fee,change]=scripts;
  const key=s=>s.startsWith("0014");
  const sig=s=>signature(s,coin);
  if (!swap) {
    check(items.length===2 && seq===0xfffffffd && vout<65536 && scripts.length<=2 && scripts.every(key));
    sig(a);
    pubkey(b);
    return;
  }
  if (items.length===2) {
    if (!key(out)) {
      check(seq===0xfffffffe && vout<65536 && scripts.length>=2 && /[1-9a-f]/.test(out.slice(4)));
      check(integer(amounts[0],coin==="LTC"?100000:25000,1e15) && fee===coordinator[coin] &&
            amounts[1]===Math.floor((amounts[0]+48)/49));
      if (change) check(key(change) && /[1-9a-f]/.test(change.slice(4)) && change!==fee);
    } else {
      check(scripts.every(key));
      if (scripts.length===1) check(seq===0 && vout===0);
      else check(seq===0xfffffffe && fee===coordinator[coin] && out!==fee && change!==fee);
    }
    pubkey(b);
    sig(a);
    return;
  }
  check(scripts.length===1);
  if (items.length===5) {
    check(!a && d==="01" && seq===1 && vout===0 && key(out) && /[1-9a-f]/.test(out.slice(4)));
    check(e.length===236 && e.slice(152,154)==="03");
    const delay=bytes(e.slice(154,160)).reduceRight((n,x)=>n*256+x,0);
    check(integer(delay,0x400000+Math.ceil(minimumTimedLock/512),0x400000+675) &&
          e===refund(e.slice(8,150),delay));
    sig(b); sig(c);
  } else if (items.length===4) {
    check(!a);
    if (!seq) { check(key(out)); lock(d); }
    else check(out==="0020"+await sha(refund(d,seq)));
    sig(b); sig(c);
  } else {
    check(items.length===3 && !b && !vout && key(out) && c===refund(c.slice(8,150),seq));
    sig(a);
  }
}
export async function validate({coin,raw,op,txid}) {
  const swap=op==="swap-broadcast";
  check(typeof raw==="string" && integer(raw.length,200,swap?9770:153600) &&
        /^020000000001[0-9a-f]+00000000$/.test(raw));
  const buf=bytes(raw);
  let at=6;
  function take(n) {
    check(at+n<=buf.length-4);
    at+=n;
    return buf.subarray(at-n,at);
  }
  const num=n=>take(n).reduceRight((v,x)=>v*256+x,0);
  const prefix=num(1), count=prefix===253?num(2):prefix, points=new Set(), inputs=[];
  check((prefix<253||prefix===253&&count>=253) && integer(count,1,swap?32:512));
  for (let i=0;i<count;i++) {
    const hash=take(32), vout=num(4), point=hex(hash)+":"+vout;
    check(hash.some(Boolean) && !points.has(point) && vout!==0xffffffff && num(1)===0);
    points.add(point);
    inputs.push({vout,seq:num(4)});
  }
  const n=num(1), scripts=[], amounts=[];
  check(integer(n,swap&&count>1?2:1,swap?3:2));
  let total=0;
  for (let i=0;i<n;i++) {
    const amount=num(8), script=hex(take(num(1)));
    total+=amount;
    check(amount>=546 && total<=(swap?2.1e15:8.4e15) && /^(0014[0-9a-f]{40}|0020[0-9a-f]{64})$/.test(script));
    scripts.push(script); amounts.push(amount);
  }
  const stripped=raw.slice(0,8)+raw.slice(12,2*at)+raw.slice(-8);
  for (const input of inputs) {
    const size=num(1);
    check(count===1 ? integer(size,2,5) && buf.length<=(size===5?353:330) : size===2);
    const items=Array.from({length:size},()=>{
      const len=num(1);
      check(len<253);
      return hex(take(len));
    });
    await witness(coin,swap,input,scripts,amounts,items);
  }
  check(at===buf.length-4);
  const id=await txHash(stripped);
  check(!swap || txid===id);
  return id;
}
