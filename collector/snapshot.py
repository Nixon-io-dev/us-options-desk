"""Small, read-only ETF option samples. No live prices or order routing."""
import argparse
import csv
import json
import sys
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen

import listings

SYMBOLS = ("QQQM", "VOO", "QQQ", "SPY", "XLK", "XLE", "XLF")
FUNDS = SYMBOLS + ("BOXX",)
ROOT = Path(__file__).resolve().parents[1] / ".local" / "us-options"
BASE = "https://www.dolthub.com/api/v1alpha1/post-no-preference"
UTC = timezone.utc


def query(db, sql):
    url = f"{BASE}/{db}/master?" + urlencode({"q": sql})
    with urlopen(url, timeout=120) as response:
        result = json.load(response)
    if result.get("query_execution_status") != "Success":
        raise ValueError(result.get("query_execution_message") or "query failed")
    return result["rows"]


def number(value):
    if value in (None, ""):
        return None
    n = Decimal(str(value))
    if not n.is_finite():
        raise ValueError("non-finite price")
    return n


def fetch_day(db, day):
    table, symbols = ("ohlcv", FUNDS) if db == "stocks" else ("option_chain", SYMBOLS)
    sql = f"SELECT * FROM {table} WHERE date='{day}' AND act_symbol IN {symbols}"
    sql += " ORDER BY act_symbol" + (", expiration, strike, call_put" if db == "options" else "")
    rows = []
    for offset in range(0, 50000, 1000):
        page = query(db, f"{sql} LIMIT 1000" + (f" OFFSET {offset}" if offset else ""))
        if any(r["date"] != str(day) or r["act_symbol"] not in symbols for r in page):
            raise ValueError("unexpected symbol or date")
        rows.extend(page)
        if len(page) < 1000:
            return rows
    raise ValueError("unexpected dataset size")


def align(asof, prices, options):
    """Latest shared date per symbol. No holiday/weekend forward filling."""
    close = {}
    for row in prices:
        symbol, day = row["act_symbol"], date.fromisoformat(row["date"])
        price = number(row["close"])
        if symbol in FUNDS and day <= asof and price and price > 0:
            close[symbol, day] = price
    grouped = defaultdict(list)
    for row in options:
        symbol, day = row["act_symbol"], date.fromisoformat(row["date"])
        if symbol in SYMBOLS and (symbol, day) in close:
            grouped[symbol, day].append(row)
    return close, grouped


def normalize(symbol, day, close, rows):
    seen = set()
    for row in rows:
        expiry = date.fromisoformat(row["expiration"])
        side = row["call_put"]
        strike = number(row["strike"])
        key = (expiry, side, strike)
        if (
            row["act_symbol"] != symbol
            or row["date"] != str(day)
            or not strike
            or strike <= 0
            or side not in ("Call", "Put")
            or expiry < day
            or key in seen
        ):
            raise ValueError(f"invalid or duplicate contract: {key}")
        seen.add(key)
        bid, ask = number(row["bid"]), number(row["ask"])
        if bid is None or ask is None:
            status = "missing"
        elif bid <= 0 or ask <= 0:
            status = "nonpositive"
        elif ask < bid:
            status = "crossed"
        else:
            status = "two_sided"
        valid = status == "two_sided"
        yield dict(
            symbol=symbol,
            date=day,
            close=close,
            expiry=expiry,
            dte=(expiry - day).days,
            side=side,
            strike=strike,
            bid=bid,
            ask=ask,
            status=status,
            spread_pct=round(200 * (ask - bid) / (ask + bid), 3) if valid else None,
            vol_raw=row.get("vol"),
            delta=row.get("delta"),
            gamma=row.get("gamma"),
            theta=row.get("theta"),
            vega=row.get("vega"),
            rho=row.get("rho"),
        )


def write_csv(path, rows):
    if rows:
        with path.open("w", newline="") as stream:
            writer = csv.DictWriter(stream, fieldnames=rows[0])
            writer.writeheader()
            writer.writerows(rows)


def report(directory, asof, prices, options, listing=None):
    close, grouped = align(asof, prices, options)
    contracts, summary, catalog = [], [], []
    created, universe = listing or (None, {})
    listing_date = created.date() if created else None
    for s in FUNDS:
        last = max((d for name, d in close if name == s), default=None)
        day = max((d for name, d in grouped if name == s), default=None)
        rows = []
        if s == "BOXX":
            state = "price_only" if last else "no_close"
        elif day is None:
            state = "no_common_date"
        else:
            rows = list(normalize(s, day, close[s, day], grouped[s, day]))
            contracts.extend(rows)
            state = "aligned" if day == last else "older_than_close"
        valid = [r for r in rows if r["status"] == "two_sided"]
        puts = sum(r["side"] == "Put" and 21 <= r["dte"] <= 60 for r in valid)
        calls = sum(r["side"] == "Call" and r["dte"] >= 180 for r in valid)
        listed = universe.get(s, set())
        matched = None
        if listed:
            quoted = {(r["expiry"], r["side"], r["strike"]): r for r in rows if day == listing_date}
            matched = len(listed.intersection(quoted)) if day == listing_date else None
            for expiry, side, strike in sorted(listed):
                quote = quoted.get((expiry, side, strike), {})
                catalog.append(
                    dict(
                        symbol=s,
                        directory_date=listing_date,
                        expiry=expiry,
                        side=side,
                        strike=strike,
                        dte=(expiry - listing_date).days,
                        status=quote.get("status", "no_same_day_quote"),
                        bid=quote.get("bid"),
                        ask=quote.get("ask"),
                    )
                )
        summary.append(
            dict(
                symbol=s,
                state=state,
                last_date=last,
                last_close=close.get((s, last)),
                directory_date=listing_date if listed else None,
                listed=len(listed) if listed else None,
                matched=matched,
                listed_calls_180_plus=sum(
                    side == "Call" and (exp - listing_date).days >= 180 for exp, side, _ in listed
                )
                if listed
                else None,
                chain_date=day,
                age_days=(asof - day).days if day else None,
                contracts=len(rows),
                two_sided=len(valid),
                puts_21_60=puts,
                calls_180_plus=calls,
            )
        )
        print(s, state, day or "-", len(rows), len(valid), puts, calls)
    write_csv(directory / "summary.csv", summary)
    write_csv(directory / "contracts.csv", contracts)
    write_csv(directory / "listings.csv", catalog)
    return all((r["two_sided"] and r["listed"]) or r["state"] == "price_only" for r in summary)


def load_day(db, day, offline, refresh):
    path = ROOT / f"{db}-{day}.json"
    if path.exists() and not refresh:
        return json.loads(path.read_text())
    if offline:
        raise FileNotFoundError(path)
    rows = fetch_day(db, day)
    if rows:
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(rows))
        tmp.replace(path)
    return rows


def main():
    parser = argparse.ArgumentParser(description="Research samples only, never live quotes")
    parser.add_argument("dates", nargs="+", type=date.fromisoformat, help="US session YYYY-MM-DD")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--offline", action="store_true", help="read only cached responses")
    mode.add_argument("--refresh", action="store_true", help="bypass cache")
    args = parser.parse_args()
    days = sorted(set(args.dates), reverse=True)
    today = datetime.now(UTC).date()
    if len(days) > 10 or days[0] > today:
        parser.error("choose 1 to 10 dates, no future dates")
    ROOT.mkdir(parents=True, exist_ok=True)
    data = {"stocks": [], "options": []}
    failed = False
    manifest = {"source": BASE, "generated_at": datetime.now(UTC).isoformat(), "inputs": {}}
    with ThreadPoolExecutor(3) as pool:
        jobs = {
            (db, d): pool.submit(load_day, db, d, args.offline, args.refresh)
            for d in days
            for db in data
        }
        for (db, d), job in jobs.items():
            try:
                rows = job.result()
                if not rows:
                    raise ValueError("empty response")
                data[db].extend(rows)
                path = ROOT / f"{db}-{d}.json"
                manifest["inputs"][path.name] = {
                    "rows": len(rows),
                    "saved_at": datetime.fromtimestamp(path.stat().st_mtime, UTC).isoformat(),
                }
            except (OSError, ValueError, KeyError) as exc:
                print(db, d, exc, file=sys.stderr)
                failed = True
    listing = None
    path = ROOT / "nasdaq.txt"
    try:
        if not args.offline and (
            args.refresh
            or not path.exists()
            or datetime.fromtimestamp(path.stat().st_mtime, UTC).date() != today
        ):
            listings.download(path, SYMBOLS)
        listing = listings.read(path, SYMBOLS)
        manifest["directory"] = {"source": listings.URL, "created": listing[0].isoformat()}
    except (ValueError, OSError, InvalidOperation) as exc:
        print("Nasdaq", exc, file=sys.stderr)
        failed = True
    out = ROOT / datetime.now(UTC).strftime("run-%Y%m%dT%H%M%S%fZ")
    out.mkdir()
    print(out)
    print("ETF status sample_date rows two_sided puts_21_60 calls_180_plus")
    complete = report(out, today, data["stocks"], data["options"], listing)
    manifest["dates"] = list(map(str, days))
    manifest["all_symbols_sampled"] = complete and not failed
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2))
    return 0 if manifest["all_symbols_sampled"] else 2


if __name__ == "__main__":
    sys.exit(main())
