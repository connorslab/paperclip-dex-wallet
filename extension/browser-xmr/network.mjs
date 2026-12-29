// Only daemon RPC. Never accept a user URL, credentials, proxy or redirect.
export const DAEMONS=Object.freeze(["https://us.node.monero.one","https://node.sethforprivacy.com"]);
export const RESTORE=3827800;
const GENESIS="418015bb9ae982a1975da7d79277c2705727a56894ba0fb246adaabb1f4632e3";
const paths=new Set(["/getheight","/get_height","/getinfo","/get_info","/getblocks.bin","/get_blocks.bin",
  "/gethashes.bin","/get_hashes.bin","/getblocks_by_height.bin","/get_blocks_by_height.bin",
  "/gettransactions","/get_transactions","/get_transaction_pool_hashes.bin","/get_transaction_pool_hashes",
  "/get_transaction_pool","/get_outs.bin","/get_outs","/get_o_indexes.bin","/get_output_distribution.bin",
  "/is_key_image_spent","/get_limit","/get_public_nodes"]);
const methods=new Set(["get_version","get_info","get_block_header_by_height","get_last_block_header",
  "get_block_headers_range","get_block_header_by_hash","get_block","get_fee_estimate","hard_fork_info",
  "get_output_distribution","get_output_histogram","get_txpool_backlog","get_block_count","get_height"]);
export function check(ok){if(!ok)throw Error("Monero check failed")}
export function servers(server="default"){
  const choices=DAEMONS.filter(uri=>server==="default"||server===new URL(uri).hostname);
  check(choices.length);return choices;
}
async function post(uri,path,body,binary){
  check(DAEMONS.includes(uri));
  const r=await fetch(uri+path,{method:"POST",body,signal:AbortSignal.timeout(binary?90000:25000),
    credentials:"omit",cache:"no-store",referrerPolicy:"no-referrer",redirect:"error",
    headers:{"Content-Type":binary?"application/octet-stream":"application/json"}});
  const limit=binary?64*1024*1024:16*1024*1024;
  check(r.status===200&&!r.redirected&&Number(r.headers.get("content-length")||0)<=limit);
  const reader=r.body.getReader(),chunks=[];
  let length=0;
  for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    length+=value.length;
    if(length>limit){await reader.cancel();throw Error("Oversized daemon reply")}
    chunks.push(value);
  }
  const data=new Uint8Array(length);
  let offset=0;
  for(const chunk of chunks){data.set(chunk,offset);offset+=chunk.length}
  return binary?data:new TextDecoder("utf-8",{fatal:true}).decode(data);
}
export async function chainHead(uri){
  async function rpc(method,params={}){
    const r=JSON.parse(await post(uri,"/json_rpc",JSON.stringify({id:1,jsonrpc:"2.0",method,params}),false));
    check(!r.error&&r.result?.status==="OK"&&r.result.untrusted===false);
    return r.result;
  }
  const [info,genesis,latest]=await Promise.all([
    rpc("get_info"),rpc("get_block_header_by_height",{height:0}),rpc("get_last_block_header")
  ]);
  check(info.mainnet===true&&info.synchronized===true&&info.restricted===true&&
    Number.isSafeInteger(info.height)&&info.height>RESTORE&&info.height<1e7);
  check(genesis.block_header.hash===GENESIS);
  const head=latest.block_header;
  check(head.orphan_status===false&&Number.isSafeInteger(head.timestamp)&&
    Math.abs(head.timestamp-Date.now()/1000)<7200&&Math.abs(info.height-head.height-1)<=2);
  // A block may arrive between RPCs. A moving or inconsistent tip may
  // still be synced normally, but cannot authorize a cached balance.
  const stable=head.height+1===info.height&&head.hash===info.top_block_hash&&
    typeof head.hash==="string"&&/^[0-9a-f]{64}$/.test(head.hash)&&!/^0+$/.test(head.hash);
  return {height:info.height,hash:stable?head.hash:null};
}
export async function tip(uri){return (await chainHead(uri)).height}
export function transport(uri){
  check(DAEMONS.includes(uri));
  let allowRelay=false;
  return {
    async relay(fn){
      check(!allowRelay);
      allowRelay=true;
      try{return await fn()}finally{allowRelay=false}
    },
    async request(q){
      const url=new URL(q.uri),path=url.pathname,binary=path.endsWith(".bin");
      check(q.method==="POST"&&url.origin===uri&&!url.username&&!url.password&&!url.search&&!url.hash&&
        !q.username&&!q.password&&!q.proxyUri&&q.rejectUnauthorized!==false);
      check(binary?q.body instanceof Uint8Array:typeof q.body==="string");
      check(q.body.length<=8*1024*1024);
      if(path==="/json_rpc")check(methods.has(JSON.parse(q.body).method));
      else if(path==="/sendrawtransaction"||path==="/send_raw_transaction"){
        check(allowRelay);allowRelay=false;
        check(/^(?:[a-f0-9]{2})+$/.test(JSON.parse(q.body).tx_as_hex));
      }else check(paths.has(path));
      const body=await post(uri,path,q.body,binary);
      return {statusCode:200,statusText:"OK",headers:{},body};
    }
  };
}
