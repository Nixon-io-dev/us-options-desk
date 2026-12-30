import unittest
from datetime import datetime, timedelta
from unittest.mock import patch

import session_clock as clock


class SessionClockTest(unittest.TestCase):
    def setUp(self):
        self.open = datetime(2026, 12, 30, 9, 30, tzinfo=clock.NY)
        self.close = self.open.replace(hour=16, minute=0)

    def test_no_gap_or_overlap_at_job_boundary(self):
        for role in ("watch", "dispatch"):
            for end, count in ((self.close, 78), (self.close.replace(hour=13), 42)):
                times = [t for phase in ("morning", "afternoon")
                         for t in clock.ticks(self.open, end, phase, role)]
                self.assertEqual(len(times), count)
                self.assertTrue(all(self.open <= t < end for t in times))
                self.assertTrue(all(b-a == clock.INTERVAL for a, b in zip(times, times[1:])))

    def test_check_publication(self):
        now = self.open + timedelta(minutes=4)
        def valid(stamp):
            return clock.healthy({"version": stamp.isoformat(), "symbols": 27}, self.open, now)
        self.assertFalse(valid(self.open - timedelta(days=1)))
        self.assertFalse(valid(self.open - timedelta(seconds=1)))
        self.assertTrue(valid(self.open))
        now += timedelta(minutes=7)
        self.assertFalse(valid(self.open))

    def test_watch_checks_snapshot_and_quote(self):
        now = self.open + timedelta(minutes=4)
        status = {"version": now.isoformat(), "symbols": 27}
        snapshot = {"updated": now.isoformat(), "day": "2026-12-30", "latest": {"SPY": now.isoformat()}}
        with (patch.object(clock, "datetime", wraps=datetime) as dt,
              patch.object(clock, "published_json", side_effect=lambda key: status if key == "status" else snapshot)):
            dt.now.return_value = now
            self.assertTrue(clock.check_pages(self.open))
            snapshot["updated"] = self.open.isoformat()
            self.assertFalse(clock.check_pages(self.open))
            snapshot["updated"] = status["version"]
            snapshot["latest"]["SPY"] = (self.open - timedelta(days=1)).isoformat()
            self.assertFalse(clock.check_pages(self.open))

    @patch("builtins.print")
    def test_missing_and_recovery(self, _print):
        with (patch.object(clock, "credentials", return_value={}),
              patch.object(clock, "calendar", return_value=[(self.open, self.close)]) as hours,
              patch.object(clock, "datetime", wraps=datetime) as dt,
              patch.object(clock, "check_pages", return_value=False) as check,
              patch.object(clock, "dispatch") as dispatch):
            dt.now.return_value = self.close - timedelta(seconds=30)
            with self.assertRaises(SystemExit):
                clock.run("afternoon", "watch")
            dispatch.assert_called_once_with(recovery=True)
            dispatch.reset_mock()
            check.return_value = True
            clock.run("afternoon", "watch")
            hours.return_value = [(self.open - timedelta(days=1), self.close - timedelta(days=1))]
            clock.run("afternoon", "dispatch")
            dispatch.assert_not_called()
