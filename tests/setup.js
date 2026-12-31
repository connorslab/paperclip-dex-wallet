async () => {
  // Run only on the packaged Connections page in a disposable browser profile.
  const id = key => document.getElementById(key);
  const button = id("test-route"), pair = id("check-route"), note = id("route-state");
  const original = globalThis.paperclip;
  let result = {ready:true}, offline = false, calls = 0;
  globalThis.paperclip = {dispatch: async (msg,progress) => {
    calls++;
    if (msg.type === "wallet-readiness") {
      progress("backup","passed");
      if(msg.get==="XMR")progress("monero",result.ready?"passed":"failed");
      if(result.ready)progress("tips","passed");
      return result;
    }
    if (msg.op !== "test" || !msg.endpoint) throw Error("unexpected server request");
    return offline && msg.coin === "BTC" ? {error:"offline"} : {height:123};
  }};
  const run = async text => {
    button.click();
    for (let i=0; button.disabled && i<100; i++) await new Promise(done=>setTimeout(done,20));
    if (button.disabled || pair.disabled || !note.textContent.includes(text)) throw Error(text);
  };
  try {
    for(const [coin,pair] of [["BTC","ACINQ → BlueWallet"],["XBT","Lazarus → Kilombino"]]){
      const card=id(coin).closest("section");
      const mode=id(coin+"-mode");
      if(!card.innerText.includes(pair))throw Error(coin+" backup order");
      for(const value of ["custom","default"]){
        mode.value=value;
        mode.dispatchEvent(new Event("change"));
        if(card.innerText.includes(pair)!==(value==="default"))throw Error(coin+" private connection");
      }
    }
    await id("save").onclick();
    pair.value = "XBT-BTC";
    document.querySelector(".setup-check").open = true;
    button.focus();
    await run("Checks passed");
    const states=()=>Array.from(id("route-checks").querySelectorAll("strong"),el=>el.dataset.state).join();
    if(states()!=="passed,passed,passed,passed")throw Error("success checklist");
    if (document.activeElement !== button) throw Error("lost keyboard focus");
    if (calls !== 3) throw Error("check both servers");
    offline = true;
    await run("saved BTC");
    if(states()!=="passed,failed,passed,passed")throw Error("server checklist");
    pair.value = "XBT-XMR";
    pair.dispatchEvent(new Event("change"));
    if (note.textContent||states()) throw Error("previous pair");
    result = {ready:false,reason:"xmr-nodes"};
    await run("two synced nodes");
    if(states()!=="passed,passed,failed,skipped")throw Error("Monero checklist");
    result = {ready:false,reason:"xmr"};
    await run("Public RPC");
    id("BTC-mode").value = "custom";
    id("BTC-mode").dispatchEvent(new Event("change"));
    if (note.textContent||states()) throw Error("stale result");
    const before = calls;
    await run("Save changes");
    if (calls !== before) throw Error("unsaved server request");
    const mode = id("xmr-mode"), probe = id("xmr-test"), replies = [];
    globalThis.paperclip = {dispatch: () => new Promise(resolve => replies.push(resolve))};
    probe.click();
    for (const value of ["us.node.monero.one", "default"]) {
      mode.value = value;
      mode.dispatchEvent(new Event("change"));
    }
    probe.click();
    if (replies.length !== 2) throw Error("Monero connection retry");
    replies[1]({server:"new.example.test",height:200});
    await Promise.resolve();
    replies[0]({server:"old.example.test",height:100});
    await Promise.resolve();
    if (!id("xmr-result").textContent.includes("new.example.test")) throw Error("stale Monero response");
    // Returning to a previous endpoint must not revive a pending check.
    const test = id("XBT").nextElementSibling;
    const pending = test.onclick();
    for(let i=0;i<100&&replies.length<3;i++)await new Promise(done=>setTimeout(done,10));
    for (const value of ["custom", "default"]) {
      id("XBT-mode").value = value;
      id("XBT-mode").dispatchEvent(new Event("change"));
    }
    if (test.disabled || replies.length !== 3) throw Error("Electrum retry");
    const retry = test.onclick();
    for(let i=0;i<100&&replies.length<4;i++)await new Promise(done=>setTimeout(done,10));
    if(replies.length!==4)throw Error("missing retry");
    replies[2]({height:100});
    await pending;
    if (!test.disabled || !id("XBT-result").textContent.includes("Checking")) throw Error("stale Electrum response");
    replies[3]({height:200,provider:"Lazarus"});
    await retry;
    if (test.disabled || !id("XBT-result").textContent.includes("Lazarus · Block 200")) throw Error("latest Electrum response");
    return "passed";
  } catch (e) {
    return "setup check failed at " + e.message;
  } finally {
    globalThis.paperclip = original;
  }
}
