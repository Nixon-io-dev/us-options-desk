"""Build independent Sell Put inputs from daily option trades (Parquet/DuckDB + legacy JSON fallback)."""
import argparse
import json
import math
from collections import defaultdict
from datetime import date
from typing import Any

from sector_data import (
    BROAD,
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
BROAD_WIDTHS = (5, 10, 15, 20)


def _norm_cdf(x: float) -> float:
    return math.erfc(-x / math.sqrt(2)) / 2


def solve_total_std(spot: float, strike: float, price: float, call: bool = False, carry: float = 0.0) -> float | None:
    """Solve Black-Scholes total volatility (sigma * sqrt(T)) given forward carry = (r - q) * T.

    Uses undiscounted forward parity approximation consistent with European option pricing:
    F = spot * exp(carry). Returns None if the price is outside valid OTM bounds.
    """
    fwd = spot * math.exp(carry)
    # Approximate discount factor for small T; for zero carry discount = 1.0.
    disc = 1.0
    if call:
        if not 0 < price < fwd:
            return None
        low, high = 1e-6, 3.0
        ratio = math.log(fwd / strike)
        for _ in range(28):
            std = (low + high) / 2
            d1 = ratio / std + std / 2
            model = disc * (fwd * _norm_cdf(d1) - strike * _norm_cdf(d1 - std))
            if model < price:
                low = std
            else:
                high = std
        return (low + high) / 2

    if not 0 < price < strike or strike >= fwd:
        # Allow slightly ITM relative to forward only when caller checked spot > strike;
        # still guard against invalid intrinsic violations.
        if not (0 < price < strike and spot > strike and price > max(0.0, strike - fwd)):
            return None
    intrinsic = max(0.0, strike - fwd)
    if price <= intrinsic:
        return None
    low, high = 1e-6, 3.0
    ratio = math.log(fwd / strike)
    for _ in range(28):
        std = (low + high) / 2
        d1 = ratio / std + std / 2
        model = disc * (strike * _norm_cdf(std - d1) - fwd * _norm_cdf(-d1))
        if model < price:
            low = std
        else:
            high = std
    return (low + high) / 2


def delta(spot, strike, price, call=False, carry: float = 0.0):
    """European put/call delta solved for total standard deviation with optional forward carry = (r - q) * T."""
    if carry == 0.0:
        # Exact zero-carry path preserves legacy symmetry and regression precision.
        if call:
            spot, strike = strike, spot
        if not 0 < price < strike < spot:
            return None
        low, high = 0.0, 3.0
        ratio = math.log(spot / strike)
        for _ in range(23):
            std = (low + high) / 2
            d1 = ratio / std + std / 2
            if strike * _norm_cdf(std - d1) - spot * _norm_cdf(-d1) < price:
                low = std
            else:
                high = std
        return _norm_cdf(std - d1) if call else -_norm_cdf(-d1)

    std = solve_total_std(spot, strike, price, call=call, carry=carry)
    if std is None or std <= 0:
        return None
    fwd = spot * math.exp(carry)
    d1 = math.log(fwd / strike) / std + std / 2
    return _norm_cdf(d1) if call else -_norm_cdf(-d1)


def estimate_boxx_rates(box: dict[str, dict[str, float]], dates: list[str], default: float = 0.044) -> list[float]:
    """Compute trailing 21-trading-day annualized BOXX yield per date."""
    closes = [box[d]["all"] for d in dates]
    rates: list[float] = []
    for i in range(len(dates)):
        if i < 5:
            rates.append(default)
            continue
        lookback = min(21, i)
        prev = closes[i - lookback]
        curr = closes[i]
        if prev > 0 and curr > 0:
            r = (curr / prev) ** (252.0 / lookback) - 1.0
            rates.append(max(0.0, min(0.12, r)))
        else:
            rates.append(default)
    return rates


def estimate_dividend_yields(stocks: dict[str, dict[str, float]], dates: list[str]) -> list[float]:
    """Infer trailing annualized dividend yield from adj_close / raw_close factor drift."""
    ratios = []
    for d in dates:
        row = stocks[d]
        ratios.append(row["all"] / row["raw"] if row["raw"] > 0 and row["all"] > 0 else 1.0)
    yields: list[float] = []
    for i in range(len(dates)):
        if i < 20:
            yields.append(0.012)
            continue
        lookback = min(252, i)
        factor = ratios[i] / ratios[i - lookback]
        if factor >= 1.0:
            q = math.log(factor) * (252.0 / lookback)
            yields.append(min(0.10, q))
        else:
            yields.append(0.0)
    return yields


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


def _apply_slip(price: float, symbol: str, side: str) -> float:
    """Apply tiered liquidity friction to trade-close approximations."""
    if symbol in ("SPY", "QQQ"):
        cost = max(0.02, round(price * 0.025, 2))
    elif symbol in ("QQQM", "IWM"):
        cost = max(0.03, round(price * 0.045, 2))
    else:
        cost = max(0.01, math.ceil(price * 5 - 1e-8) / 100)
    return round(max(0.01, price - cost) if side == "bid" else price + cost, 2)


def prepare(
    symbol,
    dates,
    call=False,
    *,
    store: Any = None,
    end: str | None = None,
    boxx_rates: list[float] | None = None,
    include_wings: bool = False,
):
    store = store or open_store()
    stocks = load_stock_series(store, symbol)
    effective_end = end or dates[-1]
    closes = [stocks[d]["raw"] for d in dates]
    adj_closes = [stocks[d]["all"] for d in dates]
    nums = [date.fromisoformat(d).toordinal() for d in dates]
    div_yields = estimate_dividend_yields(stocks, dates) if boxx_rates is not None else [0.0] * len(dates)
    splits = [
        d
        for i, d in enumerate(dates)
        if i and abs(closes[i] / closes[i - 1] - 1) > 0.35
    ]
    index = {d: i for i, d in enumerate(dates)}
    choices = [{} for _ in dates]
    paths = {}
    by_exp_strike: dict[tuple[str, float], str] = {}
    grouped = _load_option_groups(store, symbol, call)
    lower_mult = 0.75 if (not call and symbol in BROAD) else 0.80

    for code, data in grouped.items():
        exp = "20" + code[-15:-13] + "-" + code[-13:-11] + "-" + code[-11:-9]
        settle = "2025-01-08" if exp == "2025-01-09" else exp
        if settle <= effective_end and settle not in index:
            continue
        strike = int(code[-8:]) / 1000
        num = date.fromisoformat(exp).toordinal()
        path = {index[d]: (p, v, n) for d, p, v, n in data if d in index and p > 0}
        paths[code] = (exp, settle, strike, path)
        by_exp_strike[(exp, round(strike, 3))] = code
        for i, (p, v, n) in path.items():
            dte = num - nums[i]
            term = min((7, 14, 30, 45, 60), key=lambda x: abs(x - dte))
            if (
                abs(dte - term) > 3
                or not (
                    closes[i] < strike <= 1.25 * closes[i]
                    if call
                    else lower_mult * closes[i] <= strike < closes[i]
                )
                or v < 10
                or n < 2
            ):
                continue
            if any(dates[i] < s <= exp for s in splits):
                continue
            carry = 0.0
            if boxx_rates is not None and dte > 0:
                carry = (boxx_rates[i] - div_yields[i]) * (dte / 365.0)
            dv = delta(closes[i], strike, p, call, carry=carry)
            if dv is None:
                continue
            target = min((10, 20, 30), key=lambda x: abs(x - abs(dv) * 100))
            if abs(target - abs(dv) * 100) > 5:
                continue
            key = f"{term}/{target}"
            rank = (abs(term - dte), abs(target - abs(dv) * 100), -v, code)
            if key not in choices[i] or rank < choices[i][key][0]:
                iv_ann = None
                if include_wings and dte > 0:
                    std = solve_total_std(closes[i], strike, p, call=call, carry=carry)
                    if std is not None:
                        iv_ann = round(100.0 * std / math.sqrt(dte / 365.0), 2)
                choices[i][key] = (rank, code, dv, iv_ann)

    days = []
    for i, d in enumerate(dates):
        picks = {}
        day_iv = None
        for key, (_, code, dv, iv_ann) in choices[i].items():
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
            end_idx = index.get(settle, len(dates))
            series = []
            bids_series = []
            for j in range(i + 1, end_idx):
                item = path.get(j)
                if item and item[0] >= max(0, (k - closes[j]) * (-1 if call else 1)):
                    series.append(item[0])
                    if include_wings:
                        bids_series.append(item[0])
                else:
                    series.append(None)
                    if include_wings:
                        bids_series.append(None)
            entry: dict[str, Any] = dict(
                expiry=exp,
                settle=settle,
                strike=k,
                delta=round(dv, 5),
                bid=p,
                asks=series,
            )
            if include_wings:
                entry["bids"] = bids_series
                if not call:
                    wings: dict[str, Any] = {}
                    for w in BROAD_WIDTHS:
                        wk = round(k - w, 3)
                        w_code = by_exp_strike.get((exp, wk))
                        if not w_code:
                            continue
                        _, _, _, w_path = paths[w_code]
                        if i + 1 not in w_path:
                            continue
                        wp = w_path[i + 1][0]
                        if wp <= 0 or wp >= p:
                            continue
                        w_bids = []
                        for j in range(i + 1, end_idx):
                            wi = w_path.get(j)
                            w_bids.append(
                                wi[0] if wi and wi[0] >= max(0, wk - closes[j]) else None
                            )
                        wings[str(w)] = {
                            "strike": wk,
                            "ask": wp,
                            "bids": w_bids,
                        }
                    if wings:
                        entry["wings"] = wings
            picks[key] = entry
            if key == "30/20" and iv_ann is not None:
                day_iv = iv_ann

        row: dict[str, Any] = dict(date=d, spot=closes[i], picks=picks)
        if include_wings:
            hi20 = max(adj_closes[max(0, i - 19) : i + 1])
            hi60 = max(adj_closes[max(0, i - 59) : i + 1])
            row["dd20"] = round(100.0 * (adj_closes[i] / hi20 - 1.0), 2) if hi20 > 0 else 0.0
            row["dd60"] = round(100.0 * (adj_closes[i] / hi60 - 1.0), 2) if hi60 > 0 else 0.0
            if day_iv is not None:
                row["iv"] = day_iv
        days.append(row)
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


def _validate_boxx_dates(box: dict[str, dict[str, float]], end: str | None) -> tuple[str, list[str]]:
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
    return effective_end, dates


def build_broad(*, store: Any = None, end: str | None = None) -> dict[str, Any]:
    """Build compact broad-index (SPY, QQQ, QQQM, IWM) backtest JSON with BOXX carry and spread wings."""
    store = store or open_store()
    box = load_stock_series(store, "BOXX")
    effective_end, dates = _validate_boxx_dates(box, end)
    boxx_rates = estimate_boxx_rates(box, dates)
    data: dict[str, Any] = {
        "prices": {d: {"BOXX": box[d]["all"]} for d in dates},
        "books": {},
        "end": effective_end,
        "boxxYieldPct": round(boxx_rates[-1] * 100.0, 2) if boxx_rates else 4.4,
    }
    for sym in BROAD:
        data["books"][sym] = prepare(
            sym,
            dates,
            store=store,
            end=effective_end,
            boxx_rates=boxx_rates,
            include_wings=True,
        )
    store.write_json("artifacts/broad.json", data)
    if store.kind == "local":
        store.write_json("broad.json", data)
    return data


def build(*, store: Any = None, end: str | None = None) -> dict[str, Any]:
    store = store or open_store()
    box = load_stock_series(store, "BOXX")
    effective_end, dates = _validate_boxx_dates(box, end)
    boxx_rates = estimate_boxx_rates(box, dates)
    data = dict(prices={d: {"BOXX": box[d]["all"]} for d in dates}, books={})
    data["holding"] = {s: holding(v) for s, v in _load_holding_series(store).items()}
    for sym in SYMS:
        data["books"][sym] = prepare(
            sym,
            dates,
            store=store,
            end=effective_end,
            boxx_rates=boxx_rates,
            include_wings=sym in BROAD,
        )
    store.write_json("artifacts/sector.json", data)
    # Keep root sector.json synced in local mode for legacy preview.py / desk.py workflows.
    if store.kind == "local":
        store.write_json("sector.json", data)
    return data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build sector & broad-index Sell Put backtest inputs from Parquet/DuckDB.")
    parser.add_argument("--end", default=None, help="Optional end date override (defaults to latest available BOXX date).")
    parser.add_argument("--broad-only", action="store_true", help="Only build compact artifacts/broad.json.")
    args = parser.parse_args()
    if args.broad_only:
        build_broad(end=args.end)
    else:
        build(end=args.end)
