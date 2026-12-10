#!/usr/bin/env python3
"""Fetch market-cap lists and daily prices, then generate the screener snapshot."""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
import json
import math
import os
from pathlib import Path
import subprocess
import time
import tempfile
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

from collect_eps import update_estimates

PERIODS = (20, 60, 120, 250)
OUTPERFORM_PERIODS = (5, 10, 20, 60)
HISTORY_GROUP_SIZE = 20
CANDLE_SESSIONS = 252
MARKETS = {
    "tw": ("taiwan", ["TWSE", "TPEX"], "^TWII", "加權指數", "Asia/Taipei", (5, 10, 20, 60, 120, 240)),
    "us": ("america", ["NYSE", "NASDAQ", "AMEX"], "^IXIC", "那斯達克綜合指數", "America/New_York", (10, 20, 50, 100, 150, 200)),
}
PRICE_HOSTS = ("query1.finance.yahoo.com", "query2.finance.yahoo.com")


def request_json(url, payload=None):
    headers = {"User-Agent": "Mozilla/5.0"}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    data = json.dumps(payload, separators=(",", ":")).encode() if payload is not None else None
    with urlopen(Request(url, headers=headers, data=data), timeout=12) as response:
        return json.load(response)


def get_universe(region, exchanges):
    payload = {
        "columns": ["name", "description", "market_cap_basic", "sector"],
        "filter": [
            {"left": "type", "operation": "equal", "right": "stock"},
            {"left": "typespecs", "operation": "has", "right": "common"},
            {"left": "exchange", "operation": "in_range", "right": exchanges},
            {"left": "is_primary", "operation": "equal", "right": True},
        ],
        "sort": {"sortBy": "market_cap_basic", "sortOrder": "desc"},
        "range": [0, 300],
    }
    data = request_json(f"https://scanner.tradingview.com/{region}/scan", payload)["data"]
    if len(data) != 300:
        raise ValueError(f"{region}: expected 300 securities, received {len(data)}")
    universe = []
    for rank, entry in enumerate(data, start=1):
        symbol, name, market_cap, sector = entry["d"]
        exchange = entry["s"].split(":", 1)[0]
        if exchange not in exchanges or not market_cap:
            raise ValueError(f"Invalid universe entry: {entry['s']}")
        suffix = {"TWSE": ".TW", "TPEX": ".TWO"}.get(exchange, "")
        yahoo = f"{symbol}{suffix}" if suffix else symbol.replace(".", "-")
        universe.append(
            dict(symbol=symbol, name=name, exchange=exchange, marketCap=market_cap,
                 sector=sector, capRank=rank, yahoo=yahoo)
        )
    return universe


def company_names():
    sources = (
        "https://openapi.twse.com.tw/v1/opendata/t187ap03_L",
        "https://www.tpex.org.tw/openapi/v1/mopsfin_t187ap03_O",
    )
    names = {}
    with ThreadPoolExecutor(max_workers=2) as pool:
        jobs = [pool.submit(request_json, source) for source in sources]
        keys = (("公司代號", "公司簡稱"), ("SecuritiesCompanyCode", "CompanyAbbreviation"))
        for job, (code_key, name_key) in zip(jobs, keys, strict=True):
            try:
                names.update({row[code_key]: row[name_key] for row in job.result()})
            except (OSError, ValueError, KeyError) as err:
                print(f"Chinese company names fallback: {err}", flush=True)
    return names


def valid_price(price):
    return isinstance(price, (int, float)) and math.isfinite(price) and price > 0


def get_history(symbol, zone, cutoff, host_index, cache, *, days=1845):
    destination = cache / f"{symbol}.json"
    if destination.exists():
        return json.loads(destination.read_text())
    end = date.fromisoformat(cutoff) + timedelta(days=1)
    start = end - timedelta(days=days)
    period1 = int(datetime.combine(start, datetime.min.time(), zone).timestamp())
    period2 = int(datetime.combine(end, datetime.min.time(), zone).timestamp())
    for attempt in range(4):
        host = PRICE_HOSTS[(host_index + attempt) % len(PRICE_HOSTS)]
        try:
            result = request_json(f"https://{host}/v8/finance/chart/{quote(symbol, safe='')}?period1={period1}&period2={period2}&interval=1d")
            result = result["chart"]["result"][0]
            indicators = result["indicators"]
            quote_data = indicators["quote"][0]
            prices = quote_data["close"]
            adjusted = indicators.get("adjclose", [{"adjclose": prices}])[0]["adjclose"]
            if "adjclose" not in indicators and not symbol.startswith("^"):
                raise ValueError("missing adjusted closes")
            by_day = {}
            empty = [None] * len(prices)
            columns = (quote_data.get(field, empty) for field in ("open", "high", "low", "volume"))
            for stamp, close, adj_close, opening, high, low, volume in zip(
                result["timestamp"], prices, adjusted, *columns, strict=True
            ):
                day = datetime.fromtimestamp(stamp, zone).date().isoformat()
                if day <= cutoff and valid_price(close) and valid_price(adj_close):
                    by_day[day] = [close, adj_close]
                    if all(map(valid_price, (opening, high, low))) and low <= min(opening, close) <= max(opening, close) <= high:
                        volume = volume if type(volume) is int and volume >= 0 else None
                        by_day[day].extend((opening, high, low, volume))
            if by_day:
                destination.write_text(json.dumps(by_day, separators=(",", ":")))
            return by_day
        except (OSError, ValueError, KeyError, TypeError, IndexError) as err:
            if attempt == 3:
                reason = err.code if isinstance(err, HTTPError) else str(err)
                print(f"Missing {symbol}: {reason}", flush=True)
                return {}
            time.sleep(1 + attempt)


def latest_twse_index(day):
    date_param = day.replace("-", "")
    url = f"https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date={date_param}&type=IND&response=json"
    try:
        report = request_json(url)
        if report.get("date") != date_param:
            return None
        for table in report.get("tables", []):
            if "價格指數(臺灣證券交易所)" in (table.get("title") or ""):
                for entry in table["data"]:
                    if entry[0] == "發行量加權股價指數":
                        return float(entry[1].replace(",", ""))
    except (OSError, ValueError, KeyError) as err:
        print(f"Could not verify latest TAIEX close at TWSE: {err}", flush=True)
    return None


def metrics(prices, sessions, moving_averages):
    end = sessions[-1]
    if end not in prices:
        return dict(close=None, returns={}, rs={}, ma={}, distance={})
    close, adjusted_close = prices[end][:2]
    returns = {
        str(period): 100 * (adjusted_close / prices[sessions[-period - 1]][1] - 1)
        for period in PERIODS if len(sessions) > period and sessions[-period - 1] in prices
    }
    ma, distance = {}, {}
    for period in moving_averages:
        dates = sessions[-period:]
        if len(dates) != period or any(day not in prices for day in dates):
            continue
        mean = math.fsum(prices[day][1] for day in dates) / period
        # Express the historical adjusted mean on the scale of the displayed close.
        ma[str(period)] = mean * (close / adjusted_close)
        distance[str(period)] = 100 * (adjusted_close / mean - 1)
    return dict(close=close, returns=returns, rs={}, ma=ma, distance=distance)


def outperform_returns(prices, sessions, price_column):
    latest = prices.get(sessions[-1])
    if latest is None:
        return {}
    return {
        str(period): 100 * (latest[price_column] / prices[sessions[-period - 1]][price_column] - 1)
        for period in OUTPERFORM_PERIODS if sessions[-period - 1] in prices
    }


def pack_history(prices, days, market):
    # Leading nulls are omitted to save space for recently listed stocks.
    start = next((i for i, day in enumerate(days) if day in prices), len(days))
    points = [prices.get(day) for day in days[start:]]
    split_only = [round(point[0], 6) if point else None for point in points] if market == "us" else None
    adjusted = [round(point[1], 6) if point else None for point in points]
    return [start, adjusted, split_only] if split_only is not None else [start, adjusted]


def pack_candles(prices, dates):
    candles = []
    for index, day in enumerate(dates):
        point = prices.get(day)
        if point and len(point) == 6:
            close, _, opening, high, low, volume = point
            candles.append([index, *[round(value, 6) for value in (opening, high, low, close)], volume])
    return candles


def emerging_candles(symbol, dates, zone):
    endpoint = "https://ws.api.cnyes.com/ws/api/v1/charting/history?"
    newest = date.fromisoformat(dates[-1]) + timedelta(days=1)
    oldest = date.fromisoformat(dates[0])
    first = int(datetime.combine(oldest, datetime.min.time(), zone).timestamp())
    last = int(datetime.combine(newest, datetime.min.time(), zone).timestamp())
    params = {"resolution": "D", "symbol": f"TWG:{symbol}:STOCK", "from": last, "to": first, "quote": 1}
    try:
        history = request_json(endpoint + urlencode(params))["data"]
        columns = [history[key] for key in ("t", "o", "h", "l", "c", "v")]
        points = {datetime.fromtimestamp(stamp, zone).date().isoformat(): (opening, high, low, close, volume)
                  for stamp, opening, high, low, close, volume in zip(*columns, strict=True)}
    except (OSError, ValueError, KeyError, TypeError) as err:
        print(f"Candlestick fallback unavailable for {symbol}: {err}", flush=True)
        return []

    # Check the completed session's volume and range before using a chart bar.
    verified = {}
    official = "https://www.tpex.org.tw/www/zh-tw/emerging/historical?"
    for month in sorted({day[:7] for day in dates if day in points}):
        params = {"type": "Monthly", "date": month.replace("-", "/") + "/01", "code": symbol}
        try:
            report = request_json(official + urlencode(params))
            for day, volume, _, high, low, *_ in report["tables"][0]["data"]:
                year, month, day = day.split("/")
                verified[f"{int(year) + 1911}-{month}-{day}"] = (
                    float(high.replace(",", "")), float(low.replace(",", "")), int(volume.replace(",", "")))
        except (OSError, ValueError, KeyError, TypeError, IndexError) as err:
            print(f"Candlestick cross-check unavailable for {symbol}: {err}", flush=True)

    prices = {}
    for day, point in points.items():
        opening, high, low, close, volume = point
        if all(map(valid_price, point)) and verified.get(day) == (high, low, volume):
            if low <= min(opening, close) <= max(opening, close) <= high:
                prices[day] = [close, close, opening, high, low, int(volume)]
    return pack_candles(prices, dates)


def candle_filename(market, day, group):
    return f"candles-{market}-{day}-{group}.json"


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def rank_returns(rows):
    for period in map(str, PERIODS):
        eligible = sorted((r for r in rows if period in r["returns"]), key=lambda r: r["returns"][period])
        count = len(eligible)
        i = 0
        while i < count:
            j = i + 1
            while j < count and eligible[j]["returns"][period] == eligible[i]["returns"][period]:
                j += 1
            midpoint = (i + j - 1) / 2
            score = 50 if count == 1 else math.floor(1.5 + 98 * midpoint / (count - 1))
            for row in eligible[i:j]:
                row["rs"][period] = score
            i = j


def benchmark_history(market, cutoff, cache):
    _, _, benchmark, _, tz, _ = MARKETS[market]
    baseline = get_history(benchmark, ZoneInfo(tz), cutoff, 0, cache)
    if market == "tw" and cutoff not in baseline:
        close = latest_twse_index(cutoff)
        if valid_price(close):
            baseline[cutoff] = [close, close]
            print(f"TAIEX close for {cutoff} sourced from TWSE", flush=True)
    return baseline


def build_market(market, cutoff, cache, pool, names, output):
    region, exchanges, _, benchmark_name, tz, averages = MARKETS[market]
    zone = ZoneInfo(tz)
    universe = get_universe(region, exchanges)
    baseline = benchmark_history(market, cutoff, cache)
    history_dates = sorted(baseline)
    sessions = history_dates[-251:]
    if len(sessions) != 251:
        raise RuntimeError(f"{market}: benchmark has fewer than 251 sessions")
    print(f"{market.upper()} universe: {len(universe)} securities through {sessions[-1]}", flush=True)
    jobs = {
        pool.submit(get_history, row["yahoo"], zone, cutoff, i, cache): row
        for i, row in enumerate(universe)
    }
    rows = []
    groups = {}
    candle_groups = {}
    candle_sources = {}
    candle_dates = history_dates[-CANDLE_SESSIONS:]
    for job in as_completed(jobs):
        row = jobs[job]
        if market == "tw":
            row["name"] = names.get(row["symbol"], row["name"])
        prices = job.result()
        group = (row["capRank"] - 1) // HISTORY_GROUP_SIZE
        groups.setdefault(group, {})[row["symbol"]] = pack_history(prices, history_dates, market)
        candles = pack_candles(prices, candle_dates)
        if row["exchange"] == "TPEX" and not candles:
            candles = emerging_candles(row["symbol"], candle_dates, zone)
            if candles:
                candle_sources.setdefault(group, {})[row["symbol"]] = "鉅亨網／櫃買中心"
        candle_groups.setdefault(group, {})[row["symbol"]] = candles
        rows.append({**row, **metrics(prices, sessions, averages), "historyGroup": group,
                     "outperform": outperform_returns(prices, sessions, 1 if market == "tw" else 0)})
        if len(rows) % 50 == 0:
            print(f"{market.upper()} processed: {len(rows)}/300", flush=True)
    rows.sort(key=lambda row: row["capRank"])
    ranked_count = sum("60" in row["returns"] for row in rows)
    if ranked_count < 270:
        raise RuntimeError(f"{market}: only {ranked_count}/300 securities have 60-day returns")
    rank_returns(rows)
    for row in rows:
        for field in ("returns", "ma", "distance"):
            row[field] = {key: round(value, 6) for key, value in row[field].items()}
    for group, series in groups.items():
        name = f"{market}-{sessions[-1]}-{group}.json"
        write_json(output / name, {"asOf": sessions[-1], "series": series})
        write_json(output / candle_filename(market, sessions[-1], group),
                   {"asOf": sessions[-1], "dates": candle_dates, "series": candle_groups[group],
                    "sources": candle_sources.get(group, {})})
    return dict(asOf=sessions[-1], benchmark=benchmark_name,
                historyDates=history_dates, outperform=outperform_returns(baseline, sessions, 0),
                benchmarkReturns=metrics(baseline, sessions, ())["returns"],
                averages=averages, rows=rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--through", required=True, type=date.fromisoformat, help="Latest completed market session to include")
    parser.add_argument("--through-us", type=date.fromisoformat, help="Separate US market session cutoff")
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parent / "web")
    parser.add_argument("--cache", required=True, type=Path, help="Parent directory for per-date daily price caches")
    args = parser.parse_args()
    cutoffs = {"tw": args.through.isoformat(), "us": (args.through_us or args.through).isoformat()}
    caches = {market: args.cache / "5y" / cutoff for market, cutoff in cutoffs.items()}
    for cache in caches.values():
        cache.mkdir(parents=True, exist_ok=True)
    names = company_names()
    output = args.output
    history = output / "history"
    history.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as stage_dir:
        stage = Path(stage_dir)
        history_stage = stage / "history"
        history_stage.mkdir()
        with ThreadPoolExecutor(max_workers=20) as prices, ThreadPoolExecutor(max_workers=2) as markets:
            pending = {market: markets.submit(build_market, market, cutoffs[market], caches[market], prices, names, history_stage)
                       for market in MARKETS}
            result = {market: job.result() for market, job in pending.items()}
        temporary = stage / "market.json"
        write_json(temporary, dict(fetchedAt=datetime.now(timezone.utc).isoformat(), markets=result))
        compiler = Path(__file__).resolve().with_name("compile-structures.mjs")
        subprocess.run(["node", str(compiler), str(stage)], check=True)
        update_estimates(temporary)
        files = tuple(history_stage.iterdir())
        for path in files:
            os.replace(path, history / path.name)
        os.replace(temporary, output / temporary.name)
        current = {path.name for path in files}
        for path in history.glob("*.json"):
            if path.name not in current:
                path.unlink()
    print(f"Wrote {output / 'market.json'} and {len(files)} history groups", flush=True)



if __name__ == "__main__":
    main()
