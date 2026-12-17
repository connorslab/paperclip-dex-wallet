# Paperclip DEX Wallet

A mainnet beta for [Paperclip DEX](https://dex.paperclip-xbt.xyz/). The exchange requires an invitation. The wallet is available as a Chromium extension with a Windows desktop helper.

**This beta can move real funds.** The public package has not completed a funded settlement and recovery test or an independent audit. Use a fresh wallet. Never enter recovery words on a website or send them to support.

## Setup

1. Download the wallet ZIP and SHA256SUMS from [Releases](https://github.com/connorslab/paperclip-dex-wallet/releases/latest). In PowerShell, run `Get-FileHash .\paperclip-dex-wallet-windows.zip -Algorithm SHA256` and compare it with the release checksum. Extract the entire archive into a permanent folder under your control.
2. Install Windows Python 3.11 or newer. From the extracted folder run `py -3 -IBS helper/register.py check`, followed by `py -3 -IBS helper/register.py install`. See [desktop helper setup](helper/README.md) for installation, updates and removal.
3. In Brave or Chrome, open **Extensions → Manage extensions**, turn on **Developer mode**, choose **Load unpacked**, and select the extracted **extension** folder. Check that the ID is `ikjgiainfchnikonhcknkffibbdnolla`. Pin the wallet.
4. Open the extension. Select **Create wallet**, write down the 24 recovery words offline, retype them and set a password. Unlock the wallet. Open **Connections → Check swap setup** for your pair before depositing.
5. Open the [DEX](https://dex.paperclip-xbt.xyz/), sign in with your invite code and select **Wallets**. Select an offer, confirm its amount and choose **Check in extension**. Check prices, networks, destination and fees in the wallet. Approve only if you intend to start a real swap.

## Before depositing

- **BTC, XBT and LTC** use public Electrum by default for wallet operations. Choose custom servers under Connections. Any swap involving BTC or XBT also needs [both local full nodes](helper/witness.md) for settlement checks. Litecoin settlement uses two public Electrum witnesses.
- **Monero** needs [additional WSL2 components](helper/xmr-setup.md) for managed scans, signing and settlement. The ordinary wallet ZIP alone does not provide those binaries.
- **Ethereum and USDC on Arc** use an external EVM wallet and an extension-derived settlement account. Verify chain, amount and address in both wallets. An approved deposit can trigger automatic bidding once confirmed. Direct ETH to Arc USDC swaps are unavailable.
- Orders come from signed BasicSwap Nostr advertisements. SimpleX and Particl books are excluded. XBT is a community fork integration without formal upstream BasicSwap support. Some offers can be inspected but cannot be taken because of their protocol or lock terms.

## Settlement and recovery

Estimates include a 2% coordination fee. Network costs are additional. Approval can authorize real bids, locks, claims, fees and refunds within the displayed limits. Keep the browser open, the wallet unlocked, and required services online through settlement. Contract deadlines continue if your browser closes. After interruption, reopen and unlock the same profile and check **Swaps** before taking any further action. Never repeat an uncertain deposit.

Keep the encrypted swap backups and recovery words separately. The words alone do not restore an active swap journal. Avoid replacing the extension, removing its storage or moving the helper during a swap. Install updates only after checking all pending transactions.

## Privacy

The site uses an invitation cookie and records abuse signals. Network operators can see requests, timing and IP addresses. Electrum providers can associate script queries. Nostr messages use public relays. EVM wallet connections share the selected address with the page. Private wallet operations use the local extension and its native helper. Keep your profile, helper directory and backups private.
