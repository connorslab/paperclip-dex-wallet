// Toggling Max selects a sweep. The final recipient amount is shown before broadcast.
export function sendMax(qty,button,el,onChange){
  const label=qty.parentElement,head=el("span","","send-amount-head");
  head.append(label.firstChild);
  const toggle=button("Send max",async b=>{
    qty.readOnly=!qty.readOnly;
    b.setAttribute("aria-pressed",String(qty.readOnly));
    qty.placeholder=qty.readOnly?"Maximum after fees":"0.00";
    qty.value="";
    if(!qty.readOnly)qty.focus();
    await onChange(qty.readOnly);
  },"send-max");
  toggle.setAttribute("aria-label","Send max");
  toggle.setAttribute("aria-pressed","false");
  head.append(toggle);
  label.before(head);
  label.htmlFor=qty.id="transfer-amount";
  qty.setAttribute("aria-label",head.firstChild.textContent);
  return toggle;
}
