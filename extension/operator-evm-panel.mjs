import {startRestriction} from "./lock-policy.mjs";
import {depositKey,depositPending,requestDeposit} from "./settlement-deposit.mjs";
import {formatEther,getAddress} from "./evidence/ethers.js";
import {operatorSession} from "./recovery.mjs";
import {feePreview} from "./operator-fees.mjs";
import {receiveCard} from "./receive-card.mjs";
import {fundingStillFits} from "./operator-evm-gas.mjs";
import {fundingQuote,planAction,executeAction,checkStatus,cancelDraft} from "./operator-evm.mjs";

const when=value=>new Date(value*1000).toLocaleString();
export function showSettlement(r,ui){
  const {el,button,act,run,approve,body,status,clear,header,field,amount,identifiers,saveLockBackup,reviewSwap,watchDraft,overview,quote,back}=ui;
  const {stage,offer,settlementAccount:d}=r,eth=d.chain===1;
  const paying=["ETH","USDC"].includes(r.pay),utxo=paying?r.asset:r.pay;
  const title={lock:"Lock payment",release:"Release escrow",claim:"Claim payment",refund:"Refund payment",
    notice:"Notify maker",fee:"Pay coordination fee",withdraw:"Transfer to wallet",payout:"Collect "+utxo};
  const paused=startRestriction({pay:r.pay,get:r.asset,lock:r.lockDuration});
  const assisted=!paying&&r.gasRequested;
  const asset=eth?"ETH":"USDC",chain=eth?"Ethereum":"Arc",network=chain+" · "+d.chain;
  if(!["XBT","BTC","LTC"].includes(utxo)||(paying?r.pay:r.asset)!==asset||d.chain!==(eth?1:5042))return;
  const coin=n=>formatEther(n).replace(/\.0$/,"")+" "+asset;
  const networkWarning=eth?"Send only ETH on Ethereum mainnet.":"Send only native USDC on Arc. USDC on Ethereum will not count.";
  const step=el("article","","settle-step");
  const note=(text,warn=false)=>step.append(el("p",text,warn?"approval-warning":"settle-note"));
  const line=(label,value,highlight=false)=>{
    const row=el("div",label,"approval-line"+(highlight?" settle-key":""));
    row.append(el("b",value));step.append(row);
  };
  const detail=(label,value)=>field(label,value,step);
  const message=msg=>{status.textContent=msg};
  const menu=(label,parent=body)=>{
    const details=el("details","","swap-menu");
    details.append(el("summary",label));parent.append(details);return details;
  };
  body.append(step);
  const info=menu("Settlement account · "+chain);
  info.classList.add("settle-info");
  info.append(el("p","Your DEX recovery words restore this address. Keep an encrypted swap backup. Any remaining balance goes to your selected external wallet after settlement.","settle-note"));
  if(stage==="escrow review"||stage==="awaiting escrow release"||stage==="owner locked"){
    info.append(el("p",networkWarning,"approval-warning"));
    deposit(info);
  }else if(stage==="draft"&&paying)info.append(el("p","Use Check balance and gas before depositing.","settle-note"));
  else field("Settlement address",getAddress(d.address),info);

  field("DEX recovery path","m/44'/60'/"+(eth?1:2)+"'/0/"+d.index,identifiers);
  if(r.evmHash)field("EVM transaction",r.evmHash,identifiers);
  if(r.payoutHash)field(utxo+" payout",r.payoutHash,identifiers);
  if(r.transferHash)field("Pending transfer",r.transferHash,identifiers);
  if(r.withdrawal)field("Last withdrawal",r.withdrawal,identifiers);
  if(r.feePaid)field("Coordination fee paid",r.feePaid,identifiers);
  const until=r.evmStart&&r.duration?r.evmStart+r.duration:0;
  if(until){
    const deadlines=menu("Escrow deadlines",info);
    for(const [label,i] of [["First window ends",0],["Late refund starts",1],["Final claim window starts",2]]){
      const row=el("div",label,"approval-line");row.append(el("b",when(until+i*r.duration)));deadlines.append(row);
    }
  }
  info.append(identifiers);
  function reviewPage(label,route=network){
    clear();
    const heading=el("strong",label,"approval-step");
    heading.tabIndex=-1;
    step.replaceChildren(heading);
    step.classList.add("settle-review");
    body.append(header,step);
    line("Network",route);
    // Start each new review at its terms, even when opened from a scrolled popup.
    heading.focus({preventScroll:true});
    header.scrollIntoView({block:"start"});
  }
  function deposit(where){
    const card=receiveCard(asset,getAddress(d.address),asset+" on "+chain,document.createDocumentFragment(),
      (name,fn,cls)=>button(name,e=>{if(e.isTrusted)fn(e.currentTarget)},cls),el);
    card.classList.add("settle-deposit");
    where.append(card);
  }

  let txt,hash;
  const optional=label=>{
    const box=el("label",label),input=el("input");input.autocomplete="off";input.spellcheck=false;
    box.append(input);return {box,input};
  };
  function review(action,label=title[action]){
    act(label,async(raw,live)=>{
      const backup=action==="lock"?await saveLockBackup(raw,r,live):undefined;
      if(!live()||action==="lock"&&!backup)return;
      message("Checking the swap and network evidence…");
      let rev;
      try{rev=await planAction(raw,r,live,action,txt?.value.trim(),backup)}
      catch(error){
        if(action==="claim"&&error.message==="Waiting for claim gas")
          return message("Waiting for the maker’s claim gas. Recheck after it arrives. Keep an eye on the claim deadline.");
        return message(({lock:"Couldn’t verify escrow. Check the finalized balance and offer deadline.",
          claim:"Claim unavailable. Check escrow release, "+utxo+" confirmations, gas and the claim window.",
          refund:r.anchored?"Refund unavailable. Check the escrow window. An early refund also requires a complete "+utxo+" scan with no matching lock.":
            "Refund unavailable. Check the late refund window and the maker’s claim.",
          release:"Release not verified. The wallet checks the "+utxo+" output, six confirmations, escrow state and gas. No payment was released by this check.",
          withdraw:"No available balance after gas, or a payment still needs confirmation.",
          payout:"Could not verify the finalized claim and unspent "+utxo+" output."})[action]||"Could not verify this review. Refresh the swap status.");
      }
      if(!live())return;
      const p=rev.plan??rev,isNotice=action==="notice",isPayout=action==="payout";
      if(p.xbtScan&&(!r.anchored||p.xbtScan[utxo]?.chain!==utxo))return message("Unexpected refund evidence. Refresh the swap status.");
      const signOnly=isPayout&&p.action==="sign";
      reviewPage(title[action],isPayout?utxo:isNotice?"Nostr · "+chain+" lock":network);
      if(backup)note("Encrypted backup verified and saved on this device.");
      if(isNotice){
        detail("Finalized escrow lock",p.lock);
        detail("Encrypted event",p.eventId);
        note("The maker receives the lock details. Public relays can observe timing. No payment will be sent.");
      }else if(isPayout){
        line(utxo+" to your DEX wallet",amount(p.amount),true);
        line(utxo+" network fee",amount(p.fee));
        const details=menu("Transaction details",step);
        field("Receive script",p.destination,details);
        if(p.txid)field("Transaction ID",p.txid,details);
        note(signOnly?"Signing saves the payout locally. Broadcast requires another approval.":"Only the reviewed "+utxo+" payout will be sent. Broadcast cannot be undone.",!signOnly);
      }else{
        const transfer=action==="fee"||action==="withdraw";
        const gas=BigInt(p.gasCost??p.cost??rev.fees.maxTotalFee);
        line(action==="release"?"Escrow amount":title[action],transfer?coin(p.amount):amount(paying?r.send:r.receive)+" "+asset,true);
        line("Maximum gas cost",coin(gas));
        if(transfer||action==="lock")line("Maximum debit",coin(BigInt(transfer?p.amount:p.value)+gas));
        detail("From",getAddress(d.address));
        detail(transfer?"Destination":"BasicSwap escrow",getAddress(p.destination??p.contract));
        if(p.xbt)field("Verified "+utxo+" lock",p.xbt,menu("Transaction details",step));
        if(p.xbtScan)line(utxo+" scan","No lock found through block "+p.xbtScan[utxo].height);
        if(transfer)note((action==="fee"?"This pays the 2% coordination fee.":"Check the destination against your selected wallet.")+" Broadcast cannot be undone.",true);
        if(action==="lock")note("This locks the payment on-chain. After confirmation, notify the maker from this wallet.",true);
        if(action==="claim"||action==="refund")note("Broadcast reveals your swap share. Once sent, the other party may spend the "+utxo+".",true);
        if(action==="release")note("The maker can claim immediately after release.",true);
      }
      approve(isNotice?"Approve relay message":signOnly?"Sign payout":isPayout?"Broadcast payout":"Sign and broadcast",async(key,valid)=>{
        await executeAction(key,r,valid,action,rev);
        return isNotice?"Relay acknowledged.":signOnly?"Payout signed locally.":"Submitted. Check confirmation before taking another action.";
      });
    });
  }
  function confirm(label){
    run(label,async(raw,live)=>{
      try{
        await checkStatus(raw,r,live,{hash:hash?.value.trim(),xbtTxid:txt?.value.trim()});
        return "Confirmation verified.";
      }catch{return "Waiting for matching finalized evidence. Check both locks before retrying."}
    });
  }
  function budget(label="Check balance and gas",parent){
    if(label==="Check balance and gas")note("Checking gas shares your settlement and external addresses with two public "+chain+" providers.");
    act(label,async(raw,live)=>{
      if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})){
        if(!step.querySelector(".allow-helper"))step.append(button("Allow storage",async e=>{
          if(!e.isTrusted||!live())return;
          if(await chrome.permissions.request({permissions:["unlimitedStorage"]})&&live())back();
        },"allow-helper"));
        return message("Allow browser storage, then recheck funding.");
      }
      message("Comparing two "+chain+" providers…");
      const s=await operatorSession(raw,offer);
      if(s.revision!==r.revision)throw Error();
      let q;
      try{q=await fundingQuote(raw,s)}
      catch{return message("Could not verify gas, finalized funds or the linked wallet. Use a standard account without contract code. Do not deposit yet.")}
      if(live())showQuote(q);
    },parent);
  }
  function followDeposit(render,delay){
    watchDraft(async(raw,live)=>{
      if(Date.now()>=r.expires*1000)return back();
      const s=await operatorSession(raw,offer);
      if(!live())return;
      if(s.stage!=="draft"||s.revision!==r.revision){
        const {resumeDrafts}=await import("./operator-peer.mjs");
        const [latest]=await resumeDrafts(raw,offer);
        if(live()&&latest?.offer===offer)ui.reloadRow(latest);
        return;
      }
      const fresh=await fundingQuote(raw,s);
      if(!live())return;
      message("");
      await render(fresh,live);
    },delay);
  }
  function fundingCard(q,changed){
    const focused=step.contains(document.activeElement)?document.activeElement:null;
    const onDetails=focused&&focused===step.querySelector("summary");
    const expanded=step.querySelector("details")?.open;
    const manualOpen=step.querySelector(".settle-deposit")?.closest("details")?.open;
    clear();
    const gasOnly=q.shortfall>0n&&q.available>=q.principal+q.fee;
    const title=el("strong",gasOnly?"Waiting for gas":q.shortfall?"Fund your swap":"Balance ready");
    const amountBox=el("div","","deposit-amount");
    const img=el("img");img.src=asset+".png";img.alt="";
    amountBox.append(img,el("span",gasOnly?"Confirmed balance":q.shortfall?"Send from wallet":"Available for swap"),el("b",coin(gasOnly?q.available:q.shortfall||q.required)));
    const top=el("div","","deposit-title");
    top.append(title,el("span",chain));
    step.replaceChildren(top,amountBox);
    step.classList.add("deposit-view");
    body.append(header,step);
    header.scrollIntoView({block:"start"});
    const short=a=>getAddress(a).slice(0,8)+"…"+getAddress(a).slice(-6);
    line("From",short(d.external));
    field("To settlement",getAddress(d.address),step);
    step.append(el("p","Match this address, network and amount in your wallet before sending.","settle-note"));
    line("Receive before fees",amount(r.receive).replace(/\.?0+$/,"")+" "+r.asset);
    const detailBox=menu("Amount and addresses",step);
    if(expanded)detailBox.open=true;
    const split=(name,value)=>{
      const row=el("div",name,"approval-line");row.append(el("b",coin(value)));detailBox.append(row);
    };
    split("Payment",q.principal);
    split("Coordination fee · 2%",q.fee);
    split("Gas reserve",q.gas);
    split("Total required",q.required);
    split("Confirmed balance",q.available);
    field("Funding account",getAddress(d.external),detailBox);
    field("Settlement address",getAddress(d.address),detailBox);
    detailBox.append(el("p","Unused funds return to your selected wallet after settlement. If the bid expires, close the draft to recover them.","settle-note"));
    const hint=el("p","","settle-note");hint.role="status";
    step.append(hint);
    const key=depositKey(d);
    const pending="Waiting for confirmation. Do not send another payment.";
    function checkingDeposit(){
      title.textContent="Checking deposit";
      // A remaining shortfall is not the amount of the pending transfer.
      amountBox.querySelector("span").textContent="Total incl. gas reserve";
      amountBox.querySelector("b").textContent=coin(q.required);
    }
    function footer(){
      const backButton=button("Back to swap",back,"settle-back");
      step.append(backButton);
      // A refresh may remove the manual deposit controls. Never focus Fund.
      if(!focused||document.activeElement!==document.body)return;
      title.tabIndex=-1;
      const next=onDetails?detailBox.querySelector("summary"):focused.matches(".settle-back")?backButton:title;
      next.focus();
    }
    if(!q.shortfall&&!q.unsettled){
      hint.textContent="Funding confirmed. Review the swap before sending your bid.";
      let initial=true;
      reviewSwap(step,async(raw,live)=>{
        if(initial){initial=false;return false}
        const s=await operatorSession(raw,offer);
        if(s?.stage!=="draft"||s.revision!==r.revision)throw Error();
        const fresh=await fundingQuote(raw,s);
        if(!live())return true;
        if(!fresh.shortfall&&!fresh.unsettled)return false;
        showQuote(fresh);
        return true;
      });
      footer();
    }
    // A wallet prompt can outlive this popup. Only a finalized balance can
    // clear the previous request. Never use a provider reply as payment proof.
    const draw=async()=>{
      const store=chrome.storage.local;
      const waiting=await depositPending(key,q);
      if((!q.shortfall&&!q.unsettled)||!hint.isConnected)return;
      const expiry=r.expires*1000;
      if(waiting||q.unsettled){
        checkingDeposit();
        hint.textContent=pending;
      }else if(gasOnly){
        hint.textContent="Your deposit covers the trade. Waiting for gas to fit the remaining balance. Do not send another payment.";
      }
      else{
        const {payoutCap,fundingConsent}=await import("./operator-auto.mjs");
        if(!hint.isConnected)return;
        split("Gas limit per transaction",q.market.gas*q.rate);
        const limit=el("div","Payout fee limit","approval-line");
        limit.append(el("b",amount(payoutCap(r))+" "+r.asset));detailBox.append(limit);
        hint.textContent="After your wallet confirms the deposit, Paperclip sends this bid over public Nostr and handles locks, claims and refunds automatically.";
        if(changed)hint.prepend(el("strong","Funding changed. Review the new total. "));
        detailBox.append(el("p","Your external wallet adds its own transfer fee.","settle-note"));
        ui.terms(detailBox);
        if(r.asset==="BTC"||r.asset==="LTC")step.append(el("p",
          "Your selected server sees the "+r.asset+" lock script hash. Escrow refunds are available only in the late refund window."+
          (r.asset==="LTC"?" Two public servers also check the Litecoin transaction ID and script hash.":""),"approval-warning"));
        const send=act("Fund & approve swap",async(raw,live)=>{
          let requested=false;
          try{
            const s=await operatorSession(raw,offer);
            if(s.stage!=="draft"||s.revision!==r.revision||s.approved.pay!==asset||
               s.approved.get!==r.asset||s.settlementAccount.external!==d.external||
               s.settlementAccount.address!==d.address||Date.now()>=expiry)return back();
            message("");
            hint.textContent="Rechecking balance and gas…";
            const fresh=await fundingQuote(raw,s);
            if(!live())return;
            if(fresh.chain!==d.chain||fresh.address!==d.address||Date.now()>=expiry)return back();
            if(!fundingStillFits(q,fresh)){
              await showQuote(fresh,true);
              return;
            }
            message("");
            const consent=await fundingConsent(s,r,q);
            if(!live())return;
            hint.textContent="Check your external wallet to approve the deposit.";
            requested=true;
            const answer=await requestDeposit(d,q,expiry,consent);
            if(!live())return;
            if(answer==="invalid")hint.textContent="Could not verify this funding request. Reopen the wallet from the DEX tab. No transfer requested.";
            else if(answer==="connect")hint.textContent="Open the DEX tab and reconnect "+short(d.external)+" on "+chain+". Then try again.";
            else if(answer==="declined")hint.textContent="Deposit declined. No bid was sent.";
            else if(answer==="expired")return back();
            else if(answer==="approved")return showQuote(fresh);
            else{
              hint.textContent=answer==="sent"?"Transfer submitted. Reopen the swap to review after confirmation.":pending;
              checkingDeposit();
              send.remove();manual.remove();
            }
          }catch{
            message("");
            if(!requested){
              hint.textContent="Could not verify the balance or gas. Checking again automatically.";
              return;
            }
            hint.textContent=pending;
            checkingDeposit();
            send.remove();manual.remove();
          }
        },step);
        send.classList.add("deposit-approve");
        const manual=menu("Deposit manually",step);
        manual.append(el("p",networkWarning+" Check your wallet for pending deposits first.","approval-warning"));
        manual.addEventListener("toggle",()=>{if(manual.open&&!manual.querySelector(".settle-deposit"))deposit(manual)});
        if(manualOpen)manual.open=true;
      }
      const time=el("small","Auto-checking · Bid closes at "+new Date(expiry).toLocaleTimeString(),"deposit-deadline");
      followDeposit(async(fresh,live)=>{
        const inFlight=!!(await store.get(key))[key]||fresh.unsettled||fresh.available>=fresh.principal+fresh.fee;
        if(!live())return;
        const wasWaiting=!step.querySelector(".deposit-approve");
        if((!fresh.shortfall&&!fresh.unsettled)||fresh.unsettled!==q.unsettled||fresh.available!==q.available||inFlight!==wasWaiting||
           (!inFlight&&!fundingStillFits(q,fresh)))showQuote(fresh,!inFlight&&!wasWaiting);
      });
      step.append(time);footer();
      setTimeout(()=>{if(hint.isConnected)back()},Math.max(0,expiry-Date.now()));
    };
    if(q.unsettled)checkingDeposit();
    draw().catch(()=>{
      if(!hint.isConnected||(!q.shortfall&&!q.unsettled))return;
      hint.textContent=pending;
      checkingDeposit();
      footer();
    });
  }
  async function showQuote(q,changed=false){
      if(stage==="draft"&&paying){
        const {depositBids}=await chrome.storage.session.get("depositBids");
        const consent=depositBids?.[offer];
        if(!header.isConnected)return;
        if(consent?.bid===r.bid&&consent.revision===r.revision&&Date.now()<consent.until){
          clear();
          step.classList.add("deposit-view");
          step.replaceChildren(el("strong","Swap approved"));
          body.append(header,step);
          line("Maximum debit",coin(consent.total));
          line("Receive before fees",amount(r.receive)+" "+r.asset);
          line("Bid deadline",when(r.expires));
          note((q.shortfall||q.required>BigInt(consent.total))&&q.available>=BigInt(consent.total)?
            "Your deposit is confirmed. Waiting for gas to fit the approved limit. Do not send more.":
            "Checking finalized funds and fees. Your bid will be sent automatically within the approved limits.");
          note("You can close this popup. Keep the browser open and the wallet unlocked.");
          step.append(button("Back to swap",back,"settle-back"));
          followDeposit(showQuote);
          return;
        }
      }
      if(stage==="draft"&&Date.now()>=r.expires*1000)return back();
      if(stage==="draft"&&paying)return fundingCard(q,changed===true);
      reviewPage(q.shortfall?"Fund settlement":"Balance ready");
      if(paying){line("Swap payment",coin(q.principal));line("Coordination fee · 2%",coin(q.fee))}
      line("Gas reserve",coin(q.gas));
      line("Total required",coin(q.required));
      line("Confirmed balance",coin(q.available));
      if(q.shortfall)line("Still needed",coin(q.shortfall),true);
      if(stage==="draft")line("Bid deadline",when(r.expires));
      if(q.shortfall){
        note(networkWarning+" Only finalized funds count. Check for pending deposits before sending more.",true);
        deposit(step);
      }
      note("Gas prices can change. "+(paying?"The reserve covers escrow, possible refund and transfer costs.":"This covers the claim. The transfer fee comes from your payout."));
      if(stage==="draft"&&q.shortfall)note("Check again after your deposit confirms. If the offer expires, close the bid to return unused funds.");
      if(stage==="draft"&&!q.shortfall&&Date.now()<r.expires*1000){
        line("You pay",amount(r.send)+" "+r.pay);
        line("Receive before fees",amount(r.receive)+" "+r.asset);
        if(!paying)line("Coordination fee · 2%",amount(feePreview(r.pay,r.send).amount)+" "+r.pay);
        detail(paying?"Funding address · check in your wallet":"Payout address · check in your wallet",getAddress(d.external));
        reviewSwap(step);
      }else if(stage==="draft"&&q.shortfall&&Date.now()<r.expires*1000){
        note("Checking the deposit automatically.");
        followDeposit(showQuote);
      }
      step.append(button("Back to swap",back,"settle-back"));
  }
  if(r.transfer){
    note("Check the pending "+(r.transfer==="fee"?"fee":"withdrawal")+" before retrying. Only the identical transfer can be resubmitted.",true);
    if(r.transferHash)detail("Pending transfer",r.transferHash);
    confirm("Confirm "+(r.transfer==="fee"?"fee":"withdrawal"));
    review(r.transfer,"Review identical transfer");
    return;
  }
  if(stage==="draft"||["awaiting maker","escrow review"].includes(stage)&&r.expires*1000<=Date.now()||
     stage==="lock evidence"&&r.lockDeadline*1000<=Date.now()||
     stage==="awaiting escrow"&&Date.now()>=(r.expires+r.duration+1)*1000){
    const expired=r.expires*1000<=Date.now();
    if(!expired&&paused)note(paused+" Close this draft to return unused funds.",true);
    else if(!expired){
      if(!assisted&&quote&&stage==="draft")return showQuote(quote);
      line("Coordination fee · 2%",amount(feePreview(r.pay,r.send).amount)+" "+r.pay);
      line("Bid deadline",when(r.expires));
      if(assisted){
        detail("Payout address · check in your wallet",getAddress(d.external));
        note("You pay "+utxo+". The bid asks the maker for "+chain+" claim gas after your "+utxo+" lock confirms. If it falls short, you may need to top up. The transfer fee comes from your payout.");
        reviewSwap(step);
      }else{
        if(paying){
          note("Check the payment and gas needed before sending a bid.");
          budget();
          if(!overview)followDeposit(showQuote,0);
        }else note("This unsent draft predates claim gas requests. Reopen the offer on the DEX and verify the same payout address to refresh it.",true);
      }
    }
    if(expired){
      note("Bid expired. Reopen an active offer or close this bid to return unused funds. Withdrawal needs separate approval.",true);
      run("Close expired bid",async(raw,live)=>{await cancelDraft(raw,r,live);return "Closed. You can now review a transfer."});
    }else{
      const section=menu("Cancel this draft");
      info.after(section);
      section.append(el("p","Only cancel if you no longer want this offer. Withdrawal needs a separate approval.","settle-note"));
      act("Review cancellation",async()=>{
        reviewPage("Close draft");
        note("No bid was sent. This closes your draft for this offer. You can then return the balance to your external wallet.");
        approve("Close draft",async(raw,live)=>{await cancelDraft(raw,r,live);return "Draft closed."});
      },section);
    }
    return;
  }
  if(stage==="escrow review"){
    line("Bid deadline",when(r.expires));
    if(paused||!r.anchored){
      note((paused||"Early refund checks are unavailable.")+" Wait for the bid to expire to return unused funds.",true);
      return;
    }
    note("An encrypted backup is saved and verified on this device before you confirm.");
    review("lock","Review escrow lock");budget();return;
  }
  if(stage==="owner submission uncertain"){
    note("Submission is uncertain. Verify the transaction before taking another action.",true);
    if(r.evmHash)detail("EVM transaction",r.evmHash);
    confirm("Verify transaction");return;
  }
  if(stage==="owner locked"||stage==="owner released"){
    if(stage==="owner locked"&&!r.anchored)note("No early refund on this swap. Monitor the maker’s lock. The maker can claim after the first deadline.",true);
    if(stage==="owner locked"&&r.anchored&&until&&Date.now()<(until-3600)*1000){
      line("Early refund cutoff",when(until-3600));
      note("Stay online and unlocked. Missing the refund window can put your payment at risk.");
    }
    const lookup=menu("Transaction lookup");
    const a=optional(utxo+" lock ID · optional"),b=optional("EVM claim hash · optional");
    txt=a.input;hash=b.input;lookup.append(a.box,b.box);
    if(stage==="owner locked"&&!r.noticeStatus&&Date.now()<r.lockDeadline*1000){
      line("Lock notice deadline",when(r.lockDeadline));
      note("Send the verified lock to the maker so they can fund the "+utxo+" side.");
      review("notice","Review lock notice");
    }else if(stage==="owner locked"&&r.noticeStatus&&Date.now()<(until-3600)*1000){
      line("Release before",when(until-3600));
      note("Check the maker’s "+utxo+" deposit before releasing payment. Six confirmations are required.");
      review("release","Verify "+utxo+" and review release");
    }else if(stage==="owner locked"&&Date.now()>=(until-3600)*1000){
      note("The release window has closed. Check the maker’s claim before reviewing a late refund.",true);
    }
    if(stage==="owner locked"&&r.anchored&&!r.funding&&!r.releaseHash&&
        Date.now()>=r.lockDeadline*1000&&Date.now()<(until-3600)*1000){
      note("The wallet checks "+utxo+" blocks and pending transactions. Any matching output or incomplete scan prevents an early refund.");
      review("refund","Check "+utxo+" and review early refund");
    }
    confirm("Check maker claim");
    if(until&&Date.now()<(until+r.duration)*1000)line("Late refund starts",when(until+r.duration));
    if(Date.now()>=(until+r.duration)*1000&&Date.now()<(until+2*r.duration-3600)*1000){
      line("Refund before",when(until+2*r.duration-3600));
      review("refund","Review late refund");
    }
    return;
  }
  if(paying&&stage==="owner "+utxo+" recoverable"){
    const signed=r.payout==="signed";
    line(utxo+" payout",!r.payout?"1 of 3 · Sign":signed?"2 of 3 · Broadcast":"3 of 3 · Confirm",true);
    note(!r.payout?"Review the network fee and net "+utxo+" amount. Signing saves the payout locally.":
      signed?"Signed locally. Review the saved payout before broadcasting.":"Check confirmation before retrying. Only the identical payout can be sent again.",!!r.payout&&!signed);
    if(r.payout)confirm("Check "+utxo+" payout");
    review("payout",!r.payout?"Review "+utxo+" payout":r.payout==="signed"?"Review broadcast":"Review identical payout");return;
  }
  if(stage==="awaiting escrow release"&&!r.disclosed){
    if(until){
      const cutoff=until+r.duration-3600;
      if(Date.now()<cutoff*1000)line("First claim cutoff",when(cutoff));
      else line("Final claim window starts",when(until+2*r.duration));
    }
    if(assisted)note("Wait for the maker’s claim gas. If it is delayed, check the settlement address and claim deadline before adding funds.");
    note("Verify escrow release and "+utxo+" confirmations. Claiming reveals your swap share.",true);
    review("claim","Review "+asset+" claim");
  }
  if([r.asset+" received","owner refunded","recovered","draft cancelled"].includes(stage)){
    if(paying&&stage===utxo+" received"&&!r.feePaid){
      line("Coordination fee · 2%",amount(feePreview(r.pay,r.send).amount)+" "+r.pay,true);
      note("Review the fee here before withdrawing the remaining balance. Do not pay it separately.");
      review("fee","Review 2% fee");
    }else{
      if(paying&&stage==="draft cancelled")
        note(r.withdrawal?"Return to your selected wallet on "+chain+" confirmed. Check for any remaining balance.":
          "No return confirmed yet. Check the settlement balance before sending another deposit.");
      else note("Check the remaining "+asset+" balance after gas. Transfers go to your selected wallet on "+chain+".");
      detail("External account",getAddress(d.external));
      review("withdraw",r.withdrawal?"Check remaining balance":"Review transfer to wallet");
    }
  }
}
