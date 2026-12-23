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

// Only the public wallet identifier, server and verified unlocked amount
// survive a scan, in this module only. A linked wallet cannot fund a lock.
let recentBalance;
const atomic=value=>typeof value==="string"&&/^(0|[1-9][0-9]{0,19})$/.test(value)&&BigInt(value)<2n**64n;
export async function xmrFunding(raw,account,send,xmrFee){
  check(atoms(send)&&atoms(xmrFee));
  const required=BigInt(send)+feePreview("XMR",send).amount+BigInt(xmrFee);
  const available=await unlockedMoneroBalance(raw,account);
  return {xmrRequired:String(required),xmrAvailable:String(available),
    xmrShortfall:String(available<required?required-available:0n)};
}
export async function unlockedMoneroBalance(raw,account){
  check(!account?.external);
  return navigator.locks.request("paperclip-xmr-funding",async()=>{
    const server=await managedServer();
    const scan=await withMonero(raw,owner=>{
      check(hash(owner.account)&&(!account?.monero||account.monero.account===owner.account));
      const age=Date.now()-recentBalance?.at;
      if(recentBalance?.account===owner.account&&recentBalance.server===server&&age>=0&&age<10000)
        return {amount:recentBalance.amount};
      recentBalance=undefined;
      // Let withMonero wipe its temporary key buffers before the slow scan.
      const reply=globalThis.paperclip.dispatch({type:"monero",op:"balance",server,...ownerFields(owner)});
      return {account:owner.account,reply};
    });
    if(scan.amount!==undefined)return scan.amount;
    const r=await scan.reply;
    check(r?.verified===true&&!r.error&&positive(r.height)&&typeof r.server==="string"&&r.server.length>0&&
      (server==="default"||r.server===server)&&atomic(r.amount)&&atomic(r.balance)&&atomic(r.locked)&&
      BigInt(r.amount)+BigInt(r.locked)===BigInt(r.balance)&&await managedServer()===server);
    const amount=BigInt(r.amount);
    recentBalance={account:scan.account,server,amount,at:Date.now()};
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
