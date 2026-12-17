"""Wallet transport. No private wallet material or arbitrary RPC calls."""
import base64
from decimal import Decimal
import hashlib
import http.client
import json
import re
import time

from rpc_profile import rpc_profile
from host import connect, GENESIS, FORK_HASH, extended_hash
from headers import check_headers, CHECKPOINTS, reward_depth, reward_floor

def require(ok):
    if not ok:
        raise ValueError("Wallet check failed")

def script_hash(script):
    return hashlib.sha256(bytes.fromhex(script)).digest()[::-1].hex()

def balances(rows, tip, *, mempool=True):
    confirmed = pending = immature = 0
    next_height = None
    for r in rows:
        value = int(r["amount"])
        if r["height"] <= 0:
            pending += value
        elif r.get("matures", 0) > tip:
            immature += value
            next_height = min(next_height or r["matures"], r["matures"])
        else:
            confirmed += value
    return dict(amount=str(confirmed), pending=str(pending) if mempool else None,
                immature=str(immature), nextMaturity=next_height, height=tip)

def mempool_activity(events):
    spent, received = set(), {}
    for event in events:
        require("height" not in event and "blockhash" not in event)
        if event["type"] == "spend":
            spent.add((event["prevout_txid"], event["prevout_vout"]))
        else:
            require(event["type"] == "receive")
            received[event["txid"], event["vout"]] = dict(height=0,amount=str(int(event["amount"]*100000000)),
                txid=event["txid"],vout=event["vout"],script=event["output_spk"]["hex"])
    return spent, [v for k,v in received.items() if k not in spent]

def rpc_balance(coin, scripts, inventory=False):
    # The browser can select a local profile but cannot override the address
    # or obtain the node's authentication cookie.
    port,cookie=rpc_profile(coin)
    def call(method,*args):
        conn=http.client.HTTPConnection("127.0.0.1",port,timeout=120)
        try:
            conn.request("POST","/",json.dumps(dict(id=1,method=method,params=list(args))),
                {"Authorization":"Basic "+base64.b64encode(cookie).decode(),"Content-Type":"application/json"})
            reply=conn.getresponse()
            obj=json.loads(reply.read(4000000),parse_float=Decimal)
            if method=="getdescriptoractivity" and (obj.get("error") or {}).get("code")==-32601:
                return None  # Older nodes can report only confirmed UTXOs.
            require(reply.status==200)
            require(not obj.get("error"))
            return obj["result"]
        finally:
            conn.close()
    require(call("getblockhash",0)==GENESIS[coin])
    if coin!="LTC":
        require((call("getblockhash",961640)==FORK_HASH)==(coin=="XBT"))
        header=call("getblockheader",call("getblockhash",961640),False)
        require(len(header)==(328 if coin=="XBT" else 160))
    info=call("getblockchaininfo")
    require(info["chain"]=="main" and not info["initialblockdownload"] and info["blocks"]==info["headers"])
    if not scripts:
        return dict(height=info["blocks"])
    descriptors=["raw("+s+")" for s in scripts]
    scan=call("scantxoutset","start",descriptors)
    require(scan["success"])
    activity=call("getdescriptoractivity",[],descriptors,True)
    spent,rows=mempool_activity(activity["activity"] if activity is not None else [])
    parents={}
    for utxo in scan["unspents"]:
        require(utxo["scriptPubKey"] in scripts)
        point=utxo["txid"],utxo["vout"]
        if point in spent:
            continue
        h=utxo["height"]
        require(0<h<=scan["height"])
        reward=utxo.get("coinbase")
        if reward is None or activity is None:
            output=call("gettxout",*point,True)
            if output is None:
                continue
            reward=output["coinbase"]
        require(type(reward) is bool)
        row=dict(height=h,amount=str(int(utxo["amount"]*100000000)),txid=point[0],vout=point[1],script=utxo["scriptPubKey"])
        if reward:
            if coin=="XBT" and h>=979919 and h not in parents:
                parents[h]=call("getblockheader",call("getblockhash",h-1))["mediantime"]
            row["matures"]=h+reward_depth(coin,h,parents.get(h))
        rows.append(row)
    require(call("getbestblockhash")==scan["bestblock"])
    result=balances(rows,scan["height"],mempool=activity is not None)
    result["used"]=sorted({r["script"] for r in rows})
    if inventory:
        result["rows"]=rows
    return result

def reward_proof(txid, height, proof, root):
    pos=proof["pos"]
    branch=proof["merkle"]
    require(proof["block_height"]==height and type(pos) is int and
            isinstance(branch,list) and len(branch)<=24 and 0<=pos<2**len(branch))
    value=bytes.fromhex(txid)[::-1]
    for level,sibling in enumerate(branch):
        require(re.fullmatch("[0-9a-f]{64}",sibling))
        other=bytes.fromhex(sibling)[::-1]
        pair=other+value if (pos>>level)&1 else value+other
        value=hashlib.sha256(hashlib.sha256(pair).digest()).digest()
    require(value==root)
    return pos==0

# Only the second funding output may serve as the coordination payment.
_SWAP_COORDINATORS = {
    "BTC": bytes.fromhex("0014655c537dfab000a3864e926dfbc9c796ea684bde"),
    "XBT": bytes.fromhex("0014fa654b8076f0de2315aea28a3a9276e02bd3e571"),
    "LTC": bytes.fromhex("001486c4d7e8f7dba28e55e6e65e0e17b2156d61c1ce"),
}

def _swap_pubkey(key):
    require(len(key)==33 and key[0] in (2,3))
    prime=2**256-2**32-977
    x=int.from_bytes(key[1:],"big")
    require(x<prime and pow(x**3+7,(prime-1)//2,prime)==1)

def _swap_lock(script):
    # Exact lockScript(leader, follower), including distinct compressed points.
    require(len(script)==71 and script[:2]==b"\x52\x21" and
            script[35]==33 and script[-2:]==b"\x52\xae")
    leader,follower=script[2:35],script[36:69]
    require(leader!=follower)
    _swap_pubkey(leader)
    _swap_pubkey(follower)
    return follower

def _swap_refund_script(lock, sequence):
    # Match rehearsal.mjs refundScript byte for byte. Only block or 512-second
    # delays with a positive 16-bit value, using minimal positive ScriptNum.
    require(sequence & 0xffff and not sequence & ~0x40ffff)
    follower=_swap_lock(lock)
    if sequence<=16:
        delay=bytes([0x50+sequence])
    else:
        size=(sequence.bit_length()+8)//8  # include the sign bit
        delay=bytes([size])+sequence.to_bytes(size,"little")
    return b"\x63\x51\xb2\x75"+lock+b"\x67"+delay+b"\xb2\x75\x21"+follower+b"\xac\x68"

def _swap_signature(sig, flag):
    # Canonical DER scalars, low S, SIGHASH_ALL. Signature verification needs
    # the approved prevout and amount, which are not part of this decoder.
    require(9<=len(sig)<=73 and sig[0]==0x30 and sig[1]==len(sig)-3 and sig[-1]==flag)
    order=0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141
    pos=2
    for limit in (order-1,order//2):
        require(pos+2<len(sig)-1 and sig[pos]==2)
        size=sig[pos+1]
        pos+=2
        require(1<=size<=33 and pos+size<=len(sig)-1)
        value=sig[pos:pos+size]
        require(value[0]<128 and (size==1 or value[0]!=0 or value[1]>=128))
        require(0<int.from_bytes(value,"big")<=limit)
        pos+=size
    require(pos==len(sig)-1)

def _swap_witness(coin, sequence, vout, outputs, amounts, items):
    flag=33 if coin=="XBT" else 1
    if len(items)==2:
        signature,pub=items
        if outputs[0][:2]==b"\x00\x20":
            # XMR script-chain funding. The lock preimage and wallet change
            # key are checked against the journal by the extension.
            require(sequence==0xfffffffe and vout<65536 and len(outputs) in (2,3))
            require(any(outputs[0][2:]) and
                    (100000 if coin=="LTC" else 25000)<=amounts[0]<=1000000000000000)
            require(outputs[1]==_SWAP_COORDINATORS[coin] and amounts[1]==(amounts[0]+48)//49)
            if len(outputs)==3:
                require(outputs[2][:2]==b"\x00\x14" and any(outputs[2][2:]) and outputs[2]!=outputs[1])
        else:
            # Joint P2WPKH funding or recovery, whichever chain is scriptless.
            require(all(script[:2]==b"\x00\x14" for script in outputs))
            if len(outputs)==1:
                require(sequence==0 and vout==0)
            else:
                coordinator=_SWAP_COORDINATORS[coin]
                require(sequence==0xfffffffe and outputs[1]==coordinator and outputs.count(coordinator)==1)
        _swap_pubkey(pub)
        _swap_signature(signature,flag)
        return
    require(len(outputs)==1)
    output=outputs[0]
    if len(items)==5:
        # Leader spends the cooperative IF branch after one block. The
        # ELSE branch has its own time-based delay (16800..345600 seconds
        # rounded up to 512-second units), independent of input nSequence.
        dummy,first,second,selector,back=items
        require(vout==0 and sequence==1 and not dummy and selector==b"\x01")
        require(output[:2]==b"\x00\x14" and any(output[2:]))
        require(len(back)==118 and back[76]==3)
        delay=int.from_bytes(back[77:80],"little")
        require(0x400000+33<=delay<=0x400000+675)
        require(back==_swap_refund_script(back[4:75],delay))
        _swap_signature(first,flag)
        _swap_signature(second,flag)
    elif len(items)==4:
        dummy,first,second,lock=items
        require(not dummy)
        if sequence==0:  # cooperative claim
            require(output[:2]==b"\x00\x14")
            _swap_lock(lock)
        else:  # pre-signed refund commits to this lock's keys and delay
            back=_swap_refund_script(lock,sequence)
            require(output==b"\x00\x20"+hashlib.sha256(back).digest())
        _swap_signature(first,flag)
        _swap_signature(second,flag)
    else:  # follower timeout spend of the sole refund output
        require(len(items)==3 and vout==0 and output[:2]==b"\x00\x14")
        signature,selector,back=items
        require(not selector and back==_swap_refund_script(back[4:75],sequence))
        _swap_signature(signature,flag)

def swap_txid(coin, raw):
    # Native SegWit, zero locktime and one-byte CompactSize fields. Funding
    # has at most 32 empty-scriptSig inputs with 108-byte P2WPKH witnesses,
    # a P2WSH lock, coordinator and change. Other spends stay single-input.
    max_inputs=32
    max_funding=12+max_inputs*(41+108)+43+2*31
    require(isinstance(coin,str) and coin in _SWAP_COORDINATORS and
            isinstance(raw,str) and 200<=len(raw)<=2*max_funding and
            len(raw)%2==0 and re.fullmatch("020000000001[a-f0-9]+00000000",raw))
    b=bytes.fromhex(raw)
    input_count=b[6]
    pos,end=7,len(b)-4
    require(1<=input_count<=max_inputs and pos+41*input_count<end)
    seen=set()
    prevouts=[]
    for _ in range(input_count):
        outpoint=b[pos:pos+36]
        require(any(outpoint[:32]) and outpoint not in seen and b[pos+36]==0)
        seen.add(outpoint)
        vout=int.from_bytes(outpoint[32:],"little")
        sequence=int.from_bytes(b[pos+37:pos+41],"little")
        require(vout!=0xffffffff)
        prevouts.append((sequence,vout))
        pos+=41
    count=b[pos]
    pos+=1
    require(count in (2,3) or (input_count==1 and count==1))
    outputs,amounts=[],[]
    total=0
    for _ in range(count):
        require(pos+9<=end)
        amount=int.from_bytes(b[pos:pos+8],"little")
        size=b[pos+8]
        pos+=9
        total+=amount
        require(amount>=546 and total<=2100000000000000 and pos+size<=end)
        output=b[pos:pos+size]
        require((size==22 and output[:2]==b"\x00\x14") or
                (size==34 and output[:2]==b"\x00\x20"))
        outputs.append(output)
        amounts.append(amount)
        pos+=size
    stripped=b[:4]+b[6:pos]+b[end:]
    for sequence,vout in prevouts:
        require(pos<end)
        n=b[pos]
        if input_count==1:
            require(n in (2,3,4,5) and len(b)<=(353 if n==5 else 330))
        else:
            require(n==2)
        pos+=1
        items=[]
        for _ in range(n):
            require(pos<end)
            size=b[pos]
            pos+=1
            require(size<253 and pos+size<=end)
            items.append(b[pos:pos+size])
            pos+=size
        _swap_witness(coin,sequence,vout,outputs,amounts,items)
    require(pos==end)
    return hashlib.sha256(hashlib.sha256(stripped).digest()).digest()[::-1].hex()

def query_wallet(req):
    coin=req["coin"]
    require(coin in GENESIS)
    op=req["op"]
    rewards=coin in ("BTC","XBT") and req.get("allowRewards") is True
    require(op in ("test","balance","inventory","coins","broadcast","previous","swap-broadcast","swap-history","used"))
    if op=="swap-broadcast":
        require(swap_txid(coin,req["raw"])==req["txid"])
    if op=="swap-history":
        require(coin in _SWAP_COORDINATORS and re.fullmatch("0014[a-f0-9]{40}|0020[a-f0-9]{64}",req["script"]))
    endpoint=req["endpoint"]
    scripts=req.get("scripts",[])
    require(isinstance(scripts,list) and len(scripts)<=40 and len(set(scripts))==len(scripts)
        and all(re.fullmatch("0014[a-f0-9]{40}",s) for s in scripts))
    require(bool(scripts)==(op in ("balance","inventory","coins","used")))
    if endpoint=="rpc":
        require(op in ("test","balance","inventory"))
        return rpc_balance(coin,scripts,op=="inventory" or req.get("includeRows") is True)
    with connect(endpoint) as sock,sock.makefile("rb") as reader:
        deadline=time.monotonic()+45
        serial=0
        def send(method,*params):
            nonlocal serial
            serial+=1
            sock.sendall(json.dumps(dict(id=serial,jsonrpc="2.0",method=method,params=params)).encode()+b"\n")
            return serial
        def read():
            while time.monotonic()<deadline:
                msg=json.loads(reader.readline(900000),parse_float=Decimal)
                if msg.get("id") is None:
                    continue
                require(not msg.get("error") and type(msg["id"]) is int)
                return msg["id"],msg["result"]
            raise TimeoutError()
        def ask(method,*params):
            expected=send(method,*params)
            received,res=read()
            require(expected==received)
            return res
        ask("server.version","Paperclip","1.8" if coin=="XBT" else "1.4")
        # BTC and LTC share a signature flag; BTC and XBT share genesis.
        # Check the endpoint before any history query or broadcast.
        features=ask("server.features")
        require(isinstance(features,dict) and features.get("genesis_hash")==GENESIS[coin])
        if coin!="LTC":
            block=bytes.fromhex(ask("blockchain.block.header",961640))
            require((coin=="BTC" and len(block)==80) or
                    (coin=="XBT" and len(block)==164 and extended_hash(block)==FORK_HASH))
        tip=ask("blockchain.headers.subscribe")
        height=tip["height"]
        require(type(height) is int and height>0)
        at=req.get("height") if op=="previous" else None
        if op=="previous":
            require(type(at) is int and 0<at<=height-5 and re.fullmatch("[a-f0-9]{64}",req["txid"]))
        blocks={} if op in ("balance","inventory","coins","used") else None
        if coin!="LTC":
            historical=op=="previous" and rewards and at<CHECKPOINTS[coin][0]
            verified=check_headers(ask,coin,height,int(time.time()),at,blocks=blocks,
                                   **({"historical_reward":True} if historical else {}))
        if op=="previous":
            txid=req["txid"]
            if coin=="LTC":
                h=bytes.fromhex(ask("blockchain.block.header",at))
                require(len(h)==80)
                root=h[36:68][::-1].hex()
            else:
                root=verified["root"]
            raw=ask("blockchain.transaction.get",txid,False)
            proof=ask("blockchain.transaction.get_merkle",txid,at)
            require(proof["block_height"]==at and type(proof["pos"]) is int and proof["pos"]>=0 and len(raw)<800000)
            result=dict(raw=raw,root=root,pos=proof["pos"],branch=proof["merkle"],height=height)
            if proof["pos"]==0:
                require(rewards)
                parent=verified["parentMtp"]
                require(height>=at+reward_depth(coin,at,parent))
                result.update(at=at,parentMtp=parent)
            elif coin!="LTC":
                require(not historical)
            return result
        if op=="test":
            return dict(height=height)
        if op=="used":
            pending={send("blockchain.scripthash.get_history",script_hash(s)):s for s in scripts}
            used=[]
            while pending:
                i,items=read()
                script=pending.pop(i)
                require(type(items) is list)
                if items:
                    used.append(script)
            return dict(used=used)
        if op=="swap-history":
            rows=ask("blockchain.scripthash.get_history",script_hash(req["script"]))
            require(isinstance(rows,list) and len(rows)<=128)
            return dict(rows=[dict(txid=r["tx_hash"],height=r["height"]) for r in rows])
        if op=="swap-broadcast":
            require(ask("blockchain.transaction.broadcast",req["raw"])==req["txid"])
            return dict(txid=req["txid"])
        if op=="broadcast":
            raw=req["raw"]
            require(isinstance(raw,str) and 200<=len(raw)<=500 and len(raw)%2==0 and
                re.fullmatch("02000000000101[a-f0-9]+00000000",raw))
            txid=ask("blockchain.transaction.broadcast",raw)
            require(re.fullmatch("[0-9a-f]{64}",txid))
            return dict(txid=txid)
        pending={send("blockchain.scripthash.listunspent",script_hash(s)):s for s in scripts}
        rows=[]
        seen=set()
        while pending:
            i,items=read()
            script=pending.pop(i)
            require(type(items) is list and len(items)+len(rows)<=512)
            for item in items:
                txid,vout,value,h=[item[k] for k in ("tx_hash","tx_pos","value","height")]
                require(re.fullmatch("[a-f0-9]{64}",txid) and type(vout) is int and 0<=vout<65536 and
                    type(value) is int and 0<value<=8400000000000000 and type(h) is int and -1<=h<=height)
                require((txid,vout) not in seen)
                seen.add((txid,vout))
                rows.append(dict(txid=txid,vout=vout,amount=str(value),script=script,height=h))
        # Electrum listunspent does not reliably mark coinbase. Position zero
        # in the block is the coinbase. Check one proof per distinct transaction.
        minimum=CHECKPOINTS.get(coin,(1,))[0]
        floor=reward_floor(coin) if rewards else minimum
        origins={}
        for r in rows:
            h,txid=r["height"],r["txid"]
            if op=="coins" and (h<floor or height-h<5):
                continue
            if h<=0 or (op=="balance" and height-h>=reward_depth(coin,h,None)):
                continue
            if (txid,h) not in origins:
                if h not in blocks:
                    header=bytes.fromhex(ask("blockchain.block.header",h))
                    require(len(header)==(164 if coin=="XBT" else 80))
                    blocks[h]=(header[36:68],None)
                proof=ask("blockchain.transaction.get_merkle",txid,h)
                origins[txid,h]=reward_proof(txid,h,proof,blocks[h][0])
            if origins[txid,h]:
                r["matures"]=h+reward_depth(coin,h,blocks[h][1])
        if op=="balance":
            result=dict(balances(rows,height),used=sorted({r["script"] for r in rows}))
            if req.get("includeRows") is True:
                result["rows"]=rows
            return result
        if op=="inventory":
            return dict(rows=rows,height=height,minimum=minimum,rewardFloor=floor)
        # Older extension builds must never select a reward they cannot sign.
        rows=[r for r in rows if r["height"]<=height-5 and
              (rewards and floor<=r["height"] and r["matures"]<=height
               if "matures" in r else minimum<=r["height"])]
        # Bound estimates. No fee is applied without the user's review.
        rate=max(Decimal(str(ask("blockchain.estimatefee",6))),Decimal(str(ask("blockchain.relayfee"))))
        require(rate.is_finite() and 0<rate<=Decimal("0.01"))
        return dict(rows=rows,height=height,rate=int(rate*100000000))
