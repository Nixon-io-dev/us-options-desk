"""Read-only incremental trade bars for ETF income & wheel studies (Parquet + GCS/local)."""
import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from http.client import HTTPSConnection
from typing import Any
from urllib.parse import urlencode

from alpaca_chain import NY, ROOT, credentials, get_json
from storage import (
    HOLDING_COLUMNS,
    OPTION_BAR_COLUMNS,
    STOCK_BAR_COLUMNS,
    open_store,
)

BROAD = ("SPY", "QQQ", "QQQM", "IWM")
SECTORS = "XLF XLE XLP XLC XLY XLB XLI XLK XLRE XLU XLV".split()
SYMS = list(BROAD) + SECTORS + "TLT EEM HYG KRE EFA GDX".split()
WHEEL = ("TLT", "GDX", *SECTORS)
CACHE = ROOT / "sector-bars"
START = "2024-02-01"
HOLDING_START = "2016-12-23"
# Default fallback if running completely offline without calendar lookup.
END = "2026-12-24"


def stock_parquet_key(symbol: str) -> str:
    return f"history/stocks/symbol={symbol}/bars.parquet"


def option_parquet_key(symbol: str, call: bool = False) -> str:
    side = "call" if call else "put"
    return f"history/options/symbol={symbol}/side={side}/bars.parquet"


def holding_parquet_key() -> str:
    return "history/holding.parquet"


def actions_json_key() -> str:
    return "history/corporate_actions.json"


def latest_completed_day(headers: dict[str, str], now: datetime | None = None) -> str:
    """Resolve the most recent completed US regular trading day from Alpaca calendar."""
    now = (now or datetime.now(NY)).astimezone(NY)
    today = now.date()
    rows = get_json(
        "/v2/calendar",
        {"start": str(today - timedelta(days=14)), "end": str(today)},
        headers,
    )
    completed = []
    for row in rows:
        close_dt = datetime.fromisoformat(f"{row['date']}T{row['close']}").replace(tzinfo=NY)
        # Allow 15 min buffer after close for SIP daily bars to finalize.
        if now >= close_dt + timedelta(minutes=15):
            completed.append(row["date"])
    if not completed:
        raise ValueError("No completed US trading day found in calendar window")
    return max(completed)


def _pages(path: str, params: dict[str, Any], headers: dict[str, str]):
    params = dict(params)
    for _ in range(120):
        obj = None
        for attempt in range(5):
            try:
                if path == "/v2/options/contracts":
                    conn = HTTPSConnection("paper-api.alpaca.markets", timeout=100)
                    try:
                        conn.request("GET", path + "?" + urlencode(params), headers=headers)
                        r = conn.getresponse()
                        if r.status != 200:
                            raise ValueError(f"HTTP {r.status}")
                        obj = json.load(r)
                    finally:
                        conn.close()
                else:
                    obj = get_json(path, params, headers)
                break
            except Exception:
                if attempt == 4:
                    raise
                time.sleep(2**attempt)
        assert obj is not None
        yield obj
        if not obj.get("next_page_token"):
            return
        params["page_token"] = obj["next_page_token"]
    raise ValueError("pagination")


def _load_existing_stock_bars(store: Any, symbol: str) -> dict[str, dict[str, float]]:
    rows = store.read_parquet(stock_parquet_key(symbol))
    if rows:
        return {
            r["date"]: {"raw": float(r["raw_close"]), "all": float(r["adj_close"])}
            for r in rows
            if r.get("raw_close") is not None and r.get("adj_close") is not None
        }
    legacy = CACHE / symbol / "stock.json"
    if legacy.exists():
        return json.loads(legacy.read_text())
    return {}


def _save_stock_bars(store: Any, symbol: str, bars: dict[str, dict[str, float]]) -> None:
    rows = [
        {"symbol": symbol, "date": d, "raw_close": v["raw"], "adj_close": v["all"]}
        for d, v in sorted(bars.items())
        if "raw" in v and "all" in v
    ]
    store.write_parquet(stock_parquet_key(symbol), rows, STOCK_BAR_COLUMNS)


def _load_existing_option_bars(store: Any, symbol: str, call: bool) -> dict[tuple[str, str], dict[str, Any]]:
    rows = store.read_parquet(option_parquet_key(symbol, call))
    out: dict[tuple[str, str], dict[str, Any]] = {}
    for r in rows:
        out[(r["code"], r["date"])] = r
    return out


def _parse_contract_meta(code: str) -> tuple[str, float]:
    exp = "20" + code[-15:-13] + "-" + code[-13:-11] + "-" + code[-11:-9]
    strike = int(code[-8:]) / 1000.0
    return exp, strike


def _save_option_bars(store: Any, symbol: str, call: bool, records: dict[tuple[str, str], dict[str, Any]]) -> None:
    side = "Call" if call else "Put"
    rows = [
        {
            "symbol": symbol,
            "side": side,
            "code": code,
            "expiry": r["expiry"],
            "strike": float(r["strike"]),
            "date": day,
            "close": float(r["close"]),
            "volume": int(r["volume"]),
            "trades": int(r["trades"]),
        }
        for (code, day), r in sorted(records.items())
    ]
    store.write_parquet(option_parquet_key(symbol, call), rows, OPTION_BAR_COLUMNS)


def sync_corporate_actions(store: Any, headers: dict[str, str], start: str, end: str) -> dict[str, list[dict[str, Any]]]:
    """Fetch corporate actions (dividends & splits) for WHEEL symbols through end date."""
    events: dict[str, list[dict[str, Any]]] = {}
    for page in _pages(
        "/v1/corporate-actions",
        dict(symbols=",".join(WHEEL), start=start, end=end, limit=1000),
        headers,
    ):
        for kind, items in (page.get("corporate_actions") or {}).items():
            events.setdefault(kind, []).extend(items)
    events.setdefault("cash_dividends", [])
    events.setdefault("forward_splits", [])
    store.write_json(actions_json_key(), events)
    return events


def _sip_end_param(end_day: str) -> str:
    """Return an RFC3339 end timestamp for end_day that stays outside Alpaca's 15-min recent-SIP restriction."""
    from datetime import timezone

    target = datetime.fromisoformat(f"{end_day}T21:15:00+00:00")
    safe_now = datetime.now(timezone.utc) - timedelta(minutes=20)
    return min(target, safe_now).strftime("%Y-%m-%dT%H:%M:%SZ")


def sync_holding_prices(store: Any, headers: dict[str, str], end: str) -> dict[str, dict[str, float]]:
    """Incrementally update long-term adjusted close prices for buy-and-hold benchmarks."""
    existing_rows = store.read_parquet(holding_parquet_key())
    history: dict[str, dict[str, float]] = {}
    for r in existing_rows:
        history.setdefault(r["symbol"], {})[r["date"]] = float(r["adj_close"])

    # Always refresh full adjusted series when empty or missing symbols; otherwise fetch recent window
    # or full history if splits/dividends changed adjusted series. Since daily bars for 17 ETFs over
    # 10 years is only ~40k rows (<5 API pages), a clean refresh guarantees split/dividend adjustment consistency.
    needs_full = set(history) != set(SYMS) or any(max(v) < end for v in history.values())
    if needs_full:
        history = {}
        for page in _pages(
            "/v2/stocks/bars",
            dict(
                start=HOLDING_START,
                end=_sip_end_param(end),
                timeframe="1Day",
                limit=10000,
                symbols=",".join(SYMS),
                feed="sip",
                adjustment="all",
            ),
            headers,
        ):
            for sym, records in (page.get("bars") or {}).items():
                history.setdefault(sym, {}).update({r["t"][:10]: float(r["c"]) for r in records})
        if set(history) != set(SYMS) or any(max(v) < end for v in history.values()):
            raise ValueError("Incomplete holding prices through " + end)
        flat = [
            {"symbol": sym, "date": d, "adj_close": v}
            for sym, series in sorted(history.items())
            for d, v in sorted(series.items())
        ]
        store.write_parquet(holding_parquet_key(), flat, HOLDING_COLUMNS)
    return history


def fetch(
    symbol: str,
    headers: dict[str, str],
    call: bool = False,
    *,
    start: str = START,
    end: str = END,
    store: Any = None,
    force: bool = False,
) -> dict[str, Any]:
    """Incrementally fetch stock bars and option daily bars into ZSTD Parquet."""
    store = store or open_store()
    bars_end = _sip_end_param(end)
    cfg = dict(start=start, end=bars_end, timeframe="1Day", limit=10000)

    # 1. Sync stock bars (refresh adjusted series when end advances so dividend adjustments stay exact).
    bars = {} if force else _load_existing_stock_bars(store, symbol)
    max_stock_day = max(bars) if bars else ""
    if force or not bars or max_stock_day < end:
        fresh: dict[str, dict[str, float]] = {}
        for adj in ("raw", "all"):
            for page in _pages(
                "/v2/stocks/bars",
                dict(cfg, symbols=symbol, feed="sip", adjustment=adj),
                headers,
            ):
                for bar in (page.get("bars") or {}).get(symbol, []):
                    fresh.setdefault(bar["t"][:10], {})[adj] = float(bar["c"])
        if not fresh:
            raise ValueError(f"No stock bars returned for {symbol}")
        bars = fresh
        _save_stock_bars(store, symbol, bars)

    if symbol == "BOXX":
        sync_holding_prices(store, headers, end)
        return {"symbol": symbol, "end": end, "stock_days": len(bars), "option_rows": 0}

    # 2. Load existing option daily bars and determine incremental window.
    existing_opts = {} if force else _load_existing_option_bars(store, symbol, call)
    max_opt_day = max((day for _, day in existing_opts), default="")
    if not force and max_opt_day >= end:
        return {"symbol": symbol, "side": "call" if call else "put", "end": end, "skipped": True, "option_rows": len(existing_opts)}

    fetch_start = start
    if max_opt_day and not force:
        # Step back 5 calendar days to ensure late-settling bars or holidays are covered cleanly.
        inc_start = (date.fromisoformat(max_opt_day) - timedelta(days=5)).isoformat()
        fetch_start = max(start, inc_start)

    # Filter contracts to expirations relevant to the fetch window [fetch_start, end + 70d].
    exp_gte = fetch_start
    exp_lte = (date.fromisoformat(end) + timedelta(days=75)).isoformat()
    names: set[str] = set()
    for status in ("inactive", "active"):
        for page in _pages(
            "/v2/options/contracts",
            dict(
                underlying_symbols=symbol,
                type="call" if call else "put",
                status=status,
                expiration_date_gte=exp_gte,
                expiration_date_lte=exp_lte,
                limit=10000,
            ),
            headers,
        ):
            for c in page.get("option_contracts") or []:
                if (
                    c.get("root_symbol") == symbol
                    and str(c.get("size")) == "100"
                    and str(c.get("symbol", "")).startswith(symbol)
                ):
                    names.add(c["symbol"])
    if not names:
        raise ValueError(f"no contracts for {symbol}")

    relevant_bars = {d: v for d, v in bars.items() if fetch_start <= d <= end}
    keep = []
    lower_mult = 0.75 if (not call and symbol in BROAD) else 0.80
    for name in sorted(names):
        exp_str, strike = _parse_contract_meta(name)
        exp = date.fromisoformat(exp_str)
        if any(
            (
                v["raw"] < strike <= 1.25 * v["raw"]
                if call
                else lower_mult * v["raw"] <= strike < v["raw"]
            )
            and 4 <= (exp - date.fromisoformat(d)).days <= 63
            for d, v in relevant_bars.items()
        ):
            keep.append(name)

    added = 0
    side_label = "Call" if call else "Put"
    for i in range(0, len(keep), 200):
        batch = keep[i : i + 200]
        first_exp, _ = _parse_contract_meta(batch[0])
        batch_start = max(
            fetch_start,
            (date.fromisoformat(first_exp) - timedelta(days=67)).isoformat(),
        )
        for page in _pages(
            "/v1beta1/options/bars",
            dict(start=batch_start, end=bars_end, timeframe="1Day", limit=10000, symbols=",".join(batch)),
            headers,
        ):
            for code, records in (page.get("bars") or {}).items():
                exp_str, strike = _parse_contract_meta(code)
                for r in records:
                    day = r["t"][:10]
                    existing_opts[(code, day)] = {
                        "symbol": symbol,
                        "side": side_label,
                        "code": code,
                        "expiry": exp_str,
                        "strike": strike,
                        "date": day,
                        "close": float(r["c"]),
                        "volume": int(r["v"]),
                        "trades": int(r["n"]),
                    }
                    added += 1

    _save_option_bars(store, symbol, call, existing_opts)
    print(f"[sector_data] {symbol} ({side_label}) end={end} kept={len(keep)} fetched={added} total={len(existing_opts)}", flush=True)
    return {
        "symbol": symbol,
        "side": side_label,
        "end": end,
        "kept": len(keep),
        "fetched": added,
        "option_rows": len(existing_opts),
    }


def sync_all(
    headers: dict[str, str],
    *,
    calls: bool = False,
    start: str = START,
    end: str | None = None,
    store: Any = None,
    force: bool = False,
    workers: int = 4,
) -> dict[str, Any]:
    """Synchronize all symbols incrementally through the latest completed US trading day."""
    store = store or open_store()
    target_end = end or latest_completed_day(headers)
    if calls:
        sync_corporate_actions(store, headers, start, target_end)
    symbols = list(WHEEL) if calls else ["BOXX"] + list(SYMS)

    def _run(sym: str) -> dict[str, Any]:
        try:
            return fetch(sym, headers, calls, start=start, end=target_end, store=store, force=force)
        except Exception as exc:
            print(f"[sector_data] {sym} failed: {type(exc).__name__} {str(exc)[:80]}", flush=True)
            raise RuntimeError(f"{sym} download failed") from exc

    with ThreadPoolExecutor(max_workers=workers) as pool:
        results = list(pool.map(_run, symbols))
    return {"end": target_end, "calls": calls, "results": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Incrementally sync ETF option daily bars to Parquet.")
    parser.add_argument("--calls", action="store_true", help="Sync Call option bars and corporate actions for WHEEL symbols.")
    parser.add_argument("--start", default=START, help="Start date (YYYY-MM-DD).")
    parser.add_argument("--end", default=None, help="End date (YYYY-MM-DD). Defaults to latest completed US trading day.")
    parser.add_argument("--force", action="store_true", help="Force full re-fetch ignoring existing Parquet watermarks.")
    args = parser.parse_args()
    hdrs = credentials(ROOT / "alpaca.env")
    sync_all(hdrs, calls=args.calls, start=args.start, end=args.end, force=args.force)
