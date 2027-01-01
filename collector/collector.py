"""Decoupled US options collector CLI for Cloud Run Jobs / cron / systemd.

Supports:
  - intraday: 5-min market-hours refresh + automatic 30-min immutable ZSTD Parquet archive
  - post-close: daily incremental historical backfill (Puts, Calls, stocks, corporate actions)
                and automatic backtest rebuild (sector.json, wheel.json)
  - backfill: manual date-range historical backfill
  - verify: DuckDB integrity check over live + archived Parquet files
  - query: run DuckDB SQL directly against local or GCS Parquet lake
"""
import argparse
import json
import os
import sys
from datetime import datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from alpaca_chain import NY, FeedError, credentials
from desk import load_snapshot
from notify import send_alert, with_retry
from refresh import INTERVAL, calendar, collect, encode, failure, schedule
import sector_data
import sector_history
import wheel_history
from snapshot import ROOT, write_csv
from storage import INTRADAY_COLUMNS, open_store, query_parquet_archive

LIVE_SNAPSHOT_KEY = "live/snapshot.json"
LIVE_PARQUET_KEY = "live/contracts.parquet"
LIVE_CSV_KEY = "live/contracts.csv"
LIVE_STATUS_KEY = "live/status.json"


def _is_fatal_feed_error(exc: Exception) -> bool:
    if isinstance(exc, FeedError):
        return str(exc) in ("HTTP 401", "HTTP 403")
    return isinstance(exc, ValueError)


def archive_slot_key(now_et: datetime, interval_minutes: int = 30) -> str:
    """Compute idempotent Hive-partitioned archive key for the current N-minute bucket."""
    floored_min = (now_et.minute // interval_minutes) * interval_minutes
    slot = now_et.replace(minute=floored_min, second=0, microsecond=0)
    return f"archive/intraday/date={slot:%Y-%m-%d}/snap_{slot:%H%M}.parquet"


def _validate_and_build_snapshot(
    rows: list[dict[str, Any]],
    previous: dict[str, Any] | None,
) -> tuple[dict[str, Any], bytes, bytes]:
    if not rows:
        raise ValueError("empty chain")
    with TemporaryDirectory() as tmp:
        csv_path = Path(tmp) / "contracts.csv"
        write_csv(csv_path, rows)
        data = load_snapshot(Path(tmp))
        if max(map(datetime.fromisoformat, data["latest"].values())) > datetime.fromisoformat(data["updated"]):
            raise ValueError("future quotes")
        if previous and previous.get("day"):
            if data["day"] < previous["day"] or any(
                s in data["latest"] and data["latest"][s] < t
                for s, t in (previous.get("latest") or {}).items()
            ):
                raise ValueError("older quotes")
        return data, encode(data), csv_path.read_bytes()


def _snapshot_rep_iv(snapshot: dict[str, Any] | None, symbol: str) -> float | None:
    if not snapshot:
        return None
    puts = [
        q for q in (snapshot.get("puts") or [])
        if q.get("symbol") == symbol
        and q.get("iv") is not None and q["iv"] > 0
        and q.get("delta") is not None and q["delta"] < 0
        and 20 <= (q.get("dte") or 0) <= 50
        and 0.12 <= abs(q["delta"]) <= 0.28
        and (q.get("bid") or 0) > 0 and (q.get("ask") or 0) >= q["bid"]
    ]
    if not puts:
        return None
    puts.sort(key=lambda q: abs(q["dte"] - 30) + 100 * abs(abs(q["delta"]) - 0.20))
    return round(float(puts[0]["iv"]) * 100.0, 2)


def compute_market_regime(store: Any, snapshot: dict[str, Any] | None) -> dict[str, Any]:
    """Compute BOXX trailing yield and broad-index drawdown / IV context for status.json."""
    boxx_price = None
    boxx_yield = 4.4
    try:
        boxx_rows = store.read_parquet(sector_data.stock_parquet_key("BOXX"))
        if boxx_rows:
            boxx_rows = sorted(boxx_rows, key=lambda r: r["date"])
            boxx_price = round(float(boxx_rows[-1]["raw_close"]), 4)
            if len(boxx_rows) >= 6:
                lookback = min(21, len(boxx_rows) - 1)
                p_prev = float(boxx_rows[-1 - lookback]["adj_close"])
                p_now = float(boxx_rows[-1]["adj_close"])
                if p_prev > 0 and p_now > 0:
                    boxx_yield = round(max(0.0, min(12.0, ((p_now / p_prev) ** (252.0 / lookback) - 1.0) * 100.0)), 2)
    except Exception:
        pass

    symbols_meta: dict[str, dict[str, Any]] = {}
    broad_cache = None
    for sym in sector_data.BROAD:
        info: dict[str, Any] = {
            "iv": _snapshot_rep_iv(snapshot, sym),
            "ivRank": None,
            "drawdown20dPct": None,
            "drawdown60dPct": None,
        }
        try:
            s_rows = store.read_parquet(sector_data.stock_parquet_key(sym))
            if s_rows:
                s_rows = sorted(s_rows, key=lambda r: r["date"])
                adjs = [float(r["adj_close"]) for r in s_rows if r.get("adj_close")]
                if adjs:
                    curr = adjs[-1]
                    hi20 = max(adjs[-20:])
                    hi60 = max(adjs[-60:])
                    info["drawdown20dPct"] = round(100.0 * (curr / hi20 - 1.0), 2) if hi20 > 0 else 0.0
                    info["drawdown60dPct"] = round(100.0 * (curr / hi60 - 1.0), 2) if hi60 > 0 else 0.0
        except Exception:
            pass
        if info["iv"] is not None:
            try:
                if broad_cache is None:
                    broad_cache = store.read_json("artifacts/broad.json", default={}) or {}
                hist_days = (broad_cache.get("books") or {}).get(sym) or []
                hist_ivs = [float(d["iv"]) for d in hist_days[-252:] if d.get("iv") is not None]
                if len(hist_ivs) >= 20:
                    lo, hi = min(hist_ivs), max(hist_ivs)
                    if hi > lo:
                        info["ivRank"] = round(max(0.0, min(100.0, 100.0 * (info["iv"] - lo) / (hi - lo))), 1)
            except Exception:
                pass
        symbols_meta[sym] = info

    return {
        "boxxPrice": boxx_price,
        "boxxAnnualYieldPct": boxx_yield,
        "symbols": symbols_meta,
    }


def _clear_alert_if_active(store: Any, dedupe_key: str, now_et: datetime, summary: str) -> None:
    try:
        state = store.read_json("state/alerts.json", default={}) or {}
        if state.get(dedupe_key, {}).get("active"):
            send_alert(
                "已恢复正常",
                summary,
                level="recovery",
                dedupe_key=dedupe_key,
                store=store,
                now=now_et,
            )
    except Exception:
        pass


def run_intraday(
    store: Any,
    *,
    now: datetime | None = None,
    force: bool = False,
    archive_interval_minutes: int = 30,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run one intraday collection cycle; archive to ZSTD Parquet every 30 minutes during regular hours."""
    now_et = (now or datetime.now(NY)).astimezone(NY)
    prev_status = store.read_json(LIVE_STATUS_KEY, default={}) or {}
    prev_snapshot = store.read_json(LIVE_SNAPSHOT_KEY, default=None)
    progress = {key: prev_status[key] for key in ("sessions", "collectionDay", "collectionSlots")
                if key in prev_status}

    try:
        hdrs = headers if headers is not None else credentials(ROOT / "alpaca.env")
        hours = with_retry(
            lambda: calendar(now_et.date(), hdrs),
            attempts=3,
            base_delay=2.0,
            is_fatal=_is_fatal_feed_error,
        )
        active, due = schedule(hours, now_et, now_et if force else None)
        progress["sessions"] = [[a.isoformat(), b.isoformat()] for a, b in hours]
    except Exception as exc:
        msg = "无法获取交易日历 · " + failure(exc)
        consecutive = int(prev_status.get("consecutiveFailures", 0)) + 1
        status = {
            "version": prev_snapshot["updated"] if prev_snapshot else prev_status.get("version", ""),
            "active": None,
            "next": (now_et + INTERVAL).isoformat(),
            "running": False,
            "retryAfter": 0,
            "error": msg,
            "lastAttempt": now_et.isoformat(timespec="seconds"),
            "lastSuccess": prev_status.get("lastSuccess"),
            "lastArchive": prev_status.get("lastArchive"),
            "consecutiveFailures": consecutive,
            **progress,
            "mode": "cloud",
        }
        store.write_json(LIVE_STATUS_KEY, status)
        if _is_fatal_feed_error(exc) or consecutive >= 2:
            send_alert(
                "交易日历获取失败",
                msg,
                level="error",
                details={"consecutiveFailures": consecutive, "errorType": type(exc).__name__},
                dedupe_key="intraday-calendar",
                store=store,
                now=now_et,
            )
        raise

    if not active and not force:
        next_iso = due.isoformat() if due else None
        # Avoid redundant storage writes during off-hours when status is already up to date.
        if prev_status.get("active") is not False or prev_status.get("next") != next_iso or prev_status.get("error"):
            status = {
                "version": prev_snapshot["updated"] if prev_snapshot else prev_status.get("version", ""),
                "active": False,
                "next": next_iso,
                "running": False,
                "retryAfter": 0,
                "error": "",
                "lastAttempt": now_et.isoformat(timespec="seconds"),
                "lastSuccess": prev_status.get("lastSuccess"),
                "lastArchive": prev_status.get("lastArchive"),
                "consecutiveFailures": 0,
                **progress,
                "mode": "cloud",
            }
            if prev_status.get("regime"):
                status["regime"] = prev_status["regime"]
            store.write_json(LIVE_STATUS_KEY, status)
        print(f"[collector:intraday] market closed (next={next_iso}), skipped.", flush=True)
        return {"skipped": True, "active": False, "next": next_iso}

    slot = now_et.replace(minute=now_et.minute // 5 * 5, second=0, microsecond=0)
    day = now_et.date().isoformat()
    slots = progress.get("collectionSlots", []) if progress.get("collectionDay") == day else []
    if (not force and active and slot.strftime("%H:%M") in slots and prev_snapshot
            and prev_snapshot["updated"] == prev_status.get("version") and not prev_status.get("error")):
        # A deployment can fail after collection. Republish without hitting the feed twice.
        print("[collector:intraday] slot complete, republishing snapshot", flush=True)
        return {"skipped": True, "active": True, "republish": True}

    try:
        rows = with_retry(
            lambda: collect(hdrs, hours, now_et),
            attempts=3,
            base_delay=2.0,
            is_fatal=_is_fatal_feed_error,
        )
        data, body, csv_bytes = _validate_and_build_snapshot(rows, prev_snapshot)
        captured_at = now_et.isoformat(timespec="seconds")
        parquet_rows = [dict(r, captured_at=captured_at) for r in rows]

        store.write_parquet(LIVE_PARQUET_KEY, parquet_rows, INTRADAY_COLUMNS)
        store.write_bytes(LIVE_SNAPSHOT_KEY, body, content_type="application/json")
        if store.kind == "local":
            store.write_bytes(LIVE_CSV_KEY, csv_bytes, content_type="text/csv")
            store.write_bytes("desk/contracts.csv", csv_bytes, content_type="text/csv")

        archived_key = None
        # Only write immutable intraday archive files during regular market hours so
        # post-close / off-hours forced runs never pollute intraday Parquet queries.
        if active and archive_interval_minutes > 0:
            slot_key = archive_slot_key(now_et, archive_interval_minutes)
            if not store.exists(slot_key):
                store.write_parquet(slot_key, parquet_rows, INTRADAY_COLUMNS)
                archived_key = slot_key

        if active:
            progress.update(collectionDay=day, collectionSlots=sorted(set(slots) | {slot.strftime("%H:%M")}))
            _, due = schedule(hours, now_et, slot)
        next_due = due.isoformat() if due else None
        status = {
            "version": data["updated"],
            "active": active,
            "next": next_due,
            "running": False,
            "retryAfter": 0,
            "error": "",
            "lastAttempt": captured_at,
            "lastSuccess": captured_at,
            "lastArchive": archived_key or prev_status.get("lastArchive"),
            "consecutiveFailures": 0,
            "symbols": len(data["prices"]),
            "puts": len(data["puts"]),
            "calls": len(data["calls"]),
            "regime": compute_market_regime(store, data),
            **progress,
            "mode": "cloud",
        }
        store.write_json(LIVE_STATUS_KEY, status)

        _clear_alert_if_active(
            store,
            "intraday-calendar",
            now_et,
            f"交易日历与盘中采集均已恢复（{data['day']}）",
        )
        if int(prev_status.get("consecutiveFailures", 0)) > 0:
            send_alert(
                "盘中采集已恢复",
                f"已恢复正常，最新交易日 {data['day']}，采集 {len(rows)} 条双边报价",
                level="recovery",
                details={"symbols": len(data["prices"]), "archive": archived_key or "none"},
                dedupe_key="intraday-collect",
                store=store,
                now=now_et,
            )

        print(
            f"[collector:intraday] ok day={data['day']} symbols={len(data['prices'])} rows={len(rows)} archive={archived_key or 'skip'}",
            flush=True,
        )
        return {
            "skipped": False,
            "day": data["day"],
            "rows": len(rows),
            "symbols": len(data["prices"]),
            "archived": archived_key,
        }
    except Exception as exc:
        msg = failure(exc)
        consecutive = int(prev_status.get("consecutiveFailures", 0)) + 1
        status = {
            "version": prev_snapshot["updated"] if prev_snapshot else prev_status.get("version", ""),
            "active": active,
            "next": (now_et + INTERVAL).isoformat(),
            "running": False,
            "retryAfter": 0,
            "error": msg,
            "lastAttempt": now_et.isoformat(timespec="seconds"),
            "lastSuccess": prev_status.get("lastSuccess"),
            "lastArchive": prev_status.get("lastArchive"),
            "consecutiveFailures": consecutive,
            **progress,
            "mode": "cloud",
        }
        store.write_json(LIVE_STATUS_KEY, status)
        if _is_fatal_feed_error(exc) or consecutive >= 2:
            send_alert(
                "盘中行情采集失败",
                msg,
                level="error",
                details={
                    "consecutiveFailures": consecutive,
                    "errorType": type(exc).__name__,
                    "lastSuccess": prev_status.get("lastSuccess") or "never",
                },
                dedupe_key="intraday-collect",
                store=store,
                now=now_et,
            )
        raise


def run_post_close(
    store: Any,
    *,
    now: datetime | None = None,
    end: str | None = None,
    force: bool = False,
    skip_backtest: bool = False,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    """Run post-close incremental historical backfill + daily backtest rebuild."""
    now_et = (now or datetime.now(NY)).astimezone(NY)
    hdrs = headers if headers is not None else credentials(ROOT / "alpaca.env")

    try:
        hours = with_retry(
            lambda: calendar(now_et.date(), hdrs),
            attempts=3,
            base_delay=2.0,
            is_fatal=_is_fatal_feed_error,
        )
        today_sessions = [(s, e) for s, e in hours if s.date() == now_et.date()]
        if not force and end is None:
            if not today_sessions:
                print(f"[collector:post-close] {now_et.date()} is not a US trading day, skipped.", flush=True)
                return {"skipped": True, "reason": "non-trading-day"}
            _, close_dt = today_sessions[0]
            if now_et < close_dt + timedelta(minutes=15):
                print(
                    f"[collector:post-close] market not yet closed + 15m buffer (close={close_dt.isoformat()}), skipped.",
                    flush=True,
                )
                return {"skipped": True, "reason": "before-close-buffer"}

        target_end = end or sector_data.latest_completed_day(hdrs, now=now_et)
        prev_post = store.read_json("state/post_close.json", default={}) or {}
        if not force and end is None and prev_post.get("end") == target_end and not prev_post.get("skipped"):
            print(f"[collector:post-close] already completed for {target_end}, skipped.", flush=True)
            return {"skipped": True, "reason": "already-completed", "end": target_end}

        # Step 1: Refresh live snapshot after close without writing into intraday archive bucket.
        closing_result = None
        try:
            closing_result = run_intraday(
                store,
                now=now_et,
                force=True,
                archive_interval_minutes=0,
                headers=hdrs,
            )
        except Exception as exc:
            print(f"[collector:post-close] closing snapshot warning: {type(exc).__name__}", file=sys.stderr, flush=True)

        # Step 2: Incrementally backfill daily Put bars, stock bars, and holding benchmarks.
        puts_res = with_retry(
            lambda: sector_data.sync_all(hdrs, calls=False, end=target_end, store=store),
            attempts=2,
            base_delay=5.0,
            is_fatal=_is_fatal_feed_error,
        )
        # Step 3: Incrementally backfill daily Call bars and corporate actions.
        calls_res = with_retry(
            lambda: sector_data.sync_all(hdrs, calls=True, end=target_end, store=store),
            attempts=2,
            base_delay=5.0,
            is_fatal=_is_fatal_feed_error,
        )

        # Step 4: Rebuild daily backtest outputs (broad.json, sector.json & wheel.json).
        broad_days = 0
        sector_days = 0
        wheel_syms = 0
        if not skip_backtest:
            try:
                broad_obj = sector_history.build_broad(store=store, end=target_end)
                broad_days = len(broad_obj["prices"])
            except Exception as exc:
                print(f"[collector:post-close] broad.json warning: {type(exc).__name__} {exc}", file=sys.stderr, flush=True)
            sector_obj = sector_history.build(store=store, end=target_end)
            sector_days = len(sector_obj["prices"])
            wheel_obj = wheel_history.build(store=store)
            wheel_syms = len(wheel_obj)

        # Refresh market regime in status.json after new history bars land.
        try:
            cur_status = store.read_json(LIVE_STATUS_KEY, default={}) or {}
            cur_snap = store.read_json(LIVE_SNAPSHOT_KEY, default=None)
            cur_status["regime"] = compute_market_regime(store, cur_snap)
            store.write_json(LIVE_STATUS_KEY, cur_status)
        except Exception:
            pass

        summary = {
            "skipped": False,
            "end": target_end,
            "closingSnapshot": closing_result,
            "putsUpdated": len(puts_res["results"]),
            "callsUpdated": len(calls_res["results"]),
            "broadDays": broad_days,
            "sectorDays": sector_days,
            "wheelSymbols": wheel_syms,
            "completedAt": datetime.now(NY).isoformat(timespec="seconds"),
        }
        store.write_json("state/post_close.json", summary)

        if os.environ.get("FEISHU_DAILY_SUMMARY", "1").strip() == "1":
            send_alert(
                "收盘补采与回测更新完成",
                f"交易日 {target_end} 历史行情与回测数据已更新",
                level="info",
                details={
                    "目标交易日": target_end,
                    "Put标的数": summary["putsUpdated"],
                    "Call标的数": summary["callsUpdated"],
                    "宽基回测天数": broad_days,
                    "回测交易日数": sector_days,
                    "Wheel标的数": wheel_syms,
                },
                dedupe_key="post-close-job",
                store=store,
                now=now_et,
            )
        print(f"[collector:post-close] done end={target_end} broad_days={broad_days} sector_days={sector_days} wheel_syms={wheel_syms}", flush=True)
        return summary
    except Exception as exc:
        send_alert(
            "收盘补采/回测任务失败",
            f"{type(exc).__name__}: {str(exc)[:180]}",
            level="error",
            details={"date": str(now_et.date())},
            dedupe_key="post-close-job",
            store=store,
            now=now_et,
        )
        raise


def export_static_site(store: Any, ui_dir: Path, out_dir: Path) -> dict[str, Any]:
    """Assemble static GitHub Pages / CDN site directory from built UI + latest store artifacts."""
    import shutil

    out_dir.mkdir(parents=True, exist_ok=True)
    # Copy built SPA assets (options.html -> index.html + assets/*).
    html_src = ui_dir / "options.html"
    if not html_src.exists():
        html_src = ui_dir / "index.html"
    if not html_src.exists():
        raise FileNotFoundError(f"Built UI HTML not found in {ui_dir}")
    shutil.copy2(html_src, out_dir / "index.html")
    shutil.copy2(html_src, out_dir / "options.html")
    assets_src = ui_dir / "assets"
    if assets_src.exists():
        assets_dst = out_dir / "assets"
        if assets_dst.exists():
            shutil.rmtree(assets_dst)
        shutil.copytree(assets_src, assets_dst)

    # Export live status & snapshot.
    snap_bytes = store.read_bytes(LIVE_SNAPSHOT_KEY)
    status = store.read_json(LIVE_STATUS_KEY, default=None) or {
        "version": "",
        "active": None,
        "next": None,
        "running": False,
        "retryAfter": 0,
        "error": "等待首次云端采集（请先在仓库 Settings -> Secrets 配置 Alpaca Paper API 密钥）",
    }
    status = dict(status, mode="static")
    # Seed the public calendar on UI deployments, even before the first live run.
    if os.environ.get("SEED_SESSIONS") == "1":
        hours = with_retry(lambda: calendar(datetime.now(NY).date(), credentials(ROOT / "alpaca.env")))
        status["sessions"] = [[a.isoformat(), b.isoformat()] for a, b in hours]
    if snap_bytes is not None:
        (out_dir / "snapshot.json").write_bytes(snap_bytes)
        if not status.get("regime"):
            try:
                status["regime"] = compute_market_regime(store, json.loads(snap_bytes.decode("utf-8")))
            except Exception:
                pass

    # Export historical/backtest JSON artifacts.
    exported_artifacts = []
    for name in (
        "broad.json",
        "wheel.json",
        "sector.json",
        "replay-spy.json",
        "replay-qqq.json",
        "replay-iwm.json",
        "benchmarks.json",
        "long-spy.json",
        "long-qqq.json",
    ):
        raw = store.read_bytes(f"artifacts/{name}")
        if raw is None:
            raw = store.read_bytes(name)
        if raw is not None:
            (out_dir / name).write_bytes(raw)
            exported_artifacts.append(name)

    # Export Parquet archive index metadata.
    archive_keys = [k for k in store.list_keys("archive/intraday") if k.endswith(".parquet")]
    by_day: dict[str, list[str]] = {}
    for k in archive_keys:
        parts = k.split("/")
        day = next((p.split("=", 1)[1] for p in parts if p.startswith("date=")), "unknown")
        by_day.setdefault(day, []).append(parts[-1])
    # Count actual regular-session files only, excluding forced overnight snapshots.
    status["archiveSlots"] = {}
    for start, end in status.get("sessions", []):
        day = start[:10]
        files = set(by_day.get(day, []))
        slot = datetime.fromisoformat(start)
        found = []
        while slot < datetime.fromisoformat(end):
            if f"snap_{slot:%H%M}.parquet" in files:
                found.append(slot.strftime("%H:%M"))
            slot += timedelta(minutes=30)
        status["archiveSlots"][day] = found
    (out_dir / "status.json").write_bytes(encode(status))
    archive_index = {
        "store": store.kind,
        "totalFiles": len(archive_keys),
        "days": [
            {"date": d, "count": len(files), "latest": files[-1]}
            for d, files in sorted(by_day.items(), reverse=True)[:90]
        ],
    }
    (out_dir / "archive-index.json").write_bytes(encode(archive_index))
    (out_dir / ".nojekyll").write_text("")

    result = {
        "outDir": str(out_dir),
        "hasSnapshot": snap_bytes is not None,
        "artifacts": exported_artifacts,
        "archiveFiles": len(archive_keys),
    }
    print(f"[collector:export-site] {json.dumps(result, ensure_ascii=False)}", flush=True)
    return result


def run_verify(store: Any) -> dict[str, Any]:
    """Verify live snapshot, Parquet archives via DuckDB, and historical artifacts."""
    status = store.read_json(LIVE_STATUS_KEY, default={}) or {}
    archive_keys = [k for k in store.list_keys("archive/intraday") if k.endswith(".parquet")]
    duckdb_summary = []
    if archive_keys:
        duckdb_summary = query_parquet_archive(
            store,
            "SELECT date, count(*) AS rows, count(DISTINCT symbol) AS symbols "
            "FROM read_parquet('{glob}', hive_partitioning=true) "
            "GROUP BY date ORDER BY date DESC LIMIT 10",
            prefix="archive/intraday",
        )
    artifacts = {
        name: store.exists(f"artifacts/{name}") or store.exists(name)
        for name in ("sector.json", "wheel.json", "benchmarks.json", "replay-spy.json", "replay-qqq.json", "replay-iwm.json")
    }
    report = {
        "store": store.kind,
        "liveStatus": status,
        "archiveFileCount": len(archive_keys),
        "recentArchiveDays": duckdb_summary,
        "artifacts": artifacts,
    }
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Decoupled US options collector and DuckDB analytics CLI.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_intra = sub.add_parser("intraday", help="Run 5-min intraday refresh + 30-min Parquet archive.")
    p_intra.add_argument("--force", action="store_true", help="Force collection even outside regular trading hours.")
    p_intra.add_argument("--archive-interval", type=int, default=30, help="Archive interval in minutes (default: 30).")

    p_post = sub.add_parser("post-close", help="Run daily post-close historical backfill and backtest rebuild.")
    p_post.add_argument("--end", default=None, help="Explicit end date YYYY-MM-DD.")
    p_post.add_argument("--force", action="store_true", help="Run even on non-trading days / before close buffer.")
    p_post.add_argument("--skip-backtest", action="store_true", help="Only sync historical bars without rebuilding JSONs.")

    p_back = sub.add_parser("backfill", help="Manual historical backfill for a date range.")
    p_back.add_argument("--start", default=sector_data.START, help="Start date YYYY-MM-DD.")
    p_back.add_argument("--end", required=True, help="End date YYYY-MM-DD.")
    p_back.add_argument("--calls", action="store_true", help="Also sync Calls and corporate actions.")
    p_back.add_argument("--force", action="store_true", help="Ignore existing watermarks and re-fetch.")

    p_exp = sub.add_parser("export-site", help="Assemble static GitHub Pages site from built UI and stored JSONs.")
    p_exp.add_argument("--ui-dir", required=True, help="Directory containing built options UI.")
    p_exp.add_argument("--out-dir", required=True, help="Output directory for static site deployment.")

    p_query = sub.add_parser("query", help="Run DuckDB SQL over Parquet archive.")
    p_query.add_argument("sql", help="SQL query using {glob} placeholder for Parquet glob path.")
    p_query.add_argument("--prefix", default="archive/intraday", help="Storage prefix containing Parquet files.")

    sub.add_parser("verify", help="Verify live snapshot, Parquet archives via DuckDB, and artifacts.")

    args = parser.parse_args(argv)
    store = open_store()

    if args.cmd == "intraday":
        run_intraday(store, force=args.force, archive_interval_minutes=args.archive_interval)
        return 0
    if args.cmd == "post-close":
        run_post_close(store, end=args.end, force=args.force, skip_backtest=args.skip_backtest)
        return 0
    if args.cmd == "backfill":
        hdrs = credentials(ROOT / "alpaca.env")
        sector_data.sync_all(hdrs, calls=False, start=args.start, end=args.end, store=store, force=args.force)
        if args.calls:
            sector_data.sync_all(hdrs, calls=True, start=args.start, end=args.end, store=store, force=args.force)
        return 0
    if args.cmd == "export-site":
        export_static_site(store, Path(args.ui_dir), Path(args.out_dir))
        return 0
    if args.cmd == "query":
        rows = query_parquet_archive(store, args.sql, prefix=args.prefix)
        print(json.dumps(rows, ensure_ascii=False, indent=2), flush=True)
        return 0
    if args.cmd == "verify":
        run_verify(store)
        return 0
    return 2


if __name__ == "__main__":
    sys.exit(main())
