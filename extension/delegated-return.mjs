import {keccak256} from "./evidence/ethers.js";

import {implementation,delegation,returnGas} from "./delegation.mjs";
export {implementation,delegation,returnGas,transferReserve} from "./delegation.mjs";
const runtimes={
  1:"0x0b77e469f5603ed1e9ff0e7ee56238b61a8cf7cb3185b33e53e2eeaad50109ab",
  5042:"0x1c0797b26f6c20595f3021b7f7e02006ab5fb9fbc482dbcfeec5570949a654a7",
};
export async function externalGas(read,chain,address,block){
  const code=await read("eth_getCode",address,block);
  if(code==="0x")return 21000n;
  if(code===delegation&&runtimes[chain]){
    const runtime=await read("eth_getCode",implementation,block);
    if(keccak256(runtime)===runtimes[chain])return returnGas;
  }
  throw Error("Unsupported external wallet code");
}

export async function returnLimit(readers,chain,address,block="latest"){
  const values=await Promise.all(readers.map(read=>externalGas(read,chain,address,block)));
  if(values.length!==2||values[0]!==values[1])throw Error("External wallet readers disagree");
  return values[0];
}
