// Public-chain reads only. Wallet messages, transaction metadata and wallet
// credentials never enter the fetch layer. Only the two selected origins can
// receive a public transaction hash.
export const GENESIS="418015bb9ae982a1975da7d79277c2705727a56894ba0fb246adaabb1f4632e3";
export const RESTORE=3827800;
export const check=value=>{if(!value)throw Error("Monero verification failed")};
export const positive=value=>Number.isSafeInteger(value)&&value>0;
export function hash(value){
  check(typeof value==="string"&&/^[0-9a-f]{64}$/.test(value)&&value!=="0".repeat(64));
  return value;
}

async function read(response,limit){
  check(response.ok&&!response.redirected&&response.body);
  const reader=response.body.getReader(), decoder=new TextDecoder("utf-8",{fatal:true});
  let text="";
  try{
    for(;;){
      const {value,done}=await reader.read();
      if(done)break;
      limit-=value.byteLength;
      check(limit>=0);
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  }finally{await reader.cancel()}
}

// Only a transport outage allows selecting a replacement with a
// complete restart of the observation. Never consult a tiebreaker on conflicting evidence.
class Unavailable extends Error {}
const reserve="https://xmr.marritt.ca";
function witness(origin,signal){
  async function rpc(method,params={}){
    const direct=method==="get_transactions";
    const body=direct?params:{jsonrpc:"2.0",id:1,method,params};
    const response=await fetch(origin+(direct?"/get_transactions":"/json_rpc"),{
      method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),
      credentials:"omit",redirect:"error",referrerPolicy:"no-referrer",cache:"no-store",signal
    }).catch(error=>{
      if(error.name==="TypeError")throw new Unavailable();
      throw error;
    });
    if([502,503,504].includes(response.status))throw new Unavailable();
    const envelope=await read(response,method==="get_block"?8000000:direct?2000000:65536);
    check(!envelope.error);
    const result=direct?envelope:envelope.result;
    check(result.status==="OK"&&result.untrusted===false);
    return result;
  }
  async function header(height){
    const {block_header:h}=await rpc("get_block_header_by_height",{height});
    check(h.height===height&&h.orphan_status===false&&(height===0?h.timestamp===0:positive(h.timestamp)));
    return {hash:hash(h.hash),stamp:h.timestamp};
  }
  async function tip(){
    const i=await rpc("get_info");
    check(i.mainnet===true&&i.nettype==="mainnet"&&i.synchronized===true&&i.offline!==true&&
      i.restricted===true&&positive(i.height)&&i.height>RESTORE&&Number.isSafeInteger(i.target_height)&&
      i.target_height>=0&&i.target_height<=i.height);
    return {height:i.height,tip:hash(i.top_block_hash)};
  }
  async function observe({height,tip},txid,requireSeen){
    const [genesis,last]=await Promise.all([header(0),header(height-1)]);
    const age=Date.now()/1000-last.stamp;
    check(genesis.hash===GENESIS&&last.hash===tip&&-7200<age&&age<10800);
    if(!txid)return null;
    const {missed_tx:missed=[],txs=[]}=await rpc("get_transactions",{
      txs_hashes:[txid],prune:true,decode_as_json:false
    });
    check(Array.isArray(missed)&&Array.isArray(txs));
    if(missed.length===1&&missed[0]===txid&&!txs.length){
      check(!requireSeen);
      return null;
    }
    const [tx]=txs;
    check(!missed.length&&txs.length===1&&tx.tx_hash===txid&&
      (tx.double_spend_seen===undefined||tx.double_spend_seen===false));
    if(tx.in_pool===true){
      check(!requireSeen||tx.double_spend_seen===false);
      return null;
    }
    const at=tx.block_height;
    check(tx.in_pool===false&&positive(at)&&at<height);
    const [h,block]=await Promise.all([header(at),rpc("get_block",{height:at})]);
    const {block_header:b,tx_hashes:ids}=block;
    check((at!==height-1||h.hash===tip)&&tx.block_timestamp===h.stamp&&
      b.hash===h.hash&&b.height===at&&b.timestamp===h.stamp&&b.orphan_status===false&&
      Array.isArray(ids)&&ids.length>0&&ids.length<=100000&&ids.length===b.num_txes&&
      new Set(ids.map(hash)).size===ids.length&&ids.includes(txid));
    return {height:at,blockHash:h.hash,stamp:h.stamp,ids};
  }
  return {tip,observe};
}

export function origins(daemons){
  check(daemons.length===2);
  const urls=daemons.map(value=>{
    const url=new URL(value);
    check(url.protocol==="https:"&&!url.port&&url.href===url.origin+"/"&&
      ["us.node.monero.one","node.sethforprivacy.com"].includes(url.hostname));
    return url.origin;
  });
  check(urls[0]!==urls[1]);
  return urls;
}

// An inclusion result is valid only across one stable tip at both witnesses.
// Pool presence may acknowledge an uncertain relay but never proves inclusion.
export async function evidence(daemons,txid,requireSeen=false){
  if(txid!==undefined)hash(txid);
  const start=performance.now(), controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),45000);
  try{
    const sources=origins(daemons);
    async function observe(){
      const nodes=sources.map(url=>witness(url,controller.signal));
      async function consensus(fn){
        const replies=await Promise.allSettled(nodes.map(fn));
        // One unavailable source may be replaced, but never ignore a rejected
        // proof or combine parts of observations from different source pairs.
        const failures=replies.filter(x=>x.status==='rejected');
        if(failures.length){
          check(failures.length===1&&failures[0].reason instanceof Unavailable);
          throw Object.assign(new Unavailable(),{index:replies.indexOf(failures[0])});
        }
        const [a,b]=replies.map(x=>x.value);
        check(JSON.stringify(a)===JSON.stringify(b));
        return a;
      }
      const initial=await consensus(node=>node.tip());
      const result=await consensus(node=>node.observe(initial,txid,requireSeen));
      const final=await consensus(node=>node.tip());
      check(initial.tip===final.tip&&initial.height===final.height&&performance.now()-start<45000);
      return {initial,result};
    }
    const {initial,result}=await observe().catch(error=>{
      if(!(error instanceof Unavailable)||controller.signal.aborted)throw error;
      sources[error.index]=reserve;
      return observe();
    });
    const height=result?.height??0;
    return {count:initial.height,status:{txid,height,confirmations:height?initial.height-height:0,
      blockHash:result?.blockHash??null,tip:initial.tip,inclusionVerified:!!height}};
  }finally{clearTimeout(timeout);controller.abort()}
}
