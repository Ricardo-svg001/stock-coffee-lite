"""Collect published Taiwanese and US index option data for the rolling history."""

import argparse
from datetime import date, datetime
import gzip
import json
from pathlib import Path
import re
from urllib.parse import urlencode

from collect_eps import get, number, rows_of
from collect_txo import collect as collect_txo, history as txo_history, window_start


OPTIONISTICS = "https://www.optionistics.com/quotes/stock-option-chains/SPX"
SPX_GAMMA = "https://raw.githubusercontent.com/dhawalc/spx-gamma-levels/main/data/spx-gamma-levels.json"
OCC_SYMBOL = re.compile(r"(SPXW?)\s*(\d{6})([CP])(\d{8})")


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


def collect(previous, tw_day, us_day, tw_csv=()):
    tw = previous.get("tw", {})
    if tw.get("basis") != "TAIFEX":
        tw = dict(asOf="", days={})
    if tw_day > tw["asOf"] or tw_csv:
        try:
            through = date.fromisoformat(tw_day)
            if tw_csv:
                tw = txo_history((path.read_bytes() for path in tw_csv), through)
            else:
                tw = collect_txo(through)
        except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError) as error:
            print(f"TXO archive retained after refresh error: {error}", flush=True)
    return dict(tw=tw, us=us_options(previous.get("us", {}), us_day))


def write_history(path, data):
    content = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    path.write_bytes(gzip.compress(content, compresslevel=6, mtime=0))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tw-day", required=True, type=date.fromisoformat)
    parser.add_argument("--tw-csv", nargs="+", type=Path)
    parser.add_argument("--us-day", required=True, type=date.fromisoformat)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    previous = json.loads(gzip.decompress(args.output.read_bytes())) if args.output.exists() else {}
    data = collect(previous, args.tw_day.isoformat(), args.us_day.isoformat(), args.tw_csv or ())
    write_history(args.output, data)
    for market, snapshot in data.items():
        print(market.upper(), snapshot["asOf"], len(snapshot["days"]), "sessions")


if __name__ == "__main__":
    main()
