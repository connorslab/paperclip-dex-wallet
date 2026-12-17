"""Bounded, offline Litecoin transparent transaction and inclusion checks.

All hex is lowercase. Hash arguments use Electrum display order. The caller
must independently establish header identity, chain, depth and unspent status.
The transaction Merkle root commits to the txid, not to the witness.
"""

from hashlib import sha256
import re


_MAX_MONEY = 84_000_000 * 100_000_000
_MAX_RAW = 400_000
_MAX_DEPTH = 20
_HEX = re.compile("[0-9a-f]+")


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _hash256(data):
    return sha256(sha256(data).digest()).digest()


def _hash_bytes(value):
    _require(type(value) is str and len(value) == 64 and _HEX.fullmatch(value),
             "Invalid display hash")
    return bytes.fromhex(value)[::-1]


def read_output(raw, txid, index):
    """Locate an untrusted candidate (atomic amount, script hex). No inclusion proof."""
    expected = _hash_bytes(txid)
    _require(type(index) is int and index >= 0, "Invalid output index")
    _require(type(raw) is str and 0 < len(raw) <= 2 * _MAX_RAW and
             len(raw) % 2 == 0 and _HEX.fullmatch(raw), "Invalid raw transaction")
    data = bytes.fromhex(raw)
    offset = 0

    def take(size):
        nonlocal offset
        end = offset + size
        _require(end <= len(data), "Truncated transaction")
        block = data[offset:end]
        offset = end
        return block

    def number(size):
        return int.from_bytes(take(size), "little")

    def count(limit):
        tag = number(1)
        if tag < 253:
            value = tag
        else:
            size = {253: 2, 254: 4, 255: 8}[tag]
            value = number(size)
            minimum = {2: 253, 4: 65536, 8: 1 << 32}[size]
            _require(value >= minimum, "Noncanonical CompactSize")
        _require(value <= limit, "Transaction field too large")
        return value

    _require(number(4) in (1, 2), "Unsupported transaction version")
    witness = data[offset:offset+1] == b"\x00"
    if witness:
        # No MWEB flag (including an empty HogEx body) or unknown optional data.
        _require(take(2) == b"\x00\x01", "Unsupported transaction flags")
    start = offset
    inputs = count(512)
    _require(inputs > 0, "No inputs")
    seen = set()
    for _ in range(inputs):
        prev, vout = take(32), number(4)
        _require(any(prev) and vout != 0xffffffff, "Coinbase or invalid prevout")
        _require((prev, vout) not in seen, "Duplicate input")
        seen.add((prev, vout))
        take(count(10_000))
        take(4)  # sequence

    outputs = count(512)
    _require(index < outputs, "Output out of range")
    total = 0
    for i in range(outputs):
        amount = number(8)
        total += amount
        _require(total <= _MAX_MONEY, "Invalid LTC output total")
        script = take(count(10_000))
        if i == index:
            candidate = amount, script.hex()
    end = offset
    if witness:
        nonempty = False
        for _ in range(inputs):
            items = count(128)
            nonempty |= items > 0
            for _ in range(items):
                take(count(10_000))
        _require(nonempty, "Superfluous witness marker")
    locktime = take(4)
    _require(offset == len(data), "Trailing transaction data")
    stripped = data[:4] + data[start:end] + locktime
    # A 64-byte leaf can also be interpreted as two internal Merkle children.
    _require(len(stripped) != 64, "Ambiguous transaction length")
    _require(_hash256(stripped) == expected, "Transaction ID mismatch")
    return candidate


def verify(raw, txid, index, branch, pos, root):
    """Return the selected output only after checking the txid and Merkle path."""
    expected = _hash_bytes(root)
    _require(type(branch) is list and 1 <= len(branch) <= _MAX_DEPTH and
             type(pos) is int and 0 < pos < 1 << len(branch), "Invalid Merkle position")
    candidate = read_output(raw, txid, index)
    node = _hash_bytes(txid)
    rightmost = False
    for sibling in branch:
        other = _hash_bytes(sibling)
        # Odd-width padding can only duplicate a left node at the right edge.
        # The final pair must contain two real children. Electrum doesn't supply
        # the block transaction count, so exact tree width cannot be established.
        if node == other:
            _require(pos > 0 and pos % 2 == 0, "Invalid Merkle duplication")
            rightmost = True
        elif rightmost:
            _require(pos % 2 == 1, "Inconsistent Merkle padding")
        node = _hash256(other + node if pos & 1 else node + other)
        pos >>= 1
    _require(node == expected, "Merkle root mismatch")
    return candidate
