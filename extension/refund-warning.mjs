export function refundWarning(coin){
  return "Stay online and unlocked. If the maker never funds "+coin+", an early refund needs gas and a complete scan. Missing the deadline can cost you your payment.";
}

export function refundPrivacy(coin){
  if(coin==="LTC")return "Lock checks share the LTC script hash with your server and LitecoinSpace or CIPIG, and the lock address with BlockCypher or LitecoinBlockExplorer.";
  return "Lock checks share the BTC script hash with your server and mempool.space, and the lock address with BlockCypher.";
}
