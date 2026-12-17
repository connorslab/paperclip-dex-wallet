"""Local Nostr relay transport for encrypted BasicSwap events."""
import asyncio
import hashlib
import json
import re
import secrets
import time
from pathlib import Path
import sys

# This pure-Python wheel is a zip import. Never fall back to site packages.
WHEEL = Path(__file__).resolve().with_name("websockets-15.0.1-py3-none-any.whl")
if hashlib.sha256(WHEEL.read_bytes()).hexdigest() != "f7a866fbc1e97b5c617ee4116daaa09b722101d4a3c170c787450ba409f9736f":
    raise ImportError("Wrong websockets package")
sys.path.insert(0, str(WHEEL))
from websockets.asyncio.client import connect
from websockets.exceptions import ConnectionClosed

RELAYS = ("relay.primal.net", "nos.lol", "relay.damus.io")
PAGE = 128
MAX_EVENTS = 256
MAX_BYTES = 760000
# An 11 KiB Monero proof message fits this compact JSON event budget after
# SMSG framing and base64. Keep BasicSwap's larger inbound limits separate.
PUBLISH_EVENT_BYTES = 16000
READ_FRAME = 65536 + 8192

class Direct(connect):
    def process_redirect(self, exc):
        return exc

def encode(data):
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False)

def envelope(event, limit=PUBLISH_EVENT_BYTES):
    try:
        if set(event) != {"id","kind","tags","created_at","pubkey","content","sig"}:
            return False
        packed = [0, event["pubkey"],event["created_at"],event["kind"],event["tags"],event["content"]]
        return (event["kind"] == 4859 and type(event["created_at"]) is int
                and isinstance(event["content"],str) and len(event["content"]) <= 65536
                and bool(re.fullmatch("[0-9a-f]{64}",event["pubkey"]))
                and ["t","bsx"] in event["tags"] and len(encode(event).encode()) <= limit
                and hashlib.sha256(encode(packed).encode()).hexdigest() == event["id"]
                and bool(re.fullmatch("[0-9a-f]{128}",event["sig"])))
    except (ValueError, KeyError, TypeError, RecursionError):
        return False

def unexpired(item, now):
    # The recipient still verifies the signed SMSG timestamp and TTL locally.
    expiry = [t[1] for t in item["tags"] if isinstance(t,list)
              and len(t)>=2 and t[0]=="expiration"]
    return (len(expiry)==1 and isinstance(expiry[0],str)
            and re.fullmatch("[0-9]{1,16}",expiry[0]) and int(expiry[0])>now)

async def replay(host, since, now, found):
    # Keep the cursor and budgets local to this relay across one reconnect.
    until = now + 60
    limit = PAGE
    remaining = 4 * 1024 * 1024
    frames = 2048
    pages = 10
    for attempt in range(2):
        try:
            async with Direct("wss://"+host, proxy=None, compression=None,
                    open_timeout=5, close_timeout=1, max_size=READ_FRAME) as sock:
                while pages:
                    pages -= 1
                    sub = secrets.token_hex(12)
                    query = {"kinds":[4859],"#t":["bsx"],"since":since,"until":until,"limit":limit}
                    await sock.send(encode(["REQ",sub,query]))
                    received = 0
                    oldest = until
                    async for raw in sock:
                        remaining -= len(raw.encode() if isinstance(raw,str) else raw)
                        frames -= 1
                        if remaining < 0 or frames < 0:
                            return False
                        try:
                            row = json.loads(raw)
                        except (ValueError, RecursionError):
                            continue
                        if not isinstance(row,list) or row[1:2] != [sub]:
                            continue
                        if row == ["EOSE",sub]:
                            break
                        if row[0] == "CLOSED":
                            return False
                        if row[0] != "EVENT":
                            continue
                        # Even duplicates and expired events consume relay slots.
                        received += 1
                        if received > limit:
                            return False
                        if len(row)!=3 or not envelope(row[2], READ_FRAME):
                            continue
                        item = row[2]
                        stamp = item["created_at"]
                        if not since <= stamp <= until:
                            continue
                        oldest = min(oldest,stamp)
                        if unexpired(item,now):
                            found.setdefault(item["id"],item)
                    else:
                        raise EOFError()
                    if received < limit:
                        return True
                    # Nostr timestamps have second precision. Replay the boundary
                    # inclusively and widen a crowded second instead of skipping it.
                    if oldest == until:
                        if limit >= 512:
                            return False
                        limit *= 2
                    else:
                        until, limit = oldest, PAGE
                    await sock.send(encode(["CLOSE",sub]))
                return False
        except (OSError, EOFError, ConnectionClosed):
            if not attempt:
                await asyncio.sleep(0.1)
    return False

def batch(found, complete):
    # The native host uses default JSON escaping. Budget that actual wire size.
    def order(item):
        return item["created_at"],item["id"]
    ordered = sorted(found.values(),key=order)
    events = []
    size = len(json.dumps({"events":[],"complete":False}).encode())
    # Keep recent replies on every poll. On overflow, vary the remaining
    # candidates so repeated checks can reach older replies without storing
    # a peer identifier, cursor or ciphertext on the gateway.
    shuffled = False
    while ordered and len(events) < MAX_EVENTS:
        if not shuffled and (len(events) >= MAX_EVENTS//2 or size >= MAX_BYTES//2):
            secrets.SystemRandom().shuffle(ordered)
            shuffled = True
        item = ordered.pop()
        cost = len(json.dumps(item).encode()) + 2
        if size + cost <= MAX_BYTES:
            events.append(item)
            size += cost
    events.sort(key=order)
    return {"events":events,"complete":complete and len(events)==len(found)}

async def exchange(msg):
    if msg.get("type") != "nostr-peer":
        raise ValueError()
    publish = set(msg) == {"type","event","approval"}
    now = int(time.time())
    if publish:
        event = msg["event"]
        if (not envelope(event) or msg["approval"] != event["id"]
                or not now-600 < event["created_at"] <= now+60
                or event["tags"] != [["t","bsx"],["expiration",str(event["created_at"]+3600)]]):
            raise ValueError()
        frame = encode(["EVENT",event])
    else:
        if set(msg) != {"type","since"} or type(msg["since"]) is not int or not now-172860 <= msg["since"] <= now+60:
            raise ValueError()
    found = {}
    async def one(host):
        try:
            if not publish:
                async with asyncio.timeout(9):
                    return await replay(host,msg["since"],now,found)
            async with asyncio.timeout(9), Direct("wss://"+host, proxy=None, compression=None,
                    open_timeout=5, close_timeout=1, max_size=18000) as sock:
                await sock.send(frame)
                async for raw in sock:
                    row = json.loads(raw)
                    if not isinstance(row,list):
                        continue
                    if row[:2] == ["OK",event["id"]] and len(row)>=3:
                        return row[2] is True
        except Exception:
            pass
        return False
    count = sum(await asyncio.gather(*(one(host) for host in RELAYS)))
    if publish:
        return {"ack":event["id"] if count else None,"accepted":count}
    # A quiet relay cannot establish that another relay's backlog was drained.
    # The wallet can still authenticate a matching reply in an incomplete batch.
    return batch(found,count==len(RELAYS))
