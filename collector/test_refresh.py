import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import desk
import refresh
from test_desk import ROW


def et(day, hour, minute=0):
    return datetime(2026, 12, day, hour, minute, tzinfo=refresh.NY)


HOURS = [(et(day, 9, 30), et(day, 13 if day == 24 else 16)) for day in (23, 24, 28, 29)]


class TestCalendar(unittest.TestCase):
    def test_half_day_weekend_holiday_and_next_open(self):
        for now in (et(24, 13), et(25, 10), et(27, 10), et(28, 9, 29)):
            self.assertEqual(refresh.schedule(HOURS, now, None), (False, et(28, 9, 30)))
        self.assertEqual(refresh.schedule(HOURS, et(24, 12, 58), et(24, 12, 55)), (True, et(28, 9, 30)))
        self.assertEqual(refresh.schedule(HOURS, et(28, 9, 30), None), (True, et(28, 9, 30)))

    def test_calendar_uses_dst(self):
        with patch.object(
            refresh, "get_json", return_value=[dict(date="2026-07-01", open="09:30", close="16:00")]
        ):
            hours = refresh.calendar(et(24, 10).date(), {})
            self.assertEqual(hours[0][0].utcoffset(), timedelta(hours=-4))
            self.assertEqual(et(24, 10).utcoffset(), timedelta(hours=-5))


class TestRefresh(unittest.TestCase):
    def setUp(self):
        self.feed = refresh.Refresh(dict(updated="old"), desk.load_snapshot)
        for name, value in (("credentials", {}), ("calendar", HOURS)):
            mock = patch.object(refresh, name, return_value=value)
            mock.start()
            self.addCleanup(mock.stop)

    @patch.object(refresh, "collect", side_effect=refresh.FeedError("HTTP 429"))
    def test_auto_cadence_failure_preserves_version(self, collect):
        self.feed.tick(et(24, 9, 29))
        collect.assert_not_called()
        self.feed.tick(et(24, 9, 30))
        self.feed.tick(et(24, 9, 34))
        collect.assert_called_once()
        state = self.feed.status(et(24, 9, 34))
        self.assertEqual(state["version"], "old")
        self.assertEqual(state["next"], et(24, 9, 35).isoformat())
        self.assertIn("限流", state["error"])
        self.feed.tick(et(24, 9, 35))
        self.feed.tick(et(24, 13))
        self.assertEqual(collect.call_count, 2)

    @patch.object(refresh, "collect", return_value=[])
    @patch.object(refresh, "publish", return_value=({"updated": "new"}, b"new"))
    def test_closed_manual_dedup_and_cooldown(self, publish, collect):
        now = et(27, 10)
        self.feed.tick(now)
        collect.assert_not_called()
        for _ in range(2):
            self.assertTrue(self.feed.status(now, True)["running"])
        self.feed.tick(now)
        self.assertFalse(self.feed.status(now, True)["running"])
        self.feed.tick(now)
        publish.assert_called_once()
        self.assertEqual(self.feed.status(now)["version"], "new")
        self.assertTrue(self.feed.status(now + timedelta(seconds=60), True)["running"])

    @patch.object(refresh, "collect")
    @patch.object(refresh, "calendar", side_effect=OSError("private"))
    def test_no_guess_on_calendar_failure(self, calendar, collect):
        self.feed.tick(et(24, 10))
        self.feed.tick(et(24, 10, 1))
        calendar.assert_called_once()
        collect.assert_not_called()
        state = self.feed.status(et(24, 10))
        self.assertIsNone(state["active"])
        self.assertNotIn("private", state["error"])

    @patch.object(refresh, "SYMBOLS", ("QQQM",))
    def test_iex_and_same_day_puts(self):
        stock = dict(
            latestTrade=dict(t="2026-12-24T14:59:01.123Z", p=280.15),
            dailyBar=dict(t="2026-12-24T05:00:00Z", c=280.16),
        )
        snap = dict(latestQuote=dict(t="2026-12-24T14:59:10Z", bp=1.6, ap=1.75), greeks=dict(delta=-0.2))
        with patch.object(refresh, "get_json", return_value={"QQQM": stock}) as request, patch.object(
            refresh, "chain", return_value={ROW["code"]: snap, "QQQM1270115P00270000": snap}
        ):
            rows = refresh.collect({}, HOURS, et(24, 10))
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["source"], "iexTrade")
            self.assertEqual(request.call_args.args[1]["feed"], "iex")
            self.assertEqual(refresh.collect({}, HOURS, et(27, 10))[0]["source"], "iexDaily")
            stock["latestTrade"]["t"] = "2026-12-24T13:30:00Z"
            with self.assertRaises(ValueError):
                refresh.collect({}, HOURS, et(24, 10))
            snap["latestQuote"]["t"] = "2026-12-23T15:00:00Z"
            self.assertFalse(refresh.collect({}, HOURS, et(27, 10)))

    def test_opening_bell_quote_fallback_and_non_anchor_tolerance(self):
        spy_stock = dict(
            latestTrade=dict(t="2026-12-24T14:30:10Z", p=600.0),
            dailyBar=dict(t="2026-12-24T05:00:00Z", c=600.0),
        )
        qqq_stock = dict(
            latestTrade=dict(t="2026-12-24T14:29:50Z", p=520.0),  # pre-market trade
            latestQuote=dict(t="2026-12-24T14:30:15Z", bp=519.9, ap=520.1),  # tight in-session quote
        )
        qqqm_stock = dict(
            latestTrade=dict(t="2026-12-24T14:25:00Z", p=280.0),  # no in-session trade or quote yet
        )
        spy_opt = {"SPY270115P00580000": dict(latestQuote=dict(t="2026-12-24T14:30:12Z", bp=2.0, ap=2.1), greeks=dict(delta=-0.18))}
        qqq_opt = {"QQQ270115P00500000": dict(latestQuote=dict(t="2026-12-24T14:30:12Z", bp=2.2, ap=2.3), greeks=dict(delta=-0.18))}

        def fake_chain(sym, _hdrs):
            return {"SPY": spy_opt, "QQQ": qqq_opt}.get(sym, {})

        with patch.object(refresh, "SYMBOLS", ("SPY", "QQQ", "QQQM")), patch.object(
            refresh, "EXTRA", ()
        ), patch.object(
            refresh, "get_json", return_value={"SPY": spy_stock, "QQQ": qqq_stock, "QQQM": qqqm_stock}
        ), patch.object(
            refresh, "chain", side_effect=fake_chain
        ):
            rows = refresh.collect({}, HOURS, et(24, 9, 30))
        self.assertEqual({r["symbol"] for r in rows}, {"SPY", "QQQ"})

    def test_atomic_cache_rejects_incomplete_and_older_data(self):
        rows = [
            ROW
            | dict(
                symbol=s,
                code=s + "250115P00270000",
                date="2024-12-24",
                expiry="2025-01-15",
                quote_time="2024-12-24T18:00:00Z",
            )
            for s in desk.SYMBOLS
        ]
        with tempfile.TemporaryDirectory() as tmp:
            folder = Path(tmp)
            data, _ = refresh.publish(
                rows, dict(day="2024-12-23", latest={}), desk.load_snapshot, folder
            )
            self.assertEqual(data, desk.load_snapshot(folder))
            missing_spy = [r for r in rows if r["symbol"] != "SPY"]
            for invalid in (missing_spy, [r | dict(quote_time="2024-12-24T17:00:00Z") for r in rows]):
                with self.assertRaises(ValueError):
                    refresh.publish(invalid, data, desk.load_snapshot, folder)
                self.assertEqual(data, desk.load_snapshot(folder))
