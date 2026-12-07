"""Market adapters. All returned bars have local market timestamps and completed candles only."""
from __future__ import annotations

import json
import os
import time
from pathlib import Path
from datetime import datetime, timedelta, timezone
import pandas as pd
import requests

FIELDS = ["datetime", "open", "high", "low", "close", "amount", "turnover"]
SESSION = requests.Session()
SESSION.headers.update({"User-Agent": "trend-screener/1.0"})


def _frame(rows) -> pd.DataFrame:
    df = pd.DataFrame(rows)
    if df.empty:
        return pd.DataFrame(columns=FIELDS)
    df["datetime"] = pd.to_datetime(df["datetime"]).dt.tz_localize(None)
    for col in FIELDS[1:]:
        if col not in df:
            df[col] = float("nan")
        df[col] = pd.to_numeric(df[col], errors="coerce")
    return df[FIELDS].dropna(subset=["datetime", "open", "high", "low", "close"]).sort_values("datetime").drop_duplicates("datetime").reset_index(drop=True)


class AShare:
    key = "ashare"
    label = "A股"
    source = "baostock 前复权；本地中证1000＋中证2000名单"

    def __init__(self, root: Path):
        import baostock as bs
        self.bs = bs
        self.root = root
        self.cache = root / "cache" / "ashare"
        self.cache.mkdir(parents=True, exist_ok=True)
        result = bs.login()
        if result.error_code != "0":
            raise RuntimeError(result.error_msg)

    def close(self):
        self.bs.logout()

    def universe(self):
        path = self.root / "data" / "constituents.csv.gz"
        cons = pd.read_csv(path, dtype={"code": str}).drop_duplicates("code")
        return [{"symbol": r["code"], "name": r["name"], "rank": None, "group": r["index"],
                 "exchange": r["exchange"]} for _, r in cons.iterrows()]

    def _prefix(self, item):
        return ("sh" if "上海" in str(item["exchange"]) or item["symbol"].startswith("6") else "sz") + "." + item["symbol"]

    def _fetch(self, item, freq, start, end):
        cols = "date,open,high,low,close,volume,amount,turn" if freq == "d" else "date,time,open,high,low,close,volume,amount"
        rs = self.bs.query_history_k_data_plus(self._prefix(item), cols, start_date=start, end_date=end, frequency=freq, adjustflag="2")
        if rs.error_code != "0":
            raise RuntimeError(rs.error_msg)
        rows = []
        while rs.next():
            x = rs.get_row_data()
            if freq == "d":
                rows.append(dict(datetime=x[0], open=x[1], high=x[2], low=x[3], close=x[4], amount=x[6], turnover=x[7]))
            else:
                rows.append(dict(datetime=x[1][:14], open=x[2], high=x[3], low=x[4], close=x[5], amount=x[7]))
        if freq == "60" and rows:
            for x in rows:
                x["datetime"] = pd.to_datetime(x["datetime"], format="%Y%m%d%H%M%S")
        return _frame(rows)

    def daily(self, item):
        path = self.cache / f'{item["symbol"]}_daily.csv'
        today = datetime.now().date().isoformat()
        if path.exists():
            old = pd.read_csv(path, parse_dates=["datetime"])
            start = (pd.Timestamp(old.datetime.iloc[-1]) - pd.Timedelta(days=2)).date().isoformat()
        else:
            old = _frame([])
            start = (datetime.now() - timedelta(days=5 * 365 + 15)).date().isoformat()
        fresh = self._fetch(item, "d", start, today)
        if fresh.empty and old.empty:
            raise RuntimeError("日线行情为空")
        merged = fresh if old.empty else _frame(pd.concat([old, fresh]).to_dict("records"))
        merged.to_csv(path, index=False)
        return merged

    def _intraday(self, item, freq, suffix, days):
        path = self.cache / f'{item["symbol"]}_{suffix}.csv'
        today = datetime.now().date().isoformat()
        if path.exists():
            old = pd.read_csv(path, parse_dates=["datetime"])
            start = (pd.Timestamp(old.datetime.iloc[-1]) - pd.Timedelta(days=2)).date().isoformat()
        else:
            old = _frame([])
            start = (datetime.now() - timedelta(days=days)).date().isoformat()
        fresh = self._fetch(item, freq, start, today)
        merged = fresh if old.empty else _frame(pd.concat([old, fresh]).to_dict("records"))
        if merged.empty:
            raise RuntimeError(f"{freq}分钟行情为空")
        merged.to_csv(path, index=False)
        return merged

    def hour(self, item):
        return self._intraday(item, "60", "hour", 65)

    def quarter_hour(self, item):
        return self._intraday(item, "15", "15m", 15)


class US:
    key = "us"
    label = "美股"
    source = "Yahoo Finance，预设美股大盘核心股名单"

    def __init__(self, root: Path):
        import yfinance as yf
        self.yf = yf
        import json
        self.items = json.loads((root / "data" / "us_core.json").read_text())

    def close(self):
        pass

    def universe(self):
        return [{"symbol": x["symbol"], "name": x["name"], "rank": None, "group": x["sector"]} for x in self.items]

    def _history(self, symbol, period, interval):
        from zoneinfo import ZoneInfo
        df = self.yf.Ticker(symbol).history(period=period, interval=interval, auto_adjust=True, prepost=False)
        if df.empty:
            raise RuntimeError("Yahoo Finance 行情为空")
        idx = df.index.tz_convert("America/New_York") if df.index.tz is not None else df.index
        rows = pd.DataFrame({
            "datetime": idx.tz_localize(None) if idx.tz is not None else idx,
            "open": df["Open"].to_numpy(), "high": df["High"].to_numpy(),
            "low": df["Low"].to_numpy(), "close": df["Close"].to_numpy(),
            "amount": (df["Close"] * df["Volume"]).to_numpy(),
        })
        result = _frame(rows)
        now = datetime.now(ZoneInfo("America/New_York"))
        if interval == "1d" and now.hour < 16:
            result = result[result.datetime.dt.date < now.date()]
        if interval == "60m":
            cutoff = pd.Timestamp(now.replace(tzinfo=None)) - pd.Timedelta(hours=1)
            result = result[result.datetime <= cutoff]
        return result.reset_index(drop=True)

    def daily(self, item):
        return self._history(item["symbol"], "5y", "1d")

    def hour(self, item):
        return self._history(item["symbol"], "60d", "60m")

    def quarter_hour(self, item):
        return self._history(item["symbol"], "30d", "15m")


class Crypto:
    key = "crypto"
    label = "加密"
    base = "https://data-api.binance.vision/api/v3"
    okx = "https://www.okx.com/api/v5"
    STABLE = {"usdt", "usdc", "dai", "usds", "usde", "fdusd", "pyusd", "tusd", "usd1", "rlusd"}

    def __init__(self, root: Path):
        self.rank_cache = root / "cache" / "crypto" / "ranking.json"
        self.rank_time = ""
        self.rank_fallback = False
        self.notes = []
        self.cooldown = {}
        self.connection_failures = {}

    def close(self):
        pass

    def _get(self, provider, url, params=None, headers=None):
        if time.monotonic() < self.cooldown.get(provider, 0):
            raise RuntimeError(f"{provider} 接口退避中")
        try:
            response = SESSION.get(url, params=params, headers=headers, timeout=(5, 10))
            if response.status_code in (418, 429, 451) or response.status_code >= 500:
                retry = response.headers.get("Retry-After", "")
                self.cooldown[provider] = time.monotonic() + (int(retry) if retry.isdigit() else 60)
            response.raise_for_status()
            result = response.json()
            self.connection_failures[provider] = 0
            if provider == "OKX":
                if result.get("code") in ("50011", "50040"):
                    self.cooldown[provider] = time.monotonic() + 60
                if result.get("code") != "0" or not isinstance(result.get("data"), list):
                    raise RuntimeError(f"OKX 返回错误 {result.get('code')}")
                return result["data"]
            return result
        except (requests.Timeout, requests.ConnectionError):
            failures = self.connection_failures.get(provider, 0) + 1
            self.connection_failures[provider] = failures
            if failures >= 2:
                self.cooldown[provider] = time.monotonic() + 60
                self.connection_failures[provider] = 0
            raise RuntimeError(f"{provider} 行情连接超时或中断") from None

    @staticmethod
    def _valid_rank(coins):
        return isinstance(coins, list) and len(coins) == 100 and all(
            isinstance(c, dict) and all(isinstance(c.get(k), str) and c[k] for k in ("id", "symbol", "name"))
            and type(c.get("market_cap_rank")) is int for c in coins
        ) and len({c["id"] for c in coins}) == 100

    def _ranked(self):
        prior = None
        now = datetime.now(timezone.utc)
        try:
            candidate = json.loads(self.rank_cache.read_text(encoding="utf-8"))
            fetched = datetime.fromisoformat(candidate["fetched_at"])
            if self._valid_rank(candidate.get("coins")) and fetched.tzinfo and fetched <= now:
                prior = candidate
                if now - fetched < timedelta(hours=1):
                    self.rank_time = prior["fetched_at"]
                    return prior["coins"]
        except (OSError, ValueError, TypeError, KeyError):
            pass
        token = os.environ.get("COINGECKO_DEMO_API_KEY")
        try:
            coins = self._get("CoinGecko", "https://api.coingecko.com/api/v3/coins/markets",
                              {"vs_currency": "usd", "order": "market_cap_desc", "per_page": 100, "page": 1},
                              {"x-cg-demo-api-key": token} if token else None)
            if not self._valid_rank(coins):
                raise ValueError("榜单缺失或格式异常")
        except (requests.RequestException, RuntimeError, ValueError):
            if prior is None:
                raise RuntimeError("CoinGecko 榜单不可用且暂无有效缓存，保留上次扫描结果") from None
            self.rank_fallback = True
            self.rank_time = prior["fetched_at"]
            return prior["coins"]
        self.rank_time = now.isoformat(timespec="seconds")
        self.rank_cache.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.rank_cache.with_suffix(".tmp")
        tmp.write_text(json.dumps({"fetched_at": self.rank_time, "coins": coins}, ensure_ascii=False), encoding="utf-8")
        tmp.replace(self.rank_cache)
        return coins

    def universe(self):
        ranked = self._ranked()
        tradable = {}
        for provider, url, params in [
            ("Binance", self.base + "/exchangeInfo", {"permissions": "SPOT"}),
            ("OKX", self.okx + "/public/instruments", {"instType": "SPOT"}),
        ]:
            try:
                rows = self._get(provider, url, params)
                if provider == "Binance":
                    pairs = [(x["baseAsset"], x["symbol"]) for x in rows["symbols"]
                             if x["quoteAsset"] == "USDT" and x["status"] == "TRADING"
                             and x.get("isSpotTradingAllowed", True)]
                else:
                    pairs = [(x["baseCcy"], x["instId"]) for x in rows
                             if x["quoteCcy"] == "USDT" and x["state"] == "live"]
                if not pairs:
                    raise ValueError("没有有效 USDT 现货交易对")
                for base, symbol in pairs:
                    tradable.setdefault(base, {})[provider] = symbol
            except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError):
                self.notes.append(f"{provider} 交易对目录不可用")
        if not tradable:
            raise RuntimeError("Binance 与 OKX 的现货目录均不可用")
        counts = {}
        for coin in ranked:
            symbol = coin["symbol"].upper()
            counts[symbol] = counts.get(symbol, 0) + 1
        return [{"symbol": pairs.get("Binance", base + "USDT"), "name": coin["name"],
                 "rank": coin["market_cap_rank"], "group": "市值前100", "coingecko_id": coin["id"],
                 "_pairs": pairs}
                for coin in ranked if (base := coin["symbol"].upper()).lower() not in self.STABLE
                and counts[base] == 1 and (pairs := tradable.get(base))]

    def _history(self, provider, symbol, interval, days, cutoff):
        step = {"1d": 86_400_000, "1h": 3_600_000, "15m": 900_000}[interval]
        start = (cutoff - days * 86_400_000) // step * step
        end = cutoff // step * step
        rows = []
        if provider == "Binance":
            cursor = start
            while cursor < end:
                batch = self._get(provider, self.base + "/klines", {
                    "symbol": symbol, "interval": interval, "startTime": cursor, "endTime": end - 1, "limit": 1000})
                if not batch:
                    break
                rows.extend((int(x[0]), x[1:5], x[7]) for x in batch if int(x[6]) < end)
                next_cursor = int(batch[-1][0]) + step
                if next_cursor <= cursor:
                    raise ValueError("Binance K线分页未前进")
                cursor = next_cursor
        else:
            cursor = end
            bar = {"1d": "1Dutc", "1h": "1H", "15m": "15m"}[interval]
            while cursor > start:
                batch = self._get(provider, self.okx + "/market/history-candles",
                                  {"instId": symbol, "bar": bar, "after": cursor, "limit": 300})
                if not batch:
                    break
                rows.extend((int(x[0]), x[1:5], x[7]) for x in batch if x[8] == "1" and start <= int(x[0]) < end)
                next_cursor = min(int(x[0]) for x in batch)
                if next_cursor >= cursor:
                    raise ValueError("OKX K线分页未前进")
                cursor = next_cursor
                if cursor > start:
                    time.sleep(.11)
        frame = _frame([{"datetime": pd.Timestamp(t, unit="ms"), "open": o, "high": h, "low": l,
                         "close": c, "amount": amount} for t, (o, h, l, c), amount in rows])
        bad_ohlc = (frame.high < frame[["open", "close", "low"]].max(axis=1)) | (
            frame.low > frame[["open", "close"]].min(axis=1)) | (frame.low <= 0)
        latest_allowed = ((cutoff - 90_000) // step - 1) * step
        if (frame.empty or frame.datetime.iloc[-1] < pd.Timestamp(latest_allowed, unit="ms")
                or bad_ohlc.any() or (frame.datetime.diff().dropna() != pd.Timedelta(milliseconds=step)).any()):
            raise ValueError(f"{provider} {interval} K线缺失、过期或不连续")
        return frame

    def histories(self, item):
        from engine import trend
        cutoff = time.time_ns() // 1_000_000
        partial = None
        errors = []
        for provider, pair in item["_pairs"].items():
            day = hour = quarter = None
            try:
                day = self._history(provider, pair, "1d", 5 * 365 + 15, cutoff)
                if len(day) < 60:
                    raise ValueError("日线不足60根")
                hour = self._history(provider, pair, "1h", 65, cutoff)
                if trend(hour)["ok"]:
                    quarter = self._history(provider, pair, "15m", 15, cutoff)
                return self._result(item, provider, pair, day, hour, quarter, errors)
            except (requests.RequestException, RuntimeError, ValueError, KeyError, TypeError, IndexError) as exc:
                errors.append(f"{provider} {exc}")
                if day is not None and len(day) >= 60 and (partial is None or hour is not None):
                    partial = (provider, pair, day, hour)
        if partial is not None:
            return self._result(item, *partial, None, errors)
        raise ValueError("；".join(errors))

    @staticmethod
    def _result(item, provider, pair, day, hour, quarter, errors):
        public = {k: v for k, v in item.items() if k != "_pairs"}
        return day, hour, quarter, {**public, "data_source": provider, "data_symbol": pair}, errors

    def source_summary(self, counts):
        names = " / ".join(f"{provider} {count}只" for provider, count in sorted(counts.items()))
        rank_status = " · 使用上次成功榜单" if self.rank_fallback else ""
        notes = (" · " + " · ".join(self.notes)) if self.notes else ""
        return f"CoinGecko 榜单 {self.rank_time}{rank_status}；USDT 现货K线（UTC）{names}{notes}"
