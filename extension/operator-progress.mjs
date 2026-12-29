// Display data only. Never pass the encrypted transcript or a wallet key to the view.
import {lockDepth,pendingDepth} from "./evm-lock-proof.mjs";
const evm=coin=>coin==="ETH"||coin==="USDC";
const network=coin=>coin==="ETH"?"Ethereum":"Arc";
const confirmations=n=>n.toLocaleString()+(n===1?" confirmation":" confirmations");
const txid=id=>typeof id==="string"&&/^(?:0x)?[0-9a-f]{64}$/.test(id);
const short=id=>id.slice(0,9)+"…"+id.slice(-7);
export function missedFunding(row,now=Date.now()){
  return ["lock evidence","funding signed","funding submitted"].includes(row.stage)&&
    Number.isSafeInteger(row.sendBy)&&now>=row.sendBy*1000;
}
// The send cutoff prevents a new lock. An existing submission still needs confirmation.
const closedBeforeSubmission=(row,now)=>row.stage!=="funding submitted"&&missedFunding(row,now);
export function automation(row,now=Date.now()){
  if(row.historyOnly||closedBeforeSubmission(row,now))return "";
  if(row.autoPaused)return "paused";
  if(!row.autoUntil)return "";
  return row.autoUntil>now?"active":"paused";
}

// Presentation only. Never retire a journal, release an input or stop a
// recovery check based on a bid deadline or a locally signed transaction.
export function inactiveBid(row,now=Date.now()){
  if(row.monero&&row.stage==="funding expired"&&!row.historyOnly)return "Funding window closed";
  if(row.archived&&["draft","awaiting maker"].includes(row.stage))return row.stage==="draft"?"Draft expired":"Bid expired";
  if(row.historyOnly||row.transfer||row.ownerPending||row.pendingAction||
     row.disclosed||row.fundingProof||row.xmrTxid||row.lock||row.settlement||row.txid||
     row.receipt==="Submission uncertain"||row.receipt==="Electrum acknowledged"||
     row.funding&&!row.localFundingOnly)return "";
  if(row.returnOnly)return row.monero&&row.emptyReturnUntil>now&&!row.autoId&&!row.autoPaused&&
    !row.evmPending&&["draft","awaiting maker","evm unused deposit"].includes(row.stage)?"Bid expired":"";
  // A paying EVM account may still hold the deposit. Legacy receiving
  // accounts may also have been pre-funded for gas.
  if(row.settlementAccount&&!row.withdrawal&&
    (["ETH","USDC"].includes(row.pay)||!row.gasRequested))return "";
  if(["lock evidence","funding signed"].includes(row.stage)&&
     (row.stage!=="funding signed"||row.localFundingOnly)&&
     row.sendBy>0&&missedFunding(row,now))return "Funding window closed";
  if(["awaiting claim","awaiting escrow"].includes(row.stage)&&
     Number.isSafeInteger(row.replyUntil)&&row.replyUntil>0&&row.replyUntil*1000<=now)return "Reply window closed";
  if(["awaiting maker","refund reply","needs contract"].includes(row.stage)&&
     Number.isSafeInteger(row.expires)&&row.expires>0&&row.expires*1000<=now)return "Bid expired";
  return "";
}

// Display only. Contract actions always re-read finalized evidence.
export function earlyRefundCutoff(row){
  if(!["ETH","USDC"].includes(row.pay)||row.historyOnly||row.outcome||row.settlement)return;
  if(row.monero){
    if(row.asset!=="XMR"||row.evmIds?.release||row.evmIds?.refund||!row.lock)return;
    const cutoff=row.makerProof?.refundCutoff;
    if(Number.isSafeInteger(cutoff)&&cutoff>0)return cutoff;
  }else if(row.stage==="owner locked"&&row.anchored&&utxo(row.asset)&&
    Number.isSafeInteger(row.evmStart)&&Number.isSafeInteger(row.duration)){
    return row.evmStart+row.duration-3600;
  }
}
export function refundNotice(row,now=Date.now()){
  const cutoff=earlyRefundCutoff(row);
  if(!cutoff)return "";
  const minutes=Math.ceil((cutoff*1000-now)/60000);
  if(minutes<=0)return "Early refund window closed. Keep monitoring settlement and recovery.";
  return "Early refund cutoff "+new Date(cutoff*1000).toLocaleString()+" ("+minutes+" min left). Stay online and unlocked.";
}

// Quiet only the reminder. A signed transaction can still appear later, so
// this must never make the swap inactive or change its grant or reservations.
export function watchingUnspent(row,now=Date.now()){
  return row.route==="nostr-peer"&&row.approvals===true&&!!row.autoId&&
    automation(row,now)==="active"&&row.receipt==="Submission uncertain"&&
    Number.isSafeInteger(row.inputsUnspentAt)&&row.inputsUnspentAt>=row.expires*1000&&
    row.inputsUnspentAt<=now&&now-row.inputsUnspentAt<600000&&
    !row.lockDepth&&!row.xmrDepth&&!row.noticePending&&!row.pendingAction&&
    !row.observedClaim&&!row.verifiedClaim&&!row.settlement&&!row.payout&&!row.transfer&&
    !row.returnOnly&&!row.settlementAccount&&!row.evmPending&&!row.outcome&&
    moneroFundingStatus(row,now)?.watching===true&&Object.keys(row.chainIds).length===1;
}

export function swapIndicator(rows,complete,now=Date.now()){
  let active=0,attention=false,checking=false;
  for(const row of rows){
    const stage=row.stage;
    if(inactiveBid(row,now)||(complete&&watchingUnspent(row,now)))continue;
    const running=automation(row,now)==="active";
    const finished=["draft cancelled","owner refunded","recovered",row.asset+" received"].includes(stage);
    if(!row.transfer&&(!row.returnOnly||row.evmComplete)&&!running&&(finished||stage==="draft"))continue;
    const waiting=["awaiting maker","awaiting claim","awaiting escrow"].includes(stage)&&
      !row.returnOnly&&!row.transfer&&row.receipt!=="Submission uncertain"&&row.receipt!=="Delivery uncertain"&&
      !(row.monitorUntil<=now)&&!(stage==="awaiting maker"&&row.expires*1000<=now);
    const cutoff=earlyRefundCutoff(row);
    if(row.historyOnly||row.autoPaused||stage==="counterparty swipe"||
      cutoff&&cutoff*1000-now<=3600000)attention=true;
    else if(running||waiting)active++;
    // Only eligible expired bids have a return key. A first check or a
    // recheck of a previous zero is pending, not a known return or failure.
    else if(row.returnOnly&&row.returnKey&&!row.evmPending&&!row.pendingAction&&
      !row.lock&&!row.transfer&&!row.xmrTxid&&!row.settlement&&
      (!row.returnChecked||row.emptyReturnUntil))checking=true;
    else attention=true;
  }
  if(attention)return {active,attention};
  if(!complete)return {active,attention:true,incomplete:true};
  return checking?{active,attention,checking}:{active,attention};
}

const utxo=coin=>["XBT","BTC","LTC"].includes(coin);
const ownerPayout=row=>["ETH","USDC"].includes(row.pay)&&utxo(row.asset)&&row.stage==="owner "+row.asset+" recoverable";

function automaticTitle(row,first){
  if(row.transfer==="fee")return "Checking the fee payment";
  if(row.transfer)return "Checking the wallet transfer";
  if(ownerPayout(row))return "Collecting "+row.asset;
  if(row.stage===row.asset+" received")
    return ["ETH","USDC"].includes(row.pay)&&utxo(row.asset)&&!row.feePaid?"Settling the coordination fee":"Finishing settlement";
  return ({
    "draft cancelled":"Returning unused funds",
    "funding signed":"Rechecking the signed lock","refund reply":"Preparing the refund reply","escrow review":"Checking the escrow payment",
    "lock evidence":"Verifying the "+first+" lock","owner locked":row.noticeStatus?"Verifying "+row.asset+" funding":"Notifying the maker",
    "owner submission uncertain":"Verifying the EVM transaction",
    "awaiting escrow release":"Checking escrow release",released:"Claiming "+first,
    "refund ready":"Preparing the refund","swipe ready":"Preparing the timeout payout",
    recoverable:"Checking recovery","owner refunded":"Returning unused funds",recovered:"Finishing recovery"
  })[row.stage];
}
const titles={
  draft:"Review swap","awaiting maker":"Waiting for maker","needs contract":"Preparing contract",
  negotiated:"Terms agreed","contract notice":"Sharing contract details",
  "monero lock prepared":"XMR lock prepared","monero lock submitted":"XMR lock submitted",
  "monero sweep prepared":"XMR transfer prepared","monero sweep submitted":"XMR transfer submitted",
  "awaiting monero lock":"Waiting for XMR lock","evm payout":"Finishing settlement",
  "evm unused deposit":"Checking unused balance","counterparty swipe":"Counterparty claimed the timed-out lock",
  recovered:"Funds recovered","draft cancelled":"Bid cancelled","owner refunded":"Funds refunded"
};
export function stageTitle(stage,coin){
  if(titles[stage])return titles[stage];
  return stage.replace(/^(evm|chain) /,coin+" ").replace("refundSpend","refund payout")
    .replace("swipe","timeout payout").replace("withdraw ","withdrawal ").replace(/^./,c=>c.toUpperCase());
}

export function moneroFundingStatus(row,now=Date.now()){
  if(!row.monero||row.asset!=="XMR"||!utxo(row.pay)||row.stage!=="chain lock pending"||
    !txid(row.lock)||row.lock!==row.chainIds?.lock||row.xmrTxid||row.lockDepth>=6)return;
  const closed=Number.isSafeInteger(row.expires)&&row.expires>0&&now>=row.expires*1000;
  if(row.receipt==="Lock seen")return {title:"Verifying the "+row.pay+" lock",status:"Seen on network",
    note:"Waiting for the wallet to verify the lock. Don’t send another payment."};
  if(row.receipt==="Signed locally")return {title:closed?"Funding window closed":"Preparing the "+row.pay+" lock",
    status:"Signed locally",local:true,
    note:closed?"The wallet signed the lock but did not submit it before the deadline.":
      "Checking the backup and funds before sending. No payment has been submitted."};
  if(closed&&row.receipt==="Submission uncertain"&&Number.isSafeInteger(row.inputsUnspentAt)&&
    row.inputsUnspentAt>=row.expires*1000&&row.inputsUnspentAt<=now)return {
    title:"Funding window closed",status:"Watching for lock",watching:true,
    note:row.pay+" inputs verified unspent · "+new Date(row.inputsUnspentAt).toLocaleString()+". Don’t resend."};
  if(row.receipt==="Submission uncertain")return {
    title:closed?"Funding window closed":"Checking the "+row.pay+" lock",status:"Unverified",watching:closed,
    note:closed?"The wallet couldn’t confirm whether the lock reached the network. Don’t resend.":
      "The wallet is checking whether the lock reached the network. Don’t resend."};
}

function moneroProgress(row,now){
  if(row.stage==="funding expired")return {names:["Closed"],title:"Funding window closed",index:0,
    complete:true,warning:false,locks:[],checked:[true]};
  const {stage,pay,asset,xmrTxid,xmrDepth,confirmations,chainIds={},evmIds={}}=row;
  const first=pay==="XMR"?asset:pay;
  const chain=utxo(first),lock=row.lock??chainIds.lock??evmIds.lock??row.evmLockPending;
  const sweep=row.sweepId??(stage.startsWith("monero sweep")||Number.isSafeInteger(confirmations)?row.payout:undefined);
  const closed=stage==="draft cancelled",swiped=stage==="counterparty swipe";
  const recovered=stage==="recovered"||stage==="owner refunded";
  const complete=closed||(recovered||stage===asset+" received")&&(chain||row.evmComplete!==false);
  const refund=recovered||swiped||row.outcome==="refunded"||/^(chain|evm) (refund|swipe)/.test(stage)||
    !!sweep&&pay==="XMR";
  const names=closed?["Closed"]:["Bid",first+" lock","XMR lock",refund?"Recovery":"Claim",refund?"Recovered":"Received"];
  const evmDepth=chain?undefined:lockDepth(row.makerProof,first,lock);
  const lockVerified=txid(lock)&&(chain?row.lockDepth>=6:!!evmDepth||evmIds.lock===lock||!!row.settlement||stage==="evm lock confirmed");
  const xmrVerified=txid(xmrTxid)&&xmrDepth>=10;
  const claim=chain&&asset==="XMR"&&!refund&&txid(row.observedClaim)?row.observedClaim:undefined;
  const verified=!!claim&&claim===row.verifiedClaim;
  const claimed=verified||txid(row.settlement)||txid(sweep)||complete&&!closed;
  const firstDone=lockVerified||txid(xmrTxid);
  const index=closed||stage==="draft"||stage==="awaiting maker"?0:
    complete||sweep||/^evm (payout|fee|withdraw)/.test(stage)?4:
    refund||xmrVerified||claimed||/^chain claim|^evm (release|claim)/.test(stage)?3:
    firstDone||stage==="awaiting monero lock"||stage.startsWith("monero lock")?2:1;
  const uncertain=row.receipt?.endsWith("uncertain")&&!complete;
  let title=stageTitle(stage,first);
  const funding=moneroFundingStatus(row,now);
  if(funding)title=funding.title;
  else if(uncertain)title=row.receipt;
  else if(!complete&&!refund){
    if(index===1&&txid(lock))title="Verifying the "+first+" lock";
    else if(index===1&&row.noticeCount===1&&!row.noticePending&&pay==="XMR")title="Waiting for the "+first+" lock";
    else if(index===2&&stage==="monero lock submitted"&&pay==="XMR"&&chain&&row.noticeCount===2)
      title="Waiting for maker release";
    else if(index===2&&stage==="monero lock submitted"&&pay==="XMR"&&!chain&&xmrDepth===undefined)
      title="Waiting for escrow release";
    else if(index===2&&txid(xmrTxid))title="Verifying the XMR lock";
    else if(index===2&&stage!=="monero lock prepared")title=pay==="XMR"?"Preparing the XMR lock":"Waiting for XMR lock";
    else if(index===3&&claim)title=verified?"Collecting XMR":"Confirming "+first+" claim";
    else if(index===3&&stage==="contract notice")title=row.noticePending?"Sending release":"Waiting for the maker to claim";
    else if(index===3&&stage==="monero lock submitted")title=chain&&row.noticeCount===3?
      "Checking the "+first+" claim":"Waiting for release";
    else if(stage==="monero sweep submitted")title="Confirming XMR transfer";
    else if(stage===asset+" received")title="Finishing settlement";
  }
  const locks=[];
  function add(name,id,status,vout){
    if(txid(id)&&!locks.some(l=>l.id===id))locks.push({name,id,status,vout});
  }
  const count=n=>n+(n===1?" confirmation":" confirmations");
  const vout=chain?(pay==="XMR"?row.lockIndex:0):undefined;
  add(first+" lock",lock,lockVerified?(chain?count(row.lockDepth):"Finalized"):
    funding?.status??(stage==="chain lock pending"?"Check submission":"Awaiting confirmation"),vout);
  if(evmDepth)locks[0].proof=row.makerProof;
  add("XMR lock",xmrTxid,Number.isSafeInteger(xmrDepth)?count(xmrDepth):"No saved count");
  if(claim)add(first+" claim",claim,verified?"Confirmed":"Awaiting confirmation",0);
  for(const [key,label] of Object.entries({claim:"claim",refund:"refund",refundSpend:"refund payout",swipe:"timeout payout"})){
    const id=chainIds[key];
    add(first+" "+label,id,row.payout===id?"Confirmed":stage==="chain "+key+" pending"?"Check submission":"Submitted");
  }
  for(const [key,label] of Object.entries({release:"release",claim:"claim",refund:"refund",fee:"fee",withdraw:"transfer"}))
    add(first+" "+label,evmIds[key],"Finalized");
  add(first+(refund?" refund":" claim"),row.settlement,"Finalized");
  add(first+" transaction",row.evmPending,stage.endsWith(" pending")?"Check submission":"Submitted");
  add("XMR transfer",sweep,Number.isSafeInteger(confirmations)?count(confirmations):
    stage==="monero sweep prepared"?"Prepared":"Awaiting confirmation");
  add(first+" payout",row.payout,complete||swiped?"Confirmed":"Checking");
  const depth=index===2&&txid(xmrTxid)?xmrDepth:index===4&&txid(sweep)?confirmations:undefined;
  const meter=!complete&&Number.isSafeInteger(depth)&&depth>=0&&depth<10?
    {label:index===2?"XMR lock confirmations":"XMR transfer confirmations",depth}:undefined;
  const target=index===3&&claim&&!verified?{coin:first,txid:claim,index:0}:
    chain&&index===1&&!firstDone&&!funding?.local&&txid(lock)?{coin:first,txid:lock,index:vout}:
    chain&&/^chain (claim|refund|refundSpend|swipe) submitted$/.test(stage)?
      {coin:first,txid:chainIds[stage.split(" ")[1]],index:0}:undefined;
  return {names,title,index,complete,warning:swiped||!!uncertain||refund&&!complete,locks,meter,target,
    checked:closed?[true]:[index>0,lockVerified,xmrVerified,claimed,complete]};
}

export function progress(row,now=Date.now()){
  const {stage,asset,pay,funding,receipt}=row;
  if(row.archived&&["draft","awaiting maker"].includes(stage))
    return {names:["Closed"],title:inactiveBid(row,now),index:0,complete:true,warning:false,locks:[],checked:[true]};
  const mode=automation(row,now);
  if(row.monero&&row.returnOnly&&!row.evmPending&&!row.evmComplete&&
     ["draft","awaiting maker","evm unused deposit"].includes(stage)){
    const ended=inactiveBid(row,now);
    return {names:[ended?"Closed":"Return"],title:ended||(mode==="active"?"Checking return":"Check balance"),
      index:0,complete:!!ended,warning:!ended&&!mode,locks:[],checked:[!!ended]};
  }
  if(stage==="recovered"&&(row.makerRefund||row.monero&&receipt==="Unfunded swap refunded")){
    const proof=row.makerRefund,locks=[];
    if(proof){
      locks.push({name:asset+" lock",id:proof.lock,vout:proof.vout,status:evm(asset)?"Finalized":"Spent"},
        {name:asset+" refund",id:proof.txid,status:evm(asset)?"Finalized":confirmations(proof.depth)});
      if(row.evmIds?.withdraw)locks.push({name:asset+" transfer",id:row.evmIds.withdraw,status:"Finalized"});
    }else if(row.lock)locks.push({name:asset+" lock",id:row.lock,vout:row.lockIndex,status:"Spent"});
    return {names:["Closed"],title:"Maker refunded",index:0,complete:true,warning:false,locks,checked:[true],
      reason:row.historyOnly?undefined:"The maker’s "+asset+" lock was refunded."};
  }
  if(row.monero)return moneroProgress(row,now);
  const payingEvm=pay==="ETH"||pay==="USDC";
  if(stage==="awaiting maker"&&inactiveBid(row,now)==="Bid expired")
    return {names:["Closed"],title:"Bid expired",index:0,complete:true,warning:false,locks:[],checked:[true],
      reason:"The bid expired without a verified maker reply."};
  const first=payingEvm?pay:asset,second=payingEvm?asset:pay;
  const direct=first!=="ETH"&&first!=="USDC";
  const expired=stage==="draft"&&row.expires*1000<=now;
  const recovery=["recoverable","recovery signed","recovery submitted","recovered"].includes(stage);
  const timeout=/^(refund (ready|signed|submitted)|timeout waiting|swipe )/.test(stage);
  const settled=stage==="recovered"||stage===asset+" received"||stage==="draft cancelled"||stage==="owner refunded";
  const complete=settled&&!mode&&!row.transfer;
  const noticePending=row.noticeStatus==="uncertain"&&stage==="owner locked";
  const uncertain=receipt==="Submission uncertain"||receipt==="Delivery uncertain";
  const names=stage==="draft cancelled"?["Closed"]:stage==="owner refunded"?["Bid",first+" lock","Refunded"]:
    ["Bid",first+" lock",second+" lock",recovery?"Recovery":timeout?"Timeout":"Claim",recovery?"Recovered":"Received"];
  const index=settled?names.length-1:["draft","awaiting maker"].includes(stage)?0:
    ["refund reply","awaiting claim","awaiting escrow","escrow review","lock evidence"].includes(stage)||row.pendingAction==="lock"?1:
    ["funding signed","funding submitted","owner locked"].includes(stage)?2:
    ownerPayout(row)?4:3;
  const maker=payingEvm?row.ownerProof:row.makerProof;
  const firstId=row.makerLock??(row.pendingAction==="lock"?row.evmHash:undefined);
  const evmProof=!direct&&lockDepth(maker,first,firstId)?maker:undefined;
  const verified=!!evmProof||payingEvm&&!!row.makerLock||row.makerLock&&maker?.txid===row.makerLock&&maker.asset===first&&
    Number.isSafeInteger(maker.at)&&Number.isSafeInteger(maker.height)&&maker.height>0&&
    (direct?Number.isSafeInteger(maker.depth)&&maker.depth>=6:maker.lockHeight===undefined);
  const closed=closedBeforeSubmission(row,now);
  const title=row.archived?stageTitle(stage,asset):row.historyOnly?"Backup · "+stage:closed?"Funding window closed":mode==="paused"?"Checking saved transaction":expired?"Bid window expired":
    row.preview?"Checking "+asset+" funding":noticePending?"Waiting for the "+asset+" lock":uncertain&&!complete?receipt:
    stage==="lock evidence"&&evmProof?first+" lock finalized":
    (mode==="active"&&automaticTitle(row,first))||row.transfer&&"Check the pending transfer"||
    ownerPayout(row)&&"Collect your "+asset||({
    draft:row.settlementAccount&&(payingEvm||!row.gasRequested)?"Check funding":"Review swap","awaiting maker":"Waiting for the maker","refund reply":"Review refund terms",
    "awaiting claim":"Waiting for claim details","awaiting escrow":"Waiting for escrow",
    "escrow review":"Review the escrow payment","lock evidence":verified?first+" lock checked":"Verify the "+first+" lock",
    "owner locked":row.noticeStatus?"Check "+asset+" funding":"Send the lock confirmation",
    "owner released":"Waiting for the maker to claim","owner submission uncertain":"Check the EVM transaction",
    "owner refunded":"Escrow refunded","draft cancelled":"Cancelled",
    "funding signed":second+" lock signed","funding submitted":"Checking "+second+" funding",
    "awaiting release":"Waiting for "+first+" release","awaiting escrow release":"Check the escrow status",
    "refund ready":"Review "+first+" refund","refund signed":first+" refund prepared","refund submitted":"Checking "+first+" refund",
    "timeout waiting":"Waiting for the second "+first+" deadline","swipe ready":"Review "+first+" timeout payout",
    "swipe signed":first+" payout signed","swipe submitted":"Checking "+first+" payout",
    released:first+" claim available",recoverable:"Review "+second+" recovery",recovered:second+" recovered"
  })[stage]||stage.charAt(0).toUpperCase()+stage.slice(1);
  const proof=row.fundingProof;
  const released=payingEvm&&txid(row.releaseHash)&&txid(funding);
  const evidenced=!!funding&&proof?.txid===funding&&Number.isSafeInteger(proof.depth)&&proof.depth>=6&&Number.isSafeInteger(proof.at);
  const warning=closed||mode==="paused"||!complete&&(expired||recovery||uncertain||timeout);
  if(stage==="draft cancelled"){
    const locks=[];
    if(txid(row.withdrawal))locks.push({name:first+" return",id:row.withdrawal,status:"Finalized"});
    if(row.transfer==="withdraw"&&txid(row.transferHash)&&row.transferHash!==row.withdrawal)
      locks.push({name:first+" return",id:row.transferHash,status:"Checking"});
    // The journal retains the delivery route and accepted terms after cancellation.
    const reason=payingEvm&&row.settlementAccount&&!row.historyOnly?
      !row.route?"Draft closed before sending a bid.":row.route!=="nostr-peer"?null:
      row.duration?"The maker replied, but the bid expired before the lock was submitted.":
      "The bid expired without a verified maker reply.":null;
    return {names,title:reason&&complete?(row.route?"Bid expired":"Draft closed"):title,
      reason,index,complete,warning,locks,checked:[true]};
  }
  if(stage==="owner refunded")return {names,title,index,complete,warning,
    locks:[{name:first+" lock",id:row.makerLock,status:"Finalized"},{name:"Refund",id:row.txid,status:"Finalized"}],
    checked:[true,true,true]};
  const locks=[
    {name:first+" lock",id:firstId,vout:row.makerVout,proof:evmProof,
      status:row.makerLock?(recovery?"Refund verified":settled?"Claim verified":
        verified?(direct?maker.depth+" confirmations":"Finalized"):(direct?"From contract":"Checking escrow")):firstId?"Checking escrow":"Waiting",
      observed:verified?maker?.at:undefined},
    {name:second+" lock",id:funding??row.preview?.txid,vout:row.preview?.index??(funding?row.fundingVout??0:undefined),
      status:row.preview?"Checking confirmations":!funding?"Waiting":released?"Verified at release":evidenced?proof.depth+" confirmations":stage==="funding signed"?"Signed locally":
        stage==="funding submitted"?(uncertain?"Check submission":"Awaiting confirmation"):"Check settlement",
      observed:evidenced?proof.at:undefined}
  ];
  if(row.releaseHash)locks.push({name:first+" release",id:row.releaseHash,status:"Finalized"});
  if(row.claimHash)locks.push({name:first+" claim",id:row.claimHash,status:"Finalized"});
  if(row.payoutHash)locks.push({name:second+" payout",id:row.payoutHash,
    status:row.payout==="confirmed"?"Confirmed":row.payout==="signed"?"Signed locally":"Check confirmation"});
  if(row.refund)locks.push({name:first+" refund",id:row.refund,status:"Confirmed"});
  if(row.txid)locks.push({name:recovery?second+" recovery":timeout&&stage.startsWith("refund ")?first+" refund":
    timeout||row.refund&&direct?first+" timeout payout":first+" claim",id:row.txid,
    status:settled?"Confirmed":uncertain?"Check submission":stage.endsWith(" signed")?"Signed locally":"Awaiting confirmation"});
  return {names,title,index,complete,warning,locks,
    checked:[index>0,!!verified,!!evidenced||released,settled||txid(row.claimHash),complete]};
}

// Counts are for the open detail only. Never use them as proof or journal them.
export function previewLock(row,script,reply,now=Date.now()){
  if(row.stage!=="owner locked"||row.asset!=="XBT"||!["USDC","ETH"].includes(row.pay)||
    row.historyOnly||row.funding||!row.anchored||!reply||reply.script!==script||reply.amount!==row.receive||
    !/^[1-9][0-9]*$/.test(reply.amount)||!/^0014[0-9a-f]{40}$/.test(script))return;
  return candidateView(row,reply,reply,now);
}

// findPayerOutput has matched the raw transaction to the journal's exact
// script and amount. A separate native read must agree on the outpoint.
export function previewCandidate(row,point,reply,now=Date.now()){
  if(row.stage!=="owner locked"||!["BTC","LTC"].includes(row.asset)||!["USDC","ETH"].includes(row.pay)||
    row.historyOnly||row.funding||!Number.isSafeInteger(point?.height)||point.height<=0||
    !(reply?.count>0))return;
  return candidateView(row,point,reply,now);
}

function candidateView(row,point,reply,now){
  const view={...row,preview:{txid:point.txid,index:point.index}};
  const target=confirmationTarget(view);
  if(target&&confirmationCount(target,reply,now)!==undefined)return view;
}

export function confirmationTarget(row){
  if(row.historyOnly||row.stage==="recovered"||row.autoPaused&&row.stage!=="lock evidence")return;
  const {stage,pay,asset}=row;
  let coin,id,index=0;
  if(row.monero){
    const target=moneroProgress(row).target;
    if(target)({coin,txid:id,index}=target);
    // Paying XMR can leave the wallet waiting for a release before it
    // verifies the joint output. Public inclusion is display-only.
    else if(stage==="monero lock submitted"&&pay==="XMR"&&(utxo(asset)||evm(asset))&&
      !row.archived&&row.autoUntil>Date.now()&&!(row.xmrDepth>=10)&&
      txid(row.xmrTxid)&&row.xmrTxid.length===64&&!/^0+$/.test(row.xmrTxid))
      return {coin:"XMR",txid:row.xmrTxid};
  }else if(stage==="owner locked"&&row.preview){
    coin=asset;id=row.preview.txid;index=row.preview.index;
  }else if(stage==="funding submitted"){
    coin=pay;id=row.funding;index=row.fundingVout??0;
  }else if(stage==="lock evidence"&&!missedFunding(row)){
    coin=asset;id=row.makerLock;index=row.makerVout;
  }else if(["claim submitted","refund submitted","swipe submitted","recovery submitted"].includes(stage)){
    coin=stage==="recovery submitted"?pay:asset;id=row.txid;
  }else if(ownerPayout(row)&&["submitted","acknowledged"].includes(row.payout)){
    coin=asset;id=row.payoutHash;
  }
  if(row.monero||row.pendingAction==="lock"){
    const first=row.pay==="XMR"?row.asset:row.pay;
    if(evm(first)){
      const hash=row.monero?row.lock??row.evmLockPending:row.evmHash;
      if(hash&&!lockDepth(row.makerProof,first,hash)&&!row.evmIds?.lock&&!row.settlement&&!row.xmrTxid)
        return evmTarget(first,hash);
    }
  }
  if(stage==="lock evidence"&&evm(coin)&&!progress(row).checked[1])return evmTarget(coin,id);
  if(utxo(coin)&&txid(id)&&id.length===64&&
      Number.isSafeInteger(index)&&index>=0&&index<65536)return {coin,txid:id,index};
}

function evmTarget(coin,id){
  if(txid(id)&&id.startsWith("0x"))return {coin,txid:id,evm:true};
}

export function confirmationCount(target,reply,now=Date.now()){
  if(reply&&reply.coin===target.coin&&reply.txid===target.txid&&reply.index===target.index&&
      !reply.error&&Number.isSafeInteger(reply.observed)&&reply.observed<=now+5000&&now-reply.observed<60000&&
      Number.isSafeInteger(reply.count)&&reply.count>=0&&reply.count<10000000)return reply.count;
}

export function renderProgress(row,{el,button}){
  const {names,title,index,complete,warning,locks,checked,meter:saved,reason}=progress(row);
  const closed=complete&&names.length===1;
  const card=el("section","","swap-progress"+(warning?" attention":closed?" closed":complete?" settled":""));
  card.setAttribute("aria-label","Swap progress");
  if(!row.historyOnly&&row.stage!=="counterparty swipe"&&!complete&&!row.autoPaused&&row.stage!=="draft"&&!closedBeforeSubmission(row))card.classList.add("in-flight");
  const head=el("div"),track=el("ol");
  head.append(el("strong",title),el("small",closed?"Closed":complete?"Complete":"Step "+(index+1)+" of "+names.length));
  names.forEach((name,i)=>{
    const step=el("li","",i===index&&!complete&&!(i===1&&locks[0]?.proof)?"current":checked[i]?"done":i<index?"unchecked":"");
    if(i<index&&!checked[i])step.title="No local confirmation saved";
    step.append(el("span","","step-marker"),el("span",name));
    if(i===index)step.setAttribute("aria-current","step");
    track.append(step);
  });
  card.append(head);
  if(!closed)card.append(track);
  if(reason)card.append(el("small",reason+" No "+row.pay+" lock was submitted.","proof-note"));
  if(row.stage==="awaiting maker"&&row.receipt==="Relay acknowledged"&&Number.isSafeInteger(row.expires)&&row.expires*1000>Date.now())
    card.append(el("small","Relay acknowledged. Waiting for a verified reply by "+new Date(row.expires*1000).toLocaleTimeString()+".","proof-note"));
  if(!row.historyOnly&&row.stage==="owner locked"&&row.noticeStatus==="uncertain"&&!row.preview){
    card.append(el("small","Your "+row.pay+" lock is confirmed. Relay receipt pending. "+(automation(row)==="active"?
      "Paperclip is checking for the maker’s "+row.asset+".":"Check the maker’s "+row.asset+" before continuing.")+" Don’t send another deposit.","proof-note"));
  }
  const target=confirmationTarget(row);
  const finalized=index===1&&locks[0]?.proof;
  if(target||saved||finalized){
    const meter=el("div","","swap-depth"),line=el("div"),bar=el("progress");
    const label=target?.coin==="XMR"?"XMR lock confirmations":
      target&&target.txid===row.observedClaim?target.coin+" claim confirmations":
      saved?.label??(finalized?network(finalized.asset):target.evm?network(target.coin):target.coin)+" confirmations";
    bar.max=finalized||target?.evm?1:saved||target?.coin==="XMR"?10:6;
    bar.setAttribute("aria-label",label);
    bar.hidden=!saved&&!finalized;
    if(finalized)bar.value=1;
    else if(saved)bar.value=saved.depth;
    line.append(el("span",label),el("b",finalized?(finalized.height-finalized.lockHeight+1).toLocaleString()+" · Finalized":
      saved?saved.depth+" of "+bar.max:"Checking…"));
    line.setAttribute("aria-live","polite");
    meter.append(line,bar);
    card.append(meter);
  }
  if(checked.some((ok,i)=>i<index&&!ok)){
    card.append(el("small","Dashed steps have no saved confirmation."+(complete||row.historyOnly||row.autoUntil?"":" Check settlement before continuing."),"proof-note"));
  }
  const transactions=el("details","","swap-menu");
  const titleLine=el("summary","Transactions");
  titleLine.append(el("span",String(locks.filter(lock=>txid(lock.id)).length)));
  transactions.append(titleLine);
  for(const lock of locks){
    const valid=txid(lock.id),item=el(valid?"details":"div","","lock-row");
    const line=el(valid?"summary":"div");
    const missing=row.archived&&/^(Check|Waiting|Awaiting)/.test(lock.status);
    const checking=target?.coin==="XMR"&&target.txid===lock.id&&!Number.isSafeInteger(row.xmrDepth);
    line.append(el("b",lock.name),el("span",missing?(valid?"No saved proof":"No saved ID"):checking?"Checking…":lock.status));
    if(target&&lock.id===target.txid)line.lastChild.classList.add("depth-status");
    item.append(line);
    if(valid){
      line.append(el("small",short(lock.id)));
      const code=el("code",lock.id,"receive-address");
      const copy=button("Copy transaction ID",async e=>{
        if(!e.isTrusted)return;
        try{await navigator.clipboard.writeText(lock.id);copy.textContent="Copied"}
        catch{copy.textContent="Select the ID above to copy"}
      },"quiet");
      if(Number.isInteger(lock.vout))item.append(el("small","Output "+lock.vout));
      if(lock.proof){
        const p=lock.proof;
        item.append(el("small",network(p.asset)+" · Block "+p.lockHeight.toLocaleString()),
          el("small",confirmations(p.height-p.lockHeight+1)+" at verification"));
      }
      if(lock.observed||lock.proof?.at)item.append(el("small",(lock.id===target?.txid?"Last proof · "+lock.status+" · ":"Checked ")+new Date(lock.observed??lock.proof.at).toLocaleString()));
      item.append(code,copy);
    }
    transactions.append(item);
  }
  if(locks.length&&!(row.stage==="awaiting maker"&&locks.every(lock=>!txid(lock.id))))card.append(transactions);
  return card;
}

// Update in place so expanded transaction IDs and user focus survive polling.
export function confirmationReader(card,row,live){
  const target=confirmationTarget(row),meter=card.querySelector(".swap-depth");
  if(!target||!meter)return;
  const value=meter.querySelector("b"),bar=meter.querySelector("progress");
  const status=card.querySelector(".depth-status"),original=status?.textContent;
  let reading=false,nextRead=0;
  return async initial=>{
    if(reading||!live()||Date.now()<nextRead)return;
    reading=true;
    let count;
    try{
      if(initial&&!target.evm&&target.coin!=="XMR")count=confirmationCount(target,initial);
      else if(await chrome.permissions.contains({permissions:["unlimitedStorage"]})&&live()){
        if(target.coin==="XMR"){
          const {moneroStatus}=await import("./operator-xmr-wallet.mjs");
          if(!live()||row.autoUntil<=Date.now())return;
          count=(await moneroStatus(target.txid))?.confirmations;
        }else if(target.evm)count=await pendingDepth(target,msg=>globalThis.paperclip.dispatch(msg));
        else count=confirmationCount(target,await globalThis.paperclip.dispatch({type:"swap-confirmations",...target}));
      }
    }catch{}finally{reading=false}
    if(!live()||!card.isConnected)return;
    if(target.coin==="XMR"){
      // The two nodes attest only to inclusion. Do not change the step,
      // grant, saved depth or the separate check of the amount and address.
      nextRead=Date.now()+(count>=10?60000:30000);
      bar.hidden=count===undefined;
      if(count!==undefined)bar.value=Math.min(count,bar.max);
      value.textContent=count===undefined?"Rechecking…":count<bar.max?count+" of "+bar.max:count.toLocaleString()+" on chain";
      if(status)status.textContent=count===undefined?"Rechecking":confirmations(count);
      return;
    }
    bar.hidden=count===undefined;
    if(count===undefined){
      value.textContent=moneroFundingStatus(row)?"Not verified":"Retrying…";
      if(status)status.textContent=row.makerProof?.txid===target.txid||original==="Awaiting confirmation"?"Rechecking":original;
      return;
    }
    if(target.evm){
      // Finality is a chain checkpoint, not a six-block threshold.
      bar.removeAttribute("value");
      bar.classList.add("finalizing");
      value.textContent=count?count.toLocaleString()+" · Verifying":"Pending";
      if(status)status.textContent=count?confirmations(count):"Pending";
      return;
    }
    bar.value=Math.min(count,bar.max);
    value.textContent=count<bar.max?count+" of "+bar.max:count+(row.makerProof?.txid===target.txid||row.preview&&!row.autoUntil?" · Confirmed":" · Checking proof");
    if(status)status.textContent=count===0?"In mempool":count+(count===1?" confirmation":" confirmations");
  };
}
