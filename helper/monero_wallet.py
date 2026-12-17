"""Local wallet RPC for one explicitly linked, independently backed up XMR account."""
import hashlib
import http.client
import json
import os
import re
import time
from urllib.parse import urlsplit
from urllib.request import Request, HTTPDigestAuthHandler, parse_http_list, parse_keqv_list
from balances import XMR

def require(ok):
    if not ok:
        raise ValueError("Unexpected Monero wallet response")

def atomic(n):
    require(type(n) is int and 0 <= n < 2**64)
    return str(n)

def address(value):
    require(isinstance(value,str) and re.fullmatch(r"[48][1-9A-HJ-NP-Za-km-z]{94}",value))
    return value

def linked(port=None, login=None, timeout=15):
    if port is not None:
        require(type(port) is int and 1024<=port<=65535)
    endpoint=XMR if port is None else f"http://127.0.0.1:{port}/json_rpc"
    user,_,password=(login or os.environ.get("PAPERCLIP_XMR_WALLET_RPC_LOGIN","")).partition(":")
    if not (user and password):
        raise PermissionError("login")
    require(re.fullmatch(r"[A-Za-z0-9_.-]{1,128}",user))
    auth=HTTPDigestAuthHandler()
    auth.add_password("monero-rpc",endpoint,user,password)
    return MoneroWallet(lambda method,params:local_rpc(method,params,auth,endpoint,timeout))

def local_rpc(method,params,auth,endpoint,timeout):
    # Wallet RPC binds the digest challenge to a single HTTP connection.
    url=urlsplit(endpoint)
    require(url.hostname=="127.0.0.1")
    conn=http.client.HTTPConnection(url.hostname,url.port,timeout=timeout)
    try:
        body=json.dumps(dict(jsonrpc="2.0",id=1,method=method,params=params)).encode()
        headers={"Content-Type":"application/json"}
        # Never disclose wallet arguments before negotiating authentication.
        conn.request("POST",url.path,b'{"jsonrpc":"2.0","id":1,"method":"get_version","params":{}}',headers)
        challenge=conn.getresponse()
        require(challenge.status==401)
        challenge.read(4096)
        for name,value in challenge.getheaders():
            if name.lower()!="www-authenticate" or not value.startswith("Digest "):
                continue
            fields=parse_keqv_list(parse_http_list(value[7:]))
            if fields.get("algorithm","MD5")=="MD5" and fields.get("realm")=="monero-rpc":
                token=auth.get_authorization(Request(endpoint,body),fields)
                require(token)
                headers["Authorization"]="Digest "+token
                break
        require("Authorization" in headers)
        conn.request("POST",url.path,body,headers)
        reply=conn.getresponse()
        if reply.status==401:
            raise PermissionError("auth")
        require(reply.status==200)
        # A long-lived account can have thousands of address or balance rows.
        limit=16*1024*1024 if method in ("get_address","get_balance") else 524288
        payload=reply.read(limit+1)
        require(len(payload)<=limit)
        result=json.loads(payload)
        if result.get("error"):
            raise ValueError("Monero RPC error "+str(int(result["error"]["code"])))
        require(result["id"]==1)
        return result["result"]
    finally:
        conn.close()

class MoneroWallet:
    def __init__(self,call):
        self.call=call
        self.pending=None

    def current(self):
        primary=address(self.call("get_address",{"account_index":0,"address_index":[0]})["address"])
        require(primary.startswith("4"))
        return hashlib.sha256(primary.encode("ascii")).hexdigest(),primary

    def check(self,value):
        info=self.call("validate_address",{"address":address(value),"any_net_type":True,"allow_openalias":False})
        require(info["valid"] is True and info["nettype"]=="mainnet" and not info["integrated"])

    def request(self,msg):
        op=msg["op"]
        account,primary=self.current()
        if op=="link":
            self.check(primary)
            return dict(account=account,primary=primary)
        require(msg["account"]==account)
        if op=="balance":
            b=self.call("get_balance",{"account_index":0})
            require(b["balance"]>=b["unlocked_balance"])
            pool=self.call("get_transfers",{"account_index":0,"pool":True}).get("pool",[])
            return dict(amount=atomic(b["unlocked_balance"]),balance=atomic(b["balance"]),
                        locked=atomic(b["balance"]-b["unlocked_balance"]),
                        pending=atomic(sum(int(atomic(t["amount"])) for t in pool if not t.get("double_spend_seen"))),
                        height=self.call("get_height",{})["height"])
        if op in ("receive","existing"):
            if op=="receive":
                result=self.call("create_address",{"account_index":0})
            else:
                index=msg["index"]
                require(type(index) is int and 0<index<2**32)
                result,=self.call("get_address",{"account_index":0,"address_index":[index]})["addresses"]
                require(result["address_index"]==index)
            a=address(result["address"])
            require(a.startswith("8") and type(result["address_index"]) is int and result["address_index"]>0)
            self.check(a)
            if op=="receive":
                self.call("store",{})
            require(self.current()[0]==account)
            return dict(address=a,index=result["address_index"])
        if op=="prepare":
            require(self.pending is None and re.fullmatch("[1-9][0-9]{0,19}",msg["amount"]))
            amount=int(msg["amount"])
            self.check(msg["to"])
            funds=self.call("get_balance",{"account_index":0})["unlocked_balance"]
            require(0<amount<funds<2**64)
            result=self.call("transfer",dict(account_index=0,
                destinations=[dict(address=msg["to"],amount=amount)],
                do_not_relay=True,get_tx_metadata=True,priority=1))
            txid,fee,metadata=result["tx_hash"],result["fee"],result["tx_metadata"]
            require(re.fullmatch("[0-9a-f]{64}",txid) and result["amount"]==amount and
                    type(fee) is int and 0<fee<=10000000000 and amount+fee<=funds and
                    re.fullmatch("[0-9a-f]+",metadata) and self.current()[0]==account)
            # Metadata may contain sensitive transaction material. Never return it
            # to the browser, write it to disk, or accept it from an extension.
            self.pending=(account,txid,metadata,time.monotonic()+60)
            return dict(txid=txid,amount=atomic(amount),fee=atomic(fee),to=msg["to"])
        if op=="relay":
            record,self.pending=self.pending,None
            require(record and (account,msg["txid"])==record[:2] and time.monotonic()<record[3])
            result=self.call("relay_tx",{"hex":record[2]})
            require(result["tx_hash"]==record[1])
            return dict(txid=record[1])
        raise ValueError("Unsupported wallet request")
