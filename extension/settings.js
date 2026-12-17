'use strict';
const $=id=>document.getElementById(id);
function valid(s){
  const m=/^(?:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|\[[0-9a-f:]+\]):([1-9]\d{0,4}):s$/i.exec(s);
  return m&&+m[1]<=65535&&!s.includes('..');
}
async function init(){
  const {xmrConfig,xmrAccount}=await chrome.storage.local.get(['xmrConfig','xmrAccount']);
  const mode=$('xmr-mode'),test=$('xmr-test'),result=$('xmr-result');
  mode.value=xmrConfig?.mode??(xmrAccount?'linked':'default');
  const show=()=>{
    $('xmr-description').textContent=mode.value==='linked'
      ? 'The previous external wallet is separate. Choose a server to switch to your built-in Monero account. Your external funds stay in the original wallet.'
      : (mode.value==='default'?'Monero.one, then Seth for Privacy if unavailable. Swap verification also uses a second node and can fall back to xmr.marritt.ca. ':'Only '+mode.value+' will be contacted for sync. Choose the default for swaps. ')+
        'Nodes see your IP. Your keys stay on this device.';
    test.disabled=mode.value==='linked';
    result.textContent='';
  };
  show();
  mode.onchange=()=>{show();$('status').textContent='Unsaved changes'};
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
  $('auto-xmr').onchange=$('auto').onchange=()=>{$('status').textContent='Unsaved changes'};
  for(const [coin,def] of Object.entries(defaults)){
    const make=tag=>document.createElement(tag);
    const card=make('section'),line=make('div'),label=make('label'),input=make('input'),button=make('button'),result=make('small');
    label.textContent=({XBT:'Bitcoin Blake2b',BTC:'Bitcoin',LTC:'Litecoin'})[coin]+' ('+coin+')';
    label.htmlFor=input.id=coin;button.textContent='Test';
    const mode=make('select');
    mode.id=coin+'-mode';
    mode.setAttribute('aria-label',coin+' connection');
    const origin={BTC:'mempool.space',XBT:'mempool.guide',LTC:'litecoinspace.org'}[coin];
    mode.add(new Option('Public server','default'));
    mode.add(new Option('Custom Electrum','custom'));
    if(servers[coin]==='rpc'){
      const previous=new Option('Previous node RPC','rpc');
      previous.disabled=true;
      mode.add(previous);
    }
    mode.value=servers[coin]==='rpc'?'rpc':servers[coin]&&servers[coin]!==def?'custom':'default';
    let custom=mode.value==='custom'?servers[coin]:'';
    input.spellcheck=false;
    input.placeholder='host:port:s';
    let timer;
    const apply=()=>{
      clearTimeout(timer);
      if(!input.readOnly&&input.value)custom=input.value;
      input.readOnly=mode.value!=='custom';
      input.value=mode.value==='rpc'?'rpc':mode.value==='default'?origin:custom;
      input.hidden=mode.value==='rpc';
      result.textContent=input.hidden?'Choose a server to replace this unsupported connection.':'';
    };
    apply();
    mode.onchange=()=>{apply();$('status').textContent='Unsaved changes'};
    input.oninput=()=>{clearTimeout(timer);result.textContent='';$('status').textContent='Unsaved changes'};
    const selected=()=>mode.value==='default'?def:input.value.trim().toLowerCase();
    button.onclick=async()=>{
      clearTimeout(timer);
      const endpoint=selected();
      if(!valid(endpoint)||mode.value==='custom'&&endpoint===def){result.textContent='Use a secure WebSocket endpoint in host:port:s format.';return}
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
        }else result.textContent=r.height?(r.fallback?'Emzy fallback':'Connected')+' · Block '+r.height:'Could not verify this connection.';
      }catch{result.textContent='Could not verify this server. Check the address and try again.'}
      finally{button.disabled=false}
    };
    line.append(input,button);card.append(label,mode,line,result);$('servers').append(card);
  }
  $('save').onclick=async()=>{
    if(mode.value==='linked'){$('status').textContent='Choose a Monero server before saving.';return}
    const servers={};
    for(const c of Object.keys(defaults)){
      const s=$(c+'-mode').value==='default'?defaults[c]:$(c).value.trim().toLowerCase();
      if(!valid(s)||$(c+'-mode').value==='custom'&&s===defaults[c]){$('status').textContent='Invalid '+c+' endpoint. Use a secure WebSocket endpoint in host:port:s format.';$(c).focus();return}
      servers[c]=s;
    }
    const autoRefresh=$('auto').checked,autoXmr=$('auto-xmr').checked;
    if((autoRefresh||autoXmr) && !await chrome.permissions.request({permissions:['unlimitedStorage']})){
      $('status').textContent='Allow wallet storage or turn off automatic refresh.';
      return;
    }
    await chrome.storage.local.set({servers,autoRefresh,autoXmr,xmrConfig:{mode:mode.value}});
    $('status').textContent='Saved locally. Test each endpoint to verify connectivity.';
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
