// Compare two trusted checkouts offline, using the same recorded network data.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {txHash} from "../extension/browser-net/bytes.mjs";
import current from "../extension/browser-ltc/seed.mjs";
import {START} from "../extension/browser-ltc/headers.mjs";

const fixture=JSON.parse(await readFile(new URL("ltc-count.json",import.meta.url),"utf8"));
const {txid,raw,proof:{block_height:at,merkle,pos}}=fixture;
const first=START-11;
const net={
  height:first+current.length-1,
  tip:await txHash(current.at(-1)),
  async batch(h,n){
    assert.ok(h>=first&&h+n<=first+current.length);
    return current.slice(h-first,h-first+n);
  }
};
const now=Buffer.from(current.at(-1),"hex").readUInt32LE(68)+60;

async function evidence(base){
  const load=name=>import(new URL(name,base));
  const {default:seed}=await load("seed.mjs");
  const {verifyHeaders,END}=await load("headers.mjs");
  const {transaction,inclusion}=await load("proof.mjs");
  assert.ok(seed.length<=current.length);
  assert.deepEqual(seed,current.slice(0,seed.length));
  const chain=await verifyHeaders(net,at,now);
  const lock=chain.block(at);
  await transaction(raw,txid);
  await inclusion(txid,merkle,pos,lock.root);
  await assert.rejects(inclusion(txid,merkle,pos^1,lock.root));
  await assert.rejects(verifyHeaders({...net,height:END+1},at,now));
  return [lock.digest,chain.parentTime(at),chain.block(net.height).digest,chain.mtp];
}

assert.ok(process.argv[2],"Pass the previous trusted wallet checkout");
const before=pathToFileURL(resolve(process.argv[2],"extension/browser-ltc")+"/");
const after=new URL("../extension/browser-ltc/",import.meta.url);
assert.deepEqual(await evidence(before),await evidence(after));
console.log("Existing Litecoin inclusion proof and block times agree across the upgrade.");
