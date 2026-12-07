import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import pandas as pd
import requests

from sources import Crypto


class CryptoSourcesTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.adapter = Crypto(Path(self.directory.name))
        self.coins = [{"id": f"id-{i}", "market_cap_rank": i, "symbol": f"c{i}", "name": f"Coin {i}"}
                      for i in range(1, 101)]

    def test_rank_cache_reuses_recent_and_retains_last_success_on_limit(self):
        with patch.object(self.adapter, "_get", return_value=self.coins) as get:
            self.assertEqual(self.adapter._ranked(), self.coins)
            self.assertEqual(self.adapter._ranked(), self.coins)
            self.assertEqual(get.call_count, 1)
        old = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
        self.adapter.rank_cache.write_text(json.dumps({"fetched_at": old, "coins": self.coins}), encoding="utf-8")
        with patch.object(self.adapter, "_get", side_effect=requests.HTTPError("429")):
            self.assertEqual(self.adapter._ranked(), self.coins)
        self.assertEqual(self.adapter.rank_time, old)
        self.assertTrue(self.adapter.rank_fallback)

    def test_entire_symbol_switches_provider_after_intraday_failure(self):
        day = pd.DataFrame({"close": [100] * 60})
        backup = pd.DataFrame({"close": [101] * 60})

        def history(provider, pair, interval, days, cutoff):
            if provider == "Binance" and interval == "1h":
                raise requests.Timeout()
            return day if provider == "Binance" else backup

        item = {"symbol": "BTCUSDT", "_pairs": {"Binance": "BTCUSDT", "OKX": "BTC-USDT"}}
        with patch.object(self.adapter, "_history", side_effect=history) as read, patch("engine.trend", return_value={"ok": True}):
            daily, hourly, quarter, public, errors = self.adapter.histories(item)
        self.assertIs(daily, backup)
        self.assertIs(hourly, backup)
        self.assertIs(quarter, backup)
        self.assertEqual(public["data_source"], "OKX")
        self.assertNotIn("_pairs", public)
        self.assertTrue(errors)
        self.assertEqual([call.args[:3] for call in read.call_args_list], [
            ("Binance", "BTCUSDT", "1d"), ("Binance", "BTCUSDT", "1h"),
            ("OKX", "BTC-USDT", "1d"), ("OKX", "BTC-USDT", "1h"), ("OKX", "BTC-USDT", "15m")
        ])

    def test_okx_descending_history_and_confirmed_flag(self):
        step = 3600000
        end = step * 100

        def row(start, confirmed="1"):
            return [str(start), "100", "103", "99", "102", "0", "0", "3600", confirmed]

        batches = [[row(end, "0"), row(end - step), row(end - 2 * step)], []]
        with patch.object(self.adapter, "_get", side_effect=batches):
            frame = self.adapter._history("OKX", "BTC-USDT", "1h", 1, end + 90001)
        self.assertEqual(len(frame), 2)
        self.assertEqual(frame.datetime.iloc[-1], pd.Timestamp(end - step, unit="ms"))
        self.assertEqual(frame.amount.iloc[-1], 3600)

    def test_damaged_scan_keeps_previous_crypto_snapshot(self):
        import build

        old = {"daily_data_count": 61, "generated_at": "previous"}
        out = Path(self.directory.name)
        target = out / "crypto.json"
        target.write_text(json.dumps(old), encoding="utf-8")
        daily = pd.DataFrame({"datetime": pd.date_range("2026-01-01", periods=60), "close": [100] * 60})
        items = [{"symbol": str(i), "data_source": "OKX"} for i in range(4)]

        def histories(item):
            if item["symbol"] == "0":
                return daily, None, None, item, []
            raise RuntimeError("public endpoint unavailable")

        with patch.object(build, "OUT", out), patch.dict(build.ADAPTERS, {"crypto": lambda _: self.adapter}), \
             patch.object(self.adapter, "universe", return_value=items), \
             patch.object(self.adapter, "histories", side_effect=histories), \
             patch.object(build, "scan_strategies", return_value={}), \
             patch.object(build, "scan_reversion_pool", return_value={}), \
             patch.object(build, "aggregate", return_value=daily), \
             patch.object(build, "complete_periods", return_value=daily), \
             patch.object(build, "scan_one", return_value={}):
            with self.assertRaisesRegex(RuntimeError, "保留上次快照"):
                build.build_market("crypto")
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), old)
