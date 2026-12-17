"""One explicit header, price or balance check. No signing or generic RPC."""
import ipaddress
import os
import json
import re
import socket
import ssl
import time
from pathlib import Path

from headers import CHECKPOINTS, extended_hash, check_headers
from balances import monero, prices

GENESIS = dict(BTC='000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
               LTC='12a765e31ffd4059bada1e25190f6e98c99d9714d334efa41a195a7e7e04bfe2')
GENESIS['XBT'] = GENESIS['BTC']
FORK_HASH = '0000000000000050c1e5f69672f459293be14f46e5a494e7a8c8541396f18eeb'
PRIVATE = tuple(map(ipaddress.ip_network, ['127.0.0.0/8','10.0.0.0/8','172.16.0.0/12',
                                            '192.168.0.0/16','::1/128','fc00::/7']))


# Each native message starts a separate process. Repeated handshakes after
# a timeout can extend the pool's connection limit for the entire network.
POOL_ENDPOINT = 'pool.paperclip-xbt.xyz:50002:s'
POOL_COOLDOWN = 45


class PoolBackoff(ConnectionError):
    def __init__(self, remaining):
        super().__init__('Waiting to reconnect to Electrum')
        self.retry_after = remaining


def connect(endpoint):
    local = os.environ.get('LOCALAPPDATA')
    if endpoint != POOL_ENDPOINT or not local:
        return _dial(endpoint)
    marker = Path(local) / 'PaperclipDEX' / 'Wallet-v1' / 'electrum-pool-backoff'
    try:
        age = time.time() - marker.stat().st_mtime
    except OSError:
        age = POOL_COOLDOWN
    if 0 <= age < POOL_COOLDOWN:
        raise PoolBackoff(POOL_COOLDOWN - int(age))
    try:
        return _dial(endpoint)
    except ConnectionError as failure:
        # Store only a timestamp. Never replay a request or change its server.
        try:
            marker.parent.mkdir(parents=True, exist_ok=True)
            marker.touch()
        except OSError:
            raise failure from None
        raise PoolBackoff(POOL_COOLDOWN) from None


def _dial(endpoint):
    m = re.fullmatch(r'([a-z0-9.-]{1,253}|\[[a-f0-9:]{2,39}\]):([1-9]\d{0,4}):([st])', endpoint)
    if not m or int(m[2]) > 65535:
        raise ValueError()
    host = m[1].strip('[]')
    for family, kind, proto, _, addr in socket.getaddrinfo(host, int(m[2]), type=socket.SOCK_STREAM):
        ip = ipaddress.ip_address(addr[0])
        if ip.is_multicast or ip.is_unspecified or ip.is_link_local:
            continue
        if m[3] == 't' and not any(ip in net for net in PRIVATE):
            continue
        sock = socket.socket(family, kind, proto)
        sock.settimeout(5)
        try:
            sock.connect(addr)
            if m[3] == 's':
                return ssl.create_default_context().wrap_socket(sock, server_hostname=host)
            return sock
        except OSError:
            sock.close()
    raise ConnectionError()


def probe(coin, endpoint, scripts=None, inclusion=None, watch=None):
    if coin not in GENESIS:
        raise ValueError()
    if inclusion is not None and (coin == 'LTC' or not isinstance(inclusion, dict)
            or set(inclusion) != {'height','txid'} or type(inclusion['height']) is not int
            or not re.fullmatch('[0-9a-f]{64}', inclusion['txid'])):
        raise ValueError()
    with connect(endpoint) as sock, sock.makefile('rb') as reader:
        deadline = time.monotonic() + 35
        def request(i, method, *params):
            if time.monotonic() >= deadline:
                raise TimeoutError()
            msg = dict(jsonrpc='2.0', id=i, method=method, params=params)
            sock.sendall(json.dumps(msg).encode()+b'\n')
            while time.monotonic() < deadline:
                resp = json.loads(reader.readline(900000))
                if resp.get('id') is None:
                    continue  # Subscription notification, not this request's reply.
                if resp.get('id') != i or resp.get('error'):
                    raise ValueError()
                return resp['result']
            raise TimeoutError()

        request(1, 'server.version', 'PaperclipDEX', '1.8' if coin == 'XBT' else '1.4')
        genesis = request(2, 'server.features')['genesis_hash']
        if genesis != GENESIS[coin]:
            raise ValueError()
        if coin != 'LTC':
            raw = bytes.fromhex(request(3, 'blockchain.block.header', 961640))
            if coin == 'XBT':
                if len(raw) != 164 or extended_hash(raw) != FORK_HASH:
                    raise ValueError()
            elif len(raw) != 80:
                raise ValueError()
        height = request(4, 'blockchain.headers.subscribe')['height']
        if type(height) is not int or not 0 < height < 2**31:
            raise ValueError()
        if coin != 'LTC':
            serial = 10
            def ask(method, *args):
                nonlocal serial
                serial += 1
                return request(serial, method, *args)
            at = inclusion['height'] if inclusion else None
            verified = check_headers(ask, coin, height, int(time.time()), at)
            if watch is not None:
                if not re.fullmatch('[0-9a-f]{64}', watch):
                    raise ValueError()
                history = ask('blockchain.scripthash.get_history', watch)
                if type(history) is not list or len(history) > 32:
                    raise ValueError()
                candidates = []
                for item in history:
                    h, txid = item['height'], item['tx_hash']
                    if (type(h) is not int or not -1 <= h <= height or
                            not re.fullmatch('[0-9a-f]{64}', txid)):
                        raise ValueError()
                    if h >= CHECKPOINTS[coin][0]:
                        candidates.append(dict(height=h, txid=txid))
                return dict(coin=coin, height=height, candidates=candidates, **verified)
            if inclusion:
                txid = inclusion['txid']
                proof = ask('blockchain.transaction.get_merkle', txid, at)
                if (proof['block_height'] != at or type(proof['pos']) is not int or
                        not 1 <= proof['pos'] < 1000000 or type(proof['merkle']) is not list or
                        not 1 <= len(proof['merkle']) <= 20 or
                        any(not re.fullmatch('[0-9a-f]{64}', s) for s in proof['merkle'])):
                    raise ValueError()
                raw = ask('blockchain.transaction.get', txid, False)
                if len(raw) > 800000 or not re.fullmatch('[0-9a-f]+', raw):
                    raise ValueError()
                return dict(coin=coin, height=height, at=at, raw=raw, pos=proof['pos'],
                            branch=proof['merkle'], **verified)
        if scripts is None:
            return dict(height=height)
        if (type(scripts) is not list or len(scripts) != 2 or
                any(not re.fullmatch("[a-f0-9]{64}", s) for s in scripts)
                or scripts[0] == scripts[1]):
            raise ValueError()
        total = 0
        for i, script in enumerate(scripts, 5):
            balance = request(i, "blockchain.scripthash.get_balance", script)["confirmed"]
            if type(balance) is not int or not 0 <= balance < 2**63:
                raise ValueError()
            total += balance
        return dict(height=height, amount=str(total))


def query(msg):
    if msg == {"prices": True}:
        return prices()
    if msg == {"coin": "XMR"}:
        return monero()
    if set(msg) in ({"coin", "endpoint"}, {"coin", "endpoint", "scripts"},
                    {"coin", "endpoint", "inclusion"}) or (
            set(msg) == {"coin","endpoint","watch"} and msg["coin"] in ("BTC","XBT")
            and type(msg["watch"]) is str):
        return probe(**msg)
    raise ValueError()
