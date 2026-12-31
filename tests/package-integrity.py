"""Verify the exact release archives, including Firefox's build conversions."""
from pathlib import Path
from zipfile import ZipFile
import hashlib
import runpy
import sys

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root))
convert = runpy.run_path(str(root / "build-firefox.py"))["convert"]
src = root / "extension"
files = {p.relative_to(src).as_posix(): p.read_bytes() for p in src.rglob("*") if p.is_file()}
dist = root / "dist"
record = []
for browser in ("chromium", "firefox"):
    archive = dist / ("paperclip-dex-wallet-" + browser + ".zip")
    expected = files if browser == "chromium" else {
        ("bridge.js" if name == "operator-review.js" else name): convert(name, data)
        for name, data in files.items()
    }
    with ZipFile(archive) as z:
        if sorted(z.namelist()) != sorted(expected):
            raise ValueError("Unexpected file list in " + archive.name)
        for name, data in expected.items():
            if z.read(name) != data:
                raise ValueError("Archive differs at " + name)
    record.append(hashlib.sha256(archive.read_bytes()).hexdigest() + "  " + archive.name)
if (dist / "SHA256SUMS").read_text().splitlines() != record:
    raise ValueError("Digest mismatch")
print("Both packages match the tested source and SHA256SUMS.")
