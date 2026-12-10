import { candleLink, showEpsCandle } from './candles.mjs';
import { $, amount, element, formatPrice, sign } from './ui.mjs';
import {
  OUTPERFORM_DAYS, STAGES, STRUCTURE_MONTHS, outperformRows, prophet, rankEps,
  scanStructure, structureStart, unpackSeries,
} from './research.mjs';

const sectorLabels = {
  'Commercial Services': '商業服務', Communications: '通訊', 'Consumer Durables': '耐久財',
  'Consumer Non-Durables': '非耐久財', 'Consumer Services': '消費服務',
  'Distribution Services': '分銷通路', 'Electronic Technology': '電子科技',
  'Energy Minerals': '能源礦產', Finance: '金融', 'Health Services': '醫療服務',
  'Health Technology': '醫療科技', 'Industrial Services': '工業服務',
  'Non-Energy Minerals': '非能源礦產', 'Process Industries': '加工工業',
  'Producer Manufacturing': '製造業', 'Retail Trade': '零售',
  'Technology Services': '科技服務', Transportation: '運輸', Utilities: '公用事業',
};
const patterns = { cup: '杯柄', u: 'U 型底', none: '長期整理' };
const reasonLabels = {
  missing: '缺少當日收盤資料',
  coverage: '這個視窗的歷史行情不足',
  depth: '尚未找到前高後至少 20% 回落',
  duration: '前高之後的整理時間不足',
  recovery: '回落後尚未重新達到結構門檻',
};
const cache = new Map();
const pageSize = 25;
const pages = { structure: 1, outperform: 1, eps: 1 };
const epsSearch = $('eps-search');
const structureForm = $('structure-form');
const outperformForm = $('outperform-form');
const prophetForm = $('prophet-form');
const structureDialog = $('structure-detail');
let context;
let toolName = 'rs';
let calculation = 0;
let replay;
let replayRequest = 0;

function matchedName(row, query) {
  return [row.symbol, row.name].some(text => text.toLocaleLowerCase().includes(query));
}

function findStock(rows, typed) {
  const query = typed.trim().toLocaleLowerCase();
  if (!query) return undefined;
  const symbol = query.split(' · ')[0];
  const exact = rows.find(row => row.symbol.toLocaleLowerCase() === symbol || row.name.toLocaleLowerCase() === query);
  if (exact) return exact;
  const matches = rows.filter(row => matchedName(row, query));
  return matches.length === 1 ? matches[0] : undefined;
}

function getFile(filename, market) {
  const revision = market.snapshot ? `?v=${encodeURIComponent(market.snapshot)}` : '';
  const key = filename + revision;
  if (!cache.has(key)) {
    const request = fetch(`./history/${key}`).then(async response => {
      if (!response.ok) throw new Error('歷史行情載入失敗，請重新整理再試。');
      const result = await response.json();
      if (result.asOf !== market.asOf) throw new Error('行情日期不一致，請重新整理再試。');
      return result;
    }).catch(error => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, request);
  }
  return cache.get(key);
}

function getSeries({ code, market }, row, adjusted = false) {
  return getFile(`${code}-${market.asOf}-${row.historyGroup}.json`, market)
    .then(group => unpackSeries(group, row, code, adjusted));
}

function stat(label, value, className) {
  const div = element('div');
  div.append(element('span', label), element('strong', value, className));
  return div;
}

function stockButton(row, action) {
  const button = element('button', undefined, 'stock');
  button.type = 'button';
  button.title = `${row.symbol} ${row.name}`;
  button.append(element('strong', row.symbol), element('span', row.name));
  button.addEventListener('click', action);
  return button;
}

function numeric(value, unit) {
  return element('span', amount(value, unit), sign(value));
}

function price(value) {
  return Number.isFinite(value) ? formatPrice.format(value) : '—';
}

function table(title, headings, data) {
  const node = element('table');
  node.append(element('caption', title, 'sr-only'));
  const headRow = node.createTHead().insertRow();
  for (const title of headings) {
    const th = element('th', title);
    th.scope = 'col';
    headRow.append(th);
  }
  const body = node.createTBody();
  for (const row of data) {
    const tr = body.insertRow();
    for (const value of row) tr.insertCell().append(value);
  }
  return node;
}

function pageRows(name, rows, refresh) {
  const container = $(`${name}-pages`);
  const max = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = pages[name] = Math.min(pages[name], max);
  container.replaceChildren();
  if (max > 1) {
    const buttons = element('div');
    for (const [step, label] of [[-1, '上一頁'], [1, '下一頁']]) {
      const button = element('button', label, 'outline');
      button.type = 'button';
      button.disabled = page + step < 1 || page + step > max;
      button.addEventListener('click', () => {
        pages[name] += step;
        refresh();
      });
      buttons.append(button);
    }
    container.append(element('span', `第 ${page} / ${max} 頁`), buttons);
  }
  return rows.slice((page - 1) * pageSize, page * pageSize);
}

function renderOutperform() {
  const { market, onStockDetails } = context;
  const data = new FormData(outperformForm);
  const days = Number(data.get('days'));
  const rule = data.get('rule');
  const required = rule === 'all' ? OUTPERFORM_DAYS : rule === 'medium' ? [days, 20, 60] : [days];
  const results = outperformRows(market, required, days, data.get('search'));
  const valid = market.rows.filter(row => required.every(period => Number.isFinite(row.outperform?.[period]))).length;
  $('outperform-summary').replaceChildren(...OUTPERFORM_DAYS.map(period =>
    stat(`${market.benchmark} · ${period} 日`, amount(market.outperform[period]), sign(market.outperform[period]))));
  $('outperform-status').textContent = `${results.length} 檔符合・${valid} 檔有可比較行情・依 ${days} 日超額報酬排序`;
  const page = pageRows('outperform', results, renderOutperform);
  const headings = ['股票', `${days} 日個股報酬`, ...OUTPERFORM_DAYS.map(period => `${period} 日超額`)];
  const values = page.map(({ row, excess }) => [
    stockButton(row, () => onStockDetails(row)), numeric(row.outperform[days]),
    ...OUTPERFORM_DAYS.map(period => numeric(excess[period], ' pp')),
  ]);
  $('outperform-table').replaceChildren(results.length ? table('跑贏大盤個股', headings, values) :
    element('p', '沒有符合條件的股票。', 'empty'));
}

let bootstrapForecasts;
const epsSources = {
  tw: new Set(['FactSet（鉅亨網）', 'Yahoo Finance']),
  us: new Set(['Nasdaq', 'Yahoo Finance']),
};

function acceptedForecast(forecast, code) {
  if (!forecast?.bySymbol) return null;
  const sources = epsSources[code];
  const entries = Object.entries(forecast.bySymbol);
  const accepted = entries.filter(([, record]) => sources.has(record?.source) ||
    (!record?.source && ['missing', 'unavailable'].includes(record?.state)));
  return accepted.length === entries.length ? forecast : { ...forecast, bySymbol: Object.fromEntries(accepted) };
}

function coversMarket(forecast, market) {
  return forecast?.asOf === market.asOf && forecast.bySymbol &&
    market.rows.every(row => Object.hasOwn(forecast.bySymbol, row.symbol));
}

async function forecastsFor(market, code) {
  const embedded = acceptedForecast(market.epsForecast, code);
  const embeddedCoversMarket = coversMarket(embedded, market);
  bootstrapForecasts ??= fetch('./eps.json').then(response => {
    if (!response.ok) throw new Error('EPS 資料載入失敗');
    return response.json();
  }).catch(() => {
    bootstrapForecasts = undefined;
    return null;
  });
  const initial = acceptedForecast((await bootstrapForecasts)?.[code], code);
  if (embeddedCoversMarket && Date.parse(embedded.fetchedAt) > Date.parse(initial?.fetchedAt)) return embedded;
  if (coversMarket(initial, market)) return initial;
  return embedded?.asOf === market.asOf ? embedded : null;
}

function epsStock({ row, rank }) {
  const label = element('div', undefined, 'eps-stock');
  const name = element('span', row.name, 'eps-company');
  name.title = row.name;
  const link = element('a', undefined, 'eps-candle-link');
  link.href = candleLink(row.symbol);
  link.setAttribute('aria-label', `查看 ${row.symbol} ${row.name} 的 K 線與成交量`);
  link.append(element('strong', rank ? `${rank}. ${row.symbol}` : row.symbol), element('span', 'K 線'));
  label.append(link, name, element('span', `市值第 ${row.capRank}`, 'eps-meta'));
  return label;
}

function forecastCell(entry) {
  const node = element('div', undefined, 'eps-value');
  const label = entry.fiscalEnd ? `FY ${entry.year} · ${entry.fiscalEnd.split(' ')[0]}` : `FY ${entry.year}`;
  node.append(element('span', label, 'eps-meta'), element('strong', price(entry.eps)));
  if (Number.isFinite(entry.eps)) {
    const pe = Number.isFinite(entry.pe) ? `${entry.pe.toFixed(1)} 倍` : '—';
    node.append(element('span', `本益比 ${pe}`, 'eps-meta'));
    if (entry.analysts) node.append(element('span', `${entry.analysts} 位分析師`, 'eps-meta'));
  }
  return node;
}

const taipeiTimestamp = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function forecastSource(record) {
  if (!record?.source) {
    return element('span', record?.state === 'missing' ? '未取得公開預估' : '資料待更新', 'eps-meta');
  }
  const source = element(record.url ? 'a' : 'span', record.source, 'eps-source');
  if (record.url) {
    source.href = record.url;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
  }
  const label = element('div', undefined, 'eps-source-info');
  const prefix = record.sourceDateKind === 'publication' ? '發布日 ' : '';
  const date = record.sourceAsOf
    ? element('time', prefix + record.sourceAsOf, 'eps-meta')
    : element('span', '來源日期未確認', 'eps-meta');
  if (record.sourceAsOf) date.dateTime = record.sourceAsOf;
  label.append(source, date);
  return label;
}

async function renderEps() {
  const selected = context;
  const { code, market } = selected;
  const status = $('eps-status');
  const dates = $('eps-data-dates');
  if (!selected.epsRows) {
    status.textContent = '讀取市值前 300 檔的 EPS 預估…';
    dates.hidden = true;
    $('eps-table').replaceChildren();
    $('eps-pages').replaceChildren();
    const forecast = await forecastsFor(market, code);
    if (selected !== context || toolName !== 'eps') return;
    selected.epsForecast = forecast;
    selected.epsRows = rankEps(market, code, forecast);
  }

  const forecast = selected.epsForecast;
  const ranked = selected.epsRows;
  const coverage = ranked.filter(item => item.estimates.some(value => Number.isFinite(value.eps))).length;
  const comparable = ranked.filter(item => item.rank !== null).length;
  const currency = code === 'tw' ? '新台幣' : '美元';
  const query = epsSearch.value.trim().toLocaleLowerCase();
  const matches = query ? ranked.filter(({ row }) => matchedName(row, query)) : ranked;
  status.textContent = `${coverage} / ${ranked.length} 檔有預估・${comparable} 檔可算年化・每股 ${currency}`;
  if (!coversMarket(forecast, market)) status.textContent += '・本期部分預估待更新';
  if (query) status.textContent += `・搜尋 ${matches.length} 檔`;
  const collected = Date.parse(forecast?.fetchedAt);
  const fetchTime = Number.isFinite(collected) ? `${taipeiTimestamp.format(collected)}（台灣時間）` : '待更新';
  const latestSourceDate = ranked.reduce((latest, { record }) =>
    record?.sourceAsOf > latest ? record.sourceAsOf : latest, '');
  dates.textContent = `收盤基準日 ${market.asOf}・本批 EPS 擷取 ${fetchTime}・最新可核對的來源日期 ${latestSourceDate || '未確認'}`;
  dates.hidden = false;

  const page = pageRows('eps', matches, renderEps);
  const headings = ['股票', 'EPS 年化成長', '收盤價', '年度一 EPS', '年度二 EPS', '年度三 EPS', '預估來源與日期'];
  const rows = page.map(item => {
    const { row, record, estimates, growth } = item;
    return [epsStock(item), numeric(growth), price(row.close), ...estimates.map(forecastCell), forecastSource(record)];
  });
  $('eps-table').replaceChildren(rows.length ? table('EPS 年化成長率由高到低', headings, rows) :
    element('p', '沒有符合搜尋的股票。', 'empty'));
}

async function runProphet() {
  const run = ++calculation;
  const selected = context;
  const { code, market } = selected;
  const data = new FormData(prophetForm);
  const status = $('prophet-status');
  const output = $('prophet-results');
  const row = findStock(market.rows, data.get('symbol'));
  output.hidden = true;
  if (!row) {
    status.textContent = '請輸入市值前 300 檔內的股票代號或可唯一辨識的名稱。';
    return;
  }
  status.textContent = '正在讀取個股日線…';
  try {
    const closes = await getSeries(selected, row, true);
    if (run !== calculation || selected !== context) return;
    const entry = data.get('reference');
    const reference = entry ? Number(entry) : row.close;
    const lookback = Number(data.get('lookback'));
    const hold = Number(data.get('hold'));
    const result = prophet(closes, {
      market: code, lookback, hold, reference, latest: row.close, z: Number(data.get('z')),
    });
    const currency = code === 'tw' ? 'TWD' : 'USD';
    status.textContent = `${row.symbol} ${row.name}・${market.asOf} 收盤・回看 ${lookback} 日・持有 ${hold} 日`;
    output.className = 'card';
    const flag = result.bearish ? '停利價低於停損線，依模型判定暫不適用。' :
      '依設定算出的停利與停損價位如下。';
    const facts = element('div', undefined, 'research-facts');
    facts.append(
      stat(`參考買入價 (${currency})`, price(reference)),
      stat(`試算停利價 (${currency})`, price(result.target)),
      stat(`試算停損價 (${currency})`, price(result.stop)),
      stat('平均最大正漲幅', amount(100 * result.averageMax)),
      stat('回看均價', price(result.averagePrice)),
      stat('樣本標準差', price(result.stdev)),
      stat('完整窗口數', String(result.windows)),
    );
    output.replaceChildren(element('h2', '價位試算'), element('p', flag), facts);
    if (result.stop === null) output.append(element('p', '停損線低於最小報價，無可顯示的停損價。'));
    output.hidden = false;
  } catch (error) {
    if (run === calculation && selected === context) status.textContent = error.message;
  }
}

function stageTag(record) {
  return element('span', STAGES[record.stage], `stage ${record.stage}`);
}

async function renderStructure() {
  const selected = context;
  const { code, market } = selected;
  const status = $('structure-status');
  try {
    const report = await getFile(`structure-${code}-${market.asOf}.json`, market);
    if (selected !== context || toolName !== 'structure') return;
    const data = new FormData(structureForm);
    const months = Number(data.get('months'));
    const index = STRUCTURE_MONTHS.indexOf(months);
    const stage = data.get('stage');
    const pattern = data.get('pattern');
    const sector = data.get('sector');
    const query = data.get('search').trim().toLocaleLowerCase();
    const results = [];
    for (const row of market.rows) {
      const summary = report.rows[row.symbol]?.[index];
      const record = stage === 'history' && summary?.last ? { ...summary.last, stage: 'history' } : summary?.current;
      if (!record || (stage && record.stage !== stage) || (sector && row.sector !== sector)) continue;
      if (pattern && (pattern === 'either' ? record.pattern === 'none' : record.pattern !== pattern)) continue;
      if (query && !matchedName(row, query)) continue;
      results.push({ row, record, summary });
    }
    const order = { confirmed: 3, near: 2, forming: 1, history: 0 };
    results.sort((a, b) => order[b.record.stage] - order[a.record.stage] ||
      b.record.ratio - a.record.ratio || a.row.capRank - b.row.capRank);
    const eligible = Object.values(report.rows).filter(values => !['coverage', 'missing'].includes(values[index].reason)).length;
    status.textContent = `${results.length} 檔符合・${eligible} 檔有足夠行情・點股票看結構與回放`;
    const shown = pageRows('structure', results, renderStructure);
    const headings = ['股票', '階段', '型態', '回到前高', '最大回落', '前高日', '低點日', '整理交易日', '最近確認'];
    const values = shown.map(({ row, record, summary }) => [
      stockButton(row, () => openStructure(row, months, stage === 'history' ? record.confirmedAt : null)),
      stageTag(record), patterns[record.pattern], `${(100 * record.ratio).toFixed(1)}%`,
      numeric(-100 * record.drawdown), market.historyDates[record.peak],
      market.historyDates[record.trough], String(record.sessions),
      market.historyDates[summary.last?.confirmedAt] ?? '—',
    ]);
    $('structure-table').replaceChildren(results.length ? table('飆股結構候選', headings, values) :
      element('p', '沒有符合條件的股票。可切換期間、放寬條件或檢查單股。', 'empty'));
  } catch (error) {
    if (selected === context && toolName === 'structure') status.textContent = error.message;
  }
}

function chart(canvas, prices, dates, start, end, record) {
  const plot = canvas.getBoundingClientRect();
  if (plot.width < 100 || plot.height < 80) return;
  const pixelRatio = Math.min(devicePixelRatio || 1, 2);
  const { width, height } = plot;
  canvas.width = Math.round(width * pixelRatio);
  canvas.height = Math.round(height * pixelRatio);
  const ctx = canvas.getContext('2d');
  ctx.scale(pixelRatio, pixelRatio);
  const minX = width < 430 ? 44 : 58, maxX = width - 12;
  const minY = 9, maxY = height - 23;
  const values = prices.slice(start, end + 1).filter(Number.isFinite);
  if (!values.length) return;
  const min = Math.min(...values) * 0.98;
  const max = Math.max(...values) * 1.02;
  const xOf = index => minX + (index - start) / Math.max(1, end - start) * (maxX - minX);
  const yOf = value => maxY - (value - min) / (max - min) * (maxY - minY);
  ctx.lineWidth = 1;
  ctx.font = '11px system-ui';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i += 1) {
    const v = min + (max - min) * i / 4;
    const y = yOf(v);
    ctx.strokeStyle = '#dadbd0';
    ctx.beginPath();
    ctx.moveTo(minX, y);
    ctx.lineTo(maxX, y);
    ctx.stroke();
    ctx.fillStyle = '#506355';
    ctx.fillText(v.toLocaleString('zh-TW', { maximumFractionDigits: v >= 100 ? 0 : 1 }), minX - 5, y + 4);
  }
  ctx.fillText(dates[end], maxX, height - 6);
  if (end > start) {
    ctx.textAlign = 'left';
    ctx.fillText(dates[start], minX, height - 6);
  }
  ctx.lineWidth = 1.6;
  ctx.strokeStyle = '#225744';
  ctx.beginPath();
  let connected = false;
  for (let i = start; i <= end; i += 1) {
    if (!Number.isFinite(prices[i])) {
      connected = false;
      continue;
    }
    const x = xOf(i), y = yOf(prices[i]);
    if (connected) ctx.lineTo(x, y);
    else ctx.moveTo(x, y);
    connected = true;
  }
  ctx.stroke();
  if (record) {
    for (const [index, color] of [[record.peak, '#9f6c32'], [record.trough, '#a13c2d'], [record.confirmedAt, '#225744']]) {
      if (index === null || index < start || index > end) continue;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(xOf(index), yOf(prices[index]), 4.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function renderReplay() {
  if (!replay || !structureDialog.open) return;
  const { dates, prices, start } = replay;
  const slider = $('replay-slider');
  const end = Number(slider.value);
  const { current, history, reason } = scanStructure(prices, dates, start, end);
  const record = current ?? history.at(-1);
  const status = $('structure-detail-status');
  $('replay-date').textContent = dates[end];
  slider.setAttribute('aria-valuetext', dates[end]);
  const prefix = current ? `${STAGES[current.stage]}・${patterns[current.pattern]}` : reasonLabels[reason] ?? '處理中';
  status.textContent = `${prefix}・截至 ${dates[end]}・已確認 ${history.length} 輪`;
  if (!current && record) status.textContent += '・下方明細為最近一輪確認時的數值';
  const facts = $('structure-facts');
  facts.replaceChildren();
  if (record) {
    const labeledPrice = index => `${dates[index]} · ${price(prices[index])}`;
    const percent = ratio => amount(Number.isFinite(ratio) ? 100 * ratio : undefined);
    facts.append(
      stat('前高', labeledPrice(record.peak)),
      stat('回落低點', labeledPrice(record.trough)),
      stat('最大回落', percent(-record.drawdown)),
      stat('整理交易日', String(record.sessions)),
      stat('回到前高', `${(100 * record.ratio).toFixed(1)}%`),
      stat('近 1～3 月最大漲幅', percent(record.momentum)),
      stat('右側近 20 日低點', price(record.rightLow)),
      stat('20 日波動變化', percent(record.volChange)),
      stat('MA20／60 近 5 日變化', `${percent(record.ma20Change)} ／ ${percent(record.ma60Change)}`),
    );
  }
  const rounds = $('structure-rounds');
  rounds.replaceChildren();
  if (history.length) {
    rounds.append(element('span', '確認日期'));
    for (const item of history) {
      const button = element('button', `第 ${item.round} 輪 · ${dates[item.confirmedAt]}`, 'outline');
      button.type = 'button';
      button.addEventListener('click', () => {
        slider.value = item.confirmedAt;
        renderReplay();
      });
      rounds.append(button);
    }
  }
  chart($('structure-chart'), prices, dates, start, end, record);
}

async function openStructure(row, months, targetEnd) {
  const selected = context;
  const { market } = selected;
  replay = null;
  $('structure-title').textContent = `${row.symbol} ${row.name}`;
  $('structure-detail-status').textContent = '正在讀取個股日線…';
  $('structure-replay').hidden = true;
  if (!structureDialog.open) structureDialog.showModal();
  const request = ++replayRequest;
  try {
    const prices = await getSeries(selected, row);
    if (selected !== context || request !== replayRequest || !structureDialog.open) return;
    const dates = market.historyDates;
    const start = structureStart(dates, months);
    const slider = $('replay-slider');
    slider.min = start;
    slider.max = dates.length - 1;
    slider.value = targetEnd ?? slider.max;
    replay = { dates, prices, start };
    $('structure-replay').hidden = false;
    renderReplay();
  } catch (error) {
    if (request === replayRequest) $('structure-detail-status').textContent = error.message;
  }
}

export function mountResearch(code, market, onStockDetails) {
  context = { code, market, onStockDetails };
  pages.structure = pages.outperform = pages.eps = 1;
  epsSearch.value = '';
  const stocks = [...market.rows].sort((a, b) => a.symbol.localeCompare(b.symbol, 'en', { numeric: true }));
  $('prophet-stocks').replaceChildren(...stocks.map(row => new Option(row.name, `${row.symbol} · ${row.name}`)));
  $('prophet-symbol').value = code === 'tw' ? '2330' : 'AAPL';
  prophetForm.elements.reference.value = '';
  const sector = $('structure-sector');
  const values = [...new Set(market.rows.map(row => row.sector).filter(Boolean))];
  const labels = values.map(value => [sectorLabels[value] ?? value, value]);
  labels.sort((a, b) => a[0].localeCompare(b[0], 'zh-TW'));
  sector.replaceChildren(new Option('全部產業', ''), ...labels.map(([label, value]) => new Option(label, value)));
  $('structure-table').replaceChildren();
  $('structure-pages').replaceChildren();
  $('structure-status').textContent = '正在載入結構資料…';
}

export function showResearch(tool) {
  toolName = tool;
  if (tool === 'structure') void renderStructure();
  if (tool === 'prophet') {
    if (prophetForm.checkValidity()) void runProphet();
  }
  if (tool === 'outperform') renderOutperform();
  if (tool === 'eps') void renderEps();
  syncCandle();
}

function syncCandle() {
  const current = toolName === 'eps' ? context : undefined;
  void showEpsCandle(current?.code, current?.market, getFile);
}

addEventListener('hashchange', syncCandle);

epsSearch.addEventListener('input', () => {
  pages.eps = 1;
  void renderEps();
});

outperformForm.addEventListener('submit', event => event.preventDefault());
outperformForm.addEventListener('input', () => {
  pages.outperform = 1;
  renderOutperform();
});
structureForm.addEventListener('input', () => {
  pages.structure = 1;
  void renderStructure();
});
structureForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!context) return;
  const data = new FormData(structureForm);
  const row = findStock(context.market.rows, data.get('search'));
  if (row) void openStructure(row, Number(data.get('months')));
  else $('structure-status').textContent = '請輸入市值前 300 檔內的股票代號或可唯一辨識的名稱。';
});
prophetForm.addEventListener('submit', event => {
  event.preventDefault();
  if (context) void runProphet();
});
for (const button of document.querySelectorAll('[data-z]')) {
  button.addEventListener('click', () => { prophetForm.elements.z.value = button.dataset.z; });
}
$('replay-slider').addEventListener('input', renderReplay);
new ResizeObserver(() => {
  if (replay && structureDialog.open) {
    const { prices, dates, start } = replay;
    const end = Number($('replay-slider').value);
    const { current, history } = scanStructure(prices, dates, start, end);
    chart($('structure-chart'), prices, dates, start, end, current ?? history.at(-1));
  }
}).observe($('structure-chart'));
