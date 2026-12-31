"use strict";
// Read only two display preferences before first paint. These are local to the
// extension origin and shared by its tabs. No wallet data belongs here.
(()=>{
  const root=document.documentElement;
  const system=matchMedia("(prefers-color-scheme: dark)");
  function read(key){
    try{return localStorage.getItem(key)}catch{return null}
  }
  let theme=read("walletTheme"),hidden=read("maskBalances")==="yes";
  const dark=()=>theme?theme==="dark":system.matches;
  function apply(){
    root.classList.toggle("dark",dark());
    root.classList.toggle("mask-balances",hidden);
    const button=document.querySelector("#appearance");
    if(button)button.title=button.ariaLabel=dark()?"Use light mode":"Use dark mode";
    for(const eye of document.querySelectorAll(".balance-eye")){
      eye.title=eye.ariaLabel=hidden?"Show balances":"Hide balances";
    }
  }
  function store(key,value){
    apply();
    try{localStorage.setItem(key,value)}catch{}
  }
  apply();
  system.addEventListener("change",apply);
  window.addEventListener("storage",e=>{
    if(e.key==="walletTheme"||e.key===null)theme=read("walletTheme");
    if(e.key==="maskBalances"||e.key===null)hidden=read("maskBalances")==="yes";
    apply();
  });
  document.addEventListener("click",e=>{
    if(!e.isTrusted||!e.target.closest(".balance-eye"))return;
    hidden=!hidden;
    store("maskBalances",hidden?"yes":"no");
  });
  document.addEventListener("DOMContentLoaded",()=>{
    const header=document.querySelector("body>header");
    const toggle=document.createElement("button");
    toggle.type="button";
    toggle.id="appearance";
    toggle.onclick=()=>{
      theme=dark()?"light":"dark";
      store("walletTheme",theme);
    };
    header.insertBefore(toggle,header.querySelector("#settings,#back-wallet"));
    apply();
  });
})();
