// This runs only in disposable browser profiles. Never return any wallet data.
async () => {
  let stage = "extension context";
  const check = v => { if (!v) throw Error(stage); };
  try {
    const api = globalThis.browser ?? chrome;
    check(api.runtime.id && !api.runtime.getManifest().permissions.includes("nativeMessaging"));
    check(typeof globalThis.paperclip?.dispatch === "function");
    {
      const {panel}=await import("./operator-panel.mjs");
      const controls=await import("./controls.mjs");
      const coins=["XBT","BTC","LTC"];
      for(const pay of coins)for(const asset of coins){
        if(pay===asset)continue;
        stage="draft review "+pay+" to "+asset;
        const row={offer:"aa".repeat(28),bid:"bb".repeat(28),event:"cc".repeat(32),
          revision:1,stage:"draft",route:"nostr-peer",approvals:true,
          expires:Math.floor(Date.now()/1000)+600,pay,asset,send:"23414950",
          receive:"85063",destination:"dd".repeat(20)};
        const slot=document.createElement("section");
        panel(slot,{},null,()=>true,controls,{row,leave:()=>{},review:false});
        const costs=Array.from(slot.querySelectorAll(".approval-line b"),b=>b.textContent);
        check(costs.includes("0.00477857 "+pay) && costs.includes("0.23892807 "+pay));
        check(Array.from(slot.querySelectorAll("button:enabled")).some(b=>b.textContent==="Review total"));
      }
    }
    stage = "wallet setup help";
    {
      const help=document.querySelector("#setup details.wallet-help");
      check(help && !help.open && help.querySelector("summary"));
      help.open=true;
      check(help.innerText.includes("256 bits"));
      help.open=false;
    }
    stage = "wallet tab and word entry";
    {
      const restore = document.getElementById("restore-wallet");
      check(restore && !document.getElementById("settings").hidden);
      const {phraseFields}=await import("./phrase-fields.mjs");
      const status=document.getElementById("status");
      const entry=phraseFields(12,status);
      document.querySelector("#setup").append(entry.toolbar,entry.grid);
      const [first,second,third]=entry.fields;
      check(entry.fields.length===12 && first.type==="text");
      const type=(field,text,kind="insertText")=>{
        field.focus();
        field.value=text;
        field.dispatchEvent(new InputEvent("input",{inputType:kind}));
      };
      const key=(field,key)=>field.dispatchEvent(new KeyboardEvent("keydown",{key,cancelable:true}));
      type(first,"act");
      check(document.activeElement===first && first.getAttribute("aria-expanded")==="true");
      type(first,"action");
      check(document.activeElement===second && first.value==="action");
      type(second,"act");
      key(second," ");
      check(document.activeElement===third && second.value==="act");
      type(third,"aba");
      key(third,"ArrowDown");
      key(third,"Enter");
      check(third.value==="abandon" && document.activeElement===entry.fields[3]);
      type(third,"abandon","deleteContentBackward");
      check(document.activeElement===third);
      type(third,"zo");
      key(third,"Escape");
      check(first.getAttribute("aria-expanded")==="false" && !entry.grid.querySelector("[role=option]"));
      check(!third.dispatchEvent(new Event("paste",{cancelable:true})));
      entry.toolbar.querySelector("button").click();
      check(first.type==="password");
      entry.toolbar.querySelector("button").click();
      check(first.type==="text");
      entry.hide();
      check(first.type==="password");
      entry.resize(24);
      check(first.value==="action" && entry.fields.length===24);
      entry.resize(12);
      entry.grid.remove();
      entry.toolbar.remove();
    }

    stage = "wallet send amounts";
    {
      const {sendMax}=await import("./send-max.mjs");
      const {el}=await import("./controls.mjs");
      const label=el("label","Amount"),qty=el("input");
      label.append(qty);
      // Match the wallet's button handler, which supplies the clicked button.
      const max=sendMax(qty,(text,action)=>{
        const button=el("button",text);
        button.onclick=()=>action(button);
        return button;
      },el,()=>{});
      for(const value of [".012","-.1","1e3","1.2.3","0.012"]){
        qty.value=value;
        qty.dispatchEvent(new Event("input"));
        check(qty.value===(value===".012"?"0.012":value));
      }
      await max.onclick();
      check(qty.readOnly && !qty.value);
      await max.onclick();
      check(!qty.readOnly && qty.value==="0.012");
    }
    stage = "pending, reserved and immature balances";
    {
      const {overview,availableBalance}=await import("./portfolio.mjs");
      const BTC=await availableBalance("BTC",{height:500,amount:"1234567",rows:[
        {txid:"ab".repeat(32),vout:1,height:203,amount:"10000"}]},
        {get:async([key])=>({[key]:true})});
      const view=overview({BTC,XBT:{amount:"0",pending:"500",immature:"200000"}});
      document.body.append(view);
      const text=view.innerText;
      check(["0.01224567","Reserved for send","0.0001 BTC","Pending","Immature"].every(s=>text.includes(s)));
      check(!/�|□|Ã|Â|undefined|NaN/.test(text));
      view.remove();
    }
    stage = "market coverage";
    const {fillAmount,utxoProtocol} = await import("./peer.mjs");
    const {moneroFill} = await import("./monero-negotiation.mjs");
    const {minimumLock,lockReason}=await import("./lock-policy.mjs");
    const {canApprove}=await import("./operator-peer.mjs");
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
      const evmPair=evm(pay)||evm(get);
      const arc=[pay,get].includes("USDC");
      const min=!evmPair||arc&&[pay,get].some(c=>["LTC","XMR"].includes(c))?14400:21600;
      const valid={...terms,unit:2,lock:min,kind:7,protocol:2};
      const short={...valid,lock:min-1};
      check(minimumLock(terms)===min&&!lockReason(valid)&&lockReason(short).includes("at least"));
      check(lockReason({...valid,lock:345601})&&lockReason({...valid,unit:1}));
      if(!evmPair&&![pay,get].includes("XMR")){
        const allowed=o=>canApprove({verifiedOffer:true,stage:"draft",offer:"test",
          approved:{...o,offer:"test",network:"main",kind:5,protocol:utxoProtocol(get,pay),maker:"maker",depth:6},
          messages:[{bound:true,id:"test",signer:"maker"}]});
        check(allowed(valid)&&!allowed(short));
      }
      if(evmPair&&![pay,get].includes("XMR")){
        check(evmOfferFill(valid)&&!evmOfferFill(short));
        const address="0x"+"12".repeat(20);
        const allowed=o=>canApprove({verifiedOffer:true,stage:"draft",offer:"test",
          approved:{...o,offer:"test",network:"main",maker:"maker",depth:6,destination:address},
          settlementAccount:{address,chain:arc?5042:1,external:"0x"+"34".repeat(20),index:0},
          messages:[{bound:true,id:"test",signer:"maker"}]});
        check(allowed(valid)&&!allowed(short));
      }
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
    check(words.length === 12 && vault.recover(words).every((v,i) => v === raw[i]));
    const draft=await vault.seal(raw,pass);
    const attempt=await Promise.allSettled([vault.setupRecord("begin",draft),vault.setupRecord("begin",draft)]);
    check(attempt.filter(r=>r.status==="fulfilled").length===1&&!await vault.storage());
    check((await vault.open(await vault.setupRecord(),pass)).every((v,i)=>v===raw[i]));
    const other=await vault.seal(vault.generate(),pass);
    for(const conflict of [()=>vault.storage(other),()=>vault.setupRecord("finish",other),
                           ()=>vault.setupRecord("discard",other)]){
      let refused=false;
      try{await conflict()}catch{refused=true}
      check(refused&&!await vault.storage());
    }
    await vault.setupRecord("discard",draft);
    check(!await vault.setupRecord());
    await vault.setupRecord("begin",draft);
    await vault.setupRecord("finish",draft);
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
    stage="change wallet password";
    const original=await vault.storage(), replacement=crypto.randomUUID();
    const {operatorSession:journal}=await import("./recovery.mjs");
    const offer="ac".repeat(28);
    await journal(raw,offer,{offer,network:"main-v1-2",revision:0,stage:"draft"});
    await vault.remember(original,raw,()=>true);
    const rotate=(old,pw,live=()=>true)=>vault.changePassword(original,old,pw,live);
    await rejects(()=>rotate("incorrect",replacement));
    await rejects(()=>rotate(pass,pass));
    await rejects(()=>rotate(pass,"short"));
    await rejects(()=>rotate(pass,replacement,()=>false));
    stage="active settlement guard";
    await chrome.storage.session.set({swapHold:{until:Date.now()+60000}});
    await rejects(()=>rotate(pass,replacement));
    await chrome.storage.session.remove("swapHold");
    stage="running Monero scan guard";
    await chrome.storage.session.set({xmrSync:{at:Date.now()-180000,progress:"scan"}});
    await rejects(()=>rotate(pass,replacement));
    await chrome.storage.session.remove("xmrSync");
    stage="password rotation and relock";
    check(await vault.unlocked(original));
    await rotate(pass,replacement);
    const rotated=await vault.storage();
    await rejects(()=>vault.open(rotated,pass));
    await rejects(()=>vault.remember(original,raw,()=>true));
    check(!await vault.unlocked(rotated));
    const same=await vault.open(rotated,replacement);
    check(vault.layout(same)===vault.layout(raw)&&same.every((x,i)=>x===raw[i]));
    check((await journal(same,offer)).revision===1);
    stage="dashboard display cache";
    const {dashboardBalances}=await import("./portfolio.mjs");
    const originalApi=globalThis.paperclip;
    const requests=[], scanId=crypto.randomUUID(), endpoints={BTC:"a",XBT:"b",LTC:"c"};
    const keys=Object.fromEntries(Object.keys(endpoints).map(c=>[c,[[],[]]]));
    const read=mode=>dashboardBalances({keys,scripts:keys},endpoints,scanId,mode);
    const calls=expected=>{
      const received=requests.splice(0).sort().join();
      stage="cache requests "+(received||"none")+" expected "+(expected||"none");
      check(received===expected);
    };
    try{
      globalThis.paperclip={dispatch:async msg=>{
        requests.push(msg.coin??msg.type);
        if(msg.type==="prices")return {ok:true,rates:{BTC:10}};
        return {amount:"1",pending:msg.coin==="XBT"?"1":"0",immature:"0"};
      }};
      await vault.remember(rotated,same,()=>true,{id:Array.from(rotated.salt).join("."),scanId});
      same.fill(0);
      await Promise.all([read("auto"),read("auto")]);
      calls("BTC,LTC,XBT,prices");
      await read("restore");
      calls("");
      const {walletPortfolio:cache}=await api.storage.session.get("walletPortfolio");
      for(const c of Object.keys(endpoints))cache.checkedAt[c]-=35000;
      await api.storage.session.set({walletPortfolio:cache});
      await read("auto");
      calls("XBT");
      endpoints.BTC="another";
      await read("auto");
      calls("BTC,LTC,XBT");
      await read("manual");
      calls("BTC,LTC,XBT");
    }finally{
      globalThis.paperclip=originalApi;
      await vault.lockWallet();
    }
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
      const {withdrawalRate}=await import("./withdrawal-fee.mjs");
      const policy={rate:4900,floor:1200};
      const manual={...snap,rate:withdrawalRate(coin,policy,"2.125")};
      for(const qty of ["max",25000n]){
        const p=planTransfer(coin,keys,manual,recipient,qty,1);
        const signed=await signTransfer(raw,p,proofs);
        const tx=transaction(unhex(signed.raw));
        check(signed.vbytes<=p.vbytes&&p.vbytes-signed.vbytes<=1);
        check(p.fee===(qty==="max"?379n:300n)&&p.addedFee===0n);
        check(tx.outputs[0].amount===(qty==="max"?79621n:qty));
        check(await validate({coin,op:"broadcast",raw:signed.raw})===signed.txid);
      }
      await rejects(()=>plan(80000n));
      await rejects(()=>signTransfer(raw,plan("max"),new Map([[rows[0].txid,proofs.get(rows[0].txid)]])));
      await rejects(()=>planTransfer(coin,keys,{...snap,rows:[rows[0],rows[0]]},recipient,"max",0));
    }
    stage="Public Electrum and direct private servers";
    const originalFetch=globalThis.fetch, Socket=globalThis.WebSocket, now=Date.now;
    try{
      const {defaults,walletServer,wsURL}=await import("./browser-net/transport.mjs");
      const {genesis,decode}=await import("./browser-net/headers.mjs");
      const header="00c0cd2f5020e5d6a59cf5acc8ab25e86ded4c3528c5216205ca01000000000000000000"+
        "317c696ea6df187e55b05be2146a5afffa3d3f7d9c23c8cec147d52d9f8b3e0ea6a6776a3d35021742202ecb";
      const xHeader="000000a0657e02138733654183a2c7320d85ca9d743fe139c4bb01000000000000000000"+
        "c137a8515a0f6b3aaf6049cc7611787c022ad523d51094be0a0363d0dc0bc7684dca936a4f8d001a5671798c84daeb49"+
        "4dca936a00000000b1ccf00d0300000000000000000000001e0300000000000000000000000000000000000068ac0e"+
        "000000000000000000000000000000000000000000000000000000000000000000";
      const fixtureTime=(await decode("BTC",961640,header)).time;
      Date.now=()=>fixtureTime*1000;
      let selected=header, negotiated="1.4", chunk, scriptRequests=0;
      const urls=[];
      let posts=0,http=0;
      globalThis.fetch=async()=>{http++;throw Error()};
      globalThis.WebSocket=class {
        constructor(url){
          urls.push(url);
          this.readyState=1;
          queueMicrotask(()=>this.onopen());
        }
        close(){this.readyState=3}
        send(text){
          const {id,method,params}=JSON.parse(text);
          if(method==="blockchain.transaction.broadcast"){posts++;queueMicrotask(()=>this.onclose());return}
          if(method.startsWith("blockchain.scripthash."))scriptRequests++;
          if(method==="server.version"&&negotiated==="1.6")check(params[1].join()==="1.4,1.8");
          const result={
            "server.version":["Server",negotiated],"server.features":{genesis_hash:genesis.BTC},
            "blockchain.block.header":selected,"blockchain.headers.subscribe":{height:961640,hex:selected},
            "blockchain.block.headers":chunk,
            "blockchain.scripthash.listunspent":[]
          }[method];
          queueMicrotask(()=>this.onmessage({data:JSON.stringify({id,result})}));
        }
      };
      const read=net=>net.unspent("00".repeat(32));
      await walletServer("BTC",defaults.BTC,read);
      check(urls[0]==="wss://dex.paperclip-xbt.xyz/electrum/btc");
      const privateURL="wss://node.example:8443/Electrum/Btc";
      await walletServer("BTC",privateURL,read);
      check(urls[1]===privateURL&&wsURL("node.example:8443:s")==="wss://node.example:8443/");
      await rejects(()=>walletServer("XBT",defaults.XBT,read)); // wrong protocol
      check(urls[2]==="wss://dex.paperclip-xbt.xyz/electrum/xbt");
      await rejects(()=>walletServer("BTC",privateURL,(net,send)=>send("mock")));
      check(urls.length===4&&urls[3]===privateURL&&posts===1&&http===0);
      await rejects(()=>walletServer("XBT",privateURL,read)); // BTC genesis matches, fork does not
      check(scriptRequests===2);
      selected=xHeader;
      const batch=net=>net.batch(961640,1);
      for(negotiated of ["1.6","1.7","1.8"]){
        chunk=negotiated==="1.8"?{hex:xHeader,count:1}:{headers:[xHeader],count:1};
        check((await walletServer("XBT",privateURL,batch))[0]===xHeader);
      }
      chunk={headers:[header],count:1};
      await rejects(()=>walletServer("XBT",privateURL,batch));
      chunk={headers:[xHeader],count:2};
      await rejects(()=>walletServer("XBT",privateURL,batch));
      check(scriptRequests===2&&http===0);
      check(wsURL("ws://localhost:50003")==="ws://localhost:50003/");
      check(wsURL("ws://127.0.0.1:50003/Btc")==="ws://127.0.0.1:50003/Btc");
      for(const url of ["ws://node.example","wss://user@node.example","wss://host/../path","wss://host:65536",
        "ws://localhost","ws://localhost:0","ws://localhost:65536","ws://localhost:50003/../x",
        "ws://localhost.example:123","ws://localhost:123@other.test","ws://127.1:123","ws://localhost.:123",
        "ws://127.0.0.1:123/?secret","ws://192.168.1.1:50003","ws://[::]:123","ws://0.0.0.0:123"])
        await rejects(async()=>wsURL(url));
    }finally{globalThis.fetch=originalFetch;globalThis.WebSocket=Socket;Date.now=now}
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
    await new Promise((resolve,reject)=>{
      const script=document.createElement("script");
      script.src="./browser-xmr/monero.js";
      script.onload=resolve;
      script.onerror=reject;
      document.head.append(script);
    });
    const {create,sameCheckpoint} = await import("./browser-xmr/engine.mjs");
    const {cacheFor} = await import("./browser-xmr/cache.mjs");
    const monero = globalThis.PaperclipMonero;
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
      for(const priority of [0,1,2,3]){
        const checkQuote=async q=>{check(q.priority===priority);return consent(q)};
        const checkTx=opts=>{check(opts.priority===priority&&opts.relay===false);return tx};
        const wallet={...mock,createTx:checkTx,sweepUnlocked:opts=>[checkTx(opts)]};
        await transfer(wallet,monero,{...draft,amount:"9900",priority},checkQuote);
        await transfer(wallet,monero,{...draft,priority},checkQuote);
      }
      for(const priority of [-1,"2",1.2,4])await rejects(()=>transfer(mock,monero,{...draft,priority},consent));
      check(relays===9);
      stage = "Monero subaddresses";
      for (let i=1; i<=100; ++i)
        check((await w.createSubaddress(0)).getAddress() === k.subaddress(i));
      stage = "encrypted Monero cache";
      const cache = cacheFor(k.account,keys.password);
      await cache.save(w);
      const revision=cache.revision;
      check(!!revision);
      await w.close(false);
      const fresh = await create(keys);
      const restored = await cache.restore(fresh,monero);
      check(restored !== fresh && await restored.getAddress(0,100) === k.subaddress(100));
      stage = "Monero automatic sync checkpoint";
      const head={height:3900000,hash:"ab".repeat(32)};
      const stamp={...head,server:"primary",revision,through:100,at:1000};
      const matches=(prior,now=121000)=>sameCheckpoint(prior,head,"primary",cache.revision,head.height,100,now);
      check(matches(stamp)&&!matches(undefined)&&!matches(stamp,301000)&&!matches(stamp,999));
      for(const update of [{hash:"cd".repeat(32)},{height:3899999},{through:101},{server:"fallback"}])
        check(!matches({...stamp,...update}));
      check(!sameCheckpoint(stamp,head,"primary",revision,3899999,100,121000));
      check(!sameCheckpoint(stamp,{...head,hash:null},"primary",revision,head.height,100,121000));
      await cache.save(restored);
      check(cache.revision!==revision&&!matches(stamp));
      await restored.close(false);
      stage = "Monero view-only wallet";
      const view = await create({...keys,spend:undefined});
      check(await view.isViewOnly());
      await view.close(false);
    });
    stage = "additional wallets and setup isolation";
    {
      const {settlementAddress}=await import("./operator-evm-account.mjs");
      const {withMonero}=await import("./monero-keys.mjs");
      const {operatorOffers,exportJournal,verifyOperatorBackup}=await import("./recovery.mjs");
      const same = await vault.open(rotated,replacement);
      const compare=async seed=>JSON.stringify([
        await vault.watch(seed),await withMonero(seed,k=>k.primary),
        await settlementAddress(seed,1,0),await settlementAddress(seed,5042,0)
      ]);
      check(await compare(vault.recover(words))===await compare(same));
      await vault.remember(rotated,same,()=>true);
      await vault.prepareAddition(rotated);
      await vault.renameWallet(rotated,"Everyday");
      const otherPass=crypto.randomUUID(),long=vault.generate(24);
      check(vault.words(long).length===24);
      const saved=await vault.sealAdditional(long,otherPass,2);
      saved.nickname="Savings";
      await vault.setupRecord("begin",saved);
      check((await vault.open(await vault.setupRecord(),otherPass)).every((n,i)=>n===long[i]));
      await rejects(()=>vault.setupRecord("finish",rotated));
      await vault.setupRecord("finish",saved,await vault.fingerprint(long));
      check(!await vault.setupRecord() && (await vault.walletList()).wallets.length===2);
      const duplicate=await vault.sealAdditional(same,otherPass,2);
      const originalFp=await vault.fingerprint(same);
      await rejects(()=>vault.addRestoredWallet(duplicate,originalFp));
      await rejects(()=>vault.renameWallet(rotated,"SAVINGS"));
      const before=(await vault.walletList()).active;
      stage="switch safety checks";
      for(const marker of [{pending:{expires:Date.now()+60000}},{swapIndicator:{active:1}},
        {swapHold:{until:Date.now()+60000}},{depositBids:{x:{until:Date.now()+60000}}},
        {lockGrants:{x:{until:Date.now()+60000}}},{xmrSync:{at:Date.now()}}]){
        await chrome.storage.session.set(marker);
        await rejects(()=>vault.switchWallet(rotated,saved.slot));
        await chrome.storage.session.remove(Object.keys(marker));
        check(await vault.unlocked(rotated));
      }
      await chrome.storage.local.set({swapAttention:true});
      await rejects(()=>vault.switchWallet(rotated,saved.slot));
      await chrome.storage.local.set({swapAttention:false});
      check((await vault.walletList()).active===before);
      // The synthetic grants above wake the background watcher. Wait for its
      // check to finish and verify switching is blocked while it owns the lock.
      stage="switch during a swap check";
      await navigator.locks.request("paperclip-swap-watch",async()=>{
        await rejects(()=>vault.switchWallet(rotated,saved.slot));
        check(await vault.unlocked(rotated));
      });
      stage="switch to additional wallet";
      await vault.switchWallet(rotated,saved.slot);
      check(!await vault.unlocked(rotated) && !await vault.unlocked(saved));
      await rejects(()=>vault.sessionRaw(rotated));
      await rejects(()=>vault.remember(rotated,same,()=>true));
      await rejects(()=>vault.open({...saved,slot:undefined},otherPass));
      const otherRecord=await vault.storage();
      stage="additional wallet key isolation";
      check(otherRecord.slot===saved.slot);
      await rejects(()=>vault.open(otherRecord,replacement));
      const raw2=await vault.open(otherRecord,otherPass);
      check(await compare(raw2)===await compare(vault.recover(vault.words(long))));
      check(await compare(raw2)!==await compare(same));
      stage="additional wallet session";
      await vault.remember(otherRecord,raw2,()=>true);
      const session2=await vault.sessionRaw(otherRecord);
      check(vault.backupKey(session2)!==vault.backupKey(same) && (await operatorOffers(session2)).length===0);
      stage="additional wallet journal";
      await journal(session2,offer,{offer,network:"main-v1-2",revision:0,stage:"draft",test:true});
      check((await journal(raw2,offer)).test && !(await journal(same,offer)).test);
      const file2=await exportJournal(raw2,true);
      const state2=await journal(raw2,offer);
      await verifyOperatorBackup(session2,file2,state2);
      await rejects(()=>verifyOperatorBackup(same,file2,state2));
      stage="swap history across batches";
      const {readOperators}=await import("./recovery.mjs");
      const ids=Array.from({length:9},(_,i)=>String(i+1).repeat(56));
      for(const id of ids)await journal(session2,id,{offer:id,network:"main-v1-2",revision:0,stage:"draft"});
      const stored=await operatorOffers(session2);
      check([...stored].sort().join() === [...ids,offer].join());
      const project=s=>{
        if(s.offer===ids[2])throw Error("Unreadable swap");
        return s.offer;
      };
      await rejects(()=>readOperators(session2,project));
      let missing=0;
      const available=await readOperators(session2,project,()=>missing++);
      check(missing===1 && available.join() === stored.filter(id=>id!==ids[2]).join());
      stage="additional wallet password change";
      const fresh=crypto.randomUUID();
      await vault.changePassword(otherRecord,otherPass,fresh,()=>true);
      const changed=await vault.storage();
      check(changed.slot===saved.slot && (await journal(await vault.open(changed,fresh),offer)).test);
      stage="switch back to original wallet";
      await vault.switchWallet(changed,"root");
      check(!await vault.unlocked(changed) && (await vault.walletList()).active==="root");
      check((await vault.open(await vault.storage(),replacement)).every((n,i)=>n===same[i]));
      await rejects(()=>vault.switchWallet(changed,saved.slot));
      for(const v of [same,long,raw2,session2])v.fill(0);
    }

    raw.fill(0);
    reopened.fill(0);
    stage = "BasicSwap Monero proof";
    const {proof} = await paperclip.dispatch({type:"prove-dleag",share:"100001".padStart(64,"0")});
    const {digest} = await paperclip.dispatch({type:"verify-dleag",proof});
    check(/^[0-9a-f]{64}$/.test(digest));
    stage = "local recovery storage";
    const copies=await import("./browser-core/backup.mjs");
    await copies.checkStorage();
    const group="ab".repeat(16),copy=new Uint8Array(70);
    const sum=async b=>hex(new Uint8Array(await crypto.subtle.digest("SHA-256",b)));
    await copies.saveSnapshot(copy,group,await sum(copy));
    copy[0]=1;
    await new Promise(resolve=>setTimeout(resolve,10));
    await copies.saveSnapshot(copy,group,await sum(copy));
    const verified=await copies.latestSnapshot(group,async f=>new Uint8Array(await f.arrayBuffer())[0]===0);
    check(new Uint8Array(await verified.arrayBuffer())[0]===0);
    let failed=false;
    try{await copies.latestSnapshot(group,async()=>false)}catch{failed=true}
    check(failed);

    // Calling remember() directly bypasses the release-specific UI switch.
    // Prove the packaged button creates a usable session for the original
    // wallet, including after switching back and changing its password.
    stage="unlock through the wallet screen";
    const waitFor=async selector=>{
      for(let i=0;i<200;i++){
        const node=document.querySelector(selector);
        if(node)return node;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      throw Error(stage);
    };
    globalThis.paperclip={dispatch:async()=>{throw Error("Offline test")}};
    try{
      document.querySelector("#wallet-home").click();
      (await waitFor('main[data-screen="locked"] #pass')).value=replacement;
      document.querySelector("main .actions .primary").click();
      await waitFor('main[data-screen="unlocked"] .wallet-dock');
      check(await vault.unlocked(rotated) && await vault.canSend(rotated));
      const key=await vault.sessionRaw(rotated);
      try{check((await journal(key,offer)).offer===offer)}finally{key.fill(0)}
      document.querySelector("#lock-now").click();
      await waitFor('main[data-screen="locked"] #pass');
      check(!await vault.unlocked(rotated));
    }finally{globalThis.paperclip=originalApi}
    return "passed";
  } catch (error) {
    return stage + " (" + error.name + ")";
  }
}
