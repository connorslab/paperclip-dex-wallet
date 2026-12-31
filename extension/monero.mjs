import {withdrawalFee} from "./withdrawal-fee.mjs";
import {sendMax} from "./send-max.mjs";
// The browser worker opens the managed wallet. Public daemons
// receive chain requests from Monero, never a wallet RPC call or a secret.
import {open,storage,sessionRaw,canSend} from "./vault.mjs";
import {hex} from "./transaction.mjs";
import {withMonero,subaddressCount,maxSubaddress} from "./monero-keys.mjs";
import {receiveCard} from "./receive-card.mjs";

const access={permissions:["unlimitedStorage"]};
const message=(op,account,extra={})=>({type:"monero",op,account,...extra});
const amount=n=>(String(n/1000000000000n)+"."+String(n%1000000000000n).padStart(12,"0")).replace(/\.?0+$/,"");
const address=/^[48][1-9A-HJ-NP-Za-km-z]{94}$/;
const hash=/^[a-f0-9]{64}$/;
export async function selection(){
  const {xmrAccount,xmrConfig}=await chrome.storage.local.get(["xmrAccount","xmrConfig"]);
  const mode=xmrConfig?.mode??(xmrAccount?"linked":"default");
  return {mode,port:xmrConfig?.port??18083,external:mode==="linked",xmrAccount};
}
async function managed(raw,server,account){
  return withMonero(raw,k=>{
    if(k.account!==account)throw Error("Account changed");
    return {server,keys:{primary:k.primary,first:k.subaddress(1),count:subaddressCount,last:k.subaddress(subaddressCount),
      spend:hex(k.spend),view:hex(k.view),password:hex(k.password)}};
  });
}
// A scan is bound to the current unlock. No private keys in session storage.
export async function scanTicket(raw,account){
  return {scan:crypto.randomUUID(),created:Date.now()};
}
export async function moneroBalance({account,onProgress}){
  const {mode,external,xmrAccount,port}=await selection();
  if(external)return {unlinked:true};
  const {walletView,viewUntil}=await chrome.storage.session.get(["walletView","viewUntil"]);
  if(!walletView?.ticket?.scan||walletView.account.monero.account!==account||
     !Number.isSafeInteger(viewUntil)||viewUntil<=Date.now())throw Error("No scan session");
  const link=await globalThis.paperclip.stream();
  try{
    return await exchange(link,message("balance",account,{
      server:mode,scan:walletView.ticket.scan,progress:true
    }),onProgress);
  }finally{link.disconnect()}
}
function exchange(port,msg,onProgress){
  return new Promise((resolve,reject)=>{
    const finish=()=>{
      port.onDisconnect.removeListener(lost);
      port.onMessage.removeListener(done);
      clearTimeout(timer);
    };
    const lost=()=>{finish();reject(Error("Disconnected"))};
    const done=res=>{
      if(onProgress&&res?.progress&&!res.error){onProgress(res);return}
      finish();
      if(res?.error)reject(Error());else resolve(res);
    };
    const timer=setTimeout(lost,onProgress?605000:msg.op==="prepare"&&msg.server?125000:20000);
    port.onDisconnect.addListener(lost);
    port.onMessage.addListener(done);
    port.postMessage(msg);
  });
}
export async function moneroCard({mode,body,note,live,button,el,close,back,wallet,hint,freshAddress=false}){
  const say=text=>{if(live())note.textContent=text};
  const {external,mode:server}=await selection();
  if(!live())return;
  if(external){
    say("This wallet was linked to a separate account. Choose a Monero server in Connections to use your built-in account. Funds in the original wallet stay there.");
    return;
  }
  const account=wallet.account;
  hint.textContent="Monero mainnet · Backed up by your recovery phrase";
  const same=async()=>(await selection()).mode===server;
  if(mode==="Receive"){
    const key="xmr-index-"+account;
    const display=async fresh=>{
      // Serialize rotation with the history merge performed by Sync XMR.
      const slot=await navigator.locks.request(key+"-used",async()=>{
        if(!live()||!await same())return;
        const flags=await chrome.storage.local.get([key,key+"-used"]);
        const current=flags[key]??0,used=flags[key+"-used"]??[];
        if(!Number.isInteger(current)||current<0||!Array.isArray(used))throw Error();
        if(!used.every(i=>Number.isInteger(i)&&i>=0&&i<maxSubaddress))throw Error();
        const next=used.reduce((n,i)=>Math.max(n,i+1),0);
        const index=Math.max(next,current+(fresh?1:0));
        const limit=Math.min(maxSubaddress,next+subaddressCount);
        if(index>=limit)return say("No more subaddresses available. Sync XMR to check for payments.");
        if(index!==current)await chrome.storage.local.set({[key]:index});
        return {index,limit};
      });
      if(!slot||!live())return;
      // Don't take the session lock while holding the scan history lock.
      // Keep the unlock cache small, deriving later addresses only on demand.
      const {index,limit}=slot;
      let addr=wallet.addresses[index];
      if(!addr){
        const raw=await sessionRaw(await storage());
        try{
          addr=await withMonero(raw,k=>{
            if(k.account!==account)throw Error();
            return k.subaddress(index+1);
          });
        }finally{raw.fill(0)}
      }
      if(!live()||!await same()||!address.test(addr))return;
      const rotate=button("New subaddress",b=>{
        b.disabled=true;
        display(true).catch(()=>say("Could not load a new address. Reopen Receive to try again."));
      });
      rotate.disabled=index+1>=limit;
      body.replaceChildren(receiveCard("XMR",addr,"Subaddress "+(index+1),rotate,button,el));
      say(rotate.disabled?(limit===maxSubaddress?"Address limit reached.":
        "All 100 unused addresses issued. Sync XMR after a payment to unlock more."):
        "Earlier addresses remain yours. Use Sync XMR to scan for payments.");
    };
    await display(freshAddress);
    return;
  }
  body.className="transfer-form";
  const key="xmr-last-"+account;
  const last=(await chrome.storage.local.get(key))[key];
  if(last){
    body.append(el("p",last.accepted?"Last submitted transaction":"Submission uncertain. Check this transaction in the Monero wallet."),
      el("code",last.txid,"receive-address"));
    if(!last.accepted)return;
  }
  const field=(label,type="text")=>{
    const row=el("label",label),input=el("input");
    input.type=type;input.autocomplete="off";input.spellcheck=false;
    row.append(input);body.append(row);return input;
  };
  const vault=await storage();let useSession=await canSend(vault);
  if(!live())return;
  const to=field("Monero address"),qty=field("Amount in XMR"),pass=field("Extension password","password");
  pass.parentElement.hidden=useSession;
  qty.inputMode="decimal";qty.placeholder="0.00";
  const max=sendMax(qty,button,el,enabled=>say(enabled?
    "All unlocked XMR minus fees. Combining subaddresses can link them.":
    "Review the exact fee before broadcasting."));
  const fee=withdrawalFee("XMR");
  pass.parentElement.before(fee.root);
  const sign=button("Sign for review",async b=>{
    const dest=to.value.trim(),value=qty.value.trim();
    if(!address.test(dest))return say("Use a standard mainnet address or subaddress.");
    const sweep=qty.readOnly;
    if(!sweep&&!/^(0|[1-9]\d{0,7})(\.\d{1,12})?$/.test(value))return say("Enter a positive amount with up to 12 decimal places.");
    const [whole,part=""]=value.split(".");
    let sum=sweep?null:BigInt(whole+part.padEnd(12,"0"));
    if(!sweep&&(sum<1n||sum>=2n**64n))return say("Amount out of range.");
    if(useSession&&!await canSend(vault)){
      useSession=false;
      pass.parentElement.hidden=false;
      pass.focus();
    }
    if(b.disabled||!live())return;
    if(!useSession&&!pass.value)return say("Enter your wallet password to sign.");
    fee.root.disabled=b.disabled=max.disabled=to.disabled=qty.disabled=pass.disabled=true;
    let port;
    try{
      if(!await chrome.permissions.contains(access)||!live())throw Error();
      const raw=useSession?await sessionRaw(vault,true,true):await open(vault,pass.value);
      let options;
      try{options=await managed(raw,server,account)}
      finally{raw.fill(0);pass.value=""}
      if(!live()||!await same())throw Error();
      port=await globalThis.paperclip.stream();
      if(!live()||!await same())throw Error();
      say("Checking the wallet and network fee. Keep this window open.");
      const priority=fee.priority();
      const draft=await exchange(port,message("prepare",account,{...options,priority,amount:sweep?"max":String(sum),to:dest}));
      options=null;
      if(sweep){
        if(!/^[1-9][0-9]{0,19}$/.test(draft.amount)||BigInt(draft.amount)>=2n**64n)throw Error();
        sum=BigInt(draft.amount);
      }
      if(!live()||draft.priority!==priority||!hash.test(draft.txid)||draft.amount!==String(sum)||draft.to!==dest||BigInt(draft.fee)<=0n)throw Error();
      const deadline=Date.now()+50000;
      const timer=setInterval(()=>{
        if(!live()||Date.now()>=deadline){
          clearInterval(timer);port.disconnect();
          if(live()){body.replaceChildren();say("Review expired. Nothing broadcast.")}
        }
      },500);
      const ack=el("input"),label=el("label"," I checked this XMR transfer");
      ack.type="checkbox";label.prepend(ack);
      const cancel=button("Cancel",()=>{clearInterval(timer);port.disconnect();close()},"quiet");
      const submit=button("Broadcast XMR",async send=>{
        if(!live()||!ack.checked||Date.now()>=deadline)return;
        send.disabled=cancel.disabled=back.disabled=ack.disabled=true;
        clearInterval(timer);
        let attempted=false;
        try{
          await navigator.locks.request(key,async()=>{
            const state=await chrome.storage.local.get([key,"xmrAccount"]);
            if(!await same()||state[key]?.txid!==last?.txid||!live()||Date.now()>=deadline)throw Error();
            await chrome.storage.local.set({[key]:{txid:draft.txid,accepted:false}});
            if(!live())return;
            attempted=true;
            const result=await exchange(port,message("relay",account,{txid:draft.txid}));
            if(result.txid!==draft.txid)throw Error();
            await chrome.storage.local.set({[key]:{txid:draft.txid,accepted:true}});
            say("Submitted to your Monero wallet. Check it for confirmation.");
          });
        }catch{say(attempted?"Submission uncertain. Check the transaction ID before retrying.":"Wallet changed. Nothing sent.")}
        finally{port.disconnect();back.disabled=false;body.replaceChildren(el("code",draft.txid,"receive-address"))}
      },"primary");
      submit.disabled=true;ack.onchange=()=>{submit.disabled=!ack.checked};
      label.classList.add("approval-check");
      body.replaceChildren(el("strong","Confirm XMR broadcast","approval-step"),el("span","Recipient address · XMR","approval-caption"),el("code",dest,"receive-address"));
      for(const [name,n] of [["Recipient",sum],["Network fee",BigInt(draft.fee)],["Total debit",sum+BigInt(draft.fee)]]){
        const row=el("div",name,"coin-head");row.append(el("b",amount(n)+" XMR"));body.append(row);
      }
      const tier=el("div","Fee priority","coin-head");
      tier.append(el("b",fee.label()));
      body.querySelector(".coin-head").after(tier);
      body.append(label,submit,cancel);
      say("Signed locally. Confirm within 50 seconds.");
    }catch{
      port?.disconnect();pass.value="";
      fee.root.disabled=b.disabled=max.disabled=to.disabled=qty.disabled=pass.disabled=false;
      say("Could not sign. Check the destination, connection and unlocked funds.");
    }
  },"primary");
  body.append(sign);
  say("Your local Monero wallet signs first. Review the exact fee before broadcasting.");
}
