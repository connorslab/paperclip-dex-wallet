// Managed XMR only. Reconstruct the shared spend key inside the callback
// for a verified claim/refund. Never put it or wallet metadata in a journal.
import {withMonero,subaddressCount} from "./monero-keys.mjs";
import {withJointWallet} from "./monero-joint.mjs";
import {hex} from "./transaction.mjs";
import {feePreview} from "./operator-fees.mjs";


const hash=value=>typeof value==="string"&&/^[0-9a-f]{64}$/.test(value)&&BigInt("0x"+value)>0n;
const positive=value=>Number.isSafeInteger(value)&&value>0;
const atoms=value=>typeof value==="string"&&/^[1-9][0-9]{0,18}$/.test(value);
const check=value=>{if(!value)throw Error("Monero wallet verification failed")};
async function managedServer(){
  const {xmrConfig,xmrAccount}=await chrome.storage.local.get(["xmrConfig","xmrAccount"]);
  const server=xmrConfig?.mode??(xmrAccount?"linked":"default");
  check(typeof server==="string"&&server.length>0&&server!=="linked");
  return server;
}
function ownerFields(owner){
  return {account:owner.account,keys:{primary:owner.primary,first:owner.subaddress(1),
    count:subaddressCount,last:owner.subaddress(subaddressCount),spend:hex(owner.spend),view:hex(owner.view),password:hex(owner.password)}};
}
async function call(op,fields={}){
  const server=await managedServer();
  const r=await globalThis.paperclip.dispatch({type:"monero-settlement",op,server,...fields});
  check(r&&!r.error);
  return r;
}

// Share the dashboard's in-flight read only for this account and unlock.
// A prior display amount is never a quote. Wait for a verified result or
// let the normal wallet reader do its own check.
async function dashboardScan(account,server,progress){
  const storage=chrome.storage;
  if(!account||!storage.session)return;
  const read=()=>storage.session.get(["walletView","viewUntil","xmrSync"]);
  const {walletView,viewUntil,xmrSync}=await read();
  const id=walletView?.scanId;
  const unlocked=(view,until)=>view?.scanId===id&&view?.account?.monero?.account===account&&until>Date.now();
  const matches=s=>id&&s?.id===id&&s.external===false&&s.server===server;
  if(!matches(xmrSync)||!unlocked(walletView,viewUntil)||xmrSync.error)return;
  if(xmrSync.result)return xmrSync;
  const remaining=xmrSync.at+605000-Date.now();
  if(!(remaining>0&&remaining<=605000))return;
  return new Promise((resolve,reject)=>{
    let done=false;
    const timer=setTimeout(()=>finish(),remaining);
    // Session storage can outlive a stopped background worker. If neither
    // queued nor scanning, fall back to a normal read instead of waiting
    // for the full scan timeout. The lock never establishes a balance.
    const watchdog=setInterval(async()=>{
      try{
        const {held,pending}=await navigator.locks.query();
        if(!done&&![...held,...pending].some(lock=>lock.name==="browser-xmr"))finish();
      }catch{/* The normal timeout still applies without lock inspection. */}
    },15000);
    const finish=(s,err)=>{
      done=true;
      clearTimeout(timer);
      clearInterval(watchdog);
      storage.onChanged.removeListener(changed);
      if(err)reject(err);else resolve(s);
    };
    const abort=()=>finish(undefined,Error("Wallet changed"));
    const update=s=>{
      if(done)return;
      if(!matches(s)||s.at!==xmrSync.at||s.error)return finish();
      if(s.result)return finish(s);
      progress?.(s);
    };
    const changed=(changes,area)=>{
      if(area!=="session")return;
      if(changes.walletView&&changes.walletView.newValue?.scanId!==id||
         changes.viewUntil&&!(changes.viewUntil.newValue>Date.now())){
        abort();
      }else if(changes.xmrSync)update(changes.xmrSync.newValue);
    };
    storage.onChanged.addListener(changed);
    // Close the race between the initial read and subscribing.
    read().then(({walletView,viewUntil,xmrSync})=>
      unlocked(walletView,viewUntil)?update(xmrSync):abort(),abort);
  });
}

// No key material or pending amounts survive a scan in this module.
let recentBalance;
const atomic=value=>typeof value==="string"&&/^(0|[1-9][0-9]{0,19})$/.test(value)&&BigInt(value)<2n**64n;
export async function xmrFunding(raw,account,send,xmrFee,progress){
  check(atoms(send)&&atoms(xmrFee));
  const required=BigInt(send)+feePreview("XMR",send).amount+BigInt(xmrFee);
  const available=await unlockedMoneroBalance(raw,account,progress);
  return {xmrRequired:String(required),xmrAvailable:String(available),
    xmrShortfall:String(available<required?required-available:0n)};
}
export async function unlockedMoneroBalance(raw,account,progress){
  check(!account?.external);
  return navigator.locks.request("paperclip-xmr-funding",async()=>{
    const server=await managedServer();
    // Direct offer reviews have no dashboard account object. Derive the
    // wallet identity locally before considering either source.
    const id=await withMonero(raw,owner=>owner.account);
    check(hash(id)&&(!account?.monero||account.monero.account===id));
    const dashboard=await dashboardScan(id,server,progress);
    const recent=recentBalance?.account===id&&recentBalance.server===server?recentBalance:null;
    const now=Date.now(),fresh=at=>Number.isSafeInteger(at)&&at<=now&&now-at<10000;
    let r,at,checkpoint;
    if(dashboard?.result?.verified&&fresh(dashboard.checked)&&(!recent||dashboard.checked>=recent.at)){
      r=dashboard.result;at=dashboard.checked;checkpoint=dashboard.checkpoint;
    }else if(recent&&fresh(recent.at)){
      check(await managedServer()===server);
      return recent.amount;
    }else{
      const balanceCheckpoint=recent&&recent.at>=(dashboard?.checked??0)?recent.checkpoint:dashboard?.checkpoint;
      recentBalance=undefined;
      const {reply}=await withMonero(raw,owner=>{
        check(owner.account===id);
        return {reply:globalThis.paperclip.dispatch({type:"monero",op:"balance",server,balanceCheckpoint,...ownerFields(owner)},progress)};
      });
      r=await reply;
    }
    check(r?.verified===true&&!r.error&&positive(r.height)&&typeof r.server==="string"&&r.server.length>0&&
      (server==="default"||r.server===server)&&atomic(r.amount)&&atomic(r.balance)&&atomic(r.locked)&&
      BigInt(r.amount)+BigInt(r.locked)===BigInt(r.balance)&&await managedServer()===server);
    const amount=BigInt(r.amount);
    recentBalance={account:id,server,amount,at:at??Date.now(),checkpoint:checkpoint??r.checkpoint};
    return amount;
  });
}
export async function xmrAnchor(){
  const {height,firstHeight,verified}=await call("tip");
  check(verified===true&&positive(height)&&positive(firstHeight)&&height-firstHeight===10);
  return firstHeight;
}
function scan(s,w){
  check(positive(s.firstHeight)&&w.address===s.joint&&atoms(w.amount));
  const args={address:w.address,viewKey:hex(w.view),firstHeight:s.firstHeight,
    minConfirmations:10,amount:w.amount};
  if(s.xmrTxid!==undefined){
    check(hash(s.xmrTxid));
    args.lockTxid=s.xmrTxid;
  }
  return args;
}
export async function observeMonero(raw,s){
  return withJointWallet(raw,s,undefined,async w=>{
    const args=scan(s,w);
    const {height,lock}=await call("find",args);
    check(positive(height)&&height>s.firstHeight);
    if(lock===null)return null;
    check(hash(lock.txid)&&(!args.lockTxid||args.lockTxid===lock.txid)&&lock.amount===w.amount&&
      positive(lock.height)&&lock.height>=s.firstHeight&&lock.height<height&&
      positive(lock.confirmations)&&lock.confirmations<=height-lock.height);
    check(lock.source==="local-view-wallet-and-two-daemons"&&lock.address===w.address&&
      lock.unambiguous===true&&lock.inclusionVerified===true&&hash(lock.blockHash)&&hash(lock.tip)&&
      positive(lock.observed)&&lock.observed*1000<=Date.now()&&Date.now()-lock.observed*1000<60000);
    if(lock.ready)check(lock.unlocked===true&&lock.confirmations>=10);
    return lock;
  });
}
export async function moneroStatus(txid){
  check(hash(txid));
  const r=await call("status",{txid});
  check(r.txid===txid);
  if(!r.inclusionVerified)return null;
  check(positive(r.height)&&positive(r.confirmations)&&hash(r.blockHash)&&hash(r.tip));
  return r;
}
function verifyDraft(d,w,to,feeLimit,locking){
  check(hash(d.txid)&&typeof d.sealed==="string"&&d.sealed.length<=390000&&
    /^[a-zA-Z0-9+/]+={0,2}$/.test(d.sealed)&&d.to===to&&atoms(d.fee)&&atoms(d.amount)&&
    atoms(feeLimit)&&BigInt(d.fee)<=BigInt(feeLimit)&&BigInt(d.fee)<=10000000000n);
  const charge=locking?feePreview("XMR",w.amount).amount:0n;
  check(d.serviceFee===String(charge)&&BigInt(d.amount)+(locking?0n:BigInt(d.fee))===BigInt(w.amount));
  return {txid:d.txid,sealed:d.sealed,fee:d.fee,amount:d.amount,to,serviceFee:d.serviceFee};
}

// caller rechecks the contract before each operation and provides a live,
// bound grant. Relay only accepts a sealed, backed-up journal draft.
export async function xmrOperation(raw,s,kind,share,feeLimit,live,draft){
  const locking=kind==="lock";
  check((locking||kind==="sweep")&&!s.historyOnly&&s.local===s.approved.taker&&
    (locking?s.approved.pay==="XMR"&&share===undefined:hash(s.xmrTxid)&&share instanceof Uint8Array));
  return withJointWallet(raw,s,share,w=>withMonero(raw,async owner=>{
    const to=locking?w.address:owner.primary;
    const args=locking?{...ownerFields(owner),
      address:w.address,amount:w.amount,feeAddress:feePreview("XMR",w.amount).address}:
      {...scan(s,w),spendKey:hex(w.spend),destination:to};
    if(draft){
      const {txid,sealed}=verifyDraft(draft,w,to,feeLimit,locking);
      check(await live());
      const receipt=await call("relay-"+kind,{...args,txid,sealed});
      check(receipt.txid===txid);
      return {txid};
    }
    check(await live());
    const result=await call("prepare-"+kind,args);
    check(await live());
    return verifyDraft(result,w,to,feeLimit,locking);
  }));
}
