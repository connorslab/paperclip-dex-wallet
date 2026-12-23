// MetaMask's EIP-7702 StatelessDeleGator v1.3.0. Only the externally
// verified wallet may opt in. Never allow a contract on the swap signer.
export const implementation="0x63c0c19a282a1b52b07dd5a65b58948a07dae32b";
export const delegation="0xef0100"+implementation.slice(2);
export const returnGas=24000n;
export const transferReserve=21000n+returnGas;
