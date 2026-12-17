"""Read-only portfolio queries. No user-supplied URLs or JSON-RPC methods."""
import json
import os
import time
from urllib.request import (Request, build_opener, ProxyHandler, HTTPRedirectHandler,
                            HTTPDigestAuthHandler)

CG = dict(BTC="bitcoin", LTC="litecoin", XMR="monero", USDC="usd-coin")
PRICES = ("https://api.coingecko.com/api/v3/simple/price?ids=" + ",".join(CG.values())
          + "&vs_currencies=usd&include_last_updated_at=true")
WIDGET = "https://xbt.live/api/widget"
XMR = "http://127.0.0.1:18083/json_rpc"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Unexpected redirect")


def read(url, data=None, auth=None):
    handlers = [ProxyHandler({}), NoRedirect()]
    if auth:
        handlers.append(auth)
    req = Request(url, json.dumps(data).encode() if data else None,
                  {"User-Agent": "PaperclipDEX/0.2", "Content-Type": "application/json"})
    with build_opener(*handlers).open(req, timeout=6) as resp:
        buf = resp.read(524289)
        if len(buf) > 524288:
            raise ValueError("Response too large")
        return json.loads(buf)


def rpc(url, method, params, auth=None):
    result = read(url, dict(jsonrpc="2.0", id=1, method=method, params=params), auth)
    if result.get("error") or result.get("id") != 1:
        raise ValueError("RPC error")
    return result["result"]


def monero():
    # Optional separately managed wallet, explicitly selected on this device.
    login = os.environ.get("PAPERCLIP_XMR_WALLET_RPC_LOGIN", "")
    user, _, password = login.partition(":")
    if not user or not password:
        return {"unlinked": True}
    auth = HTTPDigestAuthHandler()
    auth.add_password("monero-rpc", XMR, user, password)
    result = rpc(XMR, "get_balance", {"account_index": 0}, auth)
    amount = result["balance"]
    if type(amount) is not int or not 0 <= amount < 2**64:
        raise ValueError()
    return {"amount": str(amount)}


def prices():
    rates = {}
    source = None
    try:
        data = read(PRICES)
    except (OSError, ValueError):
        data = {}
    if not isinstance(data,dict):
        data = {}
    now = time.time()
    for coin, key in CG.items():
        item = data.get(key) or {}
        if not isinstance(item,dict):
            continue
        price, at = item.get("usd"), item.get("last_updated_at")
        if (type(price) in (float, int) and 0 < price < 1e9 and
                type(at) is int and -60 <= now - at <= 900):
            rates[coin] = price
    if "XBT" not in rates:
        try:
            widget = read(WIDGET)
            at = widget["updated"]
            if type(at) is int and -60 <= time.time()-at/1000 <= 900:
                for coin,field in (("XBT","price"),("BTC","btcUsd")):
                    price = widget.get(field)
                    if coin not in rates and type(price) in (float,int) and 0 < price < 1e9:
                        rates[coin] = price
                        if coin=="XBT":
                            source = "XBT.live"
        except (OSError, KeyError, ValueError, TypeError, OverflowError):
            pass
    return {"rates": rates, "xbtSource": source}
