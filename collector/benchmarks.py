"""Build adjusted-close benchmarks on the SPY trading calendar."""
import json
import math
from datetime import datetime, timezone
from urllib.request import Request, urlopen

from history import DIRECTORY, ROOT

URL = ("https://query1.finance.yahoo.com/v8/finance/chart/BOXX?"
       "period1=1667260800&period2=1765843200&interval=1d&events=div%2Csplits")


def build(download):
    import duckdb
    file = DIRECTORY / "boxx.json"
    if download and not file.exists():
        with urlopen(Request(URL, headers={"User-Agent": "Mozilla/5.0"}), timeout=60) as r:
            file.write_bytes(r.read())
    raw = json.loads(file.read_text())["chart"]["result"][0]
    if raw["meta"]["symbol"] != "BOXX":
        raise ValueError("Unexpected fund")
    dates = [datetime.fromtimestamp(t, timezone.utc).date().isoformat() for t in raw["timestamp"]]
    boxx = dict(zip(dates, raw["indicators"]["adjclose"][0]["adjclose"], strict=True))
    if len(boxx) != len(dates) or min(boxx) != "2022-12-28":
        raise ValueError("Unexpected BOXX coverage")
    prices = {}
    for symbol in ("spy", "qqq"):
        path = DIRECTORY / f"{symbol}_underlying_prices.parquet"
        prices[symbol] = dict(duckdb.read_parquet(str(path)).project("date, adjusted_close").fetchall())
    out = {}
    for day in json.loads((ROOT / "replay-spy.json").read_text()):
        date = day["date"]
        row = {s.upper(): data[date] for s, data in prices.items()}
        if date >= min(boxx):
            row["BOXX"] = boxx[date]
        if not all(v and math.isfinite(v) and v > 0 for v in row.values()):
            raise ValueError(f"Invalid benchmark {date}")
        out[date] = row
    tmp = ROOT / "benchmarks.tmp"
    tmp.write_text(json.dumps(out, separators=(",", ":")))
    tmp.replace(ROOT / "benchmarks.json")
    print("Benchmarks", len(out), "BOXX", sum("BOXX" in r for r in out.values()))
