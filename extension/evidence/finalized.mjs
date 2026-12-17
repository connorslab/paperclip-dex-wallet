// Private operator tool. Both readers must be independently configured.
import {toQuantity,keccak256} from './ethers.js';
import {observe,escrow} from './engine.mjs';

const hash=v=>typeof v==='string'&&/^0x[0-9a-f]{64}$/.test(v);
const number=v=>typeof v==='string'&&/^0x(?:0|[1-9a-f][0-9a-f]*)$/.test(v)&&Number.isSafeInteger(Number(v));
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const sameHeader=(a,b)=>a&&['number','hash','timestamp','stateRoot','gasLimit','baseFeePerGas'].every(k=>a[k]===b[k]);
const eth='0x906a606a45f2ee5b5be9e85a08541cf2b97afd0c77f6080f14e48b368ef8e6e5';
const arc='0x5860dfbd5ce5b422d1aa1e5491be4feedeabc21bb9ead50a11359c144ed1dac7';

export async function finalizedSnapshot(chain,readers,task){
  const codeHash=({1:eth,5042:arc,31371:eth,31372:arc})[chain];
  check(Number.isSafeInteger(chain)&&codeHash&&readers.length===2&&readers[0]!==readers[1],'Invalid witness setup');
  const maxAge=chain===1?1800:120;
  const both=(...args)=>Promise.all(readers.map(read=>read(...args)));
  const verifyChain=async()=>{
    const ids=await both('eth_chainId');
    check(ids.every(c=>c===toQuantity(chain)),'Wrong witness chain');
  };
  await verifyChain();
  const heads=await both('eth_getBlockByNumber','finalized',false);
  for(const b of heads){
    check(b&&number(b.number)&&number(b.timestamp)&&hash(b.hash)&&hash(b.stateRoot),'Invalid finalized header');
    const age=Date.now()/1000-Number(b.timestamp);
    check(age>=-30&&age<=maxAge,'Stale finalized header');
  }
  // A later lookup by height must not mask conflicting finalized responses.
  if(heads[0].number===heads[1].number)
    check(sameHeader(heads[0],heads[1]),'Finalized block disagreement');
  const head=Object.freeze({...heads.reduce((a,b)=>Number(a.number)<Number(b.number)?a:b)});
  const anchor=async()=>{
    for(const block of await both('eth_getBlockByNumber',head.number,false)){
      check(sameHeader(block,head),'Finalized block disagreement');
    }
  };
  await anchor();
  const codes=await both('eth_getCode',escrow,head.number);
  check(typeof codes[0]==='string'&&codes[0].length<50000&&codes[0]===codes[1]&&
    keccak256(codes[0])===codeHash,'Escrow runtime disagreement');
  // Decoded outcomes omit the inclusion proof. Track only the position of
  // each signed transaction, including repeated lock reads during recovery.
  const inclusions=[new Map(),new Map()];
  const run=(read,index)=>task({request:async({method,params})=>{
    const args=[...params];
    if(method==='eth_blockNumber')return head.number;
    if(method==='eth_chainId')return toQuantity(chain);
    if(method==='eth_getCode'){
      check(args[0]===escrow,'Unexpected contract');
      if(args[1]!=='latest'&&args[1]!==head.number){
        check(number(args[1])&&Number(args[1])<Number(head.number),'Outside finalized snapshot');
        check(await read(method,...args)===codes[index],'Historical escrow runtime disagreement');
      }
      return codes[0];
    }
    if(method==='eth_getTransactionReceipt'){
      const r=await read(method,...args);
      check(r&&number(r.blockNumber)&&Number(r.blockNumber)<=Number(head.number),'Unfinalized receipt');
      check(hash(args[0])&&r.transactionHash===args[0]&&hash(r.blockHash)&&number(r.transactionIndex),
        'Invalid receipt inclusion');
      check(r.blockNumber!==head.number||r.blockHash===head.hash,'Finalized block disagreement');
      const position=[r.blockNumber,r.blockHash,r.transactionIndex].join(':');
      const seen=inclusions[index];
      check(!seen.has(args[0])||seen.get(args[0])===position,'Receipt inclusion disagreement');
      seen.set(args[0],position);
      return r;
    }
    if(method==='eth_getTransactionByBlockHashAndIndex'){
      check(args.length===2&&hash(args[0])&&number(args[1])&&
        [...inclusions[index].values()].some(p=>p.endsWith(':'+args.join(':'))),'Missing finalized receipt position');
      return read(method,...args);
    }
    if(method==='eth_getLogs'){
      const q=args[0];
      check((chain===1||chain===5042)&&q.address===escrow&&number(q.fromBlock)&&number(q.toBlock)&&
        Number(q.fromBlock)<=Number(q.toBlock)&&Number(q.toBlock)<=Number(head.number)&&
        Number(q.toBlock)-Number(q.fromBlock)<2048,'Invalid settlement lookup');
      return read(method,...args);
    }
    check(['eth_getBlockByNumber','eth_call','eth_getTransactionCount','eth_getBalance'].includes(method),'Unapproved RPC');
    const i=method==='eth_getBlockByNumber'?0:1;
    if(args[i]==='latest')args[i]=head.number;
    check(number(args[i])&&Number(args[i])<=Number(head.number),'Outside finalized snapshot');
    if(method==='eth_getBlockByNumber'&&args[0]===head.number){
      const block=await read(method,...args);
      check(sameHeader(block,head),'Finalized block disagreement');
      return block;
    }
    return read(method,...args);
  }}, {head,index});
  const [a,b]=await Promise.all(readers.map(run));
  const [left,right]=inclusions;
  check(left.size===right.size,'Receipt inclusion disagreement');
  for(const [tx,position] of left)
    check(right.get(tx)===position,'Receipt inclusion disagreement');
  check(JSON.stringify(a)===JSON.stringify(b),'Escrow result disagreement');
  await verifyChain();
  await anchor();
  check(Date.now()/1000-Number(head.timestamp)<=maxAge,'Expired finalized snapshot');
  return {height:Number(head.number),hash:head.hash,result:a};
}

export function finalizedSwap(input,abi,readers,lock,spend,claimHash){
  return finalizedSnapshot(input.chain,readers,provider=>observe(input,abi,provider,lock,spend,claimHash));
}
