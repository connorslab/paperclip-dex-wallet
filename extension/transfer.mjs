// Single native SegWit input. The extension constructs and verifies the outputs.
// Nothing in this module is exposed through the website's messaging interface.
import {secp256k1 as ec,sha256} from "./crypto-lib.js";
import {transaction,rewardHeight,hex,unhex,concat} from "./transaction.mjs";
import {spendDigest,keyScript,signedBytes,spendId} from "./swap-sign.mjs";
import {destination} from "./receive.mjs";
import {withAddressKey} from "./vault.mjs";

function requireThat(value){ if(!value)throw Error("Wallet transaction check failed") }
export function parseAmount(text){
  requireThat(/^(0|[1-9]\d{0,7})(\.\d{1,8})?$/.test(text));
  const [whole,part=""]=text.split(".");
  const n=BigInt(whole+part.padEnd(8,"0"));
  requireThat(n>=546n&&n<=8400000000000000n);
  return n;
}
export function formatAmount(n){
  return (String(n/100000000n)+"."+String(n%100000000n).padStart(8,"0")).replace(/\.?0+$/,"");
}

export function planTransfer(coin,account,snapshot,address,amount,changeIndex){
  const script=destination(coin,address);
  const {rows,height,rate}=snapshot;
  requireThat(Number.isSafeInteger(height)&&Number.isSafeInteger(rate)&&rate>0&&rate<=1000000);
  const pool=account.flat();
  const fee=(BigInt(Math.max(rate,1000))*141n+999n)/1000n;
  requireThat(fee<=100000n);
  const eligible=rows.filter(row=>Number.isSafeInteger(row.height)&&row.height>0&&
    height-row.height>=5&&(row.matures===undefined||row.matures<=height)&&pool.some(x=>x.script===row.script)&&
    /^[1-9]\d{0,15}$/.test(row.amount));
  eligible.sort((a,b)=>Number(BigInt(a.amount)-BigInt(b.amount)));
  const row=eligible.find(x=>BigInt(x.amount)>=amount+fee);
  if(!row)throw Error("No single confirmed output covers this amount and fee.");
  unhex(row.txid,32);
  requireThat(Number.isInteger(row.vout)&&row.vout>=0&&row.vout<65536);
  const source=pool.find(x=>x.script===row.script);
  const rest=BigInt(row.amount)-amount-fee;
  const change=rest>=546n?rest:0n;
  const changeScript=account[1][changeIndex]?.script;
  if(change&&(!changeScript||script===changeScript||source.script===changeScript))throw Error("No fresh change address available.");
  const actualFee=BigInt(row.amount)-amount-change;
  requireThat(amount>=546n&&actualFee<=100000n);
  return {coin,address,script,amount,fee:actualFee,source,row,change,changeScript,changeIndex};
}

export function verifyPrevious(plan,proof){
  const {row}=plan;
  const reward=proof.pos===0;
  if(reward){
    const unlock=rewardHeight(plan.coin,row.height,proof.parentMtp);
    requireThat(row.matures===unlock&&proof.at===row.height&&proof.height>=unlock);
  }else requireThat(row.matures===undefined);
  const tx=transaction(unhex(proof.raw),reward);
  requireThat(tx.id===row.txid&&tx.strippedSize!==64&&tx.outputs[row.vout]?.amount===BigInt(row.amount)&&
    hex(tx.outputs[row.vout].script)===row.script&&Number.isSafeInteger(proof.height)&&proof.height>=row.height+5);
  let pos=proof.pos,hash=unhex(tx.id,32).reverse();
  requireThat(Number.isSafeInteger(pos)&&pos>=0&&Array.isArray(proof.branch)&&proof.branch.length<=20&&pos<2**proof.branch.length);
  for(const item of proof.branch){
    const peer=unhex(item,32).reverse();
    requireThat(!(pos&1)||hex(hash)!==hex(peer));
    hash=sha256(sha256(pos&1?concat(peer,hash):concat(hash,peer)));
    pos>>>=1;
  }
  requireThat(hex(hash.reverse())===proof.root);
}

export async function signTransfer(raw,p,proof){
  verifyPrevious(p,proof);
  const {coin,row,source}=p;
  const chain=coin==="LTC"?"BTC":coin; // Litecoin v0 uses the BIP143 digest.
  requireThat(p.script===destination(coin,p.address)&&p.amount>=546n&&p.fee>0n&&p.fee<=100000n&&
    p.amount+p.fee+p.change===BigInt(row.amount)&&(p.change===0n||p.change>=546n));
  if(p.change)await withAddressKey(raw,coin,1,p.changeIndex,k=>{
    requireThat(p.changeScript==="0014"+hex(keyScript(ec.getPublicKey(k)).slice(3,23)));
  });
  return withAddressKey(raw,coin,source.branch,source.index,key=>{
    const pub=ec.getPublicKey(key),script=keyScript(pub);
    requireThat(row.script==="0014"+hex(script.slice(3,23)));
    const outputs=[{amount:p.amount,script:unhex(p.script,22)}];
    if(p.change)outputs.push({amount:p.change,script:unhex(p.changeScript,22)});
    const tx={version:2,locktime:0,sequence:0xfffffffd,txid:unhex(row.txid,32),vout:row.vout,
      prevAmount:BigInt(row.amount),script,outputs};
    const digest=spendDigest(chain,tx);
    const opts={prehash:false,format:"der",lowS:true};
    const sig=ec.sign(digest,key,opts);
    requireThat(ec.verify(sig,digest,pub,opts));
    const bytes=signedBytes(tx,[concat(sig,Uint8Array.of(chain==="BTC"?1:0x21)),pub]);
    const decoded=transaction(bytes),txid=hex(spendId(tx));
    requireThat(decoded.id===txid&&decoded.outputs.length===outputs.length&&
      outputs.every((o,i)=>o.amount===decoded.outputs[i].amount&&hex(o.script)===hex(decoded.outputs[i].script)));
    return {raw:hex(bytes),txid};
  });
}
