// Ciphertext only. A local snapshot must round-trip before a funding transaction
// may be sent. External encrypted exports remain available from the wallet.
function check(ok){if(!ok)throw Error("Could not verify local backup")}
const hash=async data=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",data)),b=>b.toString(16).padStart(2,'0')).join('');
function open(){
  return new Promise((resolve,reject)=>{
    const r=indexedDB.open('paperclip-recovery-copies',1);
    r.onupgradeneeded=()=>r.result.createObjectStore('files');
    r.onerror=()=>reject(r.error);
    r.onsuccess=()=>resolve(r.result);
  });
}
function run(db,mode,op){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction("files",mode,{durability:"strict"});
    const r=op(tx.objectStore("files"));
    tx.oncomplete=()=>resolve(r.result);
    tx.onabort=()=>reject(tx.error);
  });
}
export async function checkStorage(){
  const db=await open(),name='check-'+crypto.randomUUID();
  try{
    await run(db,'readwrite',s=>s.add(name,name));
    check(await run(db,'readonly',s=>s.get(name))===name);
  }finally{
    try{await run(db,'readwrite',s=>s.delete(name))}finally{db.close()}
  }
}
// Only return a copy that passes both its stored digest and wallet authentication.
export async function latestSnapshot(group,authenticate){
  check(typeof group==="string"&&/^[a-f0-9]{32}$/.test(group));
  const db=await open(),prefix=group+"-";
  try{
    const keys=await run(db,"readonly",s=>s.getAllKeys(IDBKeyRange.bound(prefix,prefix+"~")));
    for(const key of keys.reverse().slice(0,10)){
      const data=await run(db,"readonly",s=>s.get(key));
      if(!(data instanceof Uint8Array)||data.length>16777216||await hash(data)!==key.slice(-64))continue;
      const file=new Blob([data]);
      if(await authenticate(file))return file;
    }
    throw Error("No verified recovery copy");
  }finally{db.close()}
}
export async function saveSnapshot(bytes,group,digest){
  check(bytes instanceof Uint8Array&&bytes.length>60&&bytes.length<=16777216&&
    typeof group==='string'&&/^[a-f0-9]{32}$/.test(group)&&digest===await hash(bytes));
  return navigator.locks.request('recovery-copy-'+group,async()=>{
    const db=await open();
    const prefix=group+'-',id=prefix+Date.now()+'-'+digest;
    try{
      await run(db,'readwrite',s=>s.put(bytes,id));
      const stored=await run(db,'readonly',s=>s.get(id));
      check(stored instanceof Uint8Array&&stored.length===bytes.length&&await hash(stored)===digest);
      const keys=await run(db,'readonly',s=>s.getAllKeys(IDBKeyRange.bound(prefix,id,true,true)));
      let valid=1;
      for(const key of keys.reverse()){
        const data=await run(db,'readonly',s=>s.get(key));
        if(data instanceof Uint8Array&&await hash(data)===key.slice(-64)&&++valid>10)
          await run(db,'readwrite',s=>s.delete(key));
      }
      return {ok:true,sha256:digest};
    }finally{db.close()}
  });
}
