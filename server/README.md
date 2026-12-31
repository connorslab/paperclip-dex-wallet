# Use your own Electrum server

In the wallet, open **Connections** and select **Custom Electrum** for the coin. Enter your secure WebSocket URL, choose **Test** and confirm the block height. Choose **Save connections**. Repeat for each coin. Paths are case sensitive. A saved `host:port:s` value still means a secure WebSocket at the root path.

If your server only offers regular TCP or TLS, use the [Paperclip Electrum Adapter](https://github.com/connorslab/paperclip-electrum-adapter#quick-start). It includes a configuration file for BTC, XBT and LTC and supports the wallet’s connection test.

If your server offers WSS, use that listener directly. The certificate must be trusted by the browser. The wallet checks the chain and protocol before reading balances. A connection error never routes a private scan through the public bridge. Swap verification still uses independent public data. Other assets and pricing have their own settings.

## Compatibility

Electrum is also the name of a wallet. Choose an Electrum **server** listener. A wallet RPC port or Bitcoin Core RPC port speaks a different protocol. The adapter only changes transport. It cannot index blocks, add proof support to a pruned node, or make a BTC index serve XBT.

| Server | BTC | XBT | Connection and evidence |
| --- | --- | --- | --- |
| [Fulcrum](https://github.com/cculianu/Fulcrum/blob/master/doc/fulcrum-example-config.conf) | Yes | Requires a BLAKE2b build | Native WSS when enabled or adapter. Tested live with BTC Fulcrum 1.11.1 via TLS upstream. |
| [ElectrumX](https://electrumx-spesmilo.readthedocs.io/en/latest/environment.html) | Protocol 1.4 | Stock BTC index cannot serve XBT | Native WSS service or adapter. Reviewed server methods, no live ElectrumX pass. |
| [electrs](https://github.com/romanz/electrs/blob/master/src/electrum.rs) | Protocol 1.4 | Requires v2 support | TCP adapter. Reviewed upstream methods. |
| [electrs-pruned](https://github.com/paulscode/electrs-pruned/blob/main/docs/electrum-header-v2.md) | 1.4 for BTC | 1.8 for XBT | Tested live with XBT electrs 0.11.1 and 164-byte headers via TLS upstream. |
| [privkeyio Fulcrum](https://github.com/privkeyio/Fulcrum) and [Shulcrum](https://github.com/Kilombino/Shulcrum) | Use the BTC index for BTC | 1.6 and 1.7 header lists | Reviewed source and tested protocol fixtures. A live mainnet deployment of each fork has not been verified. |

For Fulcrum, enable its own **wss** listener and configure a browser-trusted certificate and key. For example, a listener on port 50004 can be entered as `wss://node.example:50004`. ElectrumX exposes WSS via its **SERVICES** setting. Check the actual service configuration. Port numbers alone do not identify the protocol. Normal TCP and TLS listeners do not handle a WebSocket upgrade. The extension does not bypass certificate checks.

### What the wallet verifies

- BTC requests 1.4 to use the widely supported scripthash API. Private XBT connections negotiate 1.4 through 1.8. The public Paperclip and Lazarus servers use 1.8. Kilombino supports full headers at 1.6. Both packed hex and individual header lists are checked. The wallet verifies genesis, the fork block at 961640, header sizes, proof of work, a pinned checkpoint and subsequent chain links, timestamps and difficulty. Sharing Bitcoin’s genesis is insufficient.
- **Test** also checks history, unspent outputs and a fee rate with a random script hash. It sends no wallet scripts or transactions. A pass does not guarantee that the server retains every historical transaction.
- Address use needs get_history. Balances and input selection use listunspent. Recent rewards and spends need Merkle proofs. Signing requires the original transaction and appropriate maturity. A pruned or incomplete index can pass the connection test but fail these later reads. The wallet stops when proof data is missing.
- A signed transaction goes to the chosen server using blockchain.transaction.broadcast. The connection layer does not retry an uncertain submission on another provider. Broadcast failure was simulated. No funds moved in the compatibility tests.
- The default and private paths were checked using disposable browser profiles and public test outputs. A standard TCP listener was exercised through a loopback fixture with live upstream data. The WebSocket list format was fixture-tested separately. No changes to wallet keys, fee recipients or swap verification policy are required.

## TCP-only nodes

Follow the [adapter setup guide](https://github.com/connorslab/paperclip-electrum-adapter#quick-start) on your node. Copy [config.example.toml](https://github.com/connorslab/paperclip-electrum-adapter/blob/main/config.example.toml) to `config.toml`, enable the coins you use and choose direct WSS or a reverse proxy. The adapter works with both browser builds.

The hosted bridge in `electrum.py` keeps the existing `ELECTRUM_BTC` and `ELECTRUM_XBT` destinations. Optional fixed routes use `ELECTRUM_BTC_ACINQ`, `ELECTRUM_BTC_BLUEWALLET`, `ELECTRUM_XBT_LAZARUS` and `ELECTRUM_XBT_KILOMBINO`. Only configured names are accepted for the matching chain. The wallet selects one upstream per connection. Custom connections do not use this routing.

Use the full URL in **Custom Electrum**. For example, a direct WSS listener on port 8796 uses `wss://node.example:8796/electrum/btc`. Replace the hostname and use `/electrum/xbt` or `/electrum/ltc` for the other chains. The older script in this directory uses environment variables and lacks the subscription method used by **Test**.
