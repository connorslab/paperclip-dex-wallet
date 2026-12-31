"""Read the bounds of the published ZIP as data. Never execute downloaded code."""
import json
import re
import sys
from zipfile import ZipFile

with ZipFile(sys.argv[1]) as archive:
    def read(name):
        if archive.getinfo(name).file_size > 100000:
            raise ValueError("Unexpected module size")
        return archive.read(name).decode("utf-8")
    version = json.loads(read("manifest.json"))["version"]
    if not isinstance(version, str) or not re.fullmatch(r"[0-9]+(?:\.[0-9]+){1,3}", version):
        raise ValueError("Invalid published version")
    base = read("browser-net/headers.mjs")
    ltc = read("browser-ltc/headers.mjs")
    btc, xbt = re.search(r"minimum = \{BTC:(\d+), XBT:(\d+),", base).groups()
    x_epochs, b_epochs = re.search(r'coin==="XBT"\?(\d+):(\d+)\)\*2016-1', base).groups()
    pin, epochs = re.search(r"RECENT=(\d+), END=RECENT\+(\d+)\*2016-1", ltc).groups()
    limits = {name: int(start) + int(n) * 2016 - 1 for name, start, n in
              [("BTC", btc, b_epochs), ("XBT", xbt, x_epochs), ("LTC", pin, epochs)]}
    print(json.dumps(dict(version=version, limits=limits)))
