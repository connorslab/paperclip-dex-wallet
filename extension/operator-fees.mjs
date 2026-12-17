// Private operator build. Only public receiving addresses belong here.
// Bind Arc's native USDC to its own account, even though both use EVM addresses.
const destinations=Object.freeze({
  BTC:"bc1qv4w9xl06kqq28pjwjfklhjw8jm4xsj77xlyjpp",
  XBT:"bc1qlfj5hqrk7r0zx9dw529r4ynkuq4a8et3aaq8l2",
  LTC:"ltc1qsmzd068hmw3gu40xue0qu9ajz4kkrswwker5jr",
  ETH:"0x476c6DBe0265B6dC6973102D0e3b899eFb7fddC6",
  USDC:"0x4d2d6ecbd8230BaC97B4a02Fcc9e6E98Cd6B2071",
  XMR:"46JBZDZ4czUchCFf6RykkHchs6dEgJpitGE8LUiA4mPR1Q8zxtFfq4mVDK22qTUiYH8XQPe75sQaZeF1D1N8ERjmQFSbcUP"
});

// Display only. Never ask the user to pay a separate transfer to this address.
// BasicSwap advertises a net amount, so the coordination fee is calculated from net, rounded up.
export function feePreview(asset,net){
  if(typeof asset!=="string"||!Object.hasOwn(destinations,asset)||
    typeof net!=="string"||!/^[1-9][0-9]{0,18}$/.test(net)||BigInt(net)>9223372036854775807n)
    throw Error("Invalid fee terms");
  const amount=((BigInt(net)*200n+9799n)/9800n);
  return {address:destinations[asset],amount,chain:asset==="USDC"?5042:asset==="ETH"?1:asset};
}

// BasicSwap field 10 is a request ceiling in wei. The maker sends the lesser
// of this amount and twice its current gas price times the contract claim gas.
// Use our per-chain fee cap for the ceiling, never an amount from the site.
export function claimGasRequest(asset){
  if(asset==="USDC")return String(115000n*1000000000000n);
  if(asset==="ETH")return String(75000n*5000000000n);
  throw Error("Unsupported claim asset");
}
