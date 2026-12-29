// Only public reason codes cross the worker boundary.
export function smartFailure(error){
  if(["external","setup","inputs","balance","existing","deposit","offer","budget","reserved"].includes(error?.message))
    return error.message;
  switch(error?.code){
    case "NO_SPENDABLE_INPUTS":
    case "XMR_LOCK_INPUTS":return "inputs";
    case "XMR_LOCK_BUDGET":return "budget";
    case "XMR_TIP":return "setup";
    case "SAVED_MONERO_SWAP":return "existing";
    default:return "changed";
  }
}
