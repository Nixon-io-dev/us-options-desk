"""Serve the built options UI and sanitized, refreshable option snapshots (local or decoupled cloud mode)."""
import argparse
import base64
import csv
import hmac
import json
import math
import os
import threading
import time
from datetime import date, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from alpaca_chain import NY, eastern_time
from refresh import CACHE, COOLDOWN, EXTRA, Refresh, encode
from snapshot import ROOT, SYMBOLS
from storage import open_store

BUILD = Path(__file__).resolve().parents[1] / "web" / "dist"
ARTIFACT_PATHS = (
    "/wheel.json",
    "/sector.json",
    "/replay-spy.json",
    "/replay-qqq.json",
    "/replay-iwm.json",
    "/benchmarks.json",
    "/long-spy.json",
    "/long-qqq.json",
)


def load_snapshot(folder):
    calls, far = [], []
    rows, prices, codes = [], {}, set()
    day = source = None
    latest, price_times = {}, {}
    updated = datetime.fromtimestamp((folder / "contracts.csv").stat().st_mtime, NY)
    with (folder / "contracts.csv").open() as stream:
        for r in csv.DictReader(stream):
            if r["side"] not in ("Put", "Call") or r["status"] != "two_sided":
                continue
            call = r["side"] == "Call"
            symbol = r["symbol"]
            day = day or date.fromisoformat(r["date"])
            source = source or r.get("source", "archive")
            if source != r.get("source", "archive") or source not in ("archive", "iexTrade", "iexDaily"):
                raise ValueError("unknown price source")
            if source != "archive":
                stamp = eastern_time(r["price_time"])
                if stamp.date() != day:
                    raise ValueError("wrong reference day")
                if source == "iexTrade":
                    price_times[symbol] = stamp.isoformat(timespec="seconds")
            expiry = date.fromisoformat(r["expiry"])
            quote = eastern_time(r["quote_time"])
            dte = (expiry - day).days
            close, strike, bid, ask = (float(r[key]) for key in ("close", "strike", "bid", "ask"))
            code = f"{symbol}{expiry:%y%m%d}{r['side'][0]}{round(strike*1000):08d}"
            if (
                r["feed"] != "alpaca_indicative"
                or symbol not in SYMBOLS + EXTRA
                or code in codes
                or code != r["code"]
                or day.isoformat() != r["date"]
                or quote.date() != day
                or dte != int(r["dte"])
                or prices.setdefault(symbol, close) != close
                or not 0 < bid <= ask
                or not all(0 < x < math.inf for x in (close, strike, bid, ask))
            ):
                raise ValueError(f"Invalid or duplicate quote: {code}")
            codes.add(code)
            long_call = call and strike < close and symbol in ("SPY", "QQQ") and 135 <= dte <= 630
            put_ok = (not call) and dte >= 0 and strike <= close * 1.08
            call_ok = call and dte > 0 and strike > close
            if not (long_call or put_ok or call_ok):
                continue
            timestamp = quote.isoformat(timespec="seconds")
            if not call:
                latest[symbol] = max(latest.get(symbol, ""), timestamp)
            (far if long_call else calls if call else rows).append(
                dict(
                    symbol=symbol,
                    expiry=r["expiry"],
                    dte=dte,
                    strike=strike,
                    bid=bid,
                    ask=ask,
                    code=code,
                    timestamp=timestamp,
                    bidSize=int(r["bid_size"]) if r.get("bid_size") else None,
                    volume=int(r["day_volume"]) if r.get("day_volume") else None,
                    trades=int(r["day_trades"]) if r.get("day_trades") else None,
                    time=quote.strftime("%H:%M:%S"),
                    delta=float(r["delta"]) if r["delta"] else None,
                    iv=float(r["iv"]) if r["iv"] else None,
                )
            )
    required = (set(SYMBOLS) & {"SPY", "QQQ"}) or set(SYMBOLS)
    if not required.issubset(latest):
        raise ValueError("Expected core broad ETF samples")
    return dict(
        day=str(day),
        updated=updated.isoformat(),
        latest=latest,
        source=source,
        priceTimes=price_times,
        prices={s: prices[s] for s in SYMBOLS + EXTRA if s in latest},
        farCalls=far,
        calls=[c for c in calls if c["symbol"] in latest],
        puts=rows,
    )


def latest():
    files = list(ROOT.glob("alpaca-*/contracts.csv")) + list(CACHE.glob("contracts.csv"))
    for file in sorted(files, key=lambda f: f.stat().st_mtime, reverse=True):
        try:
            return load_snapshot(file.parent)
        except (ValueError, KeyError, TypeError, OSError) as error:
            print(f"Skipping {file.parent.name}: {error}", flush=True)
    raise ValueError("No complete snapshot. Run make us-options-alpaca first.")


def _load_ui_assets(ui_dir: Path) -> dict[str, tuple[str, bytes]]:
    assets: dict[str, tuple[str, bytes]] = {
        "/": ("text/html; charset=utf-8", (ui_dir / "options.html").read_bytes()),
    }
    assets_dir = ui_dir / "assets"
    if assets_dir.exists():
        for path in assets_dir.glob("*"):
            if path.suffix in (".js", ".css"):
                assets["/assets/" + path.name] = (
                    "text/javascript; charset=utf-8" if path.suffix == ".js" else "text/css; charset=utf-8",
                    path.read_bytes(),
                )
    return assets


class CloudDataProvider:
    """Read-only, TTL-cached data provider decoupled from background collector jobs."""

    def __init__(
        self,
        store: Any,
        *,
        status_ttl: float = 15.0,
        snapshot_ttl: float = 30.0,
        artifact_ttl: float = 300.0,
        allow_manual_refresh: bool = False,
    ):
        self.store = store
        self.status_ttl = status_ttl
        self.snapshot_ttl = snapshot_ttl
        self.artifact_ttl = artifact_ttl
        self.allow_manual_refresh = allow_manual_refresh
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, Any]] = {}
        self._last_manual: float = 0.0
        self._manual_running = False

    def _get_cached(self, key: str, ttl: float, loader):
        now = time.monotonic()
        with self._lock:
            hit = self._cache.get(key)
            if hit is not None and now - hit[0] < ttl:
                return hit[1]
        value = loader()
        with self._lock:
            self._cache[key] = (now, value)
        return value

    def invalidate_live(self) -> None:
        with self._lock:
            self._cache.pop("live/status.json", None)
            self._cache.pop("live/snapshot.json", None)

    def get_status(self) -> dict[str, Any]:
        def _load():
            raw = self.store.read_json("live/status.json", default=None)
            if raw is None:
                snap = self.store.read_json("live/snapshot.json", default=None)
                return {
                    "version": snap["updated"] if snap else "",
                    "active": None,
                    "next": None,
                    "running": False,
                    "retryAfter": 0,
                    "error": "" if snap else "尚未完成首次云端采集，请等待定时任务执行",
                    "mode": "cloud",
                }
            return raw

        status = dict(self._get_cached("live/status.json", self.status_ttl, _load))
        with self._lock:
            if self._manual_running:
                status["running"] = True
            elapsed = time.monotonic() - self._last_manual
            if self._last_manual and elapsed < COOLDOWN.total_seconds():
                status["retryAfter"] = max(
                    int(status.get("retryAfter", 0)),
                    int(COOLDOWN.total_seconds() - elapsed + 0.99),
                )
        return status

    def get_snapshot_bytes(self) -> bytes | None:
        # Check current status version so snapshot cache updates immediately after a new collector run.
        status = self.get_status()
        ver = status.get("version", "")
        with self._lock:
            cached = self._cache.get("live/snapshot.json")
            if cached is not None:
                ts, (cached_ver, body) = cached
                if body is not None and cached_ver == ver and (time.monotonic() - ts) < self.snapshot_ttl:
                    return body
        body = self.store.read_bytes("live/snapshot.json")
        with self._lock:
            self._cache["live/snapshot.json"] = (time.monotonic(), (ver, body))
        return body

    def get_artifact_bytes(self, name: str) -> bytes | None:
        clean = name.lstrip("/")

        def _load():
            for key in (f"artifacts/{clean}", clean):
                raw = self.store.read_bytes(key)
                if raw is not None:
                    return raw
            return None

        return self._get_cached(f"artifact:{clean}", self.artifact_ttl, _load)

    def get_archive_index(self) -> dict[str, Any]:
        def _load():
            keys = [k for k in self.store.list_keys("archive/intraday") if k.endswith(".parquet")]
            by_day: dict[str, list[str]] = {}
            for k in keys:
                parts = k.split("/")
                day = next((p.split("=", 1)[1] for p in parts if p.startswith("date=")), "unknown")
                by_day.setdefault(day, []).append(parts[-1])
            return {
                "totalFiles": len(keys),
                "days": [
                    {"date": d, "count": len(files), "latest": files[-1]}
                    for d, files in sorted(by_day.items(), reverse=True)[:60]
                ],
            }

        return self._get_cached("archive:index", self.artifact_ttl, _load)

    def trigger_manual_refresh(self) -> dict[str, Any]:
        if not self.allow_manual_refresh:
            status = self.get_status()
            status["retryAfter"] = max(int(status.get("retryAfter", 0)), 30)
            return status

        now_mono = time.monotonic()
        with self._lock:
            if self._manual_running or (self._last_manual and now_mono - self._last_manual < COOLDOWN.total_seconds()):
                return self.get_status()
            self._manual_running = True
            self._last_manual = now_mono

        def _bg():
            try:
                import collector

                collector.run_intraday(self.store, force=True)
            except Exception as exc:
                print(f"[desk:cloud] manual refresh failed: {type(exc).__name__}", flush=True)
            finally:
                with self._lock:
                    self._manual_running = False
                self.invalidate_live()

        threading.Thread(target=_bg, daemon=True).start()
        return self.get_status()


def _check_basic_auth(header_value: str | None, expected_user: str, expected_pass: str) -> bool:
    if not expected_user or not expected_pass:
        return True
    if not header_value or not header_value.startswith("Basic "):
        return False
    try:
        decoded = base64.b64decode(header_value[6:].strip()).decode("utf-8")
    except Exception:
        return False
    user, sep, pwd = decoded.partition(":")
    if not sep:
        return False
    return hmac.compare_digest(user, expected_user) and hmac.compare_digest(pwd, expected_pass)


def make_cloud_handler(
    provider: CloudDataProvider,
    assets: dict[str, tuple[str, bytes]],
    *,
    auth_user: str = "",
    auth_pass: str = "",
):
    """Build an HTTP handler class for decoupled cloud read-only serving."""

    class CloudHandler(BaseHTTPRequestHandler):
        def _authorized(self) -> bool:
            if _check_basic_auth(self.headers.get("Authorization"), auth_user, auth_pass):
                return True
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Basic realm="US Options Desk"')
            self.send_header("Content-Length", "0")
            self.end_headers()
            return False

        def _same_origin_post(self) -> bool:
            if self.headers.get("X-Desk-Refresh") != "1":
                return False
            origin = self.headers.get("Origin")
            host = self.headers.get("Host")
            if origin and host:
                parsed = urlsplit(origin)
                if parsed.netloc != host:
                    return False
            return True

        def do_POST(self):
            if not self._authorized():
                return
            if not self._same_origin_post():
                return self.send_error(403)
            if urlsplit(self.path).path != "/refresh":
                return self.send_error(404)
            self.reply("application/json", encode(provider.trigger_manual_refresh()))

        def do_GET(self):
            path = urlsplit(self.path).path
            if path == "/healthz":
                payload = encode({"status": "ok", "mode": "cloud", "store": provider.store.kind})
                return self.reply("application/json", payload)
            if not self._authorized():
                return
            if path in ARTIFACT_PATHS:
                body = provider.get_artifact_bytes(path[1:])
                if body is None:
                    return self.send_error(404)
                return self.reply("application/json", body)
            if path == "/snapshot.json":
                body = provider.get_snapshot_bytes()
                if body is None:
                    return self.send_error(503, "Snapshot not ready yet")
                return self.reply("application/json", body)
            if path == "/status.json":
                return self.reply("application/json", encode(provider.get_status()))
            if path == "/api/archive/dates":
                return self.reply("application/json", encode(provider.get_archive_index()))
            if path not in assets:
                return self.send_error(404)
            self.reply(*assets[path])

        def log_request(self, code="-", size="-"):
            if self.path not in ("/status.json", "/healthz"):
                super().log_request(code, size)

        def reply(self, mime, body):
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    return CloudHandler


def serve_cloud(host: str, port: int, *, ui_dir: Path | None = None, store: Any = None):
    ui_path = Path(ui_dir or os.environ.get("US_OPTIONS_UI_DIR") or BUILD)
    assets = _load_ui_assets(ui_path)
    active_store = store or open_store()
    allow_manual = os.environ.get("DESK_ALLOW_MANUAL_REFRESH", "0").strip() == "1"
    provider = CloudDataProvider(active_store, allow_manual_refresh=allow_manual)
    auth_user = os.environ.get("DESK_AUTH_USER", "").strip()
    auth_pass = os.environ.get("DESK_AUTH_PASS", "").strip()
    handler_cls = make_cloud_handler(provider, assets, auth_user=auth_user, auth_pass=auth_pass)

    with ThreadingHTTPServer((host, port), handler_cls) as server:
        print(
            f"[desk:cloud] http://{host}:{port} · store={active_store.kind} · auth={'basic' if auth_user and auth_pass else 'none'}",
            flush=True,
        )
        server.serve_forever()


def serve(port):
    snapshot = latest()
    feed = Refresh(snapshot, load_snapshot)
    assets = _load_ui_assets(BUILD)

    class Handler(BaseHTTPRequestHandler):
        def local(self):
            return self.headers.get("Host") in {f"127.0.0.1:{port}", f"localhost:{port}"}

        def do_POST(self):
            if (
                not self.local()
                or self.headers.get("Origin") != "http://" + self.headers["Host"]
                or self.headers.get("X-Desk-Refresh") != "1"
            ):
                return self.send_error(403)
            if self.path != "/refresh":
                return self.send_error(404)
            self.reply("application/json", encode(feed.status(datetime.now(NY), manual=True)))

        def do_GET(self):
            if not self.local():
                return self.send_error(403)
            path = urlsplit(self.path).path
            if path in ARTIFACT_PATHS:
                try:
                    body = (ROOT / path[1:]).read_bytes()
                except FileNotFoundError:
                    return self.send_error(404)
                return self.reply("application/json", body)
            if path == "/snapshot.json":
                return self.reply("application/json", feed.body)
            if path == "/status.json":
                return self.reply("application/json", encode(feed.status(datetime.now(NY))))
            if path not in assets:
                return self.send_error(404)
            self.reply(*assets[path])

        def log_request(self, code="-", size="-"):
            if self.path != "/status.json":
                super().log_request(code, size)

        def reply(self, mime, body):
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", port), Handler) as server:
        print(
            f"http://127.0.0.1:{port} · {snapshot['day']} · {len(snapshot['puts'])} OTM puts", flush=True
        )
        threading.Thread(target=feed.run, daemon=True).start()
        server.serve_forever()


if __name__ == "__main__":
    cloud_env = (
        os.environ.get("US_OPTIONS_MODE", "").strip().lower() == "cloud"
        or bool(os.environ.get("US_OPTIONS_GCS_BUCKET", "").strip())
        or bool(os.environ.get("PORT", "").strip())
    )
    default_port = int(os.environ.get("PORT", "8080" if cloud_env else "5186"))
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=default_port)
    parser.add_argument("--host", default="0.0.0.0" if cloud_env else "127.0.0.1")
    parser.add_argument("--cloud", action="store_true", default=cloud_env)
    args = parser.parse_args()
    if args.cloud:
        serve_cloud(args.host, args.port)
    else:
        serve(args.port)
