import {check} from "./bytes.mjs";

// Both chains share the same provider rate limit and session cooldown.
const active=new Map();
export class CypherUnavailable extends Error {}

// The extension can ask for several outpoints concurrently. Share only
// in-flight public reads. A completed observation is never a readiness token.
export function shared(key,fn){
  if(!active.has(key))active.set(key,fn().finally(()=>active.delete(key)));
  return active.get(key);
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const throttleKey="paperclipLtcBlockCypher";
const session=(globalThis.browser??globalThis.chrome)?.storage?.session;
let queue=Promise.resolve(), nextRead=0, cooldown=0;
export async function loadThrottle(){
  if(session){
    const row=(await session.get(throttleKey))[throttleKey];
    if(row){
      if(Number.isFinite(row.cooldown))cooldown=Math.max(cooldown,row.cooldown);
      if(Number.isFinite(row.nextRead))nextRead=Math.max(nextRead,row.nextRead);
    }
  }
  if(Date.now()<cooldown)throw new CypherUnavailable();
}
async function saveThrottle(){
  if(session)await session.set({[throttleKey]:{cooldown,nextRead}});
}
function pause(value){
  const now=Date.now();
  const retry=/^\d+$/.test(value??"")?now+Number(value)*1000:Date.parse(value);
  // No retry timer. A new user observation can proceed after the pause.
  cooldown=Math.max(cooldown,now+60000,Number.isFinite(retry)?retry:0);
}

// Read the response status here because the generic bounded reader hides
// Retry-After. Never follow redirects, forward credentials or retry a request.
async function cypherRead(url,until){
  await loadThrottle();
  const wait=nextRead-Date.now();
  check(performance.now()+Math.max(0,wait)<until);
  if(wait>0)await sleep(wait);
  check(performance.now()<until);
  if(Date.now()<cooldown)throw new CypherUnavailable();
  nextRead=Date.now()+370;
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),Math.min(12000,until-performance.now()));
  try{
    const res=await fetch(url,{credentials:"omit",redirect:"error",cache:"no-store",
      referrerPolicy:"no-referrer",signal:controller.signal}).catch(error=>{
        if(error instanceof TypeError)throw new CypherUnavailable();
        throw error;
      });
    if(res.status===429)pause(res.headers.get("Retry-After"));
    if(res.status===429||res.status===408||res.status>=500)throw new CypherUnavailable();
    check(res.ok&&Number(res.headers.get("Content-Length"))<=1600000);
    const reader=res.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
    let size=0,text="";
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      size+=value.length;
      check(size<=1600000);
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  }catch(error){
    if(error.name==="AbortError")throw new CypherUnavailable();
    throw error;
  }finally{
    clearTimeout(timer);
    controller.abort();
    await saveThrottle();
  }
}
export function cypher(path,until,coin="ltc"){
  check(coin==="btc"||coin==="ltc");
  const url="https://api.blockcypher.com/v1/"+coin+"/main"+path;
  return shared(url,()=>{
    // Serialize actual dispatch, not just planned slots. A 429 from an
    // earlier read must stop even callers that were already waiting.
    const run=()=>cypherRead(url,until);
    const task=queue.then(()=>globalThis.navigator?.locks&&session?
      navigator.locks.request(throttleKey,run):run());
    queue=task.catch(()=>{});
    return task;
  });
}
