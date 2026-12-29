"""Build read-only replay inputs from verified historical chain files (DuckDB)."""
import argparse
import hashlib
from datetime import datetime, timezone
from urllib.request import Request
import json
from pathlib import Path
from urllib.request import urlopen

from snapshot import ROOT

DIRECTORY = ROOT / "history"
REPO = "anahatsingh-ui/options-dataset-hist"
REV = "37f6c456fe1a4775c875673fb8ef907d5cd2fd66"


def verified(path, meta):
    if not path.exists() or path.stat().st_size != meta["size"]:
        return False
    digest = hashlib.sha1(f"blob {meta['size']}\0".encode())
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest() == meta["sha"]


def inputs(symbol, download):
    import os

    DIRECTORY.mkdir(parents=True, exist_ok=True)
    manifest = DIRECTORY / "tree.json"
    if download and not manifest.exists():
        headers = {"User-Agent": "us-options-desk", "Accept": "application/vnd.github+json"}
        token = os.environ.get("GITHUB_TOKEN", "").strip()
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = Request(f"https://api.github.com/repos/{REPO}/git/trees/{REV}?recursive=1", headers=headers)
        with urlopen(req, timeout=60) as r:
            manifest.write_bytes(r.read())
    tree = json.loads(manifest.read_text())
    if tree["sha"] != REV:
        raise ValueError("Unexpected history revision")
    files = {f["path"]: f for f in tree["tree"]}
    for name in ["underlying_prices"] + [f"options_{y}" for y in range(2019, 2026)]:
        key = f"{symbol}/{name}.parquet"
        path = DIRECTORY / key.replace("/", "_")
        if not verified(path, files[key]):
            if not download:
                raise ValueError(f"Incomplete {key}")
            tmp = path.with_suffix(".part")
            with urlopen(f"https://raw.githubusercontent.com/{REPO}/{REV}/{key}", timeout=180) as r:
                with tmp.open("wb") as out:
                    for block in iter(lambda: r.read(1024 * 1024), b""):
                        out.write(block)
            if not verified(tmp, files[key]):
                raise ValueError(f"Incomplete {key}")
            tmp.replace(path)
        yield str(path)


def dividends(db, symbol, download, days):
    if symbol != "iwm":
        return dict(db.sql("select date, dividend_amount from prices where dividend_amount > 0").fetchall())
    path = DIRECTORY / "IWM-div.json"
    if download and not path.exists():
        url = ("https://query1.finance.yahoo.com/v8/finance/chart/IWM?"
               "period1=1546300800&period2=1765843200&interval=1d&events=div%2Csplits")
        with urlopen(Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=60) as r:
            path.write_bytes(r.read())
    raw = json.loads(path.read_text())["chart"]["result"][0]

    def day(t):
        return datetime.fromtimestamp(t, timezone.utc).date().isoformat()

    closes = dict(zip(map(day, raw["timestamp"]), raw["indicators"]["quote"][0]["close"], strict=True))
    if raw["meta"]["symbol"] != "IWM" or any(abs(closes[d["date"]] - d["spot"]) > 0.01 for d in days):
        raise ValueError("IWM dividend calendar does not match daily prices")
    return {day(r["date"]): r["amount"] for r in raw["events"]["dividends"].values()}


def build(symbol, download):
    import duckdb
    prices, *chains = inputs(symbol, download)
    db = duckdb.connect()
    db.execute("SET threads=4")
    db.read_parquet(prices).create_view("prices")
    db.read_parquet(chains).create_view("chains")
    db.execute("""
        create temp table days as
        select date, close, (row_number() over(order by date)-1)::int i
        from prices where date >= '2019-01-01' and date <= (select max(date) from chains);
        create temp table quotes as
        select i, d.close, c.date, type, expiration, strike, bid, ask, delta,
               expiration::date-c.date::date dte
        from chains c join days d using(date)
        where type in ('put','call') and expiration::date-c.date::date between 1 and 63
          and ask>=bid and bid>=0 and ask>0 and isfinite(ask)
          and contract_id=symbol || strftime(expiration::date,'%y%m%d') || upper(left(type,1)) ||
              lpad(cast(round(strike*1000)::int as varchar),8,'0');
        create temp table picks as
        select i, term, target, type, expiration, strike, delta,
               strike + if(type='call',5,-5) wing
        from quotes
        join (values (7),(14),(30),(45),(60)) t(term) on abs(dte-term)<=3
        join (values (10),(20),(30)) a(target) on abs(abs(delta)*100-target)<=5
        where bid>0 and ((type='put' and strike<close and delta<0)
            or (type='call' and strike>close and delta>0)) and 200*(ask-bid)/(ask+bid)<=20
        qualify row_number() over(partition by i, term, target, type
          order by abs(dte-term), abs(abs(delta)*100-target), expiration, strike)=1
    """)
    days = [dict(date=d, spot=s, picks={}) for d, s in db.sql("select date, close from days order by i").fetchall()]
    if len(days) != len(set(d["date"] for d in days)) or any(d["spot"] <= 0 for d in days):
        raise ValueError("Invalid daily closes")
    divs = dividends(db, symbol, download, days)
    for d in days:
        d.update(dividend=divs.get(d["date"], 0), calls={})
    paths = {}
    for i, side, exp, k, bid, ask in db.sql("""
        select i, type, expiration, strike, bid, ask from quotes
        semi join (select type, expiration, strike from picks union select type, expiration, wing from picks
                   union select type, expiration, strike-width from picks
                   cross join (values (2),(3),(10)) w(width) where type='put')
          using(type,expiration,strike)
    """).fetchall():
        book = paths.setdefault((side, exp, k), {})
        if i in book:
            raise ValueError("Duplicate contract")
        book[i] = (bid, ask)
    dates = {d["date"] for d in days}
    for i, term, target, side, exp, k, delta, wing in db.sql("from picks order by i,term,target").fetchall():
        book = paths[side, exp, k]
        # OCC memo 55826: special closure, use the prior session's close.
        settle = "2025-01-08" if exp == "2025-01-09" else exp
        if settle <= days[-1]["date"] and settle not in dates:
            raise ValueError(f"Missing settlement day {settle}")
        if i+1 not in book or book[i+1][0] <= 0 or days[i+1]["date"] >= settle:
            continue
        end = i + 1
        while end < len(days) and days[end]["date"] < settle:
            end += 1
        indices = range(i + 1, end)
        def marks(path, column):
            return [path.get(j, (None, None))[column] for j in indices]
        pick = dict(expiry=exp, settle=settle, strike=k, delta=delta,
                    bid=book[i+1][0], asks=marks(book, 1))
        if side == "put":
            pick["bids"] = marks(book, 0)
        if side == "put" and days[i]["date"] >= "2023-01-03":
            pick["wings"] = {}
            for width in (2, 3, 10):
                path = paths.get((side, exp, k-width), {})
                if i in path and i+1 in path:
                    pick["wings"][width] = dict(strike=k-width, ask=path[i+1][1], bids=marks(path, 0))
        protection = paths.get((side, exp, wing), {})
        if i in protection and i+1 in protection:
            pick["wing"] = dict(strike=wing, ask=protection[i+1][1], bids=marks(protection, 0))
        days[i]["calls" if side == "call" else "picks"][f"{term}/{target}"] = pick
    if symbol in ("spy", "qqq"):
        import long_calls
        long_calls.export(db, symbol, days)
    db.close()
    dest = ROOT / f"replay-{symbol}.json"
    tmp = dest.with_suffix(".tmp")
    tmp.write_text(json.dumps(days, separators=(",", ":"), allow_nan=False))
    tmp.replace(dest)
    print(symbol, days[0]["date"], days[-1]["date"], len(days), sum(bool(d["picks"]) for d in days))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--download", action="store_true")
    parser.add_argument("--symbol", choices=["spy", "qqq", "iwm"])
    args = parser.parse_args()
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    for name in ([args.symbol] if args.symbol else ["spy", "qqq", "iwm"]):
        build(name, args.download)
    if not args.symbol:
        import benchmarks
        benchmarks.build(args.download)
