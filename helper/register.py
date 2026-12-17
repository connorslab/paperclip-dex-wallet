"""Install or remove this per-user Chrome native host on Windows."""
import argparse
import json
import os
from pathlib import Path
import sys

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))
from bridge import ORIGIN

NAME = "xyz.paperclip.dex_wallet"
KEY = "Software\\Google\\Chrome\\NativeMessagingHosts\\" + NAME


def check_package():
    """Offline import check, without launching network or wallet operations."""
    if sys.version_info < (3, 11):
        raise SystemExit("Use Python 3.11 or newer.")
    from host import query
    from wallet_node import query_wallet
    from monero_wallet import linked
    from operator_ltc import nodes as litecoin
    from nostr_peer import exchange
    from witness import nodes, readiness as witness_ready
    from xmr_support import handle, readiness as xmr_ready
    if not all(map(callable, (query, query_wallet, linked, litecoin, exchange, nodes,
                               handle, witness_ready, xmr_ready))):
        raise SystemExit("Incomplete helper package.")
    for name in ("xmr_check.py", "xmr_runtime.py", "xmr_dleag.py"):
        # These run on Linux. Validate their presence and syntax only.
        compile((BASE / name).read_bytes(), name, "exec")


def files_for(folder):
    launcher = folder / (NAME + ".cmd")
    manifest = folder / (NAME + ".json")
    spec = dict(name=NAME, type="stdio", description="Paperclip DEX wallet",
                path=str(launcher), allowed_origins=[ORIGIN])
    # Keep paths quoted. Percent signs expand even inside quotes in batch files.
    exe = sys.executable.replace("%", "%%")
    script = str(BASE / "bridge.py").replace("%", "%%")
    batch = ('@echo off\r\nsetlocal DisableDelayedExpansion\r\n'
             'chcp 65001 >nul || exit /b 1\r\n'
             f'"{exe}" -IBS "{script}" %*\r\n')
    return {launcher: batch.encode("utf-8"), manifest: json.dumps(spec).encode("utf-8")}


def register(registry, folder, remove=False):
    files = files_for(folder)
    manifest = folder / (NAME + ".json")
    root = registry.HKEY_CURRENT_USER
    try:
        key = registry.OpenKey(root, KEY)
    except FileNotFoundError:
        if remove:
            raise SystemExit("No registration found.")
    else:
        with key:
            if not remove:
                raise SystemExit("Host already registered. Remove it before reinstalling.")
            if registry.QueryValueEx(key, "") != (str(manifest), registry.REG_SZ):
                raise SystemExit("Different host registration. Left unchanged.")
        registry.DeleteKey(root, KEY)
        for path, content in files.items():
            if path.is_file() and path.read_bytes() == content:
                path.unlink()
        return

    folder.mkdir(parents=True, exist_ok=True)
    created = []
    try:
        for path, content in files.items():
            with path.open("xb") as output:
                created.append(path)
                output.write(content)
        with registry.CreateKey(root, KEY) as key:
            registry.SetValueEx(key, "", 0, registry.REG_SZ, str(manifest))
    except Exception:
        for path in created:
            path.unlink(missing_ok=True)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("check", "install", "remove"))
    args = parser.parse_args()
    if args.action != "remove":
        try:
            check_package()
        except (ImportError, OSError, SyntaxError) as error:
            raise SystemExit(f"Helper check failed. Extract the complete package. {error}") from None
    if args.action == "check":
        print("Native helper imports passed. No registration performed.")
        return
    if sys.platform != "win32":
        parser.error("Chrome registration requires Windows.")
    import winreg
    base = Path(os.environ["LOCALAPPDATA"])
    if not base.is_absolute():
        parser.error("Local application data directory unavailable.")
    register(winreg, base / "PaperclipDEX" / "Wallet-v1" / "Chrome", args.action == "remove")
    print("Removed." if args.action == "remove" else "Installed for Chrome.")


if __name__ == "__main__":
    main()
