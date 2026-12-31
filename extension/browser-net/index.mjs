import {check,hash,hex,integer,reverse,sha} from "./bytes.mjs";
import {defaults,mapLimit,read,retryAfter,Unavailable,walletServer} from "./transport.mjs";
import {verify,proof,minimum,rewardFloor,depth} from "./headers.mjs";
import {parseTransaction} from "./transaction.mjs";
import {validate} from "./broadcast.mjs";

export {defaults};
export {decodeTransaction,parseTransaction} from "./transaction.mjs";

const coins={BTC:"bitcoin",LTC:"litecoin",XMR:"monero",USDC:"usd-coin"};
const quotes="https://api.coingecko.com/api/v3/simple/price?ids="+Object.values(coins).join(",")+
             "&vs_currencies=usd&include_last_updated_at=true";
async function prices() {
  const load=async url=>{
    try { return JSON.parse(await read(url,undefined,524288,6000)); }
    catch { return null; }
  };
  const [data,widget]=await Promise.all([load(quotes),load("https://xbt.live/api/widget")]);
  const rates={}, now=Date.now();
  const fresh=ms=>Number.isSafeInteger(ms) && now-ms>=-60000 && now-ms<=900000;
  const valid=n=>typeof n==="number" && n>0 && n<1e9;
  for (const [coin,key] of Object.entries(coins)) {
    const q=data?.[key];
    if (valid(q?.usd) && Number.isSafeInteger(q.last_updated_at) && fresh(1000*q.last_updated_at))
      rates[coin]=q.usd;
  }
  if (fresh(widget?.updated)) {
    if (valid(widget.price)) rates.XBT=widget.price;
    if (!rates.BTC && valid(widget.btcUsd)) rates.BTC=widget.btcUsd;
  }
  return {ok:true,rates,xbtSource:rates.XBT?"XBT.live":null};
}

const keyScript=s=>typeof s==="string" && /^0014[a-f0-9]{40}$/.test(s);
const keyFor=async script=>reverse(await sha(script));
async function history(net,key,max) {
  const items=await net.history(key,max);
  check(Array.isArray(items) && items.length<=max);
  const seen=new Set();
  return items.map(({tx_hash:txid,height})=>{
    check(hash(txid) && !seen.has(txid) && integer(height,-1,net.height));
    seen.add(txid);
    return {txid,height};
  });
}

function balance(rows,height,includeRows) {
  let amount=0n,pending=0n,immature=0n,nextMaturity=null;
  for (const row of rows) {
    const n=BigInt(row.amount);
    if (row.height<=0) pending+=n;
    else if (row.matures>height) {
      immature+=n;
      nextMaturity=Math.min(nextMaturity??row.matures,row.matures);
    } else amount+=n;
  }
  const used=[...new Set(rows.map(r=>r.script))].sort();
  return {amount:String(amount),pending:String(pending),immature:String(immature),
          nextMaturity,height,used,...(includeRows===true?{rows}:{})};
}

async function outputs(net,chain,{op,coin,includeRows,scripts},rewards) {
  const {height}=chain, min=minimum[coin], floor=rewards?rewardFloor(coin):min;
  const seen=new Set(), origins=new Map();
  const groups=await mapLimit(scripts,async script=>{
    const items=await net.unspent(await keyFor(script));
    check(Array.isArray(items) && items.length+seen.size<=512);
    return items.map(({tx_hash:txid,tx_pos:vout,value,height:h})=>{
      const point=txid+":"+vout;
      check(hash(txid) && integer(vout,0,65535) && integer(value,1,8400000000000000) &&
            integer(h,-1,height) && !seen.has(point));
      seen.add(point);
      return {txid,vout,amount:String(value),script,height:h};
    });
  },net.parallel);
  const rows=groups.flat();
  await mapLimit(rows,async row=>{
    const {txid,height:h}=row;
    if (h<=0 || (op==="coins" && (h<floor || height-h<5)) ||
        (op==="balance" && height-h>=depth(coin,h,null))) return;
    const key=txid+":"+h;
    if (!origins.has(key)) origins.set(key,proof(net,chain,coin,txid,h));
    const {pos,parentMtp}=await origins.get(key);
    if (pos===0) row.matures=h+depth(coin,h,parentMtp);
  },net.parallel);
  if (op==="balance") return balance(rows,height,includeRows);
  if (op==="inventory") return {rows,height,minimum:min,rewardFloor:floor};
  const eligible=rows.filter(r=>r.height<=height-5 &&
    (r.matures===undefined ? r.height>=min : rewards && r.height>=floor && r.matures<=height));
  return {rows:eligible,height,...await fees(net)};
}

async function fees(net) {
  const {rate,floor}=await net.feePolicy();
  check(integer(rate,1,1000000)&&integer(floor,1,rate));
  return {rate,floor};
}

async function previous(net,chain,coin,txid,at,rewards,legacy) {
  const {height,tip,mtp}=chain;
  const {root,branch,pos,parentMtp}=await proof(net,chain,coin,txid,at);
  if (pos===0) check(rewards && height>=at+depth(coin,at,parentMtp));
  else check(at>=minimum[coin]);
  if (legacy) check(integer(pos,1,999999) && integer(branch.length,1,20));
  const raw=await net.raw(txid);
  check(typeof raw==="string" && raw.length<800000);
  const tx=await parseTransaction(raw,txid,coin);
  check(tx.coinbase===(pos===0));
  const result={height,raw,root,pos,branch};
  if (legacy) return {ok:true,coin,tip,mtp,at,parentMtp,...result};
  if (pos===0) Object.assign(result,{at,parentMtp});
  return result;
}

async function wallet(msg) {
  const {coin,op,endpoint,script,scripts=[],txid,height:at}=msg;
  const rewards=coin!=="LTC" && msg.allowRewards===true;
  check(Object.hasOwn(defaults,coin) && typeof coin==="string");
  const multiple=["balance","inventory","coins","used"].includes(op);
  const submit=op==="broadcast" || op==="swap-broadcast";
  check(multiple || submit || ["test","previous","swap-history","fees"].includes(op));
  check(Array.isArray(scripts) && scripts.length<=40 && new Set(scripts).size===scripts.length &&
        scripts.every(keyScript) && (scripts.length>0)===multiple);
  if (op==="swap-history") check(keyScript(script) || (typeof script==="string" && /^0020[a-f0-9]{64}$/.test(script)));
  if (op==="previous") check(hash(txid) && integer(at,rewards?rewardFloor(coin):minimum[coin],0x7fffffff));
  const expected=submit ? await validate(msg) : null;
  return walletServer(coin,endpoint,async(net,broadcast)=>{
    if (op==="fees") return fees(net);
    if (op==="previous") check(at<=net.height-5);
    const chain=await verify(net,coin,op==="previous"?at:undefined);
    if (op==="test") {
      if (!net.protocol) return {height:chain.height};
      // Exercise read methods with a throwaway script, never a wallet address.
      const key=hex(crypto.getRandomValues(new Uint8Array(32)));
      try {
        if(net.status)await net.status(key);
        const [utxos,,rate]=await Promise.all([net.unspent(key),history(net,key,128),net.rate()]);
        check(Array.isArray(utxos) && !utxos.length && integer(rate,1,1000000));
      } catch (error) {
        if(error instanceof Unavailable&&endpoint===defaults[coin]){
          error.stage="methods";
          throw error;
        }
        return {error:"Wallet request unavailable",stage:"methods"};
      }
      return {height:chain.height,protocol:net.protocol,...(net.provider?{provider:net.provider}:{})};
    }
    if (op==="previous") return await previous(net,chain,coin,txid,at,rewards,false);
    if (op==="used") {
      const used=await mapLimit(scripts,async s=>await net.used(await keyFor(s)) ? s : null,net.parallel);
      return {used:used.filter(Boolean)};
    }
    if (op==="swap-history") return {rows:await history(net,await keyFor(script),128)};
    if (submit) {
      // Connecting and verifying headers can use up the remaining bid time.
      if(msg.sendBy!==undefined)check(Number.isSafeInteger(msg.sendBy)&&Date.now()<msg.sendBy*1000);
      check(await broadcast(msg.raw)===expected);
      return {txid:expected};
    }
    return await outputs(net,chain,msg,rewards);
  });
}

async function probe(msg) {
  const {coin,endpoint,scripts,inclusion,watch}=msg;
  const keys=Object.keys(msg);
  check(typeof coin==="string" && Object.hasOwn(defaults,coin) && keys.includes("endpoint") &&
        (keys.length===2 || (keys.length===3 && [scripts,inclusion,watch].filter(x=>x!==undefined).length===1)));
  if (scripts!==undefined) check(Array.isArray(scripts) && scripts.length===2 && scripts.every(hash) && scripts[0]!==scripts[1]);
  if (watch!==undefined) check(coin!=="LTC" && hash(watch));
  if (inclusion!==undefined) check(coin!=="LTC" && Object.keys(inclusion).length===2 &&
    hash(inclusion.txid) && integer(inclusion.height,minimum[coin],0x7fffffff));
  return walletServer(coin,endpoint,async net=>{
    if (inclusion) check(inclusion.height<=net.height);
    const chain=await verify(net,coin,inclusion?.height);
    const {height,tip,mtp}=chain;
    if (inclusion) return await previous(net,chain,coin,inclusion.txid,inclusion.height,false,true);
    if (watch) {
      const candidates=(await history(net,watch,32)).filter(r=>r.height>=minimum[coin]);
      return {ok:true,coin,height,tip,mtp,root:null,parentMtp:null,candidates};
    }
    if (!scripts) return {ok:true,height};
    const amounts=await mapLimit(scripts,net.confirmed);
    check(amounts.every(n=>integer(n,0,Number.MAX_SAFE_INTEGER)));
    return {ok:true,height,amount:String(BigInt(amounts[0])+BigInt(amounts[1]))};
  });
}

export async function handle(message) {
  try {
    // Snapshot values before any network await, including the exact signed
    // bytes validated for a single submission.
    const msg=structuredClone(message);
    check(msg && typeof msg==="object" && !Array.isArray(msg));
    const size=JSON.stringify(msg).length;
    check(size<=(msg.type==="wallet" && msg.op==="broadcast"?155648:
      msg.type==="wallet" && msg.op==="swap-broadcast"?10240:4096));
    if (Object.keys(msg).length===1) {
      if (msg.type==="prices" || msg.prices===true) return await prices();
      if (msg.coin==="XMR") return {ok:true,unlinked:true};
    }
    if (msg.type==="wallet") {
      try { return await wallet(msg); }
      catch (error) {
        if (msg.coin==="LTC" && msg.endpoint===defaults.LTC &&
            ["balance","test"].includes(msg.op)) {
          const seconds=retryAfter(msg.coin);
          if (seconds) return {error:"Electrum temporarily unavailable",retryAfter:seconds};
        }
        if(msg.op==="test")return {error:"Wallet request unavailable",stage:error?.stage??"headers"};
        throw error;
      }
    }
    if (!Object.hasOwn(msg,"type")) return await probe(msg);
  } catch { /* Never expose wallet data, provider errors, or URLs. */ }
  return {ok:false,error:"Wallet request unavailable"};
}
