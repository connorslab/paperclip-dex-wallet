import {lastHeight} from "../browser-net/headers.mjs";
import {END} from "../browser-ltc/headers.mjs";

// Only pre-bid BTC and LTC recovery anchors need this extra runway.
// A funded exit must stay verifiable through the final supported block.
export function windowFor(coin){
  if(!["LTC","BTC","XBT"].includes(coin))throw Error("Unknown chain");
  const perDay=coin==="LTC"?576:144;
  const end=coin==="LTC"?END:lastHeight(coin);
  return {end,perDay,lastStart:end-(coin==="XBT"?0:14*perDay)};
}
export function canAnchor(coin,height){
  return Number.isSafeInteger(height)&&height>0&&height<=windowFor(coin).lastStart;
}
