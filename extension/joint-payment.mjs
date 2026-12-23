// Local transaction construction only. Call after independently verifying
// the peer commitments, unspent input and the exact reviewed fee budget.
import {secp256k1 as ec} from "./crypto-lib.js";
import {hex,unhex} from "./transaction.mjs";
import {keyScript,fundingBytes,signFundingInput,signJointSpend,signedBytes,spendId} from "./swap-sign.mjs";
import {coordination,coordinationScript,verifyPayment,verifyRecovery} from "./preflight.mjs";
import {withAddressKey} from "./vault.mjs";

const feeKeys=Object.freeze({
  BTC:"03dc2d402ca28cced7cf1155422fe4283ed4e9868b636444802b41f8ca95052ad1",
  XBT:"03a828d1e1a7ea55939d1135849c6867a75b2abab49cd3ff946f36f99d956d9c86",
  LTC:"0244bd5c4596613652102b4910d1629a581bebafe06847f1e59eed8febff2ec69e"
});
export const scriptFor=pub=>"0014"+hex(keyScript(pub).slice(3,23));
const order=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
function check(ok){if(!ok)throw Error("Invalid joint payment")}

// Require both pins to agree before quoting or signing a funding transaction.
export function pinnedKey(chain){
  const script=coordinationScript(chain);
  const coordinator=unhex(feeKeys[chain],33);
  check(ec.utils.isValidPublicKey(coordinator)&&scriptFor(coordinator)===script);
  return coordinator;
}
export function fundingCoordinator(chain,amount){
  return {...coordination(chain,amount),coordinator:pinnedKey(chain)};
}

export async function jointPayment(entropy,chain,prev,joint,amount,fee,limit,branch=0,index=0,changeIndex=0){
  const charge=fundingCoordinator(chain,amount);
  check(typeof fee==="bigint"&&typeof limit==="bigint"&&fee>0n&&fee<=limit&&limit<=100000n&&
    joint instanceof Uint8Array&&joint.length===33&&ec.utils.isValidPublicKey(joint));
  const rows=structuredClone(Array.isArray(prev)?prev:[{...prev,branch,index}]);
  check(rows.length>0&&rows.length<=32);
  const inputs=rows.map(i=>{
    check((i.chain===undefined||i.chain===chain)&&
      (typeof i.amount==="bigint"||Number.isSafeInteger(i.amount)||
        typeof i.amount==="string"&&/^[1-9][0-9]{0,15}$/.test(i.amount)));
    i.amount=BigInt(i.amount);
    return {txid:unhex(i.txid,32),vout:i.vout,sequence:0xfffffffe,prevAmount:i.amount,script:unhex(i.script,22)};
  });
  const destination=scriptFor(joint);
  const rest=rows.reduce((n,i)=>n+i.amount,0n)-amount-fee-charge.amount;
  check(!rest||rest>=546n);
  const outputs=[{amount,script:unhex(destination,22)},{amount:charge.amount,script:unhex(charge.script,22)}];
  let change;
  if(rest){
    change=await withAddressKey(entropy,chain,1,changeIndex,k=>scriptFor(ec.getPublicKey(k)));
    outputs.push({amount:rest,script:unhex(change,22)});
  }
  const tx={version:2,locktime:0,inputs,outputs},witnesses=[];
  for(const [i,row] of rows.entries()){
    witnesses.push(await withAddressKey(entropy,chain,row.branch,row.index,key=>signFundingInput(chain,tx,i,key)));
  }
  const raw=hex(fundingBytes(tx,witnesses));
  const txid=verifyPayment({chain,input:rows,joint:destination,amount,change,networkFee:fee,limit},raw);
  return {raw,txid};
}

export async function recoverJoint(entropy,chain,txid,joint,amount,fee,share,reveal){
  // Keep the chain provisioning gate. Recovery never charges a second fee.
  pinnedKey(chain);
  check(ec.utils.isValidSecretKey(share)&&ec.utils.isValidSecretKey(reveal));
  check(typeof amount==="bigint"&&amount<=2100000000000000n&&typeof fee==="bigint"&&
    fee>0n&&fee<=100000n&&amount-fee>=546n);
  joint=joint.slice();
  const combined=(BigInt("0x"+hex(share))+BigInt("0x"+hex(reveal)))%order;
  const k=unhex(combined.toString(16).padStart(64,"0"),32);
  try{
    check(hex(ec.getPublicKey(k))===hex(joint));
    const dest=await withAddressKey(entropy,chain,0,0,key=>unhex(scriptFor(ec.getPublicKey(key))));
    const tx={version:2,txid:unhex(txid,32),vout:0,prevAmount:amount,sequence:0,locktime:0,
      script:keyScript(joint),outputs:[{amount:amount-fee,script:dest}]};
    const signature=signJointSpend(chain,tx,k,{...tx,chain,joint,destination:dest,maxFee:fee});
    const raw=hex(signedBytes(tx,[signature,joint]));
    const id=verifyRecovery({chain,txid,joint:scriptFor(joint),amount,destination:hex(dest),
      networkFee:fee,limit:fee},raw);
    check(id===hex(spendId(tx)));
    return {txid:id,raw};
  }finally{k.fill(0)}
}
