import {storage,walletList,setupRecord} from "./vault.mjs";
import {exportWallets,decodeTransfer,importWallets} from "./migration.mjs";
import {el} from "./controls.mjs";

const section=document.querySelector("section"),notice=document.querySelector("#notice");
let url,expiry;
function forget(){
  clearTimeout(expiry);
  if(url)URL.revokeObjectURL(url);
  url=null;
  section.replaceChildren();
  notice.textContent="";
}
function view(step,title,help){
  forget();
  document.querySelector("#step").textContent=step;
  document.querySelector("h1").textContent=title;
  section.append(el("p",help));
}
function field(name,type="password"){
  const label=el("label"),input=el("input");
  input.type=type;input.required=true;input.autocomplete="off";input.spellcheck=false;
  if(type==="checkbox")label.append(input,name);
  else label.append(name,input);
  section.append(label);
  return input;
}
function action(text,fn){
  const button=el("button",text);
  section.append(button);
  button.onclick=async()=>{
    if(button.disabled)return;
    if(![...section.querySelectorAll("input")].every(i=>i.reportValidity()))return;
    button.disabled=true;
    button.textContent="Verifying…";
    notice.textContent="";
    try {await fn()}
    catch(e){
      notice.textContent=/^(Wallet data saved|Finish |Check the original |A different |This profile |The file |Transfer exceeds |Linked Monero|Unexpected address|An address)/.test(e.message)?
        e.message:"Transfer stopped. Keep the original profile and file. Check available space and reopen the transfer.";
    }finally{button.disabled=false;button.textContent=text}
  };
}
function counts(wallets){
  const list=el("ul");
  for(const {name,count} of wallets){
    const item=el("li",name);
    item.append(el("span",count+(count===1?" swap":" swaps")));
    list.append(item);
  }
  section.append(list);
}
function confirmPasswords(wallets,title,fn){
  const fields=wallets.map(({id,name})=>[id,field(name+" password")]);
  field("I’ve finished all swaps, withdrawals and refunds. I have my recovery words saved separately.","checkbox");
  action(title,async()=>{
    const passwords=new Map(fields.map(([id,f])=>[id,f.value]));
    for(const [,f] of fields)f.value="";
    try {await fn(passwords)} finally {passwords.clear()}
  });
}
function done(){
  const a=el("a","Open wallet","secondary");
  a.href="wallet.html";
  section.append(a);
}
async function show(){
  if(await setupRecord()){
    view("Setup in progress","Finish wallet setup first","Complete the saved setup in this profile before transferring wallets.");
    return done();
  }
  if(await storage()){
    const list=await walletList();
    view("Original profile · 1 of 2","Transfer your wallets","Make an encrypted copy of all wallets and their saved swap history. Nothing is removed. Lock the wallet first.");
    const details=el("details");
    details.append(el("summary","What moves with me?"),el("p","Wallet names, keys protected by your original passwords, address records and read-only swap history. Keep separate backup files. Reconnect custom servers and sync Monero in the new profile. Signing sessions stay here."));
    section.append(details);
    confirmPasswords(list.wallets,"Create encrypted file",async passwords=>{
      const result=await exportWallets(list,passwords);
      view("Original profile · 2 of 2","Save both parts","Download your file and write down the transfer code separately. You’ll need both and your original passwords. This code disappears when you leave or after 10 minutes.");
      counts(result.wallets);
      const download=el("a","Download encrypted file");
      url=URL.createObjectURL(result.file);
      download.href=url;download.download="Paperclip-wallets.pcmove";
      section.append(el("strong","Transfer code"),el("code",result.code),download,
        el("p","In a new browser profile, open the store wallet and choose Import wallet transfer. Keep this profile locked until you’ve checked every wallet and swap count."));
      action("Hide code and finish",()=>location.replace("wallet.html"));
      expiry=setTimeout(()=>location.replace("wallet.html"),600000);
    });
    return;
  }
  view("New profile · 1 of 2","Import wallet transfer","Choose the encrypted file you made in the original extension. Only use your own file. This tool never needs recovery words.");
  const file=field("Wallet file","file"),code=field("Transfer code");
  file.accept=".pcmove";
  code.maxLength=110;
  action("Check file",async()=>{
    const selected=file.files[0],secret=code.value;
    const {body}=await decodeTransfer(selected,secret);
    view("New profile · 2 of 2","Check your wallets","Compare the counts with your original profile. Enter each password to verify the wallet and its history. This page resets after 10 minutes.");
    counts(body.wallets);
    expiry=setTimeout(()=>location.reload(),600000);
    confirmPasswords(body.wallets,"Import and verify",async passwords=>{
      const wallets=await importWallets(selected,secret,passwords);
      view("Transfer complete","Wallets imported","Your wallets are locked. Open each one and compare its receiving addresses and swap history with the original. Keep the original installation and file until you’ve verified them.");
      counts(wallets);
      section.append(el("p","Automatic refresh is off. Review Connections before unlocking, then sync Monero again. Use only one wallet copy for signing."));
      done();
    });
  });
}
window.addEventListener("pagehide",forget);
window.addEventListener("pageshow",e=>{if(e.persisted)location.reload()});
show().catch(()=>{notice.textContent="Couldn’t open wallet storage. Keep the original profile and reopen this page."});
