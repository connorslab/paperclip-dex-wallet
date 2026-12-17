'use strict';
// Fixed-point preview. All wire amounts are strings in BasicSwap units.
const coins = ['XBT','BTC','USDC','XMR','ETH','LTC'];
const minimum = {XBT:25000n,BTC:25000n,USDC:100000000n,XMR:1000000000n,ETH:500000n,LTC:100000n};
const digits = c => c==='XMR'?12:8;
const scale = c => 10n**BigInt(digits(c));
const evm = c => c==='ETH'||c==='USDC';
const label = c => c==='USDC'?'USDC (Arc)':c;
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
    if(v<minimum[c]) throw Error('Minimum '+label(c)+' swap amount is '+coin(minimum[c],c)+' after fees.');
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
