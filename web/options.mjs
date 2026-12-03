import { $, element, formatPrice } from './ui.mjs';
import { renderTXO } from './options-charts.mjs';

const daySelect = $('options-day');
const expirySelect = $('options-expiry');
const strikeFilter = $('options-strike');
const previous = $('options-prev');
const next = $('options-next');
const integer = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 0 });
const strikesFormat = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 3 });
const sourceUrls = {
  TAIFEX: 'https://www.taifex.com.tw/cht/3/dlOptDailyMarketView',
  Optionistics: 'https://www.optionistics.com/quotes/stock-option-chains/SPX',
  SquawkFlow: 'https://squawkflow.com/gex',
};
const quotes = {
  tw: [['結算價', formatPrice], ['未平倉', integer], ['未平倉日變化', integer]],
  us: [['最後成交價', formatPrice], ['成交量', integer], ['未平倉', integer], ['買價', formatPrice]],
};
let market;
let snapshot;
let request;

const chainKey = ({ expiry, series }) => `${expiry}/${series}`;
const pretty = (value, format = integer) => Number.isFinite(value) ? format.format(value) : '—';

function seriesLabel({ expiry, series }) {
  if (!expiry) return series;
  if (market === 'us') return `${expiry} · ${series}`;
  const kind = series.includes('W') ? '週三選' : series.includes('F') ? '週五選' : '月選';
  return `${expiry} · ${/^\d/.test(series) ? `${kind} ${series}` : series}`;
}

function header(text, scope, className) {
  const cell = element('th', text, className);
  cell.scope = scope;
  return cell;
}

function buildTable(rows) {
  const table = element('table');
  const caption = element('caption', '買權與賣權履約價', 'sr-only');
  const thead = element('thead');
  const groups = element('tr');
  const strike = header('履約價', 'col');
  strike.rowSpan = 2;
  const call = header('買權 Call', 'colgroup', 'call-heading');
  const put = header('賣權 Put', 'colgroup', 'put-heading');
  const fields = [...quotes[market], ...quotes[market]];
  call.colSpan = put.colSpan = quotes[market].length;
  groups.append(strike, call, put);
  const labels = element('tr');
  for (const [name] of fields) labels.append(header(name, 'col'));
  thead.append(groups, labels);
  const tbody = element('tbody');
  for (const [level, ...values] of rows) {
    const row = element('tr');
    row.append(header(strikesFormat.format(level), 'row'));
    values.forEach((value, index) => row.append(element('td', pretty(value, fields[index][1]))));
    tbody.append(row);
  }
  table.append(caption, thead, tbody);
  return table;
}

function fact(label, value, detail) {
  const node = element('div');
  node.append(element('span', label), element('strong', value));
  if (detail) node.append(element('span', detail));
  return node;
}

function facts(chain) {
  const v = chain.levels;
  if (!v) return [];
  if (market === 'us') return [
    fact('SPX 指數參考值', pretty(v.spot, formatPrice)),
    fact('Gamma 壓力牆', pretty(v.gammaCall, strikesFormat)),
    fact('Gamma 支撐牆', pretty(v.gammaPut, strikesFormat)),
    fact('Gamma 翻轉價位', pretty(v.gammaFlip, formatPrice)),
  ];
  const bounds = Number.isFinite(v.low) && Number.isFinite(v.high) ? `${pretty(v.low)}～${pretty(v.high)}` : '—';
  const interest = value => Number.isFinite(value) ? `${pretty(value)} 口` : undefined;
  const items = [
    fact('期貨推估價', pretty(v.forward)),
    fact('隱含區間（約 68%）', bounds),
    fact('壓力', pretty(v.resistance), interest(v.callWallOi)),
    fact('支撐', pretty(v.support), interest(v.putWallOi)),
    fact('最大痛苦點', pretty(v.pain)),
  ];
  if (Number.isFinite(v.atm)) items.push(fact('價平跨式', `${pretty(v.atm)} 點`));
  if (Number.isFinite(v.iv)) items.push(fact('價平隱含波動率', `${(v.iv * 100).toFixed(1)}%`));
  return items;
}

function render(updateCharts = true) {
  const day = daySelect.value;
  const chain = snapshot.days[day].find(item => chainKey(item) === expirySelect.value);
  const filter = strikeFilter.value.trim().replace(/,/g, '');
  const rows = chain.strikes;
  let shown = rows?.filter(([strike]) => !filter || strike === Number(filter));
  const taiwan = market === 'tw';
  if (taiwan) {
    const entries = Object.keys(snapshot.days).sort().filter(date => date <= day).flatMap(date => {
      const match = snapshot.days[date].find(item => chainKey(item) === chainKey(chain));
      return match ? [[date, match]] : [];
    });
    const previous = new Map((entries.at(-2)?.[1].strikes ?? []).map(([k, , call, , put]) => [k, [call, put]]));
    const delta = (now, prior) => Number.isFinite(now) && Number.isFinite(prior) ? now - prior : null;
    shown = shown?.map(([k, closeCall, oiCall, closePut, oiPut]) => {
      const prior = previous.get(k);
      return [k, closeCall, oiCall, delta(oiCall, prior?.[0]), closePut, oiPut, delta(oiPut, prior?.[1])];
    });
    if (updateCharts) {
      $('options-charts').hidden = false;
      renderTXO(chain, entries, day);
    }
  }
  $('options-strike-field').hidden = !rows;
  $('options-facts').replaceChildren(...facts(chain));
  const source = taiwan ? 'TAIFEX' : chain.source;
  const url = new URL(sourceUrls[source]);
  if (source === 'Optionistics') url.searchParams.set('date', day);
  const link = element('a', taiwan ? '臺灣期貨交易所' : source);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const readout = $('options-source');
  const suffix = taiwan ? ' · 日盤結算價與未平倉量，模型由本站計算'
    : chain.interestDate ? ` · 未平倉資料日 ${chain.interestDate}` : '';
  readout.replaceChildren('資料來源 ', link, suffix);
  $('options-status').textContent = `${day} · ${daySelect.options.length} 個可查日期` +
    (rows ? ` · ${shown.length} 個履約價` : '');
  const table = $('options-table');
  const empty = rows ? '此契約沒有符合的履約價。' : '這個日期提供全契約 Gamma 價位。';
  table.replaceChildren(shown?.length ? buildTable(shown) : element('p', empty, 'empty'));
}

function selectDay() {
  const retained = expirySelect.value;
  const day = daySelect.value;
  const chains = snapshot.days[day];
  expirySelect.replaceChildren(...chains.map(chain => new Option(seriesLabel(chain), chainKey(chain))));
  const preferred = chains.find(chain => chainKey(chain) === retained) ??
    (day === snapshot.asOf ? chains.find(chain => chain.series === snapshot.defaultSeries) : null);
  if (preferred) expirySelect.value = chainKey(preferred);
  previous.disabled = daySelect.selectedIndex === daySelect.options.length - 1;
  next.disabled = daySelect.selectedIndex === 0;
  render();
}

export async function showOptions(code) {
  if (market === code && snapshot) return;
  market = code;
  snapshot = undefined;
  $('options-controls').hidden = true;
  $('options-charts').hidden = true;
  $('options-status').textContent = '載入大盤選擇權資料…';
  $('options-source').replaceChildren();
  $('options-table').replaceChildren();
  try {
    request ??= fetch('./index-options-taifex.json.gz').then(response => {
      if (!response.ok || !response.body) throw new Error('無法讀取資料');
      return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).json();
    }).catch(error => { request = undefined; throw error; });
    const data = (await request)[code];
    if (market !== code) return;
    const days = Object.keys(data.days).sort().reverse();
    if (!days.length) {
      $('options-status').textContent = '這個市場目前沒有可查的選擇權資料。';
      return;
    }
    daySelect.replaceChildren(...days.map(day => new Option(day)));
    expirySelect.replaceChildren();
    strikeFilter.value = '';
    snapshot = data;
    selectDay();
    $('options-controls').hidden = false;
  } catch {
    if (market !== code) return;
    snapshot = undefined;
    $('options-status').textContent = '目前無法載入大盤選擇權資料。';
    const retry = element('button', '重新載入', 'outline');
    retry.type = 'button';
    retry.addEventListener('click', () => showOptions(code), { once: true });
    $('options-status').append(' ', retry);
  }
}

daySelect.addEventListener('change', selectDay);
expirySelect.addEventListener('change', render);
strikeFilter.addEventListener('input', () => render(false));
previous.addEventListener('click', () => { daySelect.selectedIndex += 1; selectDay(); });
next.addEventListener('click', () => { daySelect.selectedIndex -= 1; selectDay(); });
