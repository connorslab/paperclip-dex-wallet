// Private QA only. This module is deliberately excluded from the read-only site.
import {Interface, AbiCoder, SigningKey, keccak256, toQuantity, ZeroAddress, getAddress, Transaction, zeroPadValue, toBeHex} from './ethers.js';

export const escrow='0x7df19ad2321ad2da0f20e9c1d51378d9eb100ea6';
// Hash of the Payout creation code in the pinned Arc factory.
export function arcPayout(id){
  const init='b351d36846d92b06baf878e9bd9bdadf486c804cebc7ae63f54fe0db2f479ae4';
  check(hex32(id),'Invalid swap ID');
  return '0x'+keccak256('0xff'+escrow.slice(2)+id.slice(2)+init).slice(-40);
}
const chains={
  31371:{asset:'ETH',hash:'906a606a45f2ee5b5be9e85a08541cf2b97afd0c77f6080f14e48b368ef8e6e5',min:500000,max:1000000000},
  31372:{asset:'USDC',hash:'5860dfbd5ce5b422d1aa1e5491be4feedeabc21bb9ead50a11359c144ed1dac7',min:100000000,max:1500000000000}
};
const event={lock:'Locked',ready:'Ready',claim:'Claimed',refund:'Refunded'};
const hex32=x=>typeof x==='string'&&/^0x[0-9a-f]{64}$/.test(x);
const same=(a,b)=>typeof a==='string'&&a.toLowerCase()===b.toLowerCase();
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
export function commitment(secret){
  check(hex32(secret),'Bad reveal');
  return keccak256('0x'+SigningKey.computePublicKey(secret,false).slice(4));
}
export function terms(input){
  return validateTerms(input,chains[input.chain]);
}
function validateTerms(input,network){
  const {chain,owner,claimer,claim,refund,atoms,nonce,start}=input;
  check(Number.isSafeInteger(chain)&&network,'Isolated chains only');
  check(getAddress(owner)!==ZeroAddress&&getAddress(claimer)!==ZeroAddress&&!same(owner,claimer),'Invalid participants');
  check(hex32(claim)&&hex32(refund)&&claim!==refund&&hex32(nonce)&&[claim,refund,nonce].every(x=>BigInt(x)>0n),'Invalid commitments');
  check(Number.isSafeInteger(atoms)&&atoms>=network.min&&atoms<=network.max,'Invalid swap amount');
  check(Number.isSafeInteger(start)&&start>0&&start<1e11,'Invalid chain time');
  const duration=input.duration??86400;
  check(Number.isSafeInteger(duration)&&duration>=14400&&duration<=345600,'Invalid lock duration');
  const deadline=input.deadline??start+3600;
  check(Number.isSafeInteger(deadline)&&deadline>start+1800&&deadline<=start+duration-7200,'Invalid funding deadline');
  return Object.freeze({chain,owner,claimer,claim,refund,atoms,nonce,start,deadline,duration});
}
const margin=3600;
export function create(input,abi,provider){
  return buildEngine(terms(input),abi,provider,chains[input.chain],false);
}
// The mainnet entry point only returns observations. No signing interface,
// transaction requests, secret material or action suggestions are exposed.
export async function observe(input,abi,provider,lockHash,spendHash,claimHash){
  const network=({1:chains[31371],5042:chains[31372]})[input.chain]||chains[input.chain];
  const t=validateTerms(input,network);
  check(hex32(lockHash),'Expected a lock receipt');
  return buildEngine(t,abi,provider,network,true)(lockHash,spendHash,false,claimHash);
}
// Run inside finalizedSnapshot. A settlement observation alone does not
// establish a recipient balance change. This path never returns either share.
export async function observeClaimTransfer(input,abi,provider,lockHash,spendHash){
  const network=({1:chains[31371],5042:chains[31372]})[input.chain];
  const t=validateTerms(input,network);
  check(hex32(lockHash)&&(spendHash===undefined||hex32(spendHash)),'Invalid receipt hash');
  return buildEngine(t,abi,provider,network,true)(lockHash,spendHash,true);
}
function buildEngine(t,abi,provider,network,readOnly){
  const arc=network.asset==='USDC',contract=new Interface(abi);
  const duration=t.duration;
  const value=BigInt(t.atoms)*10000000000n;
  const req=(method,...params)=>provider.request({method,params});
  const read=async(name,args,block)=>{
    const result=await req('eth_call',{to:escrow,data:contract.encodeFunctionData(name,args)},block);
    return contract.decodeFunctionResult(name,result)[0];
  };
  async function verify(account){
    const chain=await req('eth_chainId');
    check(chain===toQuantity(t.chain),'Wrong chain');
    if(account){
      const accounts=await req('eth_accounts');
      check(Array.isArray(accounts)&&same(accounts[0],account),'Wrong wallet account');
    }
    const code=await req('eth_getCode',escrow,'latest');
    check(typeof code==='string'&&code.length<50000&&keccak256(code)==='0x'+network.hash,'Wrong escrow code');
    check(await req('eth_chainId')===chain,'Chain changed');
  }
  async function block(number){
    const b=await req('eth_getBlockByNumber',number,false);
    check(b&&hex32(b.hash)&&Number.isSafeInteger(Number(b.timestamp))&&Number(b.timestamp)>0,'Block unavailable');
    return b;
  }
  function shape(base){
    const time=[1,2,3].map(i=>base+i*duration);
    const tuple=[t.owner,t.claimer,t.claim,t.refund,...time,...(arc?[]:[ZeroAddress]),value,t.nonce];
    const type=contract.getFunction('claim').inputs[0];
    const id=keccak256(AbiCoder.defaultAbiCoder().encode([type],[tuple]));
    return {time,tuple,id};
  }
  function build(action,swap,secret){
    let name,args,from=action==='claim'?t.claimer:t.owner;
    if(action==='lock'){
      name=arc?'lock':'newSwap';
      args=arc?[shape(t.start).tuple,t.deadline]:
        [t.claim,t.refund,t.claimer,duration,duration,duration,ZeroAddress,value,t.nonce];
    }else if(action==='ready'){
      name='setReady';args=[swap.tuple];
    }else{
      check(action==='claim'||action==='refund','Unknown action');
      check(commitment(secret)===t[action],'Wrong reveal');
      name=action;args=[swap.tuple,secret];
    }
    return {from,to:escrow,data:contract.encodeFunctionData(name,args),value:toQuantity(action==='lock'?value:0)};
  }
  async function receipt(hash,action,lock,transfer=false){
    check(hex32(hash),'Invalid transaction ID');
    await verify();
    const r=await req('eth_getTransactionReceipt',hash);
    check(r&&r.transactionHash===hash&&r.status==='0x1'&&same(r.to,escrow),'Missing or reverted transaction');
    const b=await block(r.blockNumber);
    check(b.hash===r.blockHash&&b.number===r.blockNumber,'Receipt is off chain');
    const swap=action==='lock'?shape(arc?t.start:Number(b.timestamp)):lock;
    if(readOnly&&(t.chain===1||t.chain===5042)){
      const mined=Number(b.timestamp),[first,second,third]=swap.time;
      // ETH fixes the tuple in the New block. Arc signs absolute deadlines.
      if(action==='lock')check(arc?mined<=t.deadline:mined===t.start,'Lock timing mismatch');
      if(action==='claim')check(mined<second||mined>=third,'Claim in refund window');
      if(action==='refund')check(mined<first||mined>=second&&mined<third,'Refund in claim window');
      for(const l of r.logs.filter(l=>same(l.address,escrow))){
        check(!l.removed,'Wrong swap event');
        check(l.transactionHash===hash&&
          (l.blockHash==null||l.blockHash===b.hash)&&(l.blockNumber==null||l.blockNumber===b.number)&&
          (l.transactionIndex==null||l.transactionIndex===r.transactionIndex),'Event inclusion mismatch');
      }
    }
    const logs=r.logs.filter(l=>same(l.address,escrow)&&!l.removed).map(l=>contract.parseLog(l))
      .filter(e=>e?.name===(action==='lock'&&!arc?'New':event[action]));
    check(logs.length===1&&logs[0].args[0]===swap.id,'Wrong swap event');
    const reveal=['claim','refund'].includes(action)?logs[0].args[1]:null;
    const want=build(action,swap,reveal);
    // Wallet activity may still show a pending transaction after its receipt
    // arrives. Read the mined envelope at the receipt's exact block and index.
    const tx=await req('eth_getTransactionByBlockHashAndIndex',b.hash,r.transactionIndex);
    check(tx&&tx.hash===hash&&tx.blockHash===b.hash&&tx.transactionIndex===r.transactionIndex,'Transaction block mismatch');
    check(same(tx.from,want.from)&&same(tx.to,escrow),'Transaction participants mismatch');
    check(tx.input===want.data&&BigInt(tx.value)===BigInt(want.value),'Transaction call mismatch');
    if(tx.chainId!=null)check(Number(tx.chainId)===t.chain,'Wrong transaction chain');
    // Some wallet RPCs strip chainId. Reconstruct the signed envelope locally.
    const type=Number(tx.type||0);
    check(type===2||type===0,'Unsupported transaction envelope');
    const signed=Transaction.from({type,chainId:t.chain,nonce:Number(tx.nonce),to:escrow,
      data:tx.input,gasLimit:tx.gas,value:tx.value,
      ...(type===2?{maxFeePerGas:tx.maxFeePerGas,maxPriorityFeePerGas:tx.maxPriorityFeePerGas,
        accessList:tx.accessList||[]}:{gasPrice:tx.gasPrice}),
      signature:{v:Number(tx.v),r:zeroPadValue(toBeHex(tx.r),32),s:zeroPadValue(toBeHex(tx.s),32)}});
    check(signed.hash===hash&&same(signed.from,want.from),'Transaction signature mismatch');
    if(reveal)check(await read('secrets',[swap.id],b.number)===reveal,'Swap reveal mismatch');
    if(transfer){
      check(same(r.from,want.from)&&tx.blockNumber===b.number,'Wrong transfer inclusion');
      const expected=action==='lock'?contract.encodeEventLog(arc?'Locked':'New',arc?[swap.id]:[swap.id,swap.tuple]):
        contract.encodeEventLog('Claimed',[swap.id,reveal]);
      const events=r.logs.filter(l=>same(l.address,escrow));
      check(events.length===1&&events[0].blockNumber===b.number&&events[0].blockHash===b.hash&&
        events[0].transactionIndex===r.transactionIndex&&events[0].data===expected.data&&
        JSON.stringify(events[0].topics)===JSON.stringify(expected.topics),'Invalid transfer event');
      if(action==='lock')return {...swap,lockHeight:Number(b.number),lockTime:Number(b.timestamp)};
      check(action==='claim'&&swap.lockHeight<Number(b.number)&&swap.lockTime<=Number(b.timestamp),
        'Claim precedes lock');
      return transferEvidence(swap,signed,r,b);
    }
    return action==='lock'?{...swap,lockHeight:Number(b.number),lockBlock:b.hash}:swap;
  }
  async function transferEvidence(swap,signed,r,b){
    const units=x=>{
      check(typeof x==='string'&&/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/.test(x),'Invalid transfer quantity');
      return BigInt(x);
    };
    const used=units(r.gasUsed),price=units(r.effectiveGasPrice),fee=used*price;
    check(used>=21000n&&used<=signed.gasLimit&&price>0n&&(signed.type===0?
      price===signed.gasPrice:price<=signed.maxFeePerGas&&price>=signed.maxPriorityFeePerGas),
      'Invalid claim gas');
    const prior=toQuantity(units(b.number)-1n),parent=await block(prior);
    check(parent.number===prior&&parent.hash!==b.hash&&Number(parent.timestamp)>=swap.lockTime&&
      (arc?Number(parent.timestamp)<=Number(b.timestamp):Number(parent.timestamp)<Number(b.timestamp))&&
      (b.parentHash==null||b.parentHash===parent.hash),'Invalid claim parent');
    const stage=Number(await read(arc?'stage':'swaps',[swap.id],prior));
    check(stage===2||stage===1&&Number(b.timestamp)>=swap.time[0],'Unverified claim release');
    async function account(address,tag){
      const [balance,nonce]=await Promise.all([req('eth_getBalance',address,tag),
        req('eth_getTransactionCount',address,tag)]);
      return {balance:units(balance),nonce:units(nonce)};
    }
    const [before,after]=await Promise.all([account(t.claimer,prior),account(t.claimer,b.number)]);
    check(before.nonce===BigInt(signed.nonce)&&after.nonce===before.nonce+1n&&before.balance>=fee,
      'Ambiguous claimer activity');
    let source=escrow,paid=value;
    if(arc){
      source=arcPayout(swap.id);
      const [address,pre,post]=await Promise.all([read('swapAddress',[swap.tuple],b.number),
        account(source,prior),account(source,b.number)]);
      // The constructor transfers its entire balance, including any extra dust.
      check(same(address,source)&&pre.nonce===0n&&pre.balance>=value&&post.nonce===1n&&
        post.balance===0n,'Invalid Arc payout transition');
      paid=pre.balance;
    }else{
      check(units(await req('eth_getBalance',escrow,prior))>=value&&
        Number(await read('swaps',[swap.id],b.number))===3,'ETH payout unavailable');
    }
    // A separate transfer in the same block makes balance attribution
    // ambiguous. Require manual reconciliation instead of assuming success.
    check(after.balance+fee===before.balance+paid,'Unverified native payment');
    check((await block(prior)).hash===parent.hash&&(await block(b.number)).hash===b.hash,
      'Claim block reorganized');
    return {chain:t.chain,asset:network.asset,id:swap.id,settlement:signed.hash,source,
      recipient:t.claimer,atoms:String(t.atoms),paidWei:String(paid),feeWei:String(fee),
      gasUsed:r.gasUsed,effectiveGasPrice:r.effectiveGasPrice,nonce:signed.nonce,
      beforeWei:String(before.balance),afterWei:String(after.balance),
      block:b.hash,parent:parent.hash,height:Number(b.number),index:r.transactionIndex};
  }
  async function inspect(lockHash){
    await verify();
    const swap=lockHash?await receipt(lockHash,'lock'):shape(t.start);
    const height=await req('eth_blockNumber');
    const head=await block(height),now=Number(head.timestamp);
    check(head.number===height,'Stale block height');
    const [first,second,third]=swap.time;
    let stage=0,payout;
    if(lockHash||arc)stage=Number(await read(arc?'stage':'swaps',[swap.id],head.number));
    if(arc&&lockHash){
      payout=await read('swapAddress',[swap.tuple],head.number);
      if(BigInt(await req('eth_getTransactionCount',payout,head.number))>0n)stage=3;
      else check(BigInt(await req('eth_getBalance',payout,head.number))>=value,'Escrow underfunded');
    }
    const actions=[];
    let outcome='';
    if(!lockHash){
      check(!stage&&now>=t.start&&now<Math.min(t.start+3600,t.deadline)-1800,'Expired or duplicate lock');
      actions.push('lock');
    }else if(stage===3){
      const secret=await read('secrets',[swap.id],head.number);
      outcome=commitment(secret)===t.claim?'claimed':commitment(secret)===t.refund?'refunded':'';
      check(outcome,'Unrecognized outcome');
    }else{
      check(stage===1||stage===2,'Unrecognized swap stage');
      if(stage===1&&now<first-margin)actions.push('ready','refund');
      if((stage===2||now>=first)&&now<second-margin||now>=third)actions.push('claim');
      if(now>=second&&now<third-margin)actions.push('refund');
    }
    check((await block(head.number)).hash===head.hash,'Chain reorganized');
    return {swap,stage,actions,outcome,now,...(t.chain===5042?{payout}:{})};
  }
  async function preview(action,secret,journal){
    check(!readOnly&&Object.hasOwn(chains,t.chain),'Test signer only');
    check(journal&&!journal.pending&&!journal[action],'Action already submitted');
    const state=await inspect(journal.lock);
    check(state.actions.includes(action),'Action outside its window');
    const tx=build(action,state.swap,secret);
    if(journal.intent)check(journal.intent===keccak256(tx.data),'Peer transaction mismatch');
    await verify(tx.from);
    return tx;
  }
  async function confirmedReveal(hash,action,lockHash,transfer=false){
    check(['claim','refund'].includes(action),'Expected a spend');
    const lock=await receipt(lockHash,'lock',undefined,transfer);
    const result=await receipt(hash,action,lock,transfer);
    const observed=await inspect(lockHash);
    check(observed.outcome===(action==='claim'?'claimed':'refunded'),'Wrong settlement');
    const reveal=await read('secrets',[lock.id],'latest');
    check(commitment(reveal)===t[action],'Wrong reveal');
    return transfer?result:reveal;
  }
  // Call only from a review click. Journal an intent before opening the wallet.
  async function submit(action,secret,journal,save){
    const tx=await preview(action,secret,journal);
    // Do not send claim/refund secrets to an estimate endpoint before review.
    const gas=toQuantity(arc?180000:145000);
    const draft={...journal,pending:{action}};
    save(draft);
    let hash;
    try{
      hash=await req('eth_sendTransaction',{...tx,from:tx.from.toLowerCase(),gas,chainId:toQuantity(t.chain)});
    }catch(e){
      if(e?.code===4100){save(journal);throw Error('MetaMask authorization required')}
      if(e?.code===4001)save(journal);
      throw Error(e?.code===4001?'Wallet declined':'Unknown submission. Reconcile before retry.');
    }
    check(hex32(hash),'Missing transaction ID. Reconcile before retry.');
    save({...draft,pending:{action,hash}});
    return hash;
  }
  async function reconcile(journal,save,knownHash){
    check(journal.pending,'Nothing pending');
    const {action,hash}=journal.pending;
    check(!hash||!knownHash||hash===knownHash,'Conflicting transaction');
    const lock=action==='lock'?null:await receipt(journal.lock,'lock');
    await receipt(hash||knownHash,action,lock);
    const next={...journal,[action]:hash||knownHash,pending:null};
    const state=await inspect(next.lock);
    check(action==='lock'?state.stage>0:action==='ready'?state.stage>=2:
      state.outcome===(action==='claim'?'claimed':'refunded'),'Transaction not confirmed');
    save(next);
    return state;
  }
  // Recover a lost wallet response using logs as hints only. A matching
  // transaction still has to pass signature, receipt and state verification.
  async function locate(action,from,lockHash,digest){
    await verify();
    check(Object.hasOwn(event,action)&&Number.isSafeInteger(from)&&from>=0,'Invalid lookup');
    const head=await block('latest'),end=Number(head.number);
    check(end>=from&&end-from<=4096,'Manual receipt review needed');
    const lock=action==='lock'?null:await receipt(lockHash,'lock');
    const name=action==='lock'&&!arc?'New':event[action];
    const logs=await req('eth_getLogs',{address:escrow,topics:[contract.getEvent(name).topicHash],
      fromBlock:toQuantity(from),toBlock:head.number});
    check(Array.isArray(logs)&&logs.length<=128,'Manual receipt review needed');
    const found=new Set();
    for(const log of logs){
      if(log.removed||!same(log.address,escrow)||!hex32(log.transactionHash))continue;
      const hash=log.transactionHash;
      if(lock&&contract.parseLog(log)?.args[0]!==lock.id)continue;
      const tx=await req('eth_getTransactionByHash',hash);
      if(!tx||!same(tx.from,action==='claim'?t.claimer:t.owner)||digest&&keccak256(tx.input)!==digest)continue;
      await receipt(hash,action,lock);
      found.add(hash);
    }
    check((await block(head.number)).hash===head.hash,'Chain reorganized');
    check(found.size===1,'No unique verified submission');
    return [...found][0];
  }
  if(readOnly)return async(lockHash,spendHash,transfer=false,claimHash)=>{
    const mainnet=t.chain===1||t.chain===5042;
    const {stage,outcome,swap,now,payout}=await inspect(lockHash);
    if(transfer)check(outcome==='claimed'&&(!arc||same(payout,arcPayout(swap.id))),'No verified claim');
    let refundReveal;
    // The journal records the signed claim hash before broadcast. Only use it
    // after observing a claim, so an absent claim cannot hide a maker refund.
    if(mainnet&&outcome==='claimed'&&!spendHash&&hex32(claimHash))spendHash=claimHash;
    if(outcome||spendHash){
      if(!spendHash&&outcome&&mainnet){
        // Locate a recent hash after a lost wallet reply. An event alone never
        // authorizes recovery. Verify the signed call and receipt below.
        const end=Number(await req('eth_blockNumber'));
        const topic=contract.getEvent(outcome==='claimed'?'Claimed':'Refunded').topicHash;
        const logs=await req('eth_getLogs',{address:escrow,topics:[topic,swap.id],
          fromBlock:toQuantity(Math.max(0,end-2047)),toBlock:toQuantity(end)});
        check(Array.isArray(logs)&&logs.length===1&&!logs[0].removed&&
          same(logs[0].address,escrow)&&logs[0].topics[0]===topic&&logs[0].topics[1]===swap.id,
          'Enter the finalized transaction hash');
        spendHash=logs[0].transactionHash;
      }
      check(outcome&&hex32(spendHash),'Missing settlement evidence');
      if(transfer)return confirmedReveal(spendHash,'claim',lockHash,true);
      const reveal=await confirmedReveal(spendHash,outcome==='claimed'?'claim':'refund',lockHash);
      // A mined refund publishes the maker's scalar. Never return the taker's share.
      if(mainnet&&outcome==='refunded')refundReveal=reveal;
    }
    return {asset:network.asset,id:swap.id,stage,outcome,deadlines:swap.time,now,
      lockHeight:swap.lockHeight,lockBlock:swap.lockBlock,...(payout?{payout}:{}),
      ...(refundReveal?{refundReveal}:{}),...(mainnet&&outcome?{settlement:spendHash}:{})};
  };
  return {inspect,submit,reconcile,preview,confirmedReveal,locate,asset:network.asset};
}
