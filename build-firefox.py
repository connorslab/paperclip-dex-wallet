"""Build the Firefox package from the same extension as Chromium. Python 3.11+."""
from pathlib import Path
import hashlib
import json
import re
import sys
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED
from check_version import check_version

APP = "wallet@dex.paperclip-xbt.xyz"
SCRIPTS = ["runtime.js", "calc.js", "offer.js", "recipient.js", "worker.js",
           "servers.js", "watch.js", "operator-deposit.js"]

def convert(name, data):
    if name == "manifest.json":
        manifest = json.loads(data)
        assert manifest.pop("key")
        assert manifest.pop("externally_connectable")["matches"] == manifest["content_scripts"][0]["matches"]
        assert manifest["background"] == {"service_worker": "worker.js"}
        manifest["content_scripts"][0]["js"]=["bridge.js"]
        if 'offscreen' in manifest['permissions']:
            manifest['permissions'].remove('offscreen')
        manifest["background"] = {"scripts": SCRIPTS}
        manifest["browser_specific_settings"] = {"gecko": {
            "id": APP,
            "strict_min_version": "140.0",
            "data_collection_permissions": {"required": ["financialAndPaymentInfo", "personalCommunications", "websiteContent"]},
        }}
        return (json.dumps(manifest, indent=2) + "\n").encode()
    if name.startswith(("browser-xmr/", "browser-joint/")) or not name.endswith((".js", ".mjs")):
        return data
    s = data.decode()
    if name == "worker.js":
        # MV3 event pages load the same classic scripts in manifest order.
        s, n = re.subn(r'^(?:if\(typeof importScripts==="function"\))?importScripts\([^\n]*\);$', '', s, flags=re.M)
        assert n == 2 and "importScripts(" not in s
        # Firefox uses the isolated bridge exclusively.
        s, n = re.subn(r'chrome\.runtime\.onMessageExternal\?\.addListener\(.*?\n\}\);', '', s, flags=re.S)
        assert n == 1
    if name == "operator-deposit.js":
        s=s.replace('if(sender.frameId!==undefined||sender.tab||!chrome.runtime.getContexts)return;', '''if(sender.frameId!==undefined||sender.tab)return;
    if(!browser.runtime.getContexts){
      const popups=browser.extension.getViews({type:'popup'});
      if(popups.filter(w=>w.top===w&&w.location.href===sender.url).length!==1)return;
      routeDeposit(message).then(reply,()=>reply("unknown"));
      return true;
    }''')
    # The Firefox chrome namespace exposes callback methods. Use its promise API.
    return re.sub(r'\bchrome(?=\??\.)', 'browser', s).encode()

def build(src, dest):
    check_version(src)
    assert all((src / item).is_file() for item in SCRIPTS)
    with ZipFile(dest, "w") as z:
        for p in sorted(src.rglob("*"), key=lambda path: tuple(part.lower() for part in path.parts)):
            if p.is_symlink():
                raise ValueError("Refusing symlink")
            if not p.is_file():
                continue
            name = p.relative_to(src).as_posix()
            info = ZipInfo("bridge.js" if name=="operator-review.js" else name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            z.writestr(info, convert(name, p.read_bytes()), compress_type=ZIP_DEFLATED)
    print(hashlib.sha256(dest.read_bytes()).hexdigest(), dest.name)

if __name__ == "__main__":
    base = Path(__file__).resolve().parent
    build(base / "extension", Path(sys.argv[1]) if len(sys.argv) > 1 else base.parent / "paperclip-dex-wallet-firefox.zip")
