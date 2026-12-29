"""Package the checked-in browser artifacts without any desktop runtime."""
from pathlib import Path
from zipfile import ZipFile,ZipInfo,ZIP_DEFLATED
import hashlib,subprocess,sys
from check_version import check_version
root=Path(__file__).resolve().parent
src=root/'extension'
check_version(src)
out=root/'dist'
out.mkdir(exist_ok=True)
first=out/'paperclip-dex-wallet-chromium.zip'
second=out/'paperclip-dex-wallet-firefox.zip'
with ZipFile(first,'w') as z:
    for f in sorted(src.rglob('*'), key=lambda path: tuple(part.lower() for part in path.parts)):
        if f.is_symlink():raise ValueError("Unexpected symlink")
        if not f.is_file():continue
        info=ZipInfo(f.relative_to(src).as_posix())
        info.create_system=3
        info.external_attr=0o100644<<16
        z.writestr(info,f.read_bytes(),compress_type=ZIP_DEFLATED)
subprocess.run([sys.executable,root/'build-firefox.py',second],check=True)
lines=[hashlib.sha256(p.read_bytes()).hexdigest()+'  '+p.name for p in (first,second)]
(out/'SHA256SUMS').write_text('\n'.join(lines)+'\n',encoding='ascii')
