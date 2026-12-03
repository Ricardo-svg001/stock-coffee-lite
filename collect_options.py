"""Collect published Taiwanese and US index option data for the rolling history."""

import argparse
from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime
import gzip
import json
from pathlib import Path
import re
from urllib.parse import urlencode

from collect_eps import get, number, rows_of


TOALPHA = "https://toalpha.tw/market/options"
OPTIONISTICS = "https://www.optionistics.com/quotes/stock-option-chains/SPX"
SPX_GAMMA = "https://raw.githubusercontent.com/dhawalc/spx-gamma-levels/main/data/spx-gamma-levels.json"
TA_SERIES = ("f", "lo", "hi", "cw", "pw", "mp")
LEVEL_KEYS = ("forward", "low", "high", "resistance", "support", "pain")
OCC_SYMBOL = re.compile(r"(SPXW?)\s*(\d{6})([CP])(\d{8})")


def window_start(day):
    year, month = divmod(day.year * 12 + day.month - 3, 12)
    month += 1
    return date(year, month, min(day.day, monthrange(year, month)[1]))


def number_text(text):
    match = re.match(r"^\s*([\d,.]+)", text)
    return number(match[1]) if match else None


def published_objects(page):
    # Read the exact data delivered with the public charts without running page code.
    decoder = json.JSONDecoder()
    stream = "".join(decoder.raw_decode(page[m.end():])[0][1] for m in re.finditer(
        r"self\.__next_f\.push\((?=\[1,)", page))
    positions = re.search(r'"id":"pos".{0,500}?"(20\d{2}/\d{2}/\d{2})"', stream, re.S)
    chain = re.search(r'"s":(?=\[\{"k":)', stream)
    history = re.search(r'"p":(?=\{"d":\[)', stream)
    if not all((positions, chain, history)):
        raise ValueError("ToAlpha public chart data is unavailable")
    quotes, end = decoder.raw_decode(stream[chain.end():])
    rest = stream[chain.end() + end:]
    if not rest.startswith(',"x":'):
        raise ValueError("ToAlpha contract identifier is missing")
    contract = decoder.raw_decode(rest[5:])[0]
    series = decoder.raw_decode(stream[history.end():])[0]
    day = date.fromisoformat(positions[1].replace("/", "-")).isoformat()
    if series["d"][-1] != day or any(len(series[key]) != len(series["d"]) for key in TA_SERIES):
        raise ValueError("ToAlpha trading dates and chart arrays differ")
    return day, contract, quotes, series


def expired_toalpha(page, start):
    for table in re.findall(r"<table\b[^>]*>.*?</table>", page, re.S | re.I):
        rows = list(rows_of(table))
        if not rows or rows[0][:3] != ["到期日", "契約", "一週前(看的那天)"]:
            continue
        for row in rows[1:]:
            if len(row) < 10:
                continue
            expiry = re.match(r"(20\d{2})/(\d{1,2})/(\d{1,2})", row[0])
            earlier = re.fullmatch(r"(\d{1,2})/(\d{1,2})", row[2])
            if not expiry or not earlier:
                continue
            year, month, day = map(int, expiry.groups())
            expiry_day = date(year, month, day)
            month_then, day_then = map(int, earlier.groups())
            as_of = date(year - (month_then > month), month_then, day_then)
            if as_of < start or as_of >= expiry_day:
                continue
            bounds = re.split(r"[～~]", row[4])
            if len(bounds) != 2:
                continue
            values = [number_text(value) for value in (row[3], *bounds, *row[8:11])]
            if len(values) != len(LEVEL_KEYS):
                continue
            yield as_of.isoformat(), dict(expiry=expiry_day.isoformat(), series=row[1],
                                         levels=dict(zip(LEVEL_KEYS, values)))
        return


def install_toalpha(day, expiry, summary, chart, quotes, days, floor):
    symbol = summary["e"]
    for index, seen in enumerate(chart["d"]):
        if not floor <= seen <= day:
            continue
        levels = {key: chart[prop][index] for key, prop in zip(LEVEL_KEYS, TA_SERIES)}
        out = dict(expiry=expiry, series=symbol, levels=levels)
        if seen == day:
            levels.update(atm=summary["sd"], iv=summary["iv"], callOi=summary["coi"],
                          putOi=summary["poi"], callWallOi=summary["cwo"], putWallOi=summary["pwo"])
            out["strikes"] = [[line.get(k) for k in ("k", "cs", "c", "dc", "ps", "p", "dp")]
                              for line in sorted(quotes, key=lambda line: line["k"])]
        previous = days.setdefault(seen, {}).get((expiry, symbol), {})
        if seen != day and "strikes" in previous:
            continue
        days[seen][expiry, symbol] = out


def taiwan_options(previous):
    page = get(TOALPHA)
    day, active, quotes, chart = published_objects(page)
    start = window_start(date.fromisoformat(day))
    if previous.get("asOf", "") > day:
        return previous
    floor = start.isoformat()
    days = {seen: {(entry["expiry"], entry["series"]): entry for entry in chains}
            for seen, chains in previous.get("days", {}).items() if floor <= seen <= day}
    install_toalpha(day, active["ed"], active, chart, quotes, days, floor)
    symbols = sorted(set(re.findall(r'href="/market/options\?e=(\d{6}(?:[WF]\d)?)#pos"', page))
                     - {active["e"]})

    def fetch_contract(symbol):
        html = get(f"{TOALPHA}?{urlencode(dict(e=symbol))}")
        stamp, summary, strikes, dates = published_objects(html)
        if stamp != day or summary["e"] != symbol:
            raise ValueError("source returned a different contract or session")
        return summary["ed"], summary, dates, strikes

    with ThreadPoolExecutor(max_workers=4) as pool:
        requests = {pool.submit(fetch_contract, symbol): symbol for symbol in symbols}
        for request in as_completed(requests):
            try:
                expiry, summary, dates, strikes = request.result()
                install_toalpha(day, expiry, summary, dates, strikes, days, floor)
            except (OSError, ValueError, KeyError, IndexError) as error:
                print(f"ToAlpha {requests[request]}: {error}", flush=True)
    for seen, entry in expired_toalpha(page, start):
        chains = days.setdefault(seen, {})
        expiry = entry["expiry"]
        if not any(key[0] == expiry for key in chains):
            chains[(expiry, entry["series"])] = entry
    return dict(asOf=day, defaultSeries=active["e"],
                days={seen: [chain for _, chain in sorted(chains.items())]
                      for seen, chains in sorted(days.items())})


def parse_spx(page, day):
    stamp = re.search(r'Data as of(?:<!-- -->)?\s*<time dateTime="(20\d{2}-\d{2}-\d{2})"', page)
    if not stamp or stamp[1] != day:
        return []
    contracts = {}
    for table in re.findall(r"<table\b[^>]*>.*?</table>", page, re.S | re.I):
        rows = list(rows_of(table))
        if len(rows) < 3 or rows[1][:8] != ["Symbol", "Bid", "Ask", "Price", "TPrice", "Vol", "OI", "NS"]:
            continue
        for row in rows[2:]:
            if len(row) != 17:
                continue
            for offset, start, side in ((0, 0, "C"), (9, 4, "P")):
                match = OCC_SYMBOL.fullmatch(row[offset])
                if not match or match[3] != side:
                    continue
                expiry = datetime.strptime(match[2], "%y%m%d").date().isoformat()
                strike = int(match[4]) / 1000
                if expiry < day or strike <= 0 or number(row[8]) != strike:
                    continue
                chain = contracts.setdefault((expiry, match[1]), {})
                quote = chain.setdefault(strike, [None] * 8)
                quote[start:start + 4] = [number(row[offset + i]) for i in (3, 5, 6, 1)]
    return [dict(expiry=expiry, series=root, strikes=[[strike, *quotes] for strike, quotes in sorted(chain.items())],
                 source="Optionistics")
            for (expiry, root), chain in sorted(contracts.items())]


def us_options(previous, target):
    floor = window_start(date.fromisoformat(target)).isoformat()
    days = {day: chains for day, chains in previous.get("days", {}).items() if day >= floor}
    try:
        for row in json.loads(get(SPX_GAMMA)):
            day = row["date"]
            if row["symbol"] != "SPX" or not floor <= day <= target:
                continue
            chain = dict(series="全契約 Gamma", expiry=None, source="SquawkFlow",
                         levels=dict(spot=row["spot"], gammaCall=row["call_wall"], gammaPut=row["put_wall"],
                                     gammaFlip=row["zero_gamma_flip"]), interestDate=row.get("oi_settle_date"))
            days[day] = [chain, *(item for item in days.get(day, []) if item.get("expiry"))]
    except (OSError, ValueError, KeyError, TypeError) as error:
        print(f"SPX gamma archive retained after refresh error: {error}", flush=True)
    if not any(entry.get("strikes") for entry in days.get(target, [])):
        query = urlencode(dict(date=target, expirations=0, greeks=0, nonstd=-1, putcall="all", range="ntm"))
        try:
            chains = parse_spx(get(f"{OPTIONISTICS}?{query}"), target)
            if chains:
                days[target] = [*days.get(target, []), *chains]
        except (OSError, ValueError) as error:
            print(f"SPX chain retained after refresh error: {error}", flush=True)
    return dict(asOf=max(days, default=""), days=dict(sorted(days.items())))


def collect(previous, us_day):
    result = {}
    for code, fetch in (("tw", lambda: taiwan_options(previous.get("tw", {}))),
                        ("us", lambda: us_options(previous.get("us", {}), us_day))):
        try:
            result[code] = fetch()
        except (OSError, ValueError, KeyError, IndexError, TypeError) as error:
            print(f"{code.upper()} options retained after refresh error: {error}", flush=True)
            result[code] = previous.get(code, dict(asOf="", days={}))
    return result


def write_history(path, data):
    content = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    path.write_bytes(gzip.compress(content, compresslevel=6, mtime=0))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--us-day", required=True, type=date.fromisoformat)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    previous = json.loads(gzip.decompress(args.output.read_bytes())) if args.output.exists() else {}
    data = collect(previous, args.us_day.isoformat())
    write_history(args.output, data)
    for market, snapshot in data.items():
        print(market.upper(), snapshot["asOf"], len(snapshot["days"]), "sessions")


if __name__ == "__main__":
    main()
