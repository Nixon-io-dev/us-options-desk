"""Join the ETF Put replay calendar with calls, ex-dates and payable dates (Parquet + GCS/local)."""
import argparse
from typing import Any

from sector_data import CACHE, WHEEL, actions_json_key
from sector_history import load_stock_series, prepare, read
from storage import open_store


def _load_sector(store: Any) -> dict[str, Any]:
    data = store.read_json("artifacts/sector.json")
    if data is not None:
        return data
    data = store.read_json("sector.json")
    if data is not None:
        return data
    raise FileNotFoundError("Missing sector.json; run sector_history.py first")


def _load_actions(store: Any) -> dict[str, Any]:
    data = store.read_json(actions_json_key())
    if data is not None:
        return data
    legacy = CACHE / "actions.json"
    if legacy.exists():
        return read(legacy)
    raise FileNotFoundError("Missing corporate actions data; run sector_data.py --calls first")


def build(*, store: Any = None) -> dict[str, Any]:
    store = store or open_store()
    sector = _load_sector(store)
    actions = _load_actions(store)
    dates = sorted(sector["prices"])
    result = {}
    for sym in WHEEL:
        stock = load_stock_series(store, sym)
        days = prepare(sym, dates, call=True, store=store, end=dates[-1])
        rows = {}
        dividends = {
            x["ex_date"]: x
            for x in actions.get("cash_dividends", [])
            if x["symbol"] == sym and dates[0] <= x["ex_date"] <= dates[-1]
        }
        splits = {
            x["ex_date"]: x
            for x in actions.get("forward_splits", [])
            if x["symbol"] == sym
        }
        if not dividends or not set(dividends).issubset(dates):
            raise ValueError(f"Incomplete dividend calendar for {sym}")
        for i, d in enumerate(days):
            day = d["date"]
            original = sector["books"][sym][i]
            if day != original["date"] or d["spot"] != original["spot"]:
                raise ValueError("Put/Call calendar mismatch")
            row = dict(calls=d["picks"], adjusted=stock[day]["all"])
            if day in dividends:
                event = dividends[day]
                row.update(dividend=event["rate"], pay=event["payable_date"])
            if day in splits:
                event = splits[day]
                row["split"] = event["new_rate"] / event["old_rate"]
            if (
                i
                and abs(d["spot"] / days[i - 1]["spot"] - 1) > 0.35
                and day not in splits
            ):
                raise ValueError("Unverified split")
            rows[day] = row
        result[sym] = rows
    store.write_json("artifacts/wheel.json", result)
    if store.kind == "local":
        store.write_json("wheel.json", result)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Build Wheel backtest inputs from Parquet + corporate actions.")
    parser.parse_args()
    build()
