import {check,evidence,hash,origins,positive,RESTORE} from "./evidence.mjs";
import {bytes,hex,protect} from "./draft.mjs";

function shape(value,fields){
  check(value&&Object.getPrototypeOf(value)===Object.prototype&&
    Object.keys(value).length===fields.length&&fields.every(name=>Object.hasOwn(value,name)));
}
function address(value,primary=true){
  check(typeof value==="string"&&/^[48][1-9A-HJ-NP-Za-km-z]{94}$/.test(value)&&(!primary||value[0]==="4"));
}
function scalar(value){
  const data=bytes(hash(value));
  try{
    check(BigInt("0x"+hex(data.reverse()))<2n**252n+27742317777372353535851937790883648493n);
  }finally{data.fill(0)}
}
async function owner(m){
  const k=m.keys;
  shape(k,["primary","first","last","spend","view","password",...(Object.hasOwn(k,"count")?["count"]:[])]);
  address(k.primary);address(k.first,false);address(k.last,false);
  check(k.first.startsWith("8")&&k.last.startsWith("8")&&k.first!==k.last&&[20,100].includes(k.count??20));
  scalar(k.spend);scalar(k.view);hash(k.password);
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(k.primary));
  check(hash(m.account)===hex(new Uint8Array(digest)));
}

async function terms(m,feePreview,servers){
  const {op,server}=m;
  check(m.type==="monero-settlement"&&(server==="default"||servers.includes(server)));
  const fields=["type","op","server"];
  if(["tip","find","status"].includes(op))check(server==="default");
  if(op==="tip"||op==="status"){
    if(op==="status"){fields.push("txid");hash(m.txid)}
    shape(m,fields);
    return {};
  }
  const locking=op==="prepare-lock"||op==="relay-lock";
  const relay=op==="relay-lock"||op==="relay-sweep";
  check(locking||op==="find"||op==="prepare-sweep"||op==="relay-sweep");
  if(relay){
    fields.push("txid","sealed");
    hash(m.txid);
    check(typeof m.sealed==="string"&&m.sealed.length<=390000&&/^[A-Za-z0-9+/]+={0,2}$/.test(m.sealed));
  }
  fields.push("address","amount");
  address(m.address);
  check(typeof m.amount==="string"&&/^[1-9][0-9]{0,18}$/.test(m.amount)&&BigInt(m.amount)<2n**63n);
  let service=0n;
  if(locking){
    fields.push("account","keys","feeAddress");
    await owner(m);
    const fee=feePreview("XMR",m.amount);
    address(m.feeAddress,false);
    check(fee.address===m.feeAddress&&new Set([m.keys.primary,m.address,m.feeAddress]).size===3);
    service=fee.amount;
  }else{
    fields.push("viewKey","firstHeight","minConfirmations");
    scalar(m.viewKey);
    check(positive(m.firstHeight)&&positive(m.minConfirmations));
    if(op!=="find"||Object.hasOwn(m,"lockTxid")){
      fields.push("lockTxid");hash(m.lockTxid);
    }
    if(op!=="find"){
      fields.push("spendKey","destination");
      scalar(m.spendKey);address(m.destination,false);
      check(m.destination!==m.address&&m.txid!==m.lockTxid);
    }
  }
  shape(m,fields);
  return {locking,relay,service};
}

async function receipt(wallet,m,height){
  const txs=await wallet.getTxs({isConfirmed:true,includeOutputs:true});
  check(Array.isArray(txs)&&txs.length<=4096);
  if(!txs.length)return null;
  // BasicSwap matches the agreed amount. After restart the journal can
  // additionally identify one exact lock among otherwise equal payments.
  // Unexpected funds alone must never look like an empty address.
  const amount=BigInt(m.amount);
  const matches=txs.filter(tx=>tx.getIncomingAmount()===amount&&
    (!m.lockTxid||tx.getHash()===m.lockTxid));
  check(matches.length===1);
  const [tx]=matches, txid=hash(tx.getHash()), at=tx.getHeight();
  const depth=height-at, locked=tx.getIsLocked();
  check(positive(at)&&at>=m.firstHeight&&at<height&&
    tx.getIsConfirmed()===true&&tx.getIsIncoming()===true&&!tx.getIsOutgoing()&&
    tx.getNumConfirmations()===depth&&tx.getUnlockTime()===0n&&
    tx.getIsDoubleSpendSeen()===false&&typeof locked==="boolean");
  const transfers=tx.getIncomingTransfers(), outputs=tx.getOutputsWallet();
  check(transfers.length===1&&outputs.length===1);
  const [transfer]=transfers,[output]=outputs;
  for(const item of [transfer,output]){
    check(item.getAccountIndex()===0&&item.getSubaddressIndex()===0&&item.getAmount()===amount);
  }
  check(transfer.getAddress()===m.address&&output.getIsSpent()===false&&output.getIsFrozen()===false);
  const lock={txid,amount:m.amount,height:at,confirmations:depth,unlocked:!locked,
    ready:!locked&&depth>=Math.max(10,m.minConfirmations)};
  return {lock,image:m.op==="find"?undefined:hash(output.getKeyImage().getHex())};
}

async function outgoing(wallet){
  const rows=await wallet.getTxs({isOutgoing:true,isFailed:false});
  check(Array.isArray(rows));
  for(const tx of rows){
    hash(tx.getHash());
    check(tx.getIsOutgoing()===true&&!tx.getIsDoubleSpendSeen()&&!tx.getIsFailed());
  }
  return rows;
}

async function prepare(wallet,m,locking,service,height){
  const net=BigInt(m.amount), to=locking?m.address:m.destination;
  const history=await outgoing(wallet);
  const funds=await wallet.getUnlockedBalance(0), total=await wallet.getBalance(0);
  check(typeof funds==="bigint"&&typeof total==="bigint"&&funds<=total&&total<2n**64n);
  const options={priority:1,relay:false};
  let tx;
  if(locking){
    check(net+service<funds);
    for(const item of history){
      const destinations=item.getOutgoingTransfer().getDestinations()??[];
      check(!destinations.some(d=>d.getAddress()===to));
    }
    tx=await wallet.createTx({...options,accountIndex:0,canSplit:false,destinations:[
      {address:to,amount:net},{address:m.feeAddress,amount:service}
    ]});
  }else{
    // The selected key image and exact input and payout checks below
    // restrict this sweep to the lock, even with other wallet funds.
    check(history.length===0&&funds>=net);
    const found=await receipt(wallet,m,height);
    check(found?.lock.ready);
    tx=await wallet.sweepOutput({...options,accountIndex:0,address:to,keyImage:found.image});
    const inputs=tx.getInputs();
    check(inputs.length===1&&inputs[0].getKeyImage().getHex()===found.image);
  }
  const txid=hash(tx.getHash()), fee=tx.getFee(), set=tx.getTxSet();
  check(txid!==m.lockTxid&&typeof fee==="bigint"&&fee>0n&&fee<=10000000000n&&
    !tx.getIsRelayed()&&!tx.getRelay()&&!tx.getIsFailed()&&!set.getUnsignedTxHex()&&!set.getMultisigTxHex()&&
    set.getTxs().length===1&&tx.getUnlockTime()===0n);
  const paid=locking?net:net-fee;
  check(paid>0n&&paid+service+fee<=funds&&tx.getOutgoingAmount()===paid+service);
  check(tx.getOutgoingTransfer().getAccountIndex()===0);
  const destinations=tx.getOutgoingTransfer().getDestinations();
  check(destinations.length===(locking?2:1)&&destinations.some(d=>d.getAddress()===to&&d.getAmount()===paid));
  if(locking)check(destinations.some(d=>d.getAddress()===m.feeAddress&&d.getAmount()===service));
  const sealed=await protect(m,txid,tx.getMetadata());
  return {txid,sealed,amount:String(paid),fee:String(fee),to,serviceFee:String(service)};
}

async function deliver(wallet,m,metadata,daemons){
  const txid=m.txid;
  if(!(await outgoing(wallet)).some(tx=>tx.getHash()===txid)){
    let returned;
    try{returned=await wallet.relayTx(metadata)}
    catch{
      // A lost response never authorizes rebuilding or changing a transaction.
      check(m.server==="default");
      await evidence(daemons,txid,true);
      return {txid};
    }
    check(returned===txid);
  }
  return {txid};
}

export function createSettlement({DAEMONS,withWallet,cacheFor,feePreview}){
  return async function settlement(message){
    try{
      const m=structuredClone(message);
      const daemons=origins(DAEMONS), servers=daemons.map(uri=>new URL(uri).hostname);
      const {locking,relay,service}=await terms(m,feePreview,servers);
      if(m.op==="tip"){
        const {count:height}=await evidence(daemons);
        return {server:servers[0],height,firstHeight:height-10,verified:true};
      }
      if(m.op==="status")return (await evidence(daemons,m.txid)).status;
      // Reject a modified journal before doing any synchronization or relay.
      const metadata=relay?await protect(m,m.txid):undefined;
      const keys=locking?m.keys:{primary:m.address,view:m.viewKey,
        password:hex(crypto.getRandomValues(new Uint8Array(32))),
        ...(m.op==="find"?{}:{spend:m.spendKey})};
      const options={server:m.server,restoreHeight:locking?RESTORE:m.firstHeight};
      if(locking)options.cache=cacheFor(m.account,keys.password);
      return await withWallet(keys,options,async (wallet,monero,uri)=>{
        const host=new URL(uri);
        check(daemons.includes(host.origin)&&(m.server==="default"||host.hostname===m.server));
        const height=await wallet.getHeight();
        check(positive(height)&&height>options.restoreHeight&&await wallet.getPrimaryAddress()===keys.primary&&
          await wallet.isViewOnly()===(m.op==="find"));
        for(const target of [m.address,m.destination,m.feeAddress].filter(Boolean)){
          await monero.MoneroUtils.validateAddress(target,monero.MoneroNetworkType.MAINNET);
        }
        if(m.op==="find"){
          const lock=(await receipt(wallet,m,height))?.lock??null;
          const {count,status}=await evidence(daemons,lock?.txid);
          check(count===height);
          if(lock){
            check(status.inclusionVerified&&status.height===lock.height&&status.confirmations===lock.confirmations);
            Object.assign(lock,status,{address:m.address,observed:Math.floor(Date.now()/1000),
              source:"local-view-wallet-and-two-daemons",unambiguous:true});
          }
          return {height,lock};
        }
        if(relay)return deliver(wallet,m,metadata,daemons);
        return prepare(wallet,m,locking,service,height);
      });
    }catch{
      // Never forward library exceptions. They may include wallet parameters.
      return {error:"wallet"};
    }
  };
}
