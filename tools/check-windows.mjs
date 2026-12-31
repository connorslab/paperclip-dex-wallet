// Operator-only check. Never touches a wallet, an address or a transaction.
import {readFile,writeFile} from "node:fs/promises";
import {windowFor} from "../extension/browser-core/windows.mjs";
import {origins} from "../extension/browser-net/blocks.mjs";
import {xbtPeer} from "../extension/browser-net/xbt-index.mjs";
import {walletServer,defaults,read} from "../extension/browser-net/transport.mjs";
import {decode} from "../extension/browser-net/headers.mjs";
import * as book from "../extension/browser-ltc/blockbook.mjs";

async function explorer(coin,base){
  const get=path=>read(base+"/"+path,undefined,1024,8000);
  const height=Number(await get("blocks/tip/height"));
  if(!Number.isSafeInteger(height)||height<=0)throw Error("Invalid height");
  const id=await get("block-height/"+height);
  if(!/^[0-9a-f]{64}$/.test(id))throw Error("Invalid block ID");
  const header=await decode(coin,height,await get("block/"+id+"/header"));
  if(id!==header.digest||Math.abs(Date.now()/1000-header.time)>=7200)throw Error("Stale or mismatched header");
  return {height,hash:id};
}
async function measure(coin){
  const [a,b]=coin==="LTC"?await Promise.all([
    walletServer(coin,defaults.LTC,async n=>({height:n.height,hash:n.tip}),20000),
    book.head(performance.now()+20000)
  ]):await Promise.all([explorer(coin,origins[coin]),explorer(coin,coin==="BTC"?"https://blockstream.info/api":xbtPeer.slice(0,-1))]);
  if(a.height!==b.height||a.hash!==b.hash)throw Error("Sources disagree");
  return a.height;
}
const {version}=JSON.parse(await readFile(new URL("../extension/manifest.json",import.meta.url)));
const builds=[{version,limits:Object.fromEntries(["BTC","XBT","LTC"].map(c=>[c,windowFor(c).end]))}];
if(process.argv[2])builds.push(JSON.parse(await readFile(process.argv[2],"utf8")));
const problems=[];
for(const coin of ["BTC","XBT","LTC"]){
  try{
    const height=await measure(coin);
    const {perDay,lastStart,end}=windowFor(coin);
    for(const build of builds){
      const maximum=build.limits[coin];
      if(!Number.isSafeInteger(maximum))throw Error("Missing release limit");
      const first=maximum-(end-lastStart);
      const days=Math.floor((first-height)/perDay);
      console.log(JSON.stringify({coin,version:build.version,height,firstLimit:first,maximum,days}));
      if(days<=21)problems.push(coin+" "+build.version+" has "+days+" days to first limit");
    }
  }catch(e){
    console.error(coin,e.message);
    problems.push(coin+" height could not be verified");
  }
}
if(problems.length){
  console.error(problems.join("\n"));
  if(process.argv[3])await writeFile(process.argv[3],problems.join("\n"),{flag:"wx"});
  process.exitCode=1;
}
