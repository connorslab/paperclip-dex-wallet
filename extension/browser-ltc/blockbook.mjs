// Independent Litecoin reads for BlockCypher outages. Only immutable blocks
// may be shared across operations. Index lookups always read fresh state.
import {bytes,check,hash,hex,integer,txHash} from "../browser-net/bytes.mjs";
import {genesis} from "../browser-net/headers.mjs";
import {read,Unavailable} from "../browser-net/transport.mjs";
import {blockTransactions} from "../browser-net/transaction.mjs";
import {shared} from "../browser-net/blockcypher.mjs";
import {verifiedOrder} from "./proof.mjs";

async function get(path,until,limit=1600000){
  const left=until-performance.now();
  check(left>0);
  const url="https://litecoinblockexplorer.net/api/v2/"+path;
  try{return JSON.parse(await read(url,undefined,limit,Math.min(12000,left)))}
  catch(error){
    // A secondary outage must not trigger retries of the primary provider.
    if(error instanceof Unavailable)throw Error("Litecoin index unavailable");
    throw error;
  }
}

export async function tip(until){
  const {blockbook,backend}=await get("",until);
  check(blockbook.coin==="Litecoin"&&blockbook.inSync===true&&backend.chain==="main");
  return {height:backend.blocks,hash:backend.bestBlockHash};
}

export async function head(until){
  const [first,current]=await Promise.all([get("block-index/0",until),tip(until)]);
  check(first.blockHash===genesis.LTC);
  return current;
}

export async function rate(until){
  const {result}=await get("estimatefee/6",until);
  check(typeof result==="string"&&/^0\.\d{1,8}$/.test(result));
  const value=Number(result.slice(2).padEnd(8,"0"));
  check(integer(value,1,1000000));
  return value;
}

export function rawBlock(id,until){
  check(hash(id));
  return shared("ltc-raw:"+id,async()=>{
    const {hex}=await get("rawblock/"+id,until,8000100);
    check(typeof hex==="string"&&hex.length<=8000000);
    return bytes(hex);
  });
}

export async function order(block,height,until){
  const raw=await rawBlock(block.digest,until);
  check(await txHash(hex(raw.subarray(0,80)))===block.digest);
  const txs=await blockTransactions(raw,"LTC",height);
  return verifiedOrder(txs.map(tx=>tx.txid),block.root);
}

export async function lookup(txid,until){
  check(hash(txid));
  const tx=await get("tx/"+txid+"?spending=true",until);
  check(tx.txid===txid&&Array.isArray(tx.vin)&&Array.isArray(tx.vout));
  const outputs=tx.vout.map((out,n)=>{
    check(out.n===n&&typeof out.value==="string"&&/^\d+$/.test(out.value)&&
      Number.isSafeInteger(Number(out.value))&&typeof out.hex==="string");
    const item={script:out.hex,value:Number(out.value)};
    if(out.spent===true){
      check(hash(out.spentTxId));
      item.spent_by=out.spentTxId;
    }else check((out.spent===false||out.spent===undefined)&&out.spentTxId===undefined&&out.spentHeight===undefined);
    return item;
  });
  return {hex:tx.hex,vin_sz:tx.vin.length,vout_sz:outputs.length,outputs,
    confirmations:tx.confirmations,block_height:tx.blockHeight,block_hash:tx.blockHash};
}

export async function checkEmpty(address,until){
  const a=await get("address/"+address+"?details=basic",until,8192);
  check(a.address===address&&a.txs===0&&a.unconfirmedTxs===0&&a.balance==="0"&&
    a.totalReceived==="0"&&a.totalSent==="0"&&(a.unconfirmedBalance??"0")==="0");
}
