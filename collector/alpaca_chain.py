"""Read-only indicative option-chain coverage against the local Nasdaq directory."""
import json
import os
import re
import sys
from datetime import datetime, timezone
from decimal import InvalidOperation
from http.client import HTTPException, HTTPSConnection
from urllib.parse import urlencode
from zoneinfo import ZoneInfo

import listings
from snapshot import ROOT, SYMBOLS, normalize, number, write_csv

NY = ZoneInfo("America/New_York")
HOST = "data.alpaca.markets"
KEYS = ("APCA_API_KEY_ID", "APCA_API_SECRET_KEY")


def credentials(path):
    values = [os.environ.get(k, "").strip() for k in KEYS]
    if not any(values) and path.exists():
        if path.is_symlink() or path.stat().st_mode & 0o077:
            raise ValueError("alpaca.env must be a private file (chmod 600)")
        pairs = {}
        for line in path.read_text().splitlines():
            key, _, val = line.partition("=")
            if key.strip() in KEYS:
                pairs[key.strip()] = val.strip()
        values = [pairs.get(k, "") for k in KEYS]
    if not all(v and v.isascii() and v.isalnum() for v in values):
        raise ValueError(
            "Alpaca Paper credentials missing or invalid. Configure .local/us-options/alpaca.env"
        )
    return dict(zip((k.replace("_", "-") for k in KEYS), values))


class FeedError(Exception):
    pass


def get_json(path, params, headers):
    host = "paper-api.alpaca.markets" if path == "/v2/calendar" else HOST
    conn = HTTPSConnection(host, timeout=45)
    try:
        conn.request("GET", f"{path}?{urlencode(params)}", headers=headers)
        response = conn.getresponse()
        if response.status != 200:
            raise FeedError(f"HTTP {response.status}")
        return json.load(response)
    finally:
        conn.close()


def request_page(symbol, token, headers, *, put_limit=None):
    params = {"feed": "indicative", "limit": 1000}
    if token:
        params["page_token"] = token
    if put_limit is not None:
        params.update(type="put", strike_price_lte=put_limit)
    return get_json(f"/v1beta1/options/snapshots/{symbol}", params, headers)


def chain(symbol, headers, *, put_limit=None):
    result, seen = {}, set()
    token = None
    for _ in range(60):
        page = request_page(symbol, token, headers, put_limit=put_limit)
        batch = page.get("snapshots")
        if not isinstance(batch, dict) or result.keys() & batch.keys():
            raise ValueError("invalid or duplicate page")
        result.update(batch)
        token = page.get("next_page_token")
        if not token:
            return result
        if token in seen:
            raise ValueError("repeated pagination token")
        seen.add(token)
    raise ValueError("page limit exceeded")


def eastern_time(timestamp):
    # RFC3339 nanoseconds; Python 3.10 accepts up to six fractional digits.
    value = re.sub(r"\.(\d{1,9})", lambda m: "." + m[1][:6].ljust(6, "0"), timestamp)
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if dt.tzinfo is None:
        raise ValueError("missing quote time zone")
    return dt.astimezone(NY)


def quote_date(timestamp):
    return eastern_time(timestamp).date() if timestamp else None


def coverage(symbol, day, contracts, close, snapshots):
    counts = dict(
        symbol=symbol,
        date=day,
        listed=len(contracts),
        returned=len(snapshots),
        matched=0,
        missing_time=0,
        other_day=0,
        two_sided=0,
        puts_21_60=0,
        calls_21_60=0,
        calls_180_plus=0,
        calls_365_plus=0,
        with_iv_delta=0,
    )
    rows = []
    for expiry, side, strike in sorted(contracts):
        code = f"{symbol}{expiry:%y%m%d}{side[0]}{int(strike*1000):08d}"
        if code not in snapshots or expiry < day:
            continue
        counts["matched"] += 1
        snap = snapshots[code]
        quote = snap.get("latestQuote") or {}
        timestamp = quote.get("t")
        quoted = quote_date(timestamp)
        if quoted != day:
            counts["other_day" if quoted else "missing_time"] += 1
            continue
        record = dict(
            date=str(day),
            act_symbol=symbol,
            expiration=str(expiry),
            call_put=side,
            strike=strike,
            bid=quote.get("bp"),
            ask=quote.get("ap"),
        )
        greeks = snap.get("greeks") or {}
        for field in ("delta", "gamma", "theta", "vega", "rho"):
            record[field] = number(greeks.get(field))
        row = next(normalize(symbol, day, close, [record]))
        row.pop("vol_raw")
        bar = snap.get("dailyBar") or {}
        if quote_date(bar.get("t")) != day:
            bar = {}
        row.update(
            bid_size=quote.get("bs"),
            day_volume=bar.get("v"),
            day_trades=bar.get("n"),
            code=code,
            feed="alpaca_indicative",
            quote_time=timestamp,
            iv=number(snap.get("impliedVolatility")),
        )
        rows.append(row)
        if row["status"] != "two_sided":
            continue
        counts["two_sided"] += 1
        counts["with_iv_delta"] += row["iv"] is not None and row["delta"] is not None
        if 21 <= row["dte"] <= 60:
            counts["puts_21_60" if side == "Put" else "calls_21_60"] += 1
        if side == "Call":
            counts["calls_180_plus"] += row["dte"] >= 180
            counts["calls_365_plus"] += row["dte"] >= 365
    return counts, rows


def main():
    try:
        headers = credentials(ROOT / "alpaca.env")
        created, universe = listings.read(ROOT / "nasdaq.txt", SYMBOLS)
        day = created.date()
        prices = json.loads((ROOT / f"stocks-{day}.json").read_text())
        closes = {r["act_symbol"]: number(r["close"]) for r in prices if r["date"] == str(day)}
    except (OSError, ValueError, KeyError, InvalidOperation) as exc:
        print(
            exc if type(exc) is ValueError else "Missing or invalid local directory/price sample",
            file=sys.stderr,
        )
        return 2

    now = datetime.now(timezone.utc)
    out = ROOT / now.strftime("alpaca-%Y%m%dT%H%M%S%fZ")
    out.mkdir()
    print(out)
    print("Reference session:", day, " | Indicative only, not executable")
    summaries, contracts = [], []
    stop = False
    for symbol in SYMBOLS:
        snapshots, status = {}, "ok"
        if stop:
            status = "skipped"
        elif not closes.get(symbol) or closes[symbol] <= 0:
            status = "no_close"
        else:
            try:
                snapshots = chain(symbol, headers)
            except FeedError as exc:
                status = str(exc)
                stop = status in ("HTTP 401", "HTTP 403", "HTTP 429")
            except (OSError, HTTPException, ValueError, TypeError, AttributeError):
                status = "network_or_format_error"
        try:
            counts, rows = coverage(symbol, day, universe[symbol], closes.get(symbol), snapshots)
        except (KeyError, TypeError, ValueError, InvalidOperation, AttributeError):
            status = "invalid_data"
            counts, rows = coverage(symbol, day, universe[symbol], None, {})
        counts["status"] = status
        summaries.append(counts)
        contracts.extend(rows)
        print(
            symbol,
            status,
            "21–60d puts / calls, 365+d calls:",
            counts["puts_21_60"],
            counts["calls_21_60"],
            counts["calls_365_plus"],
        )
    write_csv(out / "coverage.csv", summaries)
    write_csv(out / "contracts.csv", contracts)
    return (
        0 if all(r["puts_21_60"] and r["calls_21_60"] and r["calls_365_plus"] for r in summaries) else 2
    )


if __name__ == "__main__":
    sys.exit(main())
