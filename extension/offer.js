"use strict";
// Validate untrusted display data only. No signing or network requests.
function checkOffer(o, now = Math.floor(Date.now() / 1000)) {
  if (
    !o ||
    Object.keys(o).sort().join() !==
      "expires,flexible,get,id,kind,lock,minimum,pay,protocol,receive,send,unit,variable"
  )
    throw Error("Invalid fields");
  if (
    typeof o.id !== "string" ||
    !/^[0-9a-f]{56}$/.test(o.id) ||
    !coins.includes(o.pay) ||
    !coins.includes(o.get) ||
    o.pay === o.get ||
    (evm(o.pay) && evm(o.get)) ||
    typeof o.variable !== "boolean" ||
    typeof o.flexible !== "boolean"
  )
    throw Error("Invalid offer");
  for (const amount of [o.send, o.receive, o.minimum]) {
    if (
      typeof amount !== "string" ||
      !/^[1-9][0-9]{0,18}$/.test(amount) ||
      BigInt(amount) > 9223372036854775807n
    )
      throw Error("Invalid amount");
  }
  if (
    BigInt(o.minimum) > BigInt(o.receive) ||
    BigInt(o.minimum) < minimum[o.get] ||
    BigInt(o.send) < minimum[o.pay]
  )
    throw Error("Below pair minimum");
  if (
    !Number.isSafeInteger(o.expires) ||
    o.expires <= now ||
    o.expires > now + 7 * 86400 ||
    ![1, 2, 3, 4].includes(o.unit) ||
    !Number.isSafeInteger(o.lock) ||
    o.lock <= 0 ||
    o.lock > 0xffffffff ||
    !Number.isSafeInteger(o.protocol) ||
    o.protocol < 1 ||
    o.protocol > 255 ||
    o.kind !== (evm(o.pay) || evm(o.get) ? 7 : 5)
  )
    throw Error("Unsupported terms");
  return o;
}

// Convert an inclusive spending limit to integer maker-side units. Never
// round the budget up or substitute a minimum when it cannot be met.
function receiveForBudget(o,value){
  const gross=units(value,digits(o.pay));
  const net=gross-((gross*200n+9999n)/10000n);
  const full=BigInt(o.receive),payment=BigInt(o.send);
  const receive=net>=payment?full:net*full/payment;
  if(receive<BigInt(o.minimum)||(!o.variable&&receive!==full))throw Error("Below offer minimum");
  return String(receive);
}
