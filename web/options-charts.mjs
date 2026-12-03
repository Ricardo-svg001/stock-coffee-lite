import { $ } from './ui.mjs';

const palette = {
  call: '#a33d31', put: '#237052', callBase: '#d99c91', putBase: '#8fc3a7',
  reference: '#2d5883', pain: '#89602b', prior: '#76678a', band: '#e6ecef',
  grid: '#e2ded0', label: '#58665b', ink: '#253b30',
};
const fmt = new Intl.NumberFormat('zh-TW', { maximumFractionDigits: 0 });
const pct = value => Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : '—';
const num = value => Number.isFinite(value) ? fmt.format(value) : '—';
const known = Number.isFinite;
const plots = new Map();
const resize = new ResizeObserver(entries => {
  for (const { target } of entries) {
    const plot = plots.get(target);
    if (plot) paint(target, plot);
  }
});

function path(ctx, points, x, y) {
  let connected = false;
  for (const [a, b] of points) {
    if (!known(b)) {
      connected = false;
      continue;
    }
    if (connected) ctx.lineTo(x(a), y(b));
    else ctx.moveTo(x(a), y(b));
    connected = true;
  }
}

function paint(canvas, plot) {
  const width = Math.floor(canvas.clientWidth);
  const height = Math.floor(canvas.clientHeight);
  if (!width || !height) return;

  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(ratio, ratio);
  ctx.font = '11px system-ui';
  ctx.fillStyle = palette.label;

  if (!plot.x.length) {
    ctx.textAlign = 'center';
    ctx.fillText(plot.empty, width / 2, height / 2);
    return;
  }

  const left = width < 420 ? 48 : 56;
  const top = 12;
  const right = width - 17;
  const bottom = height - 25;
  const minX = plot.x[0], maxX = plot.x.at(-1);
  const x = value => minX === maxX ? (left + right) / 2 : left + (value - minX) / (maxX - minX) * (right - left);
  const [minY, maxY] = plot.domain;
  const y = value => bottom - (value - minY) / (maxY - minY) * (bottom - top);
  plot.bounds = { left, right, x };

  if (plot.bands) {
    for (const [low, high] of plot.bands) {
      ctx.fillStyle = palette.band;
      ctx.fillRect(x(Math.max(low, minX)), top, x(Math.min(high, maxX)) - x(Math.max(low, minX)), bottom - top);
    }
  }

  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 4; i += 1) {
    const value = minY + i * (maxY - minY) / 4;
    const yy = y(value);
    ctx.strokeStyle = palette.grid;
    ctx.beginPath();
    ctx.moveTo(left, yy);
    ctx.lineTo(right, yy);
    ctx.stroke();
    ctx.fillStyle = palette.label;
    ctx.fillText(plot.yLabel(value), left - 7, yy);
  }

  ctx.textBaseline = 'top';
  const tickCount = width < 440 ? 4 : 5;
  const indices = new Set(Array.from({ length: tickCount }, (_, i) =>
    Math.round(i * (plot.x.length - 1) / (tickCount - 1))));
  for (const index of indices) {
    ctx.textAlign = index === 0 ? 'left' : index === plot.x.length - 1 ? 'right' : 'center';
    ctx.fillText(plot.xLabel(plot.x[index]), x(plot.x[index]), bottom + 8);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(left - 1, top - 1, right - left + 2, bottom - top + 2);
  ctx.clip();
  if (plot.draw) plot.draw(ctx, x, y, right - left);
  for (const [position, color] of plot.markers ?? []) {
    if (!known(position) || position < minX || position > maxX) continue;
    ctx.strokeStyle = color;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x(position), top);
    ctx.lineTo(x(position), bottom);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  if (known(plot.focus)) {
    ctx.strokeStyle = palette.label;
    ctx.beginPath();
    ctx.moveTo(x(plot.x[plot.focus]), top);
    ctx.lineTo(x(plot.x[plot.focus]), bottom);
    ctx.stroke();
  }
  ctx.restore();
}

function mount(id, plot) {
  const canvas = $(id);
  const readout = $(`${id}-readout`);
  if (!plots.has(canvas)) {
    resize.observe(canvas);
    canvas.addEventListener('pointermove', event => {
      const active = plots.get(canvas);
      if (!active?.bounds || !active.x.length) return;
      const offset = event.clientX - canvas.getBoundingClientRect().left;
      const exact = active.x.reduce((best, value, index) =>
        Math.abs(active.bounds.x(value) - offset) < Math.abs(active.bounds.x(active.x[best]) - offset)
          ? index : best, 0);
      if (exact === active.focus) return;
      active.focus = exact;
      readout.textContent = active.detail(exact);
      paint(canvas, active);
    });
    canvas.addEventListener('pointerleave', () => {
      const active = plots.get(canvas);
      active.focus = undefined;
      readout.textContent = active.hint;
      paint(canvas, active);
    });
  }
  plots.set(canvas, plot);
  readout.textContent = plot.hint;
  paint(canvas, plot);
}

function domain(values, padding = 0.1) {
  const numbers = values.filter(known);
  if (!numbers.length) return [0, 1];
  const low = Math.min(...numbers), high = Math.max(...numbers);
  const gap = (high - low || Math.abs(high) || 1) * padding;
  return [low - gap, high + gap];
}

function line(ctx, x, y, points, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  path(ctx, points, x, y);
  ctx.stroke();
  if (points.filter(([, v]) => known(v)).length === 1) {
    const [position, value] = points.find(([, v]) => known(v));
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x(position), y(value), 2.8, 0, Math.PI * 2);
    ctx.fill();
  }
}

function interestPlot(chain, older) {
  const { forward, pain, low, high } = chain.levels;
  const strikes = known(forward)
    ? chain.strikes.filter(([k]) => k >= 0.9 * forward && k <= 1.1 * forward)
    : chain.strikes;
  const previous = new Map((older?.strikes ?? []).map(([k, , call, , put]) => [k, [call, put]]));
  const max = Math.max(1, ...strikes.flatMap((row) => [
    row[2] || 0, row[4] || 0, ...(previous.get(row[0]) ?? [0, 0]),
  ]));
  return {
    x: strikes.map(row => row[0]),
    domain: [-max * 1.06, max * 1.06], xLabel: num, yLabel: value => num(Math.abs(value)),
    bands: known(low) && known(high) && strikes.length
      && high >= strikes[0][0] && low <= strikes.at(-1)[0] ? [[low, high]] : [],
    markers: [[forward, palette.reference], [pain, palette.pain]],
    empty: '此契約沒有可繪製的未平倉資料。',
    hint: '淡色為前一日保留部位，深色為增加，虛線框為減少。灰底為隱含區間。',
    detail: index => {
      const [strike, , call, , put] = strikes[index];
      return `${num(strike)} 點 · 買權 ${num(call)} 口 · 賣權 ${num(put)} 口`;
    },
    draw: (ctx, x, y, width) => {
      const bar = Math.min(13, width / Math.max(strikes.length, 1) * 0.8);
      const zero = y(0);
      for (const [k, , call, , put] of strikes) {
        const before = previous.get(k);
        const sides = [[call, before?.[0], 1, palette.call, palette.callBase],
          [put, before?.[1], -1, palette.put, palette.putBase]];
        for (const [now, prior, direction, full, pale] of sides) {
          const current = now || 0;
          const kept = known(prior) ? Math.min(prior, current) : current;
          const edge = y(direction * current), middle = y(direction * kept);
          const xx = x(k) - bar / 2;
          ctx.fillStyle = pale;
          ctx.fillRect(xx, Math.min(zero, middle), bar, Math.abs(zero - middle));
          ctx.fillStyle = full;
          ctx.fillRect(xx, Math.min(middle, edge), bar, Math.abs(middle - edge));
          if (known(prior) && prior > current) {
            const oldEdge = y(direction * prior);
            ctx.strokeStyle = full;
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 2]);
            ctx.strokeRect(xx, Math.min(edge, oldEdge), bar, Math.abs(edge - oldEdge));
            ctx.setLineDash([]);
          }
        }
      }
    },
  };
}

function historyPlot(entries) {
  const series = [['forward', palette.reference], ['resistance', palette.call],
    ['support', palette.put], ['pain', palette.pain]];
  const points = entries.map(([, chain], i) => [i, chain.levels]);
  const bands = points.filter(([, v]) => known(v.low) && known(v.high));
  return {
    x: points.map(([i]) => i), xLabel: i => entries[i][0].slice(5).replace('-', '/'), yLabel: num,
    domain: domain(points.flatMap(([, v]) => [v.low, v.high, ...series.map(([key]) => v[key])])),
    empty: '此契約沒有可繪製的歷史價位。',
    hint: entries.length ? `${entries[0][0]} 至 ${entries.at(-1)[0]} · 同一到期契約` : '',
    detail: i => {
      const [day, { levels: v }] = entries[i];
      return `${day} · 推估 ${num(v.forward)} · 壓力 ${num(v.resistance)} · 支撐 ${num(v.support)} · 最大痛苦點 ${num(v.pain)}`;
    },
    draw: (ctx, x, y) => {
      if (bands.length) {
        ctx.beginPath();
        path(ctx, bands.map(([i, v]) => [i, v.high]), x, y);
        for (const [i, v] of [...bands].reverse()) ctx.lineTo(x(i), y(v.low));
        ctx.closePath();
        ctx.fillStyle = palette.band;
        ctx.fill();
      }
      for (const [key, color] of series) line(ctx, x, y, points.map(([i, v]) => [i, v[key]]), color);
    },
  };
}

function volatilityPlot(chain, prior, day) {
  const current = new Map(chain.volatility ?? []);
  const last = new Map(prior?.[1].volatility ?? []);
  const strikes = [...new Set([...current.keys(), ...last.keys()])].sort((a, b) => a - b);
  return {
    x: strikes, xLabel: num, yLabel: pct,
    domain: domain([...current.values(), ...last.values()]),
    markers: [[chain.levels.forward, palette.reference]],
    empty: '此契約沒有可估計的隱含波動率。',
    hint: current.size ? `所選交易日 ${day}${last.size ? ` · 前一交易日 ${prior[0]}` : ''}` : '所選交易日沒有可估計的隱含波動率。',
    detail: index => `${num(strikes[index])} 點 · 所選交易日 ${pct(current.get(strikes[index]))} · 前一交易日 ${pct(last.get(strikes[index]))}`,
    draw: (ctx, x, y) => {
      line(ctx, x, y, [...last], palette.prior);
      line(ctx, x, y, [...current], palette.reference);
    },
  };
}

export function renderTXO(chain, entries, day) {
  const prior = entries.length > 1 ? entries.at(-2) : undefined;
  mount('txo-oi', interestPlot(chain, prior?.[1]));
  mount('txo-history', historyPlot(entries));
  mount('txo-iv', volatilityPlot(chain, prior, day));
}
