const assets = [
  ["XBT", "Bitcoin Blake2b", 8],
  ["BTC", "Bitcoin", 8],
  ["XMR", "Monero", 12],
  ["LTC", "Litecoin", 8],
];

export function amount(value, places) {
  const n = value.padStart(places + 1, "0");
  const fraction = n.slice(-places).replace(/0+$/, "");
  return n.slice(0, -places) + (fraction ? "." + fraction : "");
}
const dollars = new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 2,
});
const usd = (n) => n > 0 && n < 0.01 ? "<$0.01" : dollars.format(n);

export function summarize(balances, rates) {
  let total = 0, count = 0;
  const rows = assets.map(([ticker, name, places]) => {
    const item = balances[ticker], price = rates[ticker];
    let quantity = "—", value = "Not checked";
    if (item?.unlinked) value = "Not linked";
    else if (item === null) value = "Unavailable";
    else if (item !== undefined) {
      if (typeof item?.amount !== "string" || !/^(0|[1-9]\d{0,77})$/.test(item.amount)) {
        value = "Unavailable";
      } else {
        quantity = amount(item.amount, places);
        if (quantity === "0" || (Number.isFinite(price) && price > 0 && price < 1e9)) {
          const worth = quantity === "0" ? 0 : Number(quantity) * price;
          total += worth;
          count++;
          value = usd(worth);
        } else value = "No fresh price";
      }
    }
    const details=[];
    if(quantity!=="—"){
      for(const [key,title] of [["pending","Pending"],["reserved","Reserved for send"],["immature","Immature"],["locked","Locked"]]){
        if(item[key]===null && key==="pending")details.push([title,"Unavailable via RPC"]);
        else if(typeof item[key]==="string"&&/^[1-9]\d{0,77}$/.test(item[key]))
          details.push([title,amount(item[key],places)+" "+ticker]);
      }
      const blocks=item.nextMaturity-item.height;
      if(Number.isSafeInteger(blocks)&&blocks>0)
        details.push(["Next maturity",blocks.toLocaleString("en-US")+(blocks===1?" block":" blocks")]);
    }
    return { ticker, name, quantity, value, details, source:item?.source };
  });
  const missing = rows.some(row => row.value === "No fresh price");
  return { rows, count, total: count && (total || !missing) ? usd(total) : "—" };
}

export function balanceToggle(){
  const eye=document.createElement("button");
  eye.className="balance-eye";
  eye.type="button";
  eye.title=eye.ariaLabel=document.documentElement.classList.contains("mask-balances")?"Show balances":"Hide balances";
  return eye;
}

export function overview(balances = {}, rates = {}, state = "ready", paused = [], checked = Date.now()) {
  const { rows, count, total } = summarize(balances, rates);
  const container = document.createElement("div");
  container.className = "portfolio";
  const add = (parent, tag, text, cls) => {
    const node = document.createElement(tag);
    node.className = cls;
    node.textContent = text;
    parent.append(node);
    return node;
  };
  const locked = state === "locked", busy = state === "busy";
  const hero = add(container, "div", "", "net");
  const caption=add(hero,"div","Confirmed balance · USD","caption");
  if(!locked)caption.append(balanceToggle());
  const value=add(hero,"strong","","total");
  add(value,"span",locked?"••••••":total,"balance-figure");
  add(hero, "span", locked ? "Wallet locked" : busy ? "Checking balances…" :
    count ? count + " of " + rows.length + " assets included · " + new Date(checked).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) :
    state === "done" ? "No balances could be priced" : "Refresh to check balances", "coverage");
  const list = add(container, "ul", "", "assets");
  for (const row of rows) {
    const li = add(list, "li", "", "asset");
    const icon = add(li, "img", "", "asset-icon");
    icon.alt = "";
    icon.src = row.ticker + ".png";
    const left = add(li, "div", "", "symbol");
    add(left, "strong", row.ticker, "ticker");
    add(left, "span", row.name, "asset-name");
    const right = add(li, "div", "", "amount");
    if (locked) add(right, "span", "••••", "masked");
    else if (busy && !balances[row.ticker]) add(right, "span", "Checking…", "asset-name");
    else {
      if (row.quantity !== "—") add(right, "strong", row.quantity, "quantity");
      const prefix=row.quantity==="—"?"":row.ticker==="XMR"?"Unlocked · ":"Confirmed · ";
      const retry=paused.find(item=>item.coin===row.ticker);
      if(retry?.amount!==undefined)add(right,"strong",amount(retry.amount,8),"quantity");
      add(right,"span",retry?(retry.amount!==undefined?"Last known · Retrying":"Retrying shortly"):busy&&row.value==="No fresh price"?"Confirmed":prefix+row.value,"asset-name");
      if(row.ticker==="XBT"&&row.quantity!=="—"&&row.quantity!=="0"&&row.source)
        add(right,"small",row.source+" estimate","asset-name");
    }
    const split=add(li,"div","","asset-details");
    if(!locked)for(const [label,text] of row.details){
      const line=add(split,"div","");
      add(line,"span",label);
      add(line,"strong",text);
    }
  }
  return container;
}

// A slow server may still list inputs already reserved for a submitted
// transaction. Never subtract them again once they leave listunspent.
export async function availableBalance(coin,result,store) {
  if(!result?.rows?.length||!store)return result;
  const key=r=>"sent-"+coin+"-"+r.txid+":"+r.vout;
  const held=await store.get(result.rows.map(key));
  let reserved=0n;
  for(const r of result.rows){
    if(r.height>0&&!(r.matures>result.height)&&held[key(r)])reserved+=BigInt(r.amount);
  }
  if(!reserved)return result;
  const amount=BigInt(result.amount)-reserved;
  if(amount<0n)throw Error("Inconsistent wallet balance");
  return {...result,amount:String(amount),reserved:String(reserved)};
}

export async function readBalances(scripts, servers, monero, accounts, cachedQuote, progress) {
  const native = async (request) => {
    try {
      const result = await globalThis.paperclip.dispatch(request);
      return result?.ok ? result : null;
    } catch {
      return null;
    }
  };
  const balances = {}, paused = [];
  const pricing = cachedQuote ?? (accounts
    ? native({type:"prices"})
    : native({prices:true}));
  await Promise.all(assets.map(async ([coin]) => {
    if (scripts[coin]) {
      if(accounts){
        try{
          const result=await globalThis.paperclip.dispatch({
            type:"wallet",op:"balance",includeRows:true,coin,endpoint:servers[coin],scripts:accounts[coin].flat().map(x=>x.script)
          });
          if(result?.retryAfter>0)paused.push({coin,until:Date.now()+result.retryAfter*1000});
          balances[coin]=result?.amount?await availableBalance(coin,result,globalThis.chrome?.storage?.local):null;
        }catch{balances[coin]=null}
      }else balances[coin] = await native({coin, endpoint: servers[coin], scripts: scripts[coin]});
      if(progress&&balances[coin]){
        const {amount,pending,immature,nextMaturity,height}=balances[coin];
        progress(coin,{amount,pending,immature,nextMaturity,height});
      }
    } else if (coin === "XMR") {
      if(accounts){
        if(monero)balances[coin]=monero;
      }else balances[coin] = monero ? await native({coin}) : { unlinked: true };
    }
  }));
  const quote=await pricing;
  if(balances.XBT&&quote?.xbtSource)balances.XBT.source=quote.xbtSource;
  return { balances, rates: quote?.rates ?? {}, paused, xbtSource:quote?.xbtSource };
}

// Display reads only. Send, coin selection and settlement query their own live
// snapshots. The browser drops session storage on exit and the wallet clears
// this entry on lock. Never hold the wallet lock across network requests.
export const balanceInterval = 30000, priceInterval = 60000;
const displayLifetime=b=>b?.amount&&b.pending==="0"&&b.immature==="0"?60000:balanceInterval;
const fresh = (time,ttl) => Number.isSafeInteger(time) && time<=Date.now() && Date.now()-time<ttl;

export function dashboardBalances(account,servers,scanId,mode,progress) {
  return navigator.locks.request("paperclip-portfolio",async()=>{
    const session=chrome.storage.session;
    const {walletPortfolio:cache,walletView,viewUntil}=await session.get(["walletPortfolio","walletView","viewUntil"]);
    if(!scanId||walletView?.scanId!==scanId||!(viewUntil>Date.now()))return;
    const key=JSON.stringify(servers);
    const prior=cache?.id===scanId?cache:null;
    const previous=prior?.servers===key?prior.snapshot:null;
    const scripts={...account.scripts}, checkedAt={};
    if(previous&&mode!=="manual")for(const coin of Object.keys(scripts)){
      const at=prior.checkedAt?.[coin]??prior.checked;
      if(!fresh(at,displayLifetime(previous.balances[coin])))continue;
      checkedAt[coin]=at;
      delete scripts[coin];
    }
    const reuse=previous&&Object.keys(scripts).length===0;
    const quote=fresh(prior?.quoted,priceInterval)&&
      (mode!=="manual"||Object.keys(prior.quote.rates).length)?prior.quote:null;
    if(reuse&&(quote||mode==="restore")){
      return {...prior.snapshot,cached:true,rates:quote?.rates??{},checked:prior.checked,quoted:prior.quoted};
    }
    if(mode==="restore")return;
    const waiting=previous?.paused?.filter(item=>item.until>Date.now()||checkedAt[item.coin])??[];
    for(const item of waiting)delete scripts[item.coin];
    const {balances,paused,rates,xbtSource}=await readBalances(scripts,servers,null,account.keys,quote,progress);
    for(const coin of Object.keys(checkedAt))balances[coin]=previous.balances[coin];
    for(const item of paused){
      const last=previous?.paused?.find(old=>old.coin===item.coin);
      const at=last?.at??prior?.checked;
      if(fresh(at,300000)){
        item.amount=previous?.balances[item.coin]?.amount??last?.amount;
        item.at=at;
      }
    }
    for(const item of waiting){
      balances[item.coin]=null;
      paused.push(fresh(item.at,300000)?item:{coin:item.coin,until:item.until});
    }
    const snapshot=reuse?prior.snapshot:{balances,paused};
    const checked=reuse?prior.checked:Date.now();
    const quoted=quote?prior.quoted:Date.now();
    const xbt=snapshot.balances.XBT;
    if(reuse&&xbt)xbt.source=xbtSource;
    for(const coin of Object.keys(account.scripts))checkedAt[coin]??=checked;
    const entry={id:scanId,servers:key,checked,checkedAt,quoted,snapshot,
      quote:{rates,xbtSource}};
    await navigator.locks.request("paperclip-wallet-view",async()=>{
      const {walletView,viewUntil}=await session.get(["walletView","viewUntil"]);
      if(walletView?.scanId!==scanId||!(viewUntil>Date.now()))return;
      // Don't let a large mining wallet consume the session storage quota.
      if(JSON.stringify(snapshot).length>250000)delete entry.snapshot;
      await session.set({walletPortfolio:entry});
    }).catch(()=>{});
    return {...snapshot,cached:!!reuse,rates,checked,quoted};
  });
}
