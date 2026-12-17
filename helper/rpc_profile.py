"""Load locally configured full-node access. Only coin selection crosses the bridge."""
import json
import os
from pathlib import Path
import re


def rpc_profile(coin):
    base = Path(os.environ["LOCALAPPDATA"])
    if coin not in ("BTC", "XBT", "LTC") or not base.is_absolute():
        raise ValueError()
    profile = base / "PaperclipDEX" / "Wallet-v1" / "rpc" / (coin + ".json")
    config = json.loads(profile.read_text(encoding="utf-8-sig"))
    port = config["port"]
    path = Path(config["cookie"])
    if (type(port) is not int or not 1024 <= port <= 65535 or
            not path.is_absolute() or str(path).startswith(("\\\\", "//"))):
        raise ValueError()
    with path.open("rb") as source:
        cookie = source.read(257)
    if len(cookie) > 256 or not re.fullmatch(rb"__cookie__:[!-~]+(?:\r?\n)?", cookie):
        raise ValueError()
    return port, cookie.strip()
