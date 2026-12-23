import {transferReserve} from "./delegation.mjs";
// BasicSwap 15039530, interface/evm/{base,rpc,swapcreator,swapfactory}.
// Rates, funding and approvals are wei. Fee previews use eight-decimal atoms.
const scale=10000000000n;
const max=(a,b)=>a>b?a:b;
const min=(a,b)=>a<b?a:b;
const atoms=wei=>(wei+scale-1n)/scale;
const check=ok=>{if(!ok)throw Error("EVM fee estimate unavailable or over budget")};
const eth=Object.freeze({lock:60000n,ready:40000n,claim:75000n,gas:145000n,cap:5000000000n});
const arc=Object.freeze({lock:100000n,ready:45000n,claim:115000n,gas:180000n,cap:1000000000000n});
export function gasPolicy(chain){
  check(chain===1||chain===5042);
  return chain===1?eth:arc;
}
function quantity(v){
  check(typeof v==="string"&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(v));
  return BigInt(v);
}
export async function gasMarket(chain,readers){
  const {cap,gas}=gasPolicy(chain);
  check(readers.length===2&&readers[0]!==readers[1]);
  const [a,b]=await Promise.all(readers.map(async read=>{
    const [id,price,tip,history]=await Promise.all([read("eth_chainId"),read("eth_gasPrice"),
      read("eth_maxPriorityFeePerGas"),read("eth_feeHistory","0x1","latest",[])]);
    const bases=history?.baseFeePerGas;
    check(id==="0x"+chain.toString(16)&&Array.isArray(bases)&&bases.length===2);
    quantity(bases[0]);
    return {price:quantity(price),tip:quantity(tip),base:quantity(bases[1])};
  }));
  check(a.price>0n&&b.price>0n&&a.price<=4n*b.price&&b.price<=4n*a.price);
  const price=max(a.price,b.price),base=max(a.base,b.base),tip=max(a.tip,b.tip);
  const minimum=max(price,base+tip),ceiling=min(cap,2n*base+tip);
  check(minimum<=ceiling);
  return {chain,price,base,tip,gas,minimum,ceiling};
}

// The authenticated journal accepts just these four strings. Never put
// estimated costs or the extra balance held for recovery in a signing cap.
export function gasFees(m,budget=m.ceiling,gas=m.gas){
  const rate=min(m.ceiling,budget);
  check(rate>=m.minimum);
  return {gasLimit:String(gas),maxFeePerGas:String(rate),maxPriorityFeePerGas:String(m.tip),
    maxTotalFee:String(gas*rate)};
}
export function checkReviewedGas(m,fees){
  const rate=BigInt(fees.maxFeePerGas),tip=BigInt(fees.maxPriorityFeePerGas);
  check(rate<=gasPolicy(m.chain).cap&&tip>=0n&&rate>=max(m.minimum,m.base+tip));
}

// gas_limit_for adds 25%. Apply the four full blocks of growth to the
// base only, with one integer division, before adding the priority fee.
export function assistedClaimGas(chain){
  return gasPolicy(chain).claim*5n/4n;
}
export function claimFunding(chain,base,tip){
  const {cap}=gasPolicy(chain);
  check(typeof base==="bigint"&&typeof tip==="bigint"&&base>=0n&&tip>=0n&&base+tip<=cap);
  return assistedClaimGas(chain)*min(cap,2n*base*9n**4n/8n**4n+tip);
}
export function feeEstimate(chain,price,{lock=true,ready=true,drip=true}={}){
  const policy=gasPolicy(chain);
  check(typeof price==="bigint"&&price>0n&&price<=policy.cap);
  const units=(lock?policy.lock:0n)+(ready?policy.ready:0n)+(drip?21000n:0n);
  const swap=atoms(units*price+(drip?claimFunding(chain,price,0n):0n));
  const claim=atoms(policy.claim*price);
  // Both deployed contracts have REFUND_GAS == CLAIM_GAS.
  const refund=atoms(policy.claim*max(4n*price,policy.cap));
  return {swap,claim,refund,withRefund:swap+refund};
}

// The receiving leg of an EVM swap may be a UTXO chain. Rates for
// lockSweepFee are atomic units per kB, never wei per gas.
export function redeemEstimate(asset,rate){
  if(asset==="ETH"||asset==="USDC")return feeEstimate(asset==="ETH"?1:5042,rate).claim;
  check(["BTC","XBT","LTC","XMR"].includes(asset)&&typeof rate==="bigint"&&rate>0n);
  return (rate*(asset==="XMR"?1604n:110n)+999n)/1000n;
}
export function fundingHold(m,owner,rate=m.ceiling){
  const {chain,gas,price,base,tip}=m;
  const reserve=owner?feeEstimate(chain,price).refund*scale:claimFunding(chain,base,tip);
  return max(gas*rate,reserve);
}

// Fit a deposit against both the total executable gas and the independent
// refund floor. A small deposit cannot lower the rate below current needs.
export function payerFunding(m,budget,maxRate=m.ceiling){
  const other=2n*m.gas+transferReserve,all=other+m.gas;
  const floor=feeEstimate(m.chain,m.price).refund*scale;
  check(maxRate>=m.minimum);
  let rate=min(m.ceiling,maxRate);
  if(budget!==undefined){
    const fits=min(budget/all,(budget-floor)/other);
    if(fits>=m.minimum)rate=min(rate,fits);
  }
  return {rate,gas:other*rate+max(floor,m.gas*rate),networkFee:all*rate};
}

// A new block can change the suggested ceiling without changing what the
// reviewed deposit can cover. Keep both the transfer and signing caps fixed.
export function fundingStillFits(reviewed,fresh){
  if(fresh.unsettled||reviewed.unsettled||fresh.shortfall<=0n||reviewed.shortfall<=0n||
     reviewed.chain!==fresh.chain||reviewed.address!==fresh.address||
     reviewed.principal!==fresh.principal||reviewed.fee!==fresh.fee||
     reviewed.available!==fresh.available||reviewed.rate<fresh.market.minimum)return false;
  return payerFunding(fresh.market,reviewed.gas,reviewed.rate).gas<=reviewed.gas;
}
