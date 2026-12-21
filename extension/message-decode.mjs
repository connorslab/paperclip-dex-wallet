import {unhex} from "./transaction.mjs";

function requireThat(ok, why) {
  if (!ok) throw Error(why);
}
// Only the canonical subset emitted by the fork. Reject duplicates, unknown
// fields, non-minimal integers and type changes before interpreting a message.
const schema = {
  1: "iiiiiiiiii----iii--ib",
  5: "ibiiibbbbb",
  7: "bbbbbbbbbb",
  8: "bbb",
  9: "bbb",
  10: "bb",
};
export function decode(raw, type, layout = schema[type], required = type !== 1) {
  const b = unhex(raw);
  requireThat(b[0] === type && b.length <= 65536, "Unexpected swap message");
  let at = 1,
    last = 0;
  function read() {
    let n = 0n;
    for (let i = 0; i < 9 && at < b.length; i++) {
      const x = b[at++];
      n |= BigInt(x & 127) << BigInt(i * 7);
      if (x < 128) {
        requireThat(!i || x !== 0, "Nonminimal integer");
        return n;
      }
    }
    throw Error("Malformed integer");
  }
  const fields = [];
  while (at < b.length) {
    const tag = Number(read()),
      field = Math.floor(tag / 8),
      wire = tag % 8;
    requireThat(
      field > last &&
        layout[field - 1] === (wire === 0 ? "i" : wire === 2 ? "b" : "!"),
      "Unexpected field",
    );
    last = field;
    const value = read();
    requireThat(value > 0n, "Default field");
    if (!wire) fields[field] = value;
    else {
      requireThat(value <= BigInt(b.length - at), "Truncated field");
      fields[field] = b.slice(at, at + Number(value));
      at += Number(value);
    }
  }
  if (required)
    for (let i = 1; i <= layout.length; i++)
      requireThat(fields[i] !== undefined, "Missing field");
  return fields;
}
