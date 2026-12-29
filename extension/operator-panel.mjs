import {refundWarning,refundPrivacy} from "./refund-warning.mjs";
import {sessionRaw,unlocked} from "./vault.mjs";
import {canPoll,refundDue,pollSwap,withSwapLock,peerStages,settlementStages} from "./operator-poll.mjs";
import {feePreview} from "./operator-fees.mjs";
import {refundNotice,renderProgress,progress,automation,inactiveBid,missedFunding,confirmationTarget,confirmationReader,previewLock,previewCandidate} from "./operator-progress.mjs";
import {armed,fundedUtxo,privateEvm,resumeDrafts,deliver,refreshPeer,checkPayerBalance} from "./operator-peer.mjs";
import {prepare,monitor,authorize,signedReview,reviewRetry,arcRelease,discardUnsignedAttempt} from "./operator-settle.mjs";
const amount=x=>(BigInt(x)/100000000n)+"."+String(BigInt(x)%100000000n).padStart(8,"0");
const stamp=x=>new Date(x*1000).toLocaleString();
const short=s=>s.slice(0,8)+"…"+s.slice(-8);
const label=asset=>asset==="USDC"?"USDC (Arc)":asset;
const pair=r=>label(r.pay)+" → "+label(r.asset);
const compact=(x,coin,digits=coin==="XMR"?12:8)=>{
  const value=BigInt(x).toString().padStart(digits+1,"0");
  return (value.slice(0,-digits)+"."+value.slice(-digits)).replace(/\.?0+$/,"");
};
// BasicSwap bid IDs begin with the big-endian send time. The remaining
// bytes give a stable order within one second, even after a journal refresh.
const newestFirst=rows=>rows.sort((a,b)=>a.bid===b.bid?0:a.bid>b.bid?-1:1);
const changed=(a,b)=>a.offer!==b.offer||a.revision!==b.revision||a.autoUntil!==b.autoUntil||a.autoPaused!==b.autoPaused||a.resumePending!==b.resumePending||!!a.emptyReturnUntil!==!!b.emptyReturnUntil;
export function panel(slot,account,record,visible,{el,button},directView){
  const box=el("details"),body=el("section"),status=el("p","","notice");
  status.role="status";
  body.className="approval-panel";
  box.className="swap-activity";
  box.append(el("summary","Swap activity"),body);
  const controls=el("div","","actions");
  box.append(controls,status);
  slot.append(box);
  let generation=0,actionId=0,busy=false,timer,currentOffer,deadlineTimer,draftWatch;
  const showing=()=>box.isConnected&&box.open&&!box.closest("[hidden]")&&!document.hidden&&visible();
  function icons(row){
    const group=el("span","","swap-icons");
    for(const asset of [row.pay,row.asset]){
      if(!["BTC","XBT","LTC","XMR","USDC","ETH"].includes(asset))continue;
      const icon=el("img");icon.src=asset+".png";icon.alt="";group.append(icon);
    }
    return group;
  }
  function clear(){
    generation++;
    draftWatch?.abort();
    clearTimeout(timer);
    clearTimeout(deadlineTimer);
    body.replaceChildren();
    controls.replaceChildren();
    status.textContent="";
  }
  function act(label,fn,parent=controls){
    const gen=generation,offer=currentOffer;
    const live=()=>generation===gen&&showing();
    const btn=button(label,async e=>{
      if(!e.isTrusted||!live()||busy||btn.disabled)return;
      let raw;
      const warn=e=>{e.preventDefault();e.returnValue=true};
      try{
        actionId++;
        busy=true;btn.disabled=true;
        window.addEventListener("beforeunload",warn);
        const perform=async()=>{
          if(!live())return;
          status.textContent="Checking local records…";
          raw=await sessionRaw(record,true);
          if(live())await fn(raw,live);
          return true;
        };
        if(!offer)await perform();
        else if(!await withSwapLock(offer,perform)&&live())
          status.textContent="Another swap check is in progress. Try again shortly.";
      }catch{
        if(live()){
          if(!raw){
            status.textContent="Session unavailable. Unlock your wallet again.";
          }else{
            // A local check can fail before any relay handoff. Consult the
            // authenticated journal instead of implying every error was a send.
            const [saved]=offer?await resumeDrafts(raw,offer).catch(()=>[]):[];
            if(!live())return;
            if(saved&&saved.offer===offer){
              detail(saved,reset);
              status.textContent=saved.stage==="draft"&&!saved.route?
                "No bid was queued. Rechecking your saved draft. Do not send another deposit.":
                saved.receipt==="Delivery uncertain"?
                  "The bid is saved. Waiting for relay confirmation. Do not submit a second bid.":
                  "Reopened the saved swap. Check its latest status before retrying.";
              return;
            }
            if(directView){
              clear();
              controls.append(button("Reopen saved swap",()=>location.reload()));
            }else reset();
            status.textContent="Could not confirm this action. Check the saved swap before retrying. Delivery may be uncertain.";
          }
        }
      }finally{
        window.removeEventListener("beforeunload",warn);
        raw?.fill(0);busy=false;btn.disabled=false;
      }
    });
    parent.append(btn);
    return btn;
  }
  async function saveLockBackup(raw,row,live){
    status.textContent="Saving and verifying the encrypted backup…";
    try{
      const {backup}=await import("./operator-auto.mjs");
      const {operatorSession,verifyFundingBackup,verifyEscrowBackup}=await import("./recovery.mjs");
      const swap=await operatorSession(raw,row.offer);
      if(!live())return;
      if(swap.revision!==row.revision)throw Error();
      const file=await backup(raw);
      const verify=row.stage==="escrow review"?verifyEscrowBackup:verifyFundingBackup;
      await verify(raw,file,swap);
      if(live())return file;
    }catch{
      if(live()){
        status.textContent="Couldn’t verify the encrypted backup. Nothing sent in this step. Check browser storage and free space, then reopen the swap.";
        status.scrollIntoView({block:"nearest"});
      }
    }
  }
  // Only the activity list may be partial. Never use these rows for
  // funding, approval restoration or any decision about available funds.
  async function history(raw){
    const data=await liveHistory(raw);
    try {
      const {previousSwaps}=await import("./migration-history.mjs");
      const previous=await previousSwaps(raw);
      if(previous.length)data.rows=newestFirst([...data.rows,...previous]);
    }catch{data.partial=true}
    return data;
  }
  async function liveHistory(raw){
    try{return {rows:newestFirst(await resumeDrafts(raw)),partial:false}}
    catch{
      const {operatorOffers}=await import("./recovery.mjs");
      const rows=[];
      let partial=false;
      for(const id of await operatorOffers(raw,()=>{partial=true})){
        try{
          if(!id)throw Error("Missing offer");
          const [row]=await resumeDrafts(raw,id);
          if(row?.offer!==id)throw Error("Wrong offer");
          rows.push(row);
        }catch{partial=true}
      }
      return {rows:newestFirst(rows),partial};
    }
  }
  function reset(){
    clear();
    currentOffer=undefined;
    body.append(el("p","View your encrypted swap history to check both locks, follow a payment or review recovery."));
    if(!armed)body.append(el("p",privateEvm?"Review the amounts and fee limits once per swap. Your wallet can then sign and settle automatically.":fundedUtxo?"BTC, XBT and LTC swaps require a compatible maker. Each bid, signature and broadcast needs your approval.":"Review only · Bids and swap payments are off.","approval-warning"));
    act("View saved swaps",async(raw,live)=>{
      const {rows,partial}=await history(raw);
      if(!live())return;
      records(rows,"All",partial);
    });
  }
  function records(rows,filter="All",partial=false,query=""){
    clear();
    currentOffer=undefined;
    if(partial){
      const warning=el("p","Some swaps couldn’t be verified. Keep this wallet and its backups. Check again before sending funds.","approval-warning");
      warning.setAttribute("role","alert");
      body.append(warning);
    }
    if(!rows.length&&!partial){
      const empty=el("div","","swap-start");
      empty.append(el("strong","No swaps yet"),el("p","Choose an offer on the DEX. Open it in this wallet to review the amount and fees."));
      body.append(empty);
      return;
    }
    const tabs=el("div","","coin-tabs"),list=el("div","","swap-records");
    tabs.setAttribute("role","group");
    tabs.setAttribute("aria-label","Filter swaps");
    list.setAttribute("aria-live","polite");
    const lookup=el("div","","swap-lookup"),search=el("input");
    search.type="search";
    search.placeholder="Search by coin, bid or offer ID";
    search.setAttribute("aria-label",search.placeholder);
    search.autocomplete="off";
    search.spellcheck=false;
    search.value=query;
    const reset=button("Clear",()=>{search.value="";show(filter);search.focus()},"quiet");
    lookup.append(search,reset);
    search.oninput=()=>show(filter);
    const show=name=>{
      const term=search.value.trim().toLowerCase();
      reset.hidden=!search.value;
      filter=name;
      list.replaceChildren();
      for(const tab of tabs.children)tab.setAttribute("aria-pressed",String(tab.textContent===name));
      for(const row of rows){
        if(term&&![pair(row),row.bid,row.offer].some(value=>value.toLowerCase().includes(term)))continue;
        const state=progress(row);
        const mode=automation(row);
        const ended=inactiveBid(row);
        const category=row.archived?"Finished":ended?"Finished":mode?"Active":row.stage==="draft"?"Drafts":state.complete?"Finished":"Active";
        if(name!=="All"&&category!==name)continue;
        const select=button("",e=>{
          if(e.isTrusted&&showing()&&!busy)detail(row,latest=>{
            if(row.archived)return records(rows,name,partial,search.value);
            records(rows.map(item=>!item.archived&&item.offer===latest.offer?latest:item),name,partial,search.value);
          });
        },"swap-record");
        const debit=compact(row.send,row.pay)+" "+row.pay;
        const title=row.archived?"Archived · "+(ended||row.stage):ended||(mode==="active"?"Auto · ":mode==="paused"?"Paused · ":"")+state.title;
        const ref=el("span","","swap-ref"),bid="Bid …"+row.bid.slice(-8);
        const sent=parseInt(row.bid.slice(0,16),16)*1000;
        const when=sent>0&&sent<=Date.now()+3600000?new Date(sent).toLocaleString(undefined,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"}):"";
        ref.append(el("span",when),el("span",bid));
        select.setAttribute("aria-label",[pair(row),row.stage,debit,title,when,bid,short(row.offer)].join(" · "));
        const closed=state.complete&&state.names.length===1;
        select.dataset.tone=ended?"draft":state.warning?"warning":closed?"draft":state.complete?"done":category==="Drafts"?"draft":"active";
        const meter=el("span","","swap-meter");
        meter.setAttribute("aria-hidden","true");
        state.names.forEach((_,i)=>meter.append(el("i","",i<=state.index?"lit":"")));
        select.append(icons(row),el("strong",pair(row)),el("span",debit,"swap-debit"),
          el("small",title),meter,el("span","","record-arrow"),ref);
        list.append(select);
      }
      if(!list.childElementCount){
        const empty=el("div","","swap-empty");
        empty.append(el("p",term?"No matching swaps.":partial?"No verified swaps in this view. Retrying…":name==="Drafts"?"No saved drafts.":name==="Active"?"No active swaps.":"No finished swaps."));
        if(name!=="All"&&rows.length)empty.append(button("Show all swaps",()=>{show("All");tabs.firstChild.focus()},"quiet"));
        list.append(empty);
      }
    };
    for(const name of ["All","Active","Drafts","Finished"])tabs.append(button(name,()=>show(name)));
    body.append(tabs);
    if(rows.length>=5||query)body.append(lookup);
    body.append(list);show(filter);
    let endedCount=rows.filter(r=>inactiveBid(r)).length;
    const gen=generation;
    async function syncList(){
      let raw;
      try{
        if(gen!==generation||busy||!showing()||!await unlocked(record))return;
        raw=await sessionRaw(record);
        const {rows:latest,partial:incomplete}=await history(raw);
        if(gen!==generation||busy||!showing()||!await unlocked(record)||gen!==generation)return;
        if(incomplete!==partial)return records(latest,filter,incomplete,search.value);
        const inactive=latest.filter(r=>inactiveBid(r)).length;
        if(inactive!==endedCount||latest.length!==rows.length||latest.some((r,i)=>changed(r,rows[i]))){
          endedCount=inactive;
          rows=latest;
          show(filter);
        }
      }catch{}finally{
        raw?.fill(0);
        if(gen===generation&&box.isConnected&&box.open)timer=setTimeout(syncList,15000);
      }
    }
    timer=setTimeout(syncList,15000);
  }
  // Draft checks are read-only. Never refresh the unlock timeout, start a
  // wallet prompt or race a manual action with an old funding observation.
  function watchDraft(read,delay=10000){
    draftWatch?.abort();
    const {signal}=draftWatch=new AbortController();
    let running=false,next,retryAt=0,countdown;
    function stopCountdown(){
      clearInterval(countdown);
      status.querySelector(".quote-retry")?.remove();
    }
    function defer(ms){
      stopCountdown();
      retryAt=Date.now()+ms;
      const hint=el("span","","quote-retry");
      hint.role="timer";
      hint.setAttribute("aria-live","off");
      status.append(hint);
      function update(){
        if(signal.aborted||!hint.isConnected)return stopCountdown();
        const left=Math.ceil((retryAt-Date.now())/1000);
        hint.textContent=left>0?"Retrying once in "+left+(left===1?" second":" seconds"):"Ready to recheck";
      }
      countdown=setInterval(update,1000);
      update();
    }
    const live=()=>!signal.aborted&&showing()&&!busy;
    const wake=()=>{if(!running&&live())schedule(150)};
    function schedule(ms){
      clearTimeout(next);
      next=setTimeout(tick,Math.max(ms,retryAt-Date.now()));
    }
    async function tick(){
      stopCountdown();
      let raw;
      running=true;
      const id=actionId;
      const current=()=>live()&&id===actionId;
      try{
        if(!current()||!await unlocked(record)||!current())return;
        if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})){
          if(current())status.textContent="Allow browser storage to check funding.";
          return;
        }
        if(!current())return;
        raw=await sessionRaw(record);
        if(current())await read(raw,current,defer);
      }catch{
        if(current())status.textContent="Could not verify funding. Retrying automatically.";
      }finally{
        raw?.fill(0);
        running=false;
        if(!signal.aborted){
          if(box.isConnected&&box.open)schedule(10000);
          else draftWatch.abort();
        }
      }
    }
    signal.addEventListener("abort",()=>{clearTimeout(next);stopCountdown()},{once:true});
    window.addEventListener("focus",wake,{signal});
    document.addEventListener("visibilitychange",wake,{signal});
    schedule(delay);
  }
  function watch(row,returnToList,lastCheck,card){
    const gen=generation;
    const note=el("small",lastCheck||(row.autoUntil?"Monitoring in background":"Automatic checks on"),"swap-refresh");
    body.append(note);
    const live=()=>gen===generation&&!busy&&showing()&&
      !body.querySelector(".approval-check, input:focus, :scope details[open] input")&&
      !Array.from(body.querySelectorAll("input")).some(input=>input.value||input.files?.length);
    let readCount=card&&confirmationReader(card,row,live),looking=false;
    // Display a matching candidate before release is possible. Never
    // write this candidate into the journal or pass it to the signing path.
    const preview=privateEvm&&row.stage==="owner locked"&&["ETH","USDC"].includes(row.pay)&&
      (row.asset==="XBT"?row.anchored:["BTC","LTC"].includes(row.asset))&&
      !row.funding&&row.approvals&&row.noticeStatus;
    async function refreshCount(){
      if(looking||!live())return;
      if(readCount)return readCount();
      if(!preview)return;
      let raw;
      looking=true;
      try{
        if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]}))return;
        const {operatorSession}=await import("./recovery.mjs");
        raw=await sessionRaw(record);
        const s=await operatorSession(raw,row.offer);
        raw.fill(0);
        if(!live()||s.revision!==row.revision||s.stage!==row.stage||s.messages[1].id!==row.bid)return;
        if(s.historyOnly||s.funding||s.approved.get!==row.asset||s.approved.pay!==row.pay||s.approved.receive!==row.receive)return;
        const native=msg=>globalThis.paperclip.dispatch(msg);
        let observed,view;
        if(row.asset==="XBT"){
          const {scanRequest}=await import("./operator-evm-owner.mjs");
          const request=scanRequest(s);
          if(!live())return;
          observed=await native({...request,type:"xbt-lock-preview"});
          view=previewLock(row,request.script,observed);
        }else{
          const {findPayerOutput}=await import("./operator-evm-flow.mjs");
          const point=await findPayerOutput(s,{native,live});
          if(!live())return;
          observed=await native({type:"swap-confirmations",coin:row.asset,txid:point.txid,index:point.index});
          view=previewCandidate(row,point,observed);
        }
        if(!view||!live()||!await unlocked(record)||!live()||!card.isConnected)return;
        const next=renderProgress(view,{el,button});
        next.querySelector(".swap-menu").open=card.querySelector(".swap-menu").open;
        card.replaceWith(next);
        card=next;
        readCount=confirmationReader(card,view,live);
        await readCount?.(observed);
      }catch{
        // No matching output yet or no trusted observation. Retry next tick.
      }finally{raw?.fill(0);looking=false}
    }
    if(readCount||preview)Promise.resolve(unlocked(record)).then(ok=>ok&&refreshCount()).catch(()=>{});
    async function tick(){
      let raw;
      try{
        if(!live())return;
        if(!await unlocked(record)){
          if(live())note.textContent="Unlock your wallet to refresh.";
          return;
        }
        if(!live())return;
        refreshCount?.();
        if(row.autoUntil||row.autoPaused||row.resumePending||refundDue(row)&&!canPoll(row)){
          // The alarm worker owns this approval even when the popup closes.
          // Read its journal here instead of racing it with a second request.
          raw=await sessionRaw(record);
          const [latest]=await resumeDrafts(raw,row.offer);
          if(!latest||!live()||!await unlocked(record)||!live())return;
          const {lastSwapCheck}=await chrome.storage.session.get("lastSwapCheck");
          if(!live())return;
          const result=lastSwapCheck?.activity?.[row.autoId??row.pausedGrant?.id];
          const stamp=result?"Last check "+new Date(result.at).toLocaleTimeString():"Monitoring in background";
          if(changed(latest,row)||automation(latest)!==automation(row))
            return detail(latest,returnToList,stamp);
          note.textContent=stamp+(!result?"":Date.now()-result.at>120000?
            " · Check background connection":result.verified?"":" · Waiting for verification");
          return;
        }
        // The resume preview already rechecks this lock. Keep the swap mutex
        // available for approval while that verified quote is on screen.
        if(controls.querySelector(".resume-settlement:enabled"))return;
        if(!canPoll(row))return;
        if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})){
          if(live())note.textContent="Automatic checks need browser storage.";
          return;
        }
        if(!live())return;
        raw=await sessionRaw(record);
        if(!live())return;
        const result=await pollSwap(raw,row,live);
        if(!result||!live()||!await unlocked(record)||!live())return;
        const {row:latest,checked,replyAvailable}=result;
        const stamp="Last check "+new Date().toLocaleTimeString();
        if(changed(latest,row)){
          detail(latest,returnToList,stamp);
        }else{
          note.textContent=stamp+(replyAvailable?" · Maker reply found. Select Check public relays to review.":
            checked?"":" · Waiting for verification");
        }
      }catch{
        if(live())note.textContent="Could not refresh. Will retry.";
      }finally{
        raw?.fill(0);
        if(gen===generation&&box.isConnected&&box.open)timer=setTimeout(tick,15000);
      }
    }
    timer=setTimeout(tick,lastCheck?15000:5000);
  }
  function detail(row,returnToList=reset,lastCheck,overview=false,diagnostics=false){
    clear();
    currentOffer=row.offer;
    if(directView&&!lastCheck)window.scrollTo(0,0);
    const {offer,stage,route}=row;
    const mode=automation(row);
    const payingEvm=["ETH","USDC"].includes(row.pay);
    const evmAsset=payingEvm?row.pay:row.asset;
    const enabled=armed||fundedUtxo&&row.approvals===true;
    const field=(name,value,parent=body)=>parent.append(el("span",name,"approval-caption"),el("code",value,"receive-address"));
    const line=(name,value)=>{
      const item=el("div",name,"approval-line");
      if(name==="Total debit")item.classList.add("total");
      item.append(el("b",value));body.append(item);
    };
    const back=button(directView?"‹ Wallet":"‹ Swaps",e=>{
      if(!e.isTrusted||busy)return;
      if(directView){clear();directView.leave()}
      else returnToList(row);
    },"swap-back");
    back.setAttribute("aria-label",directView?"Back to wallet":"Back to records");
    const header=el("div","","swap-heading");
    header.append(icons(row),el("h3",pair(row)),back);
    if(row.archived){
      const refs=el("details","","swap-menu");
      refs.append(el("summary","Offer and bid"),el("span","Offer ID","approval-caption"),el("code",row.offer,"receive-address"),
        el("span","Bid ID","approval-caption"),el("code",row.bid,"receive-address"));
      body.append(header,el("p","Archived swap · View only","swap-refresh"),renderProgress(row,{el,button}));
      line("Pay amount",compact(row.send,row.pay)+" "+label(row.pay));
      line("Receive before fees",compact(row.receive,row.asset)+" "+label(row.asset));
      body.append(refs);
      return;
    }
    if(row.monero){
      body.append(header);
      const watchProgress=card=>{if(row.autoUntil||refundDue(row))watch(row,returnToList,lastCheck,card)};
      const gen=generation;
      import("./operator-xmr-panel.mjs").then(({renderMonero})=>{
        if(gen===generation)renderMonero({row,account,body,controls,status,run,act,el,field,button,watchDraft,watchProgress,detail,returnToList,enabled});
      }).catch(()=>{if(gen===generation)status.textContent="Unable to load Monero settlement."});
      return;
    }
    const card=renderProgress(row,{el,button});
    body.append(header,card);
    if(mode||row.resumePending||refundDue(row)||confirmationTarget(row)||!row.historyOnly&&canPoll(row))watch(row,returnToList,lastCheck,card);
    else if(!mode&&lastCheck)body.append(el("small",lastCheck,"swap-refresh"));
    function exchange(lockAmount){
      const card=el("div","","swap-values");
      function leg(caption,quantity,asset){
        const leg=el("div","","token-leg"),token=el("span","","token-label");
        const icon=el("img");icon.src=asset+".png";icon.alt="";
        token.append(icon,label(asset));
        leg.append(el("small",caption),el("strong",compact(quantity,asset)),token);
        card.append(leg);
      }
      leg(lockAmount?"Lock amount":"You pay",lockAmount??row.send,row.pay);
      leg("Receive before fees",row.receive,row.asset);
      return card;
    }
    if(row.historyOnly){
      line("Pay amount",compact(row.send,row.pay)+" "+label(row.pay));
      line("Receive before fees",compact(row.receive,row.asset)+" "+label(row.asset));
    }else if(!row.makerRefund)body.append(exchange());
    const identifiers=el("details","","swap-menu");
    identifiers.append(el("summary","Offer and account"),el("span","Offer ID","approval-caption"),el("code",offer,"receive-address"));
    if(row.bid)identifiers.append(el("span","Bid ID","approval-caption"),el("code",row.bid,"receive-address"));
    if(row.settlementAccount){
      field("Settlement account",row.settlementAccount.address,identifiers);
      field(payingEvm?"External funding account":"Payout address",row.settlementAccount.external,identifiers);
    }else identifiers.append(el("span",["ETH","USDC"].includes(row.pay)?"EVM paying account":["ETH","USDC"].includes(row.asset)?"EVM receiving account":row.asset+" witness program","approval-caption"),el("code",row.destination,"receive-address"));
    if(!row.makerRefund){
      const fee=feePreview(row.pay,row.send);
      const network=fee.chain===5042?" on Arc":fee.chain===1?" on Ethereum":"";
      field("2% fee estimate · "+compact(fee.amount,row.pay)+" "+row.pay+network,fee.address,identifiers);
      identifiers.append(el("small","For verification only. Never send a separate payment."));
    }
    body.append(identifiers);
    if(row.receipt)identifiers.append(el("p",row.receipt));
    if(row.historyOnly){
      body.append(el("p","View only. This backup may omit later activity. Verify both chains and the latest swap records before taking any action. Do not resend a payment.","approval-warning"));
      return;
    }
    if(row.makerRefund&&stage==="recovered")return;
    function fundingTime(){
      if(!Number.isSafeInteger(row.sendBy)||!["lock evidence","funding signed","funding submitted"].includes(stage))return;
      const cutoff=stamp(row.sendBy);
      if(missedFunding(row)){
        const note=stage==="funding submitted"?"Keep checking the original transaction. Do not rebroadcast.":
          "Too little time remains for "+row.pay+" confirmations. Do not send this lock. Keep the record for settlement checks.";
        body.append(el("p",row.pay+" funding closed at "+cutoff+". "+note,"approval-warning"));
        return;
      }
      if(stage!=="funding submitted")body.append(el("small","Send "+row.pay+" before "+cutoff+" · Includes confirmation time.","swap-costs"));
      const gen=generation;
      deadlineTimer=setTimeout(function expire(){
        if(gen!==generation||!showing())return;
        if(busy||!missedFunding(row)){deadlineTimer=setTimeout(expire,500);return}
        detail(row,returnToList);
      },Math.min(2147483647,row.sendBy*1000-Date.now()+1));
    }
    fundingTime();
    function terms(scope){
      scope.append(el("p","Paperclip checks, signs and sends locks, claims and refunds automatically for this swap only.","swap-consent"));
      if(row.settlementAccount){
        const escrow=el("details","","swap-menu");
        escrow.append(el("summary","How escrow settles"),el("p",payingEvm?
          "The wallet locks and releases escrow, collects "+row.asset+" in your DEX wallet, pays the 2% fee and returns unused "+row.pay+" to the selected external address.":
          "The wallet claims the escrow and sends your "+row.asset+" payout after gas to the selected external address."));
        escrow.querySelector("summary").append(el("small",short(row.settlementAccount.external)));
        scope.append(escrow);
        field("External address · "+(evmAsset==="ETH"?"Ethereum":"Arc"),row.settlementAccount.external,escrow);
      }
      scope.append(el("small","Public relays see the timing of encrypted bids and replies."));
      scope.append(el("p","Keep the browser open and unlocked. Losing this profile or missing a recovery deadline can cost you funds. Imported backups are view only.","swap-session"));
    }
    if(stage==="awaiting maker"&&inactiveBid(row)==="Bid expired")return;
    if(row.resumePending&&!diagnostics){
      const notice=el("section","","swap-live");
      notice.append(el("strong","Restoring your approval"),el("p","Checking this swap’s saved limits before resuming."));
      identifiers.before(notice);
      return;
    }
    if(mode==="active"){
      const scope=el("section","","swap-active");
      const explain=el("details","","swap-menu");
      explain.append(el("summary","Approval details"));
      const termsBox=el("div","","lock-scope");
      terms(termsBox);
      termsBox.append(el("small","Safety deadline · "+new Date(row.autoUntil).toLocaleString()));
      explain.append(termsBox);
      const notice=el("div","","swap-live");
      const next={
        "awaiting maker":"Paperclip will verify the maker’s reply before continuing.",
        "refund reply":"Preparing the refund transaction before locking your funds.",
        "awaiting claim":"Waiting for the maker’s signed claim details.",
        "awaiting escrow":"Waiting for the maker to lock escrow.",
        "owner locked":"Checking the maker’s "+row.asset+" lock before release.",
        "owner released":"Watching for the maker’s claim so "+row.asset+" can be collected.",
        "lock evidence":"Checking the maker’s lock, remaining time and "+row.pay+" fees. The wallet retries automatically.",
        "funding submitted":"Watching for six confirmations on "+row.pay+".",
        "funding signed":"The original lock is signed. Retrying backup and network checks before submission.",
        "awaiting release":"Waiting for the maker to release the lock.",
        "awaiting escrow release":"Watching for escrow release and the gas needed to claim.",
        "claim submitted":"Checking the payout on "+label(row.asset)+".",
        "timeout waiting":"Watching the refund deadline on "+label(row.asset)+"."
      }[stage];
      notice.append(el("strong","Automatic settlement on"),
        el("p",next||"The wallet checks both networks before each step."),
        el("small","You can close this popup. Leave the browser open and wallet unlocked."));
      const cutoff=refundNotice(row);
      if(cutoff)notice.append(el("p",cutoff,"approval-warning"));
      else if(stage==="owner locked"&&["BTC","LTC"].includes(row.asset))
        notice.append(el("p","Early refund unavailable. Monitor the maker's lock through settlement.","approval-warning"));
      scope.append(notice,explain);
      identifiers.before(scope);
      return;
    }

    if(row.disclosed)body.append(el("p","The claim secret was shared. Check settlement before retrying.","approval-warning"));
    function run(label,fn){return act(label,async(raw,live)=>{
      if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})){
        status.textContent="Allow browser storage for network checks, then review this step again.";
        const allow=button("Allow storage",async e=>{
          if(!e.isTrusted||!live())return;
          if(await chrome.permissions.request({permissions:["unlimitedStorage"]})&&live())detail(row,returnToList);
        });
        controls.prepend(allow);
        return;
      }
      status.textContent="Checking…";
      const result=await fn(raw,live);
      if(!live())return;
      const [latest]=await resumeDrafts(raw,offer);
      if(!latest||latest.offer!==offer)throw Error();
      if(live()){detail(latest,returnToList);status.textContent=result;status.scrollIntoView({block:"nearest"})}
    })}
    function approve(label,fn){
      if(!enabled){
        body.append(el("p","Review only · Swap approvals are off.","approval-warning"));
        return;
      }
      const check=el("input"),line=el("label",label==="Approve public bid"?
        "I agree to the amounts and 2% fee. Send this bid only.":"I reviewed this exact request.");
      check.type="checkbox";
      line.className="approval-check";
      line.prepend(check);
      const expires=Date.now()+60000;
      const btn=run(label,(raw,live)=>{
        const valid=()=>live()&&check.checked&&Date.now()<expires;
        if(!valid())throw Error();
        return fn(raw,valid,expires);
      });
      btn.disabled=true;
      check.onchange=e=>{btn.disabled=!e.isTrusted||!check.checked||Date.now()>=expires};
      body.append(line);
      setTimeout(()=>{
        if(!btn.isConnected||busy)return;
        btn.disabled=check.disabled=true;
        status.textContent="Approval expired. Review it again to continue.";
        controls.prepend(button("Review again",e=>{if(e.isTrusted&&!busy&&visible())detail(row,returnToList)}));
      },60000);
    }
    function reviewSwap(parent,checkFunding){
      if(row.settlementAccount&&payingEvm&&["BTC","LTC"].includes(row.asset)){
        parent.append(el("p",refundWarning(row.asset),"approval-warning"),el("p",refundPrivacy(row.asset),"settle-note"));
      }else if(row.settlementAccount&&[row.pay,row.asset].includes("LTC"))
        parent.append(el("p","Litecoin checks share the transaction ID and script hash with two public services. Both must agree.","approval-warning"));
      // The bid has no lock transactions yet. Keep the pair and actual
      // amounts in view and reserve the timeline for submitted bids.
      if(parent===body){
        card.remove();
        const heading=header.querySelector("h3");
        heading.textContent="Review swap";
        if(overview){
          heading.tabIndex=-1;
          heading.focus({preventScroll:true});
        }
        parent.append(identifiers);
      }
      let attempts=0;
      const buttonQuote=act("Review total",async(raw,live)=>{
        if(!checkFunding)draftWatch?.abort();
        checking(true);
        try{await loadQuote(raw,live)}finally{checking(false)}
      });
      function checking(on){
        buttonQuote.disabled=on;
        buttonQuote.setAttribute("aria-busy",String(on));
        buttonQuote.textContent=on?"Checking funds and fees…":"Review total";
      }
      // The popup's initial check already requested this read. No synthetic
      // clicks, and never start a Litecoin lookup before its privacy notice.
      if((checkFunding||generation===1&&directView?.review)&&stage==="draft"&&![row.pay,row.asset].includes("LTC")){
        watchDraft(async(raw,live,defer)=>{
          if(Date.now()>=row.expires*1000)return detail(row,returnToList);
          checking(true);
          try{
            if(checkFunding&&await checkFunding(raw,live))return;
            if(live()){
              const retry=await loadQuote(raw,live);
              // A one-time preview is not a deposit monitor. Keep failures
              // visible and let the user retry without a competing timer.
              if(live()&&!checkFunding){
                if(retry&&++attempts<2&&Date.now()+retry<row.expires*1000){
                  defer(retry);
                }else draftWatch.abort();
              }
            }
          }finally{
            checking(false);
          }
        },0);
      }
      async function loadQuote(raw,live){
        if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})){
          if(live())status.textContent="Allow browser storage first.";return;
        }
        if(!live())return;
        if(Date.now()>=row.expires*1000)return detail(row,returnToList);
        let phase="draft",done=false,timeout;
        const progress=(step,index,count)=>{
          if(done||!live()||Date.now()>=row.expires*1000)throw Error();
          phase=step;
          const labels={draft:"Checking saved bid",scan:"Checking "+row.pay+" funds",
            select:"Selecting spendable "+row.pay,proof:"Verifying inputs and network fees",gas:"Checking gas and settlement funds"};
          const detail=count>1?" · "+index+" of "+count:"";
          if(buttonQuote.getAttribute("aria-busy")==="true"&&buttonQuote.isConnected){
            buttonQuote.textContent=(step==="proof"?"Verifying inputs and fees":labels[step])+detail+"…";
            status.textContent="";
          }else status.textContent=labels[step]+detail+"…";
        };
        const scope=el("section","","lock-scope swap-terms");
        const heading=header.querySelector("h3");
        const costs=el("div","","swap-limits");
        const cost=(title,n,asset,digits)=>{
          const item=el("div",title,"approval-line");
          item.append(el("b",compact(n,asset,digits)+" "+label(asset)));
          costs.append(item);
        };
        let quote,expires;
        try{
          // Only race the read-only preview. Approval still does its own
          // fresh checks and must never be timed out or retried here.
          progress("draft");
          const limit=Math.min(50000,row.expires*1000-Date.now());
          quote=await Promise.race([
            import("./operator-auto.mjs").then(({lockQuote})=>{
              progress("draft");
              return lockQuote(raw,row,account,undefined,progress);
            }),
            new Promise((_,reject)=>{timeout=setTimeout(()=>reject(Error()),limit)})
          ]);
          expires=Math.min(quote.until,row.expires*1000);
          if(!Number.isSafeInteger(expires)||expires<=Date.now())throw Error();
          // Offer amounts use eight decimals even on EVM. Only the paying
          // side of an EVM quote and the per-transaction gas cap use wei.
          const digits=payingEvm?18:8;

          if(quote.outpoints?.length>1){
            const count=el("div","Funding inputs","approval-line");
            count.append(el("b",String(quote.outpoints.length)));
            costs.append(count);
          }
          cost("Coordination fee · 2%",quote.charge,row.pay,digits);
          cost(payingEvm?"Gas included in debit":"Max lock or recovery fee",quote.networkFee,row.pay,digits);
          if(!["ETH","USDC"].includes(row.asset))cost("Payout fee limit",quote.payoutLimit,row.asset);
          if(row.settlementAccount)cost("Gas limit per transaction",quote.gasLimit,evmAsset,18);
          cost("Maximum debit",quote.total,row.pay,digits);
        }catch(error){
          if(!live())return;
          if(Date.now()>=row.expires*1000)return detail(row,returnToList);
          const insufficient=error?.code==="NO_SPENDABLE_INPUTS";
          const reason=insufficient?"Not enough spendable "+row.pay+" including fees. Use unfrozen, unreserved funds with six confirmations.":
            phase==="scan"?"Couldn’t check "+row.pay+" funds. Check your wallet connection.":
            phase==="proof"&&row.pay==="XBT"?"Couldn’t verify the selected XBT funds and fee rate. Check the XBT connection.":
            phase==="proof"?"Couldn’t verify the inputs and network fees. Check "+row.pay+" and "+row.asset+" connections.":
            phase==="gas"?"Check the finalized settlement balance, gas and network connection.":
            "Couldn’t verify this draft. Reopen the saved swap.";
          status.textContent="No bid sent. "+reason;
          // Either chain's proof service may be in its 45-second cooldown.
          // Wait it out before using the only automatic retry.
          return insufficient?0:phase==="proof"?45000:phase==="scan"?10000:0;
        }finally{done=true;clearTimeout(timeout)}
        if(!live())return;
        clear();
        heading.tabIndex=-1;
        heading.textContent="Final review";
        scope.append(exchange(),costs);
        terms(scope);
        const deadline=el("small","Quote expires at "+new Date(expires).toLocaleTimeString(),"quote-deadline");
        body.append(header,scope,identifiers,deadline);
        heading.focus({preventScroll:true});
        header.scrollIntoView({block:"start"});
        const send=run("Approve swap",async(key,live)=>{
          const valid=()=>live()&&Date.now()<expires;
          const {approveSwap}=await import("./operator-auto.mjs");
          if(!valid())return "Quote expired. Review the total again.";
          await approveSwap(key,row,account,quote,valid,expires);
          return "Bid sent. Keep your browser open for automatic settlement.";
        });
        send.classList.add("approve-swap");
        send.setAttribute("aria-describedby","swap-quote-deadline");
        deadline.id="swap-quote-deadline";
        const edit=button("Back",e=>{
          if(e.isTrusted&&!busy&&showing())detail(row,returnToList,undefined,true);
        },"settle-back quote-back");
        edit.setAttribute("aria-label","Back to swap");
        controls.prepend(edit);
        deadlineTimer=setTimeout(()=>{
          if(!send.isConnected)return;
          deadline.classList.add("expired");
          deadline.textContent="Quote expired. Refresh the total to approve.";
          const focused=document.activeElement===send;
          const refresh=act("Review total",loadQuote);
          refresh.setAttribute("aria-describedby",deadline.id);
          send.replaceWith(refresh);
          if(focused)refresh.focus({preventScroll:true});
        },Math.max(0,expires-Date.now()));
      }
    }
    if(!diagnostics&&privateEvm&&enabled&&route==="nostr-peer"&&
      (mode==="paused"||stage!=="draft"&&!progress(row).complete&&!missedFunding(row))){
      const notice=el("section","","lock-scope swap-paused");
      notice.append(el("strong",mode==="paused"?"Checking saved transaction":"Signing permission ended"),
        el("p",mode==="paused"?"The wallet is still checking the original transaction. It won’t send a replacement.":
          "The wallet is monitoring this swap. The previous signing session is no longer active."));
      identifiers.before(notice);
      const direct=!mode&&stage==="lock evidence"&&!row.settlementAccount&&!row.funding&&
        ["BTC","XBT","LTC"].includes(row.asset)&&["BTC","XBT","LTC"].includes(row.pay);
      if(direct||!mode&&stage==="owner locked"&&row.noticeStatus&&Date.now()<(row.evmStart+row.duration-3600)*1000){
        const gen=generation;
        let prepared;
        const resume=run("Checking existing lock…",async(key,valid)=>{
          const {resumeCompletion,resumeDirect}=await import("./operator-auto.mjs");
          try{
            if(direct)await resumeDirect(key,row,account,prepared,valid);
            else await resumeCompletion(key,row,prepared,valid);
          }catch{
            if(direct){
              const [saved]=await resumeDrafts(key,offer);
              if(saved?.autoId||saved?.resumePending)return "Approval saved. The wallet will retry verification automatically.";
              if(Date.now()>=prepared?.expires)return "Quote expired. Check the refreshed fee limits.";
              if(saved?.revision!==row.revision)return "Swap updated. Showing the latest step.";
              return "Approval wasn’t saved. Check the wallet is unlocked and device storage is available.";
            }
            return "Couldn’t confirm the saved lock and fee limits. Refreshing swap status…";
          }
          return "Automatic settlement resumed.";
        });
        resume.classList.add("resume-settlement");
        resume.disabled=true;
        const costs=el("div","","swap-limits");
        notice.append(costs);
        const explain=(title,message)=>{
          notice.querySelector("strong").textContent=title;
          notice.querySelector("p").textContent=message;
        };
        if(direct)explain("Checking the "+row.asset+" lock","Verifying the time left to fund this swap.");
        watchDraft(async(key,valid)=>{
          if(gen!==generation||!valid()||prepared&&Date.now()<prepared.expires)return;
          try{
            const {completionQuote,directQuote}=await import("./operator-auto.mjs");
            const q=direct?await directQuote(key,row,account,valid):await completionQuote(key,row,valid);
            if(!valid()||gen!==generation)return;
            if(q.closed||q.waiting){
              resume.disabled=true;
              resume.hidden=true;
              costs.replaceChildren();
              if(q.closed){
                card.querySelector("strong").textContent="Funding window closed";
                card.classList.remove("in-flight");
                card.classList.add("attention");
                explain("No "+row.pay+" lock sent","Too little time remains before the maker can refund. Don’t fund this swap.");
              }else explain("Waiting for confirmations","The maker’s lock needs six confirmations.");
              return;
            }
            if(!valid()||gen!==generation||Date.now()>=q.expires)return;
            const cost=(name,value,coin,digits)=>{
              const item=el("div",name,"approval-line");
              item.append(el("b",compact(value,coin,digits)+" "+coin));
              return item;
            };
            if(direct){
              explain("Resume this swap","Your earlier session ended before the "+row.pay+" lock. Approve once to continue on unlock.");
              const inputs=el("div","Funding inputs","approval-line");
              inputs.append(el("b",String(q.outpoints.length)));
              costs.replaceChildren(...(q.outpoints.length>1?[inputs]:[]),cost("Network fee limit",q.networkFee,row.pay,8),
                cost("Coordination fee · 2%",q.charge,row.pay,8),
                cost("Total debit",BigInt(row.send)+BigInt(q.charge)+BigInt(q.networkFee),row.pay,8),
                cost("Payout fee limit",q.payoutLimit,row.asset,8),
                el("small","Includes automatic signing, broadcast and recovery for this swap only."));
              resume.hidden=false;
            }else costs.replaceChildren(cost("Remaining gas limit",q.remaining,row.pay,18),
              cost("Coordination fee · 2%",q.charge,row.pay,18),cost("Payout fee limit",q.payoutLimit,row.asset,8),
              el("small","Verified "+row.asset+" output "+short(q.releasePoint.txid)+" · "+q.releasePoint.index),
              el("small","Resume authorizes release, collection, fees and recovery for this swap only. The maker can claim after release."));
            prepared=q;
            resume.textContent="Resume automatic settlement";
            resume.disabled=false;
            clearTimeout(deadlineTimer);
            deadlineTimer=setTimeout(()=>{
              if(gen!==generation)return;
              resume.disabled=true;
              resume.textContent="Updating fees…";
            },q.expires-Date.now());
          }catch{
            if(valid()&&gen===generation){
              resume.disabled=true;
              resume.textContent="Rechecking settlement…";
              if(direct){
                explain("Checking settlement","Couldn’t verify the maker’s lock or available "+row.pay+". Retrying automatically.");
                costs.replaceChildren();
              }else costs.replaceChildren(el("small","Checking both chains and gas. No new deposit is needed for this check."));
            }
          }
        },0);
      }
      const tools=el("details","","swap-menu");
      tools.append(el("summary","Troubleshooting"));
      tools.append(button("Open diagnostics and retries",e=>{
        if(e.isTrusted&&!busy&&showing())detail(row,returnToList,undefined,true,true);
      },"quiet"));
      body.append(tools);
      return;
    }
    if(privateEvm&&row.settlementAccount&&enabled){
      const gen=generation;
      import("./operator-evm-panel.mjs").then(({showSettlement})=>{
        if(gen===generation)return showSettlement(row,{el,button,act,run,approve,body,status,clear,header,field,amount,
          identifiers,saveLockBackup,reviewSwap,watchDraft,overview,terms,reloadRow:latest=>detail(latest,returnToList),
          quote:gen===1?directView?.quote:null,back:()=>detail(row,returnToList,undefined,true)});
      }).catch(()=>{if(gen===generation)status.textContent="Could not open settlement tools. Reopen the wallet."});
      if(stage==="lock evidence"&&row.lockDeadline*1000<=Date.now())return;
      if(!["awaiting maker","awaiting escrow","lock evidence","funding signed","funding submitted",
        "awaiting escrow release","recoverable","recovery signed","recovery submitted"].includes(stage))return;
    }
    if(stage==="escrow review"){
      const chain=row.pay==="ETH"?"Ethereum":"Arc";
      line("Payment network",chain);
      body.append(el("p","This sends the paying address to two public "+chain+" providers. It checks the swap amount only. Fees and pending transfers are excluded.","approval-warning"));
      run("Check paying account balance",async(raw,live)=>{
        const result=await checkPayerBalance(raw,offer,row.revision,live);
        return chain+" block "+result.height+" · "+(result.coversPrincipal?
          "Balance covers the swap amount before fees.":"Balance is below the swap amount.")+" No payment requested.";
      });
      return;
    }
    if(["draft","refund reply"].includes(stage)){
      line(stage==="draft"?"Bid deadline":"Reply deadline",stamp(row.expires));
      if(row.expires*1000<=Date.now()){
        body.append(el("p",stage==="draft"?"Expired. Reopen the offer to save a fresh draft.":"Reply expired. Check the maker’s lock and recovery status before taking any further action."));
        return;
      }
      if(route==="private-peer"){body.append(el("p","Private mailbox only."));return}
      if(!enabled){
        identifiers.append(el("span","Encrypted event ID","approval-caption"),el("code",row.event,"receive-address"));
        body.append(el("p",fundedUtxo?"Review only · This offer does not support verified swap replies. No bid will be sent.":"Review only · No bid or reply will be sent.","approval-warning"));
        return;
      }
      if(stage==="refund reply")body.append(el("p","Send the signed refund reply. No funds move. Public relays see timing.","approval-warning"));
      identifiers.append(el("p","The gateway uses relay.primal.net, nos.lol and relay.damus.io. Relays see timing and network metadata."));
      line("Coordination fee (2%)",compact(fee.amount,row.pay)+" "+row.pay);
      line("Before network fees",compact(BigInt(row.send)+fee.amount,row.pay)+" "+row.pay);
      if(row.pay==="LTC")body.append(el("p","Checking funds shares input transaction IDs and script hashes with two public Litecoin servers.","approval-warning"));
      field("Encrypted event ID",row.event,identifiers);
      if(privateEvm&&stage==="draft")return reviewSwap(body);
      approve(stage==="draft"?"Approve public bid":"Approve refund reply",async(raw,live,expires)=>{
        if(fundedUtxo&&!armed){
          status.textContent="Verifying available funds and fees…";
          try{
            const {checkBidFunds}=await import("./operator-settle.mjs");
            await checkBidFunds(raw,offer,account,row.revision);
          }catch{
            return "Nothing sent. Check both connections and available "+row.pay+" after fees. Each input needs six confirmations.";
          }
          if(!live())return "Review expired. Nothing sent.";
        }
        await deliver(raw,offer,{offer,route:"nostr-peer",revision:row.revision,event:row.event,expires},live);
        return "Relay acknowledged. Check for a maker reply.";
      });
    }
    if(peerStages.has(stage)){
      const external=route==="nostr-peer";
      if(external)body.append(el("p","Checks three public relays through the private gateway. No bid will be sent."));
      run(external?"Check public relays":"Check private mailbox",async raw=>
        "Current step · "+(await refreshPeer(raw,offer,route)).stage);
    }
    const timeoutReady=["refund ready","swipe ready"].includes(stage);
    if(settlementStages.has(stage)){
      let field;
      const tools=stage==="funding signed"?el("details","","swap-menu"):null;
      if(tools){
        tools.append(el("summary","Settlement and recovery"));
        body.append(tools);
      }
      if(["XBT","BTC","LTC"].includes(row.pay)&&["USDC","ETH"].includes(row.asset)&&
        ["funding signed","funding submitted","awaiting escrow release"].includes(stage)){
        const label=el("label",(row.asset==="ETH"?"Ethereum":"Arc")+" claim or refund hash (optional for the last 2,048 blocks)");
        const recovery=tools||el("details","","swap-menu");
        field=el("input");field.placeholder="0x…";label.append(field);
        if(!tools)recovery.append(el("summary","Find an older settlement"));
        recovery.append(label);
        recovery.ontoggle=()=>{if(!recovery.open)field.value=""};
        body.append(recovery);
      }
      if(row.pay==="LTC"||row.asset==="LTC"){
        body.append(el("p","Litecoin checks share the transaction ID and script hash with two public services. Both must agree.","approval-warning"));
        identifiers.append(el("p","Litecoin evidence comes from Stack Wallet and petrkr.net. Your selected server also supplies wallet history and handles approved broadcasts."));
      }else identifiers.append(el("p","Checks use trusted nodes and your selected servers. Ethereum and Arc use two public RPCs."));
      const checkButton=run("Check settlement and recovery",raw=>monitor(raw,offer,field?.value.trim()||undefined));
      if(tools){
        tools.append(checkButton);
        if(!missedFunding(row))body.append(el("small","Review your signed lock to back it up automatically before broadcast.","swap-costs"));
      }
      if(armed&&stage==="awaiting escrow release"&&row.asset==="USDC"&&!row.disclosed){
        body.append(el("p","Start a claim from the connected Arc account on the private DEX. Approving here shares this swap’s secret with the DEX and your EVM provider, even if you dismiss MetaMask. The maker can then spend the "+row.pay+". Check the account, gas balance and claim deadline first."),
          el("code","Arc · 5042 · 0x7df19ad2321ad2da0f20e9c1d51378d9eb100ea6 · claim · 0 USDC sent","receive-address"));
        approve("Release to EVM wallet",(raw,live)=>arcRelease(raw,offer,row.revision,live));
      }
    }
    if(missedFunding(row))return;
    if(["claim signed","recovery signed"].includes(stage))
      run("Discard local signature",raw=>discardUnsignedAttempt(raw,offer,row.revision));
    const acknowledged=row.receipt==="Electrum acknowledged"&&
      [row.pay,row.asset].every(c=>["BTC","XBT","LTC"].includes(c));
    const retry=stage.endsWith(" submitted")&&(row.receipt==="Submission uncertain"||acknowledged);
    if(retry)body.append(el("p","Check settlement first. Only the identical transaction can be reviewed again.","approval-warning"));
    if(retry||timeoutReady||["lock evidence","released","recoverable"].includes(stage)||stage.endsWith(" signed")){
      act(retry?"Recheck before rebroadcast":"Review transaction",async(raw,live)=>{
        const review=await (retry?reviewRetry(raw,offer,account):stage.endsWith(" signed")?signedReview(raw,offer):prepare(raw,offer,account));
        if(!live())return;
        if(review.revision!==row.revision)throw Error();
        const {plan:p,txid}=review;
        const needsBackup=enabled&&txid&&p.kind==="funding";
        const backup=needsBackup?await saveLockBackup(raw,row,live):undefined;
        if(!live()||needsBackup&&!backup)return;
        clear();
        if(missedFunding(row))return detail(row,returnToList);
        const refund=p.kind==="refund";
        const kind={funding:p.coin+" lock",claim:"Claim",recovery:"Recovery",refund:p.coin+" refund",swipe:p.coin+" timeout payout"}[p.kind]||"Transaction";
        body.append(header,el("strong",retry?"Confirm identical rebroadcast":txid?"2 of 2 · Confirm broadcast":
          refund?"1 of 2 · Review agreed refund":"1 of 2 · Review before signing","approval-step"));
        fundingTime();
        header.scrollIntoView({block:"start"});
        if(p.input)body.append(exchange(p.amount));
        else line("Transaction",kind);
        if(refund)body.append(el("p","Moves "+p.coin+" to the agreed refund script. Your "+row.pay+" remains locked. Check again for the maker’s refund spend or the second "+p.coin+" deadline.","approval-warning"));
        if(p.kind==="swipe")body.append(el("p","Claims the timed-out "+p.coin+" to your wallet. Your "+row.pay+" stays in the joint output.","approval-warning"));
        if(!p.input)line(refund?"Refund output":"Wallet receives",amount(p.amount)+" "+p.coin);
        if(p.input)line("Coordination fee",amount(p.charge)+" "+p.coin);
        line("Network fee",amount(p.fee)+" "+p.coin);
        if(p.input)line("Total debit",amount(BigInt(p.amount)+BigInt(p.charge)+BigInt(p.fee))+" "+p.coin);

        const scripts=el("details","","swap-menu");
        scripts.append(el("summary","Transaction details"));
        if(txid)field("Transaction ID",txid,scripts);
        field("Electrum server",p.server,scripts);
        field("Destination script",p.destination,scripts);
        if(p.prevTxid)field(p.coin+" input",p.prevTxid+":"+p.prevVout,scripts);
        if(p.input){
          for(const r of Array.isArray(p.input)?p.input:[p.input])
            field("Input · "+amount(r.amount)+" "+p.coin,r.txid+":"+r.vout,scripts);
          field("Coordination fee script",p.feeScript,scripts);
          if(BigInt(p.change)>0n){
            field("Change returned",amount(p.change)+" "+p.coin,scripts);
            field("Change script",p.changeScript,scripts);
          }
        }
        scripts.classList.add("review-scripts");
        if(row.settlementAccount&&p.input)field("Payout address · "+(row.asset==="ETH"?"Ethereum":"Arc"),row.settlementAccount.external);
        body.append(scripts);
        if(backup){
          const saved=el("div","","backup-verified");
          saved.append(el("strong","Encrypted backup verified"));
          scripts.append(el("small","This device keeps the last 10 automatic backups."));
          body.append(saved);
        }
        body.append(el("p",txid?"Broadcast cannot be undone.":refund?"Preparing uses the existing signatures. Broadcasting requires separate approval.":"Signing saves the transaction locally. Broadcasting requires separate approval.","approval-warning"));
        approve(retry?"Approve rebroadcast":txid?"Approve broadcast":refund?"Prepare refund":"Sign locally",async(key,valid)=>{
          try{
            return await authorize(key,account,review,valid,backup);
          }catch(error){
            // Only report a pre-broadcast failure if the signed record is
            // unchanged. Submitted and ambiguous states still require review.
            if(!backup||retry)throw error;
            const {operatorSession}=await import("./recovery.mjs");
            const latest=await operatorSession(key,offer);
            if(latest.revision!==review.revision||latest.stage!=="funding signed"||latest.pendingTx?.txid!==txid)throw error;
            return "Lock still signed locally. Nothing was sent in this attempt. Check the maker’s lock, remaining time, fees and selected server.";
          }
        });
      });
    }
  }
  box.ontoggle=()=>{if(!box.open)reset()};
  if(directView){
    box.firstElementChild.hidden=true;
    box.open=true;
    detail(directView.row);
  }else reset();
  // A direct shortcut reads the same journal without an extra confirmation.
  return async()=>{
    if(!showing()||busy)return;
    clear();
    const gen=generation;
    status.textContent="Loading swaps…";
    let raw;
    try{
      raw=await sessionRaw(record);
      const {rows,partial}=await history(raw);
      if(showing()&&gen===generation&&await unlocked(record)&&gen===generation)records(rows,"All",partial);
    }catch{if(gen===generation&&showing())reset()}
    finally{raw?.fill(0)}
  };
}

