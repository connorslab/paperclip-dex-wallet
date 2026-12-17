'use strict';
const $=id=>document.getElementById(id);
function valid(s){
  const m=/^(?:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|\[[0-9a-f:]+\]):([1-9]\d{0,4}):[st]$/i.exec(s);
  return m&&+m[1]<=65535&&!s.includes('..');
}
async function init(){
  const {xmrConfig,xmrAccount}=await chrome.storage.local.get(['xmrConfig','xmrAccount']);
  const mode=$('xmr-mode'),port=$('xmr-port'),test=$('xmr-test'),result=$('xmr-result');
  mode.value=xmrConfig?.mode??(xmrAccount?'linked':'default');
  port.value=xmrConfig?.port??18083;
  const show=()=>{
    $('xmr-local').hidden=mode.value!=='linked';
    $('xmr-description').textContent=mode.value==='linked'
      ? 'Use a separately backed-up monero-wallet-rpc on this computer. Set PAPERCLIP_XMR_WALLET_RPC_LOGIN for the helper. This switches the XMR account.'
      : (mode.value==='default'?'First us.node.monero.one, then node.sethforprivacy.com if unavailable. ':'Only '+mode.value+' will be contacted. ')+
        'HTTPS · Port 443. The node can see your IP. Your keys stay on this device. Receive works offline using your 24 words.';
    result.textContent='';
  };
  const config=()=>({mode:mode.value,port:mode.value==='linked'?Number(port.value):18083});
  const validPort=()=>mode.value!=='linked'||(port.value!==''&&port.reportValidity());
  show();
  mode.onchange=port.oninput=()=>{show();$('status').textContent='Unsaved changes'};
  test.onclick=async()=>{
    if(!validPort())return;
    const c=config();
    test.disabled=true;
    result.textContent='Checking Monero…';
    try{
      if(!await chrome.permissions.request({permissions:['nativeMessaging']}))throw Error();
      const local=c.mode==='linked';
      const response=await chrome.runtime.sendNativeMessage('xyz.paperclip.dex_wallet',
        local?{type:'monero',op:'link',port:c.port}:{type:'monero',op:'test',server:c.mode});
      if(mode.value!==c.mode||config().port!==c.port)return;
      result.textContent=local?(response?.account?'Local wallet verified. Link it under Receive XMR.':'Check the local RPC login, port and open wallet.')
        :response?.height?'Verified mainnet · '+response.server+' · Block '+response.height:'Could not verify a synced Monero daemon. Check WSL and the selected node.';
    }catch{result.textContent='Allow the private wallet helper and try again.'}
    finally{test.disabled=false}
  };
  const {servers={},autoRefresh=true,autoXmr=false}=await chrome.storage.local.get(['servers','autoRefresh','autoXmr']);
  $('auto').checked=autoRefresh===true;
  $('auto-xmr').checked=autoXmr===true;
  $('auto-xmr').onchange=$('auto').onchange=()=>{$('status').textContent='Unsaved changes'};
  for(const [coin,def] of Object.entries(defaults)){
    const make=tag=>document.createElement(tag);
    const card=make('section'),line=make('div'),label=make('label'),input=make('input'),button=make('button'),result=make('small');
    label.textContent=({XBT:'Bitcoin Blake2b',BTC:'Bitcoin',LTC:'Litecoin'})[coin]+' ('+coin+')';
    label.htmlFor=input.id=coin;button.textContent='Test';
    const mode=make('select');
    mode.id=coin+'-mode';
    mode.setAttribute('aria-label',coin+' connection');
    for(const [v,s] of [['default','Public Electrum'],['custom','Custom Electrum'],['rpc','Local node RPC']])mode.add(new Option(s,v));
    mode.value=servers[coin]==='rpc'?'rpc':servers[coin]&&servers[coin]!==def?'custom':'default';
    let custom=mode.value==='custom'?servers[coin]:'';
    input.spellcheck=false;
    input.placeholder='host:port:s';
    let timer;
    const apply=()=>{
      clearTimeout(timer);
      if(!input.readOnly&&input.value)custom=input.value;
      input.readOnly=mode.value!=='custom';
      input.value=mode.value==='rpc'?'rpc':mode.value==='default'?def:custom;
      input.hidden=mode.value==='rpc';
      result.textContent=input.hidden?'Read only · 127.0.0.1 · '+coin+'.json':'';
    };
    apply();
    mode.onchange=()=>{apply();$('status').textContent='Unsaved changes'};
    input.oninput=()=>{clearTimeout(timer);result.textContent='';$('status').textContent='Unsaved changes'};
    button.onclick=async()=>{
      clearTimeout(timer);
      const endpoint=input.value.trim().toLowerCase();
      if(mode.value!=='rpc'&&!valid(endpoint)){result.textContent='Use host:port:s or host:port:t.';return}
      button.disabled=true;result.textContent='Checking…';
      try{
        if(!await chrome.permissions.request({permissions:['nativeMessaging']}))throw Error();
        const r=await chrome.runtime.sendNativeMessage('xyz.paperclip.dex_wallet',{type:'wallet',op:'test',coin,endpoint});
        if(input.value.trim().toLowerCase()!==endpoint)return;
        if(Number.isInteger(r.retryAfter)&&r.retryAfter>0&&r.retryAfter<=45){
          const until=Date.now()+1000*r.retryAfter;
          const tick=()=>{
            const seconds=Math.ceil((until-Date.now())/1000);
            result.textContent=seconds>0?'Connection paused. Try again in '+seconds+'s.':'Ready to test again.';
            if(seconds>0)timer=setTimeout(tick,1000);
          };
          tick();
        }else result.textContent=r.height?'Connected · Block '+r.height:'Could not verify this connection.';
      }catch{result.textContent='Register the local helper and allow native messaging to test.'}
      finally{button.disabled=false}
    };
    line.append(input,button);card.append(label,mode,line,result);$('servers').append(card);
  }
  $('save').onclick=async()=>{
    if(!validPort())return;
    const servers={};
    for(const c of Object.keys(defaults)){
      const s=$(c).value.trim().toLowerCase();
      if($(c+'-mode').value!=='rpc'&&!valid(s)){$('status').textContent='Invalid '+c+' endpoint. Use host:port:s or host:port:t.';$(c).focus();return}
      servers[c]=s;
    }
    const autoRefresh=$('auto').checked,autoXmr=$('auto-xmr').checked;
    if((autoRefresh||autoXmr) && !await chrome.permissions.request({permissions:['nativeMessaging']})){
      $('status').textContent='Allow the local helper to refresh automatically, or uncheck automatic refresh.';
      return;
    }
    await chrome.storage.local.set({servers,autoRefresh,autoXmr,xmrConfig:config()});
    $('status').textContent='Saved locally. Test each endpoint to verify connectivity.';
  };
  $('reset').onclick=()=>{mode.value='default';port.value=18083;show();$('auto').checked=true;$('auto-xmr').checked=false;for(const c of Object.keys(defaults)){const m=$(c+'-mode');m.value='default';m.onchange()}};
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
    note.textContent="Checking helper, backup storage and settlement dependencies…";
    const result=await chrome.runtime.sendNativeMessage("xyz.paperclip.dex_wallet",
      {type:"wallet-readiness",pay,get}).catch(()=>null);
    check.disabled=pair.disabled=false;
    if(result?.ready===true){
      note.textContent="Local checks passed. The wallet rechecks the offer and network before signing.";
    }else if(result?.reason==="nodes"){
      note.textContent=[pay,get].some(c=>c==="BTC"||c==="XBT")
        ?"Check both BTC and XBT full nodes and their RPC profiles. Follow the setup guide before funding."
        :"Could not verify Litecoin. Check your connection and try again.";
    }else if(result?.reason==="xmr"){
      note.textContent="Monero setup is incomplete. Check WSL and the two required Linux components.";
    }else if(result?.reason==="backup"){
      note.textContent="The helper couldn’t save a test backup. Check local storage and permissions.";
    }else{
      note.textContent="Desktop helper unavailable. Install the helper and reopen the browser.";
    }
  };
}
