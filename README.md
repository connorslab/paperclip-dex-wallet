# Paperclip DEX Wallet · Browser beta 0.8.89

**For testing in a fresh, empty browser profile only. This build can sign and broadcast on mainnet. Do not import an existing wallet, deposit funds or use it to manage an active swap.** The invite-only [Paperclip DEX](https://dex.paperclip-xbt.xyz/) uses BasicSwap-compatible orders advertised over Nostr.

**Monero runs inside both browser extensions.** Each ZIP includes the Monero WebAssembly wallet for address generation, scanning, signing, settlement and recovery. No additional binaries, desktop software or local nodes are required. ETH and Arc use an external EVM wallet for funding and payouts.

[Official wallet page](https://paperclip-xbt.xyz/dex-wallet/) · [Privacy](https://paperclip-xbt.xyz/dex-wallet/privacy/) · [Support](https://paperclip-xbt.xyz/dex-wallet/support/) · [Permissions and data](PERMISSIONS.md)

Desktop browsers only. Private browsing is disabled. **Paperclip charges 2% on the asset you pay.** For BTC, XBT, LTC and XMR, it is collected when funds lock and is nonrefundable. For ETH and Arc USDC, it is collected after success. Network fees are separate.

## Connecting to the exchange

Open [Paperclip DEX](https://dex.paperclip-xbt.xyz/) and enter your invite code on the login page. Choose **Wallets** on the exchange to check the connection. If you’re still using 0.8.40, open the [compatible exchange](https://dex.paperclip-xbt.xyz/dex/index.html) after signing in. Wait for any active swap to finish before updating.

Before placing a bid, open **Connections > Check swap setup**, choose a pair and select **Check setup**. Save any server changes first. This checks connectivity and backup storage without requiring a deposit. The wallet checks funds and fees separately during review.

### Using Max

Unlock the extension and reload the DEX after updating. Select **Max** in Smart Buy or Single to estimate what you can spend. Max updates when you change either coin, reverse the pair, switch modes or apply pricing and offer settings. The DEX tab sees each estimate, including the new coin’s amount when you change the pay coin. Max never places a bid or requests a payment.

Type, paste or clear an amount, or choose **Set target**, to stop automatic updates. A manual amount stays in place when you change the receive coin. Changing the pay coin clears a manual amount.

BTC, XBT and LTC use mature outputs with six confirmations. Sync XMR first. For ETH or native USDC on Arc, connect the paying wallet on the correct network. Max leaves room for estimated network fees. The entered budget already includes the coordination fee. Actual costs depend on gas prices, the offers selected and how your inputs can be split. Review the final amounts in the wallet.

### Smart Buy with an external wallet

For a single offer paid in ETH or Arc USDC, select **Fund & approve swap** in the extension. Check the network, settlement address and amount in your connected wallet before confirming. Only the remaining deposit is requested. If you already submitted a transfer, wait for confirmation and avoid sending it again.

When you pay with Monero to receive ETH or Arc USDC, your external wallet covers claim gas. Choose **Fund gas & approve swap** if the settlement account needs gas. Split gas deposits and split ETH or Arc USDC payments require a wallet that supports atomic batches on the selected network. MetaMask may ask you to upgrade the account before the first batch. Review every destination and the total in your wallet. If your wallet or network does not support batches, choose Single.

Each offer settles independently. A completed offer pays its coordination fee even if another offer refunds. Leave the browser running during settlement. If a payment looks pending, check the existing swap before taking any further action.

### Expired Monero bids

For swaps between Monero and ETH or USDC on Arc, the unlocked wallet checks the settlement account after a bid expires. Once it verifies a zero balance with no pending deposit, the reminder clears and the bid appears under **Swaps > Finished**. You can still open it and select **Check balance again**. A late deposit or an unsuccessful recheck brings the reminder back.

## Moving between installations

For disposable beta wallets, wait for every swap, deposit, withdrawal and refund to finish. Lock the wallet, choose **Transfer wallets**, and save the encrypted file and transfer code separately. Keep the original installation, each recovery phrase and separate swap backups. Never share the file, code or passwords.

In a fresh profile choose **Import wallet transfer**. Check the wallet names and swap counts and enter the original wallet passwords. Compare each receiving address and history with the original. Check Connections before unlocking, configure any private servers again and sync Monero. Imported history is read-only. Approvals do not transfer. Use only one copy for signing.

If a transfer is interrupted, reopen the same file in the destination if it is still empty. Stop if the addresses or counts differ. Do not uninstall the original. Store migration and signed updates are still awaiting testing.

## Setup

Download the browser ZIP and SHA256SUMS from the [0.8.89 release](https://github.com/connorslab/paperclip-dex-wallet/releases/tag/v0.8.89). Compare the SHA-256 digest for your file before loading it.

- **Chromium-based desktop browsers** · Extract paperclip-dex-wallet-chromium.zip to a permanent folder. Open the browser's Extensions manager, enable developer mode, select Load unpacked and choose the folder containing manifest.json. Use a new profile. The Chromium extension ID matches the older desktop build.
- **Firefox desktop** · In a new test profile, open about:debugging, choose This Firefox, then Load Temporary Add-on and select paperclip-dex-wallet-firefox.zip. This build is unsigned. [Mozilla signing](https://extensionworkshop.com/documentation/publish/signing-and-distribution-overview/) is required for normal installation. Temporary installations can disappear on restart.

Use the wallet name beside **Mainnet** to switch wallets. Unlock to create another wallet, restore a separate phrase or rename the current wallet. Each wallet keeps its own seed, password, balances and swap history. Names are local labels visible while locked. Network settings are shared. Switching locks the previous wallet. Finish active swaps or scans before switching. Back up each phrase separately.

Use **Tools → Change password** while the wallet is unlocked. Enter the current password and the new one twice. The extension verifies the replacement, locks the wallet and keeps the same addresses and swap records. Finish any active swap or Monero scan first. Other browser profiles keep their own passwords.

The dashboard reuses confirmed balances and prices for up to one minute within an unlocked session. **Refresh** checks the BTC, XBT and LTC balances. Pending deposits and immature rewards on those chains refresh every 30 seconds while open.

**Sync XMR** checks Monero directly. With **Auto-sync Monero** enabled, the wallet checks every two minutes while unlocked. If the node, block height, block hash and saved wallet are unchanged, it can reuse a scan less than five minutes old while checking pending transactions again. A manual sync, a send or a swap still runs its own checks.

Create a disposable wallet inside the extension. Choose **Create wallet** or **Restore wallet** to open a dedicated extension tab. Give the wallet a nickname if you like. Once the words appear, setup is encrypted on this device. Reopen the wallet and choose Resume setup to continue with the same words and password. New wallets default to 12 words. You can select 24 before saving. Write down the whole phrase in order and retype it to activate the wallet. Suggestions use the built-in English BIP39 list and stay on your device. Typed words are visible by default. Choose **Hide typed words** for privacy or wait 30 seconds without typing. Space confirms short words that can also start a longer word. To restore a previous wallet, select its original word count and enter every word. Existing 24-word wallets and unfinished setups keep their original phrase. Choose a unique wallet password of at least 12 characters. Leading and trailing spaces do not count toward the minimum. Keep the recovery words private. Never type them on the website. Open Connections → Check swap setup for a read-only check. Offer review and a successful setup check do not establish that a funded swap will settle.

## Smart Buy

**Prefer responsive makers** is on by default in Smart Buy settings. At review, an unanswered bid can put that offer on cooldown for one hour. Two misses from the same verified signing key in seven days put its offers last for 24 hours. Three or more skip them for 72 hours. A completed swap with that key clears its history. New signing keys start fresh. Choose **Include skipped offers** for a one-time override or use Single. Your price limit still applies.

Only bids acknowledged promptly by multiple relays and monitored through expiry qualify. Incomplete relay reads, interrupted monitoring and uncertain delivery do not count. This is a local preference, not proof a maker ignored a bid. Each wallet keeps up to 128 observations encrypted on this device. They age out of scoring after seven days and are excluded from swap backups. When you click Review, the unlocked extension returns only matching positions in the current offer list to the DEX tab. It does not publish ratings or share your bid records.

Review the combined amount, fees and individual offers in the wallet. One approval covers the listed bids within the displayed limits. Each maker can accept or decline independently. A split order can fill only in part.

When buying Monero with XBT, BTC or LTC, each offer needs separate confirmed inputs. If the original split doesn't fit, the wallet checks the same signed offers for a different split or a single fill within your budget. Check the revised amounts before choosing **Approve adjusted buy**. Closing the review sends no bid.

When paying ETH or Arc USDC for BTC, LTC or XBT, or paying BTC, XBT or LTC for Monero, choose at least eight hours. For BTC or XBT to another Bitcoin-style coin, allow at least six hours.

Keep the browser open and wallet unlocked. Follow each bid in **Swaps**. If a bid is delayed, check its saved status before starting another order. Each funded swap has its own deadlines and recovery steps.

## Wallet display

The wallet follows your system theme until you choose light or dark mode in the header. The eye beside the confirmed balance hides or shows balances. Both preferences stay on this installation. Balances are visible by default. Always check the amounts shown during transfers and swaps, even when balances are hidden.

## Sending funds

Enter a recipient and amount or choose **Send max**. BTC, XBT and LTC transfers can combine spendable outputs across wallet addresses. Outputs need six confirmations and any mining reward must have matured. Frozen and reserved outputs stay out of the transfer. When sending from a selected UTXO, Send max applies only to that output. Combining outputs can reveal that addresses belong to the same wallet.

**Network fee** defaults to Automatic. For BTC and XBT, choose Custom rate to enter sat/vB. For LTC, enter litoshi/vB. The wallet accepts 1–100 with up to three decimal places, subject to the network minimum and the wallet’s total fee limit. Review the fee and any small change added to it before signing. The final screen shows the signed transaction’s size and effective rate. For built-in XMR, choose a fee priority and check the exact fee before broadcast. These controls apply to withdrawals only.

Send max deducts the network fee before displaying the recipient amount for approval. The built-in Monero wallet sweeps unlocked XMR when it fits in one transaction. Check the recipient, fee and total before broadcasting.

## Connections and privacy

**Public with fallback** is automatic for existing public connections. In **Connections**, select **Test** to see which server answered and its block height.

| Coin | First choice | First backup | Second backup |
| --- | --- | --- | --- |
| XBT | Paperclip | Lazarus | Kilombino |
| BTC | Stack Wallet | ACINQ | BlueWallet |

If a public server is unavailable, the wallet retries the whole read with the next server. An invalid proof stops the check. Once a signed transaction has been submitted, this fallback never sends it again. **Custom Electrum** keeps wallet queries on the server you chose.

All six public routes share Paperclip’s secure WebSocket bridge. The bridge verifies each upstream’s TLS certificate. Paperclip can see your IP and script hashes in transit. Request logging is disabled on this route. Each upstream used sees the bridge IP and the queries it receives. An outage of the bridge itself can still interrupt wallet access.

### Connect your own Electrum server

For **BTC, XBT or LTC**, use a synced Electrum server for that coin. The extension needs a WebSocket listener. Browsers cannot open standard Electrum TCP or TLS sockets (usually 50001 and 50002). Servers on another machine, including your LAN, require WSS and a browser-trusted certificate.

| What your server offers | What to do |
| --- | --- |
| Fulcrum on this computer | Enable its plain WebSocket listener on loopback only. Enter `ws://127.0.0.1:50003` or `ws://localhost:50003` with your actual WebSocket port. No certificate is needed. Keep the listener private and restrict browser origins where supported. |
| WSS enabled on Fulcrum or ElectrumX | Connect directly using the configured WSS port, for example `wss://node.example:50004`. |
| Only a standard TCP or SSL/TLS port, common with electrs | Run the [Paperclip Electrum Adapter](https://github.com/connorslab/paperclip-electrum-adapter#quick-start) on your node. Use its built-in WSS listener or a private HTTPS proxy. Use its URL, for example `wss://node.example/electrum/btc`. |
| Only a node RPC port | Set up an Electrum server for that chain first. The adapter needs an Electrum server to connect to. |

1. Open **Connections** in the extension. Find your coin and select **Custom Electrum**.
2. Enter your server’s WebSocket URL. Replace the example hostname and port or path with your own. The adapter paths end in `/btc`, `/xbt` or `/ltc`. Keep passwords and API keys out of the URL.
3. Choose **Test**. Check that the block height matches your synced node, then choose **Save connections**.

**For XBT**, use a Bitcoin Blake2b server that provides extended block headers. A regular BTC server cannot serve XBT. See the [server compatibility table](server/README.md#compatibility) for specific builds and test coverage.

**If Test fails**, check that the port actually serves WebSockets. Adding `ws://` or `wss://` to a regular Electrum address won’t convert it. The shorthand `host:port:s` also expects WSS at the root path. For a private node, connect to your home network or VPN first.

Use **Check swap setup** to test a pair without funding it. The checklist shows saved servers, local backup storage and the verification services for that pair. A skipped check needs a retry after fixing the earlier failure. No bid or payment is sent.

Custom wallet queries go directly to your endpoint. If it fails, the wallet won’t switch to a public server for the scan or retry a broadcast elsewhere. Swap checks still use independent public sources.

The swap confirmation counter tries your selected Electrum server first for BTC, XBT and custom LTC connections. It checks the transaction ID, output and inclusion proof against verified headers. If the server is unavailable or hasn’t indexed the transaction yet, the wallet can look up the public transaction ID on an explorer. Invalid proofs stop the check. LTC uses public services by default. The counter never authorizes a payment or replaces the separate settlement checks.

### Network services

| Activity | Network services |
| --- | --- |
| BTC default wallet queries | dex.paperclip-xbt.xyz to bitcoin.stackwallet.com, electrum.acinq.co or electrum2.bluewallet.io |
| XBT default wallet queries | dex.paperclip-xbt.xyz to pool.paperclip-xbt.xyz, electrum.lazarus-xbt.xyz or fulcrum.kilombino.com |
| LTC default wallet queries | litecoinspace.org, with fallback to ltc.electrum1.cipig.net or ltc.electrum2.cipig.net |
| Independent swap checks, including with custom servers | mempool.space, mempool.lazarus-xbt.xyz, mempool.emzy.de, mempool.kilombino.com and api.blockcypher.com |
| Monero | us.node.monero.one and node.sethforprivacy.com. If a witness is unavailable, the two-source check can restart using xmr.marritt.ca as a replacement. Choose Public RPC with fallback for swaps. |
| Ethereum and Arc | ethereum-rpc.publicnode.com, ethereum-rpc.polkachu.com, rpc.mainnet.arc.io and arc.drpc.org |
| Prices | xbt.live and api.coingecko.com |
| Nostr | relay.primal.net, nos.lol and relay.damus.io |

If LitecoinSpace falls behind or becomes unavailable, default Litecoin reads can send script hashes and transaction IDs to CIPIG over secure WebSockets. Custom wallet servers stay selected. Independent swap checks still use public services. If BlockCypher is unavailable, litecoinblockexplorer.net can receive transaction IDs and the joint lock address for refund scans. It also supplies raw blocks by hash when using CIPIG. The wallet never automatically repeats a broadcast on a different server.

If the maker refunds before you fund, unlock the wallet and leave the browser open. The wallet checks the agreed refund and moves the swap to **Finished** with **Maker refunded**. Expand **Transactions** to see both transaction IDs. A paid or possibly submitted lock still needs recovery checks.

For BTC, XBT and LTC, the wallet requires six confirmations and verifies the refund against the original lock. If Electrum history is unavailable, the wallet can look up the refund transaction ID through the public explorers. These services can associate the request with your IP address. Ethereum and Arc refunds require finalized escrow evidence.

BTC confirmation counts use the transaction and its inclusion proof against verified block headers. The count can appear while the wallet is still checking whether the output is spendable. Settlement requires two sources to agree. If Emzy is rate-limited or temporarily unavailable, the wallet can check the public BTC transaction ID and chain tip with BlockCypher. Conflicting results stop settlement until a fresh check succeeds.

For BTC and LTC early refunds the wallet checks blocks from a pre-bid checkpoint. It queries the joint output script hash on mempool.space for BTC or LitecoinSpace for LTC and the address on BlockCypher. The Litecoin fallbacks above also apply here. These services can link the request to your IP. Missing data, inconsistent tips or any matching activity stop the early refund. Keep the browser open and the wallet unlocked through settlement. An outage or insufficient gas can prevent recovery before the cutoff. After the first deadline the maker can claim even without funding their side. Missing the early refund can cost you the payment.

For XBT funding, the wallet checks the selected output against verified headers, the transaction inclusion proof, a current unspent-output list and two spend reports. It rechecks inputs before signing. Finding swap locks and checking refunds can still require scanning blocks.

Public services can associate requests with IP addresses, script hashes, transaction IDs and timing. Relay operators can see encrypted message metadata. The private Electrum selection controls wallet queries for that coin. Swap verification, price feeds and other assets still use their own services.

## Monero and recovery

The managed wallet uses the same Paperclip derivation from your full recovery phrase and locally bundled WebAssembly. It scans from block 3,827,800 and uses a rolling subaddress lookahead of 100. The encrypted scan cache stays in the browser profile. Monero sync shows blocks scanned for the current pass. Remaining time is estimated from observed progress. Finding more used subaddresses can start another pass. Monero swap settlement uses locally generated BasicSwap proofs, two agreeing daemon observations and an encrypted transaction draft for recovery.

Keep the browser open and the wallet unlocked during monitoring. Browser shutdown and operating system sleep can interrupt background work. The latest ten verified encrypted recovery copies per backup group are stored in this profile. Export recovery data independently before clearing browser data or uninstalling. Imported swap backups are view-only. Losing this browser profile during a swap can prevent claims and refunds even with the seed and an exported backup. Missing a recovery deadline can result in loss of funds. Old operating-system-protected drafts cannot be resumed by this build.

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

After changing wallet modules, install the locked dependencies with `npm ci --ignore-scripts --no-audit --no-fund` in `tools/monero`. From the repository root, run `node tools/build-workers.cjs` before packaging. Commit both generated background bundles with their sources. CI rebuilds them and checks for differences.

The extension directory contains the Chromium-based build. With Python 3.11 or newer, run python package.py from the repository root to package both artifacts. This is only a maintainer packaging step. The extension runs without Python. To rebuild the bundled Monero library from its locked dependencies, run `npm ci --ignore-scripts --no-audit --no-fund` in `tools/monero`, then run `node tools/monero/build.cjs` from the repository root. This step runs during the browser checks and must reproduce the checked-in library. The Firefox conversion changes extension APIs, the background entry point and the website bridge. Both bundles include license notices.
