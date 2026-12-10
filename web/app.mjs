import { ORDER_LINES, screen } from './screen.mjs';
import { $, amount, element, formatPrice, sign } from './ui.mjs';
import { mountResearch, showResearch } from './tools.mjs';
import { showOptions } from './options.mjs';

const filters = $('filters');
const detail = $('detail');
const marketButtons = [...document.querySelectorAll('[data-market]')];
const number = Number.isFinite;
const pageSize = 25;
const toolInfo = {
  rs: ['RS 與均線選股', '比較誰領先市場，再用均線找出符合趨勢的股票。'],
  structure: ['飆股結構', '找出深度整理後重新接近前高的股票。'],
  prophet: ['先知不等式', '以個股歷史收盤試算短線停利價與停損線。'],
  outperform: ['跑贏大盤', '比較個股在相同交易期間的超額報酬。'],
  eps: ['EPS 預估', '市值前 300 檔依 EPS 年化成長率排序。'],
  options: ['大盤選擇權', '依交易日與到期契約查詢選擇權價位。'],
};
const toolLinks = [...document.querySelectorAll('[data-tool]')];
let activeTool = parseTool();

let markets;
let activeMarket = new URLSearchParams(location.search).get('market') === 'us' ? 'us' : 'tw';
let shown = [];
let page = 1;

function setNumber(id, value) {
  const target = $(id);
  target.textContent = amount(value);
  target.className = sign(value);
}

function mountMarket() {
  const market = markets[activeMarket];
  for (const button of marketButtons) button.setAttribute('aria-pressed', String(button.dataset.market === activeMarket));
  $('market-label').textContent = activeMarket === 'tw' ? '台股選股' : '美股選股';
  $('date').textContent = market.asOf;
  $('universe').textContent = activeMarket === 'tw' ? '上市櫃普通股・市值前 300' : '美國交易所普通股・市值前 300';

  $('ma-controls').replaceChildren(...market.averages.map(day => {
    const label = element('label', undefined, 'select-line');
    const select = element('select');
    select.name = `ma-${day}`;
    for (const [text, value] of [['不限', ''], ['站上', 'above'], ['跌破', 'below'], ['附近 ±3%', 'near']]) {
      select.add(new Option(text, value));
    }
    label.append(element('span', `${day} 日線`), select);
    return label;
  }));
  const near = $('near');
  near.replaceChildren(...market.averages.map(day => new Option(`${day} 日線`, day)));
  near.value = activeMarket === 'tw' ? 20 : 50;
  mountResearch(activeMarket, market, row => openDetail(row, market, currentOptions(market)));
  switchTool(activeTool);
  render();
}

function currentOptions(market) {
  const data = new FormData(filters);
  const period = data.get('period');
  return {
    market: activeMarket,
    period,
    minimum: Number(data.get('minimum')),
    beat: data.has('beat'),
    benchmark: market.benchmarkReturns[period],
    arrangement: data.get('arrangement'),
    positions: market.averages.map(day => [day, data.get(`ma-${day}`)]).filter(([, value]) => value),
    search: $('search').value,
    sort: $('sort').value,
    near: $('near').value,
  };
}

function render() {
  if (!markets) return;
  const market = markets[activeMarket];
  const options = currentOptions(market);
  const { period, benchmark, arrangement, sort } = options;
  const returns = market.rows.map(row => row.returns[period]).filter(number).sort((a, b) => a - b);
  const center = (returns.length - 1) / 2;
  const median = returns.length ? (returns[Math.floor(center)] + returns[Math.ceil(center)]) / 2 : undefined;
  $('baseline-label').textContent = `${market.benchmark} · ${period} 日`;
  setNumber('baseline', benchmark);
  $('beat-count').textContent = `${returns.filter(value => value > benchmark).length} 檔`;
  setNumber('median', median);
  $('coverage').textContent = `${returns.length} / ${market.rows.length}`;
  $('near-field').hidden = sort !== 'pullback';
  const activeAverages = options.positions.length + Number(Boolean(arrangement));
  $('ma-active').textContent = activeAverages ? `已選 ${activeAverages} 項` : '';
  const guide = $('order-guide');
  guide.hidden = !arrangement;
  if (arrangement === 'cluster') guide.textContent = ORDER_LINES[activeMarket].map(day => `${day} 日線`).join('、');
  else if (arrangement) {
    const length = arrangement.startsWith('strict') ? 4 : 3;
    const arrow = arrangement.endsWith('Up') ? ' ＞ ' : ' ＜ ';
    guide.textContent = ORDER_LINES[activeMarket].slice(0, length).map(day => `MA${day}`).join(arrow);
  }

  shown = screen(market.rows, options);
  const pages = Math.max(1, Math.ceil(shown.length / pageSize));
  page = Math.min(page, pages);
  $('match-count').textContent = `${shown.length} 檔符合・${period} 個交易日・均線欄為乖離率`;
  $('table-scroll').hidden = !shown.length;
  $('empty').hidden = shown.length > 0;
  $('empty').textContent = '沒有符合條件的股票。可放寬 RS 或均線條件再查。';
  $('export').disabled = !shown.length;
  $('pagination').hidden = pages === 1;
  $('page-count').textContent = `第 ${page} / ${pages} 頁`;
  $('prev').disabled = page === 1;
  $('next').disabled = page === pages;

  const headings = ['股票', 'RS', `${period} 日報酬`, '超額報酬', '收盤', ...market.averages.map(day => `MA${day}`)];
  const heading = element('tr');
  for (const name of headings) {
    const th = element('th', name);
    th.scope = 'col';
    heading.append(th);
  }
  $('head').replaceChildren(heading);
  $('rows').replaceChildren(...shown.slice((page - 1) * pageSize, page * pageSize).map(row => {
    const tr = element('tr');
    const td = element('td');
    const button = element('button', undefined, 'stock');
    button.type = 'button';
    button.title = `${row.symbol} ${row.name}｜查看各均線`;
    button.append(element('strong', row.symbol), element('span', row.name));
    button.addEventListener('click', () => openDetail(row, market, options));
    td.append(button);
    const score = element('td');
    score.append(element('span', row.rs[period] ?? '—', row.rs[period] >= 90 ? 'score high' : 'score'));
    const stockReturn = row.returns[period];
    const excess = stockReturn - benchmark;
    tr.append(td, score, element('td', amount(stockReturn), sign(stockReturn)),
      element('td', amount(excess, ' pp'), sign(excess)), element('td', formatPrice.format(row.close)));
    for (const day of market.averages) tr.append(element('td', amount(row.distance[day]), sign(row.distance[day])));
    return tr;
  }));
}

function openDetail(row, market, { period, benchmark }) {
  $('detail-code').textContent = `${row.exchange} · ${row.symbol} · 市值第 ${row.capRank}`;
  $('detail-title').textContent = row.name;
  $('detail-summary').textContent = `收盤 ${formatPrice.format(row.close)}　RS ${row.rs[period] ?? '—'}　${period} 日超額 ${amount(row.returns[period] - benchmark, ' pp')}`;
  $('detail-link').href = `https://finance.yahoo.com/quote/${encodeURIComponent(row.yahoo)}/`;
  $('detail-values').replaceChildren(...market.averages.map(day => {
    const tr = element('tr');
    tr.append(element('td', `MA${day}`), element('td', number(row.ma[day]) ? formatPrice.format(row.ma[day]) : '—'),
      element('td', amount(row.distance[day]), sign(row.distance[day])));
    return tr;
  }));
  detail.showModal();
}

function exportCsv() {
  const market = markets[activeMarket];
  const { period, benchmark } = currentOptions(market);
  const header = ['日期', '市場', '代號', '名稱', '市值名次', 'RS', `${period}日報酬(%)`, '超額報酬(百分點)', '收盤', ...market.averages.flatMap(day => [`MA${day}`, `MA${day}乖離(%)`])];
  const lines = shown.map(row => [
    market.asOf, row.exchange, row.symbol, row.name, row.capRank, row.rs[period],
    row.returns[period], number(row.returns[period]) ? row.returns[period] - benchmark : '', row.close,
    ...market.averages.flatMap(day => [row.ma[day], row.distance[day]]),
  ]);
  const escapeCsv = value => {
    if (number(value)) return String(value);
    const raw = String(value ?? '');
    const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  const csv = [header, ...lines].map(row => row.map(escapeCsv).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const link = element('a');
  link.href = url;
  link.download = `stock-coffee-rs-${activeMarket}-${period}d-${market.asOf}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseTool() {
  const value = new URLSearchParams(location.search).get('tool');
  if (value === 'operations') return 'eps';
  return Object.hasOwn(toolInfo, value) ? value : 'rs';
}

function toolUrl(tool) {
  const url = new URL(location.href);
  url.hash = '';
  url.searchParams.set('market', activeMarket);
  if (tool === 'rs') url.searchParams.delete('tool');
  else url.searchParams.set('tool', tool);
  return url;
}

function switchTool(tool) {
  activeTool = tool;
  const [title, intro] = tool === 'options'
    ? activeMarket === 'tw'
      ? ['臺指選擇權', '用期交所日盤資料，查期貨推估價、支撐、壓力與未平倉變化。']
      : ['S&P 500 指數選擇權', '查 SPX 與 SPXW 的履約價、成交量與未平倉量。']
    : toolInfo[tool];
  $('title').textContent = title;
  $('intro').textContent = intro;
  $('market-data-card').hidden = tool === 'options';
  $('market-label').textContent = tool === 'options'
    ? (activeMarket === 'tw' ? '台股衍生品' : '美股衍生品')
    : (activeMarket === 'tw' ? '台股選股' : '美股選股');
  document.title = `${title}｜Stock Coffee`;
  for (const link of toolLinks) {
    const code = link.dataset.tool;
    link.href = toolUrl(code);
    if (code === tool) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
    $(`panel-${code}`).hidden = code !== tool;
  }
  showResearch(tool);
  if (tool === 'options') void showOptions(activeMarket);
}

for (const link of toolLinks) link.addEventListener('click', event => {
  if (!markets || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
  event.preventDefault();
  if (link.dataset.tool === activeTool) return;
  history.pushState(null, '', toolUrl(link.dataset.tool));
  switchTool(link.dataset.tool);
});
addEventListener('popstate', () => {
  const market = new URLSearchParams(location.search).get('market') === 'us' ? 'us' : 'tw';
  if (!markets) return;
  if (market === activeMarket) {
    const tool = parseTool();
    if (tool !== activeTool) switchTool(tool);
  } else {
    activeMarket = market;
    activeTool = parseTool();
    page = 1;
    mountMarket();
  }
});

function update() {
  page = 1;
  render();
}

for (const button of marketButtons) button.addEventListener('click', () => {
  if (!markets || button.dataset.market === activeMarket) return;
  activeMarket = button.dataset.market;
  page = 1;
  $('search').value = '';
  const url = new URL(location.href);
  url.hash = '';
  url.searchParams.set('market', activeMarket);
  history.replaceState(null, '', url);
  mountMarket();
});
$('toggle-ma').addEventListener('click', event => {
  const button = event.currentTarget;
  button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
});
filters.addEventListener('change', update);
filters.addEventListener('submit', event => event.preventDefault());
$('search').addEventListener('input', update);
$('sort').addEventListener('change', update);
$('near').addEventListener('change', update);
$('prev').addEventListener('click', () => { page -= 1; render(); });
$('next').addEventListener('click', () => { page += 1; render(); });
$('export').addEventListener('click', exportCsv);
$('reset').addEventListener('click', () => {
  filters.reset();
  $('search').value = '';
  $('sort').value = 'rs';
  $('near').value = activeMarket === 'tw' ? 20 : 50;
  update();
});

try {
  const response = await fetch('./market.json');
  if (!response.ok) throw new Error(`行情檔載入失敗 (${response.status})`);
  ({ markets } = await response.json());
  const snapshot = response.headers.get('x-snapshot-id');
  for (const market of Object.values(markets)) market.snapshot = snapshot;
  mountMarket();
} catch (error) {
  $('table-scroll').hidden = true;
  $('match-count').textContent = '行情載入失敗';
  $('empty').hidden = false;
  $('empty').textContent = '請重新整理頁面後再試。';
  console.error(error);
}
