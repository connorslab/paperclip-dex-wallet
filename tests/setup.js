async () => {
  // Run only on the packaged Connections page in a disposable browser profile.
  const id = key => document.getElementById(key);
  const button = id("test-route"), pair = id("check-route"), note = id("route-state");
  const original = globalThis.paperclip;
  let result = {ready:true}, offline = false, calls = 0;
  globalThis.paperclip = {dispatch: async msg => {
    calls++;
    if (msg.type === "wallet-readiness") return result;
    if (msg.op !== "test" || !msg.endpoint) throw Error("unexpected server request");
    return offline && msg.coin === "BTC" ? {error:"offline"} : {height:123};
  }};
  const run = async text => {
    button.click();
    for (let i=0; button.disabled && i<100; i++) await new Promise(done=>setTimeout(done,20));
    if (button.disabled || pair.disabled || !note.textContent.includes(text)) throw Error(text);
  };
  try {
    pair.value = "XBT-BTC";
    document.querySelector(".setup-check").open = true;
    button.focus();
    await run("Checks passed");
    if (document.activeElement !== button) throw Error("lost keyboard focus");
    if (calls !== 3) throw Error("check both servers");
    offline = true;
    await run("saved BTC");
    pair.value = "XBT-XMR";
    pair.dispatchEvent(new Event("change"));
    if (note.textContent) throw Error("previous pair");
    result = {ready:false,reason:"xmr-nodes"};
    await run("two synced nodes");
    result = {ready:false,reason:"xmr"};
    await run("Public RPC");
    id("BTC-mode").value = "custom";
    id("BTC-mode").dispatchEvent(new Event("change"));
    if (note.textContent) throw Error("stale result");
    const before = calls;
    await run("Save changes");
    if (calls !== before) throw Error("unsaved server request");
    return "passed";
  } catch (e) {
    return "setup check failed at " + e.message;
  } finally {
    globalThis.paperclip = original;
  }
}
