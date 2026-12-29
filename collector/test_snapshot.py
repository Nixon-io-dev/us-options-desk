import csv
import io
import tempfile
import unittest
from contextlib import redirect_stdout
from datetime import date
from pathlib import Path
from unittest.mock import patch

import snapshot as s

DAY = date(2026, 12, 24)
PRICE = dict(act_symbol="SPY", date=str(DAY), close="100.50")
PUT = dict(
    act_symbol="SPY",
    date=str(DAY),
    expiration="2027-01-22",
    strike="95",
    call_put="Put",
    bid="0.90",
    ask="1.10",
)


class TestSnapshot(unittest.TestCase):
    def normalized(self, **kw):
        return next(s.normalize("SPY", DAY, s.number("100.50"), [PUT | kw]))

    def test_quote(self):
        row = self.normalized()
        self.assertEqual((row["dte"], row["spread_pct"]), (29, 20))
        self.assertIsNone(row["delta"])
        for bid, status in [(None, "missing"), ("0", "nonpositive"), ("2", "crossed")]:
            row = self.normalized(bid=bid)
            self.assertEqual(row["status"], status)
            self.assertIsNone(row["spread_pct"])

    def test_reject_bad_keys(self):
        for kw in (dict(strike="NaN"), dict(expiration="2025-01-01"), dict(act_symbol="VOO")):
            with self.assertRaises(ValueError):
                self.normalized(**kw)
        with self.assertRaises(ValueError):
            list(s.normalize("SPY", DAY, 100, [PUT, PUT]))

    def test_same_day_only(self):
        prices = [PRICE, PRICE | dict(date="2026-12-23", close="101")]
        options = [PUT | dict(date="2026-12-23"), PUT | dict(act_symbol="VOO")]
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(io.StringIO()):
            out = Path(tmp)
            self.assertFalse(s.report(out, DAY, prices, options))
            with (out / "contracts.csv").open() as fp:
                rows = list(csv.DictReader(fp))
            self.assertEqual([r["close"] for r in rows], ["101"])
            with (out / "summary.csv").open() as fp:
                summary = {r["symbol"]: r for r in csv.DictReader(fp)}
            self.assertEqual(summary["SPY"]["state"], "older_than_close")
            self.assertEqual(summary["VOO"]["state"], "no_common_date")

    def test_cache(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(s, "ROOT", Path(tmp)), patch.object(
            s, "query", return_value=[PUT]
        ) as query:
            with self.assertRaises(FileNotFoundError):
                s.load_day("options", DAY, True, False)
            s.load_day("options", DAY, False, False)
            self.assertEqual(s.load_day("options", DAY, True, False), [PUT])
            query.assert_called_once()

    def test_listing_dates_and_pending(self):
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(io.StringIO()):
            out = Path(tmp)
            path = out / "nasdaq.txt"
            body = (
                "Root Symbol|Options Closing Type|Options Type|Expiration Date|Explicit Strike Price|Underlying Symbol|Underlying Issue Name|Pending\n"
                "SPY|L|P|01/22/2027|95.000|SPY|Test|N\n"
                "SPY|L|P|01/22/2027|96.000|SPY|Test|Y\n"
            )
            path.write_text(body)
            with self.assertRaises(ValueError):
                s.listings.read(path, s.SYMBOLS)
            for day, status in [("24", "two_sided"), ("23", "no_same_day_quote")]:
                path.write_text(body + f"File Creation Time: 12{day}202618:02|||||||\n")
                directory = s.listings.read(path, s.SYMBOLS)
                s.report(out, DAY, [PRICE], [PUT], directory)
                with (out / "listings.csv").open() as fp:
                    self.assertEqual([r["status"] for r in csv.DictReader(fp)], [status])
