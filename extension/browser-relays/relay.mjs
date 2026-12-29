import {activeListing} from "../listing.mjs";
export const relays=['relay.primal.net','nos.lol','relay.damus.io'];
const utf8=s=>new TextEncoder().encode(s);
const packed=x=>utf8(JSON.stringify(x));
const hex=b=>Array.from(b,n=>n.toString(16).padStart(2,'0')).join('');
async function envelope(e,max){
  if(!e||Object.keys(e).sort().join()!=='content,created_at,id,kind,pubkey,sig,tags'||
      e.kind!==4859||!Number.isSafeInteger(e.created_at)||typeof e.content!=='string'||e.content.length>65536||
      !Array.isArray(e.tags)||!e.tags.some(t=>Array.isArray(t)&&t.length===2&&t[0]==='t'&&t[1]==='bsx')||
      !/^[a-f0-9]{64}$/.test(e.pubkey)||!/^[a-f0-9]{128}$/.test(e.sig)||packed(e).length>max)return false;
  const data=packed([0,e.pubkey,e.created_at,e.kind,e.tags,e.content]);
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',data)))===e.id;
}
// Type 10 is a fixed 230-byte payload (type, bid ID and 196-byte signature).
// The 91-byte SMSG prefix pads with it to 336 bytes, following a 108-byte
// header. Only reduce the local search set. openEvent and contract validation
// still authenticate each candidate. The relay sees the usual shared feed.
function releaseSize(content){
  try{return atob(content).length===444}catch{return false}
}
function relay(host,now,req,found,replay){
  return new Promise(resolve=>{
    let socket,sub,oldest,received,until=now+60,limit=128,frames=2048,bytes=4194304,pages=10,attempt=0,done=false;
    let resume=replay?.[host];
    const timer=setTimeout(()=>finish(false),9000);
    function finish(ok){
      if(done)return;
      done=true;clearTimeout(timer);socket?.close();resolve(ok);
    }
    function page(){
      if(!pages--)return finish(false);
      oldest=until;received=0;
      sub=hex(crypto.getRandomValues(new Uint8Array(12)));
      socket.send(JSON.stringify(['REQ',sub,{kinds:[4859],'#t':['bsx'],since:req.since,until,limit}]));
    }
    async function receive(raw){
      if(typeof raw!=='string'||raw.length>73728||--frames<0||(bytes-=utf8(raw).length)<0)return finish(false);
      let row;
      try{row=JSON.parse(raw)}catch{return}
      if(!Array.isArray(row))return;
      const [kind,id,e]=row;
      if(req.event){
        if(kind==='OK'&&id===req.event.id)finish(e===true);
        return;
      }
      if(id!==sub)return;
      if(kind==='CLOSED')return finish(false);
      if(kind==='EOSE'&&row.length===2){
        if(received<limit){
          if(replay)delete replay[host];
          return finish(true);
        }
        if(until===oldest){
          if(limit>=512)return finish(false);
          limit*=2;
        }else{
          // Always check the newest page first. After a bounded or interrupted
          // replay, resume older pages inclusively so timestamp ties survive.
          until=Number.isSafeInteger(resume)&&resume>=req.since?Math.min(oldest,resume):oldest;
          resume=undefined;
          if(replay)replay[host]=until;
          limit=128;
        }
        socket.send(JSON.stringify(['CLOSE',sub]));
        return page();
      }
      if(kind!=='EVENT')return;
      if(++received>limit)return finish(false);
      if(row.length!==3||!await envelope(e,73728)||done||e.created_at<req.since||e.created_at>until)return;
      oldest=Math.min(oldest,e.created_at);
      if(replay&&!releaseSize(e.content))return;
      const expiry=e.tags.filter(t=>Array.isArray(t)&&t[0]==='expiration');
      if(expiry.length===1&&typeof expiry[0][1]==='string'&&/^[0-9]{1,16}$/.test(expiry[0][1])&&Number(expiry[0][1])>now)found.set(e.id,e);
    }
    function start(){
      try{
        socket=new WebSocket('wss://'+host);
        let tail=Promise.resolve(),queued=0;
        socket.onopen=()=>req.event?socket.send(JSON.stringify(['EVENT',req.event])):page();
        socket.onmessage=({data})=>{
          if(done)return;
          if(typeof data!=='string'||data.length>73728||(queued+=data.length)>4194304)return finish(false);
          tail=tail.then(()=>{queued-=data.length;return !done&&receive(data)}).catch(()=>finish(false));
        };
        socket.onclose=()=>tail.finally(()=>{
          if(!done&&!req.event&&attempt++===0)start();else finish(false);
        });
      }catch{finish(false)}
    }
    start();
  });
}
// Read only the shared broadcast feed. No maker, offer ID or wallet
// identifiers are sent to the relays. Never use a truncated replay.
export async function listing({id,maker}){
  const now=Math.floor(Date.now()/1000);
  if(!/^[a-f0-9]{56}$/.test(id)||!/^(02|03)[a-f0-9]{64}$/.test(maker))throw Error("Invalid listing");
  const sent=Number.parseInt(id.slice(0,16),16);
  if(sent<now-172800||sent>now+60)throw Error("Expired listing");
  const since=Math.floor((sent-60)/3600)*3600,found=new Map();
  const ready=await Promise.all(relays.map(h=>relay(h,now,{since},found)));
  const active=ready.some(Boolean)&&await activeListing(found.values(),id,maker,Math.floor(Date.now()/1000));
  return {id,maker,active};
}
export async function nostr(req){
  const now=Math.floor(Date.now()/1000),{event,since}=req,found=new Map();
  if(event){
    if(Object.keys(req).sort().join()!=='approval,event,type'||!await envelope(event,16000)||event.id!==req.approval||
       event.created_at<=now-600||event.created_at>now+60||
       JSON.stringify(event.tags)!==JSON.stringify([['t','bsx'],['expiration',String(event.created_at+3600)]]))throw Error('Invalid event');
  }else if(Object.keys(req).sort().join()!==(req.release===true?'release,since,type':'since,type')||
    !Number.isSafeInteger(since)||since<now-172860||since>now+60)throw Error('Invalid interval');
  let replay;
  if(req.release===true){
    // Only public feed timestamps, never a wallet, bid or recipient ID.
    replay={};
    try{Object.assign(replay,(await chrome.storage.session.get('releaseReplay')).releaseReplay)}catch{}
  }
  const accepted=(await Promise.all(relays.map(h=>relay(h,now,req,found,replay)))).filter(Boolean).length;
  if(replay)try{await chrome.storage.session.set({releaseReplay:replay})}catch{}
  if(event)return {accepted,ack:accepted?event.id:null};
  const order=(a,b)=>a.created_at-b.created_at||a.id.localeCompare(b.id);
  const items=[...found.values()].sort(order),events=[];
  let size=48,shuffle=false;
  while(items.length&&events.length<256){
    if(!shuffle&&(events.length>=128||size>=380000)){
      for(let i=items.length-1;i>0;i--){
        const j=crypto.getRandomValues(new Uint32Array(1))[0]%(i+1);
        [items[i],items[j]]=[items[j],items[i]];
      }
      shuffle=true;
    }
    const item=items.pop(),cost=packed(item).length+2;
    if(size+cost<=760000){events.push(item);size+=cost}
  }
  return {events:events.sort(order),complete:!replay&&accepted===relays.length&&events.length===found.size};
}
