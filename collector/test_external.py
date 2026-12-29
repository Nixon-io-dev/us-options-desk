import os
import tempfile
import unittest
from datetime import date
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

import alpaca_chain as alpaca
import occ_activity as occ

DAY = date(2026, 12, 24)
EXPIRY = date(2028, 1, 21)
CALL = (EXPIRY, "Call", Decimal("265.5"))
CODE = "QQQM280121C00265500"


class TestAlpaca(unittest.TestCase):
    def test_coverage(self):
        raw = {
            CODE: {
                "latestQuote": {"t": "2026-12-24T17:00:00.123456789Z", "bp": 39, "ap": 40},
                "greeks": {"delta": 0.6},
                "impliedVolatility": 0.22,
            }
        }
        counts, rows = alpaca.coverage("QQQM", DAY, {CALL}, 280, raw)
        self.assertEqual(counts["calls_365_plus"], 1)
        self.assertEqual(rows[0]["feed"], "alpaca_indicative")
        self.assertEqual(counts["with_iv_delta"], 1)
        raw[CODE]["latestQuote"]["bp"] = 41
        counts, rows = alpaca.coverage("QQQM", DAY, {CALL}, 280, raw)
        self.assertEqual(counts["calls_365_plus"], 0)
        self.assertEqual(rows[0]["status"], "crossed")

    def test_activity_must_match_quote_session(self):
        snap = dict(
            latestQuote=dict(t="2026-12-24T17:00:00Z", bp=1, ap=1.05, bs=5),
            dailyBar=dict(t="2026-12-23T05:00:00Z", v=900, n=21),
        )
        def load():
            return alpaca.coverage("QQQM", DAY, {CALL}, 280, {CODE: snap})[1][0]

        self.assertEqual(load()["bid_size"], 5)
        self.assertIsNone(load()["day_volume"])
        self.assertIsNone(load()["day_trades"])
        snap["dailyBar"]["t"] = "2026-12-24T05:00:00Z"
        self.assertEqual(load()["day_volume"], 900)
        self.assertEqual(load()["day_trades"], 21)

    def test_trade_does_not_replace_quote(self):
        for stamp, label in [("2026-12-24T03:01:00Z", "other_day"), (None, "missing_time")]:
            raw = {CODE: {"latestQuote": {"t": stamp}, "latestTrade": {"p": 45}}}
            counts, rows = alpaca.coverage("QQQM", DAY, {CALL}, 280, raw)
            self.assertEqual(counts[label], 1)
            self.assertFalse(rows)

    def test_pagination(self):
        pages = [{"snapshots": {"a": {}}, "next_page_token": "t"}, {"snapshots": {"b": {}}}]
        with patch.object(alpaca, "request_page", side_effect=pages):
            self.assertEqual(set(alpaca.chain("QQQM", {})), {"a", "b"})
        with patch.object(alpaca, "request_page", return_value=pages[0]):
            with self.assertRaises(ValueError):
                alpaca.chain("QQQM", {})

    def test_indicative_only(self):
        with patch.object(alpaca, "HTTPSConnection") as client:
            conn = client.return_value
            conn.getresponse.return_value.status = 403
            with self.assertRaises(alpaca.FeedError):
                alpaca.request_page("QQQM", None, {})
            method, route = conn.request.call_args.args
            self.assertEqual(method, "GET")
            self.assertIn("feed=indicative", route)
            self.assertEqual(client.call_args.args[0], "data.alpaca.markets")

    def test_no_secret_in_errors(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {}, clear=True):
            path = Path(tmp) / "test.env"
            path.write_text("APCA_API_KEY_ID=example\nAPCA_API_SECRET_KEY=bad!\n")
            path.chmod(0o600)
            with self.assertRaises(ValueError) as caught:
                alpaca.credentials(path)
            self.assertNotIn("bad!", str(caught.exception))


class TestOcc(unittest.TestCase):
    def test_activity_is_per_expiry(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "activity.txt"
            path.write_text(
                "        H12242026      12242026\n"
                "QQQM  QQQM  A000000024000000000000000024OSTK20280121\n"
                "QQQM  QQQM  P000000004000000000000000004OSTK20280121\n"
            )
            volume = occ.read_volume(path, DAY)
            directory = {"QQQM": {CALL, (date(2029, 1, 19), "Put", Decimal(200))}}
            rows = list(occ.activity(DAY, volume, directory))
            self.assertEqual(rows[0]["customer"], 28)
            self.assertEqual(rows[0]["venues_with_activity"], 2)
            self.assertIsNone(rows[1]["has_activity"])
            with self.assertRaises(ValueError):
                occ.read_volume(path, EXPIRY)
