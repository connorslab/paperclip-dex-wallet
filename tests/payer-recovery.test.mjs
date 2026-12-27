import test from "node:test";
import assert from "node:assert/strict";
import {inspectBlock,checkIndexes,lockScan} from "../extension/browser-core/lock-scan.mjs";
import {txHash,bytes,reverse,hex} from "../extension/browser-net/bytes.mjs";
import {scanRequest,checkLockScan,verifiedScan} from "../extension/operator-evm-owner.mjs";
import {refundNotice,earlyRefundCutoff} from "../extension/operator-progress.mjs";
import {startRestriction} from "../extension/lock-policy.mjs";

const joint="0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798";
const blockHash="01".repeat(32),other="02".repeat(32);
for(const pay of ["ETH","USDC"])for(const get of ["BTC","LTC"]){
  test(pay+" → "+get+" binds recovery to the approved chain and exact pre-bid block",()=>{
    const approved={pay,get,lock:28800};
    assert.equal(startRestriction(approved),"");
    const anchor={height:100,hash:blockHash};
    const s={approved,joint,xbtAnchor:{...anchor,chain:get},arc:{deadline:300}};
    const req=scanRequest(s);
    assert.equal(req.type,get.toLowerCase()+"-lock-scan");
    assert.throws(()=>scanRequest({...s,xbtAnchor:anchor}));
    assert.throws(()=>scanRequest({...s,xbtAnchor:{...anchor,chain:"XBT"}}));
    const node={chain:get,anchor,script:req.script,headerVerified:true,matches:[],...anchor};
    const snap=(diff={},observed=300000)=>({observed,[get]:{...node,...diff}});
    const proof=verifiedScan(s,snap(),300010,true);
    assert.deepEqual(verifiedScan(s,JSON.parse(JSON.stringify(proof)),300020,true),proof);
    checkLockScan(s,snap({},200000),199990,200010);
    for(const diff of [{hash:other},{chain:"XBT"},{script:"0014"+"aa".repeat(20)},
      {matches:[{height:0}]},{matches:[{txid:other,index:0,height:100}]},
      {headerVerified:false},{height:99},{anchor:{height:100,hash:other}}]){
      assert.throws(()=>verifiedScan(s,snap(diff),300010,true));
      assert.throws(()=>checkLockScan(s,snap(diff),299999,300010));
    }
    assert.throws(()=>verifiedScan(s,snap({},299999),300010,true));
    assert.throws(()=>verifiedScan(s,snap(),360000,true));
    assert.throws(()=>verifiedScan(s,snap(),300001,true,snap({height:101,hash:other})));
    const row={asset:get,pay,stage:"owner locked",anchored:true,evmStart:1000,duration:28800};
    assert.equal(earlyRefundCutoff(row),26200);
    assert.match(refundNotice(row,26150000),/1 min left/);
    assert.equal(refundNotice({...row,anchored:false},26150000),"");
  });
}
test("independent address indexes disagreeing, pending or incomplete veto a refund",()=>{
  const stats={tx_count:0,funded_txo_count:0,funded_txo_sum:0,spent_txo_count:0,spent_txo_sum:0};
  const first={scripthash:blockHash,chain_stats:stats,mempool_stats:stats};
  const second={address:"test",total_received:0,total_sent:0,n_tx:0,final_n_tx:0,unconfirmed_n_tx:0,
    unconfirmed_balance:0,balance:0,final_balance:0};
  const verify=(a,b)=>checkIndexes(a,b,blockHash,"test");
  verify(first,second);
  for(const diff of [{address:"other"},{unconfirmed_n_tx:1},{unconfirmed_balance:1},{balance:undefined},
    {hasMore:true},{txrefs:[{}]},{unconfirmed_txrefs:[{}]}])assert.throws(()=>verify(first,{...second,...diff}));
  for(const diff of [{scripthash:other},{chain_stats:{}},{mempool_stats:{...stats,tx_count:1}}])
    assert.throws(()=>verify({...first,...diff},second));
});
for(const coin of ["BTC","LTC"])test(coin+" authenticates every block before caching the scan",async()=>{
  const script="0014"+"11".repeat(20),otherScript="0014"+"33".repeat(20);
  const tx="0100000001"+"00".repeat(32)+"ffffffff020101ffffffff01010000000000000016"+script+"00000000";
  const root=await txHash(tx),header="00".repeat(36)+reverse(root)+"00".repeat(12);
  const raw=bytes(header+"01"+tx),digest=await txHash(header),block={digest,root};
  await inspectBlock(coin,raw,block,otherScript);
  await assert.rejects(inspectBlock(coin,raw,block,script));
  await assert.rejects(inspectBlock(coin,raw,{...block,digest:other},otherScript));
  await assert.rejects(inspectBlock(coin,bytes(header+"01"+tx.replace(script,otherScript)),block,script));
  await assert.rejects(inspectBlock(coin,bytes(hex(raw)+"00"),block,otherScript));
  await assert.rejects(inspectBlock(coin,raw.slice(0,-3),block,otherScript));
  const chain={blocks:new Map([[30,block]]),block:()=>block,height:30,tip:digest};
  await assert.rejects(lockScan(coin,chain,{anchor:{height:30,hash:other},script},performance.now()+100));
});
