"""Allowlisted HTTPS mainnet observations for the managed worker."""
import hashlib
import http.client
import json
import re
import ssl
import time


def require(ok):
    if not ok:
        raise ValueError("Invalid Monero evidence")


GENESIS = "418015bb9ae982a1975da7d79277c2705727a56894ba0fb246adaabb1f4632e3"
_HASH = re.compile("[0-9a-f]{64}")

class VerificationError(ValueError):
    """Evidence is missing, contradictory, unsafe or unavailable."""


def _require(condition, reason):
    if not condition:
        raise VerificationError(reason)


def _uint(value):
    _require(type(value) is int and 0 <= value < 2**64, "Invalid unsigned integer")
    return value


def _hash(value):
    _require(type(value) is str and _HASH.fullmatch(value) and value != "0"*64,
             "Missing or malformed identifier")
    return value


def _rpc(call, method, **params):
    reply = call(method, params)
    _require(type(reply) is dict and "error" not in reply, "RPC evidence unavailable")
    return reply


def _daemon(call, method, **params):
    reply = _rpc(call, method, **params)
    _require(reply.get("status") == "OK" and reply.get("untrusted") is False,
             "Untrusted daemon response")
    return reply


def _header(call, height):
    h = _daemon(call, "get_block_header_by_height", height=height)["block_header"]
    _require(_uint(h["height"]) == height and h["orphan_status"] is False,
             "Wrong or orphaned block")
    return _hash(h["hash"]), _uint(h["timestamp"])


def _tip(call):
    info = _daemon(call, "get_info")
    height = _uint(info["height"])  # block count, not the last block index
    _require(info.get("restricted") is True and info["mainnet"] is True and info["nettype"] == "mainnet" and
             info["synchronized"] is True and info.get("offline", False) is False and
             1 < height and _uint(info["target_height"]) <= height, "Wrong or unsynced daemon")
    return height, _hash(info["top_block_hash"])


# Only verified HTTPS RPC is used for chain data. Never give it wallet RPC requests.
defaults=("us.node.monero.one","node.sethforprivacy.com")
restore_height=3827800  # 119 blocks before this account scheme was first used
def daemon_rpc(host,pin=None):
    """One allowlisted witness. Pin its authenticated leaf across the observation."""
    require(host in defaults)
    def rpc(method,params):
        require(method in ("get_info","get_block_header_by_height","get_last_block_header",
                           "get_block","get_transactions"))
        c=http.client.HTTPSConnection(host,443,timeout=7,context=ssl.create_default_context())
        try:
            c.connect()
            cert=hashlib.sha256(c.sock.getpeercert(binary_form=True)).hexdigest()
            require(rpc.pin is None or rpc.pin==cert)
            rpc.pin=cert
            direct=method=="get_transactions"
            body=params if direct else dict(jsonrpc="2.0",id=1,method=method,params=params)
            c.request("POST","/get_transactions" if direct else "/json_rpc",
                      json.dumps(body),{"Content-Type":"application/json"})
            response=c.getresponse()
            require(response.status==200)
            limit=8000000 if method=="get_block" else 2000000 if direct else 65536
            data=response.read(limit+1)
            require(len(data)<=limit)
            reply=json.loads(data)
            require(type(reply) is dict and "error" not in reply)
            return reply if direct else reply["result"]
        finally:c.close()
    rpc.pin=pin
    return rpc

def validate(host):
    rpc=daemon_rpc(host)
    info=_daemon(rpc,"get_info")
    require(all(info.get(k) is True for k in ("mainnet","restricted","synchronized")))
    require(type(info["height"]) is int and info["height"]>restore_height)
    require(_header(rpc,0)[0]==GENESIS)
    stamp=_daemon(rpc,"get_last_block_header")["block_header"]["timestamp"]
    require(-7200<time.time()-stamp<10800)
    return info["height"],rpc.pin

def inclusion(host,pin,height,txid=None,*,require_seen=False):
    """Two independent daemon observations of one stable mainnet tip and block.

    Only a txid leaves the host. The view wallet supplies amount and address.
    Neither block membership nor a view-only receipt proves unspent status.
    For ambiguous relay recovery both witnesses must see the exact hash.
    Pool presence can acknowledge delivery but never counts as inclusion.
    """
    start=time.monotonic()
    now=int(time.time())
    require(not require_seen or txid is not None)
    if txid is not None:
        _hash(txid)
    other,=(name for name in defaults if name!=host)
    a,b=daemon_rpc(host,pin),daemon_rpc(other)
    tip=_tip(a)
    require(tip[0]==height and _tip(b)==tip)

    def observe(call):
        require(_header(call,0)[0]==GENESIS)
        top,stamp=_header(call,height-1)
        require(top==tip[1] and -7200<now-stamp<10800)
        if txid is None:
            return None
        reply=_daemon(call,"get_transactions",txs_hashes=[txid],prune=True,decode_as_json=False)
        missed,rows=reply.get("missed_tx",[]),reply.get("txs",[])
        if missed==[txid] and rows==[]:
            require(not require_seen)
            return None
        require(missed==[] and type(rows) is list and len(rows)==1)
        tx=rows[0]
        require(tx["tx_hash"]==txid and tx.get("double_spend_seen",False) is False)
        if tx["in_pool"] is True:
            require(not require_seen or tx.get("double_spend_seen") is False)
            return None
        at=_uint(tx["block_height"])
        require(tx["in_pool"] is False and 0<at<height)
        block_hash,stamp=_header(call,at)
        require(at!=height-1 or block_hash==top)
        require(_uint(tx["block_timestamp"])==stamp)
        block=_daemon(call,"get_block",height=at)
        header,ids=block["block_header"],block["tx_hashes"]
        require(header["hash"]==block_hash and header["orphan_status"] is False and
                _uint(header["height"])==at and _uint(header["timestamp"])==stamp and
                type(ids) is list and 0<len(ids)<=100000 and _uint(header["num_txes"])==len(ids)
                and len({_hash(t) for t in ids})==len(ids) and txid in ids)
        return at,block_hash,stamp,ids

    evidence=observe(a)
    require(observe(b)==evidence and _tip(a)==_tip(b)==tip and
            a.pin!=b.pin and 0<=time.monotonic()-start<45)
    at,block_hash=evidence[:2] if evidence else (0,None)
    return dict(txid=txid,height=at,confirmations=height-at if at else 0,
                blockHash=block_hash,tip=tip[1],inclusionVerified=bool(at))

def choose(mode):
    require(mode in ("default",*defaults))
    for host in defaults if mode=="default" else (mode,):
        try:
            height,pin=validate(host)
            return host,height,pin
        except (OSError,KeyError,ValueError,TypeError,http.client.HTTPException):
            continue
    raise RuntimeError("offline")
