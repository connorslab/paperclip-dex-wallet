import {check,hash,integer,reverse,txHash} from "../browser-net/bytes.mjs";
import {parseTransaction} from "../browser-net/transaction.mjs";
import {mapLimit} from "../browser-net/transport.mjs";

export async function transaction(raw,txid){
  const tx=await parseTransaction(raw,txid,"LTC");
  check(!tx.coinbase&&[1,2].includes(tx.version)&&tx.inputs.length<=512&&tx.outputs.length<=512);
  check(tx.inputs.every(input=>!input.witness||input.witness.length<=128));
  return tx;
}

const pair=(a,b)=>txHash(reverse(a)+reverse(b));

export async function inclusion(txid,branch,pos,root){
  check(hash(txid)&&hash(root)&&Array.isArray(branch)&&integer(branch.length,1,20)&&
    integer(pos,1,2**branch.length-1));
  let id=txid,rightmost=false;
  for(const sibling of branch){
    check(hash(sibling));
    if(id===sibling){
      check(pos>0&&!(pos&1));
      rightmost=true;
    }else if(rightmost)check(pos&1);
    id=await (pos&1?pair(sibling,id):pair(id,sibling));
    pos>>>=1;
  }
  check(id===root);
}

// Build a second branch from the independent provider's complete block order.
// Duplicate only an unpaired right edge. Never accept a truncated page.
export async function branchFor(ids,txid,pos,root){
  return (await verifiedOrder(ids,root))(txid,pos);
}

// Only publish an accessor after verifying the complete ordered Merkle tree.
// Each lookup returns its own array so callers cannot alter cached evidence.
export async function verifiedOrder(ids,root){
  check(Array.isArray(ids)&&integer(ids.length,2,20000)&&ids.every(hash)&&new Set(ids).size===ids.length);
  ids=ids.slice();
  const levels=[];
  while(ids.length>1){
    levels.push(ids);
    const row=ids;
    ids=await mapLimit(Array.from({length:Math.ceil(row.length/2)},(_,i)=>i*2),
      i=>pair(row[i],row[i+1]??row[i]),32);
  }
  check(ids[0]===root);
  return (txid,pos)=>{
    check(integer(pos,1,levels[0].length-1)&&levels[0][pos]===txid);
    return levels.map(row=>{
      const sibling=row[pos^1]??row[pos];
      pos>>>=1;
      return sibling;
    });
  };
}
