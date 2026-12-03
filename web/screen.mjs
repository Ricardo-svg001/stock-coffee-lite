export const ORDER_LINES = { tw: [5, 10, 20, 60], us: [10, 20, 50, 150] };

const number = Number.isFinite;

function matchesArrangement(row, arrangement, market) {
  if (!arrangement) return true;
  const [a, b, c, d] = ORDER_LINES[market].map(day => row.ma[day]);
  switch (arrangement) {
    case 'strictUp': return a > b && b > c && c > d;
    case 'looseUp': return a > b && b > c;
    case 'strictDown': return a < b && b < c && c < d;
    case 'looseDown': return a < b && b < c;
    case 'cluster': return Math.max(a, b, c, d) <= 1.05 * Math.min(a, b, c, d);
    default: return false;
  }
}

const positionCheck = {
  above: value => value > 0,
  below: value => value < 0,
  near: value => Math.abs(value) <= 3,
};

export function screen(rows, options) {
  const { market, period, minimum, beat, benchmark, arrangement, positions, search, sort, near } = options;
  const query = search.trim().toLocaleLowerCase();
  const matched = rows.filter(row => {
    if (!number(row.close)) return false;
    if (minimum > 0 && !(row.rs[period] >= minimum)) return false;
    if (beat && !(row.returns[period] > benchmark)) return false;
    if (!matchesArrangement(row, arrangement, market)) return false;
    if (!positions.every(([day, position]) => positionCheck[position](row.distance[day]))) return false;
    return !query || [row.symbol, row.name].some(value => value.toLocaleLowerCase().includes(query));
  });
  const periodReturn = row => row.returns[period] ?? -Infinity;
  const distance = row => number(row.distance[near]) ? -Math.abs(row.distance[near]) : -Infinity;
  const byReturn = (a, b) => periodReturn(b) - periodReturn(a);
  const orders = {
    cap: (a, b) => a.capRank - b.capRank,
    excess: byReturn,
    rs: (a, b) => (b.rs[period] ?? 0) - (a.rs[period] ?? 0) || byReturn(a, b),
    pullback: (a, b) => distance(b) - distance(a),
  };
  return matched.sort((a, b) => orders[sort](a, b) || a.capRank - b.capRank);
}
