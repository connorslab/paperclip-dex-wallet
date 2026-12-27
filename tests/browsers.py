"""Exercise the packaged extensions, without a real wallet or a network backend."""
import json
import os
import sys
import tempfile
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
test = (root / "tests/browser.js").read_text(encoding="utf-8")
setup = (root / "tests/setup.js").read_text(encoding="utf-8")
target = sys.argv[1]
assert target in ("chromium", "firefox")
package = root / "dist" / f"paperclip-dex-wallet-{target}.zip"
screens = ("settings", "popup", "wallet")
check = """typeof globalThis.paperclip?.dispatch === "function" &&
 !/[�□ÃÂ]|desktop helper|WSL2|Linux components/i.test(document.body.innerText) &&
 (!location.pathname.endsWith("/settings.html") ||
   (document.querySelectorAll("#check-route option").length === 14 &&
    document.querySelectorAll("#servers label img, #xmr-settings label img").length === 4 &&
    ["BTC","XBT","LTC"].every(coin => document.querySelector('label[for="'+coin+'"]')?.textContent === coin) &&
    document.getElementById("xmr-mode").value === "default" &&
    document.getElementById("BTC")?.value === "bitcoin.stackwallet.com" &&
    document.getElementById("XBT")?.value === "pool.paperclip-xbt.xyz")) &&
 [...document.images].every(i=>!i.complete||i.naturalWidth)"""

# The browser package must carry the complete XMR engine without an OS bridge.
with zipfile.ZipFile(package) as archive:
    files = set(archive.namelist())
    assert {"browser-xmr/monero.mjs", "browser-xmr/worker.mjs",
            "browser-joint/settlement.mjs", "xmr-dleag.mjs"} <= files
    for name in files:
        assert not name.endswith((".exe",".cmd",".bat",".dll",".sh",".ps1",".py"))
        if name.endswith((".js",".mjs",".html",".json")):
            data = archive.read(name)
            for token in (b"nativeMessaging", b"connectNative", b"sendNativeMessage",
                          b"desktop helper", b"WSL2 components", b"Linux components"):
                assert token not in data, name

def chromium():
    from playwright.sync_api import sync_playwright

    with tempfile.TemporaryDirectory() as profile, sync_playwright() as p:
        extension = Path(profile) / "extension"
        with zipfile.ZipFile(package) as archive:
            archive.extractall(extension)
        options = {"channel": "chromium"}
        if os.environ.get("CHROMIUM_BIN"):
            options = {"executable_path": os.environ["CHROMIUM_BIN"]}
        with p.chromium.launch_persistent_context(
            str(Path(profile) / "profile"), headless=True, **options,
            args=[f"--load-extension={extension}", f"--disable-extensions-except={extension}",
                  "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND"]
        ) as browser:
            worker = next(iter(browser.service_workers), None) or browser.wait_for_event("serviceworker")
            base = worker.url.removesuffix("worker.js")
            page = browser.new_page()
            for name in screens:
                page.goto(base + name + ".html")
                # Evaluate in the isolated test harness. The extension CSP disallows eval.
                for _ in range(200):
                    if page.evaluate("() => (" + check + ")"):
                        break
                    page.wait_for_timeout(50)
                else:
                    raise AssertionError(name)
                if name == "settings":
                    assert page.evaluate(setup) == "passed"
            page.wait_for_selector("text=Create wallet")
            return page.evaluate(test)

def firefox():
    from selenium import webdriver
    from selenium.webdriver.support.ui import WebDriverWait

    options = webdriver.FirefoxOptions()
    options.add_argument("-headless")
    if os.environ.get("FIREFOX_BIN"):
        options.binary_location = os.environ["FIREFOX_BIN"]
    aid = "wallet@dex.paperclip-xbt.xyz"
    options.set_preference("network.proxy.type", 1)
    options.set_preference("network.proxy.https", "127.0.0.1")
    options.set_preference("network.proxy.https_port", 1)
    options.set_preference("datareporting.healthreport.uploadEnabled", False)
    os.environ["SE_AVOID_STATS"] = "true"
    # Firefox disallows direct WebDriver navigation to extension URLs.
    # First check that the unmodified ZIP installs. For the isolated test copy,
    # add a launcher that opens the real extension pages inside Firefox.
    with tempfile.TemporaryDirectory() as tmp, webdriver.Firefox(options=options) as browser:
        print("Firefox",browser.capabilities["browserVersion"],flush=True)
        browser.set_page_load_timeout(25)
        browser.set_script_timeout(120)
        assert browser.install_addon(str(package), temporary=True) == aid
        browser.uninstall_addon(aid)
        fixture = Path(tmp) / "fixture.zip"
        with zipfile.ZipFile(package) as source, zipfile.ZipFile(fixture, "w") as z:
            for name in source.namelist():
                data=source.read(name)
                if name=="manifest.json":
                    m=json.loads(data)
                    m["background"]["scripts"].append("launch.js")
                    data=json.dumps(m)
                if name in (p+".html" for p in screens):
                    data=data.replace(b"</body>",b'<script src="fixture.js"></script></body>')
                z.writestr(name,data)
            z.writestr("fixture.js", """
              window.addEventListener("load",async () => {
                if (document.hidden)
                  await new Promise(done => document.addEventListener("visibilitychange", done, {once:true}));
                const wallet=location.pathname==="/wallet.html";
                for(let i=0; i<200; i++){
                  if(("""+check+""") && (!wallet||document.body.innerText.includes("Create wallet"))){
                    const status=wallet ? await ("""+test+""")() :
                      location.pathname==="/settings.html" ? await ("""+setup+""")() : "passed";
                    location.hash=encodeURIComponent(status);
                    return;
                  }
                  await new Promise(done=>setTimeout(done,100));
                }
                location.hash="screen-failed";
              });
            """)
            # Dynamically launch one tab for each entry point, once in this
            # temporary profile. The shipping manifest never opens test tabs.
            z.writestr("launch.js", """
              browser.runtime.onInstalled.addListener(async () => {
                for(const page of ["settings","popup","wallet"])
                  await browser.tabs.create({active:false, url:browser.runtime.getURL(page+".html")});
              });
            """)
        wait = WebDriverWait(browser, 25)
        assert browser.install_addon(str(fixture), temporary=True)==aid
        wait.until(lambda d:len(d.window_handles)>=4)
        from urllib.parse import unquote
        # Finish each screen before switching. Hiding the wallet cancels restore.
        checked = set()
        for handle in browser.window_handles:
            browser.switch_to.window(handle)
            url = browser.current_url
            if not url.startswith("moz-extension:"):
                continue
            name = url.split("#")[0].rsplit("/", 1)[1].removesuffix(".html")
            checked.add(name)
            print("Check",name,flush=True)
            url = WebDriverWait(browser, 120).until(lambda d: d.current_url if "#" in d.current_url else False)
            status = unquote(url.split("#",1)[1])
            if status != "passed":
                return name + " " + status
        assert checked == set(screens), checked
        return "passed"

result = chromium() if target == "chromium" else firefox()
print(target, sys.platform, result)
assert result == "passed"
