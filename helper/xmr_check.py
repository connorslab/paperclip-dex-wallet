"""Offline Linux prerequisite check, launched by xmr_support.readiness()."""
import os
from pathlib import Path
import sys


def check():
    import fcntl
    import resource
    import ssl
    import monero_wallet
    import xmr_dleag
    import xmr_runtime
    import xmr_wallet
    from xmr_chain import require

    require(sys.platform == "linux" and sys.version_info >= (3, 11))
    require(sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode)
    require(os.getuid() != 0 and os.geteuid() == os.getuid())
    require(os.access("/proc/net/tcp", os.R_OK) and os.access("/proc/self/fd", os.R_OK))
    require(os.access("/dev/shm", os.W_OK | os.X_OK) and os.access("/dev/urandom", os.R_OK))
    require(os.access(Path.home(), os.W_OK | os.X_OK))
    require(ssl.create_default_context().cert_store_stats()["x509_ca"] > 0)
    require(all(callable(fn) for fn in (fcntl.flock, resource.setrlimit,
                monero_wallet.linked, monero_wallet.MoneroWallet.request,
                xmr_wallet.find_lock, xmr_wallet.prepare_lock, xmr_wallet.prepare_sweep,
                xmr_wallet.relay, xmr_wallet.open_joint)))
    xmr_runtime.check_binary()
    xmr_dleag.load()


if __name__ == "__main__":
    def offline(event, args):
        if event.startswith("socket.") or event == "subprocess.Popen":
            raise RuntimeError("Offline checks only")

    sys.addaudithook(offline)
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        check()
    except Exception:
        sys.exit(1)
    print("xmr-dependencies-v1-ok")
