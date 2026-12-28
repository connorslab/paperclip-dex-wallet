import {walletSlot, vaultTx} from "./vault.mjs";
import {readHistory} from "./recovery.mjs";

// Archives are deliberately outside the live indexes used by the signer,
// the input selector, bid retries and the background alarm.
export const historyKey = slot => "past/" + (slot ?? "root");
export function archivesFor(slot) {
  return vaultTx(false, ({store,done}) => {
    const req = store.get(historyKey(slot));
    req.onsuccess = () => done(req.result ?? []);
  });
}
export async function archivedRow(s) {
  const view = {...s, historyOnly:true};
  const row = s.xmrVersion === 1
    ? (await import("./operator-xmr.mjs")).moneroSummary(view)
    : (await import("./operator-peer.mjs")).summary(view);
  if (!row.bid || !row.offer || !row.stage || !row.pay || !row.asset ||
      !/^\d+$/.test(row.send) || !/^\d+$/.test(row.receive)) throw Error("Invalid history");
  return {...row, archived:true, historyOnly:true, approvals:false};
}
// New settlement accounts must not reuse an index from the old installation.
// Only the next unused index crosses into the account allocator.
export async function firstUnusedIndex(raw,chain) {
  let next=0;
  for(const bytes of await archivesFor(walletSlot(raw))){
    const indexes=await readHistory(raw,new Blob([bytes]),s=>{
      const a=s.settlementAccount;
      if(a?.chain!==chain)return 0;
      if(!Number.isSafeInteger(a.index)||a.index<0||a.index>=2147483647)throw Error("Invalid settlement index");
      return a.index+1;
    });
    for(const index of indexes)next=Math.max(next,index);
  }
  return next;
}
export async function previousSwaps(raw) {
  const slot = walletSlot(raw);
  const past = [];
  for (const bytes of await archivesFor(slot)) {
    const rows = await readHistory(raw,new Blob([bytes]),archivedRow);
    past.push(...rows);
  }
  return past;
}
