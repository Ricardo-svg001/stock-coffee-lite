"""Build a rolling two-calendar-month history of TAIFEX TXO day-session quotes."""

import argparse
from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import date, timedelta
import gzip
import json
import math
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen


SOURCE = "https://www.taifex.com.tw/cht/3/optDataDown"
FIELDS = ("交易日期", "契約", "到期月份(週別)", "履約價", "買賣權", "交易時段",
          "契約到期日", "收盤價", "結算價", "成交量", "未沖銷契約數")
QUOTES = FIELDS[-4:]


def window_start(day):
    year, month = divmod(day.year * 12 + day.month - 3, 12)
    month += 1
    return date(year, month, min(day.day, monthrange(year, month)[1]))


def download(period):
    start, end = period
    params = urlencode(dict(queryStartDate=start.strftime("%Y/%m/%d"),
                            queryEndDate=end.strftime("%Y/%m/%d"), down_type="1",
                            commodity_id="TXO", commodity_id2=""))
    request = Request(f"{SOURCE}?{params}", headers={
        "User-Agent": "StockCoffeeDailyRefresh/1.0", "Referer": "https://www.taifex.com.tw/cht/3/dlOptDailyMarketView",
    })
    for attempt in range(2):
        try:
            with urlopen(request, timeout=35) as response:
                return response.read()
        except OSError:
            if attempt:
                raise


def value(raw):
    raw = raw.strip()
    if not raw or raw in {"-", "--"}:
        return None
    number = float(raw.replace(",", ""))
    if not math.isfinite(number):
        raise ValueError(f"Invalid options quote: {raw}")
    return int(number) if number.is_integer() else number


def parse_day(raw):
    day = raw.strip().replace("/", "")
    return date.fromisoformat(f"{day[:4]}-{day[4:6]}-{day[6:]}")


def parse_history(documents, through):
    start = window_start(through)
    lowest, highest = start.isoformat(), through.isoformat()
    days = {}
    for raw in documents:
        try:
            content = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            content = raw.decode("cp950")
        reader = csv.DictReader(content.splitlines())
        if not set(FIELDS) <= set(reader.fieldnames or []):
            raise ValueError("TAIFEX options CSV has missing columns")
        for row in reader:
            if row["契約"].strip() != "TXO" or row["交易時段"].strip() != "一般":
                continue
            day = parse_day(row["交易日期"]).isoformat()
            expiry = parse_day(row["契約到期日"]).isoformat()
            if not lowest <= day <= highest or expiry < day:
                continue
            side = row["買賣權"].strip()
            if side not in {"買權", "賣權"}:
                raise ValueError(f"Unexpected TXO side: {side}")
            strike = value(row["履約價"])
            if not isinstance(strike, int) or strike <= 0:
                raise ValueError(f"Unexpected TXO strike: {strike}")
            series = row["到期月份(週別)"].strip()
            chain = days.setdefault(day, {}).setdefault((expiry, series), {})
            sides = chain.setdefault(strike, {})
            quote = [value(row[field]) for field in QUOTES]
            if side in sides and quote != sides[side]:
                raise ValueError(f"Conflicting TXO rows: {day} {series} {strike} {side}")
            sides[side] = quote

    if not days:
        raise ValueError("No TXO day-session records returned")
    missing = [None] * len(QUOTES)
    history = {
        day: [[expiry, series, [[strike, *sides.get("買權", missing), *sides.get("賣權", missing)]
                                for strike, sides in sorted(chain.items())]]
              for (expiry, series), chain in sorted(chains.items())]
        for day, chains in sorted(days.items())
    }
    return dict(start=lowest, asOf=max(history), days=history)


def collect(through):
    start = window_start(through)
    blocks = []
    while start <= through:
        end = min(start + timedelta(days=20), through)
        blocks.append((start, end))
        start = end + timedelta(days=1)
    with ThreadPoolExecutor(max_workers=3) as pool:
        return parse_history(pool.map(download, blocks), through)


def write_history(path, data):
    content = json.dumps(data, separators=(",", ":")).encode("utf-8")
    path.write_bytes(gzip.compress(content, compresslevel=6, mtime=0))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--through", required=True, type=date.fromisoformat)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--csv", nargs="+", type=Path)
    args = parser.parse_args()
    history = (parse_history((path.read_bytes() for path in args.csv), args.through)
               if args.csv else collect(args.through))
    write_history(args.output, history)
    print(f"TXO {history['start']} to {history['asOf']}: {len(history['days'])} sessions")


if __name__ == "__main__":
    main()
