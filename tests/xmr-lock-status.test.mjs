import test from "node:test";
import assert from "node:assert/strict";
import {progress,confirmationTarget,moneroFundingStatus,inactiveBid,swapIndicator} from "../extension/operator-progress.mjs";

const lock="3".repeat(64), expires=1800000000;
const pending={monero:true,pay:"XBT",asset:"XMR",stage:"chain lock pending",lock,
  chainIds:{lock},expires,receipt:"Submission uncertain"};

for(const pay of ["XBT","BTC","LTC"]){
  test(pay+" to Monero separates local preparation, possible submission and a late lock",()=>{
    const row={...pending,pay};
    const local={...row,receipt:"Signed locally"};
    assert.equal(progress(local,expires*1000-1).title,"Preparing the "+pay+" lock");
    assert.equal(confirmationTarget(local),undefined);
    assert.equal(progress(row,expires*1000-1).title,"Checking the "+pay+" lock");
    for(const r of [local,row]){
      const view=progress(r,expires*1000);
      assert.equal(view.title,"Funding window closed");
      assert.equal(view.complete,false);
      assert.equal(inactiveBid(r,expires*1000),"");
    }
    assert.equal(confirmationTarget(row).txid,lock);
    const seen={...row,receipt:"Lock seen"};
    assert.equal(progress(seen,expires*1000).title,"Verifying the "+pay+" lock");
    assert.equal(progress(seen).checked[1],false);
    assert.equal(confirmationTarget(seen).index,0);
    const expired={...local,stage:"funding expired",receipt:"Lock not sent"};
    assert.equal(progress(expired).complete,true);
    assert.equal(inactiveBid(expired),"Funding window closed");
    assert.equal(confirmationTarget(expired),undefined);
    assert.deepEqual(swapIndicator([expired],true),swapIndicator([],true));
  });
}
test("Only fresh unspent evidence with a live late-lock watch quiets the reminder",()=>{
  const at=expires*1000;
  for(const pay of ["BTC","LTC","XBT"]){
    const row={...pending,pay,route:"nostr-peer",approvals:true,autoId:"watch",autoUntil:at+900000,inputsUnspentAt:at};
    assert.deepEqual(swapIndicator([row],true,at),{active:0,attention:false});
    assert.equal(inactiveBid(row,at),"");
    assert.equal(confirmationTarget(row).txid,lock);
    assert.equal(swapIndicator([row],true,at+600000).active,1);
    assert.equal(swapIndicator([row],false,at).attention,true);
    assert.equal(swapIndicator([row,{...row,autoPaused:true}],true,at).attention,true);
    assert.equal(swapIndicator([row,{...row,receipt:"Lock seen"}],true,at).active,1);
    for(const change of [{inputsUnspentAt:at-1},{inputsUnspentAt:at+1},{inputsUnspentAt:null},
      {autoUntil:at},{autoId:null},{approvals:false},{historyOnly:true},{noticePending:true},
      {lockDepth:1},{xmrTxid:lock},{verifiedClaim:lock},{chainIds:{lock,refund:lock}},
      {lock:"2".repeat(64)},{route:""},{pay:"ETH"},{stage:"chain refund pending"}]){
      const indicator=swapIndicator([{...row,...change}],true,at);
      assert.ok(indicator.active||indicator.attention,JSON.stringify(change));
    }
  }
});
test("Legacy submission remains monitored even with evidence of unspent inputs",()=>{
  const at=expires*1000;
  for(const time of [undefined,at-1,at+1]){
    assert.doesNotMatch(moneroFundingStatus({...pending,inputsUnspentAt:time},at).note,/unspent/);
  }
  const row={...pending,inputsUnspentAt:at};
  assert.match(moneroFundingStatus(row,at).note,/unspent/);
  assert.equal(confirmationTarget(row).txid,lock);
  assert.equal(progress(row,at).complete,false);
  for(const change of [{asset:"BTC"},{pay:"USDC"},{pay:"ETH"},{stage:"chain refund pending"},
    {xmrTxid:lock},{lockDepth:6},{chainIds:{lock:"4".repeat(64)}}]){
    assert.equal(moneroFundingStatus({...row,...change},at),undefined);
  }
});
