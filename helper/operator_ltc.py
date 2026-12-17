"""Read only. Require matching TLS Electrum observations and local PoW checks.

An inclusion proof cannot establish that a later spend is absent. Both remote
servers must agree about availability. Never pass any wallet keys to them.
"""
import concurrent.futures
from decimal import Decimal, ROUND_CEILING
import hashlib
import json
import re
import time

from headers import check_headers, LTC_CHECKPOINT
from host import connect, GENESIS
from operator_ltc_tx import read_output, verify

SERVERS = ("litecoin.stackwallet.com:20063:s", "electrum-ltc.petrkr.net:60002:s")

def require(valid):
    if not valid:
        raise ValueError("Litecoin evidence unavailable")

def observe(ask, txid, index, height, count_only=False):
    ask("server.version", "Paperclip", "1.4")
    require(ask("server.features")["genesis_hash"] == GENESIS["LTC"])
    tip = ask("blockchain.headers.subscribe")
    top = tip["height"]
    require(type(top) is int and top >= LTC_CHECKPOINT[0])
    raw = ask("blockchain.transaction.get", txid, False)
    amount, script = read_output(raw, txid, index)
    key = hashlib.sha256(bytes.fromhex(script)).digest()[::-1].hex()
    history = ask("blockchain.scripthash.get_history", key)
    require(type(history) is list and len(history) <= 512)
    matches = [r["height"] for r in history if r["tx_hash"] == txid]
    require(len(matches) == 1 and type(matches[0]) is int)
    at = matches[0]
    if count_only:
        require(at in (-1,0) or LTC_CHECKPOINT[0]<=at<=top)
        return tip["hex"], top, at
    require((height is None or at == height) and LTC_CHECKPOINT[0] <= at <= top-5)
    proof = ask("blockchain.transaction.get_merkle", txid, at)
    require(proof["block_height"] == at)
    evidence = {}
    verified = check_headers(ask,"LTC",top,int(time.time()),at,evidence=evidence)
    require(verify(raw,txid,index,proof["merkle"],proof["pos"],verified["root"]) == (amount,script))
    require(hashlib.sha256(hashlib.sha256(bytes.fromhex(tip["hex"])).digest()).digest()[::-1].hex() == verified["tip"])
    floor, rate = ask("blockchain.relayfee"), ask("blockchain.estimatefee",6)
    def sats(n):
        require(type(n) in (Decimal,int) and 0 < n <= Decimal("0.01"))
        return int((Decimal(n)*100000000).to_integral_value(rounding=ROUND_CEILING))
    rows = ask("blockchain.scripthash.listunspent", key)
    require(type(rows) is list and len(rows) <= 512)
    outs = [r for r in rows if r["tx_hash"] == txid and r["tx_pos"] == index]
    if outs:
        require(len(outs)==1 and outs[0]["value"]==amount and outs[0]["height"]==at)
    else:
        # Never classify a mempool spend as final.
        require(height is not None and not ask("blockchain.scripthash.get_mempool",key))
    require(ask("blockchain.headers.subscribe")==tip)
    return dict(chain="LTC",hash=verified["tip"],height=top,depth=top-at+1,block=evidence["block"],
                parentMtp=verified["parentMtp"],tipMtp=verified["mtp"],origin=evidence["origin"],
                txid=txid,index=index,raw=raw,script=script,amount=str(amount),coinbase=False,
                floor=sats(floor),rate=max(sats(floor),sats(rate)),branch=proof["merkle"],
                pos=proof["pos"],available=bool(outs))

def read_server(server,txid,index,height,count_only=False):
    with connect(server) as sock, sock.makefile("rb") as stream:
        deadline = time.monotonic()+40
        serial = 0
        def ask(method,*params):
            nonlocal serial
            serial += 1
            req = dict(id=serial,jsonrpc="2.0",method=method,params=params)
            sock.sendall(json.dumps(req).encode()+b"\n")
            while time.monotonic()<deadline:
                obj=json.loads(stream.readline(900000),parse_float=Decimal)
                if obj.get("id") is None:
                    continue
                require(type(obj["id"]) is int and obj["id"]==serial and not obj.get("error"))
                return obj["result"]
            raise TimeoutError()
        return observe(ask,txid,index,height,count_only)

def confirmations(txid,index):
    # A display hint only. Settlement still requires the full proof below.
    start=int(time.time()*1000)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        a,b=pool.map(lambda server:read_server(server,txid,index,None,True),SERVERS)
    require(a==b and 0<=time.time()*1000-start<45000)
    _,top,at=a
    return dict(observed=start,coin="LTC",txid=txid,index=index,count=top-at+1 if at>0 else 0)

def nodes(request):
    start = int(time.time()*1000)
    spend = request["type"]=="ltc-spend"
    require(spend or request["type"]=="ltc-output")
    require(set(request)=={"type","txid","index"} | ({"height"} if spend else set()))
    txid,index,height=request["txid"],request["index"],request.get("height")
    require(re.fullmatch("[a-f0-9]{64}",txid) and type(index) is int and 0<=index<65536)
    require(not spend or type(height) is int and LTC_CHECKPOINT[0]<=height<10000000)
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        a,b = pool.map(lambda server:read_server(server,txid,index,height),SERVERS)
    floor=max(a.pop("floor"),b.pop("floor"))
    rate=max(a.pop("rate"),b.pop("rate"))
    require(a==b and 0<=time.time()*1000-start<45000)
    available=[a.pop("available"),b.pop("available")]
    # Both providers see the same output state. Neither is a private full node.
    return dict(observed=start,LTC=dict(**a,floor=floor,rate=rate,headerVerified=True,
                utxo=available,source="public-electrum-quorum"))
