"""Managed XMR worker for an unprivileged Linux user over local pipes."""
import contextlib
import hashlib
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from struct import pack, unpack

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from xmr_chain import choose, validate, inclusion, restore_height, require

binary = Path("/opt/paperclip-xmr/monero-wallet-rpc")
digest="06f36de37bda72ff377c11700ba622fef435d27510c883e9c83a27ba3c46ba1f"


def owner(process,port):
    # Check the listener belongs to our pinned binary before giving it wallet keys.
    with open("/proc/net/tcp") as f:
        for line in f:
            fields=line.split()
            if fields[1]==f"0100007F:{port:04X}" and fields[3]=="0A":
                for fd in Path(f"/proc/{process.pid}/fd").iterdir():
                    try:
                        if os.readlink(fd)==f"socket:[{fields[9]}]":
                            return True
                    except FileNotFoundError:
                        continue
    return False

def check_binary():
    for path in (binary.parent, binary):
        require(not path.is_symlink() and path.stat().st_uid == 0 and
                not path.stat().st_mode & 0o022)
    require(binary.is_file() and os.access(binary, os.X_OK))
    with binary.open("rb") as source:
        require(hashlib.file_digest(source, "sha256").hexdigest() == digest)


@contextlib.contextmanager
def service(folder,host,pin,scan=False):
    from monero_wallet import linked
    check_binary()
    with tempfile.TemporaryDirectory(dir="/dev/shm") as td,socket.socket() as sock:
        sock.bind(("127.0.0.1",0))
        port=sock.getsockname()[1]
        login="paperclip:"+secrets.token_hex(32)
        conf=Path(td)/"rpc.conf"
        conf.write_text("rpc-login="+login+"\n")
        sock.close()
        args=[str(binary),"--config-file="+str(conf),"--wallet-dir="+str(folder),
              "--rpc-bind-ip=127.0.0.1","--rpc-bind-port="+str(port),"--rpc-ssl=disabled",
              "--non-interactive","--untrusted-daemon","--no-initial-sync","--log-file=/dev/null",
              "--daemon-address=https://"+host+":443","--daemon-ssl=enabled",
              "--daemon-ssl-allowed-fingerprints="+pin]
        proc=subprocess.Popen(args,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                              cwd=td,env={"HOME":td,"PATH":"/usr/bin:/bin"})
        try:
            for _ in range(100):
                require(proc.poll() is None)
                if owner(proc,port):break
                time.sleep(.1)
            else:raise RuntimeError("wallet")
            conf.unlink()
            wallet=linked(port,login,timeout=480 if scan else 80)
            call=wallet.call
            def guarded(method,params):
                require(proc.poll() is None and owner(proc,port))
                return call(method,params)
            wallet.call=guarded
            yield wallet
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:proc.wait(timeout=8)
                except subprocess.TimeoutExpired:proc.kill();proc.wait()

# Account 0. The signed-in extension proves the same first window even
# after the persistent wallet advances. Monero discovers payments on refresh.
LOOKAHEAD=100
MAX_SUBADDRESS=50000

def extend_subaddresses(wallet,existing,target):
    # A batch stays well below the RPC response cap. Never shrink on reorg.
    while existing<target:
        count=min(target-existing,100)
        result=wallet.call("create_address",dict(account_index=0,count=count))
        require(result["address_index"]==existing+1)
        existing+=count

def scan_window(wallet):
    rows=wallet.call("get_address",dict(account_index=0))["addresses"]
    require(rows and all(r["address_index"]==i for i,r in enumerate(rows)))
    highest=max((r["address_index"] for r in rows if r["used"]),default=0)
    through=min(MAX_SUBADDRESS,highest+LOOKAHEAD)
    extend_subaddresses(wallet,len(rows)-1,through)
    # A single high-water mark keeps native messages small. Address indices
    # in extension storage exclude the primary and start at zero.
    return dict(scanned=through,used=[highest-1] if highest else [])

def discover_restored(wallet,progress):
    # First restore only. A single refresh batch can contain payments beyond
    # Monero's initial lookahead. Repeat with the expanded range until stable.
    # Never rescan an established cache (it may contain unconfirmed spends).
    previous=LOOKAHEAD
    while True:
        window=scan_window(wallet)
        require(window["scanned"]>=previous)
        if window["scanned"]==previous:
            return
        previous=window["scanned"]
        wallet.call("store",{})
        progress("scan",start=restore_height)
        wallet.call("rescan_blockchain",dict(hard=False))

def prepare_subaddresses(wallet,keys):
    # Older extension sessions carry a proof for subaddress 20.
    count=keys.get("count",20)
    require(type(count) is int and count in (20,100))
    rows=wallet.call("get_address",dict(account_index=0))["addresses"]
    require(rows and rows[0]["address"]==keys["primary"])
    extend_subaddresses(wallet,len(rows)-1,count)
    proof=wallet.call("get_address",dict(account_index=0,address_index=[1,count]))["addresses"]
    require({r["address_index"]:r["address"] for r in proof}=={1:keys["first"],count:keys["last"]})

@contextlib.contextmanager
def owner_wallet(folder,host,height,pin,account,keys,progress,*,scan):
    require(all(re.fullmatch("[a-f0-9]{64}",keys[k]) for k in ("spend","view","password")))
    require(hashlib.sha256(keys["primary"].encode("ascii")).hexdigest()==account)
    import fcntl
    folder.mkdir(mode=0o700,parents=True,exist_ok=True)
    require(folder.stat().st_uid==os.getuid() and folder.stat().st_mode&0o077==0)
    with (folder/(account+".lock")).open("a") as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        progress("open",target=height)
        with service(folder,host,pin,scan=scan) as wallet:
            args=dict(filename=account,password=keys["password"])
            restoring=folder/(account+".discover")
            if (folder/(account+".keys")).exists():
                wallet.call("open_wallet",args)
            else:
                restoring.touch(mode=0o600)
                wallet.call("generate_from_keys",dict(**args,restore_height=restore_height,
                    address=keys["primary"],spendkey=keys["spend"],viewkey=keys["view"]))
            require(wallet.current()==(account,keys["primary"]))
            prepare_subaddresses(wallet,keys)
            wallet.call("store",{})
            start=wallet.call("get_height",{})["height"]
            progress("scan",start=max(start,restore_height),target=height)
            wallet.call("refresh",{"start_height":start})
            if restoring.exists():
                discover_restored(wallet,progress)
            progress("verify",target=height)
            balance=wallet.request(dict(op="balance",account=account))
            if balance["height"]>height+6 or balance["height"]<height-2:
                height,_=validate(host)
            require(height-2<=balance["height"]<=height+6)
            wallet.call("store",{})
            restoring.unlink(missing_ok=True)
            yield wallet,balance

def settlement(msg,folder):
    """One private pipe request. Only the Windows bridge unseals relay metadata."""
    import xmr_wallet as xmr

    op=msg["op"]
    fields={"type","server","op"}
    funding=op in ("prepare-lock","relay-lock")
    delivery=op in ("relay-lock","relay-sweep")
    require(msg["type"]=="monero-settlement")
    if funding:
        fields.update(("account","keys","address","amount","feeAddress"))
        require(set(msg["keys"])-{"count"}=={"primary","first","last","view","spend","password"})
    elif op in ("find","prepare-sweep","relay-sweep"):
        fields.update(("address","amount","viewKey","firstHeight","minConfirmations"))
        if op!="find":
            fields.update(("lockTxid","spendKey","destination"))
        elif "lockTxid" in msg:
            fields.add("lockTxid")
        if "lockTxid" in msg:
            require(re.fullmatch("[0-9a-f]{64}",msg["lockTxid"]) and msg["lockTxid"]!="0"*64)
        require(type(msg["minConfirmations"]) is int and msg["minConfirmations"]>0)
    elif op=="status":
        fields.add("txid")
        require(re.fullmatch("[0-9a-f]{64}",msg["txid"]) and msg["txid"]!="0"*64)
    else:
        require(op=="tip")
    if delivery:
        fields.update(("txid","metadata"))
    require(set(msg)==fields)
    # Explicit single-provider mode must never silently contact a second host.
    if op in ("tip", "status", "find"):
        require(msg["server"] == "default")
    host,height,pin=choose(msg["server"])
    if op=="tip":
        # Height is a block count. Start slightly behind the pre-bid tip.
        inclusion(host,pin,height)
        return dict(server=host,height=height,firstHeight=height-10,verified=True)
    if op=="status":
        return inclusion(host,pin,height,msg["txid"])

    def deliver(wallet):
        # A regenerated joint wallet can lack the pending record after a crash.
        # Re-submit only the original sealed bytes. If relay_tx loses its reply
        # or reports a duplicate, reconcile that hash against both witnesses.
        # Never reinterpret an unexpected returned hash or wallet read failure.
        uncertain=False
        def call(method,params):
            nonlocal uncertain
            try:
                return wallet.call(method,params)
            except Exception:
                uncertain=method=="relay_tx"
                raise
        try:
            result=xmr.relay(call,txid=msg["txid"],metadata=msg["metadata"])
        except xmr.WalletError:
            if not uncertain or msg["server"] != "default":
                raise
            evidence=inclusion(host,pin,height,msg["txid"],require_seen=True)
            return dict(txid=evidence["txid"])
        wallet.call("store",{})
        return result

    if funding:
        with owner_wallet(folder,host,height,pin,msg["account"],msg["keys"],
                          lambda *a,**kw: None,scan=True) as (wallet,_):
            if delivery:
                return deliver(wallet)
            return xmr.prepare_lock(wallet.call,owner=msg["keys"]["primary"],
                                    address=msg["address"],amount=msg["amount"],
                                    fee_address=msg["feeAddress"])

    first=msg["firstHeight"]
    require(type(first) is int and 0<first<height)
    joint=dict(address=msg["address"],view_key=msg["viewKey"],first_height=first,tip_height=height)
    # The wallet process must exit before its directory is removed. Never put
    # joint .keys or cache files in the persistent owner directory.
    with tempfile.TemporaryDirectory(dir="/dev/shm") as temporary:
        with service(Path(temporary),host,pin,scan=True) as wallet:
            if delivery:
                xmr.open_joint(wallet.call,**joint,spend_key=msg["spendKey"])
                return deliver(wallet)
            terms=dict(**joint,amount=msg["amount"],min_confirmations=msg["minConfirmations"],
                       txid=msg.get("lockTxid"))
            if op=="find":
                lock=xmr.find_lock(wallet.call,**terms)
                evidence=inclusion(host,pin,height,lock["txid"] if lock else None)
                if lock:
                    require(evidence["inclusionVerified"] and evidence["height"]==lock["height"]
                            and evidence["confirmations"]==lock["confirmations"])
                    lock.update(evidence,address=msg["address"],observed=int(time.time()),
                                source="local-view-wallet-and-two-daemons",unambiguous=True)
                return dict(height=height,lock=lock)
            return xmr.prepare_sweep(wallet.call,**terms,spend_key=msg["spendKey"],
                                     destination=msg["destination"])

def transact(msg,folder,follow):
    if msg.get("type")=="monero-settlement":
        return settlement(msg,folder)
    def progress(stage, **details):
        if msg.get("progress") is True and msg["op"]=="balance":
            output(dict(progress=stage,**details))
    require(msg["type"]=="monero")
    progress("node")
    host,height,pin=choose(msg["server"])
    if msg["op"]=="test":return dict(server=host,height=height)
    require(msg["op"] in ("balance","prepare"))
    account=msg["account"]
    keys=msg.pop("keys")
    with owner_wallet(folder,host,height,pin,account,keys,progress,
                      scan=msg["op"]=="balance") as (wallet,balance):
        if msg["op"]=="balance":
            if keys.get("count",20)==20:
                history=wallet.call("get_address",dict(account_index=0,address_index=list(range(1,21))))["addresses"]
                return dict(**balance,server=host,verified=True,used=[r["address_index"]-1 for r in history if r["used"]])
            window=scan_window(wallet)
            wallet.call("store",{})
            return dict(**balance,server=host,verified=True,**window)
        draft=wallet.request(msg)
        reply=follow(draft)
        require(reply == dict(type="monero", op="relay", account=account, txid=draft["txid"]))
        return wallet.request(reply)

def read():
    size,=unpack("=I",sys.stdin.buffer.read(4))
    require(0<size<=600000)
    data=sys.stdin.buffer.read(size)
    require(len(data)==size)
    msg=json.loads(data)
    require(size<=4096 or (msg.get("type")=="monero-settlement" and
                           msg.get("op") in ("relay-lock","relay-sweep")))
    return msg

def output(obj):
    data=json.dumps(obj).encode()
    sys.stdout.buffer.write(pack("=I",len(data))+data)
    sys.stdout.buffer.flush()

def follow(draft):
    import select
    output(draft)
    require(select.select([sys.stdin],[],[],55)[0])
    return read()

if __name__=="__main__":
    import resource
    require(os.getuid() != 0)
    os.umask(0o077)
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    try:
        msg=read()
        import signal
        def stop(signum,frame):
            raise SystemExit(124)
        signal.signal(signal.SIGTERM,stop)
        folder=Path.home()/".local/share/paperclip-xmr"
        output(transact(msg,folder,follow))
    except Exception as e:
        output({"error":"daemon" if str(e)=="offline" else "wallet"})
