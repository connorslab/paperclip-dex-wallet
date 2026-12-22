// Operator read-only preflight. Never accept a witness from the site or a peer.
// Supply authenticated node evidence and the local header proof.
import * as preflight from './preflight.mjs';
import {hex,unhex} from './transaction.mjs';
import {fundingCoordinator} from './joint-payment.mjs';

function check(ok) {
  if(!ok)throw Error('Unverified full node evidence');
}
export function witnessOutput(chain,expected,proof,node) {
  return verifyOutput(chain,expected,proof,node,preflight.verifyInclusion);
}
function verifyOutput(chain,expected,proof,node,verify,walletInput=false) {
  check(preflight.isUtxoChain(chain));
  check(node.walletInput===undefined||walletInput&&node.walletInput===true);
  const now=Date.now();
  check(Number.isSafeInteger(node.observed)&&node.observed<=now+5000&&now-node.observed<=60000);
  check(node.chain===chain&&node.txid===expected.txid&&node.index===expected.vout&&
    node.amount===String(expected.amount)&&node.script===expected.script&&node.raw===proof.raw);
  const header=unhex(node.origin,chain==='XBT'?164:80);
  check(proof.root===hex(header.slice(36,68).reverse()));
  const result=verify(chain,expected,proof,node,6,walletInput);
  check(result.depth===node.depth&&node.coinbase===(walletInput&&node.pos===0));
  check(Array.isArray(node.utxo)&&node.utxo.length===2&&node.utxo.every(v=>typeof v==='boolean'));
  if(node.utxo[0]!==true||node.utxo[1]!==true)throw Error('Spent or unavailable');
  return result;
}

// Private operator only. The node never receives an address or wallet key.
// Check the output script against the wallet locally before returning its value.
export function checkDeposit(point, script, snapshot) {
  return checkUtxoDeposit("XBT",point,script,snapshot);
}
export function checkUtxoDeposit(chain,point,script,snapshot,walletInput=false) {
  check(preflight.isUtxoChain(chain)&&
    (point.type===undefined||point.type===chain.toLowerCase()+"-output")&&
    (point.chain===undefined||point.chain===chain)&&
    Number.isSafeInteger(point.index)&&point.index>=0&&point.index<65536&&
    typeof script==="string"&&/^0014[0-9a-f]{40}$/.test(script));
  unhex(point.txid,32);
  const node={...snapshot[chain],observed:snapshot.observed};
  check(node.chain===chain&&node.txid===point.txid&&node.index===point.index&&
    Number.isSafeInteger(node.depth)&&node.depth>=6&&node.script===script&&
    typeof node.amount==="string"&&/^[1-9][0-9]{0,15}$/.test(node.amount)&&BigInt(node.amount)<=2100000000000000n);
  const expected={txid:point.txid,vout:point.index,amount:BigInt(node.amount),script};
  const proof={coin:chain,raw:node.raw,pos:node.pos,branch:node.branch,height:node.height,
    tip:node.hash,at:node.height-node.depth+1,root:hex(unhex(node.origin,chain==="XBT"?164:80).slice(36,68).reverse())};
  verifyOutput(chain,expected,proof,node,preflight.verifyDeposit,walletInput);
  return {amount:expected.amount,depth:node.depth,height:node.height};
}

// Budget 172 vB for one P2WPKH input, lock, fee and change. A signed transaction
// still needs a fresh full-node acceptance check before a separate submission.
export function quoteInput(chain,expected,proof,node,amount,maxFee) {
  witnessOutput(chain,expected,proof,node);
  check(/^0014[0-9a-f]{40}$/.test(expected.script));
  const budget=feeBudget(chain,node,amount,maxFee);
  check(expected.amount>=budget.debit+546n);
  return Object.freeze({...budget,change:expected.amount-budget.debit,tip:node.hash,expires:node.observed+60000});
}

export function feeBudget(chain,node,amount,maxFee,count=1) {
  check(node.chain===chain&&Number.isInteger(count)&&count>=1&&count<=32);
  const rate=Math.max(node.floor,node.rate);
  check([node.floor,node.rate].every(n=>Number.isSafeInteger(n)&&n>0)&&rate<=1000000);
  const networkFee=(BigInt(172+69*(count-1))*BigInt(rate)+999n)/1000n;
  check(typeof maxFee==='bigint'&&maxFee<=100000n&&networkFee<=maxFee);
  const charge=fundingCoordinator(chain,amount);
  const debit=amount+charge.amount+networkFee;
  return Object.freeze({chain,amount,networkFee,rate,coordinationFee:charge.amount,feeScript:charge.script,debit});
}

export async function reviewMarket(pending,event) {
  pending=structuredClone(pending);
  event=structuredClone(event);
  check(Number.isSafeInteger(pending.expires)&&pending.expires>Date.now());
  const offer=pending.offer;
  const paying=["ETH","USDC"].includes(offer.pay);
  if(paying||["ETH","USDC"].includes(offer.get)){
    const {verifyRecipient}=await import('./recipient.mjs');
    const {hasOfferTime,fillAmount,verifyOfferEvent,utxoMinimum}=await import('./peer.mjs');
    const maker=await verifyOfferEvent(offer,event);
    const asset=paying?offer.pay:offer.get;
    const coin=paying?offer.get:offer.pay;
    check(preflight.isUtxoChain(coin)&&!offer.flexible&&offer.kind===7&&
      offer.unit===2&&offer.lock>=14400&&offer.lock<=345600&&hasOfferTime(offer.expires));
    // A maker can advertise a partial fill below the other chain's minimum.
    const floor=paying?(asset==="ETH"?500000n:100000000n):utxoMinimum(coin);
    const needed=(floor*BigInt(offer.receive)+BigInt(offer.send)-1n)/BigInt(offer.send);
    const minimum=paying&&BigInt(offer.minimum)<utxoMinimum(coin)?utxoMinimum(coin):BigInt(offer.minimum);
    const receive=pending.requested??(offer.variable?String(needed>minimum?needed:minimum):offer.receive);
    check(typeof receive==="string"&&/^[1-9][0-9]{0,18}$/.test(receive));
    const send=String(fillAmount(BigInt(offer.receive),BigInt(offer.send),BigInt(offer.minimum),
      offer.variable,BigInt(receive)));
    const atoms=BigInt(paying?send:receive);
    check(BigInt(paying?receive:send)>=utxoMinimum(coin)&&(asset==="USDC"?
      atoms>=100000000n&&atoms<=1500000000000n:atoms>=500000n&&atoms<=1000000000n));
    const r=await verifyRecipient(pending,{[offer.id]:event});
    check(r.asset===asset&&r.role===(paying?"pay":"receive")&&pending.expires<=pending.recipient.expires&&
      pending.expires>Date.now());
    if(!paying)fundingCoordinator(coin,BigInt(send));
    return {fill:{...offer,send,receive},maker,depth:6,recipient:r.address,claimFee:0n};
  }
  // Keep the operator's direct-pair review distinct from popup eligibility.
  // The engine verifies the authenticated offer, pair version, CSV and fees.
  check(preflight.isUtxoChain(offer.pay)&&preflight.isUtxoChain(offer.get)&&
    offer.get!==offer.pay&&!pending.recipient);
  const {reviewSettlement}=await import('./engine.mjs');
  const review=await reviewSettlement(offer,event,pending.requested);
  check(review.utxoEligible===true&&review.depth===6&&pending.expires>Date.now()&&
    review.fee===fundingCoordinator(review.fill.pay,BigInt(review.fill.send)).amount);
  return review;
}

// No network requests, signing or reservations. A successful quote is never a
// spending authorization. Recheck the signed partial fill against the deposit.
export async function checkFunding(point,script,snapshot,pending,event) {
  const {fill,claimFee,recipient}=await reviewMarket(pending,event);
  const {amount,depth}=checkUtxoDeposit(fill.pay,point,script,snapshot);
  check(depth>=6);
  const quote=feeBudget(fill.pay,snapshot[fill.pay],BigInt(fill.send),100000n);
  const expires=Math.min(pending.expires,snapshot.observed+60000,fill.expires*1000);
  check(Number.isSafeInteger(expires)&&expires>Date.now());
  const change=amount-quote.debit;
  return Object.freeze({offer:fill.id,asset:fill.get,recipient,expires,debit:quote.debit,change,
    fits:change===0n||change>=546n,receive:BigInt(fill.receive)-claimFee});
}
