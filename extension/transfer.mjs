// Native SegWit wallet transfers. The extension constructs and verifies the outputs.
// Nothing in this module is exposed through the website's messaging interface.
import {secp256k1 as ec,sha256} from "./crypto-lib.js";
import {transaction,rewardHeight,hex,unhex,concat} from "./transaction.mjs";
import {fundingBytes,signFundingInput,keyScript} from "./swap-sign.mjs";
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

// P2WPKH inputs use at most 68 vbytes. Include the marker, flag and compact input count.
function virtualSize(count,outputs){
  return 11+68*count+31*outputs+(count>=253?2:0);
}
function networkFee(rate,count,outputs){
  const size=virtualSize(count,outputs);
  return (BigInt(Math.max(rate,1000))*BigInt(size)+999n)/1000n;
}
export function selectTransfer(account,{rows,height,rate},requested){
  requireThat(Number.isSafeInteger(height)&&height>0&&Number.isSafeInteger(rate)&&rate>0&&rate<=1000000);
  const max=requested==="max";
  requireThat(max||typeof requested==="bigint"&&requested>=546n);
  const pool=new Map(account.flat().map(a=>[a.script,a]));
  const seen=new Set(),eligible=[];
  for(const row of rows){
    if(!Number.isSafeInteger(row.height)||row.height<=0||height-row.height<5||
       row.matures!==undefined&&!(Number.isSafeInteger(row.matures)&&row.matures<=height)||!pool.has(row.script))continue;
    const id=row.txid+":"+row.vout;
    unhex(row.txid,32);
    requireThat(!seen.has(id)&&Number.isInteger(row.vout)&&row.vout>=0&&row.vout<65536&&
      typeof row.amount==="string"&&/^[1-9]\d{0,15}$/.test(row.amount));
    seen.add(id);
    eligible.push({row,source:pool.get(row.script),value:BigInt(row.amount)});
  }
  requireThat(eligible.length<=512);
  // Prefer one sufficient input. Otherwise take the largest first to minimize fees.
  eligible.sort((a,b)=>Number(a.value-b.value));
  const single=!max&&eligible.find(i=>i.value>=requested+networkFee(rate,1,1));
  const inputs=[];
  let total=0n;
  for(const input of single?[single]:eligible.reverse()){
    inputs.push(input);
    total+=input.value;
    if(!max&&total>=requested+networkFee(rate,inputs.length,1))break;
  }
  const minimum=networkFee(rate,inputs.length,1);
  const amount=max?total-minimum:requested;
  if(amount<546n||total<amount+minimum)throw Error("Insufficient spendable funds after the network fee.");
  const remaining=total-amount-networkFee(rate,inputs.length,2);
  const change=remaining>=546n?remaining:0n;
  const fee=total-amount-change;
  if(fee>100000n)throw Error("Network fee exceeds the wallet limit. Try again when fees are lower.");
  const outputs=change?2:1;
  return {inputs,amount,fee,change,max,rate:Math.max(rate,1000),vbytes:virtualSize(inputs.length,outputs),
    addedFee:fee-networkFee(rate,inputs.length,outputs)};
}

export function planTransfer(coin,account,snapshot,address,requested,changeIndex){
  const script=destination(coin,address);
  const plan=selectTransfer(account,snapshot,requested);
  const changeScript=account[1][changeIndex]?.script;
  if(plan.change&&(!changeScript||script===changeScript||plan.inputs.some(i=>i.row.script===changeScript)))
    throw Error("No fresh change address available.");
  return {coin,address,script,...plan,changeScript,changeIndex};
}

export function verifyPrevious(coin,row,proof){
  const reward=proof.pos===0;
  if(reward){
    const unlock=rewardHeight(coin,row.height,proof.parentMtp);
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

export async function signTransfer(raw,p,proofs){
  const {coin,inputs}=p;
  requireThat(p.script===destination(coin,p.address)&&p.amount>=546n&&p.fee>0n&&p.fee<=100000n&&
    p.amount+p.fee+p.change===inputs.reduce((n,i)=>n+BigInt(i.row.amount),0n)&&
    (p.change===0n||!p.max&&p.change>=546n));
  for(const {row} of inputs)verifyPrevious(coin,row,proofs.get(row.txid));
  if(p.change)await withAddressKey(raw,coin,1,p.changeIndex,k=>{
    requireThat(p.changeScript==="0014"+hex(keyScript(ec.getPublicKey(k)).slice(3,23)));
  });
  const outputs=[{amount:p.amount,script:unhex(p.script,22)}];
  if(p.change)outputs.push({amount:p.change,script:unhex(p.changeScript,22)});
  const tx={version:2,locktime:0,walletTransfer:true,outputs,inputs:inputs.map(({row})=>({
    sequence:0xfffffffd,txid:unhex(row.txid,32),vout:row.vout,prevAmount:BigInt(row.amount),script:unhex(row.script,22)
  }))};
  const witnesses=[];
  for(const [i,{source}] of inputs.entries()){
    witnesses.push(await withAddressKey(raw,coin,source.branch,source.index,key=>signFundingInput(coin,tx,i,key)));
  }
  const bytes=fundingBytes(tx,witnesses),decoded=transaction(bytes);
  const txid=hex(sha256(sha256(fundingBytes(tx))).reverse());
  requireThat(decoded.id===txid&&decoded.inputs.length===inputs.length&&decoded.outputs.length===outputs.length&&
    outputs.every((o,i)=>o.amount===decoded.outputs[i].amount&&hex(o.script)===hex(decoded.outputs[i].script)));
  const vbytes=Math.ceil((decoded.strippedSize*3+bytes.length)/4);
  return {raw:hex(bytes),txid,vbytes};
}
