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
