"""Build independent Sell Put inputs from daily option trades (Parquet/DuckDB + legacy JSON fallback)."""
import argparse
import json
import math
from collections import defaultdict
from datetime import date
from typing import Any

from sector_data import (
    CACHE,
    END,
    ROOT,
    SYMS,
    holding_parquet_key,
    option_parquet_key,
    stock_parquet_key,
)
from storage import open_store

START = "2024-03-01"


def delta(spot, strike, price, call=False):
    """European zero-carry put, solve for total standard deviation, not annual IV."""
    # At zero carry, C(S,K) = P(K,S). Swap inputs for an OTM call.
    if call:
        spot, strike = strike, spot
    if not 0 < price < strike < spot:
        return None

    def cdf(x):
        return math.erfc(-x / math.sqrt(2)) / 2

    low, high = 0.0, 3.0
    ratio = math.log(spot / strike)
    for _ in range(23):
        std = (low + high) / 2
        d1 = ratio / std + std / 2
        if strike * cdf(std - d1) - spot * cdf(-d1) < price:
            low = std
        else:
            high = std
    return cdf(std - d1) if call else -cdf(-d1)


def read(path):
    return json.loads(path.read_text())


def load_stock_series(store: Any, symbol: str) -> dict[str, dict[str, float]]:
    rows = store.read_parquet(stock_parquet_key(symbol))
    if rows:
        return {r["date"]: {"raw": float(r["raw_close"]), "all": float(r["adj_close"])} for r in rows}
    legacy = CACHE / symbol / "stock.json"
    if legacy.exists():
        return read(legacy)
    raise FileNotFoundError(f"Missing stock bars for {symbol}")


def _load_option_groups(store: Any, symbol: str, call: bool) -> dict[str, list[tuple[str, float, int, int]]]:
    rows = store.read_parquet(option_parquet_key(symbol, call))
    if rows:
        grouped: dict[str, list[tuple[str, float, int, int]]] = defaultdict(list)
        for r in rows:
            grouped[r["code"]].append((r["date"], float(r["close"]), int(r["volume"]), int(r["trades"])))
        return grouped
    # Legacy JSON fallback for local development directories not yet migrated.
    root = CACHE / symbol / ("calls" if call else "")
    count = read(root / "complete.json")
    grouped = defaultdict(list)
    for start in range(0, count, 200):
        for code, data in read(root / f"opt-{start}.json").items():
            for d, p, v, n in data:
                grouped[code].append((d, float(p), int(v), int(n)))
    return grouped


def _load_holding_series(store: Any) -> dict[str, dict[str, float]]:
    rows = store.read_parquet(holding_parquet_key())
    if rows:
        out: dict[str, dict[str, float]] = defaultdict(dict)
        for r in rows:
            out[r["symbol"]][r["date"]] = float(r["adj_close"])
        return dict(out)
    legacy = CACHE / "holding.json"
    if legacy.exists():
        return read(legacy)
    raise FileNotFoundError("Missing holding benchmark series")


def prepare(symbol, dates, call=False, *, store: Any = None, end: str | None = None):
    store = store or open_store()
    stocks = load_stock_series(store, symbol)
    effective_end = end or dates[-1]
    closes = [stocks[d]["raw"] for d in dates]
    nums = [date.fromisoformat(d).toordinal() for d in dates]
    splits = [
        d
        for i, d in enumerate(dates)
        if i and abs(closes[i] / closes[i - 1] - 1) > 0.35
    ]
    index = {d: i for i, d in enumerate(dates)}
    choices = [{} for _ in dates]
    paths = {}
    grouped = _load_option_groups(store, symbol, call)
    for code, data in grouped.items():
        exp = "20" + code[-15:-13] + "-" + code[-13:-11] + "-" + code[-11:-9]
        settle = "2025-01-08" if exp == "2025-01-09" else exp
        if settle <= effective_end and settle not in index:
            continue
        strike = int(code[-8:]) / 1000
        num = date.fromisoformat(exp).toordinal()
        path = {index[d]: (p, v, n) for d, p, v, n in data if d in index and p > 0}
        paths[code] = (exp, settle, strike, path)
        for i, (p, v, n) in path.items():
            dte = num - nums[i]
            term = min((7, 14, 30, 45, 60), key=lambda x: abs(x - dte))
            if (
                abs(dte - term) > 3
                or not (
                    closes[i] < strike <= 1.25 * closes[i]
                    if call
                    else 0.80 * closes[i] <= strike < closes[i]
                )
                or v < 10
                or n < 2
            ):
                continue
            if any(dates[i] < s <= exp for s in splits):
                continue
            dv = delta(closes[i], strike, p, call)
            if dv is None:
                continue
            target = min((10, 20, 30), key=lambda x: abs(x - abs(dv) * 100))
            if abs(target - abs(dv) * 100) > 5:
                continue
            key = f"{term}/{target}"
            rank = (abs(term - dte), abs(target - abs(dv) * 100), -v, code)
            if key not in choices[i] or rank < choices[i][key][0]:
                choices[i][key] = (rank, code, dv)
    days = []
    for i, d in enumerate(dates):
        picks = {}
        for key, (_, code, dv) in choices[i].items():
            exp, settle, k, path = paths[code]
            if i + 1 not in path or dates[i + 1] >= settle:
                continue
            p, v, n = path[i + 1]
            if (
                v < 10
                or n < 2
                or p < max(0, (k - closes[i + 1]) * (-1 if call else 1))
                or p >= k
            ):
                continue
            series = []
            for j in range(i + 1, index.get(settle, len(dates))):
                item = path.get(j)
                series.append(
                    item[0]
                    if item and item[0] >= max(0, (k - closes[j]) * (-1 if call else 1))
                    else None
                )
            picks[key] = dict(
                expiry=exp,
                settle=settle,
                strike=k,
                delta=round(dv, 5),
                bid=p,
                asks=series,
            )
        days.append(dict(date=d, spot=closes[i], picks=picks))
    print(f"[sector_history] {symbol} paths={len(paths)} picks={sum(len(d['picks']) for d in days)} splits={splits}", flush=True)
    return days


def holding(values):
    dates = sorted(values)
    if any(not math.isfinite(v) or v <= 0 for v in values.values()):
        raise ValueError("invalid adjusted price")
    years = (date.fromisoformat(dates[-1]) - date.fromisoformat(dates[0])).days / 365.25
    peak = dd = 0
    for d in dates:
        peak = max(peak, values[d])
        dd = max(dd, 100 * (1 - values[d] / peak))
    return dict(
        start=dates[0],
        end=dates[-1],
        dd=dd,
        cagr=100 * ((values[dates[-1]] / values[dates[0]]) ** (1 / years) - 1),
    )


def build(*, store: Any = None, end: str | None = None) -> dict[str, Any]:
    store = store or open_store()
    box = load_stock_series(store, "BOXX")
    effective_end = end or max(box)
    dates = sorted(d for d in box if START <= d <= effective_end)
    if (
        not dates
        or dates[0] != START
        or dates[-1] != effective_end
        or any(
            b <= 0 or b > 5
            for b in [
                (date.fromisoformat(y) - date.fromisoformat(x)).days
                for x, y in zip(dates, dates[1:])
            ]
        )
    ):
        raise ValueError(f"BOXX dates invalid (range {dates[0] if dates else None}..{dates[-1] if dates else None})")
    data = dict(prices={d: {"BOXX": box[d]["all"]} for d in dates}, books={})
    data["holding"] = {s: holding(v) for s, v in _load_holding_series(store).items()}
    for sym in SYMS:
        data["books"][sym] = prepare(sym, dates, store=store, end=effective_end)
    store.write_json("artifacts/sector.json", data)
    # Keep root sector.json synced in local mode for legacy preview.py / desk.py workflows.
    if store.kind == "local":
        store.write_json("sector.json", data)
    return data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build sector Sell Put backtest inputs from Parquet/DuckDB.")
    parser.add_argument("--end", default=None, help="Optional end date override (defaults to latest available BOXX date).")
    args = parser.parse_args()
    build(end=args.end)
