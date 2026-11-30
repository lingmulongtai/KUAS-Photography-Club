"""Repack generated gzip assets using the libdeflate-gzip CLI."""
import argparse
import gzip
from pathlib import Path
import subprocess
from tempfile import NamedTemporaryFile


def repack(path):
    original = path.read_bytes()
    raw = gzip.decompress(original)
    packed = subprocess.run(
        ["libdeflate-gzip", "-12", "-c"], input=raw, stdout=subprocess.PIPE, check=True
    ).stdout
    if gzip.decompress(packed) != raw:
        raise ValueError(f"Repacking changed the contents of {path}")
    if len(packed) >= len(original):
        return 0
    with NamedTemporaryFile(dir=path.parent, delete=False) as output:
        temporary = Path(output.name)
    try:
        temporary.write_bytes(packed)
        temporary.chmod(path.stat().st_mode)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)
    return len(original) - len(packed)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("files", nargs="+", type=Path)
    for file in parser.parse_args().files:
        print(f"{file}: {repack(file):,} bytes saved")
