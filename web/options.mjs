import { $, element, formatPrice } from './ui.mjs';

const daySelect = $('options-day');
const expirySelect = $('options-expiry');
const strikeFilter = $('options-strike');
const previous = $('options-prev');
const next = $('options-next');
const integer = new Intl.NumberFormat('zh-TW');
let history;
let loading;

const chainKey = ([expiry, series]) => `${expiry}/${series}`;
const contractType = series => series.includes('W') ? '週三週選' : series.includes('F') ? '週五週選' : '月選';

function header(text, scope, className) {
  const cell = element('th', text, className);
  cell.scope = scope;
  return cell;
}

function buildTable(rows) {
  const table = element('table');
  const heading = element('caption', '依履約價排列的臺指選擇權日盤行情', 'sr-only');
  const thead = element('thead');
  const groups = element('tr');
  const strike = header('履約價', 'col');
  strike.rowSpan = 2;
  const call = header('買權 Call', 'colgroup', 'call-heading');
  const put = header('賣權 Put', 'colgroup', 'put-heading');
  call.colSpan = put.colSpan = 4;
  groups.append(strike, call, put);
  const fields = element('tr');
  const labels = ['收盤價', '結算價', '成交量', '未平倉量'];
  for (const label of [...labels, ...labels]) fields.append(header(label, 'col'));
  thead.append(groups, fields);
  const tbody = element('tbody');
  for (const [level, ...quotes] of rows) {
    const row = element('tr');
    row.append(header(integer.format(level), 'row'));
    quotes.forEach((quote, index) => {
      const format = index % 4 < 2 ? formatPrice : integer;
      row.append(element('td', Number.isFinite(quote) ? format.format(quote) : '—'));
    });
    tbody.append(row);
  }
  table.append(heading, thead, tbody);
  return table;
}

function highestInterest(rows, index) {
  const maximum = rows.reduce((best, row) => row[index] > (best?.[index] ?? 0) ? row : best, null);
  return maximum ? `${integer.format(maximum[0])} 點 · ${integer.format(maximum[index])} 口` : '—';
}

function render() {
  const day = daySelect.value;
  const chains = history.days[day];
  const [, , rows] = chains.find(chain => chainKey(chain) === expirySelect.value);
  const value = strikeFilter.value.trim().replace(/,/g, '');
  const shown = value ? rows.filter(([strike]) => String(strike) === value) : rows;
  const table = $('options-table');
  const facts = [
    ['買權最高未平倉', highestInterest(rows, 4)],
    ['賣權最高未平倉', highestInterest(rows, 8)],
  ];
  $('options-facts').replaceChildren(...facts.map(([label, count]) => {
    const item = element('div');
    item.append(element('span', label), element('strong', count));
    return item;
  }));
  $('options-status').textContent = `日盤 · ${shown.length} 個履約價 · ${daySelect.options.length} 個交易日 · 最新資料 ${history.asOf}`;
  table.replaceChildren(shown.length ? buildTable(shown) : element('p', '此契約沒有符合的履約價。', 'empty'));
}

function selectDay() {
  const retained = expirySelect.value;
  const chains = history.days[daySelect.value];
  expirySelect.replaceChildren(...chains.map(chain => {
    const [expiry, series] = chain;
    return new Option(`${expiry} · ${contractType(series)} ${series}`, chainKey(chain));
  }));
  if (chains.some(chain => chainKey(chain) === retained)) expirySelect.value = retained;
  previous.disabled = daySelect.selectedIndex === daySelect.options.length - 1;
  next.disabled = daySelect.selectedIndex === 0;
  render();
}

export async function showOptions() {
  if (history || loading) return;
  $('options-status').textContent = '載入臺指選擇權歷史行情…';
  loading = true;
  try {
    const response = await fetch('./options.json.gz');
    if (!response.ok || !response.body) throw new Error('無法讀取資料');
    const decoded = response.body.pipeThrough(new DecompressionStream('gzip'));
    const data = await new Response(decoded).json();
    const days = Object.keys(data.days).sort().reverse();
    if (!days.length) throw new Error('沒有可顯示的交易日');
    daySelect.replaceChildren(...days.map(day => new Option(day)));
    history = data;
    selectDay();
    $('options-controls').hidden = false;
  } catch {
    history = undefined;
    $('options-status').textContent = '目前無法載入臺指選擇權資料。';
    const retry = element('button', '重新載入', 'outline');
    retry.type = 'button';
    retry.addEventListener('click', showOptions, { once: true });
    $('options-status').append(' ', retry);
  } finally {
    loading = false;
  }
}

daySelect.addEventListener('change', selectDay);
expirySelect.addEventListener('change', render);
strikeFilter.addEventListener('input', render);
previous.addEventListener('click', () => { daySelect.selectedIndex += 1; selectDay(); });
next.addEventListener('click', () => { daySelect.selectedIndex -= 1; selectDay(); });
