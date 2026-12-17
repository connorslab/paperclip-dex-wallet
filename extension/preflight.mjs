// Read-only checks. No signing or relay access.
import { hex, unhex, concat, transaction, lockOutput, depositOutput, rewardHeight } from "./transaction.mjs";
import { sha256, secp256k1 } from "./crypto-lib.js";
import { keyScript, spendDigest, fundingDigest } from "./swap-sign.mjs";

// Proof support does not imply a configured coordination destination.
export const isUtxoChain = chain => ["BTC", "XBT", "LTC"].includes(chain);
// BasicSwap reserves three target intervals per required confirmation.
export function confirmationAllowance(coin) {
  if (!isUtxoChain(coin)) throw Error("Unsupported funding chain");
  return 6 * 3 * (coin === "LTC" ? 150 : 600);
}
const fees = Object.freeze({
  BTC: "0014655c537dfab000a3864e926dfbc9c796ea684bde",
  XBT: "0014fa654b8076f0de2315aea28a3a9276e02bd3e571",
  LTC: "001486c4d7e8f7dba28e55e6e65e0e17b2156d61c1ce",
});
function check(ok) {
  if (!ok) throw Error("Unverified transaction");
}
export function coordinationScript(chain) {
  check(isUtxoChain(chain) && Object.hasOwn(fees, chain));
  const script = fees[chain];
  check(/^0014[0-9a-f]{40}$/.test(script) && !/^00140{40}$/.test(script) &&
    (chain !== "LTC" || (script !== fees.BTC && script !== fees.XBT)));
  return script;
}
export function coordination(chain, net) {
  const script = coordinationScript(chain);
  check(typeof net === "bigint" && net > 0n);
  const amount = ((net*200n+9799n)/9800n);
  // Litecoin's default dust relay fee makes a small P2WPKH fee output non-standard.
  if (chain === "LTC" && amount < 3000n) throw Error("LTC amount is below the network relay minimum");
  check(amount >= 546n && net + amount <= 2100000000000000n);
  return { amount, script };
}

// All expected terms must come from a locally reconstructed, approved plan.
// Check each output in order, including change and the exact network fee.
export function verifyPayment(plan, raw) {
  const { chain, input, joint, amount, change, networkFee, limit } = plan;
  const tx = transaction(unhex(raw));
  const fee = coordination(chain, amount);
  const inputs = Array.isArray(input) ? input : [input];
  check(
    typeof networkFee === "bigint" &&
      networkFee > 0n &&
      typeof limit === "bigint" &&
      networkFee <= limit && limit <= 100000n &&
      inputs.length > 0 && inputs.length <= 32 && inputs.length === tx.inputs.length &&
      inputs.every(i=>typeof i.amount === "bigint" && i.amount > 0n && i.amount <= 2100000000000000n),
  );
  const rest = inputs.reduce((sum,i)=>sum+i.amount,0n) - amount - fee.amount - networkFee;
  const scripts = [joint, fee.script];
  if (rest) scripts.push(change);
  check(
    (!rest || rest >= 546n) &&
      new Set(scripts).size === scripts.length &&
      inputs.every(i=>!scripts.includes(i.script)) &&
      scripts.every(
        (s) => typeof s === "string" && /^0014[0-9a-f]{40}$/.test(s),
      ),
  );
  const funding = {...tx,inputs:tx.inputs.map((v,i)=>({...v,prevAmount:inputs[i].amount,script:unhex(inputs[i].script,22)}))};
  inputs.forEach((prev,i)=>verifyInput(chain,tx,prev,0xfffffffe,funding,i));
  const expected = [{ amount, script: joint }, fee];
  if (rest) expected.push({ amount: rest, script: change });
  check(
    tx.outputs.length === expected.length &&
      tx.outputs.every(
        (o, i) =>
          o.amount === expected[i].amount &&
          hex(o.script) === expected[i].script,
      ),
  );
  return tx.id;
}

function verifyInput(chain, tx, input, sequence, funding, index=0) {
  const vin = tx.inputs[index];
  check(
    isUtxoChain(chain) && (input.chain === undefined || input.chain === chain) &&
      tx.version === 2 &&
      tx.locktime === 0 &&
      tx.segwit &&
      (funding || tx.inputs.length === 1) &&
      hex(vin.txid) === input.txid &&
      vin.vout === input.vout &&
      !vin.script.length &&
      vin.sequence === sequence &&
      vin.witness.length === 2 &&
      vin.witness[0].at(-1) === (chain === "XBT" ? 33 : 1),
  );
  const [signature, pub] = vin.witness;
  const script = keyScript(pub);
  check(
    pub.length === 33 && input.script === "0014" + hex(script.slice(3, 23)),
  );
  // Litecoin's transparent SegWit v0 uses BIP143. Only XBT uses Unified.
  const digest = funding ? fundingDigest(chain,funding,index) : spendDigest(chain, {
    ...tx,
    txid: vin.txid,
    vout: vin.vout,
    sequence: vin.sequence,
    script,
    prevAmount: input.amount,
  });
  check(
    secp256k1.verify(signature.slice(0, -1), digest, pub, {
      prehash: false,
      lowS: true,
      format: "der",
    }),
  );
}

// This spends an already funded joint P2WPKH output, never a new funding
// input. Bind the witness and sole wallet payout independently of the txid.
export function verifyRecovery(plan, raw) {
  const { chain, txid, joint, amount, destination, networkFee, limit } = plan;
  const tx = transaction(unhex(raw));
  check((plan.vout === undefined || plan.vout === 0) &&
    typeof amount === "bigint" && amount <= 2100000000000000n &&
    typeof networkFee === "bigint" && networkFee > 0n &&
    typeof limit === "bigint" && networkFee <= limit && limit <= 100000n &&
    typeof destination === "string" && /^0014[0-9a-f]{40}$/.test(destination) &&
    destination !== joint && amount - networkFee >= 546n && tx.outputs.length === 1 &&
    tx.outputs[0].amount === amount - networkFee && hex(tx.outputs[0].script) === destination);
  verifyInput(chain, tx, { txid, vout: 0, amount, script: joint }, 0);
  return tx.id;
}

// Proof of inclusion only. Electrum cannot prove the absence of a spend.
// The caller supplies a separate node's tip, never an offer or relay value.
export function verifyInclusion(chain, expected, response, tip, minDepth) {
  const lock = lockOutput(
    unhex(response.raw),
    expected.script,
    expected.amount,
  );
  check(lock.txid === expected.txid && lock.vout === expected.vout);
  return verifyProof(chain, response, tip, minDepth);
}

// A normal wallet deposit can use v1 or pay the same address twice.
// Match its exact outpoint. Swap locks still require verifyInclusion.
export function verifyDeposit(chain, expected, response, tip, minDepth, walletInput=false) {
  const reward=walletInput===true && response.pos===0;
  if(reward) check(tip.coinbase===true && tip.headerVerified===true &&
    tip.height>=rewardHeight(chain,response.at,tip.parentMtp));
  depositOutput(unhex(response.raw), expected, reward, chain);
  return verifyProof(chain, response, tip, minDepth, reward);
}

export function spends(raw, outpoint) {
  unhex(outpoint.txid, 32);
  const tx = transaction(unhex(raw));
  return tx.inputs.some(
    (i) => hex(i.txid) === outpoint.txid && i.vout === outpoint.vout,
  )
    ? tx.id
    : null;
}

export function verifySpend(chain, outpoint, response, tip, minDepth) {
  check(spends(response.raw, outpoint));
  return verifyProof(chain, response, tip, minDepth);
}

function verifyProof(chain, response, tip, minDepth, reward=false) {
  check(
    isUtxoChain(chain) &&
      response.coin === chain &&
      tip.chain === chain &&
      response.tip === tip.hash &&
      response.height === tip.height &&
      Number.isSafeInteger(tip.height) &&
      Number.isSafeInteger(response.at) &&
      response.at > 0 &&
      Number.isSafeInteger(minDepth) &&
      minDepth > 0 &&
      tip.height - response.at + 1 >= minDepth,
  );
  unhex(tip.hash, 32);
  const tx = transaction(unhex(response.raw),reward,chain);
  check(tx.strippedSize !== 64);
  let hash = unhex(tx.id, 32).reverse(),
    pos = response.pos;
  check(
    Array.isArray(response.branch) &&
      response.branch.length <= 20 &&
      Number.isSafeInteger(pos) &&
      pos >= (reward?0:1) &&
      pos < 2 ** response.branch.length,
  );
  for (const sibling of response.branch) {
    const other = unhex(sibling, 32).reverse();
    check(!(pos & 1) || hex(hash) !== hex(other));
    hash = sha256(sha256(pos & 1 ? concat(other, hash) : concat(hash, other)));
    pos >>>= 1;
  }
  check(hex(hash.reverse()) === response.root);
  return {
    txid: tx.id,
    height: response.at,
    depth: tip.height - response.at + 1,
  };
}
