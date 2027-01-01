"use strict";
const $ = (id) => document.getElementById(id);
const manifest=chrome.runtime.getManifest();
const operator=["0.8.0","0.8.1","0.8.2","0.8.3","0.8.4","0.8.5","0.8.6","0.8.7","0.8.8","0.8.9","0.8.10","0.8.11","0.8.12","0.8.13","0.8.15","0.8.16","0.8.17","0.8.18","0.8.19","0.8.20","0.8.21","0.8.22","0.8.23","0.8.24","0.8.25","0.8.26","0.8.27","0.8.28","0.8.29","0.8.30","0.8.31","0.8.32","0.8.33","0.8.34","0.8.35","0.8.36","0.8.37","0.8.38","0.8.39","0.8.40","0.8.41","0.8.42","0.8.43","0.8.44","0.8.45","0.8.46","0.8.47","0.8.48","0.8.49","0.8.50","0.8.51","0.8.52","0.8.53","0.8.54","0.8.55","0.8.56","0.8.57","0.8.58","0.8.59","0.8.60","0.8.61","0.8.62","0.8.63","0.8.64","0.8.65","0.8.66","0.8.67","0.8.68","0.8.69","0.8.70","0.8.71","0.8.72","0.8.73","0.8.74","0.8.75","0.8.76","0.8.77","0.8.78","0.8.79","0.8.80","0.8.81","0.8.83","0.8.84","0.8.85","0.8.86","0.8.87","0.8.88","0.8.89","0.8.90"].includes(manifest.version);
const heading=$("review").querySelector("h2");
let reviewTimer,cutoffTimer;
async function walletHome(){
  await chrome.storage.session.remove("activeSwap");
  location.replace("popup.html");
}
$("wallet-home").onclick=walletHome;
$("wallet").onclick=()=>location.replace("wallet.html");
$("settings").onclick=()=>location.replace("settings.html");
$("open-dex").onclick=async e=>{
  if(!e.isTrusted||window!==top)return;
  const url="https://dex.paperclip-xbt.xyz/";
  const [site]=await chrome.tabs.query({url:[url,url+"dex/",url+"dex/index.html",url+"login"],currentWindow:true});
  if(site)await chrome.tabs.update(site.id,{active:true});
  else await chrome.tabs.update({url});
};
async function continueSwap(row,raw,record,pending,checkGas=false){
  const [{panel},controls,{watch},{addresses}]=await Promise.all([
    import("./operator-panel.mjs"), import("./controls.mjs"), import("./vault.mjs"), import("./receive.mjs")
  ]);
  const account=await watch(raw);
  account.keys=await addresses(raw);
  if(document.hidden||window!==top)throw Error();

  await navigator.locks.request("paperclip-review",async()=>{
    const store=chrome.storage.session;
    if(pending){
      const current=(await store.get("pending")).pending;
      if(JSON.stringify(current)!==JSON.stringify(pending)||pending.expires<=Date.now())throw Error();
      await store.remove(["pending","peerEvents","reviewWindow"]);
    }
    await store.set({activeSwap:row.offer});
    if(!operator)await chrome.action.setBadgeText({text:""});
  });
  clearTimeout(reviewTimer);
  clearTimeout(cutoffTimer);
  $("wallet").hidden=$("review").hidden=true;
  $("review").classList.remove("live-offer");
  const main=$("setup");
  main.className="swap-flow";
  main.hidden=false;
  let active=true;
  const leave=()=>{active=false;return walletHome()};
  const visible=()=>active&&!document.hidden&&window===top;
  const expire=()=>{
    active=false;
    main.replaceChildren();
    location.reload();
  };
  const lock=document.createElement("button");
  lock.id="lock-now";lock.textContent="Lock now";
  lock.onclick=async()=>{active=false;await (await import("./vault.mjs")).lockWallet();location.reload()};
  document.querySelector(".network-strip").append(lock);
  let timer;
  const schedule=until=>{
    clearTimeout(timer);
    if(!until||until<=Date.now())return expire();
    timer=setTimeout(expire,until-Date.now());
  };
  chrome.storage.onChanged.addListener((changes,area)=>{
    if(active&&area==="session"&&changes.viewUntil)schedule(changes.viewUntil.newValue);
  });
  schedule((await chrome.storage.session.get("viewUntil")).viewUntil);
  if(!active)return;
  window.addEventListener("pagehide",()=>{active=false;clearTimeout(timer)},{once:true});
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden&&active){
      const password=$("swap-pass");
      if(password)password.value="";
      for(const check of main.querySelectorAll("input:checked")){
        check.checked=false;
        check.dispatchEvent(new Event("change"));
      }
    }
  });
  let quote;
  if(checkGas&&!row.monero&&row.stage==="draft"&&row.settlementAccount&&visible()){
    $("status").textContent="Checking the settlement balance and gas…";
    try{
      const {operatorSession}=await import("./recovery.mjs");
      const {fundingQuote}=await import("./operator-evm.mjs");
      const current=await operatorSession(raw,row.offer);
      if(current.revision!==row.revision)throw Error();
      quote=await fundingQuote(raw,current);
    }catch{
      $("status").textContent="Could not confirm funding. Check the connection and retry before depositing.";
    }
    if(quote)$("status").textContent="";
    if(!visible())return expire();
  }
  panel(main,account,record,visible,controls,{row,leave,quote,review:!!pending});
  window.scrollTo(0,0);
}
async function reviewKey(record,pass){
  const vault=await import("./vault.mjs");
  const password=pass.value;
  pass.value="";
  if(await vault.unlocked(record))return vault.sessionRaw(record,true);
  pass.parentElement.hidden=false;
  if(!password)throw Error("Wallet locked");
  const raw=await vault.open(record,password);
  try{
    const account=await vault.watch(raw);
    account.keys=await (await import("./receive.mjs")).addresses(raw);
    account.receive=await (await import("./receive.mjs")).receiveProof(raw,account.scripts);
    account.monero=await (await import("./monero-keys.mjs")).publicMonero(raw);
    await vault.remember(record,raw,()=>!document.hidden&&window===top,{id:Array.from(record.salt).join("."),account});
    pass.parentElement.hidden=true;
    return raw;
  }catch(e){raw.fill(0);throw e}
}
async function resumeSwap(id){
  $("settings").hidden=$("read-only").hidden=true;
  $("bid-password").parentElement.hidden=true;
  $("review").hidden=$("private-bid").hidden=$("wallet").hidden=false;
  $("wallet").textContent="Back to wallet";
  $("wallet").onclick=walletHome;
  heading.textContent="Resume swap";
  $("message").textContent="Unlock to see the latest saved step. Nothing will be sent.";
  const pass=$("bid-password"),save=$("draft");
  const session=await import("./vault.mjs");
  pass.parentElement.hidden=await session.unlocked(await session.storage());
  if(pass.parentElement.hidden)$("message").textContent="Continue from the latest saved step.";
  save.textContent="Resume swap";
  const resume=async()=>{
    if(document.hidden||window!==top||save.disabled)return;
    save.disabled=true;
    let raw;
    try{
      const vault=await import("./vault.mjs");
      const record=await vault.storage();
      raw=await reviewKey(record,pass);
      const {resumeDrafts}=await import("./operator-peer.mjs");
      const [row]=await resumeDrafts(raw,id);
      if(!row)throw Error();
      await continueSwap(row,raw,record,null,row.stage==="draft"&&["USDC","ETH"].includes(row.pay));
    }catch{
      $("draft-result").textContent="Could not reopen this swap. Return to your wallet to check saved swaps.";
      save.disabled=false;
    }finally{raw?.fill(0)}
  };
  save.onclick=e=>{if(e.isTrusted)resume()};
  if(pass.parentElement.hidden)await resume();
}
async function discard() {
  const {reviewWindow}=await chrome.storage.session.get("reviewWindow");
  await chrome.storage.session.remove(["pending","peerEvents","reviewWindow"]);
  if(!operator)await chrome.action.setBadgeText({text:""});
  heading.textContent = "Review estimate";
  $("message").textContent = "Review closed.";
  $("summary").hidden = $("discard").hidden = true;
  if(reviewWindow==="toolbar"||Number.isInteger(reviewWindow))window.close();
  else location.reload();
}
$("discard").onclick = discard;
function paymentDialog(review, pending) {
  const {offer,plan,fee,total,change,expires} = JSON.parse(review.details);
  const modal = $("payment"), check = $("confirm-test"), submit = $("approve-test");
  const amount = value => coin(value, offer.pay) + " " + offer.pay;
  function rows(id, items) {
    $(id).replaceChildren(...items.map(([key,value]) => {
      const row = document.createElement("div"), val = document.createElement("b");
      val.textContent = value;
      row.append(key, val);
      return row;
    }));
  }
  rows("breakdown", [
    ["Swap",amount(plan.amount)],["Fee (2%)",amount(fee.amount)],
    ["Test network fee",amount(plan.networkFee)],["Total pay",amount(total)],
    ["Receive",coin(offer.receive,offer.get)+" "+offer.get],
    ["Test change",amount(change)],["Lock",offer.lock+(offer.unit===1?" blocks":" seconds")],
    ["Review expires",new Date(expires).toISOString().slice(11,19)+" UTC"]
  ]);
  rows("scripts", [
    ["Offer ID",offer.id],["Test input",plan.input.txid+":"+plan.input.vout],
    ["Input value",amount(plan.input.amount)],["Joint script",plan.joint],
    ["Fee script",fee.script],["Change script",plan.change],["Review ID",review.id]
  ]);
  $("technical").open = check.checked = false;
  submit.disabled = true;
  check.onchange = e => { submit.disabled = !e.isTrusted || !check.checked; };
  const timer = setTimeout(() => modal.close("expired"), expires - Date.now());
  $("cancel-test").onclick = () => modal.close("cancel");
  modal.onclose = () => {
    clearTimeout(timer);
    review.cancel();
    check.checked = false;
    submit.disabled = true;
    $("practice").disabled = false;
    $("result").textContent = ({
      approved:"Simulation approved. Signature and outputs verified locally. Nothing sent.",
      expired:"Review expired. Nothing sent.",
      rejected:"Review changed or failed. Nothing sent."
    })[modal.returnValue] || "Simulation canceled. Nothing sent.";
  };
  submit.onclick = async e => {
    if (!e.isTrusted || !check.checked || !modal.open || submit.disabled) return;
    submit.disabled = true;
    try {
      const latest = (await chrome.storage.session.get("pending")).pending;
      if (!modal.open || JSON.stringify(latest)!==JSON.stringify(pending)) throw Error();
      const receipt = await review.approve({id:review.id,accept:true});
      if (receipt.state!=="practice") throw Error();
      modal.close("approved");
    } catch {
      if (modal.open) modal.close("rejected");
    }
  };
  modal.returnValue = "cancel";
  modal.showModal();
  modal.scrollTop = 0;
}
function reviewRoute(assets,caption){
  const route=$("review-route");
  route.hidden=false;
  const line=document.createElement("strong");
  for(const asset of assets){
    if(line.childNodes.length)line.append(" → ");
    const icon=document.createElement("img");
    icon.src=asset+".png";
    icon.alt="";
    line.append(icon,label(asset));
  }
  const note=document.createElement("span");
  note.textContent=caption;
  route.replaceChildren(line,note);
}
function showTerms(rows) {
  $("summary").replaceChildren(...rows.map(([key, value]) => {
    const row = document.createElement("div"), val = document.createElement("b");
    val.textContent = value;
    const name=document.createElement("span");
    name.textContent=key;
    if(key==="Offer ID"){
      const fold=document.createElement("details"),summary=document.createElement("summary");
      summary.textContent=key;fold.append(summary,val);return fold;
    }
    if(["Account","Payout address"].includes(key))row.className="review-identifier";
    if(key==="Payout address")row.classList.add("payout-address");
    if(["Estimated XBT debit","Pay incl. 2%","Minimum incl. 2%","Total pay","Receive after claim"].includes(key))row.className="review-total";
    row.append(name, val);
    return row;
  }));
}

const swapUtxo=coin=>["BTC","XBT","LTC"].includes(coin);
const evmPair=o=>o.kind===7&&[o.pay,o.get].some(swapUtxo)&&[o.pay,o.get].some(c=>["ETH","USDC"].includes(c));

function feeTiming(pay){
  return ["Fee timing",["ETH","USDC"].includes(pay)?"After success":"At lock · Nonrefundable"];
}

function reviewLock(o){
  if([1,3].includes(o.unit))return o.lock+" blocks";
  const h=Math.floor(o.lock/3600),m=Math.floor(o.lock%3600/60),s=o.lock%60;
  return [h&&h+" h",m&&m+" min",s&&s+" s"].filter(Boolean).join(" ");
}

async function moneroReview(pending,event) {
  const o=checkOffer(pending.offer);
  const note=$("read-only"),message=$("message");
  $("private-bid").hidden=$("match-account").hidden=true;
  $("address-ok").checked=false;
  $("summary").hidden=true;
  $("discard").hidden=note.hidden=false;
  const editor=$("fill-size");
  if(editor)editor.hidden=true;
  $("review").classList.add("live-offer");
  heading.textContent="Review offer";
  reviewRoute([o.pay,o.get],"Offer review");
  const terms=fill=>{
    const cost=offerCost(fill);
    return [
    [fill.receive===o.receive?"Receive":"Selected fill",coin(fill.receive,o.get)+" "+label(o.get)],
    ["For swap",coin(fill.send,o.pay)+" "+label(o.pay)],
    ["Coordination fee (2%)",cost.fee+" "+label(o.pay)],
    feeTiming(o.pay),
    ["Total pay",cost.gross+" "+label(o.pay)],
    ["Lock",reviewLock(o)],
    ["Expires",new Date(o.expires*1000).toISOString().slice(5,19).replace("T"," ")+" UTC"],
    ["Offer ID",o.id]
    ];
  };
  $("summary").replaceChildren();
  reviewTimer=setTimeout(()=>location.reload(),pending.expires-Date.now());
  message.textContent="Checking signed offer…";
  note.textContent="Network fees excluded. Nothing sent.";
  if(!event){
    message.textContent="Missing signed offer. Refresh the order book.";
    return;
  }
  try{
    const entry=await import("./operator-xmr-entry.mjs");
    const {account,reason,needsAccount,fill,adjustable}=await entry.reviewMoneroEntry(pending,event);
    if(editor)editor.hidden=!!reason&&!adjustable;
    if(reason){
      message.textContent="Monero offer unavailable";
      note.textContent=reason;
      return;
    }
    $("summary").hidden=false;
    const rows=terms(fill);
    showTerms(rows);
    message.textContent="Signed terms match · Network fees excluded";
    if(needsAccount){
      const step=needsAccount==="pay"?"Verify payer for this offer":"Verify address for this offer";
      note.textContent="Connect your EVM wallet on the DEX and choose “"+step+"”. Nothing sent.";
      $("discard").textContent="Back to offer";
      return;
    }
    if(account){
      const paying=account.role==="pay";
      $("review").classList.add("receive-review");
      heading.textContent=paying?"Paying account":"Receiving account";
      reviewRoute([o.pay,o.get],"Check account");
      showTerms([["Network",account.network],[paying?"Account":"Payout address",account.address],...rows]);
      message.textContent="Offer and address signed · Check the address is yours";
    }
    await localDraft(pending,event,entry);
    note.textContent=$("private-bid").hidden?"Set up your wallet to review a Monero bid.":
      (account?"Confirm the network and address. ":"")+"Review the full cost before approving. Nothing has been sent.";
  }catch{
    $("private-bid").hidden=true;
    message.textContent="Monero offer or account verification failed.";
    note.textContent="Refresh the order book and check the offer again. No bid was sent.";
  }
}

async function localDraft(pending,event,monero) {
  if(!operator)return;
  const {hasOfferTime}=await import("./peer.mjs");
  if(!hasOfferTime(pending.offer.expires))return;
  const vault=await import("./vault.mjs");
  const saved=await vault.storage();
  if(!saved){
    $("wallet").textContent="Set up wallet";
    return;
  }
  const section=$("private-bid"),pass=$("bid-password"),save=$("draft"),result=$("draft-result");
  pass.parentElement.hidden=await vault.unlocked(saved);
  section.hidden=false;
  $("wallet").hidden=true;
  const check=$("address-ok"),evm=!!pending.recipient;
  const localOnly=!monero&&evm&&(!evmPair(pending.offer)||!(await import("./operator-peer.mjs")).privateEvm);
  const payingEvm=!monero&&evm&&!localOnly&&swapUtxo(pending.offer.get);
  const checkGas=payingEvm&&chrome.permissions&&await chrome.permissions.contains({permissions:["unlimitedStorage"]});
  save.textContent=checkGas?"Check balance and gas":localOnly?"Save estimate only":payingEvm?"Continue to funding":monero?"Review swap costs":"Check funds and fees";
  save.disabled=false;
  if(evm){
    $("match-account").hidden=false;
    save.disabled=true;
    check.onchange=e=>{save.disabled=!e.isTrusted||!check.checked||!hasOfferTime(pending.offer.expires)};
  }
  const cutoff=()=>{
    pass.value="";
    save.disabled=true;
    if(!save.hidden)result.textContent="Less than 2 minutes left. Choose a newer offer.";
  };
  cutoffTimer=setTimeout(cutoff,(pending.offer.expires-119)*1000-Date.now());

  document.addEventListener("visibilitychange",()=>{if(document.hidden)pass.value=""});
  let opening=false;
  save.onclick=async e=>{
    if(!e.isTrusted||document.hidden||save.disabled||window!==top||opening)return;
    if(!hasOfferTime(pending.offer.expires))return cutoff();
    if(monero&&(section.inert||section.hidden||pending.expires<=Date.now()||(evm&&!check.checked)))return;
    opening=true;
    const label=save.textContent;
    let retry=false;
    save.disabled=true;
    save.setAttribute("aria-busy","true");
    save.textContent="Checking networks…";
    result.textContent="";
    const editor=$("fill-size");
    if(editor)editor.inert=true;
    let raw,timer;
    try{
      if(monero){
        const permission={permissions:["unlimitedStorage"]};
        if(!await chrome.permissions.contains(permission)&&!await chrome.permissions.request(permission)){
          pass.value="";
          result.textContent="Allow browser storage to prepare this draft.";
          save.disabled=evm&&!check.checked;
          return;
        }
      }
      const {pay,get}=pending.offer;
      // Only bound this read. A late result must never open or update a draft.
      const wait=Math.min(monero?90000:30000,pending.expires-Date.now());
      const ready=await Promise.race([
        globalThis.paperclip.dispatch({type:"wallet-readiness",pay,get}).catch(()=>null),
        new Promise(resolve=>{timer=setTimeout(()=>resolve({ready:false,reason:"timeout"}),wait)})
      ]);
      clearTimeout(timer);
      if(!hasOfferTime(pending.offer.expires))return cutoff();
      if(pending.expires<=Date.now()){
        pass.value="";
        result.textContent="Review expired. Reopen the offer.";
        return;
      }
      if(ready?.ready!==true){
        pass.value="";
        retry=true;
        const pair=[pay,get].map(c=>c==="USDC"?"USDC (Arc)":c).join(" and ");
        const tips={
          timeout:"The "+pair+" check timed out. Retry in a moment.",
          nodes:"Couldn’t verify "+pair+". Retry in a moment. If it fails again, test this pair in Connections.",
          backup:"Allow wallet storage and check free space before retrying.",
          xmr:"Choose Public RPC with fallback for Monero in Connections, then save.",
          "xmr-nodes":"Two Monero nodes need to agree. Retry in a moment or check Connections."
        };
        const title=document.createElement("strong");
        title.textContent="No bid or payment sent";
        const help=document.createElement("button");
        help.type="button";
        help.textContent="Close review and open Connections";
        help.onclick=e=>{
          if(!e.isTrusted||opening||document.hidden)return;
          pass.value="";
          location.replace("settings.html#check-"+pay+"-"+get);
        };
        result.replaceChildren(title,Object.hasOwn(tips,ready?.reason)?tips[ready.reason]:
          "Retry the checks or test this pair in Connections.",help);
        save.disabled=evm&&!check.checked;
        return;
      }
      if(!hasOfferTime(pending.offer.expires))return cutoff();
      if(document.hidden||section.hidden||section.inert||pending.expires<=Date.now()||(evm&&!check.checked)){
        result.textContent="Reopen the offer and check the current terms.";
        pass.value="";
        save.disabled=evm&&!check.checked;
        return;
      }

      save.textContent="Preparing review…";
      const record=await vault.storage();
      raw=await reviewKey(record,pass);
      const {withSwapLock}=await import("./operator-poll.mjs");
      if(monero){
        const live=()=>window===top&&!document.hidden&&!section.hidden&&!section.inert&&
          (!evm||check.checked)&&pending.expires>Date.now()&&hasOfferTime(pending.offer.expires);
        const row=await navigator.locks.request("paperclip-review",async()=>{
          const current=await chrome.storage.session.get(["pending","peerEvents"]);
          if(!live()||JSON.stringify(current.pending)!==JSON.stringify(pending)||
            current.peerEvents?.[pending.offer.id]?.id!==event.id)throw Error();
          result.textContent="Opening Monero draft…";
          return withSwapLock(pending.offer.id,()=>monero.openMoneroDraft(raw,pending,event,live));
        });
        if(!live())throw Error();
        if(!row){result.textContent="This swap is updating. Try again in a moment.";return}
        await continueSwap(row,raw,record,pending);
        return;
      }
      const {openBidDraft}=await import("./operator-peer.mjs");
      const latest=await chrome.storage.session.get("pending");
      if(document.hidden||section.hidden||(evm&&!check.checked)||JSON.stringify(latest.pending)!==JSON.stringify(pending)||
        pending.expires<=Date.now())throw Error();
      const {reviewMarket}=await import("./trusted-input.mjs");
      const {fill}=await reviewMarket(pending,event);
      const row=await withSwapLock(fill.id,()=>openBidDraft(raw,pending,event,fill));
      if(!row){
        result.textContent="This swap is updating. Try again in a moment.";
        return;
      }
      if(row&&(row.receive!==fill.receive||row.send!==fill.send)){
        result.textContent="This offer already has a swap at another amount. Open it in Swap activity.";
        return;
      }
      if(!row||row.pay!==pending.offer.pay||row.asset!==pending.offer.get||
        row.recipient!==(pending.recipient?.address??null))throw Error();
      if(row.approvals){
        await continueSwap(row,raw,record,pending,checkGas);
        return;
      }
      result.textContent="Draft saved locally. Nothing sent.";
      pass.parentElement.hidden=save.hidden=true;
    }catch(error){
      if(!hasOfferTime(pending.offer.expires))return cutoff();
      result.textContent=error?.message==="deposit"?"Couldn’t verify an empty settlement account. Check the previous bid in Swap activity.":
        monero&&error?.code==="SAVED_MONERO_SWAP"?"A different swap is saved for this offer. Open it in Swap activity.":
        monero&&error?.code==="XMR_TIP"?"Couldn’t verify the Monero height. Test Monero in Connections and retry.":
        monero?"Couldn’t open the Monero draft. Check your password and refresh the offer.":
        "Could not open this swap. Check your password and refresh the offer.";
      save.disabled=evm&&!check.checked;
    }finally{
      clearTimeout(timer);
      raw?.fill(0);
      opening=false;
      if(editor)editor.inert=false;
      save.removeAttribute("aria-busy");
      save.textContent=retry?"Retry checks":label;
      if(!section.hidden&&!save.hidden){
        save.disabled=(evm&&!check.checked)||pending.expires<=Date.now()||!hasOfferTime(pending.offer.expires);
        if(result.textContent)result.scrollIntoView({block:"nearest"});
      }
    }
  };
}

async function operatorReview(o, event, pending) {
  const {reviewSettlement, rehearseBid} = await import("./engine.mjs");
  const {fill, maker, fee, eligible, utxoEligible, claimFee} = await reviewSettlement(o, event, pending.requested);
  const pay = n => coin(n,o.pay) + " " + label(o.pay);
  const receive = n => coin(n,o.get) + " " + label(o.get);
  const rows = [
    [fill.receive === o.receive ? "Full offer" : pending.requested?"Selected fill":"Smallest fill", receive(fill.receive)],
    ["For swap", pay(fill.send)],
    ["Coordination fee (2%)", pay(fee)],
    feeTiming(o.pay),
    ["Before network fees", pay(BigInt(fill.send)+fee)],
    ["Lock", reviewLock(o)],
    ["Expires",new Date(o.expires*1000).toISOString().slice(11,19)+" UTC"],
    ["Offer ID",o.id],
  ];
  if(utxoEligible){
    rows.splice(1,0,[o.get+" claim fee",receive(claimFee)],
      ["Receive after claim",receive(BigInt(fill.receive)-claimFee)]);
  }
  showTerms(rows);
  $("summary").hidden = false;
  $("message").textContent = "Signed terms match · Availability can change";
  if (!utxoEligible) {
    $("read-only").textContent = ["BTC","XBT","LTC"].includes(o.get)
      ? "Lock or expiry outside beta limits. Review only." : "No funded route for this pair yet. You can still compare rates.";
    return;
  }
  $("read-only").textContent = eligible
    ? "Verify both networks and fee estimates before simulating this swap."
    : "Local review only. Funding fees excluded. No bid or payment will be sent.";
  const {fundedUtxo}=await import("./operator-peer.mjs");
  if(fundedUtxo){
    const capability=await import("./operator-capability.mjs");
    const ready=await capability.compatible(o,event,maker,Math.floor(Date.now()/1000),false,pending.requested);
    $("read-only").classList.toggle("before-approval",ready);
    $("read-only").textContent=ready
      ?"No bid is sent until you choose “Approve swap”."
      :"Review only · The wallet couldn’t verify this maker’s terms.";
  }
  await localDraft(pending,event);
  if (!eligible || fundedUtxo) return;
  const button = $("rehearse");
  $("sign-test").hidden = false;
  button.textContent = "Verify networks and simulate swap";
  button.onclick = async e => {
    if (!e.isTrusted || button.disabled || window!==top) return;
    button.disabled = true;
    $("practice").hidden = true;
    showTerms(rows);
    $("result").textContent = "Checking BTC and XBT…";
    try {
      if (!await chrome.permissions.contains({permissions:["unlimitedStorage"]})) throw Error();
      const nodes = await globalThis.paperclip.dispatch({type:"tips"});
      const {feeBudget} = await import("./trusted-input.mjs");
      const budget = feeBudget("XBT",nodes.XBT,BigInt(fill.send),100000n);
      const until = Math.min(pending.expires, nodes.observed+60000);
      if (!Number.isSafeInteger(nodes.observed) || nodes.observed>Date.now()+5000 ||
          !["BTC","XBT"].every(c=>nodes[c].chain===c && Number.isSafeInteger(nodes[c].height) &&
            nodes[c].height>0 && /^[a-f0-9]{64}$/.test(nodes[c].hash))) throw Error();
      const bid = await rehearseBid(checkOffer(o), event);
      const {practice:practicePayment} = await import("./approval.mjs");
      const {rehearse} = await import("./rehearsal.mjs");
      await rehearse(bid);
      if (Date.now()>=until) throw Error();
      showTerms([...rows,["BTC / XBT heights", nodes.BTC.height+" / "+nodes.XBT.height],
        ["XBT funding fee estimate",pay(budget.networkFee)],["Estimated XBT debit",pay(budget.debit)]]);
      $("result").textContent = "Bid, claim and refund checks passed with temporary keys. Nothing sent.";
      $("read-only").textContent = "One XBT input estimated. Recovery costs excluded. Funding paused.";
      $("practice").hidden = false;
      $("practice").onclick = click => {
        if (!click.isTrusted || Date.now()>=until || window!==top) return;
        paymentDialog(practicePayment(bid,until,budget.networkFee),pending);
      };
      setTimeout(()=>location.reload(),until-Date.now());
    } catch {
      $("result").textContent = "Verification failed. Refresh the offer and check your connection. Nothing sent.";
    } finally {
      button.disabled = false;
    }
  };
}

function amountEditor(pending){
  const o=pending.offer;
  const box=document.createElement("details"),caption=document.createElement("summary");
  const form=document.createElement("form"),field=document.createElement("input"),title=document.createElement("label");
  const hint=document.createElement("small"),apply=document.createElement("button");
  box.id="fill-size";
  box.open=!!pending.invalidBudget;
  caption.textContent=o.variable?"Adjust amount":"Full offer only";
  title.textContent="Pay up to · "+label(o.pay)+" incl. 2% fee";
  field.inputMode="decimal";field.maxLength=32;field.autocomplete="off";
  const {low,high}=tradeBounds(o);
  const grossFor=n=>offerCost({...o,send:String(paymentFor(o,n))}).gross;
  const total=grossFor(high);
  const original=pending.budget??grossFor(pending.requested??low);
  field.value=original;
  field.placeholder=total;
  title.append(field);
  apply.textContent="Update review";
  apply.type="submit";
  form.append(title,hint,apply);box.append(caption,form);
  $("private-bid").before(box);
  function preview(){
    try{
      // Several receive amounts can round to the same payment atom. Keep
      // the exact selected fill unless the user edits the budget.
      const value=field.value.trim();
      const requested=value===original&&pending.requested&&
        BigInt(pending.requested)>=low&&BigInt(pending.requested)<=high&&
        grossFor(pending.requested)===original?pending.requested:receiveForBudget(o,value);
      const send=paymentFor(o,requested);
      const cost=offerCost({...o,send:String(send)});
      hint.textContent="Pay "+cost.gross+" "+o.pay+" · Receive "+coin(requested,o.get)+" "+label(o.get)+" before network fees";
      apply.disabled=false;
      return requested;
    }catch{
      hint.textContent="Pay "+grossFor(low)+(low!==high?" to "+total:"")+" "+o.pay+" including the fee";
      apply.disabled=true;
    }
  }
  preview();
  const toggle=()=>{
    const editing=box.open;
    $("private-bid").inert=editing;
    if(editing){$("address-ok").checked=false;$("bid-password").value=""}
    if(!editing&&!$("match-account").hidden)$("draft").disabled=!$("address-ok").checked;
  };
  box.ontoggle=toggle;
  field.oninput=preview;
  form.onsubmit=async e=>{
    e.preventDefault();
    const requested=preview();
    if(!requested||!e.isTrusted||document.hidden||window!==top)return;
    apply.disabled=true;
    try{
      const next={...pending,requested,budget:field.value.trim()};
      delete next.invalidBudget;
      const {fillAmount}=await import("./peer.mjs");
      fillAmount(BigInt(o.receive),BigInt(o.send),BigInt(o.minimum),o.variable,BigInt(requested));
      await navigator.locks.request("paperclip-review",async()=>{
        const current=(await chrome.storage.session.get("pending")).pending;
        if(pending.expires<=Date.now()||JSON.stringify(current)!==JSON.stringify(pending))throw Error();
        await chrome.storage.session.set({pending:next});
      });
      clearTimeout(reviewTimer);clearTimeout(cutoffTimer);
      box.remove();
      $("private-bid").inert=false;
      $("private-bid").hidden=true;
      $("read-only").hidden=false;
      $("draft-result").textContent="";
      await render();
      window.scrollTo(0,0);
    }catch{hint.textContent="Check the amount and offer expiry. No bid sent."}
  };
}

let reviewPort;
async function render() {
  const { pending, peerEvents, activeSwap } = await chrome.storage.session.get(["pending","peerEvents","activeSwap"]);
  if(operator&&pending&&await chrome.tabs.getCurrent()){
    const {reviewWindow}=await chrome.storage.session.get("reviewWindow");
    if(reviewWindow==="toolbar"&&(await chrome.windows.getCurrent()).type==="normal"){
      $("settings").hidden=true;
      $("status").textContent="Open Paperclip DEX Wallet from the browser toolbar to review this request.";
      return;
    }
  }
  if (!pending) {
    if(operator&&activeSwap)return resumeSwap(activeSwap);
    $("open-dex").hidden=!operator;
    if(operator)$("open-dex").textContent="Open DEX in this tab";
    try {
      if (await (await import("./vault.mjs")).storage()) {
        $("setup").hidden = false;
        await import("./wallet.js");
        return;
      }
      $("welcome").hidden = $("wallet").hidden = false;
    } catch {
      $("status").textContent = "Wallet storage unavailable.";
    }
    return;
  }
  $("wallet-home").onclick=async()=>{
    await navigator.locks.request("paperclip-review",async()=>{
      const store=chrome.storage.session;
      const current=(await store.get("pending")).pending;
      if(JSON.stringify(current)===JSON.stringify(pending))await store.remove(["pending","reviewWindow","peerEvents"]);
    });
    await walletHome();
  };
  $("review").hidden = false;
  $("settings").hidden=true;
  if (pending.expires <= Date.now()) return discard();
  if(operator&&!reviewPort)reviewPort=chrome.runtime.connect({name:"review:"+pending.expires});
  $("wallet").hidden = false;
  if(operator&&pending.legs){
    $("wallet").hidden=true;
    const {smartReview}=await import("./smart-popup.mjs");
    // The quote is intentionally memory-only. Keep the worker awake
    // just while its short-lived review is visible.
    const pulse=setInterval(()=>{
      if(document.hidden||Date.now()>=pending.expires)return clearInterval(pulse);
      try{reviewPort.postMessage({type:"review-visible"})}catch{clearInterval(pulse)}
    },20000);
    return smartReview(pending,reviewKey,discard);
  }
  if(operator&&pending.offer&&!pending.offer.flexible){
    const o=checkOffer(pending.offer);
    const {low,high,outside}=tradeBounds(o);
    if(outside){
      $("message").textContent=BigInt(o.send)<minimumPayment(o.pay)
        ?"Too little "+o.pay+" to cover the minimum payment and fee. Choose a larger offer."
        :"No fill fits the wallet limits. Choose another offer.";
      $("summary").hidden=$("private-bid").hidden=$("read-only").hidden=true;
      $("discard").hidden=false;
      reviewTimer=setTimeout(()=>location.reload(),pending.expires-Date.now());
      return;
    }
    if(pending.requested&&(BigInt(pending.requested)<low||BigInt(pending.requested)>high)){
      $("message").textContent="This amount is outside the wallet limits. Review a new amount.";
      $("summary").hidden=$("private-bid").hidden=$("read-only").hidden=true;
      $("discard").hidden=false;
      amountEditor(pending);
      $("fill-size").open=true;
      reviewTimer=setTimeout(()=>location.reload(),pending.expires-Date.now());
      return;
    }
    if(o.variable||pending.invalidBudget||pending.budget)amountEditor(pending);
    if(pending.invalidBudget){
      $("message").textContent="Your budget is below the offer minimum or invalid. Nothing sent.";
      $("summary").hidden=$("private-bid").hidden=$("read-only").hidden=true;
      $("discard").hidden=false;
      reviewTimer=setTimeout(()=>location.reload(),pending.expires-Date.now());
      return;
    }
  }
  $("wallet").textContent = "Open wallet";
  $("wallet").onclick=$("wallet-home").onclick;
  if(operator&&pending.offer&&[pending.offer.get,pending.offer.pay].includes("XMR")){
    const {armed,fundedUtxo,privateEvm}=await import("./operator-peer.mjs");
    if(armed===false&&fundedUtxo===true&&privateEvm===true)
      return moneroReview(pending,peerEvents?.[pending.offer.id]);
  }
  if(pending.recipient){
    $("discard").hidden=false;
    $("summary").hidden=true;
    heading.textContent="Receiving account";
    $("message").textContent="Checking account signature…";
    try{
      const {verifyRecipient}=await import("./recipient.mjs");
      const {network,address,asset,role}=await verifyRecipient(pending,peerEvents);
      const paying=role==="pay";
      heading.textContent=paying?"Paying account":"Receiving account";
      if(!pending.offer)reviewRoute([asset],paying?"Payment address":"Receiving address");
      const receivingOffer=!paying&&pending.offer;
      const rows=[["Network",network],[paying?"Pay":"Receive",asset==="ETH"?"ETH":"Native USDC"],[receivingOffer?"Payout address":"Account",address]];
      let tooLate=false;
      if(pending.offer){
        const o=checkOffer(pending.offer);
        tooLate=!(await import("./peer.mjs")).hasOfferTime(o.expires);
        reviewRoute([o.pay,o.get],"Check account");
        // A failed or expired funding check must never substitute the full
        // maker amount for the selected fill in the verified account view.
        let fill=pending.requested?{...o,receive:pending.requested,send:String(paymentFor(o,pending.requested))}:o;
        const chain=paying?o.get:o.pay;
        if(!tooLate&&swapUtxo(chain)){
          try{
            const {reviewMarket}=await import("./trusted-input.mjs");
            ({fill}=await reviewMarket(pending,peerEvents[o.id]));
            await localDraft(pending,peerEvents[o.id]);
          }catch{rows.push(["Funding check","Unavailable for these terms"])}
        }
        rows.push([fill.receive===o.receive?"Full offer":pending.requested?"Selected fill":"Minimum fill",coin(fill.receive,o.get)+" "+label(o.get)],
          feeTiming(o.pay),
          ["Pay incl. 2%",offerCost(fill).gross+" "+label(o.pay)],
          ["Network costs",chain+" fees and "+(asset==="ETH"?"Ethereum":"Arc")+" gas excluded"],["Offer ID",o.id]);
      }
      if(pending.expires<=Date.now())return discard();
      showTerms(rows);
      $("summary").hidden=false;
      $("message").textContent=pending.offer?"Offer and address signed · Check the address is yours":"Address signed · Check it matches your wallet";
      const settlement=operator&&pending.offer&&evmPair(pending.offer)&&
        (await import("./operator-peer.mjs")).privateEvm;
      if(tooLate){
        $("read-only").textContent="Less than 2 minutes left. Choose a newer offer. No bid sent.";
      }else if(pending.offer){
        $("review").classList.add("receive-review","live-offer");
        $("read-only").textContent=$("private-bid").hidden?"This offer is unavailable for settlement. No funds moved.":
          !settlement?"Estimate only. This pair cannot be funded in this wallet.":
          paying?"Confirm the wallet you’ll use to fund the swap. You’ll see the deposit and gas amounts next.":
          "Confirm your payout address, then review the bid.";
        if($("draft").textContent==="Check balance and gas")
          $("read-only").textContent="Two public providers check your external and settlement addresses. No bid or payment is sent.";
      }else $("read-only").textContent="Check this address against your wallet. No funds moved.";
      reviewTimer=setTimeout(()=>location.reload(),pending.expires-Date.now());
    }catch{
      $("message").textContent="Account or offer verification failed. Reconnect and try again.";
    }
    return;
  }
  if (pending.offer) {
    let o;
    try {
      o = checkOffer(pending.offer);
    } catch {
      return discard();
    }
    $("review").classList.add("live-offer");
    reviewRoute([o.pay,o.get],"Offer review");
    heading.textContent = "Review offer";
    const selected=!o.flexible&&pending.requested?pending.requested:o.receive;
    const net=String(paymentFor(o,selected));
    $("message").textContent =
      (selected===o.receive?"Full offer":"Selected fill")+" estimate · Network fees excluded";
    const cost = offerCost({...o,send:net});
    showTerms([
      ["Total pay", cost.gross + " " + label(o.pay)],
      feeTiming(o.pay),
      ["Fee (2%)", cost.fee + " " + o.pay],
      ["For swap", coin(net, o.pay) + " " + o.pay],
      ["Receive", coin(selected, o.get) + " " + label(o.get)],
      ["Minimum", coin(o.minimum, o.get) + " " + o.get],
      ["Partial fills", o.variable ? "Yes" : "No"],
      ["Rate", o.flexible ? "Negotiable" : "Fixed"],
      ["Protocol", o.kind === 7 ? "EVM escrow" : "Adaptor signature"],
      [
        "Lock setting",
        reviewLock(o),
      ],
      [
        "Expires",
        new Date(o.expires * 1000)
          .toISOString()
          .slice(5, 19)
          .replace("T", " ") + " UTC",
      ],
      ["Offer ID", o.id],
    ]);
    $("summary").hidden = $("discard").hidden = false;
    reviewTimer=setTimeout(() => location.reload(), pending.expires - Date.now());
    const canPractice = [o.pay, o.get].sort().join("/") === "BTC/XBT" &&
        o.protocol === 9 && [1, 2].includes(o.unit);
    if ([5, 7].includes(o.kind)) {
      if (peerEvents) {
        const event = peerEvents[o.id];
        if (!event) {
          $("message").textContent = "No signed offer in snapshot · Network fees excluded";
          return;
        }
        $("message").textContent = "Checking signed offer…";
        try {
          const {verifyOfferEvent,utxoProtocol,hasOfferTime} = await import("./peer.mjs");
          const policy=await import("./lock-policy.mjs");
          const lockError=operator&&(policy.startRestriction(o)||policy.lockReason(o));
          if(lockError){
            await verifyOfferEvent(o,event);
            $("message").textContent="Contract lock unavailable";
            $("read-only").textContent=lockError;
            return;
          }
          if(operator&&!hasOfferTime(o.expires)){
            await verifyOfferEvent(o,event);
            $("message").textContent="Signed terms match · Less than 2 minutes left";
            $("read-only").textContent="Choose a newer offer. You need at least 2 minutes left to save a bid.";
            return;
          }
          if(operator&&evmPair(o)){
            const maker=await verifyOfferEvent(o,event);
            const {privateEvm}=await import("./operator-peer.mjs");
            const {compatible,evmOfferFill}=await import("./operator-capability.mjs");
            const paying=swapUtxo(o.get);
            if(privateEvm&&await compatible(o,event,maker,Math.floor(Date.now()/1000),true,pending.requested)){
              const fill=evmOfferFill(o,pending.requested), amount=offerCost(fill);
              $("review").classList.add("evm-preview");
              heading.hidden=true;
              showTerms([
                [fill.receive===o.receive?"You receive":pending.requested?"You receive · selected fill":"You receive · smallest fill",coin(fill.receive,o.get)+" "+label(o.get)],
                ["For swap",coin(fill.send,o.pay)+" "+label(o.pay)],
                ["Coordination fee (2%)",amount.fee+" "+label(o.pay)],
                feeTiming(o.pay),
                ["Total pay",amount.gross+" "+label(o.pay)],
                ["Lock",reviewLock(o)],
                ["Expires",new Date(o.expires*1000).toISOString().slice(5,19).replace("T"," ")+" UTC"]
              ]);
              const details=document.createElement("details"),title=document.createElement("summary"),id=document.createElement("code");
              title.textContent="Offer ID";
              id.textContent=o.id;
              details.append(title,id);
              $("summary").append(details);
              const step=paying?"Verify payer for this offer":"Verify address for this offer";
              $("read-only").textContent=paying?
                "Connect your EVM wallet on the DEX and choose “"+step+"”. No funds moved.":
                "On the DEX, connect your receiving wallet. Choose “"+step+"” and sign the address message. Then compare your payout address here.";
              $("discard").textContent="Back to offer";
              $("wallet").hidden=true;
            }else{
              $("read-only").textContent=!privateEvm?"This build supports offer review only.":
                !hasOfferTime(o.expires)?"Less than 2 minutes remain. Choose a newer offer.":
                "This offer’s price, lock or maker terms are outside the beta limits.";
            }
            $("message").textContent="Signed terms match · Network fees excluded";
            return;
          }
          if (operator && !o.flexible && o.get!=="XMR" && (o.pay==="XBT" || utxoProtocol(o.get,o.pay))) {
            $("summary").hidden = true;
            await operatorReview(o,event,pending);
            return;
          }
          await verifyOfferEvent(o,event);
          $("message").textContent = "Signed terms match · Network fees excluded";
          if(operator&&[o.get,o.pay].includes("XMR"))$("read-only").textContent="This build supports Monero offer review only.";
          if (!canPractice) return;
          $("practice").hidden = false;
          $("practice").onclick = async click => {
            if (!click.isTrusted || window !== top) return;
            $("practice").disabled = true;
            try {
              const {practice} = await import("./approval.mjs");
              paymentDialog(practice(checkOffer(o), pending.expires), pending);
            } catch {
              $("practice").disabled = false;
              $("result").textContent = "Cannot simulate this payment. Check offer expiry and minimum fee.";
            }
          };
        } catch {
          $("message").textContent = "Offer verification failed. Refresh the order book.";
          return;
        }
      }
      if (!canPractice) return;
      $("sign-test").hidden = false;
      $("read-only").hidden = true;
      $("rehearse").onclick = async () => {
        const button = $("rehearse");
        button.disabled = true;
        $("result").textContent = "Checking lock and refund signatures…";
        try {
          const {rehearse} = await import("./rehearsal.mjs");
          const {chain} = await rehearse(checkOffer(o));
          $("result").textContent = chain + "/" + o.pay + " test passed. Claim and refund signatures checked on both sides with test keys. No bid sent.";
        } catch {
          $("result").textContent = "Signature test failed. Check the lock and offer expiry. No bid sent.";
        } finally {
          button.disabled = false;
        }
      };
    }
    return;
  }
  const t = pending.ticket,
    p = checkTicket(t);
  $("message").textContent =
    "Estimate only. Check the amounts and fees.";
  for (const [k, v] of [
    ["You pay", t.amount + " " + label(t.pay)],
    ["Fee (2%)", p.fee + " " + t.pay],
    ["Swap amount", p.net + " " + t.pay],
    ["Rate", t.rate + " " + t.get + "/" + t.pay],
    ["Receive", p.receive + " " + label(t.get)],
    ["Minimum", t.min + " " + label(t.get)],
  ]) {
    const row = document.createElement("div"),
      val = document.createElement("b");
    val.textContent = v;
    row.append(k, val);
    $("summary").append(row);
  }
  $("summary").hidden = $("discard").hidden = false;
  reviewTimer=setTimeout(() => location.reload(), pending.expires - Date.now());
}
render();
