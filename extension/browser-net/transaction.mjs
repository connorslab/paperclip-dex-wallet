import {bytes, check, hash, hex, integer, reverse} from "./bytes.mjs";

// Bitcoin-family legacy and native/wrapped SegWit. Reject other optional
// data flags except an empty Litecoin HogEx extension, non-minimal counts, and ambiguous leaves.
// This authenticates serialization against a txid, not signatures or inclusion.
export async function parseTransaction(rawHex, expectedTxid, coin) {
  check(hash(expectedTxid) && typeof rawHex==="string" && integer(rawHex.length,20,8000000));
  const b=bytes(rawHex);
  const {tx,end,stripped}=parseAt(b,0,false,coin);
  check(end===b.length && await digest(stripped)===expectedTxid);
  return {...tx,txid:expectedTxid};
}

async function digest(stripped) {
  const sha=b=>crypto.subtle.digest("SHA-256",b);
  return hex(new Uint8Array(await sha(await sha(stripped))).reverse());
}

// The scan consumes a whole raw block. Keep only the input outpoints and
// output data for later inspection. Every txid must still enter the Merkle tree.
export async function blockTransactions(b,coin="XBT",height) {
  check(b instanceof Uint8Array && integer(b.length,165,4000000));
  const view=new DataView(b.buffer,b.byteOffset,b.byteLength);
  check(["BTC","LTC","XBT"].includes(coin));
  let at=coin==="XBT"?164:80;
  let count=b[at++];
  if(count===253){
    count=view.getUint16(at,true);
    check(count>=253);
    at+=2;
  }else check(count<253);
  check(integer(count,1,32768));
  if(coin==="XBT")check(count===view.getUint16(108,true));
  const list=[];
  let hogEx=false;
  while (list.length<count) {
    const work=[];
    for (let i=0;i<64 && list.length<count;i++) {
      const {tx,end,stripped,extension}=parseAt(b,at,true,coin);
      if(extension){
        check(count>=2&&list.length===count-1&&/^5820[0-9a-f]{64}$/.test(tx.outputs[0].script));
        hogEx=true;
      }
      check(tx.coinbase===(list.length===0));
      list.push(tx);
      at=end;
      work.push(digest(stripped).then(id=>{tx.txid=id;}));
    }
    await Promise.all(work);
  }
  if(at!==b.length){
    // Full Litecoin nodes can append an MWEB block after HogEx. Only the
    // base transaction vector (including HogEx peg-outs) can pay a P2WPKH
    // lock. Its entire Merkle root is checked by the caller. Never use the
    // MWEB payload as evidence. Require its presence flag and header height.
    check(coin==="LTC"&&hogEx&&b[at++]===1&&integer(height,1,0x7fffffff));
    let h=0;
    for(;;){
      const v=b[at++];
      h=h*128+(v&127);
      check(h<=height);
      if(!(v&128))break;
      h++;
    }
    check(h===height&&b.length-at>=5*32+2+3);
  }
  return list;
}

function parseAt(b,offset,scan,coin) {
  const data=new DataView(b.buffer,b.byteOffset,b.byteLength);
  let at=offset;
  function take(n) {
    check(at+n<=b.length);
    at+=n;
    return b.subarray(at-n,at);
  }
  function number(n) { return take(n).reduceRight((a,v)=>256*a+v,0); }
  function count(max) {
    const t=number(1);
    check(t<255);
    const n=t<253 ? t : number(t===253?2:4);
    check(n<=max && (t<253 || n>=(t===253?253:65536)));
    return n;
  }
  const version=number(4), marker=b[at]===0;
  const flags=marker ? (number(1),number(1)) : 0;
  if(marker)check(flags===1||coin==="LTC"&&(flags===8||flags===9));
  const segwit=!!(flags&1);
  const start=at, inputs=[], outputs=[], seen=new Set();
  const n=count(Math.floor(b.length/41));
  check(n>0);
  let coinbase=false;
  for (let i=0;i<n;i++) {
    const txid=reverse(hex(take(32))), vout=number(4);
    const script=hex(take(count(10000))), sequence=number(4), key=txid+":"+vout;
    check(!seen.has(key));
    seen.add(key);
    if (txid==="0".repeat(64)) {
      check(n===1 && vout===0xffffffff && integer(script.length,4,200));
      coinbase=true;
    } else check(vout!==0xffffffff);
    inputs.push(scan?{txid,vout}:{txid,vout,script,sequence});
  }
  const m=count(Math.floor(b.length/9));
  check(m>0);
  let total=0n;
  for (let i=0;i<m;i++) {
    const amount=data.getBigUint64(at,true);
    at+=8;
    total+=amount;
    check(total<=(scan&&coin!=="LTC"?2100000000000000n:8400000000000000n));
    outputs.push({amount,script:hex(take(count(10000)))});
  }
  const end=at;
  if (segwit) {
    let hasWitness=false;
    for (const input of inputs) {
      const size=count(b.length);
      if (size) hasWitness=true;
      if (!scan) input.witness=[];
      for (let i=0;i<size;i++) {
        const value=take(count(b.length));
        if (!scan) input.witness.push(hex(value));
      }
    }
    check(hasWitness);
  }
  if(flags&8)check(number(1)===0);
  const locktime=number(4);
  const stripped=new Uint8Array(8+end-start);
  stripped.set(b.subarray(offset,offset+4));
  stripped.set(b.subarray(start,end),4);
  stripped.set(b.subarray(at-4,at),stripped.length-4);
  check(stripped.length!==64);
  return {tx:{version,locktime,coinbase,segwit,inputs,outputs},end:at,stripped,extension:!!(flags&8)};
}

export async function decodeTransaction(rawHex, expectedTxid, vout) {
  const {outputs}=await parseTransaction(rawHex,expectedTxid);
  check(integer(vout,0,outputs.length-1));
  return {txid:expectedTxid,vout,...outputs[vout]};
}
