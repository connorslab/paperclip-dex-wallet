// Toggling Max selects a sweep. The final recipient amount is shown before broadcast.
export function sendMax(qty,button,el,onChange){
  const label=qty.parentElement,head=el("span","","send-amount-head");
  head.append(label.firstChild);
  qty.addEventListener("input",()=>{
    if(!/^\.\d+$/.test(qty.value))return;
    const cursor=qty.selectionStart;
    qty.value="0"+qty.value;
    if(cursor!==null)qty.setSelectionRange(cursor+1,cursor+1);
  });
  let manual="";
  const toggle=button("Send max",async b=>{
    if(!qty.readOnly)manual=qty.value;
    qty.readOnly=!qty.readOnly;
    b.setAttribute("aria-pressed",String(qty.readOnly));
    qty.placeholder=qty.readOnly?"Maximum after fees":"0.00";
    qty.value=qty.readOnly?"":manual;
    if(!qty.readOnly)qty.focus();
    await onChange(qty.readOnly);
    if(!qty.readOnly&&!qty.value)qty.value=manual;
  },"send-max");
  toggle.setAttribute("aria-label","Send max");
  toggle.setAttribute("aria-pressed","false");
  head.append(toggle);
  label.before(head);
  label.htmlFor=qty.id="transfer-amount";
  qty.setAttribute("aria-label",head.firstChild.textContent);
  return toggle;
}
