'use strict';
const $=id=>document.getElementById(id);
function normalize(value){
  const s=value.trim();
  return s.replace(/^(?:wss:\/\/)?[^/]+/i,host=>host.toLowerCase());
}
async function init(){
  const {wsURL}=await import("./browser-net/transport.mjs");
  let revision=0;
  const changed=()=>{revision++;$('status').classList.remove('saved');$('status').textContent='Unsaved changes'};
  function valid(value){
    try{wsURL(value);return true}catch{return false}
  }
  const {xmrConfig,xmrAccount}=await chrome.storage.local.get(['xmrConfig','xmrAccount']);
  const mode=$('xmr-mode'),test=$('xmr-test'),result=$('xmr-result');
  mode.value=xmrConfig?.mode??(xmrAccount?'linked':'default');
  const show=()=>{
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
    const server=mode.value;
    test.disabled=true;
    result.textContent='Checking Monero…';
    try{
      const response=await globalThis.paperclip.dispatch({type:'monero',op:'test',server});
      if(mode.value!==server)return;
      result.textContent=response?.height?'Verified mainnet · '+response.server+' · Block '+response.height:'Could not verify a synced Monero daemon.';
    }catch{if(mode.value===server)result.textContent='Could not reach a synced node. Check the selected server and retry.'}
    finally{test.disabled=mode.value==='linked'}
  };
  const {servers={},autoRefresh=true,autoXmr=false}=await chrome.storage.local.get(['servers','autoRefresh','autoXmr']);
  $('auto').checked=autoRefresh===true;
  $('auto-xmr').checked=autoXmr===true;
  $('auto-xmr').onchange=$('auto').onchange=changed;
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
    const origin=coin==='LTC'?'litecoinspace.org':def.split(':')[0];
    mode.add(new Option(coin==='LTC'?'Public server':'Public Electrum','default'));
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
    let timer;
    result.setAttribute('role','status');
    const apply=()=>{
      clearTimeout(timer);
      result.classList.remove("connected");
      if(!input.readOnly&&input.value)custom=input.value;
      input.readOnly=mode.value!=='custom';
      input.value=mode.value==='rpc'?'rpc':mode.value==='default'?origin:custom;
      input.hidden=mode.value==='rpc';
      result.textContent=input.hidden?'Choose a server to replace this unsupported connection.':'';
    };
    apply();
    mode.onchange=()=>{apply();input.removeAttribute('aria-invalid');changed()};
    input.oninput=()=>{clearTimeout(timer);result.classList.remove('connected');result.textContent='';input.removeAttribute('aria-invalid');changed()};
    const selected=()=>mode.value==='default'?def:normalize(input.value);
    button.onclick=async()=>{
      clearTimeout(timer);
      result.classList.remove("connected");
      const endpoint=selected();
      if(!valid(endpoint)||mode.value==='custom'&&endpoint===def){input.setAttribute('aria-invalid','true');result.textContent='Enter a private wss:// URL or host:port:s.';input.focus();return}
      button.disabled=true;result.textContent='Checking…';
      try{
        if(!await chrome.permissions.request({permissions:['unlimitedStorage']}))throw Error();
        const r=await globalThis.paperclip.dispatch({type:'wallet',op:'test',coin,endpoint});
        if(selected()!==endpoint)return;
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
            socket:"Couldn’t open a secure WebSocket. Check the URL, certificate and listener port.",
            protocol:"Electrum negotiation failed. Check the protocol and server version.",
            chain:"Couldn’t verify the "+coin+" chain. Check the network and header support.",
            headers:"Couldn’t verify the latest headers. Check server sync and connection.",
            methods:"Couldn’t check outputs, history or fees. Check your server’s index and fee estimates."
          };
          result.textContent=r.height?(r.protocol?"Electrum "+r.protocol:"Connected")+" · Block "+r.height:
            reason[r.stage]??"Could not verify this connection.";
        }
      }catch{if(selected()===endpoint)result.textContent='Could not verify this server. Check the address and try again.'}
      finally{button.disabled=false}
    };
    line.append(input,button);card.append(label,mode,line,result);$('servers').append(card);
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
        $(c+'-result').textContent='Enter a private wss:// URL or host:port:s.';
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
      if((autoRefresh||autoXmr) && !await chrome.permissions.request({permissions:['unlimitedStorage']})){
        $('status').textContent='Allow wallet storage or turn off automatic refresh.';
        return;
      }
      await chrome.storage.local.set({servers,autoRefresh,autoXmr,xmrConfig});
      if(revision===saving){
        $('status').classList.add('saved');
        $('status').textContent='Connections saved on this device.';
      }
    }catch{$('status').textContent='Couldn’t save connections. Check browser storage and retry.'}
    finally{$('save').disabled=false}
  };
  $('reset').onclick=()=>{mode.value='default';show();$('auto').checked=true;$('auto-xmr').checked=false;for(const c of Object.keys(defaults)){const m=$(c+'-mode');m.value='default';m.onchange()}};
}
init();

document.getElementById("back-wallet").onclick=()=>location.replace("popup.html");
document.getElementById("wallet-home").onclick=()=>location.replace("wallet.html");

{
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
  pair.onchange=()=>{note.textContent=""};
  check.onclick=async()=>{
    const [pay,get]=pair.value.split("-");
    check.disabled=pair.disabled=true;
    note.textContent="Checking backup storage and settlement networks…";
    const result=await globalThis.paperclip.dispatch({type:"wallet-readiness",pay,get}).catch(()=>null);
    check.disabled=pair.disabled=false;
    if(result?.ready===true){
      note.textContent="Local checks passed. The wallet rechecks the offer and network before signing.";
    }else if(result?.reason==="nodes"){
      note.textContent="Could not verify a network for this pair. Test the servers and try again.";
    }else if(result?.reason==="xmr"){
      note.textContent="Choose Public RPC with fallback for Monero and save. Two synced nodes must agree.";
    }else if(result?.reason==="backup"){
      note.textContent="Couldn’t verify an encrypted backup. Check browser storage and permissions.";
    }else{
      note.textContent="Could not complete the check. Reopen the extension and retry.";
    }
  };
}
