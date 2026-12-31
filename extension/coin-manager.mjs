import {balanceToggle} from "./portfolio.mjs";
import {formatAmount} from "./transfer.mjs";
import {receiveCard} from "./receive-card.mjs";

export const point=r=>r.txid+":"+r.vout;
export const frozen=(coin,r)=>"frozen-"+coin+"-"+point(r);

// Only persist a marker for scripts derived by this wallet. A spent output
// disappearing from the next balance response must not undo the marker.
export async function rememberUsed(account,coin,scripts){
  if(!Array.isArray(scripts)||!scripts.length)return;
  const lock="addresses-"+account.fingerprint,key=lock+"-"+coin+"-used-";
  const seen=account.keys[coin].flat().filter(a=>scripts.includes(a.script));
  if(seen.length)await navigator.locks.request(lock,()=>
    chrome.storage.local.set(Object.fromEntries(seen.map(a=>[key+a.script,true]))));
}

// The receive cursor names the displayed address. The change cursor names
// the next candidate, and the end of the branch means no change is available.
export async function scriptWindow(key,branch,counter=key){
  const markers=branch.map(a=>key+"-used-"+a.script);
  const flags=await chrome.storage.local.get([counter,...markers]);
  const current=flags[counter]??0;
  if(!Number.isInteger(current)||current<0||current>branch.length)throw Error();
  const unused=from=>{
    while(from<branch.length&&flags[markers[from]])from++;
    return from;
  };
  return {current,unused};
}

export async function changeIndex(key,branch){
  const {current,unused}=await scriptWindow(key,branch,key+"-change");
  return unused(current);
}

export async function manageCoin({coin,account,row,body,note,button,el,live,go,load,lock}){
  const pair=account.keys[coin], scope=lock+"-"+coin;
  const key=pair?scope:"xmr-index-"+account.monero.account;
  if(!live())return;
  const hero=el("div","","coin-summary"),actions=el("div","","coin-buttons");
  const nav=el("div","","coin-tabs"),content=el("div");
  const update=()=>hero.replaceChildren(row.querySelector("img").cloneNode(),el("strong",coin),balanceToggle(),
    row.querySelector(".amount").cloneNode(true),row.querySelector(".asset-details").cloneNode(true));
  update();
  body.addEventListener("balance",update);
  actions.append(button("Send",()=>go("Send")),button("Receive",()=>go("Receive"),"primary"));
  body.append(hero,actions,nav,content);
  const generate=button("New deposit address",()=>go("Receive","new"),"primary");
  if(!pair&&account.external){
    content.append(el("p","Linked Monero wallet · Account 0"),generate);
    return;
  }
  const list=pair?pair.flat():account.monero.addresses.map((address,index)=>({address,index,branch:0}));
  const labelKey=id=>scope+"-label-"+id;
  let revision=0;
  function tab(name,kind){
    nav.append(button(name,()=>show(kind)));
  }
  function edit(item,k,labels){
    const input=el("input");
    input.placeholder="Local label";input.maxLength=56;input.value=labels[k]||"";
    input.autocomplete="off";input.spellcheck=false;input.setAttribute("aria-label","Local label");
    const line=el("div","","label-edit");
    line.append(input,button("Save",async b=>{
      b.disabled=true;
      const value=input.value.trim();
      try{
        if(value)await chrome.storage.local.set({[k]:value});
        else await chrome.storage.local.remove(k);
        item.querySelector(".item-label").textContent=value;
        b.textContent="Saved";
      }catch{b.textContent="Retry"}finally{b.disabled=false}
    }));
    input.oninput=()=>line.lastChild.textContent="Save";
    item.append(line);
  }
  async function show(kind,scan=false,restore){
    const rev=++revision,valid=()=>live()&&rev===revision;
    const outputs=kind===2;
    [...nav.children].forEach((b,i)=>b.setAttribute("aria-pressed",String(i===kind)));
    note.textContent="";
    content.replaceChildren(el("p","Loading…","notice"));
    try{
      const data=outputs||scan?await load(scan):{};
      const usedKey=a=>scope+"-used-"+a.script;
      // Tab changes invalidate rendering, but not history already requested.
      if(pair&&(scan||outputs)){
        if(scan&&!Array.isArray(data.used))throw Error();
        await rememberUsed(account,coin,scan?data.used:data.rows.map(r=>r.script));
      }
      if(!valid())return;
      const candidates=outputs?data.rows.sort((a,b)=>Number(b.amount)-Number(a.amount)):list.filter(a=>a.branch===kind);
      const id=r=>outputs?point(r):r.address;
      const flags=await chrome.storage.local.get([key,scope+"-change",key+"-used",...candidates.flatMap(r=>outputs?
        [labelKey(id(r)),frozen(coin,r),"sent-"+coin+"-"+id(r)]:[labelKey(id(r)),usedKey(r)])]);
      const current=flags[key]??0;
      const used=a=>pair?flags[usedKey(a)]:(flags[key+"-used"]||[]).includes(a.index);
      const issued=kind===1?(flags[scope+"-change"]??0)-1:current;
      const rows=outputs?candidates:candidates.filter(a=>a.index<=issued||used(a)||flags[labelKey(a.address)])
        .sort((a,b)=>Number(b.index===issued)-Number(a.index===issued)||b.index-a.index);
      if(!valid())return;
      const field=el("input"),items=el("div","","coin-items"),empty=el("p","","notice");
      field.type="search";field.placeholder=outputs?"Search UTXOs or labels":"Search addresses or labels";
      field.setAttribute("aria-label",field.placeholder);field.autocomplete="off";field.spellcheck=false;
      const pager=el("div","","coin-pages"),count=el("span");
      let page=restore?.page??0;
      field.value=restore?.term??"";
      const previous=button("Previous",()=>{page--;render()});
      const next=button("Next",()=>{page++;render()});
      pager.append(previous,count,next);
      field.oninput=()=>{page=0;render()};
      empty.setAttribute("role","status");
      const clear=button("Clear search",()=>{field.value="";field.oninput();field.focus()},"quiet");
      function render(){
        const term=field.value.trim().toLowerCase();
        const matches=[...items.children].filter(item=>item.textContent.toLowerCase().includes(term));
        const size=5,total=matches.length;
        page=Math.max(0,Math.min(page,Math.ceil(total/size)-1));
        const start=page*size,end=Math.min(start+size,total),visible=new Set(matches.slice(start,end));
        for(const item of items.children)item.hidden=!visible.has(item);
        items.scrollTop=0;
        pager.hidden=total<=size;previous.disabled=!page;next.disabled=end>=total;
        count.textContent=total?(start+1)+"–"+end+" of "+total:"";
        clear.hidden=!!total||!term||!rows.length;
        empty.textContent=total?"":rows.length?"No matches.":outputs?"No unspent outputs found.":"No change addresses yet.";
      }
      for(const r of rows){
        const a=outputs?list.find(x=>x.script===r.script):r;
        if(!a||outputs&&(!/^[a-f0-9]{64}$/.test(r.txid)||!Number.isSafeInteger(r.vout)))throw Error();
        const title=(a.branch?"Change ":"Receive ")+(a.index+1);
        const item=el("details"),head=el("summary"),k=labelKey(id(r));
        const badge=el("span",a.address.slice(0,9)+"…"+a.address.slice(-7));
        head.append(el("strong",outputs?formatAmount(BigInt(r.amount))+" "+coin:
          title+(used(a)?" · Used":!kind&&current===a.index?" · Current":"")),badge,el("small",flags[k]||"","item-label"));
        if(outputs)head.firstChild.className="output-value";
        item.append(head,el("code",a.address,"receive-address"));
        if(a.path)item.append(el("small",a.path));
        items.append(item);
        if(outputs){
          const depth=r.height>0?data.height-r.height+1:0,left=r.matures-data.height;
          const reserved="sent-"+coin+"-"+id(r),freeze=frozen(coin,r);
          const reward=r.matures!==undefined;
          const floor=reward?(data.rewardFloor??data.minimum):data.minimum;
          const state=flags[reserved]?"Reserved":!depth?"Pending":left>0?
            "Immature · "+left.toLocaleString("en-US")+(left===1?" block":" blocks"):
            r.height<floor?"Before checkpoint":reward?"Mature reward":depth<6?depth+" of 6 confirmations":"Confirmed";
          if(reward){
            const delay=r.matures-r.height;
            const info=el("div","","mining-reward");
            info.append(el("strong","Mining reward"),el("span",(left>0?"Unlocks":"Matured")+" at block "+r.matures.toLocaleString("en-US")));
            if(left>0){
              const bar=el("progress");
              bar.max=delay;bar.value=delay-left;
              bar.setAttribute("aria-label","Mining reward maturity");
              info.append(bar,el("span",bar.value.toLocaleString("en-US")+" of "+delay.toLocaleString("en-US")+" blocks elapsed"));
            }
            item.append(info);
          }
          item.append(el("p",title+" · "+(reward?"Mined at block "+r.height.toLocaleString("en-US"):depth+" confirmations"),"notice"),el("code",id(r),"receive-address"));
          const controls=el("div","","coin-buttons");
          const send=button("Send from here",()=>go("Send",r),"primary");
          const toggle=button("",async b=>{
            b.disabled=true;
            try{
              await navigator.locks.request(lock,async()=>{
                if(!valid())return;
                const latest=await chrome.storage.local.get([freeze,reserved]);
                if(latest[reserved])throw Error();
                if(!!latest[freeze]===!!flags[freeze]){
                  if(flags[freeze])await chrome.storage.local.remove(freeze);
                  else await chrome.storage.local.set({[freeze]:true});
                }
                flags[freeze]=(await chrome.storage.local.get(freeze))[freeze];
                refresh();
              });
            }catch{note.textContent="Could not update this output. Refresh UTXOs."}
            finally{b.disabled=false}
          });
          function refresh(){
            badge.textContent=(flags[freeze]?"Frozen · ":"")+state;
            toggle.textContent=flags[freeze]?"Unfreeze":"Freeze";
            send.disabled=!!flags[freeze];
          }
          refresh();
          if(!flags[reserved])controls.append(toggle);
          if(!data.readonly&&(state==="Confirmed"||state==="Mature reward"&&coin!=="LTC"))controls.append(send);
          edit(item,k,flags);item.append(controls);
        }else{
          edit(item,k,flags);
          if(!kind)item.append(button("Show QR",()=>{
            const back=button("Back",()=>show(kind,false,{page,term:field.value}));
            content.replaceChildren(receiveCard(coin,a.address,title,back,button,el));
          }));
        }
      }
      content.replaceChildren();
      if(!kind){
        const remaining=list.some(a=>!a.branch&&a.index>current&&!used(a));
        generate.disabled=!remaining;
        content.append(generate);
        if(!remaining)content.append(el("p","All tracked addresses have been issued or used.","notice"));
      }
      content.append(field,items,pager,empty,clear);render();
      if(pair&&!outputs)content.append(button("Check address history",()=>show(kind,true),"quiet"));
      note.textContent=outputs?((data.readonly?"Local RPC is read only. ":coin==="LTC"?"Sends can combine non-mining outputs with 6 confirmations. ":"Sends can combine outputs with 6 confirmations, including mature rewards. ")+
        (data.pending===null?"Mempool unavailable. ":"")+"Freezes and labels apply only in this browser."):
        (pair?(data.readonly?"Node RPC shows current outputs only. ":"History uses your selected server and can link addresses. "):"Sync XMR to refresh used addresses. ")+"Labels stay in this browser.";
    }catch{if(valid()){
      if(scan){await show(kind);if(live())note.textContent="History unavailable. Showing saved addresses."}
      else content.replaceChildren(el("p","Could not load wallet data. Check Connections and try again."));
    }}
  }
  tab(pair?"Addresses":"Subaddresses",0);
  if(pair){tab("Change",1);tab("UTXOs",2)}
  await show(0);
}
