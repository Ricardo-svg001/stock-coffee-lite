import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailyPlanLevels, dailyPlanLists, scanStructure, structureStart, STRUCTURE_MONTHS, unpackSeries } from './web/research.mjs';

const root = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('./web', import.meta.url));
const read = path => JSON.parse(readFileSync(join(root, path), 'utf8'));
const snapshot = read('market.json');
for (const [code, market] of Object.entries(snapshot.markets)) {
  const out = {};
  const groups = new Map();
  const starts = STRUCTURE_MONTHS.map(months => structureStart(market.historyDates, months));
  for (const row of market.rows) {
    if (!groups.has(row.historyGroup)) {
      const name = `${code}-${market.asOf}-${row.historyGroup}.json`;
      groups.set(row.historyGroup, read(`history/${name}`));
    }
    const prices = unpackSeries(groups.get(row.historyGroup), row, code);
    out[row.symbol] = starts.map(start => {
      const { current, history, reason } = scanStructure(prices, market.historyDates, start);
      return { current, last: history.at(-1), rounds: history.length, reason };
    });
  }
  const { rs, outperform } = dailyPlanLists(market);
  const candidates = new Map([...rs, ...outperform].map(({ row }) => [row.symbol, row]));
  const levels = Object.fromEntries([...candidates].map(([symbol, row]) => [
    symbol, dailyPlanLevels(row, unpackSeries(groups.get(row.historyGroup), row, code, true), code),
  ]));
  market.dailyPlan = { asOf: market.asOf, levels };
  const path = join(root, 'history', `structure-${code}-${market.asOf}.json`);
  const temporary = path + '.tmp';
  writeFileSync(temporary, JSON.stringify({ asOf: market.asOf, rows: out }));
  renameSync(temporary, path);
  const counts = starts.map((_, i) => Object.values(out).filter(row => row[i].current).length);
  console.log(code, 'current structure counts by window:', counts.join(', '));
}

const marketFile = join(root, 'market.json');
writeFileSync(marketFile + '.tmp', JSON.stringify(snapshot));
renameSync(marketFile + '.tmp', marketFile);
