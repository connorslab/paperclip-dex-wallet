"""Read-only full-node witnesses for the native bridge. See witness.md."""

from base64 import b64encode
from contextlib import contextmanager
from decimal import Decimal
from hashlib import sha256
from http.client import HTTPConnection
import json
from queue import Empty, Queue
import re
from threading import Thread
import time

from headers import CHECKPOINTS, check_headers, extended_hash, reward_floor, target_of

_READ = frozenset({
    "getblockchaininfo", "getblockheader", "getblockhash", "getblock",
    "gettxout", "getrawtransaction", "getrawmempool", "getmempoolinfo",
    "estimatesmartfee", "getnetworkinfo",
})
_COINS = ("BTC", "XBT")
_SCAN = ("xbt-lock-scan", "xbt-lock-preview")
_HASH = re.compile("[0-9a-f]{64}")


def _require(condition):
    if not condition:
        raise ValueError("Witness verification failed")


def _hash(value):
    _require(type(value) is str and _HASH.fullmatch(value))
    return value


def _integer(value, low=0, high=9_999_999):
    _require(type(value) is int and low <= value <= high)
    return value


def _validate(req):
    _require(type(req) is dict and type(req.get("type")) is str)
    kind = req["type"]
    if kind == "tips":
        _require(len(req) == 1)
        return None
    if kind in _SCAN:
        anchor = req.get("anchor")
        _require(set(req) == {"type", "script", "anchor"} and type(anchor) is dict
                 and set(anchor) == {"height", "hash"} and type(req["script"]) is str
                 and re.fullmatch("0014[0-9a-f]{40}", req["script"]))
        _integer(anchor["height"], CHECKPOINTS["XBT"][0])
        _hash(anchor["hash"])
        return "XBT"
    keys = {"type", "txid", "index"}
    if kind == "swap-confirmations":
        keys.add("coin")
        coin = req.get("coin")
        _require(coin in ("BTC", "XBT", "LTC"))
    else:
        _require(kind in ("btc-output", "xbt-output", "ltc-output",
                          "btc-spend", "xbt-spend", "ltc-spend"))
        coin = kind[:3].upper()
        if kind.endswith("-spend"):
            keys.add("height")
            _integer(req.get("height"), 1)
    _require(set(req) == keys)
    _hash(req["txid"])
    _integer(req["index"], 0, 65535)
    return coin


@contextmanager
def _rpc(coin, deadline):
    # Only the installed profile can select a port. No proxy or redirects.
    from rpc_profile import rpc_profile
    port, cookie = rpc_profile(coin)
    _integer(port, 1024, 65535)
    _require(type(cookie) is bytes and cookie.startswith(b"__cookie__:")
             and len(b"__cookie__:") < len(cookie) < 256)
    headers = {"Content-Type": "application/json",
               "Authorization": "Basic " + b64encode(cookie).decode("ascii")}
    conn = HTTPConnection("127.0.0.1", port)
    serial = 0

    def call(method, *params):
        nonlocal serial
        _require(method in _READ)
        remaining = deadline - time.monotonic()
        _require(remaining > 0)
        conn.timeout = min(6, remaining)
        if conn.sock is not None:
            conn.sock.settimeout(conn.timeout)
        serial += 1
        body = json.dumps(dict(id=serial, method=method, params=params))
        conn.request("POST", "/", body, headers)
        response = conn.getresponse()
        _require(response.status == 200)
        limit = 32_000_000 if method == "getblock" else 4_000_000
        length = response.length
        _require(length is None or length <= limit)
        raw = response.read(limit + 1)
        _require(len(raw) <= limit and (length is None or len(raw) == length))
        obj = json.loads(raw, parse_float=Decimal)
        _require(type(obj) is dict and type(obj.get("id")) is int
                 and obj["id"] == serial and obj["error"] is None)
        return obj["result"]

    try:
        yield call
    finally:
        conn.close()


def _sha256d(data):
    return sha256(sha256(data).digest()).digest()


def _header(rpc, coin, height, block):
    value = rpc("getblockheader", _hash(block), False)
    width = 164 if coin == "XBT" else 80
    _require(type(value) is str and len(value) == width * 2)
    raw = bytes.fromhex(value)
    _require(len(raw) == width)
    if coin == "XBT":
        _require(raw[3] & 128 and int.from_bytes(raw[128:132], "little") == height)
        digest = extended_hash(raw)
    else:
        digest = _sha256d(raw)[::-1].hex()
    _require(digest == block and int(digest, 16) <= target_of(int.from_bytes(raw[72:76], "little")))
    return raw


def _sats(value):
    _require(type(value) in (int, Decimal) and 0 <= value <= 21_000_000)
    if type(value) is Decimal:
        _require(value.as_tuple().exponent >= -8)
    return int(value * 100_000_000)


def _merkle(ids, header, position=0):
    _require(type(ids) is list and 0 <= position < len(ids) <= 100_000)
    level = [bytes.fromhex(_hash(t))[::-1] for t in ids]
    _require(len(set(level)) == len(level))
    branch = []
    while len(level) > 1:
        if len(level) % 2:
            level.append(level[-1])
        branch.append(level[position ^ 1][::-1].hex())
        level = [_sha256d(a + b) for a, b in zip(level[::2], level[1::2])]
        position //= 2
    _require(level[0] == header[36:68])
    return branch


def _transaction(tx, txid, coinbase):
    """Bind every reported output to the stripped serialization and txid."""
    _require(tx["txid"] == txid and type(tx["hex"]) is str
             and 0 < len(tx["hex"]) <= 8_000_000 and re.fullmatch("[0-9a-f]+", tx["hex"]))
    raw = bytes.fromhex(tx["hex"])
    offset = 0

    def take(size):
        nonlocal offset
        offset += size
        _require(offset <= len(raw))
        return raw[offset - size:offset]

    def count():
        tag = take(1)[0]
        if tag < 253:
            return tag
        width = (2, 4, 8)[tag - 253]
        n = int.from_bytes(take(width), "little")
        _require((253, 65536, 1 << 32)[tag - 253] <= n <= len(raw))
        return n

    version = take(4)
    witness = raw[4:5] == b"\x00"
    if witness:
        _require(take(2) == b"\x00\x01")
    start = offset
    inputs = count()
    _require(inputs > 0 and len(tx["vin"]) == inputs
             and ("coinbase" in tx["vin"][0]) == coinbase)
    for _ in range(inputs):
        null = take(36) == bytes(32) + b"\xff" * 4
        _require(null == coinbase and (not null or inputs == 1))
        take(count())
        take(4)
    outputs = tx["vout"]
    _require(type(outputs) is list and len(outputs) == count() > 0)
    total = 0
    for i, out in enumerate(outputs):
        amount = int.from_bytes(take(8), "little")
        total += amount
        _require(_integer(out["n"]) == i and amount == _sats(out["value"])
                 and total <= 2_100_000_000_000_000
                 and take(count()).hex() == out["scriptPubKey"]["hex"])
    end = offset
    if witness:
        nonempty = False
        for _ in range(inputs):
            items = count()
            nonempty |= items != 0
            for _ in range(items):
                take(count())
        _require(nonempty)
    stripped = version + raw[start:end] + take(4)
    _require(offset == len(raw) and _sha256d(stripped)[::-1].hex() == txid)
    return outputs


def _view(row, tip):
    _require(type(row) is dict and row["bestblock"] == tip and type(row["coinbase"]) is bool)
    return _integer(row["confirmations"])


def _output(rpc, info, coin, req):
    txid, index = req["txid"], req["index"]
    tip, top = info["bestblockhash"], info["blocks"]
    height = req.get("height")
    discover = height is None
    floor = CHECKPOINTS[coin][0]
    if discover:
        initial = rpc("gettxout", txid, index, True)
        height = top - _view(initial, tip) + 1
        if initial["coinbase"]:
            floor = reward_floor(coin)
    depth = top - height + 1
    _require(height >= floor and depth >= 6)
    block = _hash(rpc("getblockhash", height))
    origin = _header(rpc, coin, height, block)
    parent = _hash(rpc("getblockhash", height - 1))
    _require(origin[4:36][::-1].hex() == parent)
    parent_mtp = _integer(rpc("getblockheader", parent)["mediantime"], 1, 0xffffffff)
    tip_mtp = _integer(info["mediantime"], parent_mtp, 0xffffffff)
    data = rpc("getblock", block, 1)
    ids = data["tx"]
    _require(data["hash"] == block and _integer(data["height"]) == height
             and _integer(data["confirmations"]) == depth and type(ids) is list
             and _integer(data["nTx"]) == len(ids) and txid in ids)
    pos = ids.index(txid)
    _require(pos > 0 or discover)
    branch = _merkle(ids, origin, pos)
    tx = rpc("getrawtransaction", txid, 1, block)
    _require(tx["blockhash"] == block and _integer(tx["confirmations"]) == depth)
    outputs = _transaction(tx, txid, pos == 0)
    _require(index < len(outputs))
    out = outputs[index]
    script = out["scriptPubKey"]["hex"]
    views = []
    for pool in (False, True):
        row = rpc("gettxout", txid, index, pool)
        if row is not None:
            _require(_view(row, tip) == depth and row["coinbase"] == (pos == 0)
                     and row["scriptPubKey"]["hex"] == script
                     and _sats(row["value"]) == _sats(out["value"]))
        views.append(row is not None)
    _require(views[0] or not views[1])
    if discover:
        _require(all(views) and initial["coinbase"] == (pos == 0)
                 and initial["scriptPubKey"]["hex"] == script
                 and _sats(initial["value"]) == _sats(out["value"]))
    return dict(origin=origin.hex(), txid=txid, block=block, depth=depth, raw=tx["hex"],
                index=index, script=script, amount=str(_sats(out["value"])), coinbase=pos == 0,
                parentMtp=parent_mtp, tipMtp=tip_mtp, branch=branch, pos=pos, utxo=views)


def _scan(rpc, info, req):
    # Scan every output, including locks already spent in a later transaction.
    top, tip = info["blocks"], info["bestblockhash"]
    anchor, script = req["anchor"], req["script"]
    preview = req["type"] == "xbt-lock-preview"
    start, block = anchor["height"], anchor["hash"]
    _require(0 <= top - start <= 2048 and rpc("getblockhash", start) == block)
    matches = []
    amounts = []

    def inspect(tx, txid, height, coinbase=False):
        for out in _transaction(tx, txid, coinbase):
            if out["scriptPubKey"]["hex"] == script:
                _require(len(matches) < 65536)
                matches.append(dict(txid=txid, index=_integer(out["n"], 0, 65535), height=height))
                amounts.append(_sats(out["value"]))

    previous = None
    for height in range(start, top + 1):
        header = _header(rpc, "XBT", height, block)
        _require(previous is None or header[4:36][::-1].hex() == previous)
        data = rpc("getblock", block, 2)
        txs = data["tx"]
        _require(data["hash"] == block and _integer(data["height"]) == height
                 and _integer(data["confirmations"]) == top - height + 1
                 and type(txs) is list and len(txs) == _integer(data["nTx"], 1))
        _merkle([tx["txid"] for tx in txs], header)
        for i, tx in enumerate(txs):
            inspect(tx, tx["txid"], height, i == 0)
        if height < top:
            previous, block = block, _hash(data["nextblockhash"])
    _require(block == tip)

    # Only additions may extend the snapshot. Even an empty mempool requires
    # a second observation for absence. Preview can only report a positive hit.
    checked = set()
    for attempt in range(6):
        pending = rpc("getrawmempool")
        _require(type(pending) is list and len(pending) <= 2000)
        current = {_hash(txid) for txid in pending}
        _require(len(current) == len(pending) and checked <= current)
        if attempt and current == checked:
            break
        for txid in pending:
            if txid not in checked:
                inspect(rpc("getrawtransaction", txid, 1), txid, 0)
        checked = current
        if preview:
            break
    else:
        raise ValueError("Unstable mempool")
    if not preview:
        return dict(anchor=dict(anchor), script=script, matches=matches)

    _require(len(matches) == 1)
    hit = matches[0]
    row = rpc("gettxout", hit["txid"], hit["index"], True)
    count = _view(row, tip)
    _require(not row["coinbase"] and row["scriptPubKey"]["hex"] == script
             and _sats(row["value"]) == amounts[0]
             and count == (top - hit["height"] + 1 if hit["height"] else 0))
    return dict(coin="XBT", txid=hit["txid"], index=hit["index"], script=script,
                amount=str(amounts[0]), count=count)


def _preflight(rpc, info, network, policy, header, row, selected):
    coin, top, tip = row["chain"], row["height"], row["hash"]
    _integer(network["connections"], 1)
    _require(policy["loaded"] is True and 0 < row["floor"] <= 1_000_000
             and (row["rate"] is None or 0 < row["rate"] <= 1_000_000)
             and rpc("getblockhash", top) == tip)
    if not selected:
        return  # The other side of the paired snapshot only supplies its tip.
    _require(top >= CHECKPOINTS[coin][0] + 5 and
             (info["pruned"] is False or (info["pruned"] is True
              and _integer(info["pruneheight"]) <= reward_floor(coin))))
    # Exercise block, raw transaction and UTXO RPCs without a wallet or a
    # user-provided outpoint. A fresh coinbase cannot yet have been spent.
    block = rpc("getblock", tip, 2 if coin == "XBT" else 1)
    transactions = block["tx"]
    _require(block["hash"] == tip and _integer(block["height"]) == top
             and _integer(block["confirmations"]) == 1
             and type(transactions) is list and _integer(block["nTx"], 1) == len(transactions))
    ids = transactions
    if coin == "XBT":
        ids = [item["txid"] for item in transactions]
        for i, item in enumerate(transactions):
            _transaction(item, _hash(ids[i]), i == 0)
    _merkle(ids, header)
    tx = rpc("getrawtransaction", ids[0], 1, tip)
    _require(tx["blockhash"] == tip and _integer(tx["confirmations"]) == 1)
    outputs = _transaction(tx, ids[0], True)
    out = next((o for o in outputs if o["value"] > 0 and
                not o["scriptPubKey"]["hex"].startswith("6a")), None)
    _require(out is not None)
    for pool in (False, True):
        view = rpc("gettxout", ids[0], out["n"], pool)
        _require(_view(view, tip) == 1 and view["coinbase"]
                 and view["scriptPubKey"]["hex"] == out["scriptPubKey"]["hex"]
                 and _sats(view["value"]) == _sats(out["value"]))
    if coin == "XBT":
        pending = rpc("getrawmempool")
        _require(type(pending) is list and len(pending) <= 2000
                 and len({_hash(t) for t in pending}) == len(pending))


def _observe(rpc, coin, req, *, preflight=None):
    height, checkpoint = CHECKPOINTS[coin]
    info = rpc("getblockchaininfo")
    top = _integer(info["blocks"], height)
    tip = _hash(info["bestblockhash"])
    network = rpc("getnetworkinfo")
    _require(info["chain"] == "main" and info["initialblockdownload"] is False
             and _integer(info["headers"]) == top
             and abs(time.time() - _integer(info["time"], 1, 0xffffffff)) < 7200
             and rpc("getblockhash", height) == checkpoint
             and network["networkactive"] is True)
    raw = _header(rpc, coin, top, tip)
    timestamp = int.from_bytes(raw[68:72], "little")
    if coin == "XBT" and raw[110] & 4:
        timestamp = (timestamp + int.from_bytes(raw[104:108], "little")) & 0xffffffff
    _require(abs(time.time() - timestamp) < 7200 and (top != height or tip == checkpoint))
    if req["type"] == "swap-confirmations":
        txid, index = req["txid"], req["index"]
        row = rpc("gettxout", txid, index, True)
        count = _view(row, tip)
        _require(not row["coinbase"] and count <= top)
        result = dict(coin=coin, txid=txid, index=index, count=count)
    else:
        estimate = rpc("estimatesmartfee", 6, "conservative").get("feerate")
        policy = rpc("getmempoolinfo")
        floor = max(_sats(policy["minrelaytxfee"]), _sats(policy["mempoolminfee"]))
        rate = None if estimate is None else _sats(estimate)
        result = dict(chain=coin, height=top, hash=tip, headerVerified=True,
                      floor=floor, rate=rate or None)
        if preflight is not None:
            _preflight(rpc, info, network, policy, raw, result, coin in preflight)
        elif req["type"] in _SCAN:
            _require(coin == "XBT" and policy["loaded"] is True)
            scan = _scan(rpc, info, req)
            if req["type"] == "xbt-lock-preview":
                result = scan
            else:
                result.update(scan)
        elif req["type"] != "tips":
            result.update(_output(rpc, info, coin, req))
    _require(rpc("getblockchaininfo")["bestblockhash"] == tip)
    return result


def nodes(request):
    """Return complete native evidence or raise. Never substitute a partial snapshot."""
    start = int(time.time() * 1000)
    deadline = time.monotonic() + 24
    selected = _validate(request)
    kind = request["type"]
    if selected == "LTC":
        import operator_ltc
        if kind == "swap-confirmations":
            return operator_ltc.confirmations(request["txid"], request["index"])
        return operator_ltc.nodes(request)

    single = kind in ("swap-confirmations", "xbt-lock-preview")
    result = dict(observed=start)
    for coin in ((selected,) if single else _COINS):
        with _rpc(coin, deadline) as rpc:
            row = _observe(rpc, coin, request if selected == coin else {"type": "tips"})
        if single:
            result.update(row)
        else:
            result[coin] = row
    _require(time.monotonic() <= deadline and 0 <= time.time() * 1000 - start <= 25000)
    return result


def _ltc_tip(ask):
    from host import GENESIS
    ask("server.version", "Paperclip", "1.4")
    _require(ask("server.features")["genesis_hash"] == GENESIS["LTC"])
    tip = ask("blockchain.headers.subscribe")
    top = _integer(tip["height"], 1)
    header = bytes.fromhex(tip["hex"])
    _require(len(header) == 80)
    verified = check_headers(ask, "LTC", top, int(time.time()))
    _require(_sha256d(header)[::-1].hex() == verified["tip"])
    for fee in (ask("blockchain.relayfee"), ask("blockchain.estimatefee", 6)):
        _require(type(fee) in (Decimal, int) and 0 < fee <= Decimal("0.01"))
    _require(ask("blockchain.headers.subscribe") == tip)
    return top, verified["tip"]


def _ltc_ready(server, deadline):
    from operator_ltc import connect
    with connect(server) as sock, sock.makefile("rb") as stream:
        serial = 0

        def ask(method, *params):
            nonlocal serial
            serial += 1
            _require(time.monotonic() < deadline)
            msg = dict(id=serial, jsonrpc="2.0", method=method, params=params)
            sock.sendall(json.dumps(msg).encode() + b"\n")
            while time.monotonic() < deadline:
                line = stream.readline(900001)
                _require(len(line) <= 900000 and line.endswith(b"\n"))
                obj = json.loads(line, parse_float=Decimal)
                if obj.get("id") is None:
                    continue
                _require(type(obj["id"]) is int and obj["id"] == serial and not obj.get("error"))
                return obj["result"]
            raise TimeoutError()

        return _ltc_tip(ask)


def _paired_ready(assets, deadline):
    for coin in _COINS:
        with _rpc(coin, deadline) as rpc:
            _observe(rpc, coin, {"type": "tips"}, preflight=assets)
    return True


def readiness(assets):
    """Check selected witness dependencies before a new draft/deposit.

    Only literal True means ready. No result is cached or used as spend evidence.
    The native bridge converts all failures to an unavailable status.
    """
    _require(type(assets) in (list, tuple, set, frozenset) and 1 <= len(assets) <= 3)
    coins = frozenset(assets)
    _require(len(coins) == len(assets) and coins <= {"BTC", "XBT", "LTC"})
    start = time.time()
    deadline = time.monotonic() + 24
    jobs = []
    if coins.intersection(_COINS):
        jobs.append((_paired_ready, coins))
    if "LTC" in coins:
        from operator_ltc import SERVERS
        _require(len(SERVERS) == 2 and len(set(SERVERS)) == 2)
        jobs.extend((_ltc_ready, server) for server in SERVERS)

    # Bound even DNS, slow response bodies and TLS setup in this one-shot host.
    replies = Queue()

    def run(i, check, arg):
        try:
            replies.put((i, check(arg, deadline)))
        except Exception:
            replies.put((i, None))

    for i, (check, arg) in enumerate(jobs):
        Thread(target=run, args=(i, check, arg), daemon=True).start()
    results = {}
    try:
        for _ in jobs:
            i, value = replies.get(timeout=max(0, deadline - time.monotonic()))
            _require(value is not None)
            results[i] = value
    except Empty:
        raise TimeoutError("Witness readiness expired") from None
    if coins.intersection(_COINS):
        _require(results[0] is True)
    if "LTC" in coins:
        tip = results[len(jobs) - 1]
        _require(type(tip) is tuple and len(tip) == 2 and tip == results[len(jobs) - 2])
        _integer(tip[0], 1)
        _hash(tip[1])
    _require(time.monotonic() <= deadline and 0 <= time.time() - start <= 25)
    return True
