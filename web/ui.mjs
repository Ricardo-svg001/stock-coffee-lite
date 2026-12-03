export const $ = id => document.getElementById(id);
const number = Number.isFinite;
export const formatPrice = new Intl.NumberFormat('zh-TW', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
}

export function amount(value, unit = '%') {
  if (!number(value)) return '—';
  return `${value >= 0.005 ? '+' : value <= -0.005 ? '−' : ''}${Math.abs(value).toFixed(2)}${unit}`;
}

export function sign(value) {
  if (!number(value)) return 'missing';
  if (value >= 0.005) return 'positive';
  if (value <= -0.005) return 'negative';
  return '';
}

