import {moneroFundingStatus,refundNotice,renderProgress,stageTitle} from "./operator-progress.mjs";
import {depositKey,depositPending} from "./settlement-deposit.mjs";
import {getAddress} from "./evidence/ethers.js";
import {feePreview} from "./operator-fees.mjs";
import {syncProgress} from "./sync-progress.mjs";

const names={XMR:"XMR",BTC:"BTC",LTC:"LTC",XBT:"XBT",ETH:"ETH",USDC:"USDC (Arc)"};
const units=coin=>coin==="XMR"?12:8;
const atoms=value=>{
  if(typeof value!=="string"||!/^(0|[1-9][0-9]{0,77})$/.test(value))throw Error("Invalid amount");
  return BigInt(value);
};
function amount(value,digits){
  const n=atoms(value).toString().padStart(digits+1,"0");
  return (n.slice(0,-digits)+"."+n.slice(-digits)).replace(/\.?0+$/,"");
}
const address=value=>typeof value==="string"&&/^0x[0-9a-fA-F]{40}$/.test(value)&&BigInt(value)>0n;
// The parent supplies its trusted click, wallet session and swap lock wrappers.
// Never retain raw wallet material between review and approval.
export function renderMonero({row,account,body,status,run,act,el,field,button,returnToList,enabled,watchDraft,watchProgress,detail,reviewRequested}){
  const {pay,asset,stage,historyOnly,settlementAccount:wallet}=row;
  const draft=stage==="draft",payer=pay==="XMR",other=payer?asset:pay;
  const network=other==="ETH"?"Ethereum":other==="USDC"?"Arc":null;
  const returning=row.returnOnly===true;
  const badge=returning&&network?network:"Monero";
  const inFlight=returning&&["evm withdraw pending","evm withdraw submitted"].includes(stage);
  const settled=stage==="recovered"||stage===asset+" received"||stage==="owner refunded";
  const finished=stage==="funding expired"||stage==="draft cancelled"||returning&&row.evmComplete===true||settled&&(!network||row.evmComplete!==false);
  const attention=stage==="counterparty swipe";
  const active=!historyOnly&&!finished&&!attention&&row.autoUntil>Date.now();
  const fundingStatus=moneroFundingStatus(row);
  const watchingLate=fundingStatus?.watching===true;
  const xmrDraft=draft&&payer&&!returning&&!active&&!historyOnly&&enabled;
  const beforeAcceptance=!returning&&(draft||stage==="awaiting maker");
  const pastDeadline=()=>beforeAcceptance&&!(row.expires*1000>Date.now());
  const expired=pastDeadline();
  const menu=title=>{
    const box=el("details","","swap-menu");
    box.append(el("summary",title));
    body.append(box);
    return box;
  };
  const note=(text,warn=false)=>el("p",text,warn?"approval-warning":"settle-note");
  if(!body.querySelector(".swap-heading")){
    const heading=el("div","","swap-heading");
    heading.append(el("h3",names[pay]+" → "+names[asset]),
      button("‹ Swaps",e=>{if(e.isTrusted)returnToList(row)},"swap-back"));
    body.append(heading);
  }
  const returned=returning&&finished&&row.receipt==="EVM transaction finalized";
  const title=returning?(finished?(returned?"Balance returned":"Expired bid closed"):
    inFlight?(stage.endsWith("submitted")?"Return submitted":"Return pending"):"Bid expired"):stageTitle(stage,other);
  const compact=draft||expired||returning||stage==="draft cancelled";
  const card=compact?el("section","","swap-progress"+(finished?" settled":expired||returning&&!active?" attention":"")):
    renderProgress(row,{el,button});
  if(compact){
    const head=el("div");
    head.append(el("strong",expired?"Bid expired":title),
      el("small",historyOnly?"View only":finished?"Closed":active?"Automatic":badge));
    card.append(head);
  }
  body.append(card);
  watchProgress?.(card);
  const values=el("div","","swap-values");
  if(returning){
    if(!network||!wallet||payer===(asset==="XMR")){
      body.append(note("Could not verify the return account.",true));
      return;
    }
    const coin=other+" on "+network;
    const explanation=returned?"The unused "+coin+" was returned to the saved address.":
      finished?"The bid expired. No return transaction was recorded for "+coin+".":
      inFlight?"The bid expired. The wallet prepared a return of the unused "+coin+" to the saved address.":
      "This bid expired without a swap. Any unused "+coin+" can go back to the saved address.";
    body.append(note(explanation));
  }else if(!expired&&stage!=="funding expired"&&!row.makerRefund&&row.receipt!=="Unfunded swap refunded"){
    for(const [caption,quantity,coin] of [["You pay",row.send,pay],["Receive before fees",row.receive,asset]]){
      const leg=el("div","","token-leg"),token=el("span","","token-label"),icon=el("img");
      icon.src=coin+".png";icon.alt="";
      token.append(icon,names[coin]);
      leg.append(el("small",caption),el("strong",amount(quantity,units(coin))),token);
      values.append(leg);
    }
    body.append(values);
  }
  const review=el("section","","lock-scope swap-terms");
  review.hidden=true;
  body.append(review);
  if(historyOnly)body.append(note("Restored record. Later payments may be missing. Check both chains before sending any funds.",true));
  else if(attention)body.append(note("The counterparty spent the timed-out lock. Check both chains and your latest backup before taking further action.",true));
  else if(active){
    const live=el("section","","swap-live");
    live.append(el("strong",watchingLate?"Monitoring for a late lock":returning?"Automatic return approved":"Automatic settlement approved"),
      el("p",watchingLate?"Keep the browser open and wallet unlocked. No new lock will be sent.":inFlight?"The wallet checks for confirmation automatically.":
        returning?"The wallet automatically returns any balance left after the network fee.":
        "Keep the browser open and the wallet unlocked for settlement or recovery."),
      el("small","Approved until "+new Date(row.autoUntil).toLocaleString()));
    const scope=el("section","","swap-active");
    const cutoff=refundNotice(row);
    if(cutoff)live.append(note(cutoff,true));
    else if(asset==="XMR"&&!returning&&!watchingLate)live.append(note("Keep this device awake. A missed refund deadline can cost you funds."));
    scope.append(live);
    body.append(scope);
  }else if(!finished&&!expired&&!enabled)body.append(note("Review only. Swap approvals are off.",true));
  if(stage==="funding expired"&&!historyOnly)body.append(note(row.conflictTxid?
    "Another confirmed "+pay+" transaction spent funds needed for this lock. The swap can no longer start.":
    "The bid expired before the wallet sent the "+pay+" lock. No swap fee was paid."));
  else if(fundingStatus&&!historyOnly)body.append(note(fundingStatus.note,row.receipt==="Submission uncertain"));
  else if(row.receipt&&(returning?inFlight:compact||row.receipt.endsWith("uncertain")))body.append(note(row.receipt.replace(/^EVM /,network+" "),row.receipt.endsWith("uncertain")));
  const info=network&&menu("Settlement account · "+network);
  function accountDetails(d){
    if(d.chain!==(other==="ETH"?1:5042))return;
    if(address(d.address))field("Settlement address",d.address,info);
    if(address(d.external))field(returning?"Return address":payer?"External payout address":"External funding address",d.external,info);
  }
  if(info){
    info.hidden=!wallet||xmrDraft;
    if(wallet)accountDetails(wallet);
  }
  const records=menu("Swap details and recovery");
  if(row.conflictTxid){
    field("Unfunded lock ID",row.lock,records);
    field("Confirmed "+pay+" spend ID",row.conflictTxid,records);
  }
  if(stage!=="funding expired"&&!fundingStatus&&row.receipt&&!compact&&!row.receipt.endsWith("uncertain"))records.append(note(row.receipt));
  for(const [label,value] of [["Bid ID",row.bid],["Offer ID",row.offer]]){
    if(value)field(label,value,records);
  }
  records.append(note("Keep your recovery words and the latest encrypted swap backup. Restored swaps are view only."));
  if(historyOnly||finished||attention||!enabled||active&&(!beforeAcceptance||!network))return;

  const fundable=network&&draft&&wallet&&!active&&!returning&&row.approvals&&!row.route;
  let followingDeposit=false;
  const monitor=typeof watchDraft==="function"&&(!!network||xmrDraft);
  // A direct review has already requested costs. Browsing an old draft in
  // activity still requires a click before starting a wallet scan.
  let watching=monitor&&(!!network||reviewRequested&&xmrDraft)&&(beforeAcceptance||returning);
  let expiryTimer,reading=0,waiting=watching&&!active&&(returning||draft),checkFees,approval;
  let nextXmrRead=0,checkXmrBalance=false;
  function depositView(show){
    if(!fundable)return;
    card.querySelector("strong").textContent=title;
    card.hidden=values.hidden=show;
    review.classList.toggle("deposit-view",show);
  }
  // Expiry can change the kind of approval without changing the journal revision.
  // Retire the old controls, then let the freshly read row select the next view.
  function retireBid(){
    depositView(false);
    ++reading;
    waiting=false;
    clearTimeout(expiryTimer);
    checkFees?.remove();
    approval?.remove();
    values.remove();
    review.replaceChildren();
    review.hidden=true;
    card.querySelector("strong").textContent="Bid expired";
    card.querySelector("ol")?.remove();
    card.classList.remove("in-flight");
    card.classList.add("attention");
    if(xmrDraft&&info)info.hidden=true;
    status.textContent=network&&monitor&&detail?"Checking the saved bid…":"Bid expired. Reopen the saved swap to refresh.";
  }
  const depositFocused=()=>review.contains(document.activeElement)||document.activeElement===status;
  function checkingDeposit(approved){
    const focused=depositFocused();
    depositView(false);
    clearTimeout(expiryTimer);
    waiting=watching;
    checkFees.hidden=true;
    review.hidden=false;
    const heading=card.querySelector("strong");
    heading.textContent=approved?"Swap approved":"Checking deposit";
    review.replaceChildren(note(approved?"Your bid will start automatically once the deposit is final and the approved limits still fit.":
        "Check your external wallet for the transfer. Don’t send another deposit."));
    if(focused){
      heading.tabIndex=-1;
      heading.focus();
    }
    status.textContent="";
  }
  function fundingButton(quote,expires){
    const hint=note("Confirm the transfer in your wallet. Once the deposit is final, Paperclip sends the bid over public Nostr and settles automatically.");
    hint.role="status";
    const send=act(payer?"Fund gas & approve swap":"Fund & approve swap",async(raw,current)=>{
      const valid=()=>current()&&send.isConnected&&Date.now()<expires;
      if(!valid())return;
      const {fundMonero}=await import("./operator-xmr-auto.mjs");
      status.textContent="";
      hint.textContent="Rechecking the offer, balance and gas…";
      try{
        const result=await fundMonero(raw,row,quote,valid);
        if(!current()||!send.isConnected)return;
        if(result==="connect")hint.textContent="Reconnect your "+network+" wallet on the DEX tab and try again.";
        else if(result==="declined")hint.textContent="Transfer declined. No bid sent.";
        else if(result==="expired"||result==="invalid")throw Error();
        else{
          followingDeposit=result==="approved";
          checkingDeposit(followingDeposit);
        }
      }catch{
        if(!current()||!send.isConnected)return;
        send.remove();
        hint.textContent="Couldn’t confirm the offer and funding limits. Checking again…";
        nextXmrRead=0;
      }
    },review);
    send.classList.add("deposit-approve");
    review.append(hint,el("small","Auto-checking · Bid closes at "+new Date(row.expires*1000).toLocaleTimeString(),"deposit-deadline"));
  }
  const showQuote=async(raw,current,automatic=false)=>{
    const request=++reading;
    const live=()=>request===reading&&current()&&review.isConnected;
    if(!live())return;
    if(pastDeadline())return retireBid();
    if(returning&&!inFlight){
      waiting=watching;
      nextXmrRead=0;
      card.classList.add("attention");
      card.querySelector("small").textContent=badge;
    }
    if(xmrDraft){
      nextXmrRead=Infinity;
      checkFees.disabled=true;
    }
    if(!automatic||review.hidden)status.textContent=returning?"Checking the unused balance…":"Checking balances and fee limits…";
    try{
      const {quoteMonero,approveMonero,checkReturn}=await import("./operator-xmr-auto.mjs");
      if(!live())return;
      if(fundable){
        const {depositBids}=await chrome.storage.session.get("depositBids");
        if(!live())return;
        const pending=depositBids?.[row.offer];
        if(pending?.monero&&pending.bid===row.bid&&pending.revision===row.revision&&pending.until>Date.now()){
          followingDeposit=true;
          return checkingDeposit(true);
        }
      }
      const progress=sample=>{
        if(!live()||!xmrDraft||!review.hidden&&automatic)return;
        const {detail,total}=syncProgress(sample);
        status.textContent=total?"Monero sync · "+detail:detail;
      };
      const quote=returning&&!inFlight?await checkReturn(raw,row,live):
        await quoteMonero(raw,row,account,undefined,undefined,progress);
      if(!live())return;
      if(pastDeadline())return retireBid();
      const {chain,xmrFee,id,until}=quote;
      const expires=beforeAcceptance?Math.min(until,row.expires*1000):until;
      if(!id||!Number.isSafeInteger(until)||!Number.isSafeInteger(expires)||expires<=Date.now()||
        (chain.returnOnly??false)!==returning||!returning&&!atoms(xmrFee)||chain.offer!==row.offer||chain.bid!==row.bid)throw Error();
      clearTimeout(expiryTimer);
      let used=false;
      function expire(){
        expiryTimer=setTimeout(()=>{
          if(used||!review.isConnected)return;
          if(pastDeadline())return retireBid();
          depositView(false);
          approval?.remove();
          if(xmrDraft&&info)info.hidden=true;
          checkFees.hidden=false;
          checkFees.textContent=returning?"Review return again":"Review fees again";
          review.replaceChildren(el("small","Quote expired. "+checkFees.textContent+"."));
        },Math.max(0,expires-Date.now()));
      }
      const costs=el("div","","swap-limits");
      function cost(label,value,coin,digits=units(coin)){
        const line=el("div",label,"approval-line");
        line.append(el("b",amount(value,digits)+" "+names[coin]));
        costs.append(line);
      }
      if(network){
        // A resumed swap can already have its principal locked.
        const missing=atoms(chain.required)-atoms(chain.available);
        if(atoms(chain.shortfall)!==(missing>0n?missing:0n)||chain.asset!==other||
          chain.chain!==(other==="ETH"?1:5042)||chain.owner!==!payer||
          !address(chain.address)||!address(chain.external)||chain.address.toLowerCase()===chain.external.toLowerCase()||
          wallet&&(wallet.address!==chain.address||wallet.chain!==chain.chain||wallet.external!==chain.external))
          throw Error();
      }
      if(fundable){
        const pending=await depositPending(depositKey(wallet),chain);
        if(!live())return;
        if(pending)return checkingDeposit(false);
      }
      depositView(false);
      const charge=returning?0n:network&&payer?feePreview(pay,row.send).amount:atoms(chain.charge);
      if(charge)cost("Coordination fee · 2%",String(charge),pay,network&&!payer?18:units(pay));
      if(!returning)cost("Max XMR fee per transfer",xmrFee,"XMR");
      // Once a balance has been quoted, a partial or missing refresh must
      // never unlock claim-gas funding or approval.
      if(xmrDraft&&("xmrRequired" in quote||"xmrAvailable" in quote||"xmrShortfall" in quote))checkXmrBalance=true;
      if(checkXmrBalance){
        const required=atoms(quote.xmrRequired),available=atoms(quote.xmrAvailable);
        const shortfall=atoms(quote.xmrShortfall);
        if(required!==atoms(row.send)+charge+atoms(xmrFee)||
          shortfall!==(required>available?required-available:0n))throw Error();
        cost("Spendable XMR",quote.xmrAvailable,"XMR");
        cost("Total required incl. fees",quote.xmrRequired,"XMR");
        if(shortfall){
          checkFees.hidden=false;
          cost("XMR shortfall",quote.xmrShortfall,"XMR");
          if(info)info.hidden=true;
          if(monitor){
            waiting=true;
            if(!watching){
              watching=true;
              watchDraft(refresh,0);
            }
          }
          review.hidden=false;
          review.replaceChildren(costs,el("p","Only unlocked XMR is spendable. "+
            (waiting?"The wallet rechecks automatically.":"Check again when more XMR is available.")));
          checkFees.textContent="Check balance again";
          status.textContent="";
          expire();
          return;
        }
      }
      if(info&&info.hidden){
        if(!info.querySelector("code"))accountDetails(chain);
        info.hidden=false;
      }
      if(returning){
        const balance=atoms(chain.available),fee=atoms(chain.maxTotalFee),net=atoms(chain.returnAmount);
        if(!fee||chain.principal!=="0"||chain.charge!=="0"||chain.required!=="0"||
          chain.total!==chain.maxTotalFee||chain.networkFee!==chain.total||
          net!==(balance>fee?balance-fee:0n)||chain.index!==wallet.index)throw Error();
        cost("Confirmed balance",chain.available,other,18);
        if(balance||inFlight)cost("Max network fee",chain.maxTotalFee,other,18);
        if(!net&&!inFlight){
          review.hidden=false;
          review.replaceChildren(costs,el("p",balance?"Nothing remains after reserving the maximum network fee.":
            quote.empty?"No funds to return. Find this bid under Finished.":quote.pending?
              "Deposit unconfirmed. Do not send more funds. Check again after confirmation.":"No confirmed balance to return."));
          if(quote.empty){
            card.classList.remove("attention");
            card.querySelector("small").textContent="Finished";
            nextXmrRead=Date.now()+540000;
            checkFees.hidden=false;
          }
          checkFees.textContent="Check balance again";
          status.textContent="";
          if(!quote.empty)expire();
          return;
        }
        if(!inFlight)cost("Estimated return",chain.returnAmount,other,18);
      }else if(network){
        cost("Max gas per transaction",chain.maxTotalFee,other,18);
        cost("Total gas budget",chain.networkFee,other,18);
        if(atoms(chain.shortfall)>0n){
          waiting=watching&&draft;
          cost("Confirmed balance",chain.available,other,18);
          cost("Deposit needed",chain.shortfall,other,18);
          review.hidden=false;
          if(fundable){
            checkFees.hidden=true;
            depositView(true);
            const title=el("div","","deposit-title");
            title.append(el("strong",payer?"Fund claim gas":"Fund your swap"),el("span",network));
            const total=el("div","","deposit-amount"),icon=el("img");
            icon.src=other+".png";icon.alt="";
            total.append(icon,el("span",payer?"Claim gas only":"Send from wallet"),
              el("b",amount(chain.shortfall,18)+" "+other));
            const details=el("details","","swap-menu");
            details.open=!!review.querySelector("details[open]");
            details.append(el("summary","Fees and balance"),costs);
            const line=(label,value)=>{
              const item=el("div",label,"approval-line");
              item.append(el("b",value));return item;
            };
            const short=a=>getAddress(a).slice(0,8)+"…"+getAddress(a).slice(-6);
            const focused=depositFocused();
            review.replaceChildren(title,total,line("From",short(chain.external)),
              line("Swap amount",amount(row.send,units(pay))+" "+names[pay]),
              line("Receive before fees",amount(row.receive,units(asset))+" "+names[asset]),details);
            field("To settlement - check in your wallet",getAddress(chain.address),review);
            fundingButton(quote,expires);
            // A refreshed quote can change the deposit. Keep focus off the new funding button.
            if(focused)details.querySelector("summary").focus();
            status.textContent="";
            expire();
            return;
          }
          const reason=payer?"Fund the claim gas. ":"";
          const hint=waiting?"Balance updates automatically. Wait for confirmation before sending more.":
            "Check the balance again after the deposit confirms.";
          review.replaceChildren(costs,el("p",reason+"Send only "+other+" on "+network+". "+hint));
          field("Settlement address · "+network,chain.address,review);
          checkFees.textContent="Check balance again";
          status.textContent="";
          expire();
          return;
        }
        if(!payer)cost(draft?"Maximum debit":"Full swap limit",chain.total,other,18);
      }else{
        // Payout and recovery fees come out of the lock. Only the funding
        // fee and the coordination charge increase the initial debit.
        const funding=atoms(chain.fundingFee);
        if(chain.coin!==other||chain.feeAsset!==pay||atoms(chain.total)!==atoms(row.send)+charge+funding)
          throw Error();
        if(!payer)cost("Lock fee",chain.fundingFee,other);
        cost(payer?"Max payout fee":"Max recovery fees",chain.payoutLimit,other);
        if(!payer)cost("Maximum debit",chain.total,pay);
      }
      if(!returning&&payer&&!checkXmrBalance)cost("Max XMR debit",String(atoms(row.send)+charge+atoms(xmrFee)),"XMR");
      const deadline=el("small","Quote valid until "+new Date(expires).toLocaleTimeString());
      waiting=false;
      review.hidden=false;
      if(returning){
        review.replaceChildren(costs);
        field("Return address · "+network,chain.external,review);
        review.append(el("p",inFlight?"Resume checking the existing return. The wallet may resend the same signed transaction.":
          "Approve returning the unused balance after network fees. This will not place a new bid."),deadline);
      }else review.replaceChildren(costs,el("p",(draft?"Approve this bid and automatic settlement. ":"Resume automatic settlement. ")+
        "Paperclip can sign and send locks, payouts and refunds for this swap only."),
        el("p","Keep this browser open and unlocked. Missing a refund deadline can cost you funds. Imported backups are view only.","swap-session"),deadline);
      status.textContent="";
      checkFees.hidden=true;
      const label=returning?(inFlight?"Resume return":"Approve return"):draft?"Approve swap":"Resume automatic settlement";
      approval=run(label,async(key,current)=>{
        const valid=()=>current()&&review.isConnected&&request===reading&&Date.now()<expires;
        if(used||!valid())return returning?"Quote expired. Review return again.":"Quote expired. Review fees again.";
        used=true;
        await approveMonero(key,row,account,quote,valid);
        return returning?"Automatic return approved.":"Swap approved. Keep the browser open for automatic settlement.";
      });
      approval.classList.add("approve-swap");
      expire();
    }catch(error){
      if(!live())return;
      if(pastDeadline())return retireBid();
      clearTimeout(expiryTimer);
      const focused=fundable&&review.contains(document.activeElement);
      depositView(false);
      checkFees.hidden=false;
      if(xmrDraft&&info)info.hidden=true;
      review.replaceChildren();
      if(draft&&!payer&&!network&&error?.code==="XMR_LOCK_BUDGET")
        status.textContent="No bid sent. Leave room for the "+pay+" lock fee and change. Use Max again or lower the amount on the DEX.";
      else if(draft&&!payer&&!network&&error?.code==="XMR_LOCK_INPUTS")
        status.textContent="No bid sent. Not enough available "+pay+" with six confirmations. Check your balance or lower the amount.";
      else status.textContent="Could not verify balances and fees. "+(waiting?"Retrying automatically.":
        "Check "+(payer?"Monero and ":"")+names[other]+" in Connections and try again.");
      if(focused){
        status.tabIndex=-1;
        status.focus();
      }
    }finally{
      if(xmrDraft&&request===reading){
        // Focus events can wake the parent watcher between its regular ticks.
        nextXmrRead=Date.now()+30000;
        checkFees.disabled=false;
      }
    }
  };
  if(row.resumePending&&!active&&!expired&&watchDraft&&detail){
    const start=Date.now();
    status.textContent="Restoring approved settlement…";
    watchDraft(async(raw,live)=>{
      const {resumeDrafts}=await import("./operator-peer.mjs");
      const [latest]=await resumeDrafts(raw,row.offer);
      if(!live()||!review.isConnected||latest?.offer!==row.offer||latest.bid!==row.bid)return;
      if(latest.autoId||!latest.resumePending||latest.revision!==row.revision)
        return detail(latest,returnToList);
      if(Date.now()-start>=45000&&!checkFees){
        status.textContent="Automatic resume is still pending. Retrying in the background.";
        checkFees=act("Review saved limits",showQuote);
      }
    },0);
    return;
  }
  if(!expired&&!active)checkFees=act(returning?"Review return":"Review fees",showQuote);
  async function refresh(raw,live){
    if(!live()||!review.isConnected)return;
    if(pastDeadline()){
      retireBid();
      if(!network||!detail)return;
      try{
        const {resumeDrafts}=await import("./operator-peer.mjs");
        if(!live())return;
        const [latest]=await resumeDrafts(raw,row.offer);
        if(!live()||!review.isConnected)return;
        if(latest?.offer===row.offer&&latest.bid===row.bid&&latest.monero&&
          (latest.returnOnly===true||latest.stage!==stage||latest.revision!==row.revision)){
          status.textContent="";
          detail(latest,returnToList);
        }else status.textContent="Waiting for the saved bid to refresh.";
      }catch{
        if(live()&&review.isConnected)status.textContent="Could not refresh the saved bid. Retrying automatically.";
      }
    }else if(waiting){
      if(fundable&&followingDeposit&&detail){
        const {resumeDrafts}=await import("./operator-peer.mjs");
        const [latest]=await resumeDrafts(raw,row.offer);
        if(!live()||!review.isConnected)return;
        if(latest?.bid===row.bid&&(latest.revision!==row.revision||latest.stage!==row.stage||latest.autoId))
          return detail(latest,returnToList);
      }
      if(Date.now()>=nextXmrRead)await showQuote(raw,live,true);
    }
  }
  if(watching)watchDraft(refresh,0);
}
