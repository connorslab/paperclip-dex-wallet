"""Fixed-upstream WebSocket adapter for Electrum. Run beside the server."""
import asyncio
import json
import logging
import os
import re
import ssl

from aiohttp import WSMsgType, web

TLS = ssl.create_default_context()
ORIGIN = re.compile(r"(?:chrome-extension://[a-p]{32}|moz-extension://[0-9a-f-]{36})")
TARGETS = {}
# A selector names a fixed upstream. Never use a client-supplied address.
for coin, backups in {"btc": ("acinq", "bluewallet"), "xbt": ("lazarus", "kilombino"), "ltc": ()}.items():
    for provider in ("", *backups):
        suffix = "_" + provider if provider else ""
        target = os.environ.get("ELECTRUM_" + (coin + suffix).upper())
        if target:
            host, port = target.rsplit(":", 1)
            query = "provider=" + provider if provider else ""
            TARGETS[coin, query] = (host, int(port), None if host == "127.0.0.1" else TLS)


def number(n, low=0, high=2147483647):
    return type(n) is int and low <= n <= high


def digest(s):
    return isinstance(s, str) and re.fullmatch("[0-9a-f]{64}", s)


def allowed(method, args):
    match method, args:
        case ("server.features" | "blockchain.headers.subscribe" | "blockchain.relayfee"), []:
            return True
        case "blockchain.block.header", [h]:
            return number(h)
        case "blockchain.block.headers", [h, count]:
            return number(h) and number(count, 1, 512)
        case ("blockchain.scripthash.listunspent" | "blockchain.scripthash.get_history" |
              "blockchain.scripthash.get_balance"), [key]:
            return digest(key)
        case "blockchain.transaction.get_merkle", [txid, h]:
            return digest(txid) and number(h, 1)
        case "blockchain.transaction.get", [txid, False]:
            return digest(txid)
        case "blockchain.estimatefee", [n]:
            return number(n, 1, 1008)
        case "blockchain.transaction.broadcast", [raw]:
            return (isinstance(raw, str) and 120 <= len(raw) <= 155648 and
                    len(raw) % 2 == 0 and re.fullmatch("[0-9a-f]+", raw))
    return False


async def forward(ws, writer, coin):
    serial = 0
    headers = 0
    async for frame in ws:
        if frame.type != WSMsgType.TEXT or serial >= 768:
            return
        req = json.loads(frame.data)
        serial += 1
        if not isinstance(req, dict) or not number(req.get("id"), serial, serial):
            return
        method, args = req.get("method"), req.get("params")
        if serial == 1:
            versions = ("1.8", ["1.4", "1.8"]) if coin == "xbt" else ("1.4",)
            if method != "server.version" or not any(args == ["Paperclip", v] for v in versions):
                return
        elif not allowed(method, args):
            return
        if method == "blockchain.block.headers":
            headers += args[1]
            if headers > 90000:
                return
        query = dict(jsonrpc="2.0", id=serial, method=method, params=args)
        writer.write(json.dumps(query, separators=(",", ":")).encode() + b"\n")
        await writer.drain()
        if method == "blockchain.transaction.broadcast":
            # The reply is read by the other task. Never accept a second send.
            await ws.receive()
            return


async def replies(ws, reader):
    remaining = 32 * 1024 * 1024
    while line := await reader.readline():
        remaining -= len(line)
        if remaining < 0 or not line.endswith(b"\n"):
            return
        await ws.send_str(line.decode("utf-8"))


async def socket(request):
    coin = request.match_info["coin"]
    target = TARGETS.get((coin, request.rel_url.raw_query_string))
    if not target or not ORIGIN.fullmatch(request.headers.get("Origin", "")):
        raise web.HTTPForbidden()
    ws = web.WebSocketResponse(compress=False, max_msg_size=156000, timeout=2)
    await ws.prepare(request)
    host, port, tls = target
    try:
        async with asyncio.timeout(45):
            reader, writer = await asyncio.wait_for(
                asyncio.open_connection(host, port, ssl=tls, limit=900000), 6)
            tasks = (asyncio.create_task(forward(ws, writer, coin)),
                     asyncio.create_task(replies(ws, reader)))
            try:
                await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
            finally:
                writer.close()
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
    except (OSError, TimeoutError):
        pass
    finally:
        await ws.close()
    return ws


if __name__ == "__main__":
    if not TARGETS:
        raise SystemExit("Configure at least one ELECTRUM_BTC, ELECTRUM_XBT or ELECTRUM_LTC upstream.")
    logging.disable(logging.CRITICAL)
    app = web.Application()
    app.router.add_get("/electrum/{coin}", socket)
    web.run_app(app, host="127.0.0.1", port=8796, access_log=None, print=None)
