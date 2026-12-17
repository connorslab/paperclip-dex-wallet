"""XMR native messaging adapter. The host authenticates the extension first."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import time

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from xmr_chain import defaults, require
from xmr_wallet import _amount, _address, _hash, _key, _uint


TYPES = frozenset({"monero", "monero-settlement", "prove-dleag", "verify-dleag"})
HERE = Path(__file__).resolve().parent
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)


def _worker(script, seconds, *args):
    distro = os.environ.get("PAPERCLIP_XMR_WSL_DISTRO", "")
    require(os.name == "nt" and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", distro))
    wsl = Path(os.environ["SystemRoot"]) / "System32" / "wsl.exe"
    return [str(wsl), "--distribution", distro, "--cd", str(HERE),
            "--exec", "/usr/bin/timeout", "--kill-after=12", str(seconds),
            "/usr/bin/python3", "-IBS", script, *args]


def prove_dleag(msg):
    # A single per-swap share goes to the pinned local prover by pipe only.
    if set(msg)!={"type","share"} or not re.fullmatch("[0-9a-f]{64}",msg["share"]):
        raise ValueError()
    scalar=bytearray.fromhex(msg.pop("share"))
    try:
        require(scalar[0] < 16 and scalar >= (1 << 16).to_bytes(32, "big"))
        cmd = _worker("xmr_dleag.py", 15, "--prove")
        proof=subprocess.check_output(cmd,input=scalar,timeout=25,stderr=subprocess.DEVNULL,
                                      creationflags=NO_WINDOW)
        if len(proof)!=48893:
            raise ValueError()
        return {"proof":proof.hex()}
    finally:
        scalar[:]=bytes(32)

def verify_dleag(msg):
    if set(msg)!={"type","proof"} or not re.fullmatch("[a-f0-9]{97786}",msg["proof"]):
        raise ValueError()
    proof=bytes.fromhex(msg["proof"])
    cmd = _worker("xmr_dleag.py", 10)
    digest=subprocess.check_output(cmd,input=proof,timeout=20,stderr=subprocess.DEVNULL,
                                   creationflags=NO_WINDOW).strip()
    if digest!=hashlib.sha256(proof).hexdigest().encode():
        raise ValueError()
    return {"digest":digest.decode("ascii")}

def protect_scan(data, account, *, unwrap=False):
    """User-scoped DPAPI. No files, command-line secrets or plaintext replies."""
    import ctypes as ct
    from ctypes.wintypes import DWORD
    class Blob(ct.Structure):
        _fields_ = [('size', DWORD), ('ptr', ct.c_void_p)]
    def blob(buf):
        return Blob(len(buf), ct.addressof((ct.c_char * len(buf)).from_buffer(buf)))
    scope = bytearray(b'Paperclip/XMR/balance/v1/' + bytes.fromhex(account))
    source, entropy, out = blob(data), blob(scope), Blob()
    api = ct.windll.crypt32
    call = api.CryptUnprotectData if unwrap else api.CryptProtectData
    try:
        if not call(ct.byref(source), None, ct.byref(entropy), None, None, 1, ct.byref(out)):
            raise ValueError("Scan session unavailable")
        return ct.string_at(out.ptr, out.size)
    finally:
        ct.memset(source.ptr, 0, source.size)
        if out.ptr:
            ct.memset(out.ptr, 0, out.size)
            ct.windll.kernel32.LocalFree(ct.c_void_p(out.ptr))

def scan_session(msg, read_request, reply):
    account = msg['account']
    if not re.fullmatch('[0-9a-f]{64}', account):
        raise ValueError()
    def seal(keys):
        payload=bytearray(json.dumps([int(time.time()),keys]).encode())
        return {'scan':base64.b64encode(protect_scan(payload,account)).decode()}
    if msg['op']=='seal-scan':
        if set(msg)!={'type','op','account','keys'}:
            raise ValueError()
        keys=msg['keys']
        _keys(account, keys)
        return seal(keys)
    renew=msg['op']=='renew-scan' and set(msg)=={'type','op','account','scan'}
    if not renew and (msg['op']!='balance' or set(msg)!={'type','op','account','scan','server','progress'}
        or msg['progress'] is not True):
        raise ValueError()
    encrypted=bytearray(base64.b64decode(msg.pop('scan'),validate=True))
    created,keys=json.loads(protect_scan(encrypted,account,unwrap=True))
    if type(created) is not int or not 0<=int(time.time())-created<1200:
        raise ValueError()
    _keys(account, keys)
    if renew:
        return seal(keys)
    return managed({**msg,'keys':keys}, read_request, reply)

def managed_settlement(msg):
    """Keep wallet metadata off the extension wire, including across restarts."""
    op=msg["op"]
    preparing=op in ("prepare-lock","prepare-sweep")
    delivering=op in ("relay-lock","relay-sweep")
    if (msg["type"]!="monero-settlement" or not (preparing or delivering or op in ("tip","find","status"))
            or "metadata" in msg or delivering!=("sealed" in msg)
            or (delivering or op=="status")!=("txid" in msg)):
        raise ValueError()
    request=msg.copy()

    def scope(txid):
        # Bind to the original wallet, direction, keys, terms and exact hash.
        # Allow a different verified daemon selection for a delivery retry.
        terms={k:v for k,v in msg.items() if k not in ("op","server","txid","sealed")}
        context=json.dumps([op.split("-")[1],terms,txid],sort_keys=True,separators=(",",":"))
        return hashlib.sha256(b"Paperclip/XMR/settlement/v1/"+context.encode()).hexdigest()

    _settlement_terms(msg)
    if delivering:
        encrypted=bytearray(base64.b64decode(request.pop("sealed"),validate=True))
        if not encrypted or not re.fullmatch("[0-9a-f]{64}",request["txid"]):
            raise ValueError()
        request["metadata"]=protect_scan(encrypted,scope(request["txid"]),unwrap=True).hex()
    data=json.dumps(request,separators=(",",":")).encode()
    if len(data)>(600000 if delivering else 4096):
        raise ValueError()
    cmd = _worker("xmr_runtime.py", 600)
    raw=subprocess.check_output(cmd,input=struct.pack("=I",len(data))+data,
                                stderr=subprocess.DEVNULL,creationflags=NO_WINDOW,
                                timeout=620)
    size,=struct.unpack("=I",raw[:4])
    if not 0<size<=(600000 if preparing else 4096) or len(raw)!=size+4:
        raise ValueError()
    result=json.loads(raw[4:])
    if type(result) is not dict:
        raise ValueError()
    if "error" in result:
        return {"error":"daemon" if result["error"]=="daemon" else "wallet"}
    if preparing:
        if set(result)!={"txid","metadata","amount","fee","to","serviceFee"}:
            raise ValueError()
        metadata=result.pop("metadata")
        if (not re.fullmatch("[0-9a-f]{64}",result["txid"]) or
                not re.fullmatch("[0-9a-f]{2,524288}",metadata)):
            raise ValueError()
        _checked_draft(msg, result)
        sealed=protect_scan(bytearray.fromhex(metadata),scope(result["txid"]))
        result["sealed"]=base64.b64encode(sealed).decode("ascii")
        if len(result["sealed"])>390000:
            raise ValueError()
    elif delivering:
        if result!={"txid":msg["txid"]}:
            raise ValueError()
    elif op=="tip":
        require(result["server"] in defaults and _uint(result["height"]) > 10 and
                _uint(result["firstHeight"]) == result["height"] - 10)
        if set(result)!={"server","height","firstHeight","verified"} or result["verified"] is not True:
            raise ValueError()
    elif op=="status":
        _evidence(result)
        if (set(result)!={"txid","height","confirmations","blockHash","tip","inclusionVerified"}
                or result["txid"]!=msg["txid"]):
            raise ValueError()
    elif (set(result)!={"height","lock"} or (result["lock"] is not None and
            set(result["lock"])!={"txid","amount","height","confirmations","unlocked","ready",
                                  "blockHash","tip","inclusionVerified","address","observed",
                                  "source","unambiguous"})):
        raise ValueError()
    else:
        height = _uint(result["height"])
        lock = result["lock"]
        require(height > msg["firstHeight"])
        if lock is not None:
            _evidence(lock)
            require(lock["inclusionVerified"] and lock["height"] >= msg["firstHeight"] and
                    lock["confirmations"] == height - lock["height"] and
                    lock["txid"] == msg.get("lockTxid", lock["txid"]) and
                    lock["amount"] == msg["amount"] and lock["address"] == msg["address"] and
                    lock["source"] == "local-view-wallet-and-two-daemons" and
                    lock["unambiguous"] is True and _uint(lock["observed"]) > 0 and
                    type(lock["unlocked"]) is bool and
                    lock["ready"] is (lock["unlocked"] and
                                      lock["confirmations"] >= max(10, msg["minConfirmations"])))
    return result


def _evidence(result):
    _hash(result["txid"])
    _hash(result["tip"])
    at, depth = _uint(result["height"]), _uint(result["confirmations"])
    if result["inclusionVerified"] is True:
        require(at > 0 and depth > 0)
        _hash(result["blockHash"])
    else:
        require(result["inclusionVerified"] is False and at == depth == 0
                and result["blockHash"] is None)


def managed(msg, read_request, reply):
    cmd = _worker("xmr_runtime.py", 600 if msg["op"] == "balance" else 180)
    with subprocess.Popen(cmd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL,creationflags=NO_WINDOW) as child:
        def exchange(message):
            data=json.dumps(message, separators=(",", ":")).encode()
            require(0 < len(data) <= 4096)
            child.stdin.write(struct.pack("=I",len(data))+data)
            child.stdin.flush()
            while True:
                size,=struct.unpack("=I",child.stdout.read(4))
                if not 0<size<=4096:raise ValueError()
                payload=child.stdout.read(size)
                require(len(payload)==size)
                frame=json.loads(payload)
                require(type(frame) is dict)
                if "progress" not in frame:return frame
                if message.get("progress") is not True or message["op"]!="balance":
                    raise ValueError()
                _progress(frame)
                reply(json.dumps(frame).encode())
        result = exchange(msg)
        if "error" in result:
            return {"error": "daemon" if result["error"] == "daemon" else "wallet"}
        if msg["op"] == "prepare":
            follow = _review(msg, result, read_request, reply)
            result = exchange(follow)
            require(result == {"txid": follow["txid"]})
        else:
            _checked_read(msg, result)
        return result

# Match the public fee schedule. Changing the destination requires a reviewed
# update to both helper and extension.
_FEE_ADDRESS_SHA256 = "217114df115fe655e68f2fa2bc022c32f5dd2078bab33b7bd0c30995cff796e8"


def _keys(account, keys):
    require(type(keys) is dict and set(keys) - {"count"} ==
            {"primary", "first", "last", "spend", "view", "password"})
    require(type(keys.get("count", 20)) is int and keys.get("count", 20) in (20, 100))
    primary = _address(keys["primary"])
    require(hashlib.sha256(primary.encode("ascii")).hexdigest() == account)
    for field in ("first", "last"):
        require(_address(keys[field], primary=False).startswith("8"))
    require(keys["first"] != keys["last"])
    _key(keys["spend"])
    _key(keys["view"])
    _hash(keys["password"])


def _settlement_terms(msg):
    op = msg["op"]
    fields = {"type", "server", "op"}
    require(msg["server"] in ("default", *defaults))
    if op in ("tip", "status", "find"):
        require(msg["server"] == "default")
    if op in ("prepare-lock", "relay-lock"):
        fields.update(("account", "keys", "address", "amount", "feeAddress"))
        _keys(msg["account"], msg["keys"])
        fee = _address(msg["feeAddress"], primary=False)
        require(hashlib.sha256(fee.encode("ascii")).hexdigest() == _FEE_ADDRESS_SHA256)
    elif op in ("find", "prepare-sweep", "relay-sweep"):
        fields.update(("address", "amount", "viewKey", "firstHeight", "minConfirmations"))
        require(_uint(msg["firstHeight"]) > 0 and _uint(msg["minConfirmations"]) > 0)
        _key(msg["viewKey"])
        if op != "find":
            fields.update(("lockTxid", "destination", "spendKey"))
            _address(msg["destination"], primary=False)
            _key(msg["spendKey"])
        if "lockTxid" in msg:
            fields.add("lockTxid")
            _hash(msg["lockTxid"])
    elif op == "status":
        fields.add("txid")
    else:
        require(op == "tip")
    if op in ("relay-lock", "relay-sweep"):
        fields.update(("sealed", "txid"))
        require(type(msg["sealed"]) is str and 0 < len(msg["sealed"]) <= 390000)
    require(set(msg) == fields)
    if "txid" in msg:
        _hash(msg["txid"])
    if "address" in msg:
        _address(msg["address"])
        _amount(msg["amount"])


def _checked_draft(msg, draft):
    _hash(draft["txid"])
    fee = _amount(draft["fee"])
    require(fee <= 10_000_000_000)
    net = _amount(msg["amount"])
    if msg["op"] == "prepare-lock":
        require(draft["amount"] == msg["amount"] and draft["to"] == msg["address"]
                and draft["serviceFee"] == str((net + 48) // 49))
    else:
        require(_amount(draft["amount"]) + fee == net and draft["to"] == msg["destination"]
                and draft["serviceFee"] == "0" and draft["txid"] != msg["lockTxid"])


def _progress(frame):
    fields = {"node": set(), "open": {"target"}, "scan": {"start"}, "verify": {"target"}}
    stage = frame["progress"]
    expected = fields[stage]
    if stage == "scan" and "target" in frame:
        expected.add("target")
    require(set(frame) == expected | {"progress"})
    for field in expected:
        _uint(frame[field])


def _atomic(value):
    require(type(value) is str and re.fullmatch("0|[1-9][0-9]{0,19}", value))
    return _uint(int(value))


def _checked_read(msg, result):
    require(type(result) is dict)
    if "server" in msg:
        require(result["server"] in defaults and msg["server"] in ("default", result["server"]))
    if msg["op"] == "test":
        require(set(result) == {"server", "height"} and _uint(result["height"]) > 0)
    elif msg["op"] == "balance":
        fields = {"balance", "amount", "locked", "pending", "height"}
        if "server" in msg:
            fields.update(("verified", "server", "used"))
            require(result["verified"] is True and type(result["used"]) is list)
            limit = 20
            if msg["keys"].get("count", 20) == 100:
                fields.add("scanned")
                limit = _uint(result["scanned"])
                require(100 <= limit <= 50000)
            require(all(_uint(index) < limit for index in result["used"]))
        require(set(result) == fields and _uint(result["height"]) > 0)
        require(_atomic(result["amount"]) + _atomic(result["locked"]) == _atomic(result["balance"]))
        _atomic(result["pending"])
    elif msg["op"] == "link":
        require(set(result) == {"account", "primary"})
        require(hashlib.sha256(_address(result["primary"]).encode()).hexdigest() == result["account"])
    else:
        require(set(result) == {"address", "index"} and 0 < _uint(result["index"]) < 2**32)
        require(_address(result["address"], primary=False).startswith("8"))
        require(msg.get("index", result["index"]) == result["index"])


def _review(msg, draft, read_request, reply):
    require(set(draft) == {"txid", "amount", "fee", "to"})
    require(draft["amount"] == msg["amount"] and draft["to"] == msg["to"])
    require(_amount(draft["fee"]) <= 10_000_000_000)
    expected = dict(type="monero", op="relay", txid=_hash(draft["txid"]), account=msg["account"])
    reply(json.dumps(draft).encode())
    follow = read_request()
    require(follow == expected)
    return follow


def _wallet(msg, read_request, reply):
    op = msg["op"]
    if "server" in msg:
        require(msg["server"] in ("default", *defaults))
    if "scan" in msg or op in ("seal-scan", "renew-scan"):
        return scan_session(msg, read_request, reply)
    fields = {"type", "op"}
    if op not in ("link", "test"):
        fields.add("account")
        _hash(msg["account"])
    if op == "prepare":
        fields.update(("amount", "to"))
        require(_atomic(msg["amount"]) > 0)
        _address(msg["to"], primary=False)
    if "server" in msg:
        require(op in ("test", "balance", "prepare"))
        fields.add("server")
        if op != "test":
            fields.add("keys")
            _keys(msg["account"], msg["keys"])
        if op == "balance" and msg.get("progress") is True:
            fields.add("progress")
        require(set(msg) == fields)
        return managed(msg, read_request, reply)

    require(op in ("link", "balance", "receive", "existing", "prepare"))
    if "port" in msg:
        fields.add("port")
        require(1024 <= _uint(msg["port"]) <= 65535)
    if op == "existing":
        fields.add("index")
        require(0 < _uint(msg["index"]) < 2**32)
    require(set(msg) == fields)
    from monero_wallet import linked
    wallet = linked(msg.get("port"))
    result = wallet.request(msg)
    if op == "prepare":
        follow = _review(msg, result, read_request, reply)
        result = wallet.request(follow)
        require(result == {"txid": follow["txid"]})
    else:
        _checked_read(msg, result)
    return result


def _dispatch(msg, read_request, reply):
    """Return one dict. Intermediate progress and review replies are JSON bytes."""
    require(type(msg) is dict and msg.get("type") in TYPES)
    kind = msg["type"]
    if kind == "prove-dleag":
        return prove_dleag(msg.copy())
    if kind == "verify-dleag":
        return verify_dleag(msg)
    if kind == "monero-settlement":
        return managed_settlement(msg)
    return _wallet(msg.copy(), read_request, reply)

def handle(msg, read_request, reply):
    """Dispatch one authenticated message without surfacing RPC or process details."""
    try:
        return _dispatch(msg, read_request, reply)
    except (KeyError, TypeError, ValueError, OSError, subprocess.SubprocessError, struct.error):
        raise ValueError("XMR request unavailable") from None

def readiness() -> bool:
    """Offline managed-XMR dependency gate. No wallet process, RPC or saved keys."""
    try:
        if sys.version_info < (3, 11):
            return False
        cmd = _worker("xmr_check.py", 20)
        probe = b"Paperclip/XMR/dependency-check/v1"
        scope = hashlib.sha256(probe).hexdigest()
        wrapped = protect_scan(bytearray(probe), scope)
        if not wrapped or protect_scan(bytearray(wrapped), scope, unwrap=True) != probe:
            return False
        report = subprocess.check_output(cmd, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                         creationflags=NO_WINDOW, timeout=25)
        return report == b"xmr-dependencies-v1-ok\n"
    except Exception:
        # Dependency errors must disable new bids without exposing local paths.
        return False

if __name__ == "__main__":
    if sys.argv[1:] != ["--check"]:
        sys.exit(2)
    ok = readiness()
    print("XMR prerequisites available" if ok else "XMR prerequisites unavailable")
    sys.exit(0 if ok else 1)
