// Display estimates only. No keys, approval, coin reservation or submission.
// The DEX budget is gross. The offer planner deducts the coordination fee.
import {fundingInventory} from "./operator-settle.mjs";
import {reservedInputs} from "./smart-buy.mjs";
import {gasMarket,payerFunding} from "./operator-evm-gas.mjs";
import {claimGasRequest} from "./operator-fees.mjs";
import {reader} from "./operator-peer.mjs";
import {reviewMoneroEntry} from "./operator-xmr-entry.mjs";
import {xmrFundingSize} from "./operator-xmr-utxo.mjs";

const evm=c=>c==="ETH"||c==="USDC";
const assets=["BTC","XBT","LTC","XMR","ETH","USDC"];
const min=(a,b)=>a<b?a:b;
const budgets=fn=>Array.from({length:15},(_,i)=>{
  const value=fn(BigInt(i+1));
  return value>0n?String(value):"0";
});

// Smart Buy funds each leg separately. Budget for one lock per offer
// and the additional witnesses. Final input grouping depends on offer sizes.
export function utxoBudgets({values,rate},get){
  if(!Number.isSafeInteger(rate)||rate<=0||rate>1000000)throw Error();
  const sorted=values.slice().sort((a,b)=>a===b?0:a>b?-1:1);
  return budgets(legs=>{
    let sum=0n,best=0n;
    for(let i=0;i<Math.min(sorted.length,Number(legs)*32);i++){
      sum+=sorted[i];
      if(i+1<legs)continue;
      const extra=BigInt(i+1)-legs;
      const bytes=get==="XMR"?BigInt(xmrFundingSize(1,true,true))*legs+68n*extra:172n*legs+69n*extra;
      const network=(BigInt(rate)*bytes+999n)/1000n+legs-1n;
      if(network>100000n*legs)break;
      const left=sum-network-(get==="XMR"?546n*legs:0n);
      if(left>best)best=left;
    }
    return best;
  });
}

export function moneroBudgets(scan,view,grants,now){
  const age=now-scan?.checked;
  if(scan?.id!==view.scanId||scan.external||scan.error||!(age>=0&&age<150000)||
    !/^[0-9]{1,19}$/.test(scan.result?.amount))return;
  // The unlocked amount already excludes locked and pending outputs.
  // Until an active Monero debit resolves its inputs may still appear here.
  if(Object.values(grants).some(g=>g.until>now&&g.chain?.pay==="XMR"&&!g.chain.returnOnly))return;
  const available=BigInt(scan.result.amount);
  // Each XMR network fee cap is at most 5% of net or 0.01 XMR.
  return budgets(n=>available-min((available*49n+1048n)/1049n,n*10000000000n));
}

export function evmBudgets(balance,market,get){
  const {gas,rate}=payerFunding(market);
  const assistance=get==="XMR"?BigInt(claimGasRequest(market.chain===1?"ETH":"USDC"))+21000n*rate:0n;
  // Leave room for the external wallet's native transfer or batch as
  // well as the settlement account's lock, payout and refund reserve.
  return budgets(n=>(balance-n*(gas+assistance)-(n===1n?21000n:100000n+n*40000n)*rate)/10000000000n);
}

// Read the same public advertisements as the DEX planner without another
// network request. No wallet data is passed to the page. Its results are
// untrusted until verified in the extension.
export function moneroAds(pay){
  if(window!==top||document.hidden||location.origin!=="https://dex.paperclip-xbt.xyz"||
     !["/","/dex/","/dex/index.html"].includes(location.pathname)||typeof book==="undefined"||
     !Number.isSafeInteger(book?.asof)||!Array.isArray(book.offers))return;
  const rows=[];
  for(const offer of book.offers){
    if(offer?.pay!==pay||offer.get!=="XMR"||offer.kind!==5)continue;
    const event=book.events?.[offer.id];
    if(!event)return;
    if(rows.length>=64)return;
    rows.push([offer,event]);
  }
  return {asof:book.asof,rows};
}

async function moneroLockRate(pay,tab){
  const [frame]=await chrome.scripting.executeScript({target:{tabId:tab,frameIds:[0]},world:"MAIN",
    func:moneroAds,args:[pay]});
  const {asof,rows}=frame?.result??{};
  const now=Date.now(),age=now/1000-asof;
  if(!Number.isSafeInteger(asof)||age< -5||age>=45||!Array.isArray(rows)||rows.length>64)return;
  let rate=0;
  for(const row of rows){
    if(!Array.isArray(row))continue;
    const [offer,event]=row;
    if(offer?.pay!==pay||offer.get!=="XMR"||offer.kind!==5)continue;
    try{
      const {feeRate}=await reviewMoneroEntry({offer,expires:now+45000},event,now);
      if(feeRate)rate=Math.max(rate,Number(feeRate));
    }catch{/* Invalid advertisements cannot set the budget. */}
  }
  // No listed offer means Max can still show an inventory estimate.
  if(!rows.length||rate)return rate;
}

// Executed in the DEX tab. Read only the already connected wallet. No RPC
// method, account, URL or script is supplied by a page message.
export async function connectedBalance(asset){
  const chain=asset==="ETH"?"0x1":"0x13b2";
  if(window!==top||document.hidden||location.origin!=="https://dex.paperclip-xbt.xyz"||
     !["/","/dex/","/dex/index.html"].includes(location.pathname)||typeof evmWallet==="undefined")return;
  const account=evmWallet.receivingAddress(asset);
  if(!account)return;
  const selected=sessionStorage.getItem("paperclip.evmProvider"),options=new Set();
  const collect=({detail})=>{
    if(selected&&detail?.info?.rdns===selected&&detail.provider?.request)options.add(detail.provider);
  };
  window.addEventListener("eip6963:announceProvider",collect);
  try{window.dispatchEvent(new Event("eip6963:requestProvider"))}
  finally{window.removeEventListener("eip6963:announceProvider",collect)}
  if(!selected)for(const p of window.ethereum?.providers??[window.ethereum])if(p?.request)options.add(p);
  if(options.size!==1)return;
  const [provider]=options;
  const matches=async()=>await provider.request({method:"eth_chainId"})===chain&&
    (await provider.request({method:"eth_accounts"}))?.[0]?.toLowerCase()===account&&
    evmWallet.receivingAddress(asset)===account&&!document.hidden;
  if(!await matches())return;
  const read=async tag=>{
    const v=await provider.request({method:"eth_getBalance",params:[account,tag]});
    if(typeof v!=="string"||!/^0x[0-9a-f]{1,64}$/i.test(v))throw Error();
    return BigInt(v);
  };
  const [latest,pending]=await Promise.all([read("latest"),read("pending")]);
  if(await matches())return String(latest<pending?latest:pending);
}

export async function maxEstimate(pay,get,tab){
  if(!assets.includes(pay)||!assets.includes(get)||pay===get||evm(pay)&&evm(get))return {error:"pair"};
  const session=chrome.storage.session;
  const {walletView:view,viewUntil,lockGrants={},xmrSync,lastSwapCheck}=await session.get(["walletView","viewUntil","lockGrants","xmrSync","lastSwapCheck"]);
  if(!view?.scanId||!(viewUntil>Date.now()))return {error:"locked"};
  let amounts,reserved;
  if(evm(pay)){
    const chain=pay==="ETH"?1:5042;
    const market=await gasMarket(chain,[reader(0,chain),reader(1,chain)]);
    const [frame]=await chrome.scripting.executeScript({target:{tabId:tab,frameIds:[0]},world:"MAIN",
      func:connectedBalance,args:[pay]});
    if(typeof frame?.result!=="string"||!/^\d{1,78}$/.test(frame.result))return {error:"connect"};
    amounts=evmBudgets(BigInt(frame.result),market,get);
  }else if(pay==="XMR"){
    amounts=moneroBudgets(xmrSync,view,lockGrants,Date.now());
    if(!amounts)return {error:"sync"};
  }else{
    reserved=reservedInputs(lockGrants,lastSwapCheck);
    const inventory=await fundingInventory(pay,view.account,reserved);
    if(!inventory.values.length&&inventory.held)return {error:"reserved"};
    if(get==="XMR"&&inventory.values.length){
      // Each potential fill uses its own signed lock rate. Reserve the higher
      // rate up front. Review still selects and proves the actual inputs.
      const rate=await moneroLockRate(pay,tab);
      if(rate===undefined)return {error:"offers"};
      inventory.rate=Math.max(inventory.rate,rate);
    }
    amounts=utxoBudgets(inventory,get);
  }
  const after=await session.get(["walletView","viewUntil","lockGrants","lastSwapCheck"]);
  if(after.walletView?.scanId!==view.scanId||!(after.viewUntil>Date.now()))return {error:"locked"};
  if(JSON.stringify(after.lockGrants??{})!==JSON.stringify(lockGrants))return {error:"retry"};
  if(reserved&&[...reservedInputs(lockGrants,after.lastSwapCheck)].some(id=>!reserved.has(id)))return {error:"retry"};
  return amounts[0]==="0"?{error:"empty"}:{amounts};
}
