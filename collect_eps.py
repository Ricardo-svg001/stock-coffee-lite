"""Fetch publicly displayed annual EPS estimates for the two ranked lists."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import html
import json
import math
from pathlib import Path
import re
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen


def number(value):
    try:
        result = float(str(value).replace(",", "").replace("−", "-"))
    except (ValueError, TypeError):
        return None
    return result if math.isfinite(result) else None


def get(url):
    request = Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json,text/html"})
    try:
        with urlopen(request, timeout=9) as response:
            return response.read().decode("utf-8")
    except HTTPError as error:
        if error.code == 404:
            return ""
        raise


def rows_of(table):
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table, re.S | re.I):
        yield [
            " ".join(html.unescape(re.sub(r"<[^>]+>", "", cell)).split())
            for cell in re.findall(r"<t[hd]\b[^>]*>(.*?)</t[hd]>", row, re.S | re.I)
        ]


def taiwan_estimates(page, source):
    forecasts = []
    for table in re.findall(r"<table\b[^>]*>.*?</table>", page, re.S | re.I):
        rows = list(rows_of(table))
        if not rows:
            continue
        header = rows[0]
        if source == "ToAlpha" and header[:2] == ["年度", "預估 EPS"] and "最高 / 最低" in header:
            for row in rows[1:]:
                if len(row) >= 2 and re.fullmatch(r"20\d{2}E", row[0]):
                    forecasts.append((int(row[0][:4]), number(row[1]), None, None))
            break
        if source == "前進智能投顧" and header[0].startswith("新台幣") and any(
            re.fullmatch(r"20\d{2} \([EF]\)", item) for item in header
        ):
            for row in rows[1:]:
                if row and re.fullmatch(r"每股盈餘[（(]元[）)](?:[－-]稀釋)?", row[0]):
                    for label, value in zip(header[1:], row[1:]):
                        if re.fullmatch(r"20\d{2} \([EF]\)", label):
                            forecasts.append((int(label[:4]), number(value), None, None))
                    break
            break
    return catalog(forecasts)


def catalog(items):
    return {str(year): dict(eps=eps, analysts=count, fiscalEnd=end)
            for year, eps, count, end in items if eps is not None}


def nasdaq_estimates(page, symbol):
    if not page:
        return {}
    data = json.loads(page).get("data") or {}
    normalize = lambda value: value.upper().replace(".", "-")
    if normalize(str(data.get("symbol", ""))) != normalize(symbol):
        return {}
    rows = (data.get("yearlyForecast") or {}).get("rows") or []
    items = []
    for row in rows:
        end = row.get("fiscalEnd") or ""
        match = re.fullmatch(r"[A-Za-z]{3} (20\d{2})", end)
        count = number(row.get("noOfEstimates"))
        if match and count is not None and count > 0:
            items.append((int(match[1]), number(row.get("consensusEPSForecast")), int(count), end))
    return catalog(items)


def yahoo_estimates(page, currency):
    section = re.search(r'<section\b[^>]*data-testid="earningsEstimate"[^>]*>.*?</section>', page, re.S)
    if not section:
        return {}
    rows = list(rows_of(section[0]))
    if not rows or not rows[0] or rows[0][0] != f"Currency in {currency}":
        return {}
    by_label = {row[0]: row[1:] for row in rows[1:] if row}
    items = []
    for label, value, count in zip(rows[0][1:], by_label.get("Avg. Estimate", []), by_label.get("No. of Analysts", [])):
        match = re.fullmatch(r"(?:Current|Next) Year \((20\d{2})\)", label)
        analysts = number(count)
        if match and analysts is not None and analysts > 0:
            items.append((int(match[1]), number(value), int(analysts), None))
    return catalog(items)


def fetch_one(code, row, first_year):
    symbol = row["symbol"]
    yahoo = quote(row["yahoo"], safe="")
    yahoo_url = f"https://finance.yahoo.com/quote/{yahoo}/analysis/"
    currency = "TWD" if code == "tw" else "USD"
    candidates = []
    failures = 0

    def consider(source, url, transform, link=None):
        nonlocal failures
        try:
            years = transform(get(url))
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
            print(f"EPS {symbol} {source}: {error}", flush=True)
            failures += 1
            return
        years = {year: value for year, value in years.items() if int(year) >= first_year}
        if years:
            candidates.append((len(years), dict(source=source, url=link or url, currency=currency, years=years)))

    if code == "us":
        ticker = quote(symbol.replace(".", "-"), safe="")
        consider("Nasdaq", f"https://api.nasdaq.com/api/analyst/{ticker}/earnings-forecast",
                 lambda page: nasdaq_estimates(page, ticker),
                 f"https://www.nasdaq.com/market-activity/stocks/{ticker.lower()}/earnings")
    else:
        consider("ToAlpha", f"https://toalpha.tw/stock/{symbol}/estimates",
                 lambda page: taiwan_estimates(page, "ToAlpha"))
        if not candidates or candidates[0][0] < 3:
            consider("前進智能投顧", f"https://ifa.ai/research/{symbol}tt/",
                     lambda page: taiwan_estimates(page, "前進智能投顧"))
    if not candidates:
        consider("Yahoo Finance", yahoo_url, lambda page: yahoo_estimates(page, currency))
    if not candidates:
        return {"state": "unavailable" if failures else "missing"}
    return max(candidates, key=lambda pair: pair[0])[1]


def write_json(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    temporary.replace(path)


def update_estimates(path):
    data = json.loads(path.read_text())
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with ThreadPoolExecutor(max_workers=8) as pool:
        jobs = {}
        for code, market in data["markets"].items():
            wanted = set(market["epsForecast"]["symbols"])
            year = int(market["asOf"][:4])
            jobs[code] = {
                row["symbol"]: pool.submit(fetch_one, code, row, year)
                for row in market["rows"] if row["symbol"] in wanted
            }
        for code, batch in jobs.items():
            found = {symbol: job.result() for symbol, job in batch.items()}
            forecast = data["markets"][code]["epsForecast"]
            forecast.update(fetchedAt=stamp, bySymbol=found)
            print(f"EPS {code.upper()}: {sum('years' in record for record in found.values())}/{len(found)} symbols", flush=True)
    write_json(path, data)
    return {code: entry["epsForecast"] for code, entry in data["markets"].items()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("market", type=Path)
    parser.add_argument("--sidecar", type=Path)
    args = parser.parse_args()
    estimates = update_estimates(args.market)
    if args.sidecar:
        write_json(args.sidecar, estimates)
