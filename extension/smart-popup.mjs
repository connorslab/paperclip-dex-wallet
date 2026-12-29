import {refundWarning,refundPrivacy} from "./refund-warning.mjs";
import {storage,unlocked} from "./vault.mjs";

const $=id=>document.getElementById(id);
function el(tag,text="",cls=""){
  const e=document.createElement(tag);e.className=cls;e.textContent=text;return e;
}
const asset=c=>c==="USDC"?"USDC (Arc)":c;
const evm=c=>c==="USDC"||c==="ETH";
function quantity(n,c,raw=false){
  const digits=raw?18:c==="XMR"?12:8;
  const s=String(n).padStart(digits+1,"0");
  return s.slice(0,-digits)+"."+s.slice(-digits).replace(/0+$/,"");
}
function show(n,c,raw=false){return quantity(n,c,raw).replace(/\.$/,"")+" "+c}

export async function smartReview(pending,reviewKey,discard){
  const card=$("review"),action=$("draft"),pass=$("bid-password");
  const {pay,get}=pending.offer;
  const n=pending.legs.length;
  // Match smartAction's last eligible second for every offer in the plan.
  const deadline=Math.min(pending.expires,...pending.legs.map(l=>(l.offer.expires-119)*1000));
  card.classList.add("smart-review");
  card.querySelector("h2").textContent="Smart Buy";
  $("read-only").hidden=true;
  $("discard").hidden=$("private-bid").hidden=false;
  const status=$("message"),summary=el("div","","smart-details");
  status.after(summary);
  const record=await storage();
  const ready=record&&await unlocked(record);
  pass.parentElement.hidden=!!ready||!record;
  let token,timer,count;
  const request=async action=>chrome.runtime.sendMessage({type:"smart-decision",review:pending.expires,action,token});
  function button(text,fn){
    action.disabled=false;action.textContent=text;
    action.onclick=async e=>{
      if(!e.isTrusted||window!==top||document.hidden||action.disabled)return;
      action.disabled=true;clearTimeout(timer);
      await fn();
    };
  }
  function watchDeadline(){
    timer=setTimeout(()=>unavailable("expired"),deadline-Date.now());
  }
  function unavailable(reason){
    const readingDetails=summary.contains(document.activeElement);
    clearTimeout(timer);token=null;summary.replaceChildren();$("draft-result").textContent="";
    if(Date.now()>=deadline)reason=Date.now()<pending.expires?"cutoff":"expired";
    const messages={
      inputs:"Each offer needs separate confirmed "+pay+" funds. Try Single or lower the amount.",
      budget:"Leave room for each "+pay+" lock fee and change. Lower the amount on the DEX.",
      reserved:"Some "+pay+" is reserved for another transaction. Check Swap activity and use Max for available funds.",
      balance:"Unlocked XMR doesn’t cover the whole plan. Try a smaller amount.",
      setup:"Check both networks and your swap setup in Connections.",
      existing:"An offer already has a different saved swap. Check Swap activity.",
      offer:"One of the signed offers can’t settle. Refresh the plan.",
      deposit:"Check existing settlement balances in Swaps before funding again.",
      external:"Choose a single offer for this external payment.",
      cutoff:"An offer has less than 2 minutes left. Refresh the offers on the DEX.",
      expired:"This plan expired. Refresh the offers on the DEX.",
      quote:"Fee quote expired. Refresh to check current fees.",
      unlock:"Unlock your wallet to review this plan."
    };
    status.textContent=(messages[reason]??"Couldn’t verify every offer, balance and fee.")+" No bids sent.";
    if(reason==="expired"||reason==="cutoff"){
      pass.value="";
      const focused=readingDetails||$("private-bid").contains(document.activeElement);
      $("private-bid").hidden=true;
      if(focused){
        status.tabIndex=-1;
        status.focus();
      }
      return;
    }
    if(reason==="quote")button("Refresh quote",prepare);
    else button(pass.parentElement.hidden?"Check again":"Unlock & review",prepare);
    if(readingDetails)action.focus();
    watchDeadline();
  }
  function display({total:t,rows,external,original}){
    count=rows.length;
    const banner=el("div","","smart-amounts");
    for(const [text,c,value] of [["Maximum debit",pay,show(t.debit,pay,evm(pay))],["Receive before fees",get,show(t.receive,get)]]){
      const row=el("div"),img=el("img");img.alt="";img.src=c+".png";
      if(value.indexOf(" ")>18)banner.classList.add("long-amounts");
      row.append(img,el("span",text),el("b",value));banner.append(row);
    }
    const line=(k,v)=>{
      const row=el("div","","smart-row");row.append(el("span",k),el("b",v));return row;
    };
    const detail=el("details");
    detail.open=!!external;
    detail.append(el("summary",count+(count===1?" offer":" offers")+" · "+asset(pay)+" → "+asset(get)));
    for(const [i,r] of rows.entries()){
      detail.append(line("Swap "+(i+1),show(r.send,pay)+" → "+show(r.receive,get)));
      if(!external)detail.append(el("code",r.offer));
      if(r.deposit)detail.append(line("Deposit",show(r.deposit,asset(pending.recipient.asset),true)));
      if(r.to)detail.append(el("code","Settlement · "+r.to));
    }
    summary.replaceChildren(banner,line("Coordination · 2%",show(t.charge,pay,evm(pay))),
      line("Fee timing",evm(pay)?"After success":"At lock · Nonrefundable"),
      line(evm(pay)?"Gas reserve":"Network fee limit",show(t.fees,pay,evm(pay))));
    summary.append(el("p","Stay online and unlocked through settlement. Imported backups are view only.","swap-session"));
    if(BigInt(t.claim))summary.append(line("Payout fee limit",show(t.claim,get)));
    if(evm(get)&&BigInt(t.gas))summary.append(line(external?"Gas deposit":"Maker gas request",show(t.gas,get,true)));
    if(pending.recipient){
      summary.append(el("span",(evm(pay)?"Paying":"Receiving")+" wallet · "+asset(pending.recipient.asset)+" · Check this address"),el("code",pending.recipient.address));
    }
    if(evm(pay)&&["BTC","LTC"].includes(get)){
      summary.append(el("p",refundWarning(get),"approval-warning"));
      detail.append(el("p",refundPrivacy(get),"settle-note"));
    }
    if(external){
      const network=pending.recipient.asset==="ETH"?"Ethereum":"Arc";
      summary.append(el("strong",network+" · Check each deposit in your wallet"));
      const ids=el("details");
      ids.append(el("summary","Offer IDs"));
      for(const r of rows)ids.append(el("code",r.offer));
      summary.append(detail,ids);
    }else summary.append(detail);
    status.textContent="";
    if(original){
      const less=BigInt(t.receive)<BigInt(original.receive);
      status.textContent=(count===1?"Using one offer":"Adjusted split")+" to fit your confirmed "+pay+
        (less?". You’ll receive less XMR than requested.":". Same XMR amount.");
      if(less)summary.prepend(line("Original receive",show(original.receive,get)));
      summary.prepend(line("Original pay before network fees",show(original.budget,pay)));
      detail.open=true;
    }
    $("draft-result").textContent="One approval sends "+(count===1?"one encrypted bid":"encrypted bids")+
      " over public Nostr and authorizes automatic locks, fees, claims and refunds."+(count===1?"":" Swaps can fill separately.")+
      (external?" Your external wallet confirms the deposit and its network fee.":"");
  }
  async function prepare(){
    token=null;summary.replaceChildren();$("draft-result").textContent="";
    action.disabled=true;action.textContent="Checking plan…";
    status.textContent=pay==="XMR"?"Checking "+n+" offers and verifying Monero funds. This can take a minute.":"Checking "+n+" offers, balances and fees…";
    if(Date.now()>=deadline)return unavailable("expired");
    watchDeadline();
    try{
      if(!await unlocked(record)){
        const raw=await reviewKey(record,pass);raw.fill(0);
      }
      if(Date.now()>=deadline)return unavailable("expired");
      const q=await request("quote");
      clearTimeout(timer);
      if(Date.now()>=deadline)return unavailable("expired");
      if(q?.result!=="quote")return unavailable(q?.reason);
      if(Date.now()>=q.expires)return unavailable("quote");
      display(q);token=q.token;action.dataset.external=String(q.external);
      const until=Math.min(q.expires,deadline);
      button(q.external?"Fund & approve Smart Buy":q.original?"Approve adjusted buy":"Approve Smart Buy",()=>commit(until));
      timer=setTimeout(()=>unavailable("quote"),until-Date.now());
    }catch{unavailable(pass.parentElement.hidden?"changed":"unlock")}
  }
  async function commit(until){
    // Timers may not have fired yet after sleep.
    if(Date.now()>=until)return unavailable("quote");
    action.textContent="Starting swaps…";
    status.textContent=action.dataset.external==="true"?"Confirm the batch in your external wallet.":"Rechecking the approved plan…";
    let response;
    try{response=await request("approve")}catch{}
    token=null;action.hidden=true;$("draft-result").textContent="";
    $("private-bid").hidden=true;
    // A bid response is not a receipt for the entire quote.
    const detail=summary.querySelector("details");
    detail.open=false;
    const label=detail.querySelector("summary");
    label.textContent="Original quote · "+asset(pay)+" → "+asset(get);
    const totals=el("div","","smart-details");
    for(const item of [...summary.children])if(item!==detail)totals.append(item);
    label.after(totals);
    const result=response?.result;
    if(result==="processed"&&response.count===count)status.textContent=count+(count===1?" bid":" bids")+" sent. Keep the browser open for automatic settlement.";
    else if(result==="funding")status.textContent="Waiting for confirmed deposits. The wallet will start each bid automatically.";
    else if(result==="unsupported")status.textContent="Your wallet doesn’t support atomic batch payments. No transfer requested. Choose a single offer.";
    else if(result==="connect")status.textContent="Reconnect the same account on the DEX. No deposit requested.";
    else if(result==="processed"&&response.count>0)status.textContent=response.count+" of "+count+" bids confirmed sent. Check Swap activity before retrying.";
    else if(result==="declined")status.textContent="Funding declined. No bids sent.";
    else status.textContent="Check each swap in Swap activity before retrying. Some requests may have gone through.";
    $("discard").textContent="Done";$("discard").onclick=discard;
  }
  // Enter in the password field can only request a quote.
  pass.onkeydown=e=>{
    if(e.key!=="Enter"||e.isComposing)return;
    e.preventDefault();
    if(!e.isTrusted||e.repeat||window!==top||document.hidden||action.disabled||
       !record||token||pass.parentElement.hidden||!pass.value)return;
    clearTimeout(timer);
    return prepare();
  };
  if(!record){
    action.hidden=true;status.textContent="Set up Paperclip DEX Wallet before reviewing a Smart Buy.";$("wallet").hidden=false;
  }else if(ready)await prepare();
  else{
    if(Date.now()>=deadline)return unavailable("expired");
    watchDeadline();
    status.textContent="Unlock to check "+n+" offers.";
    button("Unlock & review",prepare);
  }
}
