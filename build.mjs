import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const folder = resolve('dist/server');
mkdirSync(folder, { recursive: true });
copyFileSync('worker/index.js', folder + '/index.js');
const assets = {};
for (const name of ['index.html', 'style.css', 'app.mjs', 'screen.mjs', 'research.mjs', 'tools.mjs', 'options.mjs', 'options-charts.mjs', 'candles.mjs', 'ui.mjs', 'market.json', 'eps.json']) {
  const types = { html: 'text/html', css: 'text/css', mjs: 'application/javascript', json: 'application/json' };
  const key = name === 'index.html' ? '/' : '/' + name;
  assets[key] = [types[name.split('.').at(-1)] + '; charset=utf-8', readFileSync('web/' + name, 'utf8')];
}
assets['/index-options-taifex.json.gz'] = ['application/gzip', readFileSync('web/index-options-taifex.json.gz').toString('base64'), true];
const candleSeeds = existsSync('web/candles') ? readdirSync('web/candles').sort() : [];
for (const file of candleSeeds) {
  assets['/history/' + file] = ['application/gzip', readFileSync('web/candles/' + file).toString('base64'), true];
}
const snapshot = JSON.parse(assets['/market.json'][1]);
for (const [code, market] of Object.entries(snapshot.markets)) {
  const file = `history/structure-${code}-${market.asOf}.json`;
  assets['/' + file] = ['application/json; charset=utf-8', readFileSync('web/' + file, 'utf8')];
}
const bundle = execFileSync('python3', ['-c',
  'import io,sys,zipfile; b=io.BytesIO(); z=zipfile.ZipFile(b,"w",zipfile.ZIP_DEFLATED); [z.write(p) for p in sys.argv[1:]]; z.close(); sys.stdout.buffer.write(b.getvalue())',
  'scheduled_refresh.py', 'refresh.py', 'collect_eps.py', 'collect_options.py', 'collect_txo.py', 'compile-structures.mjs', 'web/research.mjs', 'UPDATE.md']);
assets['/internal/updater.zip'] = ['application/zip', bundle.toString('base64'), true];
assets['/internal/refresh-plan'] = ['text/plain; charset=utf-8', readFileSync('UPDATE.md', 'utf8')];
writeFileSync(folder + '/assets.js', 'export const assets=' + JSON.stringify(assets) + ';\n');
