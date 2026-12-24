import test from "node:test";
import assert from "node:assert/strict";
import {registerHooks} from "node:module";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import {depositKey,depositPending,requestDeposit} from "../extension/settlement-deposit.mjs";

// Run the popup's single-transfer path and worker against a local EIP-1193
// provider. The journal, RPCs and wallet are fixtures. Nothing is signed.
const io=globalThis.fundingFixture={};
const mocks={
  "./recovery.mjs":"export const operatorSession=()=>fundingFixture.saved",
  "./operator-xmr-evm-steps.mjs":"export const quoteXmrEvm=()=>({...fundingFixture.chain}),expiredXmrEvmBid=s=>s.expired===true,advanceXmrEvm=null",
  "./operator-xmr-wallet.mjs":"export const xmrFunding=()=>({xmrRequired:'10',xmrShortfall:fundingFixture.missing})",
  "./operator-peer.mjs":"export const armed=false,privateEvm=true,fundedUtxo=true",
  "./vault.mjs":"export const layout=()=>2"
};
const hooks=registerHooks({resolve(name,ctx,next){
  if(ctx.parentURL?.endsWith("/operator-xmr-auto.mjs")&&Object.hasOwn(mocks,name))
    return {url:"data:text/javascript,"+encodeURIComponent(mocks[name]),shortCircuit:true};
  return next(name,ctx);
}});
import {inactiveBid,progress,swapIndicator} from "../extension/operator-progress.mjs";
const {quoteMonero,fundMonero,moneroRow,checkReturn}=await import("../extension/operator-xmr-auto.mjs");
hooks.deregister();
const worker=readFileSync(new URL("../extension/operator-deposit.js",import.meta.url),"utf8");
const from="0x"+"ab".repeat(20),to="0x"+"cd".repeat(20);
function setup(pay,asset){
  const chain=[pay,asset].includes("ETH")?1:5042,chainId="0x"+chain.toString(16);
  const wallet={address:to,external:from,chain,index:0};
  const offer="11".repeat(28),bid="22".repeat(28),maker="33".repeat(32);
  const expires=Math.floor(Date.now()/1000)+600;
  const row={pay,asset,offer,bid,expires,monero:true,settlementAccount:wallet,approvals:true,revision:2,
    send:"12345678",receive:"87654321",stage:"draft"};
  io.saved={...row,approved:{...row,kind:7,get:asset,taker:from,maker,lock:14400},xmrVersion:1,offerEvent:{id:offer},
    messages:[{id:bid}],local:from,deadline:expires,network:"main-v1-2"};
  io.chain={...wallet,asset:chain===1?"ETH":"USDC",owner:asset==="XMR",nonce:0,bid,offer,
    available:"100",shortfall:"123400000000000056",required:"123400000000000156"};
  io.missing="0";
  io.listed=true;
  const session={swapUnlock:{iv:[1,2],id:"test"},viewUntil:Date.now()+120000},local={},sent=[];
  const state={row,wallet,sent,local,session,chainId,account:from};
  const store=data=>({async get(){return data},async set(next){Object.assign(data,next)},async remove(k){delete data[k]}});
  const window={addEventListener(){},removeEventListener(){},dispatchEvent(){},ethereum:{async request({method,params}){
    if(method==="eth_accounts")return [state.account];
    if(method==="eth_chainId")return state.chainId;
    if(method!=="eth_sendTransaction")throw Error("Unexpected method");
    sent.push({...params[0]});
    if(state.reject)throw {code:state.reject};
    return "0x"+"fe".repeat(32);
  }}};
  const chrome=globalThis.chrome={storage:{local:store(local),session:store(session)},runtime:{onMessage:{addListener(){}}},
    tabs:{query:async()=>[{id:1,url:"https://dex.paperclip-xbt.xyz/"}]},
    scripting:{executeScript:async({func,args})=>[{result:await func(...args)}]}};
  globalThis.paperclip={dispatch:async()=>({active:io.listed,id:offer,maker})};
  const navigator={locks:{request:(_,f)=>f()}};
  Object.defineProperty(globalThis.navigator,"locks",{value:navigator.locks,configurable:true});
  chrome.runtime.sendMessage=vm.runInNewContext(worker+"\nrouteDeposit",{chrome,navigator,window,top:window,
    location:{origin:"https://dex.paperclip-xbt.xyz",pathname:"/"},document:{hidden:false},sessionStorage:{getItem:()=>null},
    evmWallet:{receivingAddress:()=>from},Event:class{}});
  return state;
}

for(const coin of ["USDC","ETH"]){
  for(const [pay,get] of [[coin,"XMR"],["XMR",coin]]){
    test(pay+" → "+get+" sends only the native shortfall and preserves approval across popup closure",async()=>{
      const {row,sent,session,chainId,wallet}=setup(pay,get);
      const q=await quoteMonero(null,row,null);
      assert.equal(await fundMonero(null,row,q,()=>true),"approved");
      assert.deepEqual(sent,[{from,to,chainId,value:"0x"+BigInt(q.chain.shortfall).toString(16)}]);
      const consent=session.depositBids[row.offer];
      assert.equal(consent.id,q.id);
      assert.equal(consent.monero,true);
      assert.equal(consent.total,q.chain.required);
      assert.equal(consent.until,row.expires*1000);
      assert.equal(await depositPending(depositKey(wallet),q.chain),true);
      assert.equal(await requestDeposit(wallet,q.chain,q.until,consent),"pending");
      assert.equal(sent.length,1);
      assert.equal(await depositPending(depositKey(wallet),{available:consent.total}),false);
    });
  }
  for(const get of ["XBT","BTC","LTC"]){
    test(coin+" → "+get+" retains the same single native transfer route",async()=>{
      const {wallet,sent,chainId}=setup(coin,get);
      assert.equal(await requestDeposit(wallet,io.chain,Date.now()+30000),"sent");
      assert.deepEqual(sent,[{from,to,chainId,value:"0x"+BigInt(io.chain.shortfall).toString(16)}]);
    });
  }
}
test("a stale quote, pending deposit, unavailable XMR or withdrawn offer cannot open a transfer",async()=>{
  for(const change of [()=>io.chain.available="300",()=>io.chain.unsettled=true,()=>io.missing="1",
    ()=>io.saved.revision++,()=>io.listed=false,q=>q.until=Date.now(),()=>io.chain.nonce++,
    ()=>io.chain.address=from,()=>io.chain.required="345"]){
    const {row,sent}=setup("XMR","ETH");
    const q=await quoteMonero(null,row,null);
    change(q);
    await assert.rejects(fundMonero(null,row,q,()=>true));
    assert.equal(sent.length,0);
  }
});
test("a declined or mismatched wallet does not approve a bid, an uncertain transfer blocks repeats",async()=>{
  const f=setup("USDC","XMR"),q=await quoteMonero(null,f.row,null);
  const send=()=>fundMonero(null,f.row,q,()=>true);
  f.account=to;
  assert.equal(await send(),"connect");
  f.account=from;f.chainId="0x1";
  assert.equal(await send(),"connect");
  assert.equal(f.sent.length,0);
  f.chainId="0x13b2";f.reject=4001;
  assert.equal(await send(),"declined");
  f.reject=999;
  assert.equal(await send(),"unknown");
  assert.equal(await send(),"pending");
  assert.equal(f.sent.length,2);
  assert.equal(f.session.depositBids,undefined);
});

function expired(pay,asset){
  const f=setup(pay,asset);
  Object.assign(io.saved,{stage:"awaiting maker",route:"nostr-peer",expired:true,deadline:Math.floor(Date.now()/1000)-60});
  Object.assign(io.chain,{returnOnly:true,available:"0",returnAmount:"0",shortfall:"0",required:"0"});
  return f;
}
const read=()=>moneroRow(io.saved);
const verify=async()=>checkReturn(null,await read(),()=>true);
for(const [pay,asset] of [["USDC","XMR"],["ETH","XMR"],["XMR","USDC"],["XMR","ETH"]]){
  test(pay+" → "+asset+" clears only a verified empty expired bid",async()=>{
    const {session,sent}=expired(pay,asset);
    const original=structuredClone(io.saved);
    assert.equal(progress(await read()).title,"Check balance");
    assert.deepEqual(swapIndicator([await read()],true),{active:0,attention:false,checking:true});
    assert.equal((await verify()).empty,true);
    const row=await read();
    assert.equal(inactiveBid(row),"Bid expired");
    assert.equal(progress(row).complete,true);
    assert.equal(progress(row).title,"Bid expired");
    assert.deepEqual(swapIndicator([row],true),{active:0,attention:false});
    assert.equal(swapIndicator([row],false).attention,true);
    const active={stage:"awaiting maker",expires:Date.now()/1000+90};
    assert.deepEqual(swapIndicator([row,active],true),{active:1,attention:false});
    assert.equal(swapIndicator([row,{stage:"needs contract"}],true).attention,true);
    assert.equal(inactiveBid(row,row.emptyReturnUntil),"");
    for(const key of ["autoPaused","evmPending","lock","pendingAction","historyOnly","xmrTxid","transfer"])
      assert.equal(inactiveBid({...row,[key]:true}),"");
    assert.deepEqual(io.saved,original);
    assert.deepEqual(sent,[]);
    assert.equal(session.lockGrants,undefined);
    delete session.returnChecks;
    assert.equal(inactiveBid(await read()),"");
  });
}
test("an expired bid check never marks an active XBT to XMR swap for review",async()=>{
  expired("USDC","XMR");
  const running={pay:"XBT",asset:"XMR",monero:true,stage:"needs contract",autoUntil:Date.now()+60000};
  const pending=await read();
  const status=(other,complete=true)=>swapIndicator([running,other],complete);
  assert.deepEqual(status(pending),{active:1,attention:false,checking:true});
  assert.deepEqual(status(pending,false),{active:1,attention:true,incomplete:true});
  for(const flag of ["autoPaused","historyOnly","evmPending","lock","pendingAction","transfer","xmrTxid","settlement"])
    assert.equal(status({...pending,[flag]:true}).attention,true);
  assert.deepEqual(swapIndicator([running,{stage:"needs contract"},pending],true),{active:1,attention:true});
  await verify();
  const empty=await read();
  assert.deepEqual(status(empty),{active:1,attention:false});
  assert.deepEqual(status({...empty,emptyReturnUntil:1}),{active:1,attention:false,checking:true});
  io.chain.address="mismatch";
  await assert.rejects(verify());
  assert.deepEqual(status(await read()),{active:1,attention:true});
});
test("late deposits, dust, uncertain funds and failed reads restore the reminder",async()=>{
  for(const change of [()=>io.chain.available="1",()=>Object.assign(io.chain,{available:"300",returnAmount:"100"}),
    ()=>io.chain.unsettled=true,()=>io.chain.nonce++,f=>f.local[depositKey(f.wallet)]="120"]){
    const f=expired("USDC","XMR");
    await verify();
    change(f);
    assert.equal((await verify()).empty,false);
    assert.equal(swapIndicator([await read()],true).attention,true);
    assert.deepEqual(f.sent,[]);
  }
  for(const key of ["bid","address","chain","index","external"]){
    expired("ETH","XMR");
    await verify();
    io.chain[key]="mismatch";
    await assert.rejects(verify());
    assert.equal(inactiveBid(await read()),"");
  }
});
test("an empty account check cannot carry over to another bid, revision or login",async()=>{
  for(const change of [()=>io.saved.revision++,()=>io.saved.settlementAccount.index++,
    ()=>io.saved.messages[0].id=io.saved.approved.bid="ab".repeat(28)]){
    expired("XMR","USDC");
    await verify();
    change();
    assert.equal(inactiveBid(await read()),"");
  }
  const {session}=expired("XMR","ETH");
  const row=await read();
  navigator.locks.request=(_,fn)=>{session.swapUnlock={id:"test",iv:[7]};return fn()};
  assert.equal((await checkReturn(null,row,()=>true)).empty,false);
  assert.equal(session.returnChecks,undefined);
});

test("toolbar clears the expired reminder without hiding other swaps or reviews",async()=>{
  const {session}=expired("USDC","XMR");
  const source=readFileSync(new URL("../extension/worker.js",import.meta.url),"utf8");
  const badges=[];
  const update=vm.runInNewContext(source.slice(source.indexOf("function refreshBadge()"),
    source.indexOf("chrome.runtime.onStartup.addListener(refreshBadge)"))+"\nrefreshBadge",{
    chrome:{storage:chrome.storage,action:{setTitle(){},setBadgeBackgroundColor(){},setBadgeText({text}){badges.push(text)}}},
    navigator
  });
  session.swapIndicator=swapIndicator([await read()],true);
  await update();
  const active={stage:"awaiting maker",expires:Date.now()/1000+90};
  session.swapIndicator=swapIndicator([await read(),active],true);
  await update();
  session.swapIndicator=swapIndicator([await read(),active,{stage:"needs contract"}],true);
  await update();
  await verify();
  session.swapIndicator=swapIndicator([await read()],true);
  await update();
  session.swapIndicator=swapIndicator([await read(),active,active],true);
  await update();
  session.pending={expires:Date.now()+60000};
  await update();
  assert.deepEqual(badges,["","1","!","","2","1"]);
});
