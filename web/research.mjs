export const OUTPERFORM_DAYS = [5, 10, 20, 60];
export const STRUCTURE_MONTHS = [6, 12, 24, 60];
export const STAGES = {
  forming: '結構發展中',
  near: '結構接近完成',
  confirmed: '結構符合',
  history: '歷史確認',
};

const isPrice = value => Number.isFinite(value) && value > 0;
const mean = values => values.reduce((total, value) => total + value, 0) / values.length;
const deviation = values => {
  const center = mean(values);
  return Math.sqrt(values.reduce((total, value) => total + (value - center) ** 2, 0) / (values.length - 1));
};

export function unpackSeries(group, row, market, adjusted = false) {
  const [offset, totalReturn, splitOnly] = group.series[row.symbol] ?? [];
  const values = market === 'us' && !adjusted ? splitOnly : totalReturn;
  return values ? Array(offset).fill(null).concat(values) : [];
}

export function outperformRows(market, required, order, query = '') {
  const results = [];
  const needle = query.trim().toLocaleLowerCase();
  for (const row of market.rows) {
    if (needle && ![row.symbol, row.name].some(value => value.toLocaleLowerCase().includes(needle))) continue;
    const excess = Object.fromEntries(OUTPERFORM_DAYS.map(day => [day, row.outperform?.[day] - market.outperform?.[day]]));
    if (required.every(day => excess[day] > 0)) results.push({ row, excess });
  }
  return results.sort((a, b) => (b.excess[order] - a.excess[order]) || a.row.capRank - b.row.capRank);
}

export function roundExit(price, market, up) {
  if (!isPrice(price)) return null;
  const ticks = [[10, 1], [50, 5], [100, 10], [500, 50], [1000, 100], [Infinity, 500]];
  const cents = price * 100;
  const tick = market === 'tw' ? ticks.find(([cap]) => price < cap)[1] : 1;
  const rounded = tick * (up ? Math.ceil(cents / tick - 1e-9) : Math.floor(cents / tick + 1e-9));
  return rounded > 0 ? rounded / 100 : null;
}

export function prophet(prices, { market, lookback, hold, z, reference, latest }) {
  if (!Number.isInteger(lookback) || lookback < 5 || lookback > 500 ||
      !Number.isInteger(hold) || hold < 1 || hold > 60 || hold >= lookback || !(z >= 0 && z <= 5)) {
    throw new Error('請確認回看 5～500 日、持有 1～60 日且短於回看天數，z 介於 0～5。');
  }
  if (!isPrice(reference) || !isPrice(latest)) throw new Error('參考買入價與最新收盤價須大於 0。');
  const series = prices.slice(-lookback);
  if (series.length !== lookback || !series.every(isPrice)) {
    throw new Error('所選回看期間缺少完整收盤資料，請縮短回看天數或改查其他股票。');
  }
  const priceScale = latest / series.at(-1);
  const windows = lookback - hold;
  let maximumTotal = 0;
  for (let start = 0; start < windows; start += 1) {
    const highest = Math.max(...series.slice(start + 1, start + hold + 1));
    maximumTotal += Math.max(0, highest / series[start] - 1);
  }
  const averageMax = maximumTotal / windows;
  const averagePrice = mean(series) * priceScale;
  const stdev = deviation(series) * priceScale;
  const standardError = stdev / Math.sqrt(lookback);
  const rawTarget = reference * (1 + averageMax / 2);
  const rawStop = averagePrice - z * standardError;
  return {
    target: roundExit(rawTarget, market, true), stop: roundExit(rawStop, market, false),
    rawTarget, rawStop, averageMax, averagePrice, stdev, standardError, windows,
    bearish: rawTarget < rawStop,
  };
}

export function annualForecasts(record, baseYear, close, market) {
  const years = record?.years ?? {};
  const available = Object.keys(years).map(Number).filter(year => year >= baseYear && Number.isFinite(years[year]?.eps));
  const start = market === 'us' && available.length ? Math.min(...available) : baseYear;
  return [start, start + 1, start + 2].map(year => {
    const estimate = years[year];
    const eps = estimate?.eps;
    return { year, eps, analysts: estimate?.analysts, fiscalEnd: estimate?.fiscalEnd,
      pe: isPrice(close) && isPrice(eps) ? close / eps : null };
  });
}

export function threeYearGrowth(forecasts) {
  if (forecasts.length !== 3 || !forecasts.every(({ eps }) => isPrice(eps))) return null;
  return (Math.sqrt(forecasts[2].eps / forecasts[0].eps) - 1) * 100;
}

export function rankEps(market, code, forecasts) {
  const startYear = Number(market.asOf.slice(0, 4));
  const ranked = market.rows.map(row => {
    const record = forecasts?.bySymbol?.[row.symbol];
    const estimates = annualForecasts(record, startYear, row.close, code);
    return { row, record, estimates, growth: threeYearGrowth(estimates) };
  });
  ranked.sort((a, b) => (b.growth ?? -Infinity) - (a.growth ?? -Infinity) || a.row.capRank - b.row.capRank);
  return ranked.map((item, index) => ({ ...item, rank: Number.isFinite(item.growth) ? index + 1 : null }));
}

function shiftMonths(day, months) {
  const [year, month, date] = day.split('-').map(Number);
  const result = new Date(Date.UTC(year, month - 1 + months, 1));
  const finalDate = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(date, finalDate));
  return result.toISOString().slice(0, 10);
}

export function structureStart(dates, months, end = dates.length - 1) {
  const floor = shiftMonths(dates[end], -months);
  return dates.findIndex(d => d >= floor);
}

function maxMomentum(prices, index) {
  const rates = [20, 40, 60].map(days => prices[index - days])
    .filter(isPrice).map(base => prices[index] / base - 1);
  return rates.length ? Math.max(...rates) : null;
}

function stageAt(prices, peak, index) {
  const ratio = prices[index] / prices[peak];
  const momentum = maxMomentum(prices, index);
  if (ratio >= 0.98 && momentum > 0.30) return 'confirmed';
  if (ratio >= 0.90) return 'near';
  if (ratio >= 0.80) return 'forming';
  return null;
}

function extrema(prices, start, end, better) {
  let index = -1;
  for (let i = start; i <= end; i += 1) {
    if (isPrice(prices[i]) && (index < 0 || better(prices[i], prices[index]))) index = i;
  }
  return index;
}

function identifyPattern(prices, peak, trough, end) {
  const top = prices[peak], bottom = prices[trough];
  const bottomBand = bottom + (top - bottom) * 0.25;
  const lowDays = prices.slice(peak + 1, end + 1).filter(value => isPrice(value) && value <= bottomBand).length;
  if (trough - peak < 15 || end - trough < 15 || lowDays < 10) return 'none';
  const highestRim = extrema(prices, Math.max(trough + 15, end - 25), end - 5, (a, b) => a > b);
  if (highestRim < 0 || prices[highestRim] < top * 0.90) return 'u';
  const handleLow = extrema(prices, highestRim + 1, end - 1, (a, b) => a < b);
  if (handleLow < 0) return 'u';
  const rim = prices[highestRim], low = prices[handleLow];
  const pullback = 1 - low / rim;
  return pullback >= 0.03 && pullback <= 0.15 && low >= (top + bottom) / 2 &&
    prices[end] >= (rim + low) / 2 ? 'cup' : 'u';
}

function maChange(prices, end, day) {
  if (end < day + 4) return null;
  const recent = prices.slice(end - day + 1, end + 1);
  const former = prices.slice(end - day - 4, end - 4);
  return recent.every(isPrice) && former.every(isPrice) ? mean(recent) / mean(former) - 1 : null;
}

function volatility(prices, end) {
  if (end < 20) return null;
  const points = prices.slice(end - 20, end + 1);
  if (!points.every(isPrice)) return null;
  return deviation(points.slice(1).map((value, index) => value / points[index] - 1));
}

function describeStructure(prices, peak, trough, end, stage, round, confirmedAt = null) {
  const recentVol = volatility(prices, end), priorVol = volatility(prices, end - 20);
  const rightLow = extrema(prices, Math.max(trough + 1, end - 19), end, (a, b) => a < b);
  return {
    peak, trough, end, stage, round, confirmedAt,
    ratio: prices[end] / prices[peak],
    drawdown: 1 - prices[trough] / prices[peak],
    sessions: end - peak,
    momentum: maxMomentum(prices, end),
    pattern: identifyPattern(prices, peak, trough, end),
    rightLow: rightLow < 0 ? null : prices[rightLow],
    volChange: priorVol > 0 && recentVol !== null ? recentVol / priorVol - 1 : null,
    ma20Change: maChange(prices, end, 20),
    ma60Change: maChange(prices, end, 60),
  };
}

export function scanStructure(prices, dates, start, end = dates.length - 1) {
  if (!isPrice(prices[end])) return { reason: 'missing', history: [] };
  const first = prices.findIndex((value, index) => index >= start && index <= end && isPrice(value));
  if (first < 0 || first - start > 5 || shiftMonths(dates[first], 3) > dates[end]) {
    return { reason: 'coverage', history: [] };
  }
  let peak = first;
  let matureDate = shiftMonths(dates[peak], 3);
  let trough = null;
  let current = null;
  let reason = 'depth';
  const history = [];

  for (let i = first + 1; i <= end; i += 1) {
    const price = prices[i];
    if (!isPrice(price)) continue;
    const last = history.at(-1);
    const peakPrice = prices[peak];
    if (trough === null && price > peakPrice) {
      peak = i;
      matureDate = shiftMonths(dates[peak], 3);
      continue;
    }
    if (trough === null && price <= peakPrice * 0.80) trough = i;
    if (trough === null) continue;
    if (price < prices[trough]) trough = i;
    reason = 'duration';
    const mature = dates[i] >= matureDate && (!last || i - last.confirmedAt >= 20);
    if (!mature) {
      // A fresh high before the minimum base length starts a new observation.
      if (price > peakPrice) {
        peak = i;
        matureDate = shiftMonths(dates[peak], 3);
        trough = null;
      }
      continue;
    }
    const stage = stageAt(prices, peak, i);
    reason = 'recovery';
    if (stage === 'confirmed') {
      const mayConfirm = !last || peakPrice > prices[last.peak];
      if (mayConfirm) {
        const candidate = describeStructure(prices, peak, trough, i, stage, history.length + 1, i);
        history.push(candidate);
        if (i === end) current = candidate;
        trough = null;
        // The next round needs a new high above the previous one.
        if (price >= peakPrice) {
          peak = i;
          matureDate = shiftMonths(dates[peak], 3);
        }
        continue;
      }
    }
    if (i === end && stage) {
      current = describeStructure(prices, peak, trough, i, stage === 'confirmed' ? 'near' : stage, history.length + 1);
    }
  }
  const previous = history.at(-1);
  if (!current && previous && trough === null) {
    const stage = stageAt(prices, previous.peak, end);
    if (stage) current = describeStructure(prices, previous.peak, previous.trough, end, stage, previous.round, previous.confirmedAt);
  }
  return { current, history, reason: current ? null : reason };
}
