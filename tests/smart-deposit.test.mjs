import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import vm from "node:vm";

const src=readFileSync(new URL("../extension/operator-deposit.js",import.meta.url),"utf8");
const from="0x"+"a".repeat(40);
const calls=["b","c"].map(c=>({to:"0x"+c.repeat(40),value:"0x1"}));

async function run({status="ready",change,denied,uncertain}={}){
  let asked=0,read=false;
  const window={addEventListener(){},removeEventListener(){},dispatchEvent(){},ethereum:{
    async request({method,params}){
      if(method==="eth_accounts")return [read&&change==="account"?calls[0].to:from];
      if(method==="eth_chainId")return read&&change==="chain"?"0x1":"0x13b2";
      if(method==="wallet_getCapabilities"){
        read=true;
        if(denied)throw {code:4100};
        return {"0x13b2":{atomic:{status}}};
      }
      assert.equal(method,"wallet_sendCalls");
      assert.equal(params[0].atomicRequired,true);
      assert.deepEqual(params[0].calls,calls);
      asked++;
      if(uncertain)throw Error("transport");
      return {id:"test"};
    }
  }};
  const bridge=vm.runInNewContext(src.slice(0,src.indexOf("async function routeDeposit"))+"\nrequestNativeDeposit",{
    window,top:window,sessionStorage:{getItem:()=>null},Event:class{},document:{hidden:false},
    location:{origin:"https://dex.paperclip-xbt.xyz",pathname:"/"},evmWallet:{receivingAddress:()=>from}
  });
  const result=await bridge({from,calls,chainId:"0x13b2",expires:Date.now()+10000});
  return [result,asked];
}
test("Smart Buy only prompts a capable unchanged wallet, once",async()=>{
  for(const status of ["ready","supported"])assert.deepEqual(await run({status}),["sent",1]);
  assert.deepEqual(await run({status:"unsupported"}),["unsupported",0]);
  for(const change of ["account","chain"])assert.deepEqual(await run({change}),["connect",0]);
  assert.deepEqual(await run({denied:true}),["connect",0]);
  assert.deepEqual(await run({uncertain:true}),["unknown",1]);
});
