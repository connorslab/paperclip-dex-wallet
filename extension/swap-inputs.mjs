const outpoints=input=>input?(input.inputs??[input]).map(r=>r.txid+":"+r.vout):[];
export const points=q=>q.outpoints??outpoints(q.chain?.input);
// Active Monero grants pin the selected UTXOs in chain.input. Other
// grants store their outpoints directly. Reserve both before each phase.
export function reservedInputs(grants={},last){
  const used=new Set();
  const now=Date.now();
  for(const [id,grant] of Object.entries(grants))if(grant.until>now){
    const check=last?.activity?.[id],unused=check?.unused,q=grant.chain;
    if(last?.complete===true&&last.locked===false&&check?.verified===true&&unused&&
       grant.id===id&&grant.mode==="completion"&&!grant.outpoints&&q?.role==="leader"&&
       q.get==="XMR"&&q.pay===unused.pay&&q.bid===unused.bid&&q.offer===unused.offer&&
       grant.until===unused.until&&Number.isSafeInteger(unused.at)&&
       unused.at<=now&&now-unused.at<300000&&same(points(grant),unused.points))continue;
    for(const id of points(grant))used.add(id);
  }
  return used;
}
export async function currentReservations(){
  const {lockGrants,lastSwapCheck}=await chrome.storage.session.get(["lockGrants","lastSwapCheck"]);
  return reservedInputs(lockGrants,lastSwapCheck);
}
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);

// Between review and the durable grant, two popups may have selected the
// same input. Refuse a competing decision before either journal or relay
// is touched. Disjoint Smart Buy legs continue in parallel.
export async function withFundingInputs(quote,submit){
  const ids=points(quote);
  if(!ids.length)return submit();
  if(ids.length>32||new Set(ids).size!==ids.length)throw Error("inputs");
  async function take(i){
    if(i===ids.length){
      const used=await currentReservations();
      if(ids.some(id=>used.has(id)))throw Error("reserved");
      return submit();
    }
    return navigator.locks.request("paperclip-input-"+ids[i],{ifAvailable:true},lock=>{
      if(!lock)throw Error("reserved");
      return take(i+1);
    });
  }
  return take(0);
}
