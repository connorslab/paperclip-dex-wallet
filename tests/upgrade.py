"""Offline in-place archive upgrade. Never point this at an existing profile."""
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import tempfile
import time
from zipfile import ZipFile

root = Path(__file__).resolve().parents[1]
kind, previous = sys.argv[1:]
assert kind in ("chromium", "firefox")
name = f"paperclip-dex-wallet-{kind}.zip"
old, new = Path(previous).resolve() / name, root / "dist" / name
version = json.loads((root / "extension/manifest.json").read_bytes())["version"]
password = secrets.token_hex(24)
reservation = "sent-XBT-" + "ad" * 32 + ":0"

# Exercise the actual encrypted journal. No live inputs or signing grants.
seed = """async ([pass,key]) => {
  const v=await import('./vault.mjs'), r=await import('./recovery.mjs');
  const raw=v.generate(24), offer='ab'.repeat(28), bid='cd'.repeat(28);
  try{
    await v.storage(await v.seal(raw,pass));
    await r.operatorSession(raw,offer,{network:'main-v1-2',offer,revision:0,xmrVersion:1,
      approved:{offer,taker:'test',bid,kind:5,pay:'XBT',get:'XMR',send:'26589776',receive:'107422722329',lock:28800},
      local:'test',messages:[{id:bid}],stage:'chain lock pending',route:'nostr-peer',
      deadline:123456,receipt:'Submission uncertain'});
    await chrome.storage.local.set({[key]:'fe'.repeat(32)});
  }finally{raw.fill(0)}
  return true;
}"""
check = """async ([pass,key,version]) => {
  const v=await import('./vault.mjs'), r=await import('./recovery.mjs');
  const state=await chrome.storage.session.get(['swapUnlock','lockGrants']);
  if(chrome.runtime.getManifest().version!==version||state.swapUnlock||Object.keys(state.lockGrants??{}).length)return false;
  if((await chrome.storage.local.get(key))[key]!=='fe'.repeat(32))return false;
  const passbox=document.querySelector('#pass');
  if(!passbox||!document.body.innerText.includes('Unlock to recheck'))return false;
  passbox.value=pass;
  document.querySelector('#setup .actions .primary').click();
  const record=await v.storage();
  for(let i=0;i<200;i++){
    if(await v.unlocked(record)){
      const raw=await v.sessionRaw(record);
      try{
        const row=await r.operatorSession(raw,'ab'.repeat(28));
        return row.approved.bid==='cd'.repeat(28)&&row.deadline===123456&&
          row.stage==='chain lock pending'&&!row.resumeApproval&&
          !Object.keys((await chrome.storage.session.get('lockGrants')).lockGrants??{}).length;
      }finally{raw.fill(0)}
    }
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  return false;
}"""

def exercise(evaluate, initial):
    for _ in range(160):
        if evaluate("async ()=>!!document.querySelector(" + (
                "'#setup button')" if initial else "'#pass')&&document.body.innerText.includes('Unlock to recheck')"), []):
            break
        time.sleep(.1)
    else:
        raise RuntimeError("Wallet screen did not become ready")
    assert evaluate(seed if initial else check, [password, reservation, version])

def chromium(tmp):
    from playwright.sync_api import sync_playwright
    extension = tmp / "extension"
    exe = os.environ.get("CHROMIUM_BIN")
    with sync_playwright() as p:
        for archive in (old, new):
            if extension.exists():
                assert not extension.is_symlink() and extension.resolve() == tmp.resolve() / "extension"
                shutil.rmtree(extension)
            with ZipFile(archive) as z:
                z.extractall(extension)
            options = {"executable_path": exe} if exe else {"channel": "chromium"}
            with p.chromium.launch_persistent_context(str(tmp / "profile"), headless=True, **options,
                    args=[f"--load-extension={extension}", f"--disable-extensions-except={extension}",
                          "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"]) as browser:
                worker = next(iter(browser.service_workers), None) or browser.wait_for_event("serviceworker")
                page = browser.new_page()
                page.goto(worker.url.removesuffix("worker.js") + "wallet.html")
                exercise(page.evaluate, archive == old)

def firefox():
    from selenium import webdriver
    from selenium.webdriver.firefox.service import Service
    import websocket
    opts = webdriver.FirefoxOptions()
    opts.add_argument("-headless")
    opts.set_capability("webSocketUrl", True)
    if os.environ.get("FIREFOX_BIN"):
        opts.binary_location = os.environ["FIREFOX_BIN"]
    opts.set_preference("network.proxy.type", 1)
    for protocol in ("http", "ssl"):
        opts.set_preference("network.proxy." + protocol, "127.0.0.1")
        opts.set_preference("network.proxy." + protocol + "_port", 1)
    svc = Service(service_args=["--allow-system-access"])
    with webdriver.Firefox(options=opts, service=svc) as driver:
        ws = websocket.create_connection(driver.capabilities["webSocketUrl"], timeout=55, suppress_origin=True)
        def evaluate(code, args):
            ws.send(json.dumps({"id": 1, "method": "script.evaluate", "params": {
                "expression": "(" + code + ")(" + json.dumps(args) + ")",
                "target": {"context": driver.current_window_handle}, "awaitPromise": True}}))
            reply = json.loads(ws.recv())["result"]
            if reply.get("type") != "success":
                raise RuntimeError("Extension evaluation failed")
            return reply["result"]["value"]
        try:
            for archive in (old, new):
                driver.get("about:blank")
                aid = driver.install_addon(str(archive), temporary=True)
                assert aid == "wallet@dex.paperclip-xbt.xyz"
                with driver.context("chrome"):
                    ids = driver.execute_script("return Services.prefs.getStringPref('extensions.webextensions.uuids')")
                driver.get("moz-extension://" + json.loads(ids)[aid] + "/wallet.html")
                exercise(evaluate, archive == old)
        finally:
            ws.close()

if kind == "chromium":
    with tempfile.TemporaryDirectory() as tmp:
        chromium(Path(tmp))
else:
    firefox()
print(kind, "encrypted journal, deadline, reservation and locked session survived upgrade to", version)
