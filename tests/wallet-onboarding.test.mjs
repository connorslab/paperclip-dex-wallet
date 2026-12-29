import test from "node:test";
import assert from "node:assert/strict";
import {generate, words, recover, seal, open, layout} from "../extension/vault.mjs";
import {syncProgress} from "../extension/sync-progress.mjs";

test("12 words by default, and both English BIP39 lengths restore without conversion", () => {
  assert.equal(generate().length, 16);
  for (const [length, last] of [[12, "about"], [24, "art"]]) {
    const vector = [...Array(length - 1).fill("abandon"), last];
    const raw = new Uint8Array(length === 12 ? 16 : 32);
    assert.deepEqual(words(raw), vector);
    assert.deepEqual(recover(vector), raw);
    assert.equal(generate(length).length, raw.length);
    assert.throws(() => recover(Array(length).fill("abandon")));
  }
  assert.throws(() => generate(18));
  assert.throws(() => recover([...Array(17).fill("abandon"), "agent"]));
});

test("legacy derivation is reserved for 24 words and cannot be changed by editing a record", async () => {
  const pass = crypto.randomUUID();
  await assert.rejects(seal(generate(12), pass, 1));
  for (const version of [1, 2]) {
    const raw = generate(24);
    const record = await seal(raw, pass, version);
    const restored = await open(record, pass);
    assert.deepEqual(restored, raw);
    assert.equal(layout(restored), version);
    await assert.rejects(open({...record, version:3 - version}, pass));
  }
});

test("Monero sync shows completed blocks and derives ETA from this pass only", () => {
  const pass = {progress:"scan", origin:200, target:300, since:1000};
  const progress = (start, updated, now = updated) => syncProgress({...pass, start, updated}, now);
  assert.equal(progress(200, 1000).label, "0%");
  assert.equal(progress(210, 2000).estimate, "Estimating time…");
  assert.equal(progress(250, 11000).estimate, "About 10 sec left");
  assert.equal(progress(250, 11000, 31000).estimate, "Waiting for updates…");
  assert.equal(progress(260, 32000).label, "60%");
  assert.equal(progress(301, 35000).done, 100);
  assert.equal(progress(301, 35000).estimate, "Finishing scan…");
  assert.equal(syncProgress({...pass, start:200, extended:true}).extended, true);
  assert.equal(progress(100, 1000).total, undefined);
  assert.equal(syncProgress({progress:"scan", start:2, target:9}).total, undefined);
  assert.equal(syncProgress({progress:"verify"}).label, "Verifying");
  const one={...pass,start:200,target:201,updated:1000};
  assert.equal(syncProgress(one,1000).label,"Syncing");
  assert.equal(syncProgress(one,1000).total,undefined);
  assert.equal(syncProgress(one,21000).detail,"Still checking recent blocks…");
  assert.equal(syncProgress({...one,start:201},2000).label,"100%");
});
