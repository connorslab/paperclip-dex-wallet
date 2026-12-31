# Desktop wallet permissions

Paperclip DEX Wallet runs in normal browser profiles. The DEX requires an invitation. The wallet is independent of BasicSwap. See [privacy](https://paperclip-xbt.xyz/dex-wallet/privacy/) for data retention, public transactions and provider visibility.

| Permission | Purpose | Code in extension/ |
| --- | --- | --- |
| storage | Save encrypted wallet data, preferences and swap state and keep approvals in session storage | vault.mjs, operator-auto.mjs, maker-responses.mjs, recovery.mjs |
| unlimitedStorage | Keep local encrypted recovery records and Monero scan progress beyond the standard quota | recovery.mjs, browser-xmr/cache.mjs |
| alarms | Schedule swap checks, retries, wallet locking and background sync | worker.js, operator-watch.mjs |
| notifications (optional) | Show a generic reminder after a restart with pending activity or within an hour of an early refund or signing deadline while monitoring is active. Off by default. | settings.js, operator-watch.mjs, watch-health.mjs |
| scripting | Request a balance or a single or batched transfer through the selected EVM provider on the DEX | swap-max.mjs, operator-deposit.js |
| offscreen (Chromium only) | Host the bundled Monero worker while the popup is closed | browser-core/runtime.mjs, browser-xmr/client.mjs |

## Destinations

Only the Paperclip exchange has a content script. Other host grants support network requests. The exchange can see version and fee information. Choosing Max puts an estimated spendable amount in its form. While Max is active, the exchange sees updated amounts when you change settings, choose another paying asset, flip the pair or the number of offers changes. Edit or clear the amount to stop. A connected external wallet can see account, signature and transfer requests.

With **Prefer responsive makers** on, clicking Smart Buy review lets the DEX tab learn which positions in its list of signed offers to skip or prioritize last. This can reveal that this wallet had unanswered bids for a particular offer or maker. The extension keeps the underlying bid records encrypted on the device. It uses the last seven days of observations without publishing reports. Turn the preference off in Smart Buy settings to review all eligible offers.

| Hosts | Requests | Implementation |
| --- | --- | --- |
| dex.paperclip-xbt.xyz | Offer review, account verification, external funding and Electrum bridge | operator-review.js (bridge.js in Firefox), operator-deposit.js, browser-net/transport.mjs |
| mempool.kilombino.com, mempool.lazarus-xbt.xyz | Bitcoin Blake2b transaction, header and script evidence | xbt-index.mjs, blocks.mjs |
| mempool.space, mempool.emzy.de | Bitcoin transactions, headers, fees and verification | blocks.mjs |
| litecoinspace.org, api.blockcypher.com | Litecoin or Bitcoin chain and transaction checks | blocks.mjs, blockcypher.mjs |
| ltc.electrum1.cipig.net, ltc.electrum2.cipig.net | Public Litecoin fallback over WSS | transport.mjs |
| litecoinblockexplorer.net | Litecoin block, fee, transaction and refund address checks during public outages | blockbook.mjs |
| us.node.monero.one, node.sethforprivacy.com, xmr.marritt.ca | Monero sync, transaction submission or independent transaction evidence | browser-xmr/network.mjs, browser-joint/evidence.mjs |
| api.coingecko.com, xbt.live | Market prices for local portfolio estimates | index.mjs |
| ethereum-rpc.publicnode.com, ethereum-rpc.polkachu.com | Ethereum settlement and verification | evm.mjs |
| rpc.mainnet.arc.io, arc.drpc.org | Arc settlement and verification | evm.mjs |

Secure WebSockets support user-selected Electrum servers and Nostr relays. Plain WebSockets are limited to localhost and 127.0.0.1. These transports do not grant page access or load scripts. For a known confirmed XBT lock, a temporarily unavailable script index can be checked against the default Paperclip Electrum bridge. That check sends the lock script hash and requires an exact matching tip, history and unspent output. Custom server selections disable this fallback. For a timed-out Bitcoin fee estimate the wallet can use a BlockCypher estimate at the verified tip. Remote services see network addresses. Blockchain providers can see scripts, addresses and transaction queries. Relay operators can see message metadata and counterparties receive the trade details. Closing the popup does not stop monitoring.

## Firefox consent

- Financial and payment information covers addresses, wallet queries, transfers and swap terms.
- Personal communications covers swap messages exchanged with counterparties.
- Website content covers selected offer and form information used in outbound swap and external wallet requests. No unrelated browsing history is needed.

Wallet passwords and recovery words are processed locally. Keep the browser running and the wallet unlocked for an approved swap. Recovery words alone cannot restore an active swap.

## Public Electrum routing

The BTC and XBT defaults route through the existing Paperclip bridge. BTC tries Stack Wallet, ACINQ and BlueWallet in order. XBT tries Paperclip, Lazarus and Kilombino. A backup may receive the same queries after an unavailable read. During independent lock checks, the operator whose explorer already answered is excluded. Custom wallet queries stay on the chosen endpoint. No additional browser permission is required.

## Monero runtime

The worker loads the pinned monero-ts release as a locally bundled classic script. Its Emscripten callbacks use the worker global. The bundler adapts module resolution for unavailable Node APIs without source replacements. No remote script or JavaScript string evaluation permission is added. The worker has no DOM. CSP allows local WebAssembly compilation. Build with the locked dependencies in tools/monero and see the [upstream release](https://www.npmjs.com/package/monero-ts/v/0.11.23).
