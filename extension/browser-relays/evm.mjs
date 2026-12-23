import {delegation,implementation} from "../delegation.mjs";
// HTTPS reads are bound to the provider selected by the settlement verifier.
// No request from a web page can supply a URL or a raw RPC call.
export const hosts=['rpc.mainnet.arc.io','arc.drpc.org','ethereum-rpc.publicnode.com','ethereum-rpc.polkachu.com'];
const escrow="0x7df19ad2321ad2da0f20e9c1d51378d9eb100ea6";
const sigs=[
  '0x38d6042dbdae8e73a7f6afbabd3fbe0873f9f5ed3cd71294591c3908c2e65fee',
  '0x007c875846b687732a7579c19bb1dade66cd14e9f4f809565e2b2b5e76c72b4f',
  '0x5fc23b25552757626e08b316cc2387ad1bc70ee1594af7204db4ce0c39f5d15f'
];
const check=v=>{if(!v)throw Error('EVM RPC verification failed')};
const is=(r,v)=>typeof v==='string'&&r.test(v);
const number=v=>is(/^0x(?:0|[1-9a-f][0-9a-f]{0,14})$/,v);
const address=v=>is(/^0x[0-9a-fA-F]{40}$/,v);
const hash=v=>is(/^0x[0-9a-f]{64}$/,v);
const hex=n=>'0x'+n.toString(16);
function allowedCall(c,arc){
  if(!c||Object.keys(c).sort().join()!=='data,to'||typeof c.data!=='string')return false;
  if(arc&&c.to==='0x3600000000000000000000000000000000000000')return /^0xfe575a870{24}[0-9a-f]{40}$/.test(c.data);
  if(c.to!==escrow)return false;
  return (arc?/^0x(fbf7f02b|ef74e594)[0-9a-f]{64}$/:/^0x(eb84e7f2|ef74e594)[0-9a-f]{64}$/).test(c.data)||
    arc&&(c.data==='0xd8a91bb6'||/^0xf5fb71d3(?:0{24}[0-9a-f]{40}){2}[0-9a-f]{448}$/.test(c.data));
}
function filter(q,arc){
  if(!q||Object.keys(q).sort().join()!=='address,fromBlock,toBlock,topics'||q.address!==escrow||
    !Array.isArray(q.topics)||!number(q.fromBlock)||!number(q.toBlock))return false;
  const range=BigInt(q.toBlock)-BigInt(q.fromBlock);
  if(range<0n||range>=2048n)return false;
  const [sig,id]=q.topics;
  return !arc&&q.topics.length===1&&sig==='0x6023dde0f6ef1f16e115eacbacbcf1c1007902e5e0d652520d8dbe6721a09e16'||
    q.topics.length===2&&hash(id)&&(sigs.includes(sig)||arc&&sig==='0x3223c64d0518f39e3854050c1ea77cb9f25539e39168510c5a0cc7aad992b306');
}
function allow(method,p,arc){
  const [a,b]=p;
  if(p.length===0)return ['eth_chainId','eth_blockNumber','eth_gasPrice','eth_maxPriorityFeePerGas'].includes(method);
  if(method==='eth_feeHistory')return p.length===3&&a==='0x1'&&b==='latest'&&Array.isArray(p[2])&&!p[2].length;
  if(p.length===1)return method==='eth_getTransactionReceipt'&&hash(a)||method==='eth_getLogs'&&filter(a,arc);
  if(p.length!==2)return false;
  if(method==='eth_getBlockByNumber')return b===false&&(number(a)||a==='finalized');
  if(method==='eth_getTransactionByBlockHashAndIndex')return hash(a)&&number(b);
  if(method==='eth_call')return number(b)&&allowedCall(a,arc);
  if(!address(a))return false;
  if(method==='eth_getCode')return number(b)||a.toLowerCase()!==escrow&&b==='latest';
  if(!['eth_getBalance','eth_getTransactionCount'].includes(method))return false;
  return number(b)||a.toLowerCase()!==escrow&&(b==='pending'||method==='eth_getTransactionCount'&&b==='latest');
}
function incomplete(method,value){
  if(value==null)return !(method==='eth_getTransactionReceipt'&&value===null);
  if(method==='eth_getBlockByNumber')
    return ['hash','timestamp','stateRoot','number','gasLimit','baseFeePerGas'].some(k=>value[k]==null);
  if(method==='eth_feeHistory')return !Array.isArray(value.baseFeePerGas)||value.baseFeePerGas.length<2||
    value.baseFeePerGas.some(x=>x==null||x==='0x');
  if(method==='eth_call')return typeof value==='string'&&value.length<66;
  return method!=='eth_getCode'&&(value==='0x'||value==='');
}
async function rpc(host,method,params,write=false){
  const signal=AbortSignal.timeout(write?15000:12000);
  const body=JSON.stringify({id:1,jsonrpc:'2.0',method,params});
  for(let i=0;i<3;i++){
    const res=await fetch('https://'+host+'/',{method:'POST',body,
      headers:{'Content-Type':'application/json'},cache:'no-store',credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',
      signal});
    if(!write&&res.status===429&&i<2){
      await res.body?.cancel();
      const delay=Number(res.headers.get('Retry-After'));check([0,1,2].includes(delay));
      await new Promise(r=>setTimeout(r,1000*Math.max(i+1,delay)));continue;
    }
    check(res.status===200);
    const reader=res.body.getReader(),utf8=new TextDecoder('utf-8',{fatal:true});
    let text='',left=write?4096:8*1024*1024;
    try{
      check(Number(res.headers.get('Content-Length'))<=left);
      for(;;){
        const {done,value}=await reader.read();if(done)break;
        left-=value.byteLength;check(left>=0);text+=utf8.decode(value,{stream:true});
      }
    }finally{await reader.cancel()}
    const msg=JSON.parse(text+utf8.decode());
    check(msg?.id===1&&msg.jsonrpc==='2.0'&&!Object.hasOwn(msg,'error'));
    // Never retry a submission, substitute a witness, or turn a missing
    // receipt field into a pending (explicit null) transaction.
    if(!Object.hasOwn(msg,'result')||incomplete(method,msg.result)){
      check(!write&&i<2);
      await new Promise(r=>setTimeout(r,100*(i+1)));
      continue;
    }
    return msg.result;
  }
}
export async function evm(msg){
  const {type,chain,signed,source,method}=msg;
  if(type==='evm-submit'){
    check([1,5042].includes(chain)&&is(/^0x02(?:[0-9a-f]{2}){90,1024}$/,signed)&&hash(msg.hash));
    const wire=Uint8Array.from(signed.slice(2).match(/../g),x=>parseInt(x,16));
    const size=wire[1]-247;
    check([1,2].includes(size)&&wire[2]&&parseInt(signed.slice(6,6+size*2),16)===wire.length-size-2&&
          signed.slice(6+size*2).startsWith(chain===1?'01':'8213b2'));
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',wire));
    check(msg.approval===Array.from(digest,b=>b.toString(16).padStart(2,'0')).join(''));
    const txid=await rpc(hosts[chain===1?2:0],'eth_sendRawTransaction',[signed],true);
    check(txid===msg.hash);
    return {hash:txid};
  }
  const arc=type==='arc-read';
  const params=structuredClone(msg.params);
  check((arc||type==='eth-read')&&[0,1].includes(source)&&Array.isArray(params)&&allow(method,params,arc));
  const host=hosts[source+(arc?0:2)];
  if(method==='eth_getLogs'&&arc&&source===1){
    const [q]=params,rows=[],end=BigInt(q.toBlock);
    for(let from=BigInt(q.fromBlock);from<=end;from+=100n){
      const to=from+99n<end?from+99n:end;
      const page=await rpc(host,method,[{...q,fromBlock:hex(from),toBlock:hex(to)}]);
      check(Array.isArray(page));
      for(const item of page){
        check(number(item.blockNumber)&&BigInt(item.blockNumber)>=from&&BigInt(item.blockNumber)<=to&&
          item.address.toLowerCase()===q.address&&q.topics.every((v,i)=>item.topics[i]===v));
        rows.push(item);
      }
    }
    return {result:rows};
  }
  let result=await rpc(host,method,params);
  if(method==='eth_chainId')check(result===(arc?'0x13b2':'0x1'));
  if(method==='eth_getBlockByNumber'){
    check(result&&['hash','timestamp','stateRoot','number'].every(k=>Object.hasOwn(result,k)));
    result=Object.fromEntries(Object.entries(result).filter(([k])=>['hash','timestamp','stateRoot','number','parentHash','gasLimit','baseFeePerGas'].includes(k)));
  }
  if(method==='eth_getCode'&&params[0].toLowerCase()!==escrow){
    const target=params[0].toLowerCase();
    check(result==='0x'||result===delegation||target===implementation&&/^0x[a-f0-9]{22370}$/.test(result));
  }
  return {result};
}
