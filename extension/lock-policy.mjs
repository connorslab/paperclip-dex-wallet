// New starts only. Never invalidate the terms of a funded swap or its exits.
export function startRestriction({pay,get,lock}){
  const payer=pay==="ETH"||pay==="USDC";
  if(payer&&["BTC","LTC","XBT"].includes(get)&&lock<28800)
    return "Choose an 8-hour lock or longer to leave time for an early refund.";
  if(["BTC","XBT","LTC"].includes(pay)&&get==="XMR"&&lock<28800)
    return "Choose an 8-hour lock or longer to allow time for Monero recovery.";
  if(["BTC","XBT"].includes(pay)&&["BTC","XBT","LTC"].includes(get)&&lock<21600)
    return "Choose a 6-hour lock or longer for confirmations and recovery.";
  return "";
}
// Existing encrypted journals used an untagged anchor exclusively for XBT.
export function boundAnchor(coin,a){
  return ["BTC","XBT","LTC"].includes(coin)&&!!a&&(a.chain===coin||coin==="XBT"&&a.chain===undefined)&&
    Number.isSafeInteger(a.height)&&a.height>0&&typeof a.hash==="string"&&
    /^[a-f0-9]{64}$/.test(a.hash)&&!/^0+$/.test(a.hash);
}
// Minimum advertised duration. Live funding also checks the time remaining.
export const minimumTimedLock=4*3600;
export function minimumLock({pay,get}) {
  const pair=[pay,get];
  if(pair.includes("ETH"))return 21600;
  if(pair.includes("USDC")&&!pair.includes("LTC")&&!pair.includes("XMR"))return 21600;
  return minimumTimedLock;
}
export function lockLabel(seconds) {
  const h=Math.floor(seconds/3600),m=Math.floor(seconds%3600/60),s=seconds%60;
  return [h&&h+(h===1?" hour":" hours"),m&&m+(m===1?" minute":" minutes"),s&&s+(s===1?" second":" seconds")].filter(Boolean).join(" ")||"0 seconds";
}
export function lockReason(o) {
  const min=minimumLock(o);
  if(o.unit!==2||!Number.isSafeInteger(o.lock))return "This pair needs a timed contract lock of at least "+lockLabel(min)+".";
  if(o.lock>345600)return "This contract lock exceeds the 4-day maximum.";
  if(o.lock>=min)return "";
  const slow=[o.pay,o.get].find(c=>c==="BTC"||c==="XBT");
  const why=slow&&min===21600?" to allow six "+slow+" confirmations and time for recovery":"";
  return "This offer locks for "+lockLabel(o.lock)+". "+o.pay+" → "+o.get+" requires at least "+lockLabel(min)+why+".";
}
