"""Monero settlement for an exclusive authenticated local wallet.
Use a fresh temporary wallet for joint operations. Relay only the original
authenticated draft. Amounts are atomic decimal strings, keys little-endian hex.
"""
import re
import secrets
from functools import wraps


_ORDER = 2**252 + 27742317777372353535851937790883648493
_MAX_FEE = 10_000_000_000  # Same atomic network fee ceiling as monero_wallet.
_DRAFT = dict(account_index=0, priority=1, unlock_time=0,
              do_not_relay=True, get_tx_metadata=True)


class WalletError(ValueError):
    """Unavailable or inconsistent wallet evidence, or uncertain delivery."""


def _require(ok, reason):
    if not ok:
        raise WalletError(reason)


def _checked(operation):
    @wraps(operation)
    def checked(*args, **kwargs):
        try:
            return operation(*args, **kwargs)
        except WalletError:
            raise
        except Exception:
            raise WalletError("Invalid Monero wallet response") from None
    return checked


def _call(rpc, method, **params):
    try:
        result = rpc(method, params)
    except Exception:
        # Transport exceptions can contain the entire request.
        raise WalletError("Monero wallet RPC unavailable: " + method) from None
    _require(type(result) is dict and "error" not in result, "Invalid wallet RPC result")
    return result


def _uint(n):
    _require(type(n) is int and 0 <= n < 2**64, "Invalid wallet integer")
    return n


def _amount(value):
    _require(type(value) is str and re.fullmatch("[1-9][0-9]{0,18}", value)
             and int(value) < 2**63, "Invalid atomic amount")
    return int(value)


def _hash(value):
    _require(type(value) is str and re.fullmatch("[0-9a-f]{64}", value)
             and value != "0"*64, "Invalid transaction or key identifier")
    return value


def _key(value):
    _require(int.from_bytes(bytes.fromhex(_hash(value)), "little") < _ORDER,
             "Invalid Monero scalar")
    return value


def _metadata(value):
    _require(type(value) is str and 0 < len(value) <= 2_000_000 and len(value) % 2 == 0
             and re.fullmatch("[0-9a-f]+", value), "Invalid transaction metadata")
    return value


def _address(value, *, primary=True):
    _require(type(value) is str and re.fullmatch("[48][1-9A-HJ-NP-Za-km-z]{94}", value)
             and (not primary or value.startswith("4")), "Invalid Monero address")
    return value


def _validate(rpc, address):
    info = _call(rpc, "validate_address", address=address, any_net_type=True, allow_openalias=False)
    _require(info["valid"] is True and info["nettype"] == "mainnet" and
             info["integrated"] is False and info["subaddress"] is address.startswith("8"),
             "Invalid Monero mainnet destination")


def _identity(rpc, address, tip=None):
    _require(_call(rpc, "get_address", account_index=0)["address"] == address,
             "Unexpected open Monero wallet")
    if tip is not None:
        _require(_uint(_call(rpc, "get_height")["height"]) == tip, "Wallet height mismatch")


def _joint(rpc, address, view_key, spend_key, first, tip):
    _require(0 < _uint(first) < _uint(tip), "Invalid restore or tip height")
    params = dict(address=_address(address), viewkey=_key(view_key), restore_height=first,
                  password=secrets.token_hex(32), filename="joint-view")
    if spend_key is not None:
        params.update(spendkey=_key(spend_key), filename="joint-spend")
    # generate_from_keys checks the supplied secrets against the address and
    # leaves the new wallet open. Never fall back to a previously open wallet.
    generated = _call(rpc, "generate_from_keys", **params)
    _require(generated["address"] == address, "Unexpected generated wallet")
    _validate(rpc, address)
    _call(rpc, "refresh")
    _identity(rpc, address, tip)


@_checked
def open_joint(rpc, *, address, view_key, spend_key, first_height, tip_height):
    """Restore a released wallet for relay recovery without signing again."""
    _require(spend_key is not None, "Missing joint spend key")
    _joint(rpc, address, view_key, spend_key, first_height, tip_height)


def _receipt(rpc, address, amount, first, tip, minimum, txid, *, spending):
    rows = _call(rpc, "incoming_transfers", transfer_type="all", account_index=0,
                 subaddr_indices=[0], verbose=True).get("transfers", [])
    _require(type(rows) is list and len(rows) <= 4096, "Invalid transfer list")
    matches = [r for r in rows if r["amount"] == amount and
               (txid is None or r["tx_hash"] == txid)]
    if not matches:
        _require(not rows, "Unexpected joint wallet payment")
        return None, None
    _require(len(matches) == 1, "Ambiguous joint wallet payment")
    row = matches[0]
    found = _hash(row["tx_hash"])
    at = _uint(row["block_height"])
    sub = row["subaddr_index"]
    _require(first <= at < tip and _uint(row["amount"]) == amount and
             _uint(sub["major"]) == _uint(sub["minor"]) == 0 and
             row["spent"] is False and row["frozen"] is False and
             type(row["unlocked"]) is bool, "Unavailable joint wallet output")
    image = None
    if spending:
        image = _hash(row["key_image"])
        _require(row.get("key_image_known", True) is True and
                 row.get("key_image_partial", False) is False, "Missing complete key image")
    tx = _call(rpc, "get_transfer_by_txid", txid=found, account_index=0)["transfer"]
    depth = tip - at
    _require(tx["txid"] == found and tx["type"] == "in" and tx["address"] == address
             and _uint(tx["amount"]) == amount and _uint(tx["height"]) == at
             and _uint(tx["confirmations"]) == depth and _uint(tx["unlock_time"]) == 0
             and tx["double_spend_seen"] is False and tx["locked"] is (not row["unlocked"]),
             "Inconsistent or unsafe joint transfer")
    receipt = dict(txid=found, amount=str(amount), height=at, confirmations=depth,
                   unlocked=row["unlocked"], ready=row["unlocked"] and depth >= max(10, minimum))
    return receipt, image


@_checked
def find_lock(rpc, *, address, view_key, amount, first_height, tip_height,
              min_confirmations=10, txid=None):
    """Discover a mined receipt without a spend key. None means no mined rows.

    ready indicates wallet maturity only. A view wallet cannot prove unspent
    status or authorize release. The host must enforce its own chain checks.
    """
    net = _amount(amount)
    _require(_uint(min_confirmations) > 0, "Missing confirmation policy")
    if txid is not None:
        _hash(txid)
    _joint(rpc, address, view_key, None, first_height, tip_height)
    receipt, _ = _receipt(rpc, address, net, first_height, tip_height, min_confirmations,
                          txid, spending=False)
    _identity(rpc, address, tip_height)
    return receipt


def _outgoing(rpc):
    history = _call(rpc, "get_transfers", account_index=0, out=True, pending=True)
    for kind in ("out", "pending"):
        rows = history.get(kind, [])
        _require(type(rows) is list, "Invalid outgoing history")
        for row in rows:
            _hash(row["txid"])
            _require(row.get("double_spend_seen", False) is False, "Conflicting transaction")
            yield row


def _draft(result, to, service, *, sweep):
    _require(not result.get("unsigned_txset") and not result.get("multisig_txset"),
             "Incomplete transaction")

    def field(name):
        if not sweep:
            return result[name]
        items = result[name + "_list"]
        _require(type(items) is list and len(items) == 1, "Expected a single sweep transaction")
        return items[0]

    fee = _uint(field("fee"))
    paid = _uint(field("amount")) - service
    _require(0 < fee <= _MAX_FEE and paid > 0, "Invalid payment or excessive network fee")
    return dict(txid=_hash(field("tx_hash")), metadata=_metadata(field("tx_metadata")),
                amount=str(paid), fee=str(fee), to=to, serviceFee=str(service))


@_checked
def prepare_lock(rpc, *, owner, address, amount, fee_address):
    """Draft one owner payment with the net lock and ceil(net / 49) fee."""
    net = _amount(amount)
    service = (net + 48) // 49
    _address(owner)
    _address(address)
    _address(fee_address, primary=False)
    _require(len({owner, address, fee_address}) == 3, "Overlapping lock destinations")
    _identity(rpc, owner)
    for target in (owner, address, fee_address):
        _validate(rpc, target)
    _call(rpc, "refresh")
    for tx in _outgoing(rpc):
        _require(all(d["address"] != address for d in tx.get("destinations", [])),
                 "Existing payment to joint wallet")
    balance = _call(rpc, "get_balance", account_index=0)
    funds = _uint(balance["unlocked_balance"])
    _require(net + service < funds <= _uint(balance["balance"]), "Insufficient unlocked funds")
    _identity(rpc, owner)
    result = _call(rpc, "transfer", **_DRAFT, destinations=[
        dict(address=address, amount=net), dict(address=fee_address, amount=service)])
    draft = _draft(result, address, service, sweep=False)
    _require(draft["amount"] == amount and net + service + int(draft["fee"]) <= funds,
             "Funding amount or fee mismatch")
    _identity(rpc, owner)
    return draft


@_checked
def prepare_sweep(rpc, *, address, view_key, spend_key, amount, first_height,
                  tip_height, txid, destination, min_confirmations=10):
    """After release, draft the entire exact lock less network fee to the pinned payout."""
    net = _amount(amount)
    _hash(txid)
    _require(_uint(min_confirmations) > 0, "Missing confirmation policy")
    _require(_address(destination, primary=False) != address, "Cannot sweep to the lock")
    open_joint(rpc, address=address, view_key=view_key, spend_key=spend_key,
               first_height=first_height, tip_height=tip_height)
    _validate(rpc, destination)
    receipt, image = _receipt(rpc, address, net, first_height, tip_height, min_confirmations,
                              txid, spending=True)
    _require(receipt and receipt["ready"], "Lock missing or immature")
    _require(not any(_outgoing(rpc)), "Joint wallet already has outgoing transfers")
    balance = _call(rpc, "get_balance", account_index=0)
    _require(_uint(balance["balance"]) == _uint(balance["unlocked_balance"]) == net,
             "Unexpected joint wallet balance")
    _identity(rpc, address, tip_height)
    result = _call(rpc, "sweep_all", **_DRAFT, address=destination, subaddr_indices=[0])
    draft = _draft(result, destination, 0, sweep=True)
    if "spent_key_images_list" in result:
        _require(result["spent_key_images_list"] == [dict(key_images=[image])],
                 "Sweep consumed an unexpected output")
    _require(int(draft["amount"]) + int(draft["fee"]) == net and draft["txid"] != txid,
             "Sweep amount or hash mismatch")
    _identity(rpc, address, tip_height)
    return draft


@_checked
def relay(rpc, *, txid, metadata):
    """Deliver only a trusted journal pair with its originating wallet open.

    RPC has no metadata preview. Authenticate the pair before calling. On an
    uncertain response retry this same pair. A known outgoing hash needs no
    second relay. Success is acceptance or prior delivery, not confirmation.
    """
    _hash(txid)
    _metadata(metadata)
    if not any(tx["txid"] == txid for tx in _outgoing(rpc)):
        result = _call(rpc, "relay_tx", hex=metadata)
        _require(result.get("tx_hash") == txid, "Unexpected relay transaction hash")
    return dict(txid=txid)
