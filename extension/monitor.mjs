// Regtest-only controller over an injected, trusted local node transport.
// Never accept heights, roots, spender witnesses or RPC endpoints from a peer.
import { sha256 } from "./crypto-lib.js";
import {
  hex,
  unhex,
  concat,
  transaction,
  confirmedLock,
  confirmedDeposit,
} from "./transaction.mjs";

const hashPair = (l, r) => sha256(sha256(concat(l, r)));
export class RefreshRequired extends Error {}
function current(ok) {
  if (!ok) throw new RefreshRequired("Local chain changed");
}
function check(ok) {
  if (!ok) throw Error("Inconsistent local chain observation");
}
export function merkle(block, index) {
  let row = block.tx.map((tx) => unhex(tx.txid, 32).reverse()),
    pos = index;
  check(
    Number.isInteger(pos) &&
      pos >= 0 &&
      pos < row.length &&
      row.length <= 100000,
  );
  const branch = [];
  while (row.length > 1) {
    const next = [];
    branch.push(hex((row[pos ^ 1] || row[pos]).slice().reverse()));
    for (let i = 0; i < row.length; i += 2) {
      if (i + 1 < row.length) check(hex(row[i]) !== hex(row[i + 1]));
      next.push(hashPair(row[i], row[i + 1] || row[i]));
    }
    pos >>= 1;
    row = next;
  }
  check(hex(row[0].reverse()) === block.merkleroot);
  return { pos: index, branch };
}

// BIP68 measures seconds from the parent of the lock block to the tip.
// Use the sequence in the verified refund, including its 512-second rounding.
export function remainingLock(sequence, depth, parentMtp, tipMtp) {
  check(
    Number.isSafeInteger(sequence) &&
      sequence > 0 &&
      sequence <= 0x40ffff &&
      !(sequence & ~0x40ffff) &&
      (sequence & 65535) > 0 &&
      Number.isSafeInteger(depth) &&
      depth >= 1,
  );
  if (!(sequence & 0x400000)) return sequence - depth;
  check(
    Number.isSafeInteger(parentMtp) &&
      parentMtp > 0 &&
      Number.isSafeInteger(tipMtp) &&
      tipMtp >= parentMtp,
  );
  return (sequence & 65535) * 512 - (tipMtp - parentMtp);
}

// Retain only relevant blocks and the tip. Rebuild from the saved start
// after a fork, browser restart or change to the set of watched outpoints.
export class Monitor {
  constructor(chain, rpc, start, depth, submitRegtest) {
    check(
      ["BTC", "XBT", "LTC"].includes(chain) &&
        Number.isSafeInteger(start) &&
        start > 0 &&
        Number.isSafeInteger(depth) &&
        depth >= 1 &&
        depth <= 144,
    );
    this.chain = chain;
    this.rpc = (method, ...params) => rpc(chain, method, params);
    this.submitRegtest = submitRegtest;
    this.start = start;
    this.depth = depth;
    this.blocks = [];
  }
  async refresh(ids, signal) {
    this.ready = false;
    const filter = ids && new Set(ids);
    const relevant = (block) =>
      !filter ||
      block.tx.some(
        (tx) =>
          filter.has(tx.txid) || tx.vin.some((input) => filter.has(input.txid)),
      );
    const key = ids?.join("/");
    const info = await this.rpc("getblockchaininfo");
    check(
      info.chain === "regtest" &&
        !info.initialblockdownload &&
        Number.isSafeInteger(info.headers) &&
        Number.isSafeInteger(info.blocks) &&
        info.blocks >= this.start &&
        (filter?.size || info.blocks - this.start < 512),
    );
    // A header can arrive before the block is connected. Retry from a fresh tip.
    current(info.headers === info.blocks);
    const previous = this.blocks.at(-1);
    const reuse =
      previous &&
      this.key === key &&
      previous.height <= info.blocks &&
      (await this.rpc("getblockhash", previous.height)) === previous.hash;
    const tail = [];
    let hash = info.bestblockhash,
      height = info.blocks;
    while (height >= this.start && (!reuse || height > previous.height)) {
      signal?.throwIfAborted();
      const block = await this.rpc("getblock", hash, 2);
      check(
        block.hash === hash &&
          block.height === height &&
          Array.isArray(block.tx),
      );
      merkle(block, 0);
      if (height === info.blocks || relevant(block)) tail.push(block);
      hash = block.previousblockhash;
      height--;
    }
    if (reuse) current(hash === previous.hash);
    const blocks = reuse
      ? this.blocks.filter(
          (block) => block.height === info.blocks || relevant(block),
        )
      : [];
    current(
      (await this.rpc("getblockhash", info.blocks)) === info.bestblockhash,
    );
    this.blocks = blocks.concat(tail.reverse());
    this.key = key;
    this.tip = info.blocks;
    this.ready = true;
  }
  async remaining(lock, sequence) {
    check(this.ready);
    if (!(sequence & 0x400000)) return remainingLock(sequence, lock.depth);
    const parent = await this.rpc(
      "getblockheader",
      lock.block.previousblockhash,
    );
    check(
      parent.hash === lock.block.previousblockhash &&
        parent.height === lock.block.height - 1,
    );
    await this.stable();
    return remainingLock(
      sequence,
      lock.depth,
      parent.mediantime,
      this.blocks.at(-1).mediantime,
    );
  }
  async freshTip() {
    await this.stable();
    const info = await this.rpc("getblockchaininfo");
    check(info.chain === "regtest" && !info.initialblockdownload);
    current(
      info.bestblockhash === this.blocks.at(-1).hash &&
        info.headers === this.tip,
    );
  }
  async stable() {
    check(this.ready);
    current(
      (await this.rpc("getblockhash", this.tip)) === this.blocks.at(-1).hash,
    );
  }
  find(id) {
    check(this.ready);
    for (const block of this.blocks) {
      const i = block.tx.findIndex((tx) => tx.txid === id);
      if (i >= 0) return { block, i, depth: this.tip - block.height + 1 };
    }
  }
  async observe(expected, deposit = false) {
    const found = this.find(expected.txid);
    if (!found || found.depth < this.depth) return null;
    const { block, i, depth } = found;
    const coin = await this.rpc("gettxout", expected.txid, expected.vout, true);
    if (!coin) return null;
    check(
      coin.confirmations >= depth &&
        coin.scriptPubKey.hex === expected.script &&
        Math.round(coin.value * 1e8) === Number(expected.amount),
    );
    const raw = await this.rpc(
      "getrawtransaction",
      expected.txid,
      false,
      block.hash,
    );
    const anchor = {
      chain: this.chain,
      root: block.merkleroot,
      count: block.tx.length,
      depth,
      unspent: true,
      ...expected,
      amount: String(expected.amount),
    };
    const proof = merkle(block, i);
    const verify = deposit ? confirmedDeposit : confirmedLock;
    verify(expected, this.chain, raw, proof, anchor, this.depth);
    await this.stable();
    return { raw, anchor, proof };
  }
  async spender(lock) {
    check(this.ready);
    for (const block of this.blocks) {
      if (this.tip - block.height + 1 < this.depth) break;
      for (const tx of block.tx) {
        if (!tx.vin.some((v) => v.txid === lock.txid && v.vout === lock.vout))
          continue;
        const raw = await this.rpc(
          "getrawtransaction",
          tx.txid,
          false,
          block.hash,
        );
        const t = transaction(unhex(raw));
        const input = t.inputs.find(
          (i) => hex(i.txid) === lock.txid && i.vout === lock.vout,
        );
        check(t.id === tx.txid && input && input.witness);
        await this.stable();
        return {
          network: "regtest",
          chain: this.chain,
          txid: t.id,
          witness: input.witness.map(hex),
        };
      }
    }
    return null;
  }
  async submit(raw, reserve) {
    await this.stable();
    const id = transaction(unhex(raw)).id;
    if (this.find(id)) return id;
    const pending = await this.rpc("getrawmempool");
    if (!pending.includes(id)) {
      const info = await this.rpc("getblockchaininfo");
      check(
        info.chain === "regtest" && typeof this.submitRegtest === "function",
      );
      current(info.bestblockhash === this.blocks.at(-1).hash);
      if(reserve){
        const cancel = await reserve();
        try {
          await this.freshTip();
        } catch (error) {
          // The transport has not been called. A new tip can invalidate the
          // preflight while the journal is being saved.
          if (cancel) await cancel();
          throw error;
        }
      }
      const result = await this.submitRegtest(this.chain, raw);
      if (result === null)
        throw new RefreshRequired("Submission outcome unknown");
      check(result === id);
    }
    return id;
  }
}
