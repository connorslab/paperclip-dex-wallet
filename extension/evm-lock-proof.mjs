// Journal only public observation metadata. These fields never authorize spending.
export function lockProof(txid,lock){
  const {asset,height,depth,lockHeight,lockBlock,block}=lock;
  return {txid,asset,height,depth,at:Date.now(),...(lockHeight?{lockHeight,lockBlock,block}:{})};
}

export function ownerLockProof(asset,lock){
  return {txid:lock.hash,asset,lockHeight:Number(lock.height),lockBlock:lock.block,
    height:lock.finalizedHeight,block:lock.finalized,at:lock.checkedAt};
}

const hash=v=>typeof v==="string"&&/^0x[0-9a-f]{64}$/.test(v);
const height=n=>Number.isSafeInteger(n)&&n>0;
export function lockDepth(proof,asset,id){
  if(!proof||proof.asset!==asset||proof.txid!==id||!hash(id)||!hash(proof.lockBlock)||!hash(proof.block)||
    !height(proof.lockHeight)||!height(proof.height)||proof.height<proof.lockHeight||
    proof.height===proof.lockHeight&&proof.lockBlock!==proof.block)return;
  return proof.height-proof.lockHeight+1;
}

// Pending counts are informational only. Both readers must see the same successful
// inclusion. Only the settlement verifier can mark the escrow finalized.
export async function pendingDepth({coin,txid},dispatch){
  if(!hash(txid)||!["ETH","USDC"].includes(coin))return;
  const eth=coin==="ETH",type=eth?"eth-read":"arc-read";
  const quantity=q=>typeof q==="string"&&/^0x[1-9a-f][0-9a-f]*$/.test(q)&&height(Number(q));
  const [a,b]=await Promise.all([0,1].map(async source=>{
    const read=async(method,...params)=>(await dispatch({type,source,method,params})).result;
    const [chain,r]=await Promise.all([read("eth_chainId"),read("eth_getTransactionReceipt",txid)]);
    if(chain!==(eth?"0x1":"0x13b2"))return;
    if(r===null)return null;
    if(!r||r.status!=="0x1"||r.transactionHash!==txid||!hash(r.blockHash)||!quantity(r.blockNumber))return;
    const tip=await read("eth_blockNumber");
    if(quantity(tip)&&Number(tip)>=Number(r.blockNumber))
      return {block:r.blockHash,height:r.blockNumber,depth:Number(tip)-Number(r.blockNumber)+1};
  }));
  if(a===null&&b===null)return 0;
  if(a&&b&&a.block===b.block&&a.height===b.height)return Math.min(a.depth,b.depth);
}
