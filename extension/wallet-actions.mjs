import {withdrawalFee,withdrawalRate,rateUnit} from "./withdrawal-fee.mjs";
import {sendMax} from "./send-max.mjs";
import {open,storage,sessionRaw,canSend} from "./vault.mjs";
import {moneroCard} from "./monero.mjs";
import {receiveCard} from "./receive-card.mjs";
import {manageCoin,point,frozen,rememberUsed,scriptWindow,changeIndex} from "./coin-manager.mjs";
import {destination} from "./receive.mjs";
import {parseAmount,formatAmount,selectTransfer,planTransfer,verifyPrevious,signTransfer} from "./transfer.mjs";


function el(tag,text="",cls=""){
  const n=document.createElement(tag);
  n.className=cls;
  n.textContent=text;
  return n;
}
function button(label,fn,cls=""){
  const b=el("button",label,cls);
  b.type="button";
  b.onclick=e=>{if(e.isTrusted&&!b.disabled)fn(b)};
  return b;
}
const status=()=>{
  const p=el("p","","notice");
  p.setAttribute("role","status");
  return p;
};
async function connection(coin){
  const {servers={}}=await chrome.storage.local.get("servers");
  return servers[coin]||defaults[coin];
}
async function query(coin,endpoint,op,options={}){
  const result=await globalThis.paperclip.dispatch({type:"wallet",coin,endpoint,op,allowRewards:true,...options});
  if(!result||result.error)throw Error("Connection failed");
  return result;
}
export function coinActions(account,active,balance=()=>null){
  const locks="addresses-"+account.fingerprint;
  // Inventory includes extra proofs for mining rewards. Reuse only for display
  // in this popup. Send always queries and validates inputs independently.
  const inventories=new Map();
  return panel=>{
    const card=el("div","","coin-card");
    card.hidden=true;
    panel.append(card);
    let token=0,onBalance;
    card.addEventListener("balance",()=>onBalance?.());
    function close(){
      token++;
      onBalance=null;
      card.replaceChildren();
      card.hidden=true;
      panel.classList.remove("managing");
      panel.querySelectorAll(".chosen").forEach(n=>n.classList.remove("chosen"));
    }
    function openCard(coin,mode,row,selected){
      close();
      const stamp=token;
      const live=()=>active()&&token===stamp&&card.isConnected;
      const name=coin==="BTC"?"Bitcoin":coin==="XBT"?"Bitcoin Blake2b":coin==="XMR"?"Monero":"Litecoin";
      row.classList.add("chosen");
      const top=el("div","","coin-head");
      const back=button("Close",close,"quiet");
      top.append(el("strong",mode==="Details"?name:mode+" "+coin),back);
      const hint=el("p",coin==="XMR"?"Monero mainnet":name+" only"+(coin==="LTC"?".":" · BTC and XBT share the same address prefix."),"network-hint");
      card.append(top,hint);
      card.hidden=false;
      panel.classList.add("managing");
      requestAnimationFrame(()=>{
        if(live())card.scrollIntoView({block:"nearest"});
      });
      const body=el("div"),note=status();
      card.append(body,note);
      if(mode==="Details"){
        body.className="coin-manager";
        hint.hidden=true;
        const load=async(history=false)=>{
          if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})||!live())throw Error();
          const endpoint=await connection(coin);
          const scripts=account.keys[coin].flat().map(a=>a.script);
          if(history&&endpoint!=="rpc"){
            const prefix=locks+"-"+coin+"-used-";
            const seen=await chrome.storage.local.get(scripts.map(s=>prefix+s));
            const unknown=scripts.filter(s=>seen[prefix+s]!==true);
            return unknown.length?query(coin,endpoint,"used",{scripts:unknown}):{used:[]};
          }
          const key=JSON.stringify([endpoint,scripts]), snapshot=balance(coin);
          let entry=inventories.get(coin);
          if(!entry||entry.key!==key||entry.snapshot!==snapshot||performance.now()-entry.at>=30000){
            entry={key,snapshot,at:performance.now(),read:query(coin,endpoint,"inventory",{scripts})};
            inventories.set(coin,entry);
          }
          const data=structuredClone(await entry.read.catch(error=>{
            if(inventories.get(coin)===entry)inventories.delete(coin);
            throw error;
          }));
          if(history)return {used:data.rows.map(r=>r.script),readonly:true};
          return {...data,readonly:endpoint==="rpc"};
        };
        manageCoin({coin,account,row,body,note,button,el,live,load,lock:locks,
          go:(mode,input)=>openCard(coin,mode,row,input)}).catch(()=>fail("Could not load wallet details."));
        return;
      }
      if(coin==="XMR"){
        moneroCard({mode,body,note,live,button,el,close,back,hint,wallet:account.monero,freshAddress:selected==="new"}).catch(()=>{note.textContent="Local wallet unavailable."});
        return;
      }
      const pair=account.keys[coin];
      const key=locks+"-"+coin;
      const lastTransfer=key+"-last";
      function fail(message){
        if(live()){
          note.classList.remove("address-balance");
          note.textContent=message;
        }
      }
      async function receive(fresh=false){
        await navigator.locks.request(locks,async()=>{
          if(!live())return;
          const {current,unused}=await scriptWindow(key,pair[0]);
          const i=unused(current+(fresh?1:0));
          if(!pair[0][i])return fail("No unused address remains in the recovery window. Your previous addresses still work.");
          if(!live())return;
          if(i!==current)await chrome.storage.local.set({[key]:i});
          if(!live())return;
          const item=pair[0][i];
          const rotate=button("New address",async b=>{
            b.disabled=true;
            try{await receive(true)}catch{fail("Could not save a new address.")}
            finally{b.disabled=false}
          });
          rotate.disabled=unused(i+1)>=pair[0].length;
          const more=el("details");
          more.append(el("summary","Address details"),el("p","Native SegWit · "+item.path));
          if(coin==="XBT"||coin==="BTC")more.append(el("p",coin==="BTC"?
            "Mining directly here? A block reward unlocks 100 blocks after it is mined.":
            "Mining directly here? Extended maturity can lock a block reward for 25,920 blocks. Check UTXOs for its unlock height."));
          more.append(button("View address history",()=>openCard(coin,"Details",row),"quiet"));
          body.replaceChildren(receiveCard(coin,item.address,coin+" receiving address "+(i+1),rotate,button,el),more);
          // Never rotate a displayed address when a deposit arrives.
          onBalance=()=>{
            const state=balance(coin);
            const outputs=state?.rows?.filter(r=>r.script===item.script)??[];
            if(!outputs.length){note.textContent=i?"Earlier addresses remain yours.":"";return}
            const {pending,immature,confirmed}=outputs.reduce((sum,r)=>{
              const kind=r.height<=0?"pending":r.matures>state.height?"immature":"confirmed";
              sum[kind]+=BigInt(r.amount);
              return sum;
            },{pending:0n,immature:0n,confirmed:0n});
            note.classList.add("address-balance");
            note.textContent=[["Pending",pending],["Immature",immature],["Confirmed",confirmed]]
              .filter(([,n])=>n).map(([label,n])=>label+" · "+formatAmount(n)+" "+coin).join(" · ");
            if(immature){
              const next=Math.min(...outputs.filter(r=>r.matures>state.height).map(r=>r.matures));
              note.textContent+=" · Next unlock at block "+next.toLocaleString("en-US");
            }
          };
          onBalance();
        });
      }
      if(mode==="Receive"){
        receive(selected==="new").catch(()=>fail("Could not load your address."));
        return;
      }
      body.className="transfer-form";
      const field=(label,placeholder,type="text")=>{
        const l=el("label",label),f=el("input");
        f.placeholder=placeholder;f.type=type;f.autocomplete="off";f.spellcheck=false;
        l.append(f);body.append(l);
        return f;
      };
      const amount=n=>formatAmount(n)+" "+coin;
      const scripts=pair.flat().map(a=>a.script);
      const counter=key+"-change";
      // Read the original input's history on the selected server. A server's
      // display status never releases a reservation or triggers a rebroadcast.
      function watchTransfer(receipt,output){
        const script=pair.flat()[receipt.input]?.script;
        if(!script)return;
        let reading=false;
        onBalance=async()=>{
          if(reading||!live()||!output.isConnected)return;
          const state=balance(coin);
          const unavailable="Status unavailable. Check the transaction before retrying.";
          if(!Number.isSafeInteger(state?.height)){output.textContent=unavailable;return}
          reading=true;
          try{
            let match=state.rows?.find(r=>r.txid===receipt.txid);
            if(!match){
              const endpoint=await connection(coin);
              if(endpoint==="rpc"||!await chrome.permissions.contains({permissions:["unlimitedStorage"]}))throw Error();
              if(!live()||!output.isConnected)return;
              const history=await query(coin,endpoint,"swap-history",{script});
              match=history.rows.find(r=>r.txid===receipt.txid);
            }
            if(!live()||!output.isConnected)return;
            if(!Number.isSafeInteger(match?.height)||match.height< -1||match.height>state.height)throw Error();
            const n=match.height>0?state.height-match.height+1:0;
            output.textContent=n?"Server reports "+n+(n===1?" confirmation.":" confirmations."):"Pending confirmation.";
          }catch{if(live()&&output.isConnected)output.textContent=unavailable}
          finally{reading=false}
        };
      }
      const held=r=>"sent-"+coin+"-"+point(r);
      const spendHint=selected?"Only the selected output will be spent.":"Available after 6 confirmations. Combining inputs can link addresses.";
      async function funds(){
        if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})||!live())throw Error();
        const endpoint=await connection(coin);
        if(endpoint==="rpc")throw Error("Local RPC is read only. Choose Electrum in Connections to send.");
        const snap=await query(coin,endpoint,"coins",{scripts});
        await rememberUsed(account,coin,snap.rows.map(r=>r.script));
        const flags=await chrome.storage.local.get(snap.rows.flatMap(r=>[held(r),frozen(coin,r)]));
        snap.rows=snap.rows.filter(r=>!flags[held(r)]&&!flags[frozen(coin,r)]&&
          (!selected||point(r)===point(selected)&&r.amount===selected.amount&&r.script===selected.script));
        if(selected&&!snap.rows.length)throw Error("Selected input is frozen or unavailable. Choose another UTXO.");
        return {snap,endpoint};
      }
      function explain(e){
        fail(/^(Insufficient spendable|Network fee|Network minimum|Enter a fee rate|Local RPC|Selected input|No fresh)/.test(e.message)?e.message:
          "Could not verify funds and fees. Check Connections and the selected server.");
      }
      async function proofsFor(p,endpoint){
        const proofs=new Map(),pending=[...new Map(p.inputs.map(({row})=>[row.txid,row])).values()];
        async function next(){
          while(pending.length){
            if(!live())throw Error();
            const {txid,height}=pending.pop();
            proofs.set(txid,await query(coin,endpoint,"previous",{height,txid}));
          }
        }
        await Promise.all(Array.from({length:Math.min(3,pending.length)},next));
        return proofs;
      }
      function form(to="",value="",custom,previousMax){
        body.replaceChildren();
        if(selected)body.append(el("strong","Selected input · "+amount(BigInt(selected.amount)),"output-value"),el("code",point(selected),"receive-address"));
        const addr=field("Recipient address",coin==="LTC"?"ltc1q…":"bc1q…");
        addr.value=to;
        const qty=field("Amount in "+coin,"0.00");
        qty.inputMode="decimal";qty.value=value;
        let maximum=previousMax;
        const fee=withdrawalFee(coin,custom,()=>{
          fail(spendHint);
          if(qty.readOnly&&maximum)previewMax();
        });
        body.append(fee.root);
        const busy=state=>{fee.root.disabled=max.disabled=reviewButton.disabled=addr.disabled=qty.disabled=state};
        // Estimates never authorize a transfer. Max and review refresh the inputs and rate.
        if(maximum)fee.update(maximum);
        else connection(coin).then(server=>query(coin,server,"fees")).then(
          data=>{if(!maximum&&fee.root.isConnected)fee.update(data)},
          ()=>fee.update(null)
        );
        function priced(snap){
          return {...snap,rate:withdrawalRate(coin,snap,fee.value())};
        }
        function previewMax(){
          try{
            const quote=selectTransfer(pair,priced(maximum),"max");
            qty.value=formatAmount(quote.amount);
            fail((selected?"Selected output":quote.inputs.length+" spendable output"+(quote.inputs.length===1?"":"s"))+
              " · "+amount(quote.fee)+" fee deducted."+(quote.inputs.length>1?" Combining inputs can link addresses.":""));
          }catch(e){qty.value="";explain(e)}
        }
        const max=sendMax(qty,button,el,async enabled=>{
          fail(spendHint);
          if(!enabled)return;
          busy(true);
          fail("Checking spendable funds and fees…");
          try{
            maximum=(await funds()).snap;
            fee.update(maximum);
            previewMax();
          }catch(e){
            qty.readOnly=false;max.setAttribute("aria-pressed","false");qty.placeholder="0.00";explain(e);
          }finally{busy(false)}
        });
        if(maximum){
          qty.readOnly=true;
          max.setAttribute("aria-pressed","true");
        }
        const reviewButton=button("Review transfer",async b=>{
          const to=addr.value.trim(),value=qty.value.trim();
          let sum;
          try{
            if(Object.entries(account.keys).some(([c,p])=>c!==coin&&p.flat().some(a=>a.address===to)))
              return fail("That address belongs to a different coin in this wallet.");
            destination(coin,to);
          }catch{return fail("Use a valid "+coin+" native SegWit address starting with "+(coin==="LTC"?"ltc1q.":"bc1q."))}
          if(fee.value()!==undefined){
            try{withdrawalRate(coin,{rate:1000,floor:1000},fee.value())}catch(e){return explain(e)}
          }
          if(qty.readOnly&&!value)return fail("Check the fee rate or turn off Send max.");
          try{sum=parseAmount(value)}catch{return fail("Enter at least 0.00000546 with up to eight decimal places.")}
          busy(true);
          fail("Checking confirmed funds and fees…");
          try{
            const {snap,endpoint}=await funds();
            fee.update(snap);
            if(qty.readOnly)maximum=snap;
            const p=planTransfer(coin,pair,priced(snap),to,qty.readOnly?"max":sum,await changeIndex(key,pair[1]));
            if(p.max&&p.amount!==sum){
              qty.value=formatAmount(p.amount);
              return fail("Funds or fees changed. Check the updated maximum before continuing.");
            }
            const proofs=await proofsFor(p,endpoint);
            for(const {row} of p.inputs)verifyPrevious(coin,row,proofs.get(row.txid));
            if(live())await review(p,endpoint,proofs,fee.value(),p.max?snap:undefined);
          }catch(e){explain(e)}
          finally{busy(false)}
        },"primary");
        body.append(reviewButton);
        fail(spendHint);
        const recent=el("details");
        recent.hidden=true;
        body.append(recent);
        chrome.storage.local.get(lastTransfer).then(data=>{
          const receipt=data[lastTransfer];
          if(!live()||!receipt||!recent.isConnected)return;
          recent.hidden=false;
          const status=el("p",receipt.accepted?"Awaiting confirmation.":"A broadcast may have occurred. Check this ID before sending again.");
          recent.append(el("summary","Last transfer"),status,el("code",receipt.txid,"receive-address"));
          watchTransfer(receipt,status);
          if(balance(coin)?.rows?.some(r=>r.txid===receipt.txid))onBalance?.();
        });
      }
      async function review(p,endpoint,proofs,custom,maximum){
        const vault=await storage();let useSession=await canSend(vault);
        if(!live())return;
        const step=el("strong","1 of 2 · Review before signing","approval-step");
        body.replaceChildren(step,el("span","Recipient address · "+coin,"approval-caption"),el("code",p.address,"receive-address"));
        const input=el("details","","approval-data");
        input.append(el("summary",p.inputs.length===1?"Spending 1 input":"Spending "+p.inputs.length+" inputs"));
        const list=el("div","","transfer-inputs");
        for(const {row} of p.inputs)list.append(el("small",amount(BigInt(row.amount))),el("code",point(row),"receive-address"));
        input.append(list);
        body.append(input);
        for(const [label,n] of [["Recipient",p.amount],["Network fee",p.fee],["Total debit",p.amount+p.fee]]){
          const line=el("div",label,"coin-head");line.append(el("b",amount(n)));body.append(line);
        }
        const rate=el("p","","fee-breakdown");
        const description=(custom===undefined?"Automatic":"Custom")+" · "+p.rate/1000+" "+rateUnit(coin);
        rate.textContent=description+" · ~"+p.vbytes+" vB";
        body.append(rate);
        if(p.addedFee)body.append(el("p",amount(p.addedFee)+" included in the fee because the change would be too small.","network-hint"));
        const expires=Date.now()+90000;
        const reservations=p.inputs.map(({row})=>held(row));
        const keys=[...reservations,...p.inputs.map(({row})=>frozen(coin,row))];
        const blocked=async()=>{
          const flags=await chrome.storage.local.get(keys);
          return keys.some(k=>flags[k]);
        };
        const edit=button("Edit",()=>form(p.address,formatAmount(p.amount),custom,maximum),"quiet");
        const pass=field("Wallet password","Unlock to sign","password");
        pass.parentElement.hidden=useSession;
        const sign=button("Sign transfer",async b=>{
          if(Date.now()>=expires)return fail("Refresh the expired quote.");
          if(useSession&&!await canSend(vault)){
            useSession=false;
            pass.parentElement.hidden=false;
            pass.focus();
          }
          if(b.disabled||!live())return;
          if(!useSession&&!pass.value)return fail("Enter your wallet password.");
          b.disabled=edit.disabled=true;
          let raw;
          try{
            raw=useSession?await sessionRaw(vault,true,true):await open(vault,pass.value);
            pass.value="";
            if(!live())return;
            // Revalidate the reviewed proofs locally. Broadcast still checks every live output.
            if(await blocked()||!live()||Date.now()>=expires)throw Error();
            const signed=await signTransfer(raw,p,proofs);
            if(!live())return;
            pass.parentElement.remove();b.remove();edit.remove();
            const cancel=button("Cancel",close,"quiet");
            const confirm=el("input"),confirmLabel=el("label"," I checked the recipient and "+coin+" network");
            confirm.type="checkbox";
            confirmLabel.prepend(confirm);
            const send=button("Broadcast "+coin,async submit=>{
              if(!confirm.checked||!live())return;
              submit.disabled=cancel.disabled=back.disabled=confirm.disabled=true;
              await navigator.locks.request(locks,async()=>{
                let attempted=false;
                const receipt={txid:signed.txid,input:pair.flat().findIndex(a=>a.script===p.inputs[0].row.script)};
                try{
                  if(!live()||Date.now()>=expires||await connection(coin)!==endpoint||
                     (p.change&&await changeIndex(key,pair[1])!==p.changeIndex)||await blocked())throw Error();
                  const scripts=[...new Set(p.inputs.map(({row})=>row.script))];
                  const current=await query(coin,endpoint,"coins",{scripts});
                  if(current.floor>p.rate)throw Error();
                  const available=new Map(current.rows.map(r=>[point(r),r]));
                  for(const {row} of p.inputs){
                    const r=available.get(point(row));
                    if(!r||r.amount!==row.amount||r.script!==row.script||r.height!==row.height||r.matures!==row.matures||
                       !(current.height>=row.height+5)||(r.matures!==undefined&&current.height<r.matures))throw Error();
                  }
                  if(!live()||Date.now()>=expires||await blocked())throw Error();
                  await chrome.storage.local.set({...Object.fromEntries(reservations.map(k=>[k,signed.txid])),[lastTransfer]:{...receipt,accepted:false},
                    ...(p.change?{[counter]:p.changeIndex+1}:{})});
                  if(!live())return;
                  attempted=true;
                  const result=await query(coin,endpoint,"broadcast",{raw:signed.raw});
                  if(result.txid!==signed.txid)throw Error();
                  await chrome.storage.local.set({[lastTransfer]:{...receipt,accepted:true}});
                  if(live())body.replaceChildren(el("strong","Transfer submitted"),el("code",signed.txid,"receive-address"));
                  fail("Waiting for network confirmation.");
                }catch{
                  if(live())body.replaceChildren(el("code",signed.txid,"receive-address"));
                  fail(attempted?"Submission uncertain. Check this transaction ID before retrying.":"Transfer expired or input changed. Nothing sent.");
                }finally{
                  back.disabled=false;
                  if(attempted){
                    inventories.delete(coin);
                    if(live())watchTransfer(receipt,note);
                  }
                }
              });
            },"primary");
            send.disabled=true;
            confirm.onchange=()=>{send.disabled=!confirm.checked};
            rate.textContent=description+" · "+signed.vbytes+" vB · "+
              (Number(p.fee)/signed.vbytes).toFixed(3)+" "+rateUnit(coin)+" actual";
            step.textContent="2 of 2 · Confirm broadcast";
            confirmLabel.classList.add("approval-check");
            body.append(confirmLabel,send,cancel);
            fail("Signed locally. Broadcasting this transfer cannot be undone.");
          }catch{
            fail("Could not sign. Check your password and the latest quote.");
          }finally{raw?.fill(0);pass.value="";b.disabled=edit.disabled=false}
        },"primary");
        body.append(sign,edit);
        fail("Review the address, chain and total. Signing does not broadcast.");
      }
      form();
    }
    for(const row of panel.querySelectorAll(".asset")){
      const coin=row.querySelector(".ticker").textContent;
      if(!account.keys[coin]){
        if(coin!=="XMR")continue;
        row.querySelector(".asset-name").textContent=account.external?"Monero · Linked":"Monero";
      }
      const details=button("",()=>openCard(coin,"Details",row),"coin-link");
      details.setAttribute("aria-label",coin+" details");
      details.append(row.querySelector("img"),row.querySelector(".symbol"));
      row.prepend(details);
      row.onclick=e=>{
        if(e.isTrusted&&!e.target.closest("button"))openCard(coin,"Details",row);
      };
      const actions=el("div","","coin-buttons");
      for(const mode of ["Send","Receive"]){
        const b=button(mode,()=>openCard(coin,mode,row),mode==="Send"?"quiet":"tint");
        b.setAttribute("aria-label",mode+" "+coin);actions.append(b);
      }
      row.append(actions);
    }
  };
}
