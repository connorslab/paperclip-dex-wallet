# Use your own Electrum server

In the wallet, open **Connections** and select **Custom Electrum** for the coin. Enter your secure WebSocket URL, choose **Test** and confirm the block height. Choose **Save connections**. Repeat for each coin. Paths are case sensitive. A saved `host:port:s` value still means a secure WebSocket at the root path.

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

- BTC requests 1.4 to use the widely supported scripthash API. Private XBT connections negotiate 1.4 through 1.8. The public XBT server uses 1.8. Both packed hex and individual header lists are checked. The wallet verifies genesis, the fork block at 961640, header sizes, proof of work, a pinned checkpoint and subsequent chain links, timestamps and difficulty. Sharing Bitcoin’s genesis is insufficient.
- **Test** also checks history, unspent outputs and a fee rate with a random script hash. It sends no wallet scripts or transactions. A pass does not guarantee that the server retains every historical transaction.
- Address use needs get_history. Balances and input selection use listunspent. Recent rewards and spends need Merkle proofs. Signing requires the original transaction and appropriate maturity. A pruned or incomplete index can pass the connection test but fail these later reads. The wallet stops when proof data is missing.
- A signed transaction goes to the chosen server using blockchain.transaction.broadcast. The connection layer does not retry an uncertain submission on another provider. Broadcast failure was simulated. No funds moved in the compatibility tests.
- The default and private paths were checked using disposable browser profiles and public test outputs. A standard TCP listener was exercised through a loopback fixture with live upstream data. The WebSocket list format was fixture-tested separately. No changes to wallet keys, fee recipients or swap verification policy are required.

## TCP-only nodes

Run the optional adapter **on your own node**. The extension works without software on your desktop. This example assumes a local, plaintext Bitcoin Electrum listener on loopback port 50001. Substitute the actual local TCP port. For XBT, set `ELECTRUM_XBT` to a Bitcoin Blake2b listener that serves extended headers. Private XBT connections negotiate protocol 1.4 through 1.8. See the [compatibility table](#compatibility) for supported header formats. For Litecoin, use `ELECTRUM_LTC`. Leave unused variables unset.

```sh
python3.13 -m venv .venv
.venv/bin/python -m pip install aiohttp==3.14.5
ELECTRUM_BTC=127.0.0.1:50001 .venv/bin/python electrum.py
```

The adapter binds to 127.0.0.1 on port 8796. It uses plaintext TCP only for the literal upstream host 127.0.0.1. For an upstream on another host, supply its DNS name and TLS port with a trusted certificate. The upstream is fixed by your server configuration.

On the same node, configure a private HTTPS reverse proxy with a trusted certificate and WebSocket upgrades. For example, inside an existing nginx TLS server restricted to your LAN or VPN, add this location. Keep the listener private. The extension origin check alone cannot authenticate a user.

```nginx
location = /electrum/btc {
    access_log off;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    proxy_pass http://127.0.0.1:8796;
}
```

Use `wss://node.example/electrum/btc` with your own hostname. For each additional configured chain, repeat the location and change the final path component to `xbt` or `ltc`. Keep passwords, API keys and recovery words out of URLs. The adapter passes script hashes and signed transactions to Electrum, so use a server you trust.
