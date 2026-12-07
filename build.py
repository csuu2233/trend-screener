"""Fetch completed bars, scan selected markets, and write transparent static snapshots."""
from __future__ import annotations

import argparse
import json
import traceback
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from engine import POOLS, aggregate, complete_periods, scan_one, trend
from strategies import DEFINITIONS, scan_strategies, scan_reversion_pool
from sources import AShare, US, Crypto

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "site" / "data"
ADAPTERS = {"ashare": AShare, "us": US, "crypto": Crypto}


def write_json(path: Path, payload: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    tmp.replace(path)


def build_market(key: str, shard: tuple[int, int] | None = None) -> dict:
    adapter = ADAPTERS[key](ROOT)
    try:
        universe = adapter.universe()
        if shard:
            index, total = shard
            universe = [item for pos, item in enumerate(universe) if pos % total == index]
        selected = {p: [] for p in POOLS}
        strategies = {p: [] for p in DEFINITIONS if p != "multi_structure_trend"}
        reversion_pools = {p: {pool: [] for pool in POOLS} for p in ("bollinger_rebound", "rsi2_mean_reversion")}
        failures = []
        reasons = Counter()
        daily_ok = 0
        source_counts = Counter()
        latest_daily_date = ""
        for i, item in enumerate(universe, 1):
            try:
                if key == "crypto":
                    daily, hour, minute15, item, source_errors = adapter.histories(item)
                    source_counts[item["data_source"]] += 1
                    if source_errors:
                        reasons["行情备源切换或缺失"] += 1
                else:
                    daily = adapter.daily(item)
                    hour = minute15 = None
                if len(daily) < 60:
                    raise ValueError("日线不足60根")
                daily_ok += 1
                latest_daily_date = max(latest_daily_date, str(daily.datetime.iloc[-1])[:10])
                for strategy_id, signal in scan_strategies(daily, key).items():
                    if strategy_id not in reversion_pools:
                        strategies[strategy_id].append({**item, **signal})
                if key != "crypto":
                    try:
                        hour = adapter.hour(item)
                    except Exception:
                        reasons["60分钟不可用"] += 1
                elif hour is None:
                    reasons["60分钟不可用"] += 1
                observed = daily.datetime.iloc[-1]
                period_bars = {"hourly": hour, "daily": daily,
                               "weekly": complete_periods(aggregate(daily, "W"), "W", observed),
                               "monthly": complete_periods(aggregate(daily, "M"), "M", observed)}
                for pool, bars in period_bars.items():
                    for strategy_id, signal in scan_reversion_pool(bars, daily, key, pool).items():
                        reversion_pools[strategy_id][pool].append({**item, **signal, "pool": pool})
                if hour is not None and trend(hour)["ok"]:
                    if key != "crypto":
                        try:
                            minute15 = adapter.quarter_hour(item)
                        except Exception:
                            reasons["15分钟不可用"] += 1
                    elif minute15 is None:
                        reasons["15分钟不可用"] += 1
                found = scan_one(daily, hour, minute15, key)
                for pool, result in found.items():
                    selected[pool].append({**item, **result})
            except Exception as exc:
                failures.append({"symbol": item["symbol"], "reason": str(exc)[:180]})
                reasons["行情或扫描失败"] += 1
            log_step = 10 if len(universe) < 100 else 100
            if i % log_step == 0 or i == len(universe):
                print(f"{key}: {i}/{len(universe)} scanned; {sum(map(len, selected.values()))} matches", flush=True)
        for items in selected.values():
            items.sort(key=lambda x: x["main"]["score"], reverse=True)
        for items in strategies.values():
            items.sort(key=lambda x: x["symbol"])
        for pools in reversion_pools.values():
            for items in pools.values():
                items.sort(key=lambda x: x["symbol"])
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        payload = {
            "market": key, "label": adapter.label, "source": adapter.source_summary(source_counts) if key == "crypto" else adapter.source,
            "generated_at": now, "universe_count": len(universe),
            "latest_daily_date": latest_daily_date,
            "daily_data_count": daily_ok, "failed_count": len(failures),
            "failed_examples": failures[:100], "diagnostics": dict(reasons),
            "pools": {p: {"label": POOLS[p][0], "count": len(selected[p]), "items": selected[p]} for p in POOLS},
            "strategies": {p: {"count": sum(len(x) for x in reversion_pools[p].values()),
                                "pools": {pool: {"count": len(items), "items": items} for pool, items in reversion_pools[p].items()}}
                           if p in reversion_pools else {"count": len(items), "items": items}
                           for p, items in strategies.items()},
        }
        if not daily_ok:
            raise RuntimeError(f"{key}: no daily data; previous snapshot retained")
        path = OUT / "parts" / f"{key}-{shard[0]}.json" if shard else OUT / f"{key}.json"
        if key == "crypto" and path.exists():
            previous = json.loads(path.read_text(encoding="utf-8"))
            if 2 * daily_ok < max(len(universe), previous.get("daily_data_count", 0)):
                raise RuntimeError(f"加密行情覆盖不足（本次 {daily_ok}/{len(universe)}），保留上次快照")
        write_json(path, payload)
        return {"ok": True, "generated_at": now, "matches": {p: len(selected[p]) for p in POOLS},
                "covered": daily_ok, "universe": len(universe)}
    finally:
        adapter.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--market", choices=["all", *ADAPTERS], default="all")
    ap.add_argument("--shard", help="A-share batch as index/total, e.g. 0/10")
    args = ap.parse_args()
    shard = tuple(map(int, args.shard.split("/"))) if args.shard else None
    if shard and (args.market != "ashare" or len(shard) != 2 or shard[1] < 1 or not 0 <= shard[0] < shard[1]):
        ap.error("--shard requires --market ashare and valid index/total")
    if shard:
        build_market("ashare", shard)
        return
    keys = list(ADAPTERS) if args.market == "all" else [args.market]
    status_path = OUT / "status.json"
    status = json.loads(status_path.read_text()) if status_path.exists() else {}
    for key in keys:
        try:
            status[key] = build_market(key)
        except Exception as exc:
            status[key] = {"ok": False, "error": str(exc)[:300],
                           "attempted_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            traceback.print_exc()
        write_json(status_path, status)
    print("Build status:", json.dumps(status, ensure_ascii=False))
    if args.market == "crypto" and not status["crypto"]["ok"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
