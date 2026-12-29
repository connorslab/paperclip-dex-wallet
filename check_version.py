"""Fail before writing an archive if a wallet entry point rejects its own version."""
import json
import re


def check_version(src):
    version = json.loads((src / "manifest.json").read_bytes())["version"]
    for name in ("wallet.js", "popup.js"):
        source = (src / name).read_text(encoding="utf-8")
        match = re.search(r"^const operator\s*=\s*(\[[^\n]+?\])\.includes\(", source, re.M)
        if not match or version not in json.loads(match[1]):
            raise ValueError(f"{name} does not enable wallet sessions for {version}")
