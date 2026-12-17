// Imported by the private browser-xmr worker. No page messaging or RPC passthrough.
import {DAEMONS,withWallet} from "../browser-xmr/engine.mjs";
import {cacheFor} from "../browser-xmr/cache.mjs";
import {feePreview} from "../operator-fees.mjs";
import {createSettlement} from "./adapter.mjs";

export const settlement=createSettlement({DAEMONS,withWallet,cacheFor,feePreview});
