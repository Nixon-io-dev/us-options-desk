"""OCC contract-date activity, aggregated across puts and calls, never per strike."""
import argparse
import sys
from collections import defaultdict
from datetime import date, datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

import listings
from snapshot import ROOT, SYMBOLS, write_csv

URL = "https://marketdata.theocc.com/cont-volume-download?reportDate={:%Y%m%d}&format=txt"


def read_volume(path, day):
    by_expiry = defaultdict(dict)
    with path.open(encoding="ascii") as fp:
        if fp.readline().rstrip() != f"        H{day:%m%d%Y}      {day:%m%d%Y}":
            raise ValueError("Unexpected OCC session")
        for raw in fp:
            line = raw.rstrip("\r\n")
            if len(line) != 52:
                raise ValueError("Invalid OCC record length")
            symbol = line[:6].strip()
            if symbol not in SYMBOLS or line[6:12].strip() != symbol or line[40:44] != "OSTK":
                continue
            expiry = datetime.strptime(line[44:], "%Y%m%d").date()
            exchange = line[12]
            entries = by_expiry[symbol, expiry]
            if exchange in entries:
                raise ValueError("Duplicate exchange record")
            entries[exchange] = tuple(int(line[i : i + 9]) for i in (13, 22, 31))
    if not by_expiry:
        raise ValueError("No watched ETF activity")
    return by_expiry


def activity(day, volume, directory):
    for symbol in SYMBOLS:
        expirations = {exp for s, exp in volume if s == symbol}
        listed = {exp for exp, _, _ in directory.get(symbol, ())}
        for expiry in sorted(expirations | listed):
            records = volume.get((symbol, expiry), {})
            categories = [sum(column) for column in zip(*records.values())]
            yield dict(
                symbol=symbol,
                date=day,
                expiry=expiry,
                dte=(expiry - day).days,
                nasdaq_listed=expiry in listed if directory else None,
                has_activity=any(categories) if records else None,
                venues_with_activity=sum(any(v) for v in records.values()) if records else None,
                customer=categories[0] if records else None,
                firm=categories[1] if records else None,
                market_maker=categories[2] if records else None,
            )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("day", type=date.fromisoformat)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    day = args.day
    ROOT.mkdir(parents=True, exist_ok=True)
    path = ROOT / f"occ-volume-{day}.txt"
    if not path.exists() and not args.offline:
        with TemporaryDirectory(dir=ROOT) as tmp:
            temp = Path(tmp) / "response.txt"
            with urlopen(URL.format(day), timeout=120) as response:
                data = response.read(32_000_001)
                if len(data) > 32_000_000 or not data.endswith(b"\n"):
                    raise ValueError("Oversized or truncated OCC report")
                temp.write_bytes(data)
            read_volume(temp, day)
            temp.replace(path)
    volume = read_volume(path, day)
    directory = {}
    if (ROOT / "nasdaq.txt").exists():
        created, contracts = listings.read(ROOT / "nasdaq.txt", SYMBOLS)
        if created.date() == day:
            directory = contracts
    rows = list(activity(day, volume, directory))
    out = ROOT / f"occ-activity-{day}.csv"
    write_csv(out, rows)
    print(out)
    complete = True
    for symbol in SYMBOLS:
        dates = [r for r in rows if r["symbol"] == symbol and r["has_activity"]]
        far = [r for r in dates if r["dte"] >= 365]
        print(
            symbol,
            "active expiries",
            len(dates),
            "365+d",
            len(far),
            "last",
            dates[-1]["expiry"] if dates else "-",
        )
        complete = complete and bool(far)
    return 0 if complete else 2


if __name__ == "__main__":
    sys.exit(main())
