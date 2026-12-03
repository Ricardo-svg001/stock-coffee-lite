"""Fetch publicly displayed annual EPS estimates for each market’s stock universe."""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
import html
import json
import math
from pathlib import Path
import re
from threading import Lock
from time import monotonic, sleep
from urllib.error import HTTPError
from urllib.parse import quote, urlencode, urlsplit
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo


def number(value):
    try:
        result = float(str(value).replace(",", "").replace("−", "-"))
    except (ValueError, TypeError):
        return None
    return result if math.isfinite(result) else None


# Price and EPS providers are separate. Space requests to each public EPS host
# even when the two markets are fetched concurrently.
_request_lock = Lock()
_next_request = {}
_unavailable_until = {}
_REQUEST_INTERVAL = 0.16


def _pace(url):
    origin = urlsplit(url).netloc
    while True:
        with _request_lock:
            now = monotonic()
            if _unavailable_until.get(origin, 0) > now:
                raise OSError("provider asked us to delay new requests")
            delay = _next_request.get(origin, now) - now
            if delay <= 0:
                _next_request[origin] = now + _REQUEST_INTERVAL
                return
        sleep(delay)


def get(url):
    request = Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "application/json,text/html"})
    for attempt in range(2):
        _pace(url)
        try:
            with urlopen(request, timeout=9) as response:
                return response.read().decode("utf-8")
        except HTTPError as error:
            if error.code == 404:
                return ""
            if attempt or error.code not in {429, 502, 503, 504}:
                raise
            retry_after = number(error.headers.get("Retry-After"))
            delay = max(2, retry_after or 0)
            # Defer queued traffic to that host as well as the retry.
            with _request_lock:
                host = urlsplit(url).netloc
                until = monotonic() + delay
                if delay > 30:
                    _unavailable_until[host] = until
                else:
                    _next_request[host] = max(_next_request[host], until)
            if delay > 30:
                raise


def rows_of(table):
    for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table, re.S | re.I):
        yield [
            " ".join(html.unescape(re.sub(r"<[^>]+>", "", cell)).split())
            for cell in re.findall(r"<t[hd]\b[^>]*>(.*?)</t[hd]>", row, re.S | re.I)
        ]


def catalog(items):
    return {str(year): dict(eps=eps, analysts=count, fiscalEnd=end)
            for year, eps, count, end in items if eps is not None}


def forecast_date(value):
    if not isinstance(value, str):
        return None
    for pattern in ("%Y-%m-%d", "%m/%d/%Y"):
        try:
            return datetime.strptime(value.strip(), pattern).date().isoformat()
        except ValueError:
            pass
    return None


def factset_estimates(article, first_year):
    body = html.unescape(article.get("content") or "")
    section = re.search(r"市場預估\s*EPS\s*(?:</[a-z][a-z0-9]*>\s*)+(<table\b[^>]*>.*?</table>)", body, re.S | re.I)
    if not section:
        return {}
    rows = list(rows_of(section[1]))
    if not rows or not rows[0] or rows[0][0] != "預估值":
        return {}
    means = next((row[1:] for row in rows[1:] if row and row[0] == "平均值"), [])
    analyst = re.search(r"共\s*(\d+)\s*位分析師[^。]*?做出\s*(20\d{2})\s*年\s*EPS預估", body, re.I)
    items = []
    for label, value in zip(rows[0][1:], means):
        year = re.fullmatch(r"(20\d{2})\s*年(?:\s*[（(]前值[）)])?", label)
        if year and int(year[1]) >= first_year:
            # The number in parentheses is the previous consensus.
            eps = number(re.split(r"[（(]", value, maxsplit=1)[0].strip())
            count = int(analyst[1]) if analyst and analyst[2] == year[1] else None
            items.append((int(year[1]), eps, count, None))
    return catalog(items)


def factset_archive(symbols, first_year, now):
    endpoint = "https://api.cnyes.com/media/api/v1/newslist/category/tw_forecast"
    end = int(now.timestamp())
    month = int(timedelta(days=30).total_seconds())
    start = end - month * 6
    taipei = ZoneInfo("Asia/Taipei")
    found = {}

    def archive_page(lower, upper, page):
        params = urlencode(dict(startAt=lower, endAt=upper, limit=30, page=page))
        for attempt in range(2):
            try:
                listing = json.loads(get(f"{endpoint}?{params}"))["items"]
                return listing["data"], int(listing["last_page"])
            except (OSError, ValueError, TypeError, KeyError) as error:
                if attempt:
                    print(f"EPS FactSet archive {datetime.fromtimestamp(upper, taipei).date()} page {page}: {error}",
                          flush=True)
        return None

    def collect(articles):
        for article in articles:
            match = re.search(r"FactSet\s*最新調查[:：].*?[（(](\d{4,5})-TW[）)]\s*EPS\s*預估",
                              article.get("title") or "", re.I)
            if not match or match[1] not in symbols:
                continue
            symbol = match[1]
            published = article.get("publishAt")
            article_id = article.get("newsId")
            if not isinstance(article_id, int) or not isinstance(published, int) or not start <= published <= end:
                continue
            if symbol in found and found[symbol][0] >= (published, article_id):
                continue
            years = factset_estimates(article, first_year)
            if years:
                day = datetime.fromtimestamp(published, taipei).date().isoformat()
                found[symbol] = ((published, article_id), dict(
                    source="FactSet（鉅亨網）", url=f"https://news.cnyes.com/news/id/{article_id}",
                    currency="TWD", sourceAsOf=day, sourceDateKind="publication", years=years))

    missed = 0
    searched = 0
    # The feed truncates broad date ranges. Use its 30-day windows.
    bounds = [(lower, lower + month) for lower in range(start, end, month)]
    with ThreadPoolExecutor(max_workers=4) as pool:
        first_pages = {pool.submit(archive_page, lower, upper, 1): (lower, upper) for lower, upper in bounds}
        extra_pages = []
        for task in as_completed(first_pages):
            searched += 1
            listing = task.result()
            if listing is None:
                missed += 1
                continue
            articles, last_page = listing
            collect(articles)
            lower, upper = first_pages[task]
            extra_pages.extend(pool.submit(archive_page, lower, upper, page) for page in range(2, last_page + 1))
        for task in as_completed(extra_pages):
            searched += 1
            listing = task.result()
            if listing is None:
                missed += 1
            else:
                collect(listing[0])
    print(f"EPS TW FactSet: {len(found)}/{len(symbols)} with estimates, {missed} failed of {searched} pages", flush=True)
    return {symbol: record for symbol, (_, record) in found.items()}, missed == 0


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
    failures = 0

    def consider(source, url, transform, link=None):
        nonlocal failures
        try:
            page = get(url)
            years = transform(page)
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
            print(f"EPS {symbol} {source}: {error}", flush=True)
            failures += 1
            return
        years = {year: value for year, value in years.items() if int(year) >= first_year}
        if years:
            record = dict(source=source, url=link or url, currency=currency, years=years)
            if source == "Nasdaq":
                annual = json.loads(page)["data"]["yearlyForecast"]
                if source_date := forecast_date(annual.get("asOf")):
                    record["sourceAsOf"] = source_date
            return record
        return None

    record = None
    if code == "us":
        ticker = quote(symbol.replace(".", "-"), safe="")
        record = consider("Nasdaq", f"https://api.nasdaq.com/api/analyst/{ticker}/earnings-forecast",
                          lambda page: nasdaq_estimates(page, ticker),
                          f"https://www.nasdaq.com/market-activity/stocks/{ticker.lower()}/earnings")
    if not record:
        record = consider("Yahoo Finance", yahoo_url, lambda page: yahoo_estimates(page, currency))
    return record or {"state": "unavailable" if failures else "missing"}


def write_json(path, data):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    temporary.replace(path)


def _market_estimates(code, market, stamp):
    rows = {row["symbol"]: row for row in market["rows"]}
    year = int(market["asOf"][:4])
    result, archive_complete = ({}, True)
    if code == "tw":
        result, archive_complete = factset_archive(rows.keys(), year, datetime.fromisoformat(stamp))
    with ThreadPoolExecutor(max_workers=8) as pool:
        jobs = {pool.submit(fetch_one, code, row, year): symbol for symbol, row in rows.items() if symbol not in result}
        for index, job in enumerate(as_completed(jobs), start=len(result) + 1):
            record = job.result()
            if not archive_complete and record.get("state") == "missing":
                record = {"state": "unavailable"}
            result[jobs[job]] = record
            if index % 50 == 0 or index == len(rows):
                covered = sum("years" in entry for entry in result.values())
                print(f"EPS {code.upper()}: {index}/{len(rows)} checked, {covered} with estimates", flush=True)
    return dict(asOf=market["asOf"], fetchedAt=stamp, symbols=list(rows),
                bySymbol={symbol: result[symbol] for symbol in rows})


def update_estimates(path):
    data = json.loads(path.read_text())
    stamp = datetime.now(timezone.utc).isoformat(timespec="seconds")
    with ThreadPoolExecutor(max_workers=len(data["markets"])) as pool:
        jobs = {code: pool.submit(_market_estimates, code, market, stamp) for code, market in data["markets"].items()}
        estimates = {code: job.result() for code, job in jobs.items()}
    for code, entry in data["markets"].items():
        entry["epsForecast"] = estimates[code]
    write_json(path, data)
    return estimates


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("market", type=Path)
    parser.add_argument("--sidecar", type=Path)
    args = parser.parse_args()
    estimates = update_estimates(args.market)
    if args.sidecar:
        write_json(args.sidecar, estimates)
