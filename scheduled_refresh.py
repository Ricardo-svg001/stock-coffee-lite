#!/usr/bin/env python3
"""Publish one validated close-of-session market snapshot to the private Site."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, time, timedelta, timezone
import getpass
import gzip
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zoneinfo import ZoneInfo

from collect_options import collect as collect_options, write_history
from refresh import CANDLE_SESSIONS, MARKETS, benchmark_history, candle_filename

ORIGIN = "https://stock-coffee-rs-lab.seer51000.chatgpt.site"
ROOT = Path(__file__).resolve().parent
OPTIONS_FILE = "index-options-taifex.json.gz"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def call_site(token, path, payload=None, *, raw=False):
    headers = {"OAI-Sites-Authorization": "Bearer " + token, "Accept": "application/json",
               "User-Agent": "StockCoffeeDailyRefresh/1.0"}
    if payload is not None:
        headers["Content-Type"] = "application/octet-stream"
    request = Request(ORIGIN + path, data=payload, headers=headers, method="GET" if payload is None else "PUT")
    with build_opener(NoRedirect()).open(request, timeout=90) as response:
        return response.read() if raw else json.load(response)


def latest_cutoffs(now):
    safe_closes = {"tw": time(15), "us": time(17, 30)}
    cutoffs = {}
    for market, settings in MARKETS.items():
        local = now.astimezone(ZoneInfo(settings[4]))
        day = local.date()
        if local.time() < safe_closes[market]:
            day -= timedelta(days=1)
        while day.weekday() >= 5:
            day -= timedelta(days=1)
        cutoffs[market] = day.isoformat()
    return cutoffs


def check_latest(market, cutoff, cache):
    destination = cache / "5y" / cutoff
    destination.mkdir(parents=True, exist_ok=True)
    baseline = benchmark_history(market, cutoff, destination)
    if not baseline:
        raise RuntimeError(f"{market}: benchmark did not return a trading calendar")
    return max(baseline)


def pack_snapshot(folder, expected=None):
    path = folder / "market.json"
    data = json.loads(path.read_bytes())["markets"]
    dates = {code: entry["asOf"] for code, entry in data.items()}
    if expected is not None and dates != expected:
        raise ValueError(f"Market dates changed during rebuild: expected {expected}, got {dates}")
    contents = {"market.json": path.read_bytes()}
    for code, market in data.items():
        rows = market["rows"]
        if len(rows) != 300 or len({row["symbol"] for row in rows}) != 300:
            raise ValueError(f"{code}: market universe must contain 300 unique symbols")
        if sum(row["close"] is not None for row in rows) < 285:
            raise ValueError(f"{code}: ineligible snapshot, fewer than 285 stocks with a fresh close")
        if market["historyDates"][-1] != dates[code] or len(market["historyDates"]) < 1170:
            raise ValueError(f"{code}: incomplete 5-year market calendar")
        if any(key not in market["outperform"] for key in ("5", "10", "20", "60")):
            raise ValueError(f"{code}: missing benchmark returns")
        for group in range(15):
            name = f"history/{code}-{dates[code]}-{group}.json"
            raw = (folder / name).read_bytes()
            parsed = json.loads(raw)
            symbols = {row["symbol"] for row in rows if row["historyGroup"] == group}
            if parsed["asOf"] != dates[code] or set(parsed["series"]) != symbols:
                raise ValueError(f"Invalid chart data group {name}")
            contents[name] = raw
            name = f"history/{candle_filename(code, dates[code], group)}"
            raw = (folder / name).read_bytes()
            parsed = json.loads(raw)
            if (parsed["asOf"] != dates[code] or parsed["dates"] != market["historyDates"][-CANDLE_SESSIONS:]
                    or set(parsed["series"]) != symbols):
                raise ValueError(f"Invalid candle data group {name}")
            contents[name] = raw
        name = f"history/structure-{code}-{dates[code]}.json"
        raw = (folder / name).read_bytes()
        parsed = json.loads(raw)
        if parsed["asOf"] != dates[code] or set(parsed["rows"]) != {row["symbol"] for row in rows}:
            raise ValueError(f"Invalid structure report {name}")
        contents[name] = raw
    compressed = {name: gzip.compress(payload, compresslevel=6, mtime=0) for name, payload in contents.items()}
    options = folder / OPTIONS_FILE
    if options.exists():
        compressed[OPTIONS_FILE] = options.read_bytes()
    start = 4
    while True:
        offset = start
        files = {}
        for name, payload in compressed.items():
            files[name] = [offset, len(payload)]
            offset += len(payload)
        catalog = json.dumps(dict(asOf=dates, files=files), separators=(",", ":")).encode()
        if len(catalog) + 4 == start:
            break
        start = len(catalog) + 4
    return dates, struct.pack(">I", len(catalog)) + catalog + b"".join(compressed.values())


def publish(folder, token, expected=None):
    dates, payload = pack_snapshot(folder, expected)
    result = call_site(token, "/internal/snapshot", payload)
    persisted = call_site(token, "/internal/refresh-status")
    if persisted.get("asOf") != dates or persisted.get("id") != result["id"]:
        raise RuntimeError(f"Readback of committed dates failed: {persisted.get('asOf')}")
    readback = call_site(token, "/market.json")
    for code, snapshot in readback["markets"].items():
        name = f"/history/structure-{code}-{dates[code]}.json?v={persisted['id']}"
        structure = call_site(token, name)
        if snapshot["asOf"] != dates[code] or len(structure["rows"]) != 300 or structure["asOf"] != dates[code]:
            raise RuntimeError(f"{code}: user-facing data readback failed")
    if not result.get("unchanged"):
        for code, day in dates.items():
            name = f"history/{candle_filename(code, day, 0)}"
            served = call_site(token, f"/{name}?v={persisted['id']}")
            if served != json.loads((folder / name).read_bytes()):
                raise RuntimeError(f"{code}: candlestick readback failed")
    options = folder / OPTIONS_FILE
    if options.exists() and not result.get("unchanged"):
        if call_site(token, "/" + OPTIONS_FILE, raw=True) != options.read_bytes():
            raise RuntimeError("Index options history readback failed")
    print(json.dumps({"result": "unchanged" if result.get("unchanged") else "updated",
                      "asOf": dates, "updatedAt": persisted["updatedAt"]}), flush=True)


def refresh_options(folder, token, latest_tw_day, latest_us_day):
    path = folder / OPTIONS_FILE
    try:
        previous = json.loads(gzip.decompress(call_site(token, "/" + OPTIONS_FILE, raw=True)))
    except (OSError, EOFError, ValueError):
        previous = {}
    history = collect_options(previous, latest_tw_day, latest_us_day)
    if any(market["days"] for market in history.values()):
        write_history(path, history)


def run(token):
    active = call_site(token, "/internal/refresh-status").get("asOf", {})
    cutoffs = latest_cutoffs(datetime.now(timezone.utc))
    with tempfile.TemporaryDirectory(prefix="stock-coffee-close-") as temporary:
        folder = Path(temporary)
        cache = folder / "cache"
        with ThreadPoolExecutor(max_workers=2) as pool:
            jobs = {code: pool.submit(check_latest, code, cutoff, cache) for code, cutoff in cutoffs.items()}
            expected = {code: job.result() for code, job in jobs.items()}
        if any(expected.get(market, "") < last for market, last in active.items()):
            raise RuntimeError(f"Latest source dates {expected} are older than the published dates {active}")
        if expected == active:
            print(json.dumps({"result": "unchanged", "asOf": active}), flush=True)
            return
        output = folder / "snapshot"
        subprocess.run(
            [sys.executable, str(ROOT / "refresh.py"), "--through", cutoffs["tw"],
             "--through-us", cutoffs["us"], "--cache", str(cache), "--output", str(output)],
            check=True,
        )
        refresh_options(output, token, expected["tw"], expected["us"])
        publish(output, token, expected)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed-from", type=Path, help="Publish an already generated, verified snapshot once")
    args = parser.parse_args()
    token = getpass.getpass("Site service access: ") if sys.stdin.isatty() else sys.stdin.readline().strip()
    if not token:
        parser.error("Site service token required on stdin")
    try:
        if args.seed_from:
            publish(args.seed_from, token)
        else:
            run(token)
    except HTTPError as error:
        response = error.read(512)
        try:
            message = json.loads(response).get("error", "Site request failed")
        except (ValueError, AttributeError):
            message = "Site request failed"
        raise SystemExit(f"Site HTTP {error.code}: {message}") from None


if __name__ == "__main__":
    main()
