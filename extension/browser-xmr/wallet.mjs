import {withWallet} from "./engine.mjs";
import {check,servers,tip} from "./network.mjs";
import {cacheFor} from "./cache.mjs";
const hash=s=>typeof s==="string"&&/^[0-9a-f]{64}$/.test(s);
const uint=n=>typeof n==="bigint"&&n>=0n&&n<2n**64n;
const address=s=>typeof s==="string"&&/^[48][1-9A-HJ-NP-Za-km-z]{94}$/.test(s);
export async function summary(w,uri){
  const balance=await w.getBalance(0),free=await w.getUnlockedBalance(0);
  const subs=await w.getSubaddresses(0),used=[];
  check(uint(balance)&&uint(free)&&free<=balance);
  for(const s of subs){
    const i=s.getIndex();
    check(Number.isSafeInteger(i)&&i>=0&&i<=50000);
    if(i&&s.getIsUsed())used.push(i-1);
  }
  let pending=0n;
  for(const tx of await w.getTxs({inTxPool:true,isIncoming:true})){
    if(tx.getIsConfirmed()||tx.getIsFailed())continue;
    for(const t of tx.getIncomingTransfers()??[]){
      if(t.getAccountIndex()===0){check(uint(t.getAmount()));pending+=t.getAmount()}
    }
  }
  check(uint(pending));
  return {height:await w.getHeight(),amount:String(free),balance:String(balance),locked:String(balance-free),
    pending:String(pending),used,scanned:subs.length-1,server:new URL(uri).hostname,verified:true};
}
export async function transfer(w,m,{to,amount,account,priority=0},review,now=Date.now){
  check(Number.isInteger(priority)&&priority>=0&&priority<=3);
  const sweep=amount==="max";
  check(address(to)&&(sweep||typeof amount==="string"&&/^[1-9][0-9]{0,19}$/.test(amount)&&uint(BigInt(amount))));
  await m.MoneroUtils.validateAddress(to,m.MoneroNetworkType.MAINNET);
  const funds=await w.getUnlockedBalance(0);
  check(uint(funds)&&funds>0n);
  let tx;
  if(sweep){
    const txs=await w.sweepUnlocked({accountIndex:0,address:to,priority,relay:false,sweepEachSubaddress:false});
    // A single review and receipt must cover the entire sweep.
    check(txs.length===1);
    tx=txs[0];
    check(uint(tx.getFee())&&funds>tx.getFee());
    amount=String(funds-tx.getFee());
  }else{
    check(funds>BigInt(amount));
    tx=await w.createTx({accountIndex:0,address:to,amount:BigInt(amount),priority,relay:false,canSplit:false});
  }
  const value=BigInt(amount);
  const txid=tx.getHash(),fee=tx.getFee(),out=tx.getOutgoingTransfer(),dest=out.getDestinations();
  check(hash(txid)&&!tx.getIsRelayed()&&!tx.getRelay()&&uint(fee)&&fee>0n&&fee<=10000000000n&&
    value+fee<=funds&&out.getAccountIndex()===0&&dest.length===1&&
    dest[0].getAddress()===to&&dest[0].getAmount()===value&&out.getAmount()===value);
  const expires=now()+50000;
  const consent=await review({txid,to,amount,priority,fee:String(fee),expires});
  check(consent?.type==="monero"&&consent.op==="relay"&&consent.account===account&&
    consent.txid===txid&&Object.keys(consent).length===4&&now()<expires&&tx.getHash()===txid);
  check(await w.relayTx(tx)===txid);
  return {txid};
}
export async function walletRequest(msg,progress,review){
  const {type,op,keys,server,account}=msg;
  check(type==="monero");
  if(op==="test"){
    for(const uri of servers(server)){
      try{return {height:await tip(uri),server:new URL(uri).hostname,verified:true}}catch{}
    }
    throw Error("Daemon unavailable");
  }
  check((op==="balance"||op==="prepare")&&hash(account)&&hash(keys?.spend)&&address(keys.first)&&address(keys.last));
  const id=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(keys.primary));
  check(Array.from(new Uint8Array(id),b=>b.toString(16).padStart(2,"0")).join("")===account);
  const options={server,onProgress:progress,cache:cacheFor(account,keys.password)};
  if(op==="prepare")return withWallet(keys,options,(wallet,m)=>transfer(wallet,m,msg,review));
  options.balanceCheckpoint=msg.balanceCheckpoint;
  return withWallet(keys,options,async(wallet,m,uri,checkpoint)=>{
    const result=await summary(wallet,uri);
    if(checkpoint&&result.pending==="0"&&result.locked==="0")result.checkpoint=checkpoint;
    return result;
  });
}
