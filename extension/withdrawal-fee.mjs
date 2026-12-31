// Amounts stay in thousandths of a satoshi (or litoshi) per virtual byte
// until the planner rounds the final fee up to a whole atomic unit.
export const rateUnit=coin=>coin==="LTC"?"litoshi/vB":"sat/vB";

export function withdrawalRate(coin,{rate,floor},custom){
  if(!Number.isSafeInteger(floor)||!Number.isSafeInteger(rate)||floor<1||floor>rate||rate>1000000)
    throw Error("Network fee unavailable. Refresh the quote.");
  if(custom===undefined)return Math.max(1000,rate);
  const minimum=Math.max(1000,floor);
  if(!/^(?:[1-9]\d?|100)(?:\.\d{1,3})?$/.test(custom))
    throw Error("Enter a fee rate from 1 to 100 "+rateUnit(coin)+" with up to 3 decimals.");
  const [whole,part=""]=custom.split(".");
  const n=Number(whole)*1000+Number(part.padEnd(3,"0"));
  if(n>100000)throw Error("Enter a fee rate up to 100 "+rateUnit(coin)+".");
  if(n<minimum)throw Error("Network minimum is "+minimum/1000+" "+rateUnit(coin)+".");
  return n;
}

export function withdrawalFee(coin,initial,onChange){
  const xmr=coin==="XMR",unit=rateUnit(coin);
  const root=document.createElement("fieldset"),label=document.createElement("label");
  root.className="fee-picker";
  label.textContent=xmr?"Fee priority":"Network fee";
  const select=document.createElement("select");
  const choices=xmr?["Automatic","Low","Normal","Elevated"]:["Automatic","Custom rate"];
  choices.forEach((name,i)=>select.add(new Option(name,String(i))));
  label.append(select);
  root.append(label);
  if(xmr)return {root,priority:()=>select.selectedIndex,label:()=>choices[select.selectedIndex]};

  const custom=document.createElement("label"),input=document.createElement("input");
  custom.textContent=unit;
  input.type="text";
  input.inputMode="decimal";
  input.autocomplete="off";
  input.spellcheck=false;
  input.maxLength=7;
  input.setAttribute("aria-label","Custom fee rate in "+unit);
  input.placeholder="1–100";
  custom.prepend(input);
  const help=document.createElement("small");
  help.setAttribute("role","status");
  root.append(custom,help);
  const value=()=>select.value==="1"?input.value.trim():undefined;
  let policy;
  function render(){
    const v=value();
    custom.hidden=v===undefined;
    help.classList.remove("invalid");
    input.removeAttribute("aria-invalid");
    const suggestion=policy?Math.max(1000,policy.rate)/1000+" "+unit:null;
    help.textContent=suggestion?"Suggested · "+suggestion:"Checking suggested rate…";
    if(v!==undefined){
      try{
        withdrawalRate(coin,policy??{floor:1000,rate:1000},v);
        if(policy)help.textContent+=" · Min "+Math.max(1000,policy.floor)/1000;
      }catch(e){
        input.setAttribute("aria-invalid","true");
        help.textContent=e.message;
        help.classList.add("invalid");
      }
    }
  }
  select.onchange=()=>{
    if(select.value==="1"){
      if(!input.value&&policy)input.value=String(Math.max(policy.rate,1000)/1000);
    }
    render();
    if(!custom.hidden){input.focus();input.select()}
    onChange();
  };
  input.oninput=()=>{render();onChange()};
  if(initial!==undefined){select.value="1";input.value=initial}
  render();
  return {root,value,update(data){
    if(data)policy=data;
    render();
    if(!policy&&!help.classList.contains("invalid"))help.textContent="Rate checked at review.";
  }};
}
