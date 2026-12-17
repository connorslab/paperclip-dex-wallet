// This runs only in disposable browser profiles. Never return any wallet data.
async () => {
  let stage = "extension context";
  const check = v => { if (!v) throw Error(stage); };
  try {
    const api = globalThis.browser ?? chrome;
    check(api.runtime.id && !api.runtime.getManifest().permissions.includes("nativeMessaging"));
    check(typeof globalThis.paperclip?.dispatch === "function");
    stage = "market coverage";
    const {fillAmount,utxoProtocol} = await import("./peer.mjs");
    const {moneroFill} = await import("./monero-negotiation.mjs");
    const {evmOfferFill} = await import("./operator-capability.mjs");
    const {feePreview} = await import("./operator-fees.mjs");
    const amount = {XBT:4000000n,BTC:200000n,LTC:6000000n,XMR:5000000000n,ETH:2000000n,USDC:500000000n};
    const evm = c=>c==="ETH"||c==="USDC";
    let directions=0;
    for(const pay in amount)for(const get in amount){
      if(pay===get||evm(pay)&&evm(get))continue;
      stage = pay+" to "+get;
      const full=amount[get],payment=amount[pay],minimum=full/4n;
      const terms={pay,get,variable:true,flexible:false,lock:86400,
        send:String(payment),receive:String(full),minimum:String(minimum)};
      for(const requested of [minimum,full/2n,full]){
        const expected=payment*requested/full;
        let actual;
        if(pay==="XMR"||get==="XMR")actual=moneroFill(terms,String(requested)).send;
        else if(evm(pay)||evm(get))actual=evmOfferFill(terms,String(requested)).send;
        else {
          check(utxoProtocol(get,pay));
          actual=fillAmount(full,payment,minimum,true,requested);
        }
        check(BigInt(actual)===expected);
        const fee=feePreview(pay,String(actual));
        check(fee.address && fee.amount===(expected+48n)/49n);
      }
      for(const invalid of [minimum-1n,full+1n]){
        let rejected=false;
        try{fillAmount(full,payment,minimum,true,invalid)}catch{rejected=true}
        check(rejected);
      }
      directions++;
    }
    check(directions===28);
    stage = "wallet backup and unlock";
    const vault = await import("./vault.mjs");
    check(!await vault.storage());
    const raw = vault.generate(), pass = crypto.randomUUID().slice(0,12);
    for (const short of [pass.slice(0,11), " " + pass.slice(0,11) + " "]) {
      let rejected = false;
      try { await vault.seal(raw,short); } catch (e) { rejected = e.message === "Invalid input"; }
      check(rejected);
    }
    const words = vault.words(raw);
    check(words.length === 24 && vault.recover(words).every((v,i) => v === raw[i]));
    await vault.storage(await vault.seal(raw,pass));
    const reopened = await vault.open(await vault.storage(),pass);
    check(raw.every((v,i) => v === reopened[i]));
    const {addresses}=await import("./receive.mjs");
    const {hex,unhex,transaction}=await import("./transaction.mjs");
    const {fundingBytes}=await import("./swap-sign.mjs");
    const {sha256}=await import("./crypto-lib.js");
    const {validate}=await import("./browser-net/broadcast.mjs");
    const {planTransfer,signTransfer}=await import("./transfer.mjs");
    const scripts=await addresses(raw);
    const rejects=async fn=>{
      let failed=false;
      try{await fn()}catch{failed=true}
      check(failed);
    };
    for(const coin of ["BTC","LTC","XBT"]){
      stage=coin+" wallet transfers";
      const keys=scripts[coin],recipient=keys[0][4].address;
      const proofs=new Map();
      const rows=[keys[0][1],keys[1][0]].map(({script},i)=>{
        const previous=fundingBytes({version:2,locktime:0,
          inputs:[{txid:new Uint8Array(32).fill(22+i),vout:0,sequence:0xfffffffd,
            prevAmount:50000n,script:unhex(script)}],
          outputs:[{script:unhex(script),amount:40000n}]});
        const txid=transaction(previous).id;
        const root=hex(sha256(sha256(new Uint8Array([...new Uint8Array(32),...unhex(txid).reverse()]))).reverse());
        proofs.set(txid,{height:100,raw:hex(previous),pos:1,branch:["00".repeat(32)],root});
        return {txid,vout:0,height:95,script,amount:"40000"};
      });
      const snap={height:100,rate:1000,rows:[...rows,{...rows[0],vout:1,height:96},
        {...rows[0],vout:2,matures:101},{...rows[1],height:0,vout:4}]};
      const plan=n=>planTransfer(coin,keys,snap,recipient,n,1);
      for(const n of [25000n,60000n,"max"]){
        const p=plan(n),signed=await signTransfer(raw,p,proofs);
        const tx=transaction(unhex(signed.raw));
        check(await validate({coin,op:"broadcast",raw:signed.raw})===signed.txid);
        check(tx.inputs.length===(n===25000n?1:2));
        check(tx.outputs.length===(n==="max"?1:2));
        check(tx.outputs[0].amount===(n==="max"?80000n-178n:n));
        check(tx.outputs.reduce((t,o)=>t+o.amount,p.fee)===40000n*BigInt(tx.inputs.length));
        await rejects(()=>validate({coin,op:"swap-broadcast",txid:signed.txid,raw:signed.raw}));
      }
      await rejects(()=>plan(80000n));
      await rejects(()=>signTransfer(raw,plan("max"),new Map([[rows[0].txid,proofs.get(rows[0].txid)]])));
      await rejects(()=>planTransfer(coin,keys,{...snap,rows:[rows[0],rows[0]]},recipient,"max",0));
    }
    stage="Bitcoin public server fallback";
    const originalFetch=globalThis.fetch;
    try{
      const {defaults,walletServer}=await import("./browser-net/transport.mjs");
      const {genesis}=await import("./browser-net/headers.mjs");
      const id="00000000000000000001d82da6ecccf08e07afa383f9212b0e1b95cc72430c00";
      const header="00c0cd2f5020e5d6a59cf5acc8ab25e86ded4c3528c5216205ca01000000000000000000"+
        "317c696ea6df187e55b05be2146a5afffa3d3f7d9c23c8cec147d52d9f8b3e0ea6a6776a3d35021742202ecb";
      let posts=0,secondary=0,limited=false;
      globalThis.fetch=async(url,options)=>{
        const {hostname,pathname}=new URL(url),path=pathname.slice(5);
        const primary=hostname==="mempool.space";
        check(primary||hostname==="mempool.emzy.de");
        if(!primary)secondary++;
        if(options?.method==="POST"){posts++;return new Response("",{status:503})}
        if(path==="block-height/0")return new Response(genesis.BTC);
        if(path==="block-height/961640")return new Response(id);
        if(path==="block/"+id+"/header")return new Response(header);
        if(path==="blocks")return Response.json([{height:961640,id}]);
        if(path.endsWith("/utxo"))return primary&&limited?new Response("",{status:429}):Response.json([]);
        throw Error("Unexpected read");
      };
      const run=fn=>walletServer("BTC",defaults.BTC,fn);
      const read=async(net,send,fallback)=>{await net.unspent("00".repeat(32));return fallback};
      check(await run(read)===false&&secondary===0);
      await rejects(()=>run(()=>{throw Error("Unverified chain")}));
      await rejects(()=>run((net,send)=>send("mock")));
      check(posts===1&&secondary===0);
      limited=true;
      check(await run(read)===true&&secondary>0);
      check(await run(read)===true&&posts===1);
    }finally{globalThis.fetch=originalFetch}
    stage="compact input count";
    const walletScript=scripts.BTC[0][0].script;
    const many=Array.from({length:253},(_,vout)=>({vout,script:walletScript,txid:"11".repeat(32),amount:"5000",height:95}));
    const sweep=planTransfer("BTC",scripts.BTC,{height:100,rate:1000,rows:many},scripts.BTC[0][1].address,"max",0);
    check(sweep.inputs.length===253&&sweep.fee===17248n);
    const batch={walletTransfer:true,version:2,locktime:0,inputs:many.map(r=>({
      vout:r.vout,script:unhex(r.script),txid:unhex(r.txid),prevAmount:BigInt(r.amount),sequence:0xfffffffd
    })),outputs:[{script:unhex(sweep.script),amount:sweep.amount}]};
    check(transaction(fundingBytes(batch)).inputs.length===253);
    await rejects(()=>fundingBytes({...batch,walletTransfer:false}));
    stage = "managed Monero derivation";
    const {withMonero} = await import("./monero-keys.mjs");
    const {managed} = await import("./browser-xmr/client.mjs");
    const {create} = await import("./browser-xmr/engine.mjs");
    const {cacheFor} = await import("./browser-xmr/cache.mjs");
    const {default:monero} = await import("./browser-xmr/monero.mjs");
    await withMonero(reopened, async k => {
      const {keys} = await managed(raw,"default",k.account);
      stage = "Monero local signing wallet";
      const w = await create(keys);
      check(!await w.isViewOnly() && await w.getPrimaryAddress() === k.primary);
      stage = "Monero sweep review";
      const {transfer}=await import("./browser-xmr/wallet.mjs");
      const to=k.primary,txid="17".repeat(32),draft={to,amount:"max",account:k.account};
      const out={getDestinations:()=>[{getAddress:()=>to,getAmount:()=>9900n}],getAmount:()=>9900n,getAccountIndex:()=>0};
      const tx={getHash:()=>txid,getFee:()=>100n,getIsRelayed:()=>false,getRelay:()=>false,getOutgoingTransfer:()=>out};
      let relays=0;
      const mock={getUnlockedBalance:async()=>10000n,sweepUnlocked:async options=>{
        check(options.address===to&&options.relay===false&&options.accountIndex===0);
        return [tx];
      },relayTx:async t=>{check(t===tx);relays++;return txid}};
      const consent=async quote=>{
        check(quote.fee==="100"&&quote.amount==="9900"&&quote.to===to);
        return {type:"monero",op:"relay",account:k.account,txid};
      };
      await rejects(()=>transfer(mock,monero,draft,async()=>null));
      await rejects(()=>transfer({...mock,sweepUnlocked:()=>[tx,tx]},monero,draft,consent));
      check(relays===0);
      check((await transfer(mock,monero,draft,consent)).txid===txid&&relays===1);
      stage = "Monero subaddresses";
      for (let i=1; i<=100; ++i)
        check((await w.createSubaddress(0)).getAddress() === k.subaddress(i));
      stage = "encrypted Monero cache";
      const cache = cacheFor(k.account,keys.password);
      await cache.save(w);
      await w.close(false);
      const fresh = await create(keys);
      const restored = await cache.restore(fresh,monero);
      check(restored !== fresh && await restored.getAddress(0,100) === k.subaddress(100));
      await restored.close(false);
      stage = "Monero view-only wallet";
      const view = await create({...keys,spend:undefined});
      check(await view.isViewOnly());
      await view.close(false);
    });
    raw.fill(0);
    reopened.fill(0);
    stage = "BasicSwap Monero proof";
    const {proof} = await paperclip.dispatch({type:"prove-dleag",share:"100001".padStart(64,"0")});
    const {digest} = await paperclip.dispatch({type:"verify-dleag",proof});
    check(/^[0-9a-f]{64}$/.test(digest));
    stage = "local recovery storage";
    await (await import("./browser-core/backup.mjs")).checkStorage();
    return "passed";
  } catch (error) {
    return stage + " (" + error.name + ")";
  }
}
