// A scan pass starts at the cached wallet height (or restore height). Only
// calculate a duration from blocks observed in this pass, never a prior scan.
export function syncProgress({progress, start, target, origin, since, updated, extended}, now=Date.now()) {
  const states = {
    unlock: ["Starting", "Checking wallet access…"],
    node: ["Connecting", "Checking the Monero node…"],
    open: ["Preparing", "Opening the local wallet…"],
    verify: ["Verifying", "Checking the balance…"]
  };
  if (progress !== "scan") {
    const [label, detail] = states[progress] ?? states.unlock;
    return {label, detail};
  }
  if (![origin, start, target].every(Number.isSafeInteger) || origin < 0 || start < origin || origin >= target)
    return {label:"Syncing", detail:"Checking the latest blocks…"};
  const total = target - origin;
  const done = Math.min(start - origin, total);
  // The daemon can return a much wider range than the single new block.
  // There is no meaningful percentage until this pass completes.
  if (total === 1 && done === 0) {
    const slow = Number.isSafeInteger(updated) && now - updated >= 20000;
    return {label:"Syncing",detail:slow?"Still checking recent blocks…":"Checking the latest block…",
      extended:extended === true};
  }
  const label = Math.floor(100 * done / total) + "%";
  const detail = done.toLocaleString() + " of " + total.toLocaleString() + (total === 1 ? " block" : " blocks");
  const elapsed = updated - since;
  const stale = Number.isSafeInteger(updated) && now - updated >= 20000;
  let estimate = "Estimating time…";
  if (stale) estimate = "Waiting for updates…";
  else if (done === total) estimate = "Finishing scan…";
  else if (done > 0 && elapsed >= 5000 && elapsed < 3600000 && updated <= now) {
    const seconds = elapsed / 1000 * (total - done) / done;
    if (seconds < 10) estimate = "Under 10 sec left";
    else if (seconds < 60) estimate = "About " + Math.ceil(seconds / 5) * 5 + " sec left";
    else if (seconds < 3600) estimate = "About " + Math.ceil(seconds / 60) + " min left";
  }
  return {label, detail, done, total, estimate, extended:extended === true};
}
