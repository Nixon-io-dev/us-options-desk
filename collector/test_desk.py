import csv
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import desk
from snapshot import write_csv

ROW = dict(
    symbol="QQQM",
    date="2026-12-24",
    close="280.38",
    expiry="2027-01-15",
    dte="22",
    side="Put",
    strike="270",
    bid="1.6",
    ask="1.75",
    status="two_sided",
    delta="-0.2109",
    iv="0.2143",
    code="QQQM270115P00270000",
    feed="alpaca_indicative",
    quote_time="2026-12-24T18:00:00.123456789Z",
)


class TestDesk(unittest.TestCase):
    def load(self, *rows):
        with tempfile.TemporaryDirectory() as tmp, patch.object(desk, "SYMBOLS", ("QQQM",)):
            with (Path(tmp) / "contracts.csv").open("w", newline="") as f:
                writer = csv.DictWriter(f, fieldnames=ROW)
                writer.writeheader()
                writer.writerows(rows)
            return desk.load_snapshot(Path(tmp))

    def test_select_otm_puts_and_convert_time(self):
        data = self.load(
            ROW,
            ROW | dict(side="Call", code="QQQM270115C00270000"),
            ROW | dict(side="Call", strike="300", code="QQQM270115C00300000"),
            ROW | dict(status="crossed"),
            # Shallow ITM put (<= 1.08 * 280.38 = 302.81) should be kept for live position tracking.
            ROW | dict(strike="300", code="QQQM270115P00300000"),
            # Deep ITM put (> 1.08 * spot) should still be excluded.
            ROW | dict(strike="320", code="QQQM270115P00320000"),
            # 0DTE put should be kept for expiry-day monitoring.
            ROW | dict(expiry="2026-12-24", dte="0", strike="275", code="QQQM261224P00275000"),
        )
        self.assertEqual([r["strike"] for r in data["calls"]], [300])
        self.assertEqual(sorted(r["strike"] for r in data["puts"]), [270, 275, 300])
        self.assertEqual(data["puts"][0]["time"], "13:00:00")

    def test_far_calls_are_separate_from_covered_calls(self):
        put = ROW | dict(symbol="SPY", code="SPY270115P00270000")
        call = put | dict(code="SPY270622C00270000", side="Call", expiry="2027-06-22", dte="180")
        with tempfile.TemporaryDirectory() as tmp, patch.object(desk, "SYMBOLS", ("SPY",)):
            folder = Path(tmp)
            write_csv(folder / "contracts.csv", [put, call])
            data = desk.load_snapshot(folder)
            self.assertEqual([q["dte"] for q in data["farCalls"]], [180])
            self.assertFalse(data["calls"])

    def test_prevent_mixed_or_ambiguous_quotes(self):
        for changes in (
            {},
            {"quote_time": "2026-12-24T02:00:00Z"},
            {"feed": "other"},
            {"bid": "1.85"},
            {"dte": "23"},
            {"code": "wrong"},
        ):
            with self.assertRaises(ValueError):
                self.load(ROW, ROW) if not changes else self.load(ROW | changes)
