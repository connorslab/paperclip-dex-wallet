# Paperclip DEX Wallet native helper

## Install on Windows

Use a full Windows CPython 3.11 or newer installation with SSL and a current Chrome installation. Extract the entire release to a permanent local directory where only your account and administrators can change the code. Keep `helper` separate from the browser's `extension` directory. Run these commands in PowerShell from the extracted `helper` folder.

```powershell
py -3 -IBS register.py check
py -3 -IBS register.py install
```

If the Python launcher is unavailable, use the full path to your Python executable in place of `py -3`. Use the same interpreter for both commands. The first command checks the package offline. The second creates a launcher and native messaging manifest under `%LOCALAPPDATA%\PaperclipDEX\Wallet-v1\Chrome` and registers the manifest under `HKCU\Software\Google\Chrome\NativeMessagingHosts\xyz.paperclip.dex_wallet`. It does not install the extension. The only allowed origin is `chrome-extension://ikjgiainfchnikonhcknkffibbdnolla/`. Both the wallet and Electrum transport use this host.

Keep the helper files and Python installation in place. Before moving or replacing either, run `py -3 -IBS register.py remove` from the original directory. Removal preserves backups and node settings. Registration refuses to overwrite an existing host. The install and remove commands do not need administrator privileges.

## Dependencies and checks

- Keep all shipped Python modules together with `websockets-15.0.1-py3-none-any.whl`, `WEBSOCKETS-LICENSE` and `BASICSWAP-LICENSE`. The helper checks the bundled pure Python wheel's SHA-256 and imports it directly. No pip install is needed.
- BTC and XBT swap evidence requires synchronized full nodes. Follow [witness.md](witness.md) for `BTC.json` and `XBT.json` under `%LOCALAPPDATA%\PaperclipDEX\Wallet-v1\rpc`. Local balance queries can also use `LTC.json` with the same port and absolute cookie path fields. Litecoin swap evidence uses the built-in Electrum servers.
- Managed XMR and cross-curve proofs require a separately configured WSL2 distribution with pinned wallet and proof software. Follow [xmr-setup.md](xmr-setup.md). A separately linked wallet uses local digest-authenticated wallet RPC and the `PAPERCLIP_XMR_WALLET_RPC_LOGIN` environment variable. Keep credentials outside the package.
- The package check does not verify live connectivity or WSL configuration. Before drafting each new funded bid, the extension must send `{"type":"wallet-readiness","pay":"BTC","get":"XMR"}` with the selected tickers. Continue only on `{"ready":true}`. A missing or malformed response also blocks a new bid. Allow for a cold WSL start and node checks. Keep recovery actions available independently.

| Failure reason | What to check |
| --- | --- |
| `helper` | Package integrity, supported Python, request fields and asset codes |
| `backup` | Local backup directory permissions, storage and file access |
| `nodes` | Full-node profiles and synchronization or Litecoin witness connectivity |
| `xmr` | Windows data protection and managed XMR prerequisites |

This check does not authorize transfers, verify available funds or guarantee that relays, EVM providers or Monero daemons are online. Transaction-specific validation still applies.

## Network and storage

Nostr messages travel directly to public relays over WSS. Use the `nostr-peer` route. The helper handles encrypted events and the extension authenticates peer replies. Electrum providers see requested script hashes. Public Ethereum and Arc providers see allowed queries and any approved signed submissions. Price lookups use CoinGecko and XBT.live. These services can see your network address.

The extension encrypts swap journals before sending them to the helper. The helper verifies size and SHA-256, writes up to 16 MiB per archive and verifies the saved bytes. Find `.pcswap` files under `%LOCALAPPDATA%\PaperclipDEX\Wallet-v1\Swap Backups`. Up to ten verified automatic snapshots are retained per group. Manual backups are separate. Keep an offline archive and the corresponding recovery phrase separately. A backup on the same drive can be lost along with the computer.
