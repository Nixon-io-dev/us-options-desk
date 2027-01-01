"""End-to-end unit tests for decoupled US options Parquet/DuckDB/GCS collector and cloud desk."""
import base64
import json
import os
import tempfile
import threading
import unittest
from datetime import datetime, timedelta
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import collector
import desk
import notify
import sector_data
import sector_history
import storage
import wheel_history
from alpaca_chain import NY, FeedError


def et(day, hour, minute=0):
    return datetime(2026, 12, day, hour, minute, tzinfo=NY)


HOURS = [(et(day, 9, 30), et(day, 16, 0)) for day in (23, 24, 28, 29)]


def sample_rows(day="2026-12-28", quote_time="2026-12-28T15:00:00Z", price_time="2026-12-28T14:59:00Z"):
    rows = []
    for s in desk.SYMBOLS:
        rows.append(
            dict(
                symbol=s,
                date=day,
                close="280.38",
                expiry="2027-01-15",
                dte="18",
                side="Put",
                strike="270",
                bid="1.6",
                ask="1.75",
                mid="1.675",
                spread_pct="8.96",
                status="two_sided",
                delta="-0.2109",
                gamma="0.01",
                theta="-0.05",
                vega="0.12",
                rho="-0.02",
                iv="0.2143",
                bid_size="25",
                day_volume="120",
                day_trades="14",
                code=f"{s}270115P00270000",
                feed="alpaca_indicative",
                quote_time=quote_time,
                source="iexTrade",
                price_time=price_time,
            )
        )
    return rows


class FakeBlob:
    def __init__(self, bucket_data: dict[str, bytes], name: str):
        self._data = bucket_data
        self.name = name

    def exists(self) -> bool:
        return self.name in self._data

    def download_as_bytes(self) -> bytes:
        return self._data[self.name]

    def upload_from_string(self, data: bytes | str, content_type: str = "") -> None:
        self._data[self.name] = data.encode("utf-8") if isinstance(data, str) else bytes(data)

    def upload_from_filename(self, filename: str, content_type: str = "") -> None:
        self._data[self.name] = Path(filename).read_bytes()


class FakeGcsClient:
    def __init__(self):
        self.objects: dict[str, bytes] = {}

    def bucket(self, name: str):
        client = self

        class _Bucket:
            def blob(self, key: str):
                return FakeBlob(client.objects, key)

        return _Bucket()

    def list_blobs(self, bucket_name: str, prefix: str = ""):
        return [FakeBlob(self.objects, k) for k in sorted(self.objects) if k.startswith(prefix)]


class TestStorageAndDuckDB(unittest.TestCase):
    def test_local_parquet_zstd_and_duckdb_query(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = storage.LocalStore(Path(tmp))
            rows = [dict(r, captured_at="2026-12-28T10:00:00-05:00") for r in sample_rows()]
            key = "archive/intraday/date=2026-12-28/snap_1000.parquet"
            st.write_parquet(key, rows, storage.INTRADAY_COLUMNS)
            loaded = st.read_parquet(key)
            self.assertEqual(len(loaded), len(desk.SYMBOLS))
            self.assertEqual(loaded[0]["symbol"], desk.SYMBOLS[0])

            agg = storage.query_parquet_archive(
                st,
                "SELECT date, count(*) AS cnt, count(DISTINCT symbol) AS syms "
                "FROM read_parquet('{glob}', hive_partitioning=true) GROUP BY date",
            )
            self.assertEqual(len(agg), 1)
            self.assertEqual(agg[0]["date"], "2026-12-28")
            self.assertEqual(agg[0]["cnt"], len(desk.SYMBOLS))
            self.assertEqual(agg[0]["syms"], len(desk.SYMBOLS))

            with self.assertRaises(ValueError):
                st.path_for("../escape.txt")

    def test_gcs_store_parquet_roundtrip(self):
        with tempfile.TemporaryDirectory() as tmp:
            fake = FakeGcsClient()
            st = storage.GcsStore("test-bucket", prefix="us-options", cache_dir=Path(tmp), client=fake)
            rows = [dict(r, captured_at="2026-12-28T10:30:00-05:00") for r in sample_rows()]
            uri = st.write_parquet("archive/intraday/date=2026-12-28/snap_1030.parquet", rows, storage.INTRADAY_COLUMNS)
            self.assertEqual(uri, "gs://test-bucket/us-options/archive/intraday/date=2026-12-28/snap_1030.parquet")
            self.assertTrue(st.exists("archive/intraday/date=2026-12-28/snap_1030.parquet"))
            self.assertEqual(st.list_keys("archive/intraday"), ["archive/intraday/date=2026-12-28/snap_1030.parquet"])
            loaded = st.read_parquet("archive/intraday/date=2026-12-28/snap_1030.parquet")
            self.assertEqual(len(loaded), len(desk.SYMBOLS))


class TestNotifyAndRetry(unittest.TestCase):
    def test_retry_exponential_and_fatal_short_circuit(self):
        calls = []

        def flaky():
            calls.append(1)
            if len(calls) < 3:
                raise FeedError("HTTP 429")
            return "ok"

        self.assertEqual(notify.with_retry(flaky, attempts=3, base_delay=0.01, sleep=lambda _: None), "ok")
        self.assertEqual(len(calls), 3)

        fatal_calls = []

        def auth_fail():
            fatal_calls.append(1)
            raise FeedError("HTTP 401")

        with self.assertRaises(FeedError):
            notify.with_retry(
                auth_fail,
                attempts=3,
                is_fatal=lambda e: str(e) == "HTTP 401",
                sleep=lambda _: None,
            )
        self.assertEqual(len(fatal_calls), 1)

    def test_alert_cooldown_and_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = storage.LocalStore(Path(tmp))
            sent = []
            with patch.dict(os.environ, {"FEISHU_WEBHOOK_URL": "https://example.invalid/hook", "FEISHU_WEBHOOK_SECRET": "sec"}):
                with patch.object(notify, "_post_json", side_effect=lambda url, payload: sent.append(payload) or True):
                    t0 = et(28, 10, 0)
                    self.assertTrue(
                        notify.send_alert("Fail", "err1", level="error", dedupe_key="k1", store=st, cooldown_minutes=30, now=t0)
                    )
                    # Suppressed inside cooldown window.
                    self.assertFalse(
                        notify.send_alert("Fail", "err2", level="error", dedupe_key="k1", store=st, cooldown_minutes=30, now=t0 + timedelta(minutes=10))
                    )
                    # Recovery alert fires once when active.
                    self.assertTrue(
                        notify.send_alert("Recovered", "ok", level="recovery", dedupe_key="k1", store=st, now=t0 + timedelta(minutes=15))
                    )
                    # Second recovery is suppressed because incident is closed.
                    self.assertFalse(
                        notify.send_alert("Recovered", "ok", level="recovery", dedupe_key="k1", store=st, now=t0 + timedelta(minutes=20))
                    )
            self.assertEqual(len(sent), 2)
            self.assertIn("sign", sent[0])


class TestCollectorIntradayAndPostClose(unittest.TestCase):
    def test_intraday_5m_and_30m_idempotent_archive(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = storage.LocalStore(Path(tmp))
            with patch.object(collector, "calendar", return_value=HOURS), patch.object(
                collector, "collect", return_value=sample_rows()
            ):
                # Closed market skips cleanly.
                closed = collector.run_intraday(st, now=et(28, 8, 0), headers={})
                self.assertTrue(closed["skipped"])
                self.assertFalse(st.exists("live/snapshot.json"))

                # 10:00 writes live + 1000 archive.
                r1 = collector.run_intraday(st, now=et(28, 10, 0), headers={})
                self.assertFalse(r1["skipped"])
                self.assertEqual(r1["archived"], "archive/intraday/date=2026-12-28/snap_1000.parquet")

                repeat = collector.run_intraday(st, now=et(28, 10, 4), headers={})
                self.assertTrue(repeat["republish"])
                self.assertEqual(st.read_json("live/status.json")["collectionSlots"], ["10:00"])

                # 10:05 updates live but does NOT overwrite 1000 archive.
                with patch.object(
                    collector,
                    "collect",
                    return_value=sample_rows(quote_time="2026-12-28T15:05:00Z", price_time="2026-12-28T15:04:00Z"),
                ):
                    r2 = collector.run_intraday(st, now=et(28, 10, 5), headers={})
                    self.assertIsNone(r2["archived"])

                # 10:30 writes new 1030 archive.
                with patch.object(
                    collector,
                    "collect",
                    return_value=sample_rows(quote_time="2026-12-28T15:30:00Z", price_time="2026-12-28T15:29:00Z"),
                ):
                    r3 = collector.run_intraday(st, now=et(28, 10, 30), headers={})
                    self.assertEqual(r3["archived"], "archive/intraday/date=2026-12-28/snap_1030.parquet")

                collector.run_intraday(st, now=et(28, 16, 1), headers={})
                status = st.read_json("live/status.json")
                self.assertEqual(status["collectionSlots"], ["10:00", "10:05", "10:30"])
                self.assertEqual(status["collectionDay"], "2026-12-28")
                self.assertFalse(status["active"])
                report = collector.run_verify(st)
                self.assertEqual(report["archiveFileCount"], 2)
                self.assertEqual(report["recentArchiveDays"][0]["rows"], len(desk.SYMBOLS) * 2)

    def test_intraday_failure_preserves_snapshot_and_alerts(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = storage.LocalStore(Path(tmp))
            with patch.object(collector, "calendar", return_value=HOURS), patch.object(
                collector, "collect", return_value=sample_rows()
            ):
                collector.run_intraday(st, now=et(28, 10, 0), headers={})
            good_snapshot = st.read_bytes("live/snapshot.json")

            alerts = []
            with patch.object(collector, "calendar", return_value=HOURS), patch.object(
                collector, "collect", side_effect=FeedError("HTTP 429")
            ), patch.object(collector, "with_retry", side_effect=lambda fn, **kw: fn()), patch.object(
                collector, "send_alert", side_effect=lambda *a, **kw: alerts.append((a, kw)) or True
            ):
                with self.assertRaises(FeedError):
                    collector.run_intraday(st, now=et(28, 10, 5), headers={})
                # 1st transient failure does not spam yet.
                self.assertEqual(len(alerts), 0)
                with self.assertRaises(FeedError):
                    collector.run_intraday(st, now=et(28, 10, 10), headers={})
                # 2nd consecutive failure alerts.
                self.assertEqual(len(alerts), 1)
                self.assertEqual(alerts[0][1]["level"], "error")

            # Good snapshot is untouched.
            self.assertEqual(st.read_bytes("live/snapshot.json"), good_snapshot)

    def test_sector_and_wheel_build_from_parquet(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = storage.LocalStore(Path(tmp))
            dates = ["2024-03-01", "2024-03-04", "2024-03-05", "2024-03-06"]
            # Write BOXX + 1 symbol Parquet bars for fast deterministic test.
            st.write_parquet(
                sector_data.stock_parquet_key("BOXX"),
                [{"symbol": "BOXX", "date": d, "raw_close": 100.0 + i, "adj_close": 100.0 + i} for i, d in enumerate(dates)],
                storage.STOCK_BAR_COLUMNS,
            )
            st.write_parquet(
                sector_data.stock_parquet_key("XLF"),
                [{"symbol": "XLF", "date": d, "raw_close": 40.0, "adj_close": 40.0} for d in dates],
                storage.STOCK_BAR_COLUMNS,
            )
            st.write_parquet(
                sector_data.holding_parquet_key(),
                [{"symbol": "XLF", "date": d, "adj_close": 40.0 + i} for i, d in enumerate(dates)],
                storage.HOLDING_COLUMNS,
            )
            st.write_parquet(
                sector_data.option_parquet_key("XLF", call=False),
                [
                    {
                        "symbol": "XLF",
                        "side": "Put",
                        "code": "XLF240405P00038000",
                        "expiry": "2024-04-05",
                        "strike": 38.0,
                        "date": d,
                        "close": 0.65,
                        "volume": 50,
                        "trades": 10,
                    }
                    for d in dates
                ],
                storage.OPTION_BAR_COLUMNS,
            )
            st.write_parquet(
                sector_data.option_parquet_key("XLF", call=True),
                [
                    {
                        "symbol": "XLF",
                        "side": "Call",
                        "code": "XLF240405C00042000",
                        "expiry": "2024-04-05",
                        "strike": 42.0,
                        "date": d,
                        "close": 0.60,
                        "volume": 50,
                        "trades": 10,
                    }
                    for d in dates
                ],
                storage.OPTION_BAR_COLUMNS,
            )
            st.write_json(
                sector_data.actions_json_key(),
                {
                    "cash_dividends": [{"symbol": "XLF", "ex_date": "2024-03-04", "rate": 0.22, "payable_date": "2024-03-15"}],
                    "forward_splits": [],
                },
            )

            with patch.object(sector_history, "SYMS", ["XLF"]), patch.object(wheel_history, "WHEEL", ("XLF",)):
                sec = sector_history.build(store=st)
                self.assertEqual(sorted(sec["prices"]), dates)
                self.assertTrue(st.exists("artifacts/sector.json"))
                whl = wheel_history.build(store=st)
                self.assertIn("XLF", whl)
                self.assertEqual(whl["XLF"]["2024-03-04"]["dividend"], 0.22)
                self.assertTrue(st.exists("artifacts/wheel.json"))


class TestCloudDeskServer(unittest.TestCase):
    def test_cloud_http_endpoints_and_basic_auth(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = storage.LocalStore(Path(tmp))
            with patch.object(collector, "calendar", return_value=HOURS), patch.object(
                collector, "collect", return_value=sample_rows()
            ):
                collector.run_intraday(st, now=et(28, 10, 0), headers={})
            st.write_json("artifacts/sector.json", {"ok": True})

            assets = {"/": ("text/html; charset=utf-8", b"<html>options</html>")}
            provider = desk.CloudDataProvider(st, status_ttl=60, snapshot_ttl=60, artifact_ttl=60)
            handler_cls = desk.make_cloud_handler(provider, assets, auth_user="admin", auth_pass="s3cr3t")
            server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
            port = server.server_address[1]
            t = threading.Thread(target=server.serve_forever, daemon=True)
            t.start()
            try:
                # /healthz works without auth.
                with urlopen(f"http://127.0.0.1:{port}/healthz") as r:
                    self.assertEqual(r.status, 200)
                    self.assertEqual(json.load(r)["mode"], "cloud")

                # /status.json requires auth when configured.
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(f"http://127.0.0.1:{port}/status.json")
                self.assertEqual(ctx.exception.code, 401)

                auth = "Basic " + base64.b64encode(b"admin:s3cr3t").decode("ascii")
                for path in ("/", "/status.json", "/snapshot.json", "/sector.json", "/api/archive/dates"):
                    req = Request(f"http://127.0.0.1:{port}{path}", headers={"Authorization": auth})
                    with urlopen(req) as r:
                        self.assertEqual(r.status, 200)
                        if path == "/api/archive/dates":
                            idx = json.load(r)
                            self.assertEqual(idx["totalFiles"], 1)
            finally:
                server.shutdown()
                server.server_close()


class TestGitHubReleaseStoreAndStaticExport(unittest.TestCase):
    def test_github_release_store_parquet_duckdb_and_export_site(self):
        releases: dict[str, dict] = {}
        assets_bin: dict[int, bytes] = {}
        next_id = [100]

        def fake_req(method, url, headers, body=None, timeout=120):
            from urllib.parse import parse_qs, unquote, urlsplit

            parsed = urlsplit(url)
            path = parsed.path
            if method == "GET" and "/releases/tags/" in path:
                tag = path.rsplit("/releases/tags/", 1)[1]
                rel = releases.get(tag)
                return (200, json.dumps(rel).encode()) if rel else (404, b"{}")
            if method == "GET" and path.endswith("/releases"):
                return 200, json.dumps(list(releases.values())).encode()
            if method == "POST" and path.endswith("/releases"):
                req = json.loads(body.decode())
                tag = req["tag_name"]
                rel = {
                    "id": next_id[0],
                    "tag_name": tag,
                    "upload_url": f"https://uploads.github.com/repos/u/r/releases/{next_id[0]}/assets{{?name,label}}",
                    "assets": [],
                }
                next_id[0] += 1
                releases[tag] = rel
                return 201, json.dumps(rel).encode()
            if method == "POST" and "/assets" in path:
                rel_id = int(path.split("/releases/")[1].split("/")[0])
                name = unquote(parse_qs(parsed.query)["name"][0])
                aid = next_id[0]
                next_id[0] += 1
                assets_bin[aid] = bytes(body)
                asset = {"id": aid, "name": name, "url": f"https://api.github.com/repos/u/r/releases/assets/{aid}"}
                for rel in releases.values():
                    if rel["id"] == rel_id:
                        rel["assets"].append(asset)
                return 201, json.dumps(asset).encode()
            if method == "GET" and "/releases/assets/" in path:
                aid = int(path.rsplit("/", 1)[1])
                return (200, assets_bin[aid]) if aid in assets_bin else (404, b"")
            if method == "PATCH" and "/releases/assets/" in path:
                aid = int(path.rsplit("/", 1)[1])
                req = json.loads(body.decode())
                for rel in releases.values():
                    for asset in rel["assets"]:
                        if asset["id"] == aid:
                            asset["name"] = req["name"]
                            return 200, json.dumps(asset).encode()
                return 404, b"{}"
            if method == "DELETE" and "/releases/assets/" in path:
                aid = int(path.rsplit("/", 1)[1])
                assets_bin.pop(aid, None)
                for rel in releases.values():
                    rel["assets"] = [a for a in rel["assets"] if a["id"] != aid]
                return 204, b""
            raise AssertionError(f"Unhandled request: {method} {url}")

        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "cache"
            st = storage.GitHubReleaseStore("u/r", "tok", cache_dir=cache, request_fn=fake_req)
            with patch.object(collector, "calendar", return_value=HOURS), patch.object(
                collector, "collect", return_value=sample_rows()
            ):
                res = collector.run_intraday(st, now=et(28, 10, 0), headers={})
            self.assertEqual(res["archived"], "archive/intraday/date=2026-12-28/snap_1000.parquet")
            self.assertIn("archive-2026-12", releases)
            self.assertIn("live-data", releases)

            # Update live status again to test safe staging replacement.
            st.write_json("artifacts/sector.json", {"books": {}, "prices": {}})
            st.write_json("artifacts/sector.json", {"books": {}, "prices": {"2026-12-28": {"BOXX": 100.0}}})
            self.assertEqual(st.read_json("artifacts/sector.json")["prices"]["2026-12-28"]["BOXX"], 100.0)
            self.assertTrue(all(not a["name"].startswith("staging__") for a in releases["live-data"]["assets"]))

            # Simulate failed staging upload (HTTP 502): existing asset must remain intact.
            def fail_upload_req(method, url, headers, body=None, timeout=120):
                if method == "POST" and "/assets" in url:
                    return 502, b"bad gateway"
                return fake_req(method, url, headers, body, timeout)

            st_fail = storage.GitHubReleaseStore("u/r", "tok", cache_dir=cache, request_fn=fail_upload_req)
            with patch("time.sleep"), self.assertRaises(RuntimeError):
                st_fail.write_json("artifacts/sector.json", {"books": {}, "prices": {"bad": True}})
            self.assertEqual(st.read_json("artifacts/sector.json")["prices"]["2026-12-28"]["BOXX"], 100.0)

            # Query archived Parquet via DuckDB from GitHubReleaseStore.
            agg = storage.query_parquet_archive(
                st,
                "SELECT date, count(*) AS cnt FROM read_parquet('{glob}', hive_partitioning=true) GROUP BY date",
            )
            self.assertEqual(agg, [{"date": "2026-12-28", "cnt": len(desk.SYMBOLS)}])

            # Export static GitHub Pages bundle.
            ui_dir = Path(tmp) / "ui"
            (ui_dir / "assets").mkdir(parents=True)
            (ui_dir / "options.html").write_text("<html>ok</html>")
            (ui_dir / "assets" / "app.js").write_text("console.log(1)")
            out_dir = Path(tmp) / "site"
            exported = collector.export_static_site(st, ui_dir, out_dir)
            self.assertTrue(exported["hasSnapshot"])
            self.assertIn("sector.json", exported["artifacts"])
            self.assertEqual(exported["archiveFiles"], 1)
            published = json.loads((out_dir / "status.json").read_text())
            self.assertEqual(published["mode"], "static")
            self.assertEqual(published["archiveSlots"]["2026-12-28"], ["10:00"])
            self.assertEqual(published["sessions"][0][0], HOURS[0][0].isoformat())
            self.assertIn("regime", published)
            self.assertTrue((out_dir / "index.html").exists())
            self.assertTrue((out_dir / ".nojekyll").exists())

    def test_post_close_does_not_write_intraday_archive_and_alerts_clear(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = storage.LocalStore(Path(tmp))
            with patch.object(collector, "calendar", return_value=HOURS), patch.object(
                collector, "collect", return_value=sample_rows()
            ):
                # Force off-hours run with archive_interval_minutes=0 (post-close behavior).
                res = collector.run_intraday(st, now=et(28, 20, 30), force=True, archive_interval_minutes=0, headers={})
            self.assertIsNone(res["archived"])
            self.assertEqual(st.list_keys("archive/intraday"), [])

            # Verify notify clears active alert on info/recovery and fixes timezone label.
            import notify

            notify.send_alert("故障", "测试", level="error", dedupe_key="post-close-job", store=st, now=et(28, 17, 0))
            self.assertTrue(st.read_json("state/alerts.json")["post-close-job"]["active"])
            notify.send_alert("日报", "完成", level="info", dedupe_key="post-close-job", store=st, now=et(28, 17, 30))
            self.assertFalse(st.read_json("state/alerts.json")["post-close-job"]["active"])

            notify.send_alert("日历", "异常", level="error", dedupe_key="intraday-calendar", store=st, now=et(28, 9, 30))
            with patch.object(collector, "calendar", return_value=HOURS), patch.object(
                collector, "collect", return_value=sample_rows()
            ):
                collector.run_intraday(st, now=et(28, 10, 0), headers={})
            self.assertFalse(st.read_json("state/alerts.json")["intraday-calendar"]["active"])


if __name__ == "__main__":
    unittest.main()
