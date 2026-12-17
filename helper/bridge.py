"""Paperclip DEX Chrome native messaging host. Only accept the public wallet."""
import asyncio
import base64
import hashlib
import re
import json
from pathlib import Path
import struct
import sys
import tempfile
import time
import os
import stat

sys.path.insert(0, str(Path(__file__).resolve().parent))

ORIGIN = "chrome-extension://ikjgiainfchnikonhcknkffibbdnolla/"
WITNESS_TYPES = frozenset({
    "tips", "swap-confirmations", "xbt-lock-scan", "xbt-lock-preview",
    "btc-output", "btc-spend", "xbt-output", "xbt-spend", "ltc-output", "ltc-spend",
})


def arc_log_pages(query, fetch):
    """Preserve the requested interval and fail the entire lookup on a missing page."""
    first,last=int(query["fromBlock"],16),int(query["toBlock"],16)
    logs=[]
    for start in range(first,last+1,100):
        end=min(start+99,last)
        page=fetch(dict(query,fromBlock=hex(start),toBlock=hex(end)))
        if not isinstance(page,list):
            raise ValueError("Invalid log page")
        for entry in page:
            if (not start<=int(entry["blockNumber"],16)<=end or
                    entry["address"].lower()!=query["address"] or
                    entry["topics"][:len(query["topics"])]!=query["topics"]):
                raise ValueError("Unexpected log")
            logs.append(entry)
    return logs

def evm_read(msg, pool=None):
    import http.client
    if (type(msg) is not dict or set(msg)!={"type","source","method","params"} or
            msg["type"] not in ("arc-read","eth-read")):
        raise ValueError()
    arc=msg["type"]=="arc-read"
    hosts={"arc-read":("rpc.mainnet.arc.io","arc.drpc.org"),
           "eth-read":("ethereum-rpc.publicnode.com","ethereum-rpc.polkachu.com")}[msg["type"]]
    source,method,args=msg["source"],msg["method"],msg["params"]
    if type(source) is not int or source not in (0,1) or type(args) is not list:
        raise ValueError()
    def num(v):
        return type(v) is str and re.fullmatch("0x(?:0|[1-9a-f][a-f0-9]{0,14})",v)
    def hash32(v):
        return type(v) is str and re.fullmatch("0x[a-f0-9]{64}",v)
    def address(v):
        return type(v) is str and re.fullmatch("0x[0-9a-fA-F]{40}",v)
    escrow="0x7df19ad2321ad2da0f20e9c1d51378d9eb100ea6"
    def public_call(call):
        if type(call) is not dict or set(call)!={"to","data"} or type(call["data"]) is not str:
            return False
        data=call["data"]
        if arc and call["to"]=="0x3600000000000000000000000000000000000000":
            return re.fullmatch("0xfe575a870{24}[0-9a-f]{40}",data)  # isBlacklisted(address)
        if call["to"]!=escrow:
            return False
        # Only public lookups. Never forward claim/refund calldata to eth_call.
        stage="fbf7f02b" if arc else "eb84e7f2"  # stage / swaps
        if re.fullmatch("0x(?:"+stage+"|ef74e594)[0-9a-f]{64}",data):  # or secrets(id)
            return True
        # Arc PAYOUT_INIT_CODE_HASH() and swapAddress(nine-word tuple).
        return arc and (data=="0xd8a91bb6" or
                        re.fullmatch("0xf5fb71d3(?:0{24}[0-9a-f]{40}){2}[0-9a-f]{448}",data))
    def settlement_filter(q):
        if not (type(q) is dict and set(q)=={"address","topics","fromBlock","toBlock"} and
                q["address"]==escrow and type(q["topics"]) is list and
                num(q["fromBlock"]) and num(q["toBlock"]) and
                0<=int(q["toBlock"],16)-int(q["fromBlock"],16)<2048):
            return False
        topics=q["topics"]
        # Ethereum New has no indexed swap ID. All other reads require one.
        if not arc and topics==["0x6023dde0f6ef1f16e115eacbacbcf1c1007902e5e0d652520d8dbe6721a09e16"]:
            return True
        return (len(topics)==2 and hash32(topics[1]) and
                (topics[0] in ("0x38d6042dbdae8e73a7f6afbabd3fbe0873f9f5ed3cd71294591c3908c2e65fee",  # Claimed
                               "0x007c875846b687732a7579c19bb1dade66cd14e9f4f809565e2b2b5e76c72b4f",  # Refunded
                               "0x5fc23b25552757626e08b316cc2387ad1bc70ee1594af7204db4ce0c39f5d15f")  # Ready
                 or arc and topics[0]=="0x3223c64d0518f39e3854050c1ea77cb9f25539e39168510c5a0cc7aad992b306"))  # Locked
    if not (
        (method=="eth_getLogs" and len(args)==1 and settlement_filter(args[0])) or
        (method in ("eth_chainId","eth_gasPrice") and not args) or
        (method=="eth_getTransactionReceipt" and len(args)==1 and hash32(args[0])) or
        (len(args)==2 and (
            (method=="eth_getBlockByNumber" and args[1] is False and (args[0]=="finalized" or num(args[0]))) or
            (method=="eth_getTransactionByBlockHashAndIndex" and hash32(args[0]) and num(args[1])) or
            (method=="eth_getCode" and args[0]==escrow and num(args[1])) or
            (method in ("eth_getTransactionCount","eth_getBalance") and address(args[0]) and num(args[1])) or
            # Account preflight vetoes only. Never substitute these tags for
            # numbered escrow, receipt or payout evidence.
            (address(args[0]) and args[0].lower()!=escrow and (
                (method=="eth_getTransactionCount" and args[1] in ("latest","pending")) or
                (method=="eth_getBalance" and args[1]=="pending") or
                (method=="eth_getCode" and (args[1]=="latest" or num(args[1]))))) or
            (method=="eth_call" and num(args[1]) and public_call(args[0]))
        ))
    ):raise ValueError()
    # Arc dRPC limits each eth_getLogs call to 100 blocks. Validate the full
    # filter above, then page it on the same provider and connection.
    if arc and source==1 and method=="eth_getLogs":
        q=args[0]
        if int(q["toBlock"],16)-int(q["fromBlock"],16)>=100:
            connections={} if pool is None else pool
            try:
                def fetch(page):
                    return evm_read(dict(msg,params=[page]),connections)["result"]
                return {"result":arc_log_pages(q,fetch)}
            finally:
                if pool is None:
                    for conn in connections.values():conn.close()
    host=hosts[source]
    conn=pool.get(host) if pool is not None else None
    if conn is None:
        conn=http.client.HTTPSConnection(host,timeout=12)
        if pool is not None:pool[host]=conn
    try:
        req=dict(id=1,jsonrpc="2.0",method=method,params=args)
        # Only allowlisted reads can reach here. Retry the identical query on
        # the same source, never substitute a head or replay a submission.
        for attempt in range(3):
            conn.request("POST","/",json.dumps(req),{"Content-Type":"application/json"})
            res=conn.getresponse()
            if res.status==200:
                break
            if res.status!=429 or attempt==2:
                raise ValueError()
            delay=res.getheader("Retry-After")
            conn.close()
            if delay is not None and delay not in ("0","1","2"):
                raise ValueError()
            time.sleep(max(1+attempt,int(delay or 0)))
        obj=json.loads(res.read(2000000))
        if obj["id"]!=1 or obj["jsonrpc"]!="2.0" or "error" in obj:raise ValueError()
        result=obj["result"]
        if method=="eth_getBlockByNumber":
            header={k:result[k] for k in ("hash","timestamp","stateRoot","number")}
            header.update({k:result[k] for k in ("parentHash","gasLimit","baseFeePerGas") if k in result})
            result=header
        if method=="eth_getCode" and args[0].lower()!=escrow and result!="0x":
            raise ValueError()
        return {"result":result}
    finally:
        if pool is None:conn.close()

def evm_stream(first):
    """A port is pinned to one read provider. It can never switch to submission."""
    pool={}
    msg=first
    try:
        while True:
            if (msg.get("type"),msg.get("source"))!=(first["type"],first["source"]):
                raise ValueError()
            payload=json.dumps(evm_read(msg,pool)).encode()
            if len(payload)>900000:raise ValueError()
            reply(payload)
            try:msg=read_request()
            except struct.error:return
    finally:
        for conn in pool.values():conn.close()

def evm_submit(msg):
    """Relay one previously approved, signed type-2 envelope to a fixed network."""
    import http.client
    if set(msg)!={"type","chain","signed","hash","approval"} or msg["type"]!="evm-submit":
        raise ValueError()
    chain,signed=msg["chain"],msg["signed"]
    if (type(chain) is not int or chain not in (1,5042) or
        not re.fullmatch(r"0x02(?:[0-9a-f]{2}){90,1024}",signed) or
        not re.fullmatch(r"0x[0-9a-f]{64}",msg["hash"]) or
        msg["approval"]!=hashlib.sha256(bytes.fromhex(signed[2:])).hexdigest()):
        raise ValueError()
    # The extension verifies the signature and journal before this call.
    # Check the RLP list length and embedded chain ID before routing.
    wire=bytes.fromhex(signed[2:])
    size=wire[1]-0xf7
    if (size not in (1,2) or wire[2]==0 or
        int.from_bytes(wire[2:2+size],"big")!=len(wire)-size-2 or
        not wire[2+size:].startswith(bytes.fromhex("01" if chain==1 else "8213b2"))):
        raise ValueError()
    host="rpc.mainnet.arc.io" if chain==5042 else "ethereum-rpc.publicnode.com"
    conn=http.client.HTTPSConnection(host,timeout=15)
    try:
        req=dict(id=1,jsonrpc="2.0",method="eth_sendRawTransaction",params=[signed])
        conn.request("POST","/",json.dumps(req),{"Content-Type":"application/json"})
        res=conn.getresponse()
        if res.status!=200:raise ValueError()
        obj=json.loads(res.read(4096))
        if obj!=dict(id=1,jsonrpc="2.0",result=msg["hash"]):raise ValueError()
        return {"hash":obj["result"]}
    finally:conn.close()

def backup_folder():
    base = Path(os.environ["LOCALAPPDATA"])
    if not base.is_absolute():
        raise ValueError()
    folder = base.resolve()
    for component in ("PaperclipDEX", "Wallet-v1", "Swap Backups"):
        folder /= component
        folder.mkdir(exist_ok=True)
        if (folder.resolve(strict=True) != folder or
                getattr(folder.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise ValueError()
    return folder


def check_backup():
    # Exercise the actual destination, including flush, readback and cleanup.
    # Never create a .pcswap entry or rotate a real snapshot during preflight.
    probe = os.urandom(64)
    with tempfile.NamedTemporaryFile(dir=backup_folder(), prefix=".check-") as output:
        output.write(probe)
        output.flush()
        os.fsync(output.fileno())
        output.seek(0)
        if output.read() != probe:
            raise OSError()


def wallet_readiness(msg):
    """Check local dependencies before a new bid, without changing recovery paths."""
    reason = "helper"
    try:
        if set(msg) != {"type", "pay", "get"} or sys.version_info < (3, 11):
            raise ValueError()
        assets = frozenset((msg["pay"], msg["get"]))
        if len(assets) != 2 or not assets <= {"BTC", "XBT", "LTC", "XMR", "ETH", "USDC"}:
            raise ValueError()
        from nostr_peer import exchange
        from wallet_node import query_wallet
        if not callable(exchange) or not callable(query_wallet):
            raise ImportError()

        reason = "backup"
        check_backup()
        if "XMR" in assets:
            reason = "xmr"
            import xmr_support
            if xmr_support.readiness() is not True:
                raise ValueError()
        coins = assets & {"BTC", "XBT", "LTC"}
        if coins:
            reason = "nodes"
            import witness
            if witness.readiness(coins) is not True:
                raise ValueError()
    except Exception:
        return {"ready": False, "reason": reason}
    return {"ready": True}


def save_swap_backup(msg):
    """Save only the extension's encrypted archive. Never accept a filename."""
    chunk = 524288
    limit = 16 * 1024 * 1024  # recovery.mjs backupLimit
    group = msg.get("group")
    if "group" in msg and (not isinstance(group, str) or not re.fullmatch("[0-9a-f]{32}", group)):
        raise ValueError()
    if msg.get("type") != "swap-backup" or not re.fullmatch("[0-9a-f]{64}", msg.get("sha256", "")):
        raise ValueError()
    if set(msg) - {"group"} == {"type", "data", "sha256"}:
        data = base64.b64decode(msg["data"], validate=True)
        if not 60 < len(data) <= chunk:
            raise ValueError()
    elif set(msg) == {"type", "group", "size", "sha256"}:
        size = msg["size"]
        if type(size) is not int or not chunk < size <= limit:
            raise ValueError()
        # At most 32 frames on this port. No partial files or shared upload state.
        data = bytearray()
        while len(data) < size:
            reply(json.dumps({"offset": len(data)}).encode())
            frame = read_request()
            if (set(frame) != {"type", "offset", "data"} or frame["type"] != "swap-backup" or
                    type(frame["offset"]) is not int or frame["offset"] != len(data)):
                raise ValueError()
            part = base64.b64decode(frame["data"], validate=True)
            if len(part) != min(chunk, size - len(data)):
                raise ValueError()
            data.extend(part)
    else:
        raise ValueError()
    digest = hashlib.sha256(data).hexdigest()
    if digest != msg["sha256"]:
        raise ValueError()
    folder = backup_folder()
    name = (f"auto-{group}-{time.time_ns()}-{digest}.pcswap" if group else
            time.strftime("%Y%m%d-%H%M%S-") + digest[:16] + ".pcswap")
    archive = folder / name

    def verified(path, expected):
        info = path.lstat()
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
                getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT or
                not 60 < info.st_size <= limit):
            return False
        check = hashlib.sha256()
        with path.open("rb") as source:
            for start in range(0, info.st_size, chunk):
                count = min(chunk, info.st_size - start)
                block = source.read(count)
                if len(block) != count:
                    return False
                check.update(block)
            return not source.read(1) and check.hexdigest() == expected

    output = archive.open("xb")
    try:
        with output:
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        if not verified(archive, digest):
            raise IOError()
    except OSError:
        archive.unlink(missing_ok=True)
        raise
    if group:
        # Count both wire formats in the same ten verified snapshots.
        prefix = "auto-" + group + "-"
        pattern = re.compile(re.escape(prefix) + r"[0-9]{19}-([0-9a-f]{64})\.pcswap")
        keep = 9
        try:
            for path in sorted(folder.glob(prefix + "*.pcswap"), reverse=True):
                match = pattern.fullmatch(path.name)
                if not match or path.name >= archive.name:
                    continue
                try:
                    if verified(path, match[1]):
                        if keep:
                            keep -= 1
                        else:
                            path.unlink()
                except OSError:
                    continue
        except OSError:
            pass  # Rotation must not invalidate a verified save.
    return {"ok": True, "sha256": digest}

def read_request():
    size, = struct.unpack("=I", sys.stdin.buffer.read(4))
    if not 0 < size <= 700000:
        raise ValueError()
    payload = sys.stdin.buffer.read(size)
    if len(payload) != size:
        raise ValueError()
    msg = json.loads(payload.decode("utf-8"))
    if type(msg) is not dict:
        raise ValueError()
    limits = {"swap-backup": 700000, "verify-dleag": 98100,
              "nostr-peer": 16384}
    if msg.get("op") == "swap-broadcast" and msg.get("coin") in ("BTC", "XBT", "LTC"):
        limits["wallet"] = 10240  # 9770 hex characters plus endpoint and JSON fields
    if msg.get("op") in ("relay-lock","relay-sweep"):
        limits["monero-settlement"] = 400000
    if size > limits.get(msg.get("type"), 4096):
        raise ValueError()
    return msg

def reply(payload):
    if not 0 < len(payload) <= 900000:
        raise ValueError()
    sys.stdout.buffer.write(struct.pack("=I",len(payload))+payload)
    sys.stdout.buffer.flush()

def dispatch(msg):
    kind = msg.get("type")
    if "type" not in msg:
        if set(msg) == {"evmReadStream"}:
            evm_stream(msg["evmReadStream"])
            return None
        # The Electrum adapter expects an ok flag, unlike typed wallet requests.
        from host import query
        return dict(ok=True, **query(msg))
    if kind == "prices" and len(msg) == 1:
        from balances import prices
        return dict(ok=True, **prices())
    if kind == "wallet-readiness":
        return wallet_readiness(msg)
    if kind == "swap-backup":
        return save_swap_backup(msg)
    if kind == "nostr-peer":
        from nostr_peer import exchange
        return asyncio.run(exchange(msg))
    if kind in ("arc-read", "eth-read"):
        return evm_read(msg)
    if kind == "evm-submit":
        return evm_submit(msg)
    if kind == "wallet":
        from wallet_node import query_wallet
        from host import PoolBackoff
        try:
            return query_wallet(msg)
        except PoolBackoff as exc:
            if msg.get("op") not in ("balance", "test"):
                raise
            return {"error": "Electrum temporarily unavailable", "retryAfter": exc.retry_after}
    if kind in WITNESS_TYPES:
        from witness import nodes
        return nodes(msg)
    if kind in ("monero", "monero-settlement", "verify-dleag", "prove-dleag"):
        from xmr_support import handle
        return handle(msg, read_request=read_request, reply=reply)
    raise ValueError()


def main(args):
    if args[:1] != [ORIGIN]:
        return
    try:
        result = dispatch(read_request())
        if result is not None:
            reply(json.dumps(result, allow_nan=False).encode())
    except Exception:
        # Don't echo native requests, paths, RPC errors or exception details.
        reply(b'{"ok":false,"error":"Wallet request unavailable"}')


if __name__ == "__main__":
    main(sys.argv[1:])
