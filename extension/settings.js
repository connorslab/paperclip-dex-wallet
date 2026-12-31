'use strict';
const $=id=>document.getElementById(id);
function normalize(value){
  const s=value.trim();
  return s.replace(/^(?:wss?:\/\/)?[^/]+/i,host=>host.toLowerCase());
}
const invalidEndpoint='Use wss:// for remote servers or ws://localhost:port on this computer. Use the WebSocket port.';
function clearSetup(){
  $('route-state').textContent='';
  $('route-checks').replaceChildren();
}
async function init(){
  const {wsURL,backupNames}=await import("./browser-net/transport.mjs");
  const actions=document.querySelector('.connection-actions');
  // A sticky footer can hide a tab stop that the browser considers visible.
  document.addEventListener("focusin",({target})=>{
    if(!actions.contains(target)&&target.matches(":focus-visible")&&
       target.getBoundingClientRect().bottom>actions.getBoundingClientRect().top-6){
      target.scrollIntoView({block:"nearest"});
    }
  });
  let revision=0;
  let savedRevision=0;
  const changed=()=>{
    revision++;
    clearSetup();
    $('status').classList.remove('saved');
    $('status').textContent='Unsaved changes';
  };
  function valid(value){
    try{wsURL(value);return true}catch{return false}
  }
  const {xmrConfig,xmrAccount}=await chrome.storage.local.get(['xmrConfig','xmrAccount']);
  const mode=$('xmr-mode'),test=$('xmr-test'),result=$('xmr-result');
  mode.value=xmrConfig?.mode??(xmrAccount?'linked':'default');
  // A user can switch back to a previous server before its first check settles.
  let xmrCheck=0;
  const show=()=>{
    xmrCheck++;
    $('xmr-description').textContent=mode.value==='linked'
      ? 'The previous external wallet is separate. Choose a server to switch to your built-in Monero account. Your external funds stay in the original wallet.'
      : (mode.value==='default'?'Monero.one → Seth for Privacy. Swaps check two nodes, with xmr.marritt.ca as backup. ':'Only '+mode.value+' will be contacted for sync. Choose the default for swaps. ')+
        'Nodes see your IP. Your keys stay on this device.';
    test.disabled=mode.value==='linked';
    result.textContent='';
  };
  show();
  mode.onchange=()=>{show();changed()};
  test.onclick=async()=>{
    const request=++xmrCheck,server=mode.value,focused=document.activeElement===test;
    test.disabled=true;
    result.textContent='Checking Monero…';
    try{
      const response=await globalThis.paperclip.dispatch({type:'monero',op:'test',server});
      if(request!==xmrCheck)return;
      result.textContent=response?.height?'Verified mainnet · '+response.server+' · Block '+response.height:'Could not verify a synced Monero daemon.';
    }catch{
      if(request===xmrCheck)result.textContent='Could not reach a synced node. Check the selected server and retry.';
    }finally{
      if(request===xmrCheck){
        test.disabled=mode.value==='linked';
        restoreCheckFocus(test,result,focused);
      }
    }
  };
  const {servers={},autoRefresh=true,autoXmr=false}=await chrome.storage.local.get(['servers','autoRefresh','autoXmr']);
  $('auto').checked=autoRefresh===true;
  $('auto-xmr').checked=autoXmr===true;
  $('auto-xmr').onchange=$('auto').onchange=changed;
  const reminders=$('swap-reminders');
  reminders.checked=(await chrome.storage.local.get('swapReminders')).swapReminders===true&&
    await chrome.permissions.contains({permissions:['notifications']});
  reminders.onchange=async()=>{
    if(reminders.checked){
      reminders.disabled=$('save').disabled=true;
      try{reminders.checked=await chrome.permissions.request({permissions:['notifications']})}
      catch{reminders.checked=false}
      finally{reminders.disabled=$('save').disabled=false}
      if(!reminders.checked){
        $('status').textContent='Notifications are off. You can still check Swap activity.';
        return;
      }
    }
    changed();
  };
  const summary=$('health-output'),copy=$('copy-health');
  $('preview-health').onclick=async()=>{
    const {healthSummary}=await import("./watch-health.mjs");
    const state=await chrome.storage.session.get(["lastSwapCheck","swapIndicator","swapUnlock"]);
    summary.textContent=healthSummary(chrome.runtime.getManifest().version,navigator.userAgent,state);
    summary.hidden=copy.hidden=false;
    copy.textContent='Copy summary';
    // The newly revealed controls can extend behind the sticky Save bar.
    if(copy.getBoundingClientRect().bottom>actions.getBoundingClientRect().top-8)
      copy.scrollIntoView({block:"end"});
  };
  copy.onclick=async()=>{
    try{await navigator.clipboard.writeText(summary.textContent);copy.textContent='Copied'}
    catch{copy.textContent='Select and copy the text above'}
  };
  for(const [coin,def] of Object.entries(defaults)){
    const make=tag=>document.createElement(tag);
    const card=make('section'),line=make('div'),label=make('label'),input=make('input'),button=make('button'),result=make('small');
    const icon=make('img');
    icon.src=coin+'.png';
    icon.alt='';
    label.title=({XBT:'Bitcoin Blake2b',BTC:'Bitcoin',LTC:'Litecoin'})[coin];
    label.append(icon,coin);
    label.htmlFor=input.id=coin;button.textContent='Test';
    button.setAttribute('aria-label','Test '+coin+' connection');
    result.id=coin+'-result';
    input.setAttribute('aria-describedby',result.id);
    input.setAttribute('aria-label',label.title+' ('+coin+') server');
    input.autocomplete='off';
    input.autocapitalize='none';
    const mode=make('select');
    mode.id=coin+'-mode';
    mode.setAttribute('aria-label',coin+' connection');
    const origin=coin==='LTC'?'LitecoinSpace / CIPIG':def.split(':')[0];
    mode.add(new Option('Public with fallback','default'));
    const backups=make('small');
    const names=backupNames(coin);
    if(names.length)backups.textContent='Backups · '+names.join(' → ');
    mode.add(new Option('Custom Electrum','custom'));
    if(servers[coin]==='rpc'){
      const previous=new Option('Previous node RPC','rpc');
      previous.disabled=true;
      mode.add(previous);
    }
    mode.value=servers[coin]==='rpc'?'rpc':servers[coin]&&servers[coin]!==def?'custom':'default';
    let custom=mode.value==='custom'?servers[coin]:'';
    input.spellcheck=false;
    input.placeholder='wss://your-server/path';
    let timer,probe=0;
    result.setAttribute('role','status');
    const resetTest=()=>{
      probe++;
      clearTimeout(timer);
      button.disabled=false;
      result.classList.remove("connected");
      result.textContent='';
      input.removeAttribute('aria-invalid');
    };
    const apply=()=>{
      resetTest();
      if(!input.readOnly&&input.value)custom=input.value;
      input.readOnly=mode.value!=='custom';
      input.value=mode.value==='rpc'?'rpc':mode.value==='default'?origin:custom;
      input.hidden=mode.value==='rpc';
      backups.hidden=mode.value!=='default'||!names.length;
      result.textContent=input.hidden?'Choose a server to replace this unsupported connection.':'';
    };
    apply();
    mode.onchange=()=>{apply();changed()};
    input.oninput=()=>{resetTest();changed()};
    const selected=()=>mode.value==='default'?def:normalize(input.value);
    button.onclick=async()=>{
      clearTimeout(timer);
      result.classList.remove("connected");
      const endpoint=selected();
      if(!valid(endpoint)||mode.value==='custom'&&endpoint===def){input.setAttribute('aria-invalid','true');result.textContent=invalidEndpoint;input.focus();return}
      const request=++probe,focused=document.activeElement===button;
      const current=()=>request===probe&&selected()===endpoint;
      button.disabled=true;result.textContent='Checking…';
      try{
        if(!await chrome.permissions.contains({permissions:['unlimitedStorage']}))throw Error();
        if(!current())return;
        const r=await globalThis.paperclip.dispatch({type:'wallet',op:'test',coin,endpoint});
        if(!current())return;
        if(Number.isInteger(r.retryAfter)&&r.retryAfter>0&&r.retryAfter<=45){
          const until=Date.now()+1000*r.retryAfter;
          const tick=()=>{
            const seconds=Math.ceil((until-Date.now())/1000);
            result.textContent=seconds>0?'Server rate limit. Retry in '+seconds+'s.':'Ready to test again.';
            if(seconds>0)timer=setTimeout(tick,1000);
          };
          tick();
        }else {
          result.classList.toggle("connected",!!r.height);
          const reason={
            socket:endpoint.startsWith("ws://")?"Couldn’t reach the local WebSocket. Check the listener and port.":"Couldn’t open a secure WebSocket. Check the URL, certificate and listener port.",
            protocol:"Electrum negotiation failed. Check the protocol and server version.",
            chain:"Couldn’t verify the "+coin+" chain. Check the network and header support.",
            headers:"Couldn’t verify the latest headers. Check server sync and connection.",
            methods:"Couldn’t check outputs, history or fees. Check your server’s index and fee estimates."
          };
          result.textContent=r.height?(r.provider||(r.protocol?"Electrum "+r.protocol:"Connected"))+" · Block "+r.height:
            reason[r.stage]??"Could not verify this connection.";
        }
      }catch{if(current())result.textContent='Could not verify this server. Check the address and try again.'}
      finally{
        if(request===probe){
          button.disabled=false;
          restoreCheckFocus(button,result,focused);
        }
      }
    };
    line.append(input,button);card.append(label,mode,line,backups,result);$('servers').append(card);
  }
  $('save').onclick=async()=>{
    $('status').classList.remove('saved');
    if(mode.value==='linked'){$('status').textContent='Choose a Monero server before saving.';mode.focus();return}
    const servers={};
    for(const c of Object.keys(defaults)){
      if($(c+'-mode').value==='rpc'){$('status').textContent='Choose a supported '+c+' server before saving.';$(c+'-mode').focus();return}
      const s=$(c+'-mode').value==='default'?defaults[c]:normalize($(c).value);
      if(!valid(s)||$(c+'-mode').value==='custom'&&s===defaults[c]){
        $('status').textContent='Check the '+c+' connection before saving.';
        $(c+'-result').textContent=invalidEndpoint;
        $(c).setAttribute('aria-invalid','true');
        $(c).focus();
        return;
      }
      servers[c]=s;
    }
    const autoRefresh=$('auto').checked,autoXmr=$('auto-xmr').checked;
    const xmrConfig={mode:mode.value},saving=revision;
    $('save').disabled=true;
    $('status').textContent='Saving…';
    try{
      if((autoRefresh||autoXmr) && !await chrome.permissions.contains({permissions:['unlimitedStorage']})){
        $('status').textContent='Wallet storage is unavailable. Check extension permissions.';
        return;
      }
      await chrome.storage.local.set({servers,autoRefresh,autoXmr,xmrConfig,swapReminders:reminders.checked});
      if(revision===saving){
        savedRevision=saving;
        clearSetup();
        $('status').classList.add('saved');
        $('status').textContent='Connections saved on this device.';
      }
    }catch{$('status').textContent='Couldn’t save connections. Check browser storage and retry.'}
    finally{$('save').disabled=false}
  };
  $('reset').onclick=()=>{mode.value='default';show();$('auto').checked=true;$('auto-xmr').checked=false;reminders.checked=false;for(const c of Object.keys(defaults)){const m=$(c+'-mode');m.value='default';m.onchange()}};
  setupCheck(()=>revision===savedRevision?revision:null);
}
init();

document.getElementById("back-wallet").onclick=()=>location.replace("popup.html");
document.getElementById("wallet-home").onclick=()=>location.replace("wallet.html");

function restoreCheckFocus(button,note,focused){
  if(focused&&document.activeElement===document.body)button.focus({preventScroll:true});
  if(document.activeElement===button&&note.textContent&&button.getBoundingClientRect().bottom>0){
    note.scrollIntoView({block:"nearest"});
  }
}

function setupCheck(savedRevision){
  const pair=document.querySelector("#check-route"),check=document.querySelector("#test-route");
  const note=document.querySelector("#route-state");
  const assets=["XBT","BTC","LTC","XMR","ETH","USDC"];
  const label=a=>a==="USDC"?"USDC (Arc)":a;
  assets.forEach((a,i)=>{
    for(const b of assets.slice(i+1)){
      if(a==="ETH"&&b==="USDC")continue;
      pair.add(new Option(label(a)+" ↔ "+label(b),a+"-"+b));
    }
  });
  const report=(message,state="")=>{
    note.dataset.state=state;
    note.textContent=message;
  };
  const route=Array.from(pair.options).find(({value})=>
    location.hash==="#check-"+value||location.hash==="#check-"+value.split("-").reverse().join("-"));
  if(route){
    pair.value=route.value;
    pair.closest("details").open=true;
    report("Check this pair, then reopen the offer on the DEX.");
  }
  pair.onchange=clearSetup;
  check.disabled=false;
  check.onclick=async()=>{
    clearSetup();
    const current=savedRevision();
    if(current===null)return report("Save changes before checking this pair.","retry");
    const [pay,get]=pair.value.split("-");
    const focused=document.activeElement===check;
    check.disabled=pair.disabled=true;
    check.setAttribute("aria-busy","true");
    check.textContent="Checking…";
    report("Checking "+label(pay)+" and "+label(get)+"…");
    const coins=[pay,get].filter(c=>Object.hasOwn(defaults,c));
    const steps=new Map();
    const labels={waiting:"Waiting",checking:"Checking…",passed:"Passed",failed:"Failed",skipped:"Skipped",timeout:"Timed out"};
    let finished=false;
    const progress=(key,state)=>{
      const badge=steps.get(key);
      if(!badge||finished||savedRevision()!==current)return;
      badge.dataset.state=state;
      badge.textContent=labels[state];
    };
    const add=(key,name)=>{
      const li=document.createElement("li"),badge=document.createElement("strong");
      li.append(name,badge);
      $("route-checks").append(li);
      steps.set(key,badge);
      progress(key,"waiting");
    };
    for(const c of coins)add(c,c+" wallet server");
    add("backup","Local backup storage");
    if([pay,get].includes("XMR"))add("monero","Monero nodes");
    if(get==="ETH"||get==="USDC")add(get,get==="ETH"?"Ethereum RPCs":"Arc RPCs");
    if(coins.includes("BTC")||coins.includes("XBT"))add("tips","BTC / XBT verification");
    if(coins.includes("LTC"))add("litecoin","LTC verification");
    const run=async()=>{
      const {servers={}}=await chrome.storage.local.get("servers");
      const dispatch=globalThis.paperclip.dispatch;
      const [result,...checks]=await Promise.all([
        dispatch({type:"wallet-readiness",pay,get},progress),
        ...coins.map(async coin=>{
          progress(coin,"checking");
          const probe=await dispatch({type:"wallet",op:"test",coin,endpoint:servers[coin]??defaults[coin]}).catch(()=>null);
          const ok=Number.isSafeInteger(probe?.height)&&probe.height>0&&!probe.error;
          progress(coin,ok?"passed":"failed");
          return ok;
        })
      ]);
      if(!result?.ready)return result;
      const failed=coins.filter((coin,i)=>!checks[i]);
      return failed.length?{reason:"server",failed}:result;
    };
    let timer,timedOut=false;
    try{
      const timeout=[pay,get].includes("XMR")?90000:30000;
      const result=await Promise.race([run(),new Promise(resolve=>{
        timer=setTimeout(()=>resolve({reason:"timeout"}),timeout);
      })]);
      if(savedRevision()!==current)return;
      timedOut=result?.reason==="timeout";
      if(result?.ready===true)return report("Checks passed for "+label(pay)+" ↔ "+label(get)+". The wallet checks again before signing.","ok");
      if(result?.reason==="server")return report("Check the saved "+result.failed.join(" and ")+" connection below, then retry.","retry");
      const messages={
        nodes:"Couldn’t verify the settlement networks. Retry in a moment.",
        xmr:"Choose Public RPC with fallback for Monero, then save and retry.",
        "xmr-nodes":"Couldn’t confirm the Monero height with two synced nodes. Test Monero below and retry.",
        backup:"Couldn’t write to backup storage. Check browser storage and permissions.",
        timeout:"Network checks timed out. Try again."
      };
      report(messages[result?.reason]??"Check unavailable. Reopen Connections and retry.","retry");
    }catch{
      if(savedRevision()===current)report("Check unavailable. Reopen Connections and retry.","retry");
    }finally{
      for(const [key,badge] of steps){
        if(badge.dataset.state==="waiting")progress(key,"skipped");
        if(badge.dataset.state==="checking")progress(key,timedOut?"timeout":"failed");
      }
      finished=true;
      clearTimeout(timer);
      check.removeAttribute("aria-busy");
      check.disabled=pair.disabled=false;
      check.textContent="Check setup";
      restoreCheckFocus(check,note,focused);
    }
  };
}
