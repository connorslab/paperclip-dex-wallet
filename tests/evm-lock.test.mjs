import test from "node:test";
import assert from "node:assert/strict";
import {lockProof,lockDepth,ownerLockProof,pendingDepth} from "../extension/evm-lock-proof.mjs";
import {progress,confirmationTarget} from "../extension/operator-progress.mjs";
const hash=i=>"0x"+i.repeat(64);
const txid=hash("a"),block=hash("b"),lockBlock=hash("c");
for(const asset of ["USDC","ETH"]){
  const row={stage:"lock evidence",pay:"XBT",asset,makerLock:txid,autoUntil:Date.now()+60000};
  const proof=lockProof(txid,{asset,block,lockBlock,lockHeight:100,height:112});
  test(asset+" pending counts never imply finality and both readers must agree on inclusion",async()=>{
    const target=confirmationTarget(row);
    assert.deepEqual(target,{coin:asset,txid,evm:true});
    const read=(change={},pending=false)=>pendingDepth(target,async({type,source,method,params})=>{
      assert.equal(type,asset==="ETH"?"eth-read":"arc-read");
      if(method==="eth_chainId")return {result:asset==="ETH"?"0x1":"0x13b2"};
      if(method==="eth_blockNumber")return {result:source?"0x69":"0x72"};
      assert.equal(method,"eth_getTransactionReceipt");
      assert.deepEqual(params,[txid]);
      return {result:pending?null:{status:"0x1",transactionHash:txid,blockNumber:"0x64",blockHash:lockBlock,...source?change:{}}};
    });
    assert.equal(await read(),6);
    assert.equal(await read({},true),0);
    for(const diff of [{blockHash:block},{blockNumber:"0x63"},{transactionHash:block},{status:"0x0"}])
      assert.equal(await read(diff),undefined);
    assert.equal(!!progress(row).checked[1],false);
    assert.equal(confirmationTarget({...row,historyOnly:true}),undefined);
  });
  test(asset+" encrypted journal projection keeps the finalized lock while XBT confirms",()=>{
    const saved=JSON.parse(JSON.stringify({...row,makerProof:proof}));
    assert.equal(lockDepth(saved.makerProof,asset,txid),13);
    assert.equal(confirmationTarget(saved),undefined);
    assert.match(progress(saved).title,/finalized/);
    for(const diff of [{asset:"BTC"},{txid:block},{height:99},{lockBlock:"bad"}])
      assert.ok(!progress({...row,makerProof:{...proof,...diff}}).checked[1]);
    const funded={...saved,stage:"funding submitted",funding:"d".repeat(64)};
    assert.equal(confirmationTarget(funded).coin,"XBT");
    assert.equal(progress(funded).locks[0].status,"Finalized");
    assert.equal(progress(funded).checked[1],true);
    const ownerProof=ownerLockProof(asset,{hash:txid,height:"0x64",block:lockBlock,finalizedHeight:112,finalized:block});
    const owner={pay:asset,asset:"BTC",stage:"owner locked",ownerProof,makerLock:txid};
    assert.equal(progress(owner).locks[0].proof.lockHeight,100);
    assert.equal(confirmationTarget({...owner,stage:"owner submission uncertain",ownerProof:null,makerLock:null,pendingAction:"lock",evmHash:txid}).txid,txid);
    const xmr={...saved,pay:"XMR",lock:txid,monero:true,stage:"monero lock prepared"};
    assert.equal(progress(xmr).locks[0].status,"Finalized");
    assert.equal(confirmationTarget({...xmr,makerProof:null}).txid,txid);
  });
}
