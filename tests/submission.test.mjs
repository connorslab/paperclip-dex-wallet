import test from "node:test";
import assert from "node:assert/strict";
import {Monitor, RefreshRequired} from "../extension/monitor.mjs";
import {recordSubmission} from "../extension/engine.mjs";

const raw = "0200000001" + "11".repeat(32) + "0000000000ffffffff01e803000000000000160014" + "22".repeat(20) + "00000000";

test("retry only if the tip changed before calling the regtest transport", async () => {
  const state = {approved: {pay: "BTC", get: "XBT"}};
  let saved, calls = 0;
  const reserve = () => recordSubmission(state, "claim", "XBT", raw, async () => {
    saved = structuredClone(state);
  });
  const monitor = new Monitor("XBT", async (_, method) => {
    if (method === "getrawmempool") return [];
    assert.equal(method, "getblockchaininfo");
    return {chain: "regtest", bestblockhash: "a"};
  }, 1, 6, async () => {
    calls++;
    assert.equal(saved.submissions.claim.raw, raw);
    return null;
  });
  monitor.blocks = [{hash: "a"}];
  monitor.find = () => null;
  monitor.stable = async () => {};
  monitor.freshTip = async () => { throw new RefreshRequired("Local chain changed"); };
  await assert.rejects(monitor.submit(raw, reserve), /Local chain changed/);
  assert.equal(calls, 0);
  assert.equal(saved.submissions.claim, undefined);
  monitor.freshTip = async () => {};
  await assert.rejects(monitor.submit(raw, reserve), /Submission outcome unknown/);
  await assert.rejects(monitor.submit(raw, reserve), /Submission outcome unknown/);
  assert.equal(calls, 1);
});
