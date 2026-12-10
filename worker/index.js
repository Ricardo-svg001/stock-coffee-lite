import { assets } from './assets.js';

const pointerKey = 'market/current.json';
const archivePrefix = 'market/snapshots/';
const archiveKey = id => `${archivePrefix}${id}`;
const maximumSize = 12 * 1024 * 1024;
const maximumCatalog = 8192;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const jsonType = 'application/json; charset=utf-8';
const currentOptions = 'index-options-taifex.json.gz';
const optionsFiles = [currentOptions, 'index-options.json.gz', 'options.json.gz'];
const isCandleFile = /^history\/candles-(?:tw|us)-\d{4}-\d{2}-\d{2}-(?:[0-9]|1[0-4])\.json$/;

const json = (body, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

function validDay(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

function readCatalog(buffer, size) {
  if (buffer.byteLength < 5) throw new Error('Archive is too short');
  const offset = 4 + new DataView(buffer).getUint32(0);
  if (offset > Math.min(maximumCatalog + 4, buffer.byteLength)) throw new Error('Invalid archive catalog');
  const { asOf, files } = JSON.parse(new TextDecoder().decode(buffer.slice(4, offset)));
  if (!validDay(asOf?.tw) || !validDay(asOf?.us) || !files) throw new Error('Invalid market dates or catalog');
  const expected = ['market.json'];
  const candles = [];
  for (const market of ['tw', 'us']) {
    const date = asOf[market];
    expected.push(`history/structure-${market}-${date}.json`);
    for (let group = 0; group < 15; group += 1) {
      expected.push(`history/${market}-${date}-${group}.json`);
      candles.push(`history/candles-${market}-${date}-${group}.json`);
    }
  }
  if (candles.some(file => Object.hasOwn(files, file))) expected.push(...candles);
  const entries = Object.entries(files);
  expected.push(...optionsFiles.filter(file => Object.hasOwn(files, file)));
  if (entries.length !== expected.length || expected.some(file => !Object.hasOwn(files, file))) {
    throw new Error('Incomplete market snapshot');
  }
  let end = offset;
  for (const [, [start, length]] of entries.sort((a, b) => a[1][0] - b[1][0])) {
    if (start !== end || !Number.isInteger(length) || length < 20) throw new Error('Invalid file range');
    end += length;
  }
  if (end !== size) throw new Error('Archive size does not match catalog');
  return { asOf, files };
}

async function current(bucket) {
  const stored = await bucket.get(pointerKey);
  return stored ? { ...(await stored.json()), etag: stored.etag } : null;
}

async function prune(bucket, preserve) {
  const olderThan = Date.now() - 14 * 86400_000;
  const listing = await bucket.list({ prefix: archivePrefix });
  const expired = listing.objects.filter(object => !preserve.includes(object.key) && object.uploaded.getTime() < olderThan)
    .map(object => object.key);
  if (expired.length) await bucket.delete(expired);
}

async function update(request, bucket, context) {
  // The private Site dispatcher authenticates service callers before forwarding.
  if (request.headers.has('oai-authenticated-user-id')) return json({ error: 'Service access required' }, 403);
  const size = Number(request.headers.get('content-length'));
  if (request.headers.get('content-type') !== 'application/octet-stream' ||
      !Number.isSafeInteger(size) || size <= 0 || size > maximumSize) {
    return json({ error: 'Invalid snapshot content type or size' }, 400);
  }
  const bytes = await request.arrayBuffer();
  let data;
  try {
    if (bytes.byteLength !== size) throw new Error('Unexpected archive size');
    data = readCatalog(bytes, size);
    for (const [offset] of Object.values(data.files)) {
      const signature = new DataView(bytes, offset, 2).getUint16(0);
      if (signature !== 0x1f8b) throw new Error('Missing gzip file header');
    }
  } catch (error) {
    return json({ error: error.message }, 400);
  }

  const prior = await current(bucket);
  if (prior && ['tw', 'us'].some(code => data.asOf[code] < prior.asOf[code])) {
    return json({ error: 'A market date would move backwards', asOf: prior.asOf }, 409);
  }
  if (prior && ['tw', 'us'].every(code => data.asOf[code] === prior.asOf[code])) {
    return json({ id: prior.id, asOf: prior.asOf, unchanged: true });
  }

  const id = crypto.randomUUID();
  const key = archiveKey(id);
  await bucket.put(key, bytes);
  const manifest = { ...data, id, updatedAt: new Date().toISOString() };
  const onlyIf = new Headers(prior ? { 'If-Match': `"${prior.etag}"` } : { 'If-None-Match': '*' });
  const committed = await bucket.put(pointerKey, JSON.stringify(manifest), { onlyIf });
  if (committed === null) {
    await bucket.delete(key);
    return json({ error: 'Snapshot changed concurrently; retry from the active dates' }, 409);
  }
  context.waitUntil(prune(bucket, [key, prior && archiveKey(prior.id)]).catch(console.error));
  return json({ id, asOf: data.asOf, updatedAt: manifest.updatedAt }, 201);
}

async function dataFile(bucket, filename, revision) {
  let active = await current(bucket);
  if (revision && revision !== active?.id) {
    if (!uuid.test(revision)) return json({ error: 'Invalid snapshot revision' }, 400);
    const header = await bucket.get(archiveKey(revision), { range: { offset: 0, length: maximumCatalog + 4 } });
    if (!header) return json({ error: 'This snapshot expired' }, 404);
    active = { ...readCatalog(await header.arrayBuffer(), header.size), id: revision };
  }
  const candle = isCandleFile.test(filename);
  if (!active) return candle ? staticCandle(filename, revision) : staticAsset('/' + filename);
  const range = Object.hasOwn(active.files, filename) ? active.files[filename] : null;
  const options = filename === currentOptions;
  if (!range && options && !revision) return staticAsset('/' + filename);
  if (!range && candle) return staticCandle(filename, revision);
  if (!range) return json({ error: 'No such data file in this snapshot' }, 404);
  const [offset, length] = range;
  const stored = await bucket.get(archiveKey(active.id), { range: { offset, length } });
  if (!stored) return json({ error: 'Snapshot payload unavailable' }, 503);
  return new Response(options ? stored.body : stored.body.pipeThrough(new DecompressionStream('gzip')), {
    headers: {
      'content-type': options ? 'application/gzip' : jsonType,
      'cache-control': revision ? 'private, max-age=86400, immutable' : 'no-store',
      'x-snapshot-id': active.id,
    },
  });
}

function staticCandle(filename, revision) {
  const path = '/' + filename + '.gz';
  if (!Object.hasOwn(assets, path)) return json({ error: 'Candles unavailable for this session' }, 404);
  const packed = staticAsset(path);
  return new Response(packed.body.pipeThrough(new DecompressionStream('gzip')), {
    headers: { 'content-type': jsonType, 'cache-control': revision ? 'private, max-age=86400, immutable' : 'no-store' },
  });
}

function staticAsset(path) {
  if (!Object.hasOwn(assets, path)) return json({ error: 'Not found' }, 404);
  const [type, text, base64] = assets[path];
  const body = base64 ? Uint8Array.from(atob(text), c => c.charCodeAt(0)) : text;
  return new Response(body, { headers: { 'content-type': type, 'cache-control': 'no-cache' } });
}

export default {
  async fetch(request, { BUCKET }, context) {
    const { pathname, searchParams } = new URL(request.url);
    try {
      if (pathname === '/internal/snapshot' && request.method === 'PUT') return await update(request, BUCKET, context);
      if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
      if (pathname === '/internal/refresh-status') {
        const status = await current(BUCKET);
        return json(status ? { id: status.id, asOf: status.asOf, updatedAt: status.updatedAt } : { asOf: {} });
      }
      if (pathname === '/market.json' || pathname === '/' + currentOptions || pathname.startsWith('/history/')) {
        return await dataFile(BUCKET, pathname.slice(1), searchParams.get('v'));
      }
      return staticAsset(pathname);
    } catch (error) {
      console.error(error.message);
      return json({ error: 'Market data service unavailable' }, 503);
    }
  },
};
