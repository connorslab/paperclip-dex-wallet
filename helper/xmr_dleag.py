"""Local BasicSwap cross-curve proof helper. No network or wallet files."""
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace
import sys

library = Path("/opt/paperclip-xmr/proofs-21.0.6")
pin = "1496669353c3ea039eafd876568659577f50c4132582a0b82334fe3c648c44c1"
PROOF_SIZE = 48893

def load():
    for directory in (library.parent, library, library / "coincurve"):
        if directory.is_symlink() or directory.stat().st_uid != 0 or directory.stat().st_mode & 0o022:
            raise ValueError()
    digest = sha256()
    for path in sorted((library / "coincurve").iterdir()):
        if path.is_symlink() or not path.is_file() or path.stat().st_uid != 0 or path.stat().st_mode & 0o022:
            raise ValueError()
        digest.update((sha256(path.read_bytes()).hexdigest()+"  coincurve/"+path.name+"\n").encode())
    if digest.hexdigest() != pin:
        raise ValueError()
    sys.path.insert(0, str(library))
    import coincurve
    from coincurve import dleag
    if (coincurve.__version__ != "21.0.6" or
            Path(coincurve.__file__).resolve() != library / "coincurve/__init__.py" or
            not all(callable(fn) for fn in (dleag.dleag_prove, dleag.dleag_verify,
                    coincurve.PublicKey.from_valid_secret, dleag.ffi.from_buffer,
                    dleag.lib.crypto_scalarmult_ed25519_base_noclamp)) or
            dleag.dleag_proof_len() != PROOF_SIZE):
        raise ValueError()
    return dleag


def _random_into(buf):
    # Unbuffered Linux CSPRNG read into caller-owned mutable memory.
    with open("/dev/urandom", "rb", buffering=0) as source:
        if source.readinto(buf) != len(buf):
            raise RuntimeError("Short entropy read")


def generate_proof(scalar):
    """Return only a verified public proof. Consume and wipe a supplied
    32-byte big-endian bytearray.
    """
    if type(scalar) is not bytearray:
        raise TypeError("Expected a mutable scalar")
    nonce = bytearray(32)
    little = bytearray(32)
    try:
        # The pinned prover rejects scalars below 2**16. Its common witness
        # must fit 252 bits even though the Ed25519 order is slightly larger.
        minimum = (1 << 16).to_bytes(32, "big")
        if len(scalar) != 32 or scalar[0] >= 16 or scalar < minimum:
            raise ValueError("Invalid DLEAG scalar")
        d = load()
        from coincurve import PublicKey
        _random_into(nonce)
        # The pinned wrapper only reads private_key.secret. Pass a borrowed
        # pointer instead of creating immutable Python private-key bytes.
        secret = d.ffi.from_buffer(scalar)
        adaptor = PublicKey.from_valid_secret(secret).format(compressed=True)
        little[:] = scalar
        little.reverse()
        spend = d.ffi.new("unsigned char[32]")
        if d.lib.crypto_scalarmult_ed25519_base_noclamp(spend, d.ffi.from_buffer(little)) != 0:
            raise ValueError("Invalid spend point")
        proof = d.dleag_prove(SimpleNamespace(secret=secret), nonce_bytes=d.ffi.from_buffer(nonce))
        if (len(proof) != PROOF_SIZE or proof[:33] != adaptor or
                proof[33:65] != bytes(d.ffi.buffer(spend)) or not d.dleag_verify(proof)):
            raise ValueError("Invalid generated proof")
        return proof
    finally:
        for buf in (scalar, little, nonce):
            buf[:] = bytes(len(buf))


if __name__ == "__main__":
    import os
    if os.getuid() == 0:
        sys.exit(2)
    if sys.argv[1:] == ["--prove"]:
        import resource
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        scalar = bytearray(32)
        try:
            if sys.stdin.buffer.readinto(scalar) != 32 or sys.stdin.buffer.read(1):
                sys.exit(2)
            sys.stdout.buffer.write(generate_proof(scalar))
        finally:
            scalar[:] = bytes(32)
        sys.exit(0)
    if len(sys.argv) != 1:
        sys.exit(2)
    proof = sys.stdin.buffer.read(PROOF_SIZE + 1)
    if len(proof) != PROOF_SIZE or not load().dleag_verify(proof):
        sys.exit(1)
    print(sha256(proof).hexdigest())
