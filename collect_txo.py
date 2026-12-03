"""Calculate TXO price levels and curves from TAIFEX day-session settlements."""

from calendar import monthrange
from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import date, time, timedelta, datetime
from math import erfc, exp, isfinite, log, sqrt
from urllib.parse import urlencode
from urllib.request import Request, urlopen


DOWNLOAD = "https://www.taifex.com.tw/cht/3/optDataDown"
SOURCE = "https://www.taifex.com.tw/cht/3/dlOptDailyMarketView"
FIELDS = ("交易日期", "契約", "到期月份(週別)", "履約價", "買賣權", "交易時段",
          "契約到期日", "結算價", "未沖銷契約數")


def window_start(day):
    year, month = divmod(day.year * 12 + day.month - 3, 12)
    month += 1
    return date(year, month, min(day.day, monthrange(year, month)[1]))


def download(period):
    start, end = period
    query = urlencode(dict(queryStartDate=start.strftime("%Y/%m/%d"),
                           queryEndDate=end.strftime("%Y/%m/%d"), down_type="1",
                           commodity_id="TXO", commodity_id2=""))
    request = Request(f"{DOWNLOAD}?{query}", headers={
        "User-Agent": "StockCoffeeDailyRefresh/1.0", "Referer": SOURCE,
    })
    for attempt in range(2):
        try:
            with urlopen(request, timeout=35) as response:
                return response.read()
        except OSError:
            if attempt:
                raise


def add_quotes(result, raw, lower, upper):
    try:
        content = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        content = raw.decode("cp950")
    reader = csv.DictReader(content.splitlines())
    if not set(FIELDS) <= set(reader.fieldnames or []):
        raise ValueError("TAIFEX options CSV has missing columns")
    for row in reader:
        if (row["契約"] or "").strip() != "TXO" or (row["交易時段"] or "").strip() != "一般":
            continue
        stamp = row["交易日期"].strip().replace("/", "-")
        expiry = row["契約到期日"].strip()
        expiry = f"{expiry[:4]}-{expiry[4:6]}-{expiry[6:]}"
        if not lower <= stamp <= upper or expiry < stamp:
            continue
        series = row["到期月份(週別)"].strip()
        strike = numeric(row["履約價"])
        side = {"買權": 0, "賣權": 2}.get(row["買賣權"].strip())
        if not isinstance(strike, int) or strike <= 0 or side is None:
            raise ValueError("Invalid TAIFEX strike or side")
        quote = result.setdefault(stamp, {}).setdefault((expiry, series), {}).setdefault(strike, [None] * 4)
        values = [numeric(row["結算價"]), numeric(row["未沖銷契約數"])]
        if quote[side:side + 2] != [None, None] and quote[side:side + 2] != values:
            raise ValueError(f"Conflicting options quotes: {stamp} {series} {strike}")
        quote[side:side + 2] = values


def numeric(raw):
    raw = raw.strip().replace(",", "")
    if raw in {"", "-", "--"}:
        return None
    value = float(raw)
    if not isfinite(value) or value < 0:
        raise ValueError(f"Invalid options quote: {raw}")
    return int(value) if value.is_integer() else value


def implied_volatility_time(forward, strike, premium, call):
    """Black-76, zero discounting. Return annual IV times the square root of years."""
    intrinsic = max((forward - strike) * (1 if call else -1), 0)
    ceiling = forward if call else strike
    if premium is None or not intrinsic < premium < ceiling:
        return None
    log_ratio = log(forward / strike)
    low, high = 0., 8.
    root_two = sqrt(2)
    for _ in range(36):
        vol = (low + high) / 2
        d1 = log_ratio / vol + vol / 2
        d2 = d1 - vol
        if call:
            estimate = (forward * erfc(-d1 / root_two) - strike * erfc(-d2 / root_two)) / 2
        else:
            estimate = (strike * erfc(d2 / root_two) - forward * erfc(d1 / root_two)) / 2
        if estimate < premium:
            low = vol
        else:
            high = vol
    return (low + high) / 2


def wall(rows, field):
    return max((row for row in rows if (row[field] or 0) > 0), key=lambda row: row[field], default=None)


def max_pain(rows):
    call_qty = call_notional = 0
    put_qty = sum(row[4] or 0 for row in rows)
    put_notional = sum(row[0] * (row[4] or 0) for row in rows)
    best = None
    for strike, _, calls, _, puts in rows:
        put_qty -= puts or 0
        put_notional -= strike * (puts or 0)
        payoff = strike * (call_qty - put_qty) - call_notional + put_notional
        if best is None or payoff < best[0]:
            best = payoff, strike
        call_qty += calls or 0
        call_notional += strike * (calls or 0)
    return best[1] if best else None


def model_chain(day, expiry, series, quotes):
    rows = [[strike, *quote] for strike, quote in sorted(quotes.items())]
    calls = sum(row[2] or 0 for row in rows)
    puts = sum(row[4] or 0 for row in rows)
    levels = dict(callOi=calls, putOi=puts, pain=max_pain(rows) if calls or puts else None)
    chain = dict(expiry=expiry, series=series, levels=levels, strikes=rows)
    atm = min((row for row in rows if (row[1] or 0) > 0 and (row[3] or 0) > 0),
              key=lambda row: (abs(row[1] - row[3]), -((row[2] or 0) + (row[4] or 0))), default=None)
    if not atm:
        return chain
    strike, call, _, put, _ = atm
    forward = strike + call - put
    if forward <= 0:
        return chain
    near = [row for row in rows if .9 * forward <= row[0] <= 1.1 * forward]
    resistance = wall((row for row in near if row[0] >= forward), 2)
    support = wall((row for row in near if row[0] <= forward), 4)
    levels.update(forward=forward, atm=call + put,
                  resistance=resistance[0] if resistance else None, callWallOi=resistance[2] if resistance else None,
                  support=support[0] if support else None, putWallOi=support[4] if support else None)

    # Taiwan local time. Use a consistent 18:00 valuation and a 13:30 expiry.
    valuation = datetime.combine(date.fromisoformat(day), time(18))
    expiration = datetime.combine(date.fromisoformat(expiry), time(13, 30))
    years = (expiration - valuation).total_seconds() / (365 * 86400)
    if years <= 0:
        return chain
    total = implied_volatility_time(forward, strike, call, True)
    root_t = sqrt(years)
    if total is not None:
        levels.update(low=round(forward * exp(-total), 1), high=round(forward * exp(total), 1),
                      iv=round(total / root_t, 5))
    curve = []
    for strike, call, _, put, _ in near:
        is_call = strike >= forward
        total = implied_volatility_time(forward, strike, call if is_call else put, is_call)
        if total is not None:
            curve.append([strike, round(total / root_t, 4)])
    if curve:
        chain["volatility"] = curve
    return chain


def history(documents, through):
    lower, upper = window_start(through).isoformat(), through.isoformat()
    days = {}
    for raw in documents:
        add_quotes(days, raw, lower, upper)
    if not days or max(days) != upper:
        raise ValueError(f"TAIFEX day-session data for {upper} is unavailable")
    output = {
        day: [model_chain(day, expiry, series, quotes) for (expiry, series), quotes in sorted(contracts.items())]
        for day, contracts in sorted(days.items())
    }
    current = output[upper]
    default = next((chain["series"] for chain in current
                    if (date.fromisoformat(chain["expiry"]) - through).days > 1
                    and chain["levels"].get("forward")), current[0]["series"])
    return dict(asOf=upper, basis="TAIFEX", defaultSeries=default, days=output)


def collect(through):
    start = window_start(through)
    periods = []
    while start <= through:
        end = min(start + timedelta(days=20), through)
        periods.append((start, end))
        start = end + timedelta(days=1)
    with ThreadPoolExecutor(max_workers=3) as pool:
        return history(pool.map(download, periods), through)
