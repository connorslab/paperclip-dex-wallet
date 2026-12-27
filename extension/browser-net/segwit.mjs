// Native witness version 0 only. Bitcoin and Bitcoin Blake2b share the bc prefix.
export const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
export function segwit(program,coin="XBT") {
  if (!(program instanceof Uint8Array) || program.length !== 20) throw Error("Expected a key hash");
  if(!["XBT","BTC","LTC"].includes(coin))throw Error("Unknown network");
  const prefix=coin==="LTC"?"ltc":"bc";
  const hrp=Array.from(prefix,c=>c.charCodeAt(0));
  const generators = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  const data = [0];
  let accumulator = 0, bits = 0, checksum = 1;
  for (const byte of program) {
    accumulator = ((accumulator << 8) | byte) & 4095;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      data.push((accumulator >>> bits) & 31);
    }
  }
  for (const value of [...hrp.map(n=>n>>5),0,...hrp.map(n=>n&31),...data,0,0,0,0,0,0]) {
    const high = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; ++i) if ((high >> i) & 1) checksum ^= generators[i];
  }
  checksum ^= 1;
  for (let i = 5; i >= 0; --i) data.push((checksum >>> (5*i)) & 31);
  return prefix+"1" + data.map(x => alphabet[x]).join("");
}
