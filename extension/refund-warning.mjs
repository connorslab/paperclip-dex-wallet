export function refundWarning(coin){
  return "Stay online and unlocked. If the maker never funds "+coin+", an early refund needs gas and a complete scan. Missing the deadline can cost you your payment.";
}

export function refundPrivacy(coin){
  const index=coin==="BTC"?"mempool.space":"litecoinspace.org";
  return "Lock checks share the "+coin+" script hash with your server and "+index+", and the lock address with BlockCypher.";
}
