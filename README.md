# Paperclip DEX Wallet · Browser beta 0.8.42

**For testing in a fresh, empty browser profile only. This build can sign and broadcast on mainnet. Do not import an existing wallet, deposit funds or use it to manage an active swap.** The invite-only [Paperclip DEX](https://dex.paperclip-xbt.xyz/) uses BasicSwap-compatible orders advertised over Nostr.

**Monero runs inside both browser extensions.** Each ZIP includes the Monero WebAssembly wallet for address generation, scanning, signing, settlement and recovery. No additional binaries, desktop software or local nodes are required. ETH and Arc use an external EVM wallet for funding and payouts.

## Connecting to the exchange

Open [Paperclip DEX](https://dex.paperclip-xbt.xyz/) and enter your invite code on the login page. Choose **Wallets** on the exchange to check the connection. If you’re still using 0.8.40, open the [compatible exchange](https://dex.paperclip-xbt.xyz/dex/index.html) after signing in. Wait for any active swap to finish before updating.

## Setup

Download the browser ZIP and SHA256SUMS from the [0.8.42 release](https://github.com/connorslab/paperclip-dex-wallet/releases/tag/v0.8.42). Compare the SHA-256 digest for your file before loading it.

- **Chromium-based desktop browsers** · Extract paperclip-dex-wallet-chromium.zip to a permanent folder. Open the browser's Extensions manager, enable developer mode, select Load unpacked and choose the folder containing manifest.json. Use a new profile. The Chromium extension ID matches the older desktop build.
- **Firefox desktop** · In a new test profile, open about:debugging, choose This Firefox, then Load Temporary Add-on and select paperclip-dex-wallet-firefox.zip. This build is unsigned. [Mozilla signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/) is required for normal installation. Temporary installations can disappear on restart.

Create a disposable wallet inside the extension. Choose a unique wallet password of at least 12 characters. Leading and trailing spaces do not count toward the minimum. Keep the recovery words private. Never type them on the website. Open Connections → Check swap setup for a read-only check. Offer review and a successful setup check do not establish that a funded swap will settle.

## Sending funds

Enter a recipient and amount or choose **Send max**. BTC, XBT and LTC transfers can combine spendable outputs across wallet addresses. Outputs need six confirmations and any mining reward must have matured. Frozen and reserved outputs stay out of the transfer. When sending from a selected UTXO, Send max applies only to that output. Combining outputs can reveal that addresses belong to the same wallet.

Send max deducts the network fee before displaying the recipient amount for approval. The built-in Monero wallet sweeps unlocked XMR when it fits in one transaction. Check the recipient, fee and total before broadcasting.

## Connections and privacy

The public defaults use HTTPS. BTC starts with mempool.space. If a read times out or the service is unavailable or rate-limited, the wallet can repeat the check on mempool.emzy.de. Both providers may see your script hashes and IP. Custom servers stay pinned. The wallet never retries a broadcast automatically on another server. The extension checks block data locally and uses additional sources during settlement. Read the services below before enabling automatic refresh.

| Activity | Network services |
| --- | --- |
| BTC, XBT and LTC default wallet queries | mempool.space, mempool.guide and litecoinspace.org respectively |
| Additional settlement checks | mempool.emzy.de, mempool.kilombino.com and api.blockcypher.com |
| Monero | us.node.monero.one and node.sethforprivacy.com. If a witness is unavailable, the two-source check can restart using xmr.marritt.ca as a replacement. Choose Public RPC with fallback for swaps. |
| Ethereum and Arc | ethereum-rpc.publicnode.com, ethereum-rpc.polkachu.com, rpc.mainnet.arc.io and arc.drpc.org |
| Prices | xbt.live and api.coingecko.com |
| Nostr | relay.primal.net, nos.lol and relay.damus.io |

Public services can associate requests with IP addresses, script hashes, transaction IDs and timing. Relay operators can see encrypted message metadata. A custom Electrum endpoint must support secure WebSocket connections on the chosen host and port using the existing host:port:s field. Raw TCP/TLS servers, cookie-authenticated node RPC and the separately linked Monero wallet RPC option do not work in this build. Custom connection failures do not silently select a public default.

## Monero and recovery

The managed wallet uses the same 24-word Paperclip derivation and locally bundled WebAssembly. It scans from block 3,827,800 and uses a rolling subaddress lookahead of 100. The encrypted scan cache stays in the browser profile. Monero swap settlement uses locally generated BasicSwap proofs, two agreeing daemon observations and an encrypted transaction draft for recovery.

Keep the browser open and the wallet unlocked during monitoring. Browser shutdown and operating system sleep can interrupt background work. The latest ten verified encrypted recovery copies per backup group are stored in this profile. Export recovery data independently before clearing browser data or uninstalling. The seed alone does not reproduce an active swap journal. Old operating-system-protected drafts cannot be resumed by this build.

## Markets

The 14 markets work in either direction in the offline tests. XBT, BTC and LTC pair with each other and with ETH, Arc USDC and XMR. Monero also pairs with ETH and Arc USDC. There is no direct ETH to Arc USDC market.

## Test scope

Wallet creation, restore, address rotation, background Monero scans and connection to the invite-only DEX were tested in disposable profiles. Monero send, subaddress receive, funding, lock detection and sweep were exercised on an isolated regression chain using the browser wallet engine. The test changed network configuration for the isolated chain. It did not execute a funded cross-chain mainnet swap. Provider outages, throttling or disagreement can block settlement, including Litecoin checks. Independent review remains outstanding.

### Reproduce the offline checks

The [browser workflow](https://github.com/connorslab/paperclip-dex-wallet/actions/workflows/browsers.yml?query=branch%3Amain) tests disposable profiles on Windows, macOS and Ubuntu. The browser checks cover all 28 payment directions at minimum, partial and full sizes. They also exercise the packaged screens, vault restore, Monero signing and view-only wallets, subaddress derivation, encrypted cache restore and BasicSwap proofs. Firefox first installs the original ZIP, then uses a temporary copy with a test launcher. No test scripts ship in the ZIPs.

With Node 24, Python 3.12 and Firefox installed, use an isolated Python environment and run these commands from the checkout.

```sh
python -m pip install playwright==1.56.0 selenium==4.36.0
python -m playwright install chromium
python package.py
python tests/browsers.py chromium
python tests/browsers.py firefox
node --test tests/operator-compat.test.mjs
```

The operator tests use synthetic peers for both directions of XMR swaps with XBT, BTC, LTC, ETH and Arc USDC. They cover recovery after a restart, an expired bid, duplicate receipts and a lost relay response. They do not establish interoperability with a live counterparty.

## Packaging

The extension directory contains the Chromium-based build. With Python 3.11 or newer, run python package.py from the repository root to package both artifacts. This is only a maintainer packaging step. The extension runs without Python. To rebuild the bundled Monero library from its locked dependencies, run `npm ci --ignore-scripts --no-audit --no-fund` in `tools/monero`, then run `node tools/monero/build.cjs` from the repository root. This step runs during the browser checks and must reproduce the checked-in library. The Firefox conversion changes extension APIs, the background entry point and the website bridge. Both bundles include license notices.
