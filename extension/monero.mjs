// Only the pinned local helper may open the managed wallet. Public daemons
// receive chain requests from Monero, never a wallet RPC call or a secret.
import {open,storage,sessionRaw,unlocked} from "./vault.mjs";
import {hex} from "./transaction.mjs";
import {withMonero,subaddressCount,maxSubaddress} from "./monero-keys.mjs";
import {receiveCard} from "./receive-card.mjs";
const host="xyz.paperclip.dex_wallet";
const access={permissions:["nativeMessaging"]};
const message=(op,account,extra={})=>({type:"monero",op,account,...extra});
const amount=n=>(String(n/1000000000000n)+"."+String(n%1000000000000n).padStart(12,"0")).replace(/\.?0+$/,"");
const address=/^[48][1-9A-HJ-NP-Za-km-z]{94}$/;
const hash=/^[a-f0-9]{64}$/;
async function request(op,account,extra={}){
  const data=await chrome.runtime.sendNativeMessage(host,message(op,account,extra));
  if(!data||data.error)throw Error();
  return data;
}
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
// Wrap only the managed Monero credentials in the local helper. No extension
// password, seed or plaintext keys go into storage.session.
export async function scanTicket(raw,account){
  if(!await chrome.permissions.contains(access))return;
  const {keys}=await managed(raw,null,account);
  const {scan}=await request("seal-scan",account,{keys});
  if(typeof scan!=="string"||!scan||scan.length>3000)throw Error();
  return {scan,created:Date.now()};
}
export async function moneroBalance({account,onProgress}){
  const {mode,external,xmrAccount,port}=await selection();
  if(external)return xmrAccount?request("balance",xmrAccount,{port}):{unlinked:true};
  const {walletView,viewUntil}=await chrome.storage.session.get(["walletView","viewUntil"]);
  if(!walletView?.ticket?.scan||walletView.account.monero.account!==account||
     !Number.isSafeInteger(viewUntil)||viewUntil<=Date.now())throw Error("No scan session");
  const link=chrome.runtime.connectNative(host);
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
  const fail=()=>say("Could not verify the linked wallet. Check the local Monero wallet RPC, account and available funds.");
  const {external,mode:server,port:rpcPort,xmrAccount}=await selection();
  const account=external?xmrAccount:wallet.account;
  if(!live())return;
  hint.textContent=external?"Separate Monero wallet · Account 0":"Monero mainnet · Backed up by your 24 words";
  const same=async()=>{
    const current=await selection();
    return current.mode===server&&(!external||(current.port===rpcPort&&current.xmrAccount===account));
  };
  if(!external&&mode==="Receive"){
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
  if(!account){
    body.append(el("p","Link a dedicated local Monero wallet. Its own backup is required. The extension recovery words cannot restore XMR."));
    const info=el("details");
    info.append(el("summary","Local setup"),el("p","Open your separate mainnet wallet in monero-wallet-rpc on 127.0.0.1 port "+rpcPort+" with authentication. Set PAPERCLIP_XMR_WALLET_RPC_LOGIN for the local helper and restart Brave. Never enter the RPC login here. Do not share the wallet used by BasicSwap."));
    body.append(info,button("Check local wallet",async b=>{
      b.disabled=true;
      try{
        if(!await chrome.permissions.request(access)||!live())throw Error();
        const r=await request("link",undefined,{port:rpcPort});
        if(!live()||!hash.test(r.account)||!address.test(r.primary))throw Error();
        body.replaceChildren(el("p","Confirm this is the primary address of your backed-up Monero wallet (account 0)."),
          el("code",r.primary,"receive-address"),button("Link this wallet",async()=>{
            if(!live())return;
            await chrome.storage.local.set({xmrAccount:r.account});
            close();
          },"primary"));
        say("");
      }catch{fail()}finally{b.disabled=false}
    },"primary"));
    return;
  }
  if(external)body.append(button("Unlink wallet",async()=>{
    await chrome.storage.local.remove("xmrAccount");close();
  },"quiet"));
  if(mode==="Receive"){
    const place=el("div");
    body.prepend(place);
    async function receive(fresh){
      try{
        const key="xmr-address-"+account;
        if(!await chrome.permissions.request(access)||!live())return;
        const record=await navigator.locks.request(key,async()=>{
          if(!live()||!await same())throw Error();
          const now=await request("link",undefined,{port:rpcPort});
          if(now.account!==account||!live())throw Error();
          const previous=(await chrome.storage.local.get(key))[key];
          const result=fresh||!previous?await request("receive",account,{port:rpcPort}):
            await request("existing",account,{port:rpcPort,index:previous.index});
          if(!address.test(result.address)||result.address[0]!=="8"||
             !Number.isSafeInteger(result.index)||result.index<1)throw Error();
          // A restored linked wallet can lag the last index issued here.
          if(previous&&(fresh?result.index<=previous.index||result.address===previous.address:
             result.index!==previous.index||result.address!==previous.address))throw Error();
          if(fresh||!previous)await chrome.storage.local.set({[key]:result});
          return result;
        });
        if(!live())return;
        const rotate=button("New subaddress",async b=>{
          b.disabled=true;try{await receive(true)}finally{b.disabled=false}
        });
        place.replaceChildren(receiveCard("XMR",record.address,"Account 0 · Subaddress "+record.index,rotate,button,el));
        say("Keep the Monero wallet backup separately.");
      }catch{fail()}
    }
    if(freshAddress)await receive(true);
    else place.append(button("Show subaddress",b=>{b.disabled=true;receive(false).finally(()=>b.disabled=false)},"primary"));
    return;
  }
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
  const vault=await storage(),useSession=await unlocked(vault);
  if(!live())return;
  const to=field("Monero address"),qty=field("Amount in XMR"),pass=field("Extension password","password");
  pass.parentElement.hidden=useSession;
  qty.inputMode="decimal";
  const sign=button("Sign for review",async b=>{
    const dest=to.value.trim(),value=qty.value.trim();
    if(!address.test(dest))return say("Use a standard mainnet address or subaddress.");
    if(!/^(0|[1-9]\d{0,7})(\.\d{1,12})?$/.test(value))return say("Enter a positive amount with up to 12 decimal places.");
    const [whole,part=""]=value.split(".");
    const sum=BigInt(whole+part.padEnd(12,"0"));
    if(sum<1n||sum>=2n**64n)return say("Amount out of range.");
    b.disabled=to.disabled=qty.disabled=pass.disabled=true;
    let port;
    try{
      if(!await chrome.permissions.request(access)||!live())throw Error();
      const raw=useSession?await sessionRaw(vault,true):await open(vault,pass.value);
      let options;
      try{options=external?{port:rpcPort}:await managed(raw,server,account)}
      finally{raw.fill(0);pass.value=""}
      if(!live()||!await same())throw Error();
      port=chrome.runtime.connectNative(host);
      say("Checking the wallet and network fee. Keep this window open.");
      const draft=await exchange(port,message("prepare",account,{...options,amount:String(sum),to:dest}));
      options=null;
      if(!live()||!hash.test(draft.txid)||draft.amount!==String(sum)||draft.to!==dest||BigInt(draft.fee)<=0n)throw Error();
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
      body.append(label,submit,cancel);
      say("Signed locally. Confirm within 50 seconds.");
    }catch{
      port?.disconnect();pass.value="";
      b.disabled=to.disabled=qty.disabled=pass.disabled=false;
      say("Could not sign. Check the extension password, linked Monero wallet, destination and unlocked funds.");
    }
  },"primary");
  body.append(sign);
  say("Your local Monero wallet signs first. Review the exact fee before broadcasting.");
}
