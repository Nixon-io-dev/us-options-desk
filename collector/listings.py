"""Nasdaq Options Market directory. No prices or broker permissions implied."""
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from urllib.request import urlopen
import gzip
import tempfile

URL = "https://www.nasdaqtrader.com/dynamic/SymDir/options.txt"


def download(target, symbols):
    roots = {s.encode() for s in symbols}
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        path = Path(tmp) / "nasdaq.txt"
        with urlopen(URL, timeout=150) as response, path.open("wb") as output:
            stream = (
                gzip.GzipFile(fileobj=response)
                if response.headers.get("Content-Encoding") == "gzip"
                else response
            )
            for line in stream:
                if (
                    line.startswith((b"Root Symbol|", b"File Creation Time:"))
                    or line.partition(b"|")[0] in roots
                ):
                    output.write(line)
        read(path, symbols)
        path.replace(target)


def read(path, symbols):
    active = {s: set() for s in symbols}
    created = None
    with path.open(encoding="ascii") as fp:
        if not fp.readline().startswith(
            "Root Symbol|Options Closing Type|Options Type|Expiration Date|Explicit Strike Price|Underlying Symbol|"
        ):
            raise ValueError("invalid Nasdaq header")
        for line in fp:
            if line.startswith("File Creation Time:"):
                created = datetime.strptime(line.split("|")[0], "File Creation Time: %m%d%Y%H:%M")
                break
            root, _, kind, expiry, strike, underlying, _, pending = line.rstrip().split("|")
            if root not in active or underlying != root or pending == "Y":
                continue
            if pending != "N" or kind not in ("C", "P"):
                raise ValueError("unknown contract type or pending flag")
            active[root].add(
                (
                    datetime.strptime(expiry, "%m/%d/%Y").date(),
                    "Call" if kind == "C" else "Put",
                    Decimal(strike),
                )
            )
    if not created:
        raise ValueError("incomplete Nasdaq directory")
    return created, active
