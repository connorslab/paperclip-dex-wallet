# XMR setup for the Windows helper

XMR swaps use a managed wallet and a local BasicSwap proof library. The optional
`xmr-prerequisites-recipe-v1.tar.gz` contains verification and installation
tools, provenance and license references only. Runtime binaries are excluded
pending redistribution review. The exact compiled proof module must be
obtained independently. If a trusted matching build is unavailable or any
check fails, leave new XMR bids disabled.

## Managed wallet and swaps

1. Follow the Windows helper installation instructions in [README.md](README.md).
   Keep the extracted helper on a local drive accessible to WSL. Use the same
   Windows account and Python 3.11 or later for checks and native messaging.
   Windows user data protection (DPAPI) must be available.
2. Configure a trusted x86-64 WSL2 distribution with a dedicated, non-root default
   user, a writable Linux home directory, a current CA certificate bundle,
   `/usr/bin/python3` (CPython 3.12 for these pinned modules), GNU `/usr/bin/timeout`, procfs,
   `/dev/urandom` and a writable memory-backed `/dev/shm`. The worker uses
   isolated Python with site packages disabled. It needs access to its own
   process descriptors and the local TCP listener table.
3. Verify the recipe archive against a trusted checksum and follow its
   `README.md` and `PROVENANCE.md`. From the extracted recipe directory,
   run `/usr/bin/python3 -IBS install.py check ./inputs` as an ordinary user.
   Only after that succeeds, use `sudo /usr/bin/python3 -IBS install.py install ./inputs`
   for a new installation. The installer refuses to overwrite an existing
   destination. Keep the installation root-owned, free of symlinks and
   read-only to other users. Never edit a pin to pass a check.
4. Set the Windows user environment variable `PAPERCLIP_XMR_WSL_DISTRO` to
   the installed distribution name. Use letters, digits, dots, underscores
   and hyphens, beginning with a letter or digit. Fully exit and reopen
   the browser and PowerShell so both inherit the setting.
5. In the extracted helper directory, run the offline check with the same
   interpreter that runs the host.

```powershell
py -3 -IBS xmr_support.py --check
```

Exit code 0 means the local dependency check passed. Code 1 means a required
check failed. The probe exercises DPAPI with synthetic data, starts an isolated
WSL checker, checks the local environment and wallet executable hash, and loads
the pinned proof module to verify its version, functions and proof size.
It does not start a wallet, contact a daemon, generate a proof or verify funds.
The 25-second timeout includes WSL startup.

| Component | Required installation and SHA-256 |
| --- | --- |
| Monero wallet RPC 0.18.5.4 | Executable at `/opt/paperclip-xmr/monero-wallet-rpc` with file digest `06f36de37bda72ff377c11700ba622fef435d27510c883e9c83a27ba3c46ba1f` |
| BasicSwap coincurve 21.0.6 with DLEAG | Package at `/opt/paperclip-xmr/proofs-21.0.6/coincurve` with manifest digest `1496669353c3ea039eafd876568659577f50c4132582a0b82334fe3c648c44c1` |

The proof package must match the Linux Python ABI and include DLEAG support.
The digest covers regular files in the package directory sorted by filename.
Each manifest line contains the lowercase file SHA-256, two spaces,
`coincurve/`, the filename and a line feed. Extra files or directories,
including bytecode caches, fail the check. The expected proof length is 48,893
bytes. The helper never downloads software.

## Connection and recovery

Use the default managed XMR connection for swaps. Chain evidence requires
agreement between `us.node.monero.one` and `node.sethforprivacy.com` over HTTPS
on port 443. Each provider can observe the network address and requested
transaction IDs. Single-provider mode allows ordinary wallet synchronization
but cannot verify settlement or reconcile an uncertain relay against two nodes.
Linked wallets use a separate, independently backed-up account through
authenticated loopback wallet RPC and `PAPERCLIP_XMR_WALLET_RPC_LOGIN`.
They cannot fund managed swaps.

The owner wallet persists in the Linux user's local application data. Joint
wallets use temporary memory-backed directories. Protected scan tickets expire
after 20 minutes. Relay drafts are bound to the Windows user, swap terms and
transaction ID. Keep the original account, environment and recovery records
available until settlement completes. After an uncertain submission, reconcile
the original transaction ID and retry only the original sealed draft.

## Extension integration

Before a new deposit, require an explicit `{"ready":true}` reply to
`{"type":"wallet-readiness","pay":"BTC","get":"XMR"}` using the actual pair.
The host calls `xmr_support.readiness()` for either XMR side. Check the selected
mode and obtain fresh two-provider chain evidence separately. Preserve recovery
access if the new-bid check fails. The extension must still verify the swap
terms, permissions, fee limits and release conditions for each action.
