# BTC and XBT witnesses

The native helper reads from your own synchronized mainnet full nodes. BTC requires the 80-byte Bitcoin header chain. XBT requires the distinct 164-byte extended header chain pinned in `headers.py`. Use a different loopback RPC port for each node. Keep network activity enabled, cookie authentication enabled, and enough block history to cover every funding transaction and scan anchor. An unpruned node is the simplest option. The helper supplies the block hash when looking up confirmed transactions.

## Wallet profiles

Create `BTC.json` and `XBT.json` in `%LOCALAPPDATA%\PaperclipDEX\Wallet-v1\rpc\`. Each file is a UTF-8 JSON object. Set `port` to the corresponding integer RPC port from 1024 through 65535. Set `cookie` to the absolute local path of that node’s authentication cookie. Replace both sample values before use.

```json
{
  "port": 8332,
  "cookie": "<absolute path to the node's .cookie file>"
}
```

Use forward slashes or escape each backslash in JSON. Keep profiles and cookies private and outside the extension and helper folders. The helper rereads the cookie for each observation and sends it only to the configured IPv4 loopback port. The browser cannot choose an endpoint. No wallet RPC, SSH account or remote fallback is needed for BTC or XBT.

## Coverage and limits

- Tips, BTC/XBT output and spend proofs, and full XBT lock scans require both profiles. Output and spend evidence requires six confirmations. The two UTXO flags report chain-only and mempool-inclusive availability in that order. Consumers must still check spend conditions and reward maturity.
- A confirmation count uses only the requested chain. A missing or spent output cannot produce a BTC/XBT count of zero. The XBT preview uses only XBT and requires one available match. Both replies are for display only.
- A full XBT scan includes the anchor, up to 2,048 subsequent blocks, spent outputs, and a loaded mempool of at most 2,000 transactions. It requires identical successive mempool snapshots within six reads and rejects removals. An empty result only describes that node’s observation at that time.
- The helper trusts your full nodes for active-chain selection, consensus validation, median times, fee policies and mempool visibility. It independently checks pinned chain identity, header hashes and work, plus transaction IDs, output data and block Merkle roots for inclusion evidence. A stale or changing tip, unavailable history, inconsistent responses or an expired observation aborts the request. Retry with fresh evidence. A failure cannot establish absence.
- Litecoin requests use the separate Litecoin Electrum quorum adapter. They do not use these BTC/XBT profiles.

## Readiness before a draft or deposit

Call `witness.readiness(frozenset({"BTC", "LTC"}))` with the BTC, XBT and LTC tickers involved in the proposed exchange. Skip this function if there are none. Continue only if it returns `True`. Exceptions, timeouts and missing responses must block a new draft or deposit. Run it again immediately before funding. The check has a 24-second budget, stores no approval, and cannot substitute for fresh transaction proofs, a lock scan or wallet-specific checks. Keep recovery available independently.

For BTC or XBT the existing proof format requires **both full nodes**. Public Electrum sources can supply headers and Merkle inclusion proofs. An index can omit transactions, including spent locks, and its history cannot establish a complete block and mempool scan. It also cannot prove that an output remains available in both the active chain and the mempool view. The helper therefore has no public-only BTC/XBT settlement mode.

- Both nodes must report mainnet, matching block and header heights, completed initial sync, a live peer connection and a loaded mempool. Each must serve its pinned checkpoint and a stable tip with valid work and a timestamp within two hours of the local clock. Keep the clock synchronized. The fee floor must be positive and no higher than 1,000,000 sat/kvB. Any supplied positive estimate must also meet that cap.
- Selected nodes need at least six blocks including the checkpoint. Keep all blocks from the supported reward floor onward. The BTC floor is 25,920 blocks before its checkpoint and the XBT floor is height 961,640. Pruning past this floor blocks preflight. Keep an unpruned node for continued coverage.
- Allow the read methods `getblockchaininfo`, `getnetworkinfo`, `getblockhash`, `getblockheader`, `getmempoolinfo`, `estimatesmartfee`, `getblock`, `getrawtransaction` and `gettxout`. XBT additionally needs `getrawmempool` and decoded blocks with raw transaction hex. Preflight checks the latest block's Merkle root and a positive coinbase output against both UTXO views. A block with no such output requires retrying after the tip changes.
- LTC works without a local full node. Both configured TLS Electrum providers must respond, agree on the same tip, and offer usable relay and six-block fee rates. The helper validates each header chain locally from the pinned LTC checkpoint, including proof of work, difficulty and freshness. If the header range is unsupported, an updated trusted checkpoint is required.
