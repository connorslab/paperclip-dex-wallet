# From BasicSwap 7b4b9553 (MIT, see BASICSWAP-LICENSE)
from hashlib import sha256, blake2b

def tagged_hash(tag: str, data: bytes) -> bytes:
    prefix = sha256(tag.encode("ascii")).digest()
    return sha256(prefix + prefix + data).digest()


def extended_hash(raw: bytes) -> str:
    # Knots CBlockHeader::GetHash commits to the fields in a different order
    # than the wire header. The last 32 bytes are the merge-mining commitment.
    version = raw[:4]
    prev = raw[4:36][::-1]
    merkle_root_and_time = raw[36:72]
    bits = raw[72:76]
    nonce = raw[76:84]
    nonce3 = raw[84:88]
    extranonce = raw[88:104]
    time_offset = raw[104:108]
    txcount = raw[108:110]
    flags = raw[110]
    xor_key = raw[112:128]
    h1 = tagged_hash(
        "Bitcoin block header 1",
        version
        + prev
        + raw[128:132]
        + merkle_root_and_time
        + bytes(1)  # Reserved high timestamp byte.
        + bits
        + txcount
        + bytes(2)  # Committed as a 32-bit integer.
        + raw[110:112]
        + tagged_hash("Bitcoin block hash PoW XOR key", xor_key),
    )
    hook = tagged_hash("Merge-mining hook", h1 + bytes(32) + raw[132:])
    inner = blake2b(bytes(4) + hook + extranonce, digest_size=32).digest()
    tail = nonce + time_offset + nonce3 + inner
    profile = flags & 3
    if profile == 0:
        hidden = tagged_hash("Bitcoin prevblock header, hashed", prev)
        payload = bytes(6) + hidden[6:] + tail
    elif profile == 1:
        payload = nonce + nonce3 + time_offset + inner + hook
    else:
        payload = bytes(48 if profile == 2 else 80) + hook + tail
    digest = blake2b(payload, digest_size=32).digest()
    if any(xor_key):
        mask = int.from_bytes(
            tagged_hash("Bitcoin block hash PoW XOR mask", xor_key), "big"
        )
        mask &= (1 << (256 - raw[111])) - 1
        digest = (int.from_bytes(digest, "big") ^ mask).to_bytes(32, "big")
    return digest.hex()


# Epoch boundaries checked against a second block source for each chain.
# Ten earlier headers are authenticated backwards by the pinned hash for MTP.
CHECKPOINTS = {
    "BTC": (979776, "00000000000000000000c067ef208d790c0c7412a13491415298d39117cb8324"),
    "XBT": (985824, "000000000000000061feabaca0b1e92811bad9274de134deef0fa2a54a06b224"),
}
# Verification only. CHECKPOINTS also controls wallet and RPC chain selection.
LTC_CHECKPOINT = (3227616, "2faa8c391930b2d9071ca5f2066b55220f78aa5ae6fbef24738403e33f7bf6b9")
LIMIT = (1 << 224) - 1
EPOCH = 2016
PERIOD = 14 * 86400
LTC_LIMIT = (1 << 236) - 1
LTC_PERIOD = EPOCH * 150


# Knots 29.5.1 CoinbaseMaturityPolicy, evaluated at the generating block.
# Wallet maturity needs depth + 1 confirmations. Never use the current date.
def reward_depth(coin, height, parent_mtp):
    if coin != "XBT":
        return 100
    if height < 979919:
        return 6480
    return 100 if parent_mtp is not None and parent_mtp >= 1819756800 else 25920

# Historical rewards can predate the current checkpoint. Authenticate the
# older headers backwards through the pin, never through a server-supplied root.
def reward_floor(coin):
    return 961640 if coin=="XBT" else CHECKPOINTS[coin][0]-25920

def compact(target):
    size = (target.bit_length() + 7) // 8
    high = (target << 24) >> (8 * size)
    if high & 0x800000:
        size += 1
        high >>= 8
    return (size << 24) | high


def target_of(bits):
    return _target(bits, LIMIT)


def _target(bits, limit):
    size = bits >> 24
    target = ((bits & 0x7fffff) << (8 * size)) >> 24
    if not 0 < target <= limit or bits != compact(target):
        raise ValueError("Invalid proof of work target")
    return target


def retarget(bits, span):
    span = max(PERIOD // 4, min(span, PERIOD * 4))
    return compact(min(LIMIT, target_of(bits) * span // PERIOD))


def ltc_retarget(bits, span):
    span = max(LTC_PERIOD // 4, min(span, LTC_PERIOD * 4))
    return compact(min(LTC_LIMIT, _target(bits, LTC_LIMIT) * span // LTC_PERIOD))


def ltc_pow(header):
    from hashlib import scrypt
    work = scrypt(header, salt=header, n=1024, r=1, p=1, dklen=32)
    return int.from_bytes(work, "little")


def check_headers(request, coin, height, now, inclusion=None, *, blocks=None, evidence=None, historical_reward=False):
    litecoin = coin == "LTC"
    start, checkpoint = LTC_CHECKPOINT if litecoin else CHECKPOINTS[coin]
    # A single 25,920-block XBT reward spans more than ten epochs.
    if not start <= height < start + (32 if coin=="XBT" else 10) * EPOCH:
        raise ValueError("Outside supported header range")
    floor=reward_floor(coin) if historical_reward and not litecoin else start
    if inclusion is not None and not floor <= inclusion <= height:
        raise ValueError("Outside verified interval")
    width = 164 if coin == "XBT" else 80
    times = []
    last_bits = epoch_time = None
    previous = root = parent_mtp = None
    # Authenticate the entire parent median even at the LTC checkpoint.
    cursor = max(0, start - 11) if coin in ("XBT","LTC") else start - 10
    if historical_reward and inclusion is not None and inclusion<start:
        cursor=max(floor,inclusion-11) if coin=="XBT" else inclusion
    inclusion_header = None
    while cursor <= height:
        count = min(512, height - cursor + 1)
        batch = request("blockchain.block.headers", cursor, count)
        raw = bytes.fromhex(batch["hex"])
        n = batch["count"]
        if type(n) is not int or not min(count, 64) <= n <= count or len(raw) != width * n:
            raise ValueError("Unexpected header batch")
        for offset in range(0, len(raw), width):
            header = raw[offset:offset + width]
            if previous and header[4:36][::-1].hex() != previous:
                raise ValueError("Disconnected headers")
            timestamp = int.from_bytes(header[68:72], "little")
            bits = int.from_bytes(header[72:76], "little")
            if coin == "XBT":
                if not header[3] & 128 or int.from_bytes(header[128:132], "little") != cursor:
                    raise ValueError("Invalid extended header")
                if header[110] & 4:
                    timestamp = (timestamp + int.from_bytes(header[104:108], "little")) & 0xffffffff
                digest = extended_hash(header)
            else:
                digest = sha256(sha256(header).digest()).digest()[::-1].hex()
            if litecoin:
                # Block links and the checkpoint use SHA256d, only work uses scrypt.
                target = _target(bits, LTC_LIMIT)
                if ltc_pow(header) > target:
                    raise ValueError("Insufficient header work")
            elif int(digest, 16) > target_of(bits):
                raise ValueError("Insufficient header work")
            if cursor == start and digest != checkpoint:
                raise ValueError("Checkpoint mismatch")
            if cursor > start:
                expected = last_bits
                if cursor % EPOCH == 0:
                    adjust = ltc_retarget if litecoin else retarget
                    expected = adjust(last_bits, times[-1] - epoch_time)
                if bits != expected or timestamp <= sorted(times)[len(times) // 2]:
                    raise ValueError("Invalid difficulty or block time")
            if cursor % EPOCH == 0:
                # Litecoin counts 2016 intervals, except the first retarget
                # which starts at genesis and counts 2015.
                epoch_time = times[-1] if litecoin and cursor else timestamp
            if timestamp > now + 7200:
                raise ValueError("Future header")
            if cursor == inclusion:
                root = header[36:68][::-1].hex()
                parent_mtp = sorted(times)[len(times) // 2] if times else None
                inclusion_header = (header, digest)
            if blocks is not None and cursor >= start:
                blocks[cursor] = (header[36:68], sorted(times)[5] if len(times)==11 else None)
            times = times[-10:] + [timestamp]
            previous, last_bits = digest, bits
            cursor += 1
    mtp = sorted(times)[5]
    if mtp < now - 21600 or timestamp < now - 10800:
        raise ValueError("Stale tip")
    if evidence is not None and inclusion_header is not None:
        header, digest = inclusion_header
        evidence.update(origin=header.hex(), block=digest)
    return dict(tip=previous, mtp=mtp, root=root, parentMtp=parent_mtp)
