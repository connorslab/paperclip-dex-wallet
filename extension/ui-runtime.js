"use strict";
// Keep the packaged network and proof code off the popup's first paint.
// All callers share the same import. Background workers load it directly.
(()=>{
  let loading;
  const load=()=>loading??=import("./runtime.js").then(()=>globalThis.paperclip);
  globalThis.paperclip=Object.freeze({
    dispatch:async(...args)=>(await load()).dispatch(...args),
    saveSnapshot:async(...args)=>(await load()).saveSnapshot(...args),
    stream:async()=>(await load()).stream()
  });
})();
