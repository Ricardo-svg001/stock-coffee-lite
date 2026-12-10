import { $, formatPrice } from './ui.mjs';

const dialog = $('candle-detail');
const content = $('candle-content');
const status = $('candle-status');
const canvas = $('candle-chart');
const controls = [...dialog.querySelectorAll('[data-candle-days]')];
const volumeFormat = new Intl.NumberFormat('zh-TW');
const priceAxis = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 2 });
const volumeAxis = new Intl.NumberFormat('zh-TW', { notation: 'compact', maximumFractionDigits: 1 });
const colors = {
  tw: ['#a33d31', '#237052'],
  us: ['#237052', '#a33d31'],
};
let selection;
let visible = [];
let range = 132;
let active = 0;
let bounds;

export function candleLink(symbol) {
  return '#' + new URLSearchParams({ stock: symbol });
}

function selectedSymbol() {
  return new URLSearchParams(location.hash.slice(1)).get('stock');
}

export async function showEpsCandle(code, market, getFile) {
  const symbol = selectedSymbol();
  const row = market?.rows.find(item => item.symbol === symbol);
  if (!row) {
    selection = undefined;
    if (dialog.open) dialog.close();
    return;
  }
  if (selection?.key === `${code}:${symbol}` && selection.market === market && dialog.open) return;
  const request = { key: `${code}:${symbol}`, market, code };
  selection = request;
  $('candle-title').textContent = `${row.symbol} ${row.name}`;
  status.textContent = '正在讀取日 K 線與成交量…';
  content.hidden = true;
  if (!dialog.open) dialog.showModal();
  try {
    const file = await getFile(`candles-${code}-${market.asOf}-${row.historyGroup}.json`, market);
    if (request !== selection || !dialog.open) return;
    const entries = file.series[symbol];
    if (!entries?.length) {
      status.textContent = '資料來源目前沒有這檔股票的日 K 線與成交量。';
      return;
    }
    request.candles = entries.map(([index, ...ohlcv]) => [file.dates[index], ...ohlcv]);
    const lastDay = request.candles.at(-1)[0];
    const currency = code === 'tw' ? '新台幣' : '美元';
    const lag = lastDay < market.asOf ? `・市場收盤日 ${market.asOf}` : '';
    const source = file.sources?.[symbol] ?? 'Yahoo Finance';
    status.textContent = `${source} 日線・${currency}・最新 ${lastDay}${lag}`;
    const [up, down] = colors[code];
    $('candle-up').style.setProperty('--swatch', up);
    $('candle-down').style.setProperty('--swatch', down);
    content.hidden = false;
    setRange(132);
  } catch (error) {
    if (request === selection && dialog.open) status.textContent = error.message;
  }
}

function setRange(days) {
  if (!selection?.candles) return;
  range = days;
  visible = selection.candles.slice(-range);
  for (const button of controls) button.setAttribute('aria-pressed', String(Number(button.dataset.candleDays) === range));
  inspect(visible.length - 1);
}

function inspect(index) {
  if (!visible.length || content.hidden) return;
  active = Math.max(0, Math.min(visible.length - 1, index));
  const [date, open, high, low, close, volume] = visible[active];
  const label = $('candle-day');
  label.dateTime = date;
  label.textContent = date;
  for (const [id, value] of [['open', open], ['high', high], ['low', low], ['close', close]]) {
    $(`candle-${id}`).textContent = formatPrice.format(value);
  }
  $('candle-volume').textContent = Number.isFinite(volume) ? `${volumeFormat.format(volume)} 股` : '—';
  paint();
}

function paint() {
  if (!selection?.candles || !visible.length || !dialog.open || content.hidden) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  const left = 60, right = width - 10, top = 15, bottom = height - 25;
  const priceBottom = Math.round(height * 0.68);
  const volumeTop = priceBottom + 20;
  const step = (right - left) / visible.length;
  const x = index => left + step * (index + 0.5);
  bounds = { left, step };
  const low = Math.min(...visible.map(row => row[3]));
  const high = Math.max(...visible.map(row => row[2]));
  const padding = Math.max((high - low) * 0.055, high * 0.002);
  const floor = low - padding, ceiling = high + padding;
  const y = price => priceBottom - (price - floor) * (priceBottom - top) / (ceiling - floor);
  const maxVolume = Math.max(0, ...visible.map(row => row[5] ?? 0));
  const barWidth = Math.max(1, Math.min(16, step * 0.72));

  ctx.font = '11px system-ui';
  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  function grid(label, yy) {
    ctx.fillStyle = '#526255';
    ctx.fillText(label, left - 6, yy);
    ctx.fillStyle = '#e1dfd4';
    ctx.fillRect(left, yy, right - left, 1);
  }
  for (let i = 0; i <= 4; i += 1) {
    const tick = floor + (ceiling - floor) * i / 4;
    grid(priceAxis.format(tick), y(tick));
  }
  grid(maxVolume ? volumeAxis.format(maxVolume) : '量（股）', volumeTop);
  grid('0', bottom);

  const [up, down] = colors[selection.code];
  visible.forEach(([, open, high, low, close, volume], index) => {
    const xx = x(index);
    ctx.fillStyle = close === open ? '#66736b' : close > open ? up : down;
    ctx.fillRect(xx - 0.5, y(high), 1, Math.max(1, y(low) - y(high)));
    ctx.fillRect(xx - barWidth / 2, y(Math.max(open, close)), barWidth, Math.max(1, Math.abs(y(open) - y(close))));
    if (volume > 0 && maxVolume) {
      const size = (bottom - volumeTop) * volume / maxVolume;
      ctx.globalAlpha = 0.62;
      ctx.fillRect(xx - barWidth / 2, bottom - size, barWidth, size);
      ctx.globalAlpha = 1;
    }
  });

  ctx.fillStyle = '#526255';
  const ticks = Math.min(visible.length, width < 460 ? 3 : 5);
  const datePart = width < 460 ? 5 : 0;
  for (let tick = 0; tick < ticks; tick += 1) {
    const index = ticks === 1 ? 0 : Math.round((visible.length - 1) * tick / (ticks - 1));
    ctx.textAlign = tick === 0 ? 'left' : tick === ticks - 1 ? 'right' : 'center';
    const labelX = tick === 0 ? left : tick === ticks - 1 ? right : x(index);
    ctx.fillText(visible[index][0].slice(datePart), labelX, bottom + 13);
  }

  ctx.strokeStyle = '#475c53';
  ctx.setLineDash([3, 3]);
  ctx.beginPath();
  ctx.moveTo(x(active), top);
  ctx.lineTo(x(active), bottom);
  ctx.stroke();
}

for (const button of controls) button.addEventListener('click', () => setRange(Number(button.dataset.candleDays)));

function pointerInspect(event) {
  if (!bounds) return;
  const { left, step } = bounds;
  const offset = event.clientX - canvas.getBoundingClientRect().left - left;
  inspect(Math.floor(offset / step));
}

canvas.addEventListener('pointerdown', pointerInspect);
canvas.addEventListener('pointermove', event => {
  if (event.pointerType !== 'touch') pointerInspect(event);
});
canvas.addEventListener('pointerleave', event => {
  if (event.pointerType === 'mouse') inspect(visible.length - 1);
});
canvas.addEventListener('keydown', event => {
  const index = { ArrowLeft: active - 1, ArrowRight: active + 1, Home: 0, End: visible.length - 1 }[event.key];
  if (!Number.isInteger(index)) return;
  event.preventDefault();
  inspect(index);
});
new ResizeObserver(paint).observe(canvas);

dialog.addEventListener('close', () => {
  if (dialog.open) return;
  selection = undefined;
  if (!selectedSymbol()) return;
  const url = new URL(location.href);
  url.hash = '';
  history.replaceState(null, '', url);
});
