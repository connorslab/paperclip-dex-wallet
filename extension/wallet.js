import {
  generate, defaultWordCount,
  words,
  recover,
  knownWord,
  watch,
  minPasswordLength, changePassword,
  seal,
  open,
  storage, walletList, checkName, setupRecord, sealAdditional, addRestoredWallet, fingerprint, switchWallet, unlocked,
  accountPaths,remember,sessionRaw,sessionFields,sessionDeadline,lockWallet,
} from "./vault.mjs";

import { overview, amount as formatXmr, readBalances, balanceInterval, priceInterval } from "./portfolio.mjs";
import { addresses, receiveProof, receiveScript } from "./receive.mjs";
import { coinActions } from "./wallet-actions.mjs";
import { rememberUsed } from "./coin-manager.mjs";
import {publicMonero,maxSubaddress} from "./monero-keys.mjs";
import {selection,moneroBalance,scanTicket} from "./monero.mjs";

const main = document.querySelector("main"),
  status = document.querySelector("#status");
const operator = ["0.8.0","0.8.1","0.8.2","0.8.3","0.8.4","0.8.5","0.8.6","0.8.7","0.8.8","0.8.9","0.8.10","0.8.11","0.8.12","0.8.13","0.8.15","0.8.16","0.8.17","0.8.18","0.8.19","0.8.20","0.8.21","0.8.22","0.8.23","0.8.24","0.8.25","0.8.26","0.8.27","0.8.28","0.8.29","0.8.30","0.8.31","0.8.32","0.8.33","0.8.34","0.8.35","0.8.36","0.8.37","0.8.38","0.8.39","0.8.40","0.8.41","0.8.42","0.8.43","0.8.44","0.8.45","0.8.46","0.8.47","0.8.48","0.8.49","0.8.50","0.8.51","0.8.52","0.8.53","0.8.54","0.8.55","0.8.56","0.8.57","0.8.58","0.8.59","0.8.60","0.8.61","0.8.62","0.8.63","0.8.64","0.8.65","0.8.66","0.8.67","0.8.68","0.8.69","0.8.70","0.8.71","0.8.72","0.8.73","0.8.74","0.8.75","0.8.76","0.8.77","0.8.78","0.8.79","0.8.80","0.8.81","0.8.83","0.8.84","0.8.85","0.8.86","0.8.87","0.8.88","0.8.89","0.8.90"].includes(chrome.runtime.getManifest().version);
const entropyNote =
  "Your browser generates 128 bits for 12 words or 256 bits for 24 words on this device. The English BIP39 phrase includes a checksum. Your password encrypts the local copy.";
let setupDraft, adding = false;
let entropy,
  record,
  timer, balanceWatch,
  session = 0,
  stage = "init";
import {el,button,input} from "./controls.mjs";
import {syncProgress} from "./sync-progress.mjs";
import {walletPicker} from "./wallet-list.mjs";
import {lengthPicker, phraseFields} from "./phrase-fields.mjs";
const setupConnections = location.pathname === "/wallet.html" && document.getElementById("settings");
if (setupConnections) setupConnections.onclick = () => location.replace("settings.html");
function show(name, title, ...content) {
  stage = name;
  if (setupConnections) setupConnections.hidden = name !== "home";
  document.getElementById("wallet-picker")?.remove();
  main.dataset.screen = name;
  if (record && (name === "locked" || name === "unlocked")) {
    const current = session;
    walletPicker(record, name === "unlocked", setupWindow, () => current === session && stage === name)
      .catch(() => { if (session === current) status.textContent = "Wallet list unavailable."; });
  }
  main.replaceChildren(el("h1", title), ...content);
  status.textContent = "";
  if (["backup", "restore", "verify", "password", "resume", "locked"].includes(name)) window.scrollTo(0, 0);
  timeout();
}
function actions(...buttons) {
  const bar = el("div", "", "actions");
  bar.append(...buttons);
  main.append(bar);
}
function clearSecrets() {
  session++;
  balanceWatch?.abort();
  if(operator)scan=null;
  document.querySelector("#wallet-picker")?.remove();
  document.querySelector("#wallet-list")?.remove();
  document.querySelector("#lock-now")?.remove();
  adding = false;
  entropy?.fill(0);
  entropy = undefined;
  setupDraft = undefined;
  for (const node of main.querySelectorAll("input")) node.value = "";
  main.replaceChildren();
  clearTimeout(timer);
}
// One wallet session covers both the dashboard and explicit swap actions.
const idleMs = 20 * 60 * 1000;
let expires = 0;
const vaultId = () => Array.from(record.salt).join(".");
const exclusive = fn => navigator.locks.request("paperclip-wallet-view", fn);
async function readView() {
  const state = await chrome.storage.session.get(["walletView","viewUntil","swapHold","swapUnlock"]);
  const {walletView} = state;
  const viewUntil = await sessionDeadline(state);
  if (walletView?.id !== vaultId() || !Number.isSafeInteger(viewUntil) ||
      viewUntil <= Date.now() || viewUntil > Date.now()+idleMs) {
    if (walletView) await chrome.storage.session.remove(sessionFields);
    return;
  }
  expires = viewUntil;
  return walletView;
}
async function lockNow() {
  clearSecrets();
  stage = "init";
  await lockWallet();
  await home();
}
function recheck(extend = false) {
  const current = session;
  return exclusive(async () => {
    if (current !== session || stage !== "unlocked") return;
    const view = await readView();
    if (current !== session) return;
    if (!view) return home();
    if (extend && !document.hidden) {
      const {walletView}=await chrome.storage.session.get("walletView");
      if(walletView?.ticket && Date.now()-walletView.ticket.created>=60000){
        const {scan}=await globalThis.paperclip.dispatch({
          type:"monero",op:"renew-scan",account:view.account.monero.account,scan:walletView.ticket.scan
        }).catch(()=>({}));
        if(current!==session || Date.now()>=expires)return home();
        if(scan)await chrome.storage.session.set({walletView:{...walletView,ticket:{scan,created:Date.now()}}});
      }
      expires = Date.now()+idleMs;
      await chrome.storage.session.set({viewUntil:expires});
    }
    if (current === session) timeout();
  }).catch(() => home());
}
function showReminder(indicator){
  const alert=document.querySelector("#swap-attention");
  if(!alert)return;
  const {active=0,attention=false,checking=false,incomplete=false}=indicator||{};
  alert.hidden=!active&&!attention&&!checking;
  if(alert.hidden)return;
  const label=active+" active swap"+(active===1?"":"s");
  alert.dataset.tone=attention?"review":active?"active":"checking";
  alert.querySelector("b").textContent=attention?"!":"";
  const title=alert.querySelector("strong"),detail=alert.querySelector("small");
  if(attention){
    title.textContent=incomplete?"Couldn’t check all swaps":active?"Another swap needs review":"Swap needs review";
    detail.textContent=active?label+" still monitored":"Open Swaps to check the next step";
  }else{
    title.textContent=active?label:"Expired bid";
    detail.textContent=checking?(active?"Expired bid balance check pending":"Balance check pending"):"Monitoring in the background";
  }
}
chrome.storage.onChanged.addListener((change, area) => {
  if (area === "session" && change.walletSelection && ["locked","unlocked","init"].includes(stage)) {
    home();
    return;
  }
  if(area==="session"&&change.swapIndicator)showReminder(change.swapIndicator.newValue);
  if (area !== "session" || stage !== "unlocked") return;
  if (change.walletView && change.walletView.newValue?.id !== vaultId()) home();
  else if (change.viewUntil) {
    expires = change.viewUntil.newValue || 0;
    timeout();
  }
});
function timeout() {
  clearTimeout(timer);
  if (stage === "unlocked") timer = setTimeout(recheck, Math.max(0,expires-Date.now()));
  else if (!["init", "home", "error"].includes(stage)) timer = setTimeout(home,300000);
}
for (const event of ["pointerdown", "keydown"])
  document.addEventListener(event, e => {
    if (!e.isTrusted || document.hidden) return;
    if (stage !== "unlocked") return timeout();
    if (Date.now() >= expires) {
      e.preventDefault();
      e.stopImmediatePropagation();
      clearSecrets();
      home(true);
    } else recheck(true);
  },true);
window.addEventListener("pagehide", clearSecrets);
document.addEventListener("visibilitychange", () => {
  if (stage === "unlocked") {
    if (document.hidden) {
      for (const field of main.querySelectorAll("input[type=password]")) field.value="";
      for (const check of main.querySelectorAll("input:checked")) {
        check.checked=false;
        check.dispatchEvent(new Event("change"));
      }
    } else recheck();
  } else if (document.hidden && stage !== "home") home();
});
document.addEventListener("copy", e => {
  if(stage!=="unlocked" || document.activeElement?.type==="password") e.preventDefault();
});
document.addEventListener("cut", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());

// Preserve sync status across auto-lock without keeping the password or
// exposing balances on the lock screen. Never persist the result to disk.
let scan;
function syncCard(title) {
  const box=el("div","","coin-card sync-card");
  const head=el("div","","sync-head"), icon=el("img");
  icon.src="XMR.png";
  icon.alt="";
  head.append(icon,el("strong",title));
  box.append(head);
  return box;
}
function scanProgress(task, sample) {
  clearTimeout(task.staleTimer);
  const info = syncProgress(sample);
  task.label = info.label;
  task.detail = info.detail;
  task.progress = info;
  if (sample.progress==="scan" && sample.updated + 20000 > Date.now()) {
    task.staleTimer = setTimeout(() => {
      if (task === scan && !task.result && !task.error) scanProgress(task, sample);
    }, sample.updated + 20001 - Date.now());
  }
  drawScan(task);
}
function drawScan(task) {
  if(task!==scan)return;
  const box=task.box;
  const head=box.firstChild;
  const status=el("span",task.error?"Stopped":task.result?"Complete":task.label,"sync-pill");
  head.querySelector("span")?.remove();
  head.append(status);
  const meter=el("progress");
  meter.setAttribute("aria-label","Monero blocks scanned");
  const {done,total,estimate,extended} = task.progress ?? {};
  if (total) {
    meter.max = total;
    meter.value = done;
  }
  if (task.result) meter.value = meter.max;
  const detail=el("span",task.detail);
  const group=el("div","","scan-progress");
  if (!task.error) group.append(meter);
  const line = el("div", "", "scan-line");
  line.append(detail);
  if (estimate && !task.result && !task.error) line.append(el("span", estimate));
  group.append(line);
  if (extended && !task.result && !task.error) group.append(el("span","Checking additional addresses."));
  box.replaceChildren(head,group);
  if(stage==="locked")main.querySelector(".net")?.after(box);
  else if(stage==="unlocked")task.update?.();
}
async function home(resume = false) {
  clearSecrets();
  stage = "init";
  const current = session;
  try {
    const data = await storage();
    if (session !== current) return;
    record = data;
    if (record !== undefined) {
      if (["#add", "#restore"].includes(location.hash) && location.pathname === "/wallet.html") {
        const restore = location.hash === "#restore";
        history.replaceState(null, "", location.pathname);
        const draft = await setupRecord();
        const ready = await unlocked(record);
        if (session !== current) return;
        if (ready) {
          adding = true;
          if (draft) return resumeSetup(draft);
          if (restore) return phraseForm(false);
          return password("Choose a password for this new wallet.", 2, true);
        }
      }
      if (resume === true) {
        const view = await exclusive(readView);
        if (view) view.account.external = (await selection()).external;
        if (session !== current) return;
        if (view && expires>Date.now()) return dashboard(view.account,current,view.scanId);
      }
      show(
        "locked",
        "Wallet locked",
        overview({}, {}, "locked"),
      );
      if(operator&&chrome.storage.local.get){
        chrome.storage.local.get("swapAttention").then(({swapAttention})=>{
          if(swapAttention&&current===session&&stage==="locked")
            main.querySelector("h1").after(el("p","Unlock to recheck pending swaps. Open Swap activity to review any deadlines."));
        }).catch(()=>{});
      }
      if(scan){scan.update=null;drawScan(scan)}
      const pass = input("Wallet password", "pass");
      pass.setAttribute("aria-describedby","status");
      pass.oninput=()=>{
        if(pass.hasAttribute("aria-invalid")){
          pass.removeAttribute("aria-invalid");
          status.textContent="";
        }
      };
      const unlock = button(
        "Unlock",
        async () => {
          if (unlock.disabled) return;
          if (!pass.value) {
            status.textContent = "Enter your wallet password.";
            pass.setAttribute("aria-invalid","true");
            pass.focus();
            return;
          }
          unlock.disabled = true;
          unlock.textContent = "Unlocking…";
          try {
            const result = open(record, pass.value);
            pass.value = "";
            const raw = await result;
            if (current !== session) {
              raw.fill(0);
              return;
            }
            let account,ticket;
            const scanId=crypto.randomUUID();
            try {
              account = await watch(raw);
              account.keys = await addresses(raw);
              account.monero = await publicMonero(raw);
              account.external = (await selection()).external;
              account.receive = await receiveProof(raw, account.scripts);
              if(account.keys.XBT[0][0].address!==account.receive.address)throw Error();
              if(operator){
                const {refreshReminder}=await import("./recovery.mjs");
                await refreshReminder(raw).catch(()=>{});
              }
              if(operator && !account.external && current===session){
                ticket=await scanTicket(raw,account.monero.account).catch(()=>undefined);
              }
              const {fingerprint,scripts,keys,monero,receive}=account;
              const view={id:vaultId(),scanId,account:{fingerprint,scripts,keys,monero,receive},...(ticket?{ticket}:{})};
              if(operator){
                expires=await remember(record,raw,()=>current===session&&!document.hidden,view);
              }else{
                expires=Date.now()+idleMs;
                await exclusive(()=>current===session&&chrome.storage.session.set({walletView:view,viewUntil:expires}));
              }
            } finally { raw.fill(0); }
            if (current !== session) return;
            dashboard(account, current,scanId);
          } catch {
            if (current === session) {
              clearSecrets();
              await home();
              status.textContent =
                "Could not unlock. Check the password and wallet data.";
              const retry=main.querySelector("#pass");
              retry?.setAttribute("aria-invalid","true");
              retry?.focus();
            }
          }
        },
        "primary",
      );
      actions(unlock);
      if(operator)main.append(button("Transfer wallets",transferTab,"quiet"));
      main.append(el("p","Locks after 20 idle minutes, except during approved swaps. Locking or quitting stops automatic signing.","info"));
      pass.onkeydown = (e) => {
        if (e.key === "Enter") unlock.click();
      };
    } else {
      const draft=await setupRecord();
      if(current!==session)return;
      if (location.pathname === "/wallet.html" && ["#create", "#restore"].includes(location.hash)) {
        const restore = location.hash === "#restore";
        history.replaceState(null, "", location.pathname);
        if (draft) return resumeSetup(draft);
        if (restore) return phraseForm(false);
        return password("Resume setup with this password.", 2, true);
      }
      if(draft){
        show("home","Finish wallet setup",el("p","Your recovery words are encrypted on this device. Resume with your wallet password."));
        actions(button("Resume setup",setupWindow,"primary"));
        return;
      }
      show(
        "home",
        "Set up your wallet",
        el(
          "p",
          "XBT, BTC, LTC and XMR are built in. Connect an external wallet for ETH and Arc USDC.",
        ),
        el("p", "Choose 12 or 24 recovery words. Write them down and confirm them in order.", "backup-note"),
      );
      const restore = button("Restore wallet", event => setupWindow(event, "restore"));
      restore.id = "restore-wallet";
      actions(button("Create wallet", setupWindow, "primary"), restore);
      if(operator)main.append(button("Import wallet transfer",transferTab,"quiet"));
      const entropyInfo=el("details","","wallet-help");
      entropyInfo.append(el("summary","How recovery words are generated"),el("p",entropyNote,"info"));
      main.append(entropyInfo);
    }
  } catch {
    show(
      "error",
      "Wallet storage unavailable",
      el("p", "Setup stopped. Check this browser profile before retrying."),
    );
  }
}

function recoveryInfo(version) {
  const paths = accountPaths(version);
  const details = el("details");
  details.append(
    el("summary", "Recovery paths" + (version === 1 ? " (legacy preview)" : "")),
    el("p", "For XBT in Shrike, choose single signature and Native SegWit (P2WPKH). Use your full English BIP39 phrase with a blank passphrase. The extension password only unlocks this device."),
    ...["XBT", "BTC", "LTC"].map(c => el("p", c + " · " + paths[c])),
    el("p","Managed XMR uses Paperclip Monero v1. Restore the same phrase in Paperclip and sync from block 3,827,800. A separate linked Monero wallet needs its own backup."),
    el("p", "Receive uses /0/index and change uses /1/index. Keep separate backups for external wallets and active swap records."),
  );
  return details;
}

function swapBackups(current,operator=false) {
  const details = el("details");
  details.append(
    el("summary", operator?"Swap backups":"Swap backups · test network"),
    el("p", "Your recovery phrase restores wallet keys. Save a new encrypted file after each step to preserve "+
      (operator?"private drafts and peer messages":"test swap records")+". This file excludes seed words and external wallets."),
    el("p", operator
      ? "Use the newest verified file with the same wallet and recovery paths in an empty profile. Restored swaps are view-only. The file may omit later transactions."
      : "Restore only the latest file, after restoring the same wallet and recovery paths on a fresh profile. Import never replaces existing records or sends a transaction."),
  );
  const pass = input("Confirm wallet password", operator?"private-journal-password":"journal-password", details);
  if(operator)pass.parentElement.hidden=true;
  const file = el("input");
  file.type = "file";
  file.accept = ".pcswap";
  const label = el("label", "Choose a backup to restore");
  label.append(file);
  const note = el("p", "", "notice");
  note.setAttribute("role", "status");
  async function transfer(restore,snapshot=false) {
    if (current !== session || save.disabled) return;
    if ((!operator&&!pass.value) || (restore && !file.files.length)) {
      note.textContent = operator?"Choose a backup file.":"Enter the wallet password" + (restore ? " and choose a file." : ".");
      return;
    }
    save.disabled = load.disabled = file.disabled = true;
    let raw;
    try {
      const unlocking = operator?sessionRaw(record,true):open(record, pass.value);
      pass.value = "";
      raw = await unlocking;
      if (current !== session) return;
      const journal = await import("./recovery.mjs");
      if (current !== session) return;
      if (restore) {
        const count = await journal.importJournal(raw, file.files[0],operator);
        note.textContent = "Restored records · " + count + ". No transactions sent." +
          (operator ? " View only. Chain history has not been checked." : "");
      } else {
        const blob = snapshot?await journal.savedJournal(raw):await journal.exportJournal(raw,operator);
        if (current !== session) return;
        const link = el("a");
        link.href = URL.createObjectURL(blob);
        link.download = (operator?"paperclip-private-":"paperclip-test-") + Date.now() + ".pcswap";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 30000);
        note.textContent = snapshot?"Automatic copy requested. It may predate the last swap action. Keep it offline.":
          "Download requested. Keep this encrypted file offline.";
      }
    } catch (error) {
      note.textContent = snapshot?"No verified automatic copy available for this wallet.":
        error.message === "No swap records" ? "No swap records to back up." :
        restore ? "Import failed. Check the password, wallet, file and empty journal." :
        "Export failed. Check your password and saved records.";
    } finally {
      raw?.fill(0);
      file.value = "";
      save.disabled = load.disabled = file.disabled = false;
    }
  }
  const save = button("Export encrypted backup", () => transfer(false));
  const load = button("Restore backup", () => transfer(true));
  details.append(save);
  if(operator)details.append(button("Export last automatic copy",()=>transfer(false,true)));
  details.append(label, load, note);
  details.ontoggle = () => {
    if (!details.open) pass.value = file.value = note.textContent = "";
  };
  return details;
}

function depositCheck(account,current) {
  const box = el("details");
  box.append(el("summary","Verify an existing XBT deposit"),
    el("p","Sends the transaction ID and output number to the verification node. Checks your address locally after six confirmations. Only check existing deposits."));
  const field=input("Transaction ID and output number", "deposit-output",box);
  field.type="text";
  field.placeholder="txid:0";
  const result=el("p");
  result.setAttribute("role","status");
  const verify=button("Check output",async e=>{
    if (!e.isTrusted || current!==session || document.hidden || verify.disabled) return;
    const match=/^([a-f0-9]{64}):(0|[1-9][0-9]{0,4})$/.exec(field.value.trim());
    if(!match || Number(match[2])>=65536) {
      result.textContent="Enter a 64-character transaction ID, a colon and a zero-based output number.";
      return;
    }
    const point={type:"xbt-output",txid:match[1],index:Number(match[2])};
    verify.disabled=field.disabled=true;
    result.textContent="Checking the private XBT node…";
    try {
      if (!await chrome.permissions.contains({permissions:["unlimitedStorage"]}) || current!==session) throw Error();
      const snapshot=await globalThis.paperclip.dispatch(point);
      const {checkDeposit}=await import("./trusted-input.mjs");
      const match=account.keys.XBT.flat().find(a=>a.script===snapshot.XBT?.script);
      const {amount,depth,height}=checkDeposit(point,match?.script??receiveScript(account.receive),snapshot);
      if (current!==session) return;
      const value=String(amount/100000000n)+"."+String(amount%100000000n).padStart(8,"0");
      result.textContent=value+" XBT unspent at block "+height+" · "+depth+" confirmations. Funding paused.";
      const {pending,peerEvents}=await chrome.storage.session.get(["pending","peerEvents"]);
      if(!pending?.offer||pending.expires<=Date.now()||current!==session)return;
      try{
        const id=pending.offer.id;
        const {checkFunding}=await import("./trusted-input.mjs");
        const quote=await checkFunding(point,match.script,snapshot,pending,peerEvents[id]);
        const key="sent-XBT-"+point.txid+":"+point.index;
        const state=await chrome.storage.local.get(key);
        const latest=await chrome.storage.session.get("pending");
        if(current!==session)return;
        if(state[key]||JSON.stringify(latest.pending)!==JSON.stringify(pending)||Date.now()>=quote.expires)throw Error();
        const fmt=n=>String(n/100000000n)+"."+String(n%100000000n).padStart(8,"0");
        result.textContent+=" Offer …"+id.slice(-8)+" needs "+fmt(quote.debit)+
          " XBT including estimated fees for "+fmt(quote.receive)+
          (quote.recipient?" "+(quote.asset==="ETH"?"ETH on Ethereum":"USDC on Arc")+" before gas to "+quote.recipient+". ":
            " "+quote.asset+" after claim. ")+
          (quote.fits?"This output covers the estimate.":"Insufficient funds or change below the minimum.");
        setTimeout(()=>{if(current===session&&result.textContent.includes(id.slice(-8)))result.textContent="Estimate expired. Check again."},quote.expires-Date.now());
      }catch{if(current===session)result.textContent+=" Could not confirm eligibility for the selected offer."}
    }catch{
      result.textContent="Could not verify an unspent XBT output for this address. Check the output, confirmations and private node.";
    }finally{
      verify.disabled=field.disabled=false;
    }
  });
  field.oninput=()=>{result.textContent=""};
  box.append(verify,result);
  return box;
}
function dashboard(account, current,scanId) {
  const panel = overview();
  const attach=coinActions(account,()=>session===current&&stage==="unlocked"&&!document.hidden,
    coin=>latest.balances[coin]);
  attach(panel);
  const replace = (next) => {
    // A native read can finish while a transfer or address panel is open.
    // Keep its controls, address selection and any unsent input intact.
    panel.querySelector(".net").replaceWith(next.querySelector(".net"));
    const fields=".asset .amount,.asset .asset-details";
    const amounts=next.querySelectorAll(fields);
    panel.querySelectorAll(fields).forEach((node,i)=>node.replaceWith(amounts[i]));
    updateXmrRow();
    panel.querySelector(".coin-manager")?.dispatchEvent(new Event("balance"));
    panel.querySelector(".coin-card")?.dispatchEvent(new Event("balance"));
  };
  const details = el("details");
  let lastXmr,latest={balances:{},rates:{}};
  const info = el("p", "", "notice dashboard-notice");
  info.setAttribute("role", "status");
  function source(title,text){
    const item=el("details","","wallet-help");
    item.append(el("summary",title),el("p",text));
    return item;
  }
  details.className="sources";
  details.append(
    el("summary", "External wallets and sources"),
    source("BTC, XBT and LTC","Scans start with 20 receive and 20 change addresses per coin. Public servers can link requests to your IP. Sends can combine outputs after six confirmations. Mining rewards must also mature."),
    source("Monero","Sync XMR checks your primary address and scans 100 subaddresses past the last one used. Choose the node in Connections. Only unlocked XMR counts toward the total."),
    source("Ethereum and Arc","Connect MetaMask or another EVM wallet on the DEX. Your ETH and Arc USDC balances are separate from this total."),
    source("USD estimates","Pending funds, immature rewards and unpriced assets are excluded. XBT uses the latest amount-matched swap within 24 hours, then XBT.live. Other prices use CoinGecko, with XBT.live as a backup for BTC. Quotes expire after 15 minutes."),
  );
  show("unlocked", "Wallet unlocked", panel, info);
  const menu=el("section","","tool-page");
  menu.hidden=true;
  const menuList=el("div","","tool-list");
  const heading=el("h2","Wallet tools");
  const back=button("Back",goBack,"tool-back");
  const openTools=button("Wallet tools",()=>{
    panel.hidden=info.hidden=true;
    menu.hidden=false;
    back.focus();
  });
  let selected,trigger,quickReturn=false;
  function goBack(){
    if(selected===passwordPage){
      if(savePassword.disabled)return;
      clearPassword();
      message.textContent="";
    }
    if(quickReturn){
      quickReturn=false;
      selected.open=false;
      selected.hidden=true;
      selected=null;
      menuList.hidden=false;
      heading.textContent="Wallet tools";
      menu.hidden=true;
      panel.hidden=info.hidden=false;
      swaps.focus();
      return;
    }
    if(selected){
      selected.open=false;
      selected.hidden=true;
      selected=null;
      menuList.hidden=false;
      heading.textContent="Wallet tools";
      trigger.focus();
    }else{
      menu.hidden=true;
      panel.hidden=info.hidden=false;
      openTools.focus();
    }
  }
  menu.onkeydown=e=>{if(e.key==="Escape"){e.preventDefault();goBack()}};
  menu.append(back,heading,menuList);
  main.append(menu);
  const toolPaths={
    connections:"M4 6h9m4 0h3M4 12h3m4 0h9M4 18h9m4 0h3M13 4h4v4h-4zM7 10h4v4H7zM13 16h4v4h-4z",
    password:"M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3",
    recovery:"M3 3h6v6H3zM15 15h6v6h-6zM9 6h4a5 5 0 0 1 5 5v4M6 9v8h5m-2-2 2 2-2 2",
    sources:"M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2M14 11a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2",
    proof:"M6 3h9l4 4v14H6zM14 3v5h5M9 14l2 2 4-4",
    verify:"M19 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0M17 16l5 5M8 10l2 2 4-4",
    backups:"M3 4h18v5H3zM5 9v11h14V9m-9 4h4",
    swaps:"M3 7h17l-4-4M21 17H4l4 4"
  };
  function tool(title,icon,open){
    const row=button("",()=>open(row),"tool-link");
    const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
    const path=document.createElementNS(svg.namespaceURI,"path");
    svg.setAttribute("aria-hidden","true");
    svg.setAttribute("viewBox","0 0 24 24");
    path.setAttribute("d",toolPaths[icon]);
    svg.append(path);
    row.append(svg,el("strong",title));
    menuList.append(row);
    return row;
  }
  function register(page,icon){
    const summary=page.querySelector("summary");
    const title=summary.textContent;
    summary.hidden=page.hidden=true;
    menu.append(page);
    return tool(title,icon,row=>{
      trigger=row;
      selected=page;
      menuList.hidden=true;
      heading.textContent=title;
      page.hidden=false;
      page.open=true;
      back.focus();
    });
  }
  tool("Connections","connections",()=>location.replace("settings.html"));
  const passwordPage=el("details","","password-change");
  passwordPage.append(el("summary","Change password"),
    el("p","Only this device changes. Your recovery words, addresses and swaps stay the same."));
  const oldPass=input("Current password","current-password",passwordPage);
  const newPass=input("New password","new-password",passwordPage);
  const again=input("Repeat new password","repeat-password",passwordPage);
  newPass.autocomplete=again.autocomplete="new-password";
  newPass.placeholder="At least "+minPasswordLength+" characters";
  const clearPassword=()=>{oldPass.value=newPass.value=again.value=""};
  const message=el("p","","notice");
  message.setAttribute("role","status");
  const savePassword=button("Change password & lock",async()=>{
    if(savePassword.disabled)return;
    if(!oldPass.value){message.textContent="Enter your current password.";oldPass.focus();return}
    if(newPass.value.trim().length<minPasswordLength){
      message.textContent="Use at least "+minPasswordLength+" characters, excluding outer spaces.";newPass.focus();return;
    }
    if(newPass.value===oldPass.value){message.textContent="Choose a different password.";newPass.focus();return}
    if(newPass.value!==again.value){message.textContent="The new passwords don’t match.";again.focus();return}
    savePassword.disabled=back.disabled=true;
    message.textContent="Verifying your password…";
    const pending=changePassword(record,oldPass.value,newPass.value,
      ()=>current===session&&!document.hidden&&selected===passwordPage);
    clearPassword();
    try{
      await pending;
      await home();
      const notice=el("p","Password changed. Unlock with your new password.","password-updated");
      notice.setAttribute("role","status");
      main.querySelector("#pass")?.closest("label").before(notice);
    }catch(e){
      message.textContent=e.message==="Current password"?"Couldn’t unlock. Check your current password.":
        e.message==="Active swap"?"Wait for the active swap to finish before changing your password.":
        e.message==="Active scan"?"Wait for the Monero scan to finish, then try again.":
        "Password unchanged. Reopen the wallet and try again.";
    }finally{
      savePassword.disabled=back.disabled=false;
    }
  },"primary");
  passwordPage.append(message,savePassword);
  passwordPage.onkeydown=e=>{if(e.key==="Enter"&&e.target.tagName==="INPUT")savePassword.click()};
  register(passwordPage,"password");
  const recovery=recoveryInfo(record.version);
  recovery.prepend(el("p","Master fingerprint · "+account.fingerprint,"identifier"));
  register(recovery,"recovery");
  register(details,"sources");
  const tools = el("div", "", "wallet-tools");
  let activity;
  if(operator){
    const reminder=el("aside","","swap-reminder");
    reminder.id="swap-attention";
    reminder.hidden=true;
    reminder.setAttribute("role","status");
    const review=button("",async e=>{
        if(!e.isTrusted||session!==current)return;
        if(activity){swaps.click();return}
        status.textContent="Loading swap history…";
      },"quiet");
    const copy=el("span");
    copy.append(el("strong"),el("small"));
    review.setAttribute("aria-label","Review swap activity");
    review.append(el("b","!"),copy,el("span","›"));
    reminder.append(review);
    panel.prepend(reminder);
    chrome.storage.session.get("swapIndicator").then(data=>{
      if(current===session)showReminder(data.swapIndicator);
    });
  }
  tools.append(el("h2","Assets"));
  panel.querySelector(".net").after(tools);
  {
    const receive = el("details");
    receive.id = "xbt-receive";
    receive.append(el("summary","XBT address proof"),
      el("p","Bitcoin Blake2b only. BTC uses the same address prefix. Keep this wallet empty until the swap checks pass."),
      el("code",account.receive.address,"receive-address"),
      el("p","Original address · index 0 · Native SegWit · " + account.receive.path),
      el("p","The wallet signed a local ownership check. The file below contains only the public address, derivation path, public key and signature."));
    receive.append(button("Save public address proof", e => {
      if (!e.isTrusted || current !== session || document.hidden) return;
      const file = new Blob([JSON.stringify(account.receive)], {type:"application/json"});
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = "paperclip-xbt-receive.json";
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),5000);
    }));
    register(receive,"proof");
    if(operator)register(depositCheck(account,current),"verify");
  }
  let lastRead=0,lastCheck=0,lastPrice=0,previousXmr,lastScan=0,scanError="",prompt;
  const xmrRow=panel.querySelector('[aria-label="XMR details"]')?.closest(".asset");
  const problem=el("div","","xmr-problem");
  problem.setAttribute("role","status");
  problem.hidden=true;
  tools.after(problem);
  function updateXmrRow(){
    if(!operator||!xmrRow)return;
    const amount=xmrRow.querySelector(".amount");
    if(previousXmr&&(scan||scanError)){
      const time=new Date(previousXmr.checked).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"});
      amount.replaceChildren(el("strong",formatXmr(previousXmr.amount,12),"quantity"),
        el("span",(scan?"Syncing":"Last known")+" · "+time,"asset-name"));
    }else if(scan)amount.replaceChildren(el("span","Scanning…","asset-name"));
    else if(!lastXmr){
      const action=button(scanError?"Retry sync":"Sync balance",()=>sync.click(),"xmr-read");
      action.disabled=sync.disabled;
      amount.replaceChildren(action);
    }
  }
  function reportScanError(message){
    scanError=message;
    if(info.textContent.startsWith("XMR balance checked"))info.textContent="";
    lastXmr=undefined;
    delete latest.balances.XMR;
    problem.textContent=message;
    problem.hidden=false;
    replace(overview(latest.balances,latest.rates,"done",latest.paused,lastRead||Date.now()));
  }
  // The scan permit can expire while another operation holds the
  // wallet open. Reissue only for this unlock, without extending its lifetime.
  async function prepareScan(){
    const {walletView:v,xmrSync:s}=await chrome.storage.session.get(["walletView","xmrSync"]);
    if(v?.scanId!==scanId)throw Error();
    if(v.ticket?.scan&&Date.now()-v.ticket.created<600000&&s?.error!=="ticket")return;
    const raw=await sessionRaw(record);
    let ticket;
    try{ticket=await scanTicket(raw,account.monero.account)}
    finally{raw.fill(0)}
    if(!ticket)throw Error();
    await exclusive(async()=>{
      const view=await readView();
      if(current!==session||view?.scanId!==scanId)throw Error();
      await chrome.storage.session.set({walletView:{...view,ticket}});
    });
  }
  async function requestBalances(mode) {
    const requestId=mode!=="restore"&&!lastRead?crypto.randomUUID():undefined;
    const partial={};
    function progress(msg,sender){
      if(current!==session||sender.id!==chrome.runtime.id||msg?.type!=="balance-progress"||
         msg.requestId!==requestId||!["BTC","XBT","LTC"].includes(msg.coin))return;
      partial[msg.coin]=msg.balance;
      if(lastXmr)partial.XMR=lastXmr;
      replace(overview(partial,{},"busy"));
    }
    if(requestId)chrome.runtime.onMessage.addListener(progress);
    try{return await chrome.runtime.sendMessage({type:"wallet-balances",scanId,mode,requestId})}
    finally{if(requestId)chrome.runtime.onMessage.removeListener(progress)}
  }
  async function refreshBalances(automatic=false,restoreOnly=false) {
    if (refresh.disabled || current!==session) return;
    refresh.disabled = true;
    if(!restoreOnly&&!lastRead){
      info.textContent = "";
      if(!lastXmr)replace(overview({}, {}, "busy"));
    }
    try {
      const access = {permissions: ["unlimitedStorage"]};
      if (!await chrome.permissions.contains(access) && (automatic || !await chrome.permissions.request(access))) throw Error();
      const {servers} = await chrome.storage.local.get("servers");
      if (current !== session) return;
      const endpoints={...defaults,...servers};
      const result=operator
        ? await requestBalances(restoreOnly?"restore":automatic?"auto":"manual")
        : await readBalances(account.scripts,endpoints,lastXmr,account.keys);
      if(current!==session)return;
      if(!result){if(restoreOnly)return;throw Error()}
      if(!result.cached)await Promise.all(Object.keys(account.keys).map(coin=>
        rememberUsed(account,coin,result.balances[coin]?.used).catch(()=>{})));
      if (current !== session) return;
      if(lastXmr)result.balances.XMR=lastXmr;
      else delete result.balances.XMR;
      latest=result;
      lastRead=result.checked??Date.now();
      lastCheck=Date.now();
      lastPrice=result.quoted??lastRead;
      replace(overview(result.balances, result.rates, "done", result.paused,lastRead));
      if(/^(No balances returned|Balance update unavailable|Allow wallet storage)/.test(info.textContent))info.textContent="";
      if (Object.values(result.balances).every(b => !b || b.unlinked)) {
        info.textContent = "No balances returned. Check your connection and selected servers.";
      }
    } catch {
      if (current !== session) return;
      if(!lastXmr&&!lastRead)replace(overview());
      info.textContent = automatic?"Balance update unavailable. Retrying automatically.":"Could not read balances. Check browser permissions and server settings.";
    } finally {
      refresh.disabled = false;
    }
  }
  const refresh=button("Refresh balances",()=>refreshBalances(),"primary");
  async function startScan(automatic=false){
      sync.disabled=true;
      problem.hidden=true;
      lastScan=Date.now();
      let task,reason="Allow browser storage to sync Monero.";
      try{
        const access={permissions:["unlimitedStorage"]};
        if(!await chrome.permissions.contains(access)&&(automatic||!await chrome.permissions.request(access)))throw Error();
        reason="Wallet or Monero settings changed. Reopen the wallet to sync.";
        if((await selection()).external!==account.external||current!==session||Date.now()>=expires)throw Error();
        if(operator){
          reason="Could not start the Monero scan. Unlock the wallet and retry.";
          if(!account.external)await prepareScan();
          if(current!==session||Date.now()>=expires)return;
          reason="Monero sync did not start. Reopen the wallet and retry.";
          const started=await chrome.runtime.sendMessage({type:"xmr-sync",automatic,scanId});
          if(!started)throw Error();
          return;
        }
        task=scan={box:syncCard("Monero sync"),account:account.monero.account,
          external:account.external,update:showScan,label:"Reading wallet",detail:"Keep this popup open."};
        drawScan(task);
        const onProgress=event=>scanProgress(task,event);
        if(!account.external)onProgress({progress:"unlock"});
        const result=await moneroBalance({account:account.monero.account,onProgress});
        if(!result.amount||!Number.isSafeInteger(result.height))throw Error();
        task.result=result;
        task.detail="Scan complete. Unlock to view balances.";
        drawScan(task);
      }catch(e){
        const error=operator?reason:account.external?"Check the linked wallet in Connections.":e.message==="No scan session"?
          "Scan session unavailable. Lock and unlock the wallet to restart it.":
          "Could not scan. Test the Monero server in Connections.";
        if(task&&scan===task){
          scan.error=true;scan.detail=error;drawScan(scan);
        }else if(current===session)reportScanError(error);
      }finally{
        if(!scan&&current===session){sync.disabled=false;updateXmrRow()}
      }
  }
  const sync=button("Sync XMR",()=>{
    if(current!==session||sync.disabled)return;
    const box=prompt=syncCard("Sync Monero");
    problem.hidden=true;
    box.append(el("p",(account.external?
      "Read the balance from your linked wallet.":
      "Check your primary address and up to 100 subaddresses beyond the last one used.")+
      (operator?" You can close this popup. Keep the browser open and the wallet unlocked.":" Keep this popup open.")));
    const cancel=button("Cancel",()=>{
      box.remove();prompt=null;sync.disabled=false;problem.hidden=!scanError;updateXmrRow();
    },"quiet");
    const run=button("Start scan",()=>{
      if(run.disabled)return;
      run.disabled=cancel.disabled=true;
      box.remove();prompt=null;
      return startScan();
    },"primary");
    sync.disabled=true;
    const buttons=el("div","","coin-buttons");
    buttons.append(run,cancel);box.append(buttons);panel.querySelector(".wallet-tools").after(box);
    run.focus();
    box.scrollIntoView({block:"nearest"});
  });
  function showScan(){
    if(current!==session||!scan)return;
    if(scan.account!==account.monero.account||scan.external!==account.external){scan=null;return}
    prompt?.remove();prompt=null;
    problem.hidden=true;
    if(!scan.result&&!scan.error){
      sync.disabled=true;
      updateXmrRow();
      scan.box.classList.add("scanning");
      tools.after(scan.box);
      return;
    }
    sync.disabled=false;
    scan.box.remove();
    const finished=scan;
    scan=null;
    if(finished.error)reportScanError(finished.detail);
    else{
      scanError="";
      if(!operator&&!account.external&&Array.isArray(finished.result.used)){
        const usedKey="xmr-index-"+account.monero.account+"-used";
        const used=finished.result.used.filter(i=>Number.isInteger(i)&&i>=0&&i<Math.min(maxSubaddress,finished.result.scanned??account.monero.addresses.length));
        navigator.locks.request(usedKey,async()=>{
          const before=(await chrome.storage.local.get(usedKey))[usedKey]||[];
          await chrome.storage.local.set({[usedKey]:[...new Set([...before,...used])]});
        }).catch(()=>{if(current===session)info.textContent="Scan complete. Address history could not be saved."});
      }
      latest.balances.XMR=lastXmr=finished.result;
      replace(overview(latest.balances,latest.rates,"done",latest.paused,lastRead||Date.now()));
      info.textContent=finished.historyError?"Scan complete. Address history could not be saved.":"XMR balance checked at height "+lastXmr.height.toLocaleString()+".";
    }
  }
  updateXmrRow();
  let showRecords;
  const swaps=button("Swaps",()=>{
    if(!showRecords||!activity||current!==session)return;
    openTools.click();activity.click();
    quickReturn=true;
    showRecords();
  });
  swaps.disabled=true;
  if(operator){
    tools.classList.add("wallet-dock");
    const icon=(action,path,label)=>{
      const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
      const shape=document.createElementNS(svg.namespaceURI,"path");
      svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");
      shape.setAttribute("d",path);svg.append(shape);
      if(label){
        action.setAttribute("aria-label",action.textContent);
        action.textContent=label;
      }
      action.prepend(svg);
    };
    icon(refresh,"M20 5v6h-6M4 19v-6h6M5 9a7.6 7.6 0 0 1 14.8 1M19 15a7.6 7.6 0 0 1-14.8-1","Refresh");
    icon(sync,"M3 12h4l3-8 4 16 3-8h4");
    icon(swaps,"M4 8h16l-4-4M20 16H4l4 4");
    icon(openTools,"M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z","Tools");
    tools.append(refresh,sync,swaps,openTools);
  }else tools.append(refresh,sync,openTools);
  const lock = button("Lock now", lockNow);
  lock.id = "lock-now";
  document.querySelector(".network-strip").append(lock);
  if(!operator&&scan){scan.update=showScan;showScan()}
  {
    if(operator){
      const slot=el("div");
      import("./operator-panel.mjs").then(({panel})=>{
        showRecords=panel(slot,account,record,
          ()=>session===current&&stage==="unlocked"&&!document.hidden&&window===top,
          {el,input,button});
        activity=register(slot.firstElementChild,"swaps");
        swaps.disabled=false;
        if(location.hash==="#activity"&&current===session){openTools.click();activity.click()}
      }).catch(()=>menuList.append(el("p","Swap records unavailable.")));
    }
    register(swapBackups(current,operator),"backups");
  }
  // Keep open forms in place. Background reads never request permissions or
  // extend the unlock period, and a slow native read cannot overlap the next.
  const {signal}=balanceWatch=new AbortController();
  let reading=false,nextRead,restored=false;
  const visible=()=>!signal.aborted&&current===session&&stage==="unlocked"&&
    !document.hidden&&!panel.hidden&&panel.isConnected&&Date.now()<expires;
  async function update(){
    if(reading||signal.aborted)return;
    reading=true;
    clearTimeout(nextRead);
    try{
      if(!visible()||refresh.disabled)return;
      const {autoRefresh=true,autoXmr=false}=await chrome.storage.local.get(["autoRefresh","autoXmr"]);
      const restoreOnly=operator&&!autoRefresh&&!restored&&!lastRead;
      restored=true;
      if(!autoRefresh&&!autoXmr&&!restoreOnly)return;
      if(!await chrome.permissions.contains({permissions:["unlimitedStorage"]})){
        if(visible()&&(autoRefresh||autoXmr))info.textContent="Allow browser storage to refresh automatically.";
        return;
      }
      if(!visible()||refresh.disabled)return;
      await Promise.all([
        (restoreOnly||autoRefresh&&(Date.now()-lastCheck>=balanceInterval||Date.now()-lastPrice>=priceInterval))&&refreshBalances(true,restoreOnly),
        autoXmr&&!sync.disabled&&Date.now()-lastScan>=120000&&startScan(true)
      ]);
    }catch{
      if(visible())info.textContent="Could not update balances. Retrying automatically.";
    }finally{
      reading=false;
      if(!signal.aborted)nextRead=setTimeout(update,10000);
    }
  }
  signal.addEventListener("abort",()=>clearTimeout(nextRead),{once:true});
  window.addEventListener("focus",update,{signal});
  document.addEventListener("visibilitychange",update,{signal});
  if(operator){
    let changed=false;
    const restore=s=>{
      if(signal.aborted||current!==session||Date.now()>=expires)return;
      if(!s||s.id!==scanId||s.external!==account.external){
        if(scan){scan.box.remove();scan=null;sync.disabled=false}
        previousXmr=undefined;
        if(lastXmr||scanError){
          lastXmr=undefined;scanError="";problem.hidden=true;
          delete latest.balances.XMR;
          replace(overview(latest.balances,latest.rates,"done",latest.paused,lastRead||Date.now()));
        }
        updateXmrRow();
        return;
      }
      previousXmr=s.result?{amount:s.result.amount,checked:s.checked??s.at}:s.previous;
      lastScan=s.error==="ticket"&&!changed?0:s.at;
      if(!s.result&&lastXmr){
        lastXmr=undefined;
        delete latest.balances.XMR;
        replace(overview(latest.balances,latest.rates,"done",latest.paused,lastRead||Date.now()));
      }
      const task=scan??={box:syncCard("Monero sync"),account:account.monero.account,
        external:account.external,update:showScan};
      task.result=s.result;
      task.historyError=s.historyError;
      task.error=s.error;
      if(s.error){
        task.detail=account.external?"Check the linked Monero wallet in Connections.":
          s.error==="ticket"?"Monero scan access expired. Retry to refresh access.":
          s.error==="daemon"?"Monero node unavailable. Test Monero in Connections or retry later.":
          s.error==="wallet"?"The local Monero wallet could not finish scanning. Retry in a moment.":
          "Monero scan interrupted. Test the selected server and retry.";
      }else if(!s.result){
        return scanProgress(task,s);
      }
      drawScan(task);
    };
    const observe=(changes,area)=>{
      if(area==="session"&&changes.xmrSync){changed=true;restore(changes.xmrSync.newValue)}
    };
    chrome.storage.onChanged.addListener(observe);
    signal.addEventListener("abort",()=>chrome.storage.onChanged.removeListener(observe),{once:true});
    chrome.storage.session.get("xmrSync").then(({xmrSync})=>{if(!changed)restore(xmrSync)}).finally(update);
  }else update();
}

async function transferTab(){
  const tabs=globalThis.browser?.tabs??chrome.tabs;
  await tabs.create({active:true,url:chrome.runtime.getURL("migration.html")});
}

async function setupWindow(event, mode="create") {
  const b=event.currentTarget;
  if(b.disabled)return;
  b.disabled=true;
  try{
    const tabs = globalThis.browser?.tabs ?? chrome.tabs;
    await tabs.create({active:true, url:chrome.runtime.getURL("wallet.html#" + mode)});
  } catch {
    status.textContent = "Couldn’t open the setup tab. Try again from the wallet.";
  }finally{b.disabled=false}
}

async function finishSetup(saved, restored = false) {
  const title = restored ? "Wallet restored" : "Recovery phrase verified";
  let message = "Wallet saved on this device. Unlock to continue.";
  if (saved.slot) {
    try {
      await switchWallet(record, saved.slot);
      message = "Wallet added. Unlock it with its own password.";
    } catch {
      message = "Wallet added. Your previous wallet is still selected. Switch from Wallets when it’s idle.";
    }
  }
  await home();
  if (stage !== "locked") return;
  const notice = el("div", "", "setup-success");
  notice.setAttribute("role", "status");
  main.prepend(notice);
  notice.append(el("strong", title), el("span", message));
  window.scrollTo(0, 0);
}

function resumeSetup(draft){
  const current=session;
  show("resume","Resume setup",el("p","Unlock your saved phrase to confirm your backup or see the same words again."));
  const pass=input("Wallet password","pass");
  async function resume(showWords){
    if(view.disabled||!pass.value)return;
    view.disabled=verify.disabled=true;
    try{
      const opening=open(draft,pass.value);
      pass.value="";
      const raw=await opening;
      if(session!==current){raw.fill(0);return}
      entropy=raw;
      setupDraft=draft;
      if(showWords)create();
      else phraseForm(true);
    }catch{
      status.textContent="Could not unlock setup. Check your password.";
      view.disabled=verify.disabled=false;
    }
  }
  const verify=button("Verify my backup",()=>resume(false),"primary");
  const view=button("Show recovery words",()=>resume(true));
  actions(verify,view);
  const reset=el("details","","wallet-help");
  reset.append(el("summary","Discard unfinished setup"),el("p","This deletes the encrypted copy of these words. You cannot undo this."));
  reset.append(button("Delete unfinished wallet",async()=>{
    if(current!==session)return;
    try{await setupRecord("discard",draft)}catch{status.textContent="Setup changed. Reopen the wallet.";return}
    await home();
  }));
  main.append(reset);
  pass.focus();
}

function setupSteps(step) {
  const steps = el("ol", "", "setup-steps");
  steps.setAttribute("aria-label", "Wallet setup");
  ["Protect", "Back up", "Confirm"].forEach((name, i) => {
    const item = el("li", name);
    if (i < step) item.className = "done";
    if (i === step) item.setAttribute("aria-current", "step");
    steps.append(item);
  });
  main.prepend(steps);
}

function create() {
  const grid = el("div", "", "words");
  const phrase = words(entropy);
  const count = phrase.length;
  phrase.forEach((word, i) => {
    const item = el("span", word);
    item.prepend(el("small", String(i + 1)));
    grid.append(item);
  });
  phrase.fill("");
  show(
    "backup",
    "Write down all " + count + " words",
    el("p", "Copy each word on paper in numbered order. Anyone with this phrase can access your wallet.", "setup-caption"),
    grid,
    el("p", "Keep it offline. Never share it or take a screenshot.", "seed-safety"),
  );
  setupSteps(1);
  const label = el("label", "I saved all " + count + " words in order.");
  const check = el("input");
  check.type = "checkbox";
  label.prepend(check);
  main.append(label);
  const next = button("Hide words and verify", () => {
    if (check.checked) phraseForm(true);
  }, "primary");
  next.disabled = true;
  check.onchange = () => (next.disabled = !check.checked);
  actions(next, button("Save and exit", home));
}

function phraseForm(creating) {
  const count = creating ? (entropy.length === 16 ? 12 : 24) : defaultWordCount;
  show(
    creating ? "verify" : "restore",
    creating ? "Confirm your " + count + " words" : "Restore your wallet",
    el("p", "Type each word or pick a suggestion. Space confirms short words.", "setup-caption"),
  );
  if (creating) setupSteps(2);
  const entry = phraseFields(count, status);
  const {grid, fields} = entry;
  const old = el("input");
  if (!creating) {
    const label = el("label", "Legacy layout for preview 0.6 or earlier only. This swaps the BTC and XBT accounts. Both use bc addresses.");
    old.type = "checkbox";
    old.id = "legacy";
    label.prepend(old);
    label.hidden = true;
    const picker = lengthPicker(size => {
      entry.resize(size);
      old.checked = false;
      label.hidden = size !== 24;
    });
    main.append(picker, entry.toolbar, grid, label);
  } else {
    main.append(entry.toolbar, grid);
  }
  const verify = button(creating ? "Verify backup" : "Verify all words", async () => {
    const entries = fields.map(field => field.value.trim().toLowerCase());
    const expected = creating ? words(entropy) : null;
    try {
      const invalid = entries.findIndex(word => !knownWord(word));
      if (invalid !== -1) {
        status.textContent = "Check word " + (invalid + 1) + " against your paper backup.";
        fields[invalid].select();
        fields[invalid].setAttribute("aria-invalid","true");
        fields[invalid].focus();
        return;
      }
      if (creating && entries.some((word, i) => word !== expected[i])) {
        status.textContent = "Those words did not match. Check the order and try again.";
        return;
      }
      if (!creating) {
        try {
          entropy = recover(entries);
        } catch {
          status.textContent = "Invalid recovery phrase. Check the words and their order.";
          return;
        }
      }
      entry.hide();
      fields.forEach(field => { field.value = ""; });
      if(creating){
        verify.disabled=true;
        try{
          const saved = setupDraft;
          const current = session;
          const fp = saved.slot ? await fingerprint(entropy) : undefined;
          if (current !== session) return;
          await setupRecord("finish", saved, fp);
          if (current === session) await finishSetup(saved);
        }catch{
          await home();
          status.textContent="Setup changed. Check the saved wallet.";
        }
      }else password("Recovery phrase accepted.",old.checked?1:2);
    } finally {
      expected?.fill("");
      entries.fill("");
    }
  }, "primary");
  actions(verify, button(creating?"Save and exit":"Cancel", async () => {
    await home();
    if (creating) return;
    const restore = main.querySelector("#restore-wallet");
    if (!restore) return;
    restore.focus();
    // Firefox can drop the first focus after removing the password fields.
    // Retry once, only if the user has not moved to another control.
    if (document.activeElement === document.body) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      if (restore.isConnected && document.activeElement === document.body) restore.focus();
    }
  }));
  fields[0].focus();
}

function password(message, version, creating=false) {
  const current = session;
  show(
    "password",
    adding ? "Protect another wallet" : "Protect this wallet",
    el("p", message + " Use at least " + minPasswordLength + " characters.", "setup-caption"),
  );
  let count = defaultWordCount;
  if (creating) {
    setupSteps(0);
    main.append(lengthPicker(size => { count = size; }));
  } else main.append(recoveryInfo(version));
  const nickname = input("Wallet name (optional)", "nickname");
  nickname.type = "text";
  nickname.maxLength = 24;
  nickname.placeholder = adding ? "e.g. Savings" : "Wallet 1";
  const pass = input("New wallet password", "pass"),
    confirm = input("Repeat password", "repeat");
  pass.autocomplete = confirm.autocomplete = "new-password";
  const save = button(
    creating?"Save and show words":"Encrypt and lock",
    async () => {
      if (save.disabled) return;
      if (pass.value.trim().length < minPasswordLength) {
        status.textContent = `Use at least ${minPasswordLength} characters. Leading and trailing spaces don’t count.`;
        return;
      }
      if (pass.value !== confirm.value) {
        status.textContent = "The passwords don’t match. Check both entries.";
        return;
      }
      save.disabled = true;
      let check;
      try {
        const name = nickname.value.trim();
        if (name) {
          const list = await walletList();
          if (current !== session) return;
          try { checkName(list, name, adding ? undefined : "root"); }
          catch {
            save.disabled = false;
            status.textContent = "Choose a different wallet name.";
            nickname.focus();
            return;
          }
        }
        if (creating) entropy = generate(count);
        const locked = await (adding ? sealAdditional : seal)(entropy, pass.value, version);
        if (current !== session) return;
        if (name) locked.nickname = name;
        const result = open(locked, confirm.value);
        pass.value = confirm.value = "";
        check = await result;
        if (current !== session) return;
        if (check.some((v, k) => v !== entropy[k])) throw Error();
        if(creating){
          await setupRecord("begin",locked);
          if(current!==session)return;
          setupDraft=locked;
          return create();
        }
        if (adding) {
          const fp = await fingerprint(entropy);
          if (current !== session) return;
          await addRestoredWallet(locked, fp);
          if (current === session) await finishSetup(locked, true);
          return;
        }
        await storage(locked);
        if (current === session) await finishSetup(locked, true);
      } catch (error) {
        await home();
        status.textContent = error.message === "This wallet is already in your list." ? error.message :
          "Could not save. Check for an existing wallet or unfinished setup.";
      } finally {
        check?.fill(0);
      }
    },
    "primary",
  );
  actions(save, button("Cancel", home));
  confirm.onkeydown = event => { if (event.key === "Enter") save.click(); };
}
if(location.pathname==="/wallet.html"){
  document.getElementById("wallet-home").onclick=()=>{
    if(location.hash)history.replaceState(null,"",location.pathname);
    home(true);
    window.scrollTo(0,0);
  };
}
home(true);
