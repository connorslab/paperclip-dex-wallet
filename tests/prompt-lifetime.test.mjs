import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {readFileSync} from "node:fs";

const code=readFileSync(new URL("../extension/operator-deposit.js",import.meta.url),"utf8");
for(const result of ["sent","declined","failed"]){
  test("Firefox releases the pending prompt timer after "+result,async()=>{
    let tick,ms=0,calls=0;
    const work=Promise.withResolvers();
    const state={viewUntil:345,swapUnlock:"same"};
    const browser={
      runtime:{getBrowserInfo(){},onMessage:{addListener(){}}},
      storage:{session:{
        set:async changes=>Object.assign(state,changes),
        remove:async key=>{delete state[key]}
      }},
      scripting:{executeScript:async()=>{calls++;return work.promise}}
    };
    const run=vm.runInNewContext(code+"\nduringFunding",{
      browser,chrome:browser,Date:{now:()=>ms},
      setInterval(cb,period){assert.ok(period>0&&period<30000);tick=cb;return 1},
      clearInterval(id){assert.equal(id,1);tick=null}
    });
    const response=run({});
    ms=15000;tick();
    assert.deepEqual(state,{viewUntil:345,swapUnlock:"same",externalPromptAt:15000});
    if(result==="failed"){
      ms=120000;tick();assert.equal(tick,null);
      work.reject(Error("interrupted"));
      await assert.rejects(response,/interrupted/);
    }else{
      work.resolve(result);assert.equal(await response,result);
    }
    assert.equal(tick,null);
    assert.equal(calls,1);
    assert.deepEqual(state,{viewUntil:345,swapUnlock:"same"});
  });
}
