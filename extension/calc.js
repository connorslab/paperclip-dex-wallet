'use strict';
// Fixed-point preview. All wire amounts are strings in BasicSwap units.
const coins = ['XBT','BTC','USDC','XMR','ETH','LTC'];
const minimum = {XBT:25000n,BTC:25000n,USDC:100000000n,XMR:1000000000n,ETH:500000n,LTC:100000n};
const digits = c => c==='XMR'?12:8;
const scale = c => 10n**BigInt(digits(c));
const evm = c => c==='ETH'||c==='USDC';
const label = c => c==='USDC'?'USDC (Arc)':c;
const accountMax={ETH:1000000000n,USDC:1500000000000n};
// Only the paying side creates a coordination output. Invert ceil(net / 49)
// exactly, leaving the advertised receive-side minimum unchanged.
function minimumPayment(chain){
  const floor={BTC:546n,XBT:546n,LTC:3000n}[chain];
  if(!floor)return minimum[chain];
  const relay=(floor-1n)*9800n/200n+1n;
  return relay>minimum[chain]?relay:minimum[chain];
}
function tradeBounds(o){
  const full=BigInt(o.receive),payment=BigInt(o.send),minPay=minimumPayment(o.pay);
  const partial=o.variable&&!o.flexible;
  const advertised=partial?BigInt(o.minimum):full;
  let low=advertised,high=full;
  // Maker payment is rounded upwards. Find the first integer receive
  // amount that reaches the paying floor and the last within either cap.
  const first=(minPay-1n)*full/payment+1n;
  if(low<first)low=first;
  if(low<minimum[o.get])low=minimum[o.get];
  if(evm(o.pay)&&payment>accountMax[o.pay])high=accountMax[o.pay]*full/payment;
  if(evm(o.get)&&high>accountMax[o.get])high=accountMax[o.get];
  const outside=low>high||BigInt(o.minimum)<minimum[o.get];
  return {full,payment,low:outside?advertised:low,high:outside?full:high,outside};
}
function paymentFor(o,receive){
  const full=BigInt(o.receive);
  return (BigInt(o.send)*BigInt(receive)+full-1n)/full;
}
function units(value,n){
  if(typeof value==='string'&&/^\.\d/.test(value))value='0'+value;
  if(typeof value!=='string'||!/^\d{1,15}(\.\d{0,12})?$/.test(value)) throw Error('Enter a positive decimal amount.');
  const [whole,frac='']=value.split('.');
  if(frac.length>n)throw Error('Use up to '+n+' decimal places.');
  return BigInt(whole+frac.padEnd(n,'0'));
}
function format(value,n){
  const s=String(value).padStart(n+1,'0');
  return (s.slice(0,-n)+'.'+s.slice(-n)).replace(/\.?0+$/,'');
}
const coin=(value,c)=>format(value,digits(c));
// Maker quotes are net of our fee. Find the least gross amount such that
// gross - the rounded coordination fee equals the exact advertised swap input.
function offerCost(o){
  const net=BigInt(o.send);
  if(net<=0n||net>9223372036854775807n)throw Error('Invalid offer amount');
  const fee=((net*200n+9799n)/9800n);
  return {fee:coin(fee,o.pay),gross:coin(net+fee,o.pay)};
}
function preview({pay,get,amount,rate}){
  if(!coins.includes(pay)||!coins.includes(get)||pay===get||(evm(pay)&&evm(get)))throw Error('BasicSwap cannot swap this pair directly.');
  const gross=units(amount,digits(pay)),r=units(rate,12);
  const fee=((gross*200n+9999n)/10000n),net=gross-fee;
  const receive=net*r*scale(get)/(scale(pay)*10n**12n);
  for(const [c,v] of [[pay,net],[get,receive]]){
    const floor=c===pay?minimumPayment(c):minimum[c];
    if(v<floor) throw Error('Minimum '+label(c)+' swap amount is '+coin(floor,c)+' after fees.');
    if(v>9223372036854775807n)throw Error('Amount exceeds the preview limit.');
  }
  return {fee:coin(fee,pay),net:coin(net,pay),receive:coin(receive,get)};
}
function checkTicket(t){
  if(!t||Object.keys(t).sort().join()!=='amount,get,min,pay,rate')throw Error('Invalid ticket');
  const p=preview(t),min=units(t.min,digits(t.get));
  if(min<minimum[t.get]||min>units(p.receive,digits(t.get)))throw Error('Minimum must be between '+coin(minimum[t.get],t.get)+' and '+p.receive+' '+label(t.get)+'.');
  return p;
}
