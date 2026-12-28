import {check, bytes, hash, little, reverse} from "./bytes.mjs";

export const btcFallback = "https://mempool.emzy.de/api";
export const origins = {
  BTC: "https://mempool.space/api",
  LTC: "https://litecoinspace.org/api",
  XBT: "https://mempool.lazarus-xbt.xyz/api"
};

// Keep the wire header intact for validation against the pinned chain.
export function wire(b, coin) {
  check(hash(b.previousblockhash) && hash(b.merkle_root) && hash(b.id));
  const x = b.header_v2;
  const extended = coin === "XBT" && b.height >= 961640;
  // The XBT mempool API includes the complete extended header instead of
  // the separate header_v2 fields supplied by electrs.
  if (extended && x === undefined && typeof b.extras?.header === "string") {
    bytes(b.extras.header,164);
    return b.extras.header;
  }
  check(extended === Boolean(x));
  const version = extended ? (b.version | 0x80000000) >>> 0 : b.version >>> 0;
  const time = extended && (x.flags & 4) ? (b.timestamp - x.time_offset) >>> 0 : b.timestamp;
  let s = little(version) + reverse(b.previousblockhash) + reverse(b.merkle_root) +
          little(time) + little(b.bits) + little(b.nonce);
  if (extended) {
    bytes(x.extranonce,16);
    bytes(x.xor_key,16);
    bytes(x.mm_rhs,32);
    check(x.height === b.height);
    s += little(x.nonce2) + little(x.nonce3) + x.extranonce + little(x.time_offset) +
         little(x.txcount,2) + little(x.flags,1) + little(x.xor_key_mask_clear_bits,1) +
         x.xor_key + little(b.height) + x.mm_rhs;
  }
  return s;
}
