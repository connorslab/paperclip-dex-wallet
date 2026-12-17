import qrcode from "./qr-lib.mjs";

// Encode the exact address, without a BTC URI prefix that could misroute XBT.
function addressQR(coin,address){
  const qr=qrcode(0,"M");
  qr.addData(address,"Byte");
  qr.make();
  const n=qr.getModuleCount(), border=4, scale=Math.floor(200/(n+2*border));
  const canvas=document.createElement("canvas");
  canvas.className="receive-qr";
  canvas.setAttribute("role","img");
  canvas.setAttribute("aria-label",coin+" receiving address QR code");
  canvas.width=canvas.height=(n+2*border)*scale;
  const ctx=canvas.getContext("2d");
  ctx.fillStyle="white";
  ctx.fillRect(0,0,canvas.width,canvas.height);
  ctx.fillStyle="#0d243b";
  for(let y=0;y<n;y++)for(let x=0;x<n;x++){
    if(qr.isDark(y,x))ctx.fillRect((x+border)*scale,(y+border)*scale,scale,scale);
  }
  return canvas;
}

export function receiveCard(coin,address,label,rotate,button,el){
  const card=el("div","","receive-card"), info=el("div");
  const code=el("code",address,"receive-address");
  const actions=el("div","","coin-buttons");
  const status=el("p","","notice");
  status.setAttribute("role","status");
  actions.append(button("Copy address",async b=>{
    try{
      await navigator.clipboard.writeText(address);
      b.textContent="Copied";
      setTimeout(()=>{b.textContent="Copy address"},2000);
    }catch{
      getSelection().selectAllChildren(code);
      status.textContent="Address selected. Use your device’s copy command.";
    }
  },"primary"),rotate);
  try{card.append(addressQR(coin,address))}
  catch{status.textContent="QR unavailable. Copy the address below."}
  info.append(el("strong",label),code,actions,status);
  card.append(info);
  return card;
}
