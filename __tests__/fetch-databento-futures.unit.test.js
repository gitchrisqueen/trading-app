/*
 * Unit tests for scripts/data/fetch-databento-futures.js. All HTTP is mocked; no network, no real key.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const fetchScript = require('../scripts/data/fetch-databento-futures');

const KEY = 'db-FAKEKEY0123456789abcdefghijklmn';
const NOW = Date.UTC(2026, 11, 8, 12);
const REQ = { root: 'ES', schema: 'definition', start: 0, end: 1 };
const px = (x) => String(Math.round(x * 1e9));
const exp = (y, m, d) => String(Date.UTC(y, m, d) * 1000000);
const T0 = BigInt(Date.UTC(2025, 10, 28, 14, 30)) * 1000000n;

function csvFor(request) {
  const id = request.root === 'ES' ? 10 : 20;
  if (request.schema === 'definition') {
    return [
      'ts_recv,raw_symbol,instrument_id,asset,instrument_class,expiration,min_price_increment,unit_of_measure_qty,' +
        'unit_of_measure,currency',
      `0,${request.root}Z5,${id},${request.root},F,${exp(2025, 11, 19)},${px(0.25)},${px(50)},USD,USD`,
      `0,${request.root}Z5-${request.root}H6,${id + 1},${request.root},S,${exp(2025, 11, 19)},${px(0.01)},0,USD,USD`,
    ].join('\n');
  }
  if (request.schema === 'statistics') {
    return `ts_ref,instrument_id,stat_type,price,stat_flags\n${T0},${id},3,${px(100)},3`;
  }
  return `ts_event,instrument_id,open,high,low,close,volume\n${T0},${id},${px(1)},${px(2)},${px(1)},${px(2)},5\n` +
    `${T0},${id + 1},${px(1)},${px(1)},${px(1)},${px(1)},1`;
}

const RANGE_END = '2026-12-07T19:12:00.000000000Z';

function mockFetch(costs, log = [], rangeEnd = RANGE_END) {
  return jest.fn(async (url, init) => {
    log.push({ url: String(url), init });
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('metadata.get_cost')) {
      return { ok: true, status: 200, json: async () => costs(parsed.searchParams) };
    }
    if (parsed.pathname.endsWith('metadata.get_dataset_range')) {
      const span = { start: '2010-06-06T00:00:00.000000000Z', end: rangeEnd };
      return { ok: true, status: 200, json: async () => ({ ...span, schema: { 'ohlcv-1m': span, definition: span } }) };
    }
    const form = new URLSearchParams(String(init.body));
    const request = { root: form.get('symbols').split('.')[0], schema: form.get('schema') };
    return { ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(csvFor(request))])) };
  });
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dbn-test-'));
  return { dataRoot: root, out: path.join(root, 'cme') };
}

const base = (extra = {}) => ({
  from: '2025-11-27', to: '2025-12-01', maxCostUsd: '50', roots: 'ES,GC', noBatch: true, ...extra,
});

describe('options', () => {
  test('--max-cost-usd is required and capped at 199', () => {
    const ok = { to: '2025-12-01', out: 'data/cme' };
    expect(() => fetchScript.resolveOptions(ok, NOW)).toThrow(/max-cost-usd is required/);
    expect(() => fetchScript.resolveOptions({ ...ok, maxCostUsd: '199.01' }, NOW)).toThrow(/may not exceed 199/);
    expect(() => fetchScript.resolveOptions({ ...ok, maxCostUsd: '0' }, NOW)).toThrow(/positive/);
    expect(() => fetchScript.resolveOptions({ ...ok, maxCostUsd: '1e2' }, NOW)).toThrow(/positive/);
    expect(fetchScript.resolveOptions({ ...ok, maxCostUsd: '199' }, NOW).maxCost).toBe(199);
  });

  test('an end date after the fetch date is refused; a date today or earlier is fine', () => {
    const o = { maxCostUsd: '5', out: 'data/cme' };
    expect(() => fetchScript.resolveOptions({ ...o, to: '2026-12-09' }, NOW)).toThrow(/after the fetch date/);
    expect(fetchScript.resolveOptions({ ...o, to: '2026-12-08' }, NOW).to).toBe(Date.UTC(2026, 11, 8));
    expect(() => fetchScript.resolveOptions({ ...o }, NOW)).toThrow(/--to is required/);
    expect(() => fetchScript.resolveOptions({ ...o, to: '2026-02-30' }, NOW)).toThrow(/Invalid --to/);
    expect(() => fetchScript.resolveOptions({ ...o, to: '2018-11-01' }, NOW)).toThrow(/before --to/);
  });

  test('output must stay under data/ and roots must be ES, NQ or GC', () => {
    const o = { maxCostUsd: '5', to: '2026-01-01' };
    expect(() => fetchScript.resolveOptions({ ...o, out: '/tmp/elsewhere' }, NOW)).toThrow(/inside the data/);
    expect(() => fetchScript.resolveOptions({ ...o, out: 'data/../src' }, NOW)).toThrow(/inside the data/);
    expect(() => fetchScript.resolveOptions({ ...o, out: 'data/cme', roots: 'CL' }, NOW)).toThrow(/--roots/);
  });

  test('parseArgs reads flags and rejects unknown ones', () => {
    expect(fetchScript.parseArgs(['--to', '2026-01-01', '--max-cost-usd', '9', '--price-only'])).toMatchObject({
      to: '2026-01-01', maxCostUsd: '9', priceOnly: true,
    });
    expect(() => fetchScript.parseArgs(['--bogus'])).toThrow(/Unknown option/);
    expect(() => fetchScript.parseArgs(['--to'])).toThrow(/needs a value/);
    expect(fetchScript.parseArgs(['--help']).help).toBe(true);
  });

  test('data/ is gitignored', () => {
    const ignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8').split('\n');
    expect(ignore).toContain('/data/');
  });
});

describe('planRequests', () => {
  test('one definition, one statistics, and ohlcv-1m cut at each year end', () => {
    const plan = fetchScript.planRequests('ES', Date.UTC(2018, 11, 1), Date.UTC(2020, 5, 3));
    expect(plan.map((r) => r.name)).toEqual([
      'definition-2018-12-01-2020-06-03.csv',
      'statistics-2018-12-01-2020-06-03.csv',
      'ohlcv-1m-2018-12-01-2019-01-01.csv',
      'ohlcv-1m-2019-01-01-2020-01-01.csv',
      'ohlcv-1m-2020-01-01-2020-06-03.csv',
    ]);
  });
});

describe('run', () => {
  test('prices first and refuses to download when the cost is over the limit', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const fetchImpl = mockFetch(() => 40, calls);
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    await expect(fetchScript.run(base({ out }), { client, apiKey: KEY, now: NOW, dataRoot })).rejects.toThrow(
      /over --max-cost-usd 50; nothing downloaded/
    );
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.url.endsWith('timeseries.get_range'))).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  test('--price-only prints the total and downloads nothing', async () => {
    const { dataRoot, out } = setup();
    const lines = [];
    const fetchImpl = mockFetch(() => 0.25);
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    const result = await fetchScript.run(base({ out, priceOnly: true }), {
      client, apiKey: KEY, now: NOW, dataRoot, log: (l) => lines.push(l),
    });
    expect(result.total).toBeCloseTo(0.25 * result.requests.length);
    expect(lines.some((l) => l.startsWith('total cost:'))).toBe(true);
    expect(fs.existsSync(out)).toBe(false);
  });

  test('downloads, converts, writes a sha256 manifest; Basic auth, csv, no pretty values', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const fetchImpl = mockFetch(() => 1, calls);
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    const { manifest } = await fetchScript.run(base({ out }), { client, apiKey: KEY, now: NOW, dataRoot });
    const barFiles = Object.keys(manifest.files).filter((f) => f.endsWith('bars.csv'));
    expect(barFiles).toEqual(['ES/ESZ2025/bars.csv', 'GC/GCZ2025/bars.csv']);
    for (const entry of Object.values(manifest.files)) expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.summary).toMatchObject({ contracts: 2, bar_rows: 2, settlements: 2 });
    expect(fs.readFileSync(path.join(out, 'ES', 'ESZ2025', 'bars.csv'), 'utf8')).toContain(',1,2,1,2,5\n');
    const download = calls.find((c) => c.url.endsWith('timeseries.get_range'));
    expect(download.init.headers.Authorization).toBe(`Basic ${Buffer.from(`${KEY}:`).toString('base64')}`);
    const form = new URLSearchParams(String(download.init.body));
    expect(Object.fromEntries(form)).toMatchObject({
      dataset: 'GLBX.MDP3', encoding: 'csv', pretty_px: 'false', pretty_ts: 'false', stype_in: 'parent',
    });
    expect(calls.every((c) => !c.url.includes(KEY))).toBe(true);
    expect(JSON.stringify(manifest)).not.toContain(KEY);
  });

  test('a missing key stops before any request', async () => {
    const { dataRoot, out } = setup();
    const fetchImpl = jest.fn();
    const saved = process.env.DATABENTO_API_KEY;
    delete process.env.DATABENTO_API_KEY;
    try {
      await expect(fetchScript.run(base({ out }), { now: NOW, dataRoot, client: { fetchImpl } })).rejects.toThrow(
        /DATABENTO_API_KEY is not set/
      );
    } finally {
      if (saved !== undefined) process.env.DATABENTO_API_KEY = saved;
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('the key never leaks', () => {
  test('redactor removes the key and its Basic-auth form', () => {
    const redact = fetchScript.redactor([KEY, undefined]);
    const b64 = Buffer.from(`${KEY}:`).toString('base64');
    expect(redact(`bad ${KEY} and ${b64}`)).toBe('bad [redacted] and [redacted]');
  });

  test('an HTTP error body and a network error are redacted', async () => {
    const http = jest.fn(async () => ({ ok: false, status: 401, text: async () => `invalid key ${KEY}` }));
    let error;
    try {
      await fetchScript.createClient({ apiKey: KEY, fetchImpl: http }).getCost(REQ);
    } catch (err) {
      error = err;
    }
    expect(error.message).toMatch(/answered 401/);
    expect(error.message).not.toContain(KEY);

    const down = jest.fn(async () => {
      throw new Error(`connect failed for https://x/?key=${KEY}`);
    });
    error = null;
    try {
      await fetchScript.createClient({ apiKey: KEY, fetchImpl: down, sleep: async () => {} }).getCost(REQ);
    } catch (err) {
      error = err;
    }
    expect(error.message).toMatch(/request failed/);
    expect(error.message).not.toContain(KEY);
  });

  test('a non-numeric cost is refused', async () => {
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => 'free' }));
    await expect(
      fetchScript.createClient({ apiKey: KEY, fetchImpl }).getCost(REQ)
    ).rejects.toThrow(/not a number/);
  });

  test('the script source never logs or writes the key variable', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'data', 'fetch-databento-futures.js'), 'utf8');
    expect(src).not.toMatch(/console\.\w+\([^)]*apiKey/);
    expect(src).not.toMatch(/writeFile\w*\([^)]*apiKey/);
  });
});

describe('failure handling', () => {
  const noSleep = async () => {};
  const costOf = (value) => jest.fn(async () => ({ ok: true, status: 200, json: async () => value }));

  const BAD_COSTS = [[null], [''], [[]], [true], [{}], ['1e3'], [-1], [undefined]];
  test.each(BAD_COSTS)('a cost of %p stops before any download', async (v) => {
    const fetchImpl = costOf(v);
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl, sleep: noSleep });
    await expect(client.getCost(REQ)).rejects.toThrow(/not a number/);
  });

  test('a decimal string cost is accepted; a body that is not JSON is refused', async () => {
    expect(await fetchScript.createClient({ apiKey: KEY, fetchImpl: costOf('2.5') }).getCost(REQ)).toBe(2.5);
    const bad = jest.fn(async () => ({ ok: true, status: 200, json: async () => { throw new Error(`oops ${KEY}`); } }));
    await expect(fetchScript.createClient({ apiKey: KEY, fetchImpl: bad }).getCost(REQ)).rejects.toThrow(/not JSON/);
  });

  test('a null cost in a full run never reaches the download', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const fetchImpl = mockFetch(() => null, calls);
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    await expect(fetchScript.run(base({ out }), { client, apiKey: KEY, now: NOW, dataRoot })).rejects.toThrow(
      /not a number/
    );
    expect(calls.some((c) => c.url.endsWith('timeseries.get_range'))).toBe(false);
  });

  test('429 then 200 succeeds; a 400 is not retried; three 503s give up', async () => {
    const ok = { ok: true, status: 200, json: async () => 1 };
    const busy = { ok: false, status: 429, text: async () => 'slow down' };
    const seq = jest.fn().mockResolvedValueOnce(busy).mockResolvedValueOnce(ok);
    expect(await fetchScript.createClient({ apiKey: KEY, fetchImpl: seq, sleep: noSleep }).getCost(REQ)).toBe(1);
    expect(seq).toHaveBeenCalledTimes(2);
    const bad = jest.fn(async () => ({ ok: false, status: 400, text: async () => 'bad request' }));
    const badClient = fetchScript.createClient({ apiKey: KEY, fetchImpl: bad, sleep: noSleep });
    await expect(badClient.getCost(REQ)).rejects.toThrow(/400/);
    expect(bad).toHaveBeenCalledTimes(1);
    const down = jest.fn(async () => ({ ok: false, status: 503, text: async () => 'down' }));
    const downClient = fetchScript.createClient({ apiKey: KEY, fetchImpl: down, sleep: noSleep });
    await expect(downClient.getCost(REQ)).rejects.toThrow(/after 3 attempts/);
    expect(down).toHaveBeenCalledTimes(3);
  });

  test('a stalled request is aborted by the timeout and does not hang', async () => {
    const hang = jest.fn((url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error(`timed out ${KEY}`)));
    }));
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: hang, sleep: noSleep, timeoutMs: 10 });
    const error = await client.getCost(REQ).catch((err) => err);
    expect(error.message).toMatch(/request failed/);
    expect(error.message).not.toContain(KEY);
    expect(hang.mock.calls[0][1].redirect).toBe('error');
  });

  test('a download cut mid-body leaves neither the file nor a .part file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbn-cut-'));
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ts_event,instrument_id\n1,2\n'));
        controller.error(new Error(`cut ${KEY}`));
      },
    });
    const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, body }));
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl, sleep: noSleep });
    const dest = path.join(dir, 'raw', 'ES', 'x.csv');
    const error = await client.download({ ...REQ, schema: 'ohlcv-1m' }, dest).catch((err) => err);
    expect(error.message).toMatch(/download failed/);
    expect(error.message).not.toContain(KEY);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  test('a non-empty output or raw folder is refused before any download', async () => {
    const { dataRoot, out } = setup();
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'old.txt'), 'x');
    const calls = [];
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: mockFetch(() => 1, calls) });
    await expect(fetchScript.run(base({ out }), { client, apiKey: KEY, now: NOW, dataRoot })).rejects.toThrow(
      /not empty/
    );
    expect(calls.some((c) => c.url.endsWith('timeseries.get_range'))).toBe(false);
    fs.rmSync(out, { recursive: true });
    fs.mkdirSync(`${out}.raw`);
    fs.writeFileSync(path.join(`${out}.raw`, 'old.csv'), 'x');
    await expect(fetchScript.run(base({ out }), { client, apiKey: KEY, now: NOW, dataRoot })).rejects.toThrow(
      /\.raw is not empty/
    );
  });
});

describe('what is priced is what is downloaded', () => {
  test('the quote and the download share every field that sets the price', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: mockFetch(() => 1, calls) });
    await fetchScript.run(base({ out, roots: 'ES' }), { client, apiKey: KEY, now: NOW, dataRoot });
    const quotes = calls.filter((c) => c.url.includes('get_cost'))
      .map((c) => Object.fromEntries(new URL(c.url).searchParams));
    const loads = calls.filter((c) => c.url.endsWith('get_range'))
      .map((c) => Object.fromEntries(new URLSearchParams(String(c.init.body))));
    expect(quotes.length).toBe(loads.length);
    quotes.forEach((q, i) => {
      const { encoding, pretty_px: px1, pretty_ts: ts1, map_symbols: map, ...rest } = loads[i];
      expect(rest).toEqual(q);
      expect([encoding, px1, ts1, map]).toEqual(['csv', 'false', 'false', 'false']);
    });
  });

  test('the manifest records when, what and how much', async () => {
    const { dataRoot, out } = setup();
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: mockFetch(() => 2) });
    const { manifest } = await fetchScript.run(base({ out, roots: 'ES' }), { client, apiKey: KEY, now: NOW, dataRoot });
    expect(manifest.fetch.fetched_at).toBe('2026-12-08T12:00:00.000Z');
    expect(manifest.fetch.total_cost_usd).toBe(2 * manifest.fetch.requests.length);
    expect(manifest.fetch.requests[0]).toEqual({
      root: 'ES', schema: 'definition', start: '2025-11-27', end: '2025-12-01', cost_usd: 2, source: 'this-run',
    });
    expect(fs.existsSync(`${out}.raw`)).toBe(true);
    expect(fs.readdirSync(path.dirname(out)).filter((n) => n.includes('.tmp-'))).toEqual([]);
  });

  test('a --to after 2025-12-01 logs the holdout warning; 2025-12-01 does not', async () => {
    const lines = [];
    const run = (to) => {
      const { dataRoot, out } = setup();
      const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: mockFetch(() => 1) });
      return fetchScript.run(base({ out, roots: 'ES', to }), {
        client, apiKey: KEY, now: NOW, dataRoot, log: (l) => lines.push(l),
      });
    };
    await run('2025-12-01');
    expect(lines.some((l) => l.startsWith('warning'))).toBe(false);
    await run('2025-12-02');
    expect(lines.some((l) => l.startsWith('warning') && l.includes('holdout'))).toBe(true);
  });

  test('duplicate roots are priced once, and --out may not be the data folder itself', () => {
    const o = { maxCostUsd: '5', to: '2026-01-01', out: 'data/cme' };
    expect(fetchScript.resolveOptions({ ...o, roots: 'ES,ES,GC' }, NOW).roots).toEqual(['ES', 'GC']);
    expect(() => fetchScript.resolveOptions({ ...o, out: 'data' }, NOW)).toThrow(/inside the data/);
  });
});

describe('recovery and warnings', () => {
  test('--convert-only rebuilds from kept raw files after a failed conversion, no request, no key', async () => {
    const { dataRoot, out } = setup();
    // The first run downloads, then conversion fails on one off-minute bar.
    const fetchImpl = jest.fn(async (url, init) => {
      const res = await mockFetch(() => 1)(url, init);
      if (!String(url).includes('get_range')) return res;
      const form = new URLSearchParams(String(init.body));
      if (form.get('schema') !== 'ohlcv-1m') return res;
      const text = csvFor({ root: 'ES', schema: 'ohlcv-1m' }).replace(String(T0), String(T0 + 5n));
      return { ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(text)])) };
    });
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    const opts = base({ out, roots: 'ES' });
    await expect(fetchScript.run(opts, { client, apiKey: KEY, now: NOW, dataRoot })).rejects.toThrow(/minute/);
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(path.join(`${out}.raw`, 'fetch.json'))).toBe(true);

    // The operator fixes the raw file, then converts again: no HTTP call, no key.
    const rawDir = path.join(`${out}.raw`, 'ES');
    const name = fs.readdirSync(rawDir).find((n) => n.startsWith('ohlcv-1m'));
    fs.writeFileSync(path.join(rawDir, name), csvFor({ root: 'ES', schema: 'ohlcv-1m' }));
    const spy = jest.fn();
    const saved = process.env.DATABENTO_API_KEY;
    delete process.env.DATABENTO_API_KEY;
    try {
      const deps = { client: { getCost: spy, download: spy }, now: NOW, dataRoot };
      const result = await fetchScript.run({ ...opts, convertOnly: true }, deps);
      expect(result.manifest.fetch.converted_only).toBe(true);
      expect(result.manifest.fetch.total_cost_usd).toBe(result.manifest.fetch.requests.length);
    } finally {
      if (saved !== undefined) process.env.DATABENTO_API_KEY = saved;
    }
    expect(spy).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(out, 'ES', 'ESZ2025', 'bars.csv'))).toBe(true);
  });

  test('--convert-only converts raw files that reuse a raw symbol (ESZ8, 2018 and 2028), no download', async () => {
    const { dataRoot, out } = setup();
    const fetchImpl = jest.fn(async (url, init) => {
      const res = await mockFetch(() => 1)(url, init);
      if (!String(url).includes('get_range')) return res;
      const form = new URLSearchParams(String(init.body));
      const reply = (text) => ({ ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(text)])) });
      if (form.get('schema') === 'ohlcv-1m') {
        // one bar per id in November 2018, when both contracts were listed (a bar after ESZ2018 expired is dropped)
        const t = BigInt(Date.UTC(2018, 10, 28, 14, 30)) * 1000000n;
        const b = (id) => `${t},${id},${px(1)},${px(2)},${px(1)},${px(2)},5`;
        return reply(['ts_event,instrument_id,open,high,low,close,volume', b(10), b(11)].join('\n'));
      }
      if (form.get('schema') !== 'definition') return res;
      const head = 'ts_recv,raw_symbol,instrument_id,asset,instrument_class,expiration,min_price_increment,' +
        'unit_of_measure_qty,unit_of_measure,currency';
      const row = (id, year) => `0,ESZ8,${id},ES,F,${exp(year, 11, 21)},${px(0.25)},${px(50)},USD,USD`;
      return reply([head, row(10, 2018), row(11, 2028)].join('\n'));
    });
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    const opts = base({ out, roots: 'ES' });
    // The fixture has one bar for id 10 and one for id 11: each goes to its own contract.
    const run = await fetchScript.run(opts, { client, apiKey: KEY, now: NOW, dataRoot });
    const bars = Object.keys(run.manifest.files).filter((k) => k.endsWith('bars.csv'));
    expect(bars).toEqual(['ES/ESZ2018/bars.csv', 'ES/ESZ2028/bars.csv']);
    // Rebuild from the same raw files with no request and no key.
    fs.rmSync(out, { recursive: true });
    const spy = jest.fn();
    const deps = { client: { getCost: spy, download: spy }, now: NOW, dataRoot };
    const again = await fetchScript.run({ ...opts, convertOnly: true }, deps);
    expect(Object.keys(again.manifest.files).filter((k) => k.endsWith('bars.csv'))).toEqual(bars);
    expect(spy).not.toHaveBeenCalled();
    const defs = fs.readFileSync(path.join(out, 'definitions.csv'), 'utf8');
    expect(defs).toContain('ESZ2018,10,ES,');
    expect(defs).toContain('ESZ2028,11,ES,');
  });

  test('a moved expiration: the latest definition wins, one log line and manifest entry (#478)', async () => {
    const { dataRoot, out } = setup();
    const fetchImpl = jest.fn(async (url, init) => {
      const res = await mockFetch(() => 1)(url, init);
      if (!String(url).includes('get_range')) return res;
      const form = new URLSearchParams(String(init.body));
      if (form.get('schema') !== 'definition') return res;
      const head = 'ts_recv,raw_symbol,instrument_id,asset,instrument_class,expiration,min_price_increment,' +
        'unit_of_measure_qty,unit_of_measure,currency';
      const row = (t, h) =>
        `${t},ESZ8,10,ES,F,${Date.UTC(2018, 11, 21, h, 30) * 1000000},${px(0.25)},${px(50)},USD,USD`;
      const text = [head, row('2000000000', 13), row('1000000000', 14)].join('\n');
      return { ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(text)])) };
    });
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    const lines = [];
    const deps = { client, apiKey: KEY, now: NOW, dataRoot, log: (m) => lines.push(m) };
    const run = await fetchScript.run(base({ out, roots: 'ES' }), deps);
    expect(run.manifest.expiration_changes).toEqual([{
      instrument_id: '10',
      contract: 'ESZ2018',
      old_expiration: '2018-12-21T14:30:00.000Z',
      new_expiration: '2018-12-21T13:30:00.000Z',
      changed_at: '1970-01-01T00:00:02.000Z',
    }]);
    const noted = lines.filter((l) => l.startsWith('expiration change:'));
    expect(noted).toEqual([expect.stringContaining('ESZ2018 (id 10) 2018-12-21T14:30:00.000Z to 2018-12-21T13:30')]);
    const defsCsv = fs.readFileSync(path.join(out, 'definitions.csv'), 'utf8');
    expect(defsCsv).toContain(`,${Date.UTC(2018, 11, 21, 13, 30)},`);
  });

  test('an id reused as a spread after its outright expired: versions by time, manifest and log (#483)', async () => {
    const { dataRoot, out } = setup();
    const ns = (y, m, d, h = 0) => BigInt(Date.UTC(y, m, d, h)) * 1000000n;
    const fetchImpl = jest.fn(async (url, init) => {
      const res = await mockFetch(() => 1)(url, init);
      if (!String(url).includes('get_range')) return res;
      const form = new URLSearchParams(String(init.body));
      const reply = (text) => ({ ok: true, status: 200, body: Readable.toWeb(Readable.from([Buffer.from(text)])) });
      const schema = form.get('schema');
      if (schema === 'definition') {
        const head = 'ts_recv,raw_symbol,instrument_id,asset,instrument_class,expiration,min_price_increment,' +
          'unit_of_measure_qty,unit_of_measure,currency';
        const row = (t, raw, cls, e) => `${t},${raw},10,ES,${cls},${e},${px(0.25)},${px(50)},USD,USD`;
        return reply([head, row(ns(2025, 8, 1), 'ESZ5', 'F', exp(2025, 10, 10)),
          row(ns(2025, 10, 20), 'ESZ5-ESH6', 'S', exp(2025, 11, 19))].join('\n'));
      }
      if (schema === 'statistics') {
        return reply(['ts_ref,instrument_id,stat_type,price,stat_flags', `${ns(2025, 10, 5)},10,3,${px(100)},1`,
          `${ns(2025, 10, 25)},10,3,${px(1)},1`].join('\n'));
      }
      const b = (t) => `${t},10,${px(1)},${px(2)},${px(1)},${px(2)},5`;
      return reply(['ts_event,instrument_id,open,high,low,close,volume', b(ns(2025, 10, 5, 15)),
        b(ns(2025, 10, 12, 15)), b(ns(2025, 10, 27, 15))].join('\n'));
    });
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
    const lines = [];
    const run = await fetchScript.run(base({ out, roots: 'ES' }), {
      client, apiKey: KEY, now: NOW, dataRoot, log: (m) => lines.push(m),
    });
    expect(run.manifest.summary).toMatchObject({
      bar_rows: 1,
      dropped_bar_rows: 2,
      dropped_bar_rows_by_reason: { unknown_instrument: 0, not_outright: 1, outside_life: 1 },
      settlements: 1,
      settlements_dropped: { unknown_instrument: 0, not_outright: 1, outside_life: 0, other_version: 0 },
    });
    expect(run.manifest.reused_instrument_ids).toEqual({ count: 1, ever_outright: [{ instrument_id: '10', versions: [
      { raw_symbol: 'ESZ5', instrument_class: 'F', asset: 'ES', start: '2025-09-01T00:00:00.000Z',
        contract: 'ESZ2025' },
      { raw_symbol: 'ESZ5-ESH6', instrument_class: 'S', asset: 'ES', start: '2025-11-20T00:00:00.000Z',
        contract: null },
    ] }] });
    expect(lines).toContain('ES: 1 instrument ids reused over time, 1 of them an outright at some time (listed in ' +
      'the manifest)');
  });

  test('--convert-only refuses a missing or incomplete raw folder, a used output and --price-only', async () => {
    const { dataRoot, out } = setup();
    const opts = { ...base({ out, roots: 'ES' }), convertOnly: true };
    const run = () => fetchScript.run(opts, { now: NOW, dataRoot });
    await expect(run()).rejects.toThrow(/not a complete download/);
    fs.mkdirSync(path.join(`${out}.raw`, 'ES'), { recursive: true });
    fs.writeFileSync(path.join(`${out}.raw`, 'fetch.json'), '{}');
    await expect(run()).rejects.toThrow(/not a complete download/);
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'x'), 'x');
    await expect(run()).rejects.toThrow(/not empty/);
    const both = { ...base({ out }), convertOnly: true, priceOnly: true };
    expect(() => fetchScript.resolveOptions(both, NOW)).toThrow(/cannot be used/);
    expect(fetchScript.resolveOptions({ to: '2026-01-01', convertOnly: true }, NOW).maxCost).toBe(0);
    expect(fetchScript.parseArgs(['--convert-only']).convertOnly).toBe(true);
  });

  test('a --price-only run past 2025-12-01 prints the holdout warning', async () => {
    const { dataRoot, out } = setup();
    const lines = [];
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: mockFetch(() => 1) });
    await fetchScript.run(base({ out, roots: 'ES', to: '2025-12-02', priceOnly: true }), {
      client, apiKey: KEY, now: NOW, dataRoot, log: (l) => lines.push(l),
    });
    expect(lines.some((l) => l.startsWith('warning') && l.includes('holdout'))).toBe(true);
  });
});

describe('the available end of the data (#437 item 1)', () => {
  const noSleep = async () => {};

  test('a --to past the schema end is refused before any cost or download call; one at the end is not', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: mockFetch(() => 1, calls) });
    const opts = base({ out, roots: 'ES', from: '2026-12-01', to: '2026-12-08', priceOnly: true });
    await expect(fetchScript.run(opts, { client, apiKey: KEY, now: NOW, dataRoot })).rejects.toThrow(
      /--to 2026-12-08 is after the end of the available definition data \(2026-12-07T19:12.*use --to 2026-12-07/
    );
    expect(calls.map((c) => new URL(c.url).pathname.split('/').pop())).toEqual(['metadata.get_dataset_range']);
    const ok = await fetchScript.run({ ...opts, to: '2026-12-07' }, { client, apiKey: KEY, now: NOW, dataRoot });
    expect(ok.requests.length).toBe(3);
  });

  test('the end of each schema counts, and an answer with no usable end is refused', () => {
    const range = { end: '2026-12-07T00:00:00Z', schema: { 'ohlcv-1m': { end: '2026-12-05T00:00:00Z' } } };
    const to = Date.UTC(2026, 11, 6);
    const reqs = (schema) => [{ schema }];
    expect(() => fetchScript.checkAvailable(range, reqs('definition'), to)).not.toThrow();
    expect(() => fetchScript.checkAvailable(range, reqs('ohlcv-1m'), to)).toThrow(/ohlcv-1m data.*--to 2026-12-05/);
    expect(() => fetchScript.checkAvailable({}, reqs('definition'), to)).toThrow(/no usable end/);
  });

  test('a 422 body keeps its whole message and available_end, with the key removed', async () => {
    const message = `The dataset GLBX.MDP3 has data available up to '2026-12-07 19:12:00+00:00'. ${'x'.repeat(150)} ` +
      `Try again with an end time before 2026-12-07T19:12:00.000000000Z ${KEY}`;
    const body = JSON.stringify({
      detail: { case: 'dataset_unavailable_range', message, status_code: 422, payload: { available_end: 'E-2026' } },
    });
    const fetchImpl = jest.fn(async () => ({ ok: false, status: 422, text: async () => body }));
    const error = await fetchScript.createClient({ apiKey: KEY, fetchImpl }).getCost(REQ).catch((err) => err);
    expect(error.message).toContain('Try again with an end time before 2026-12-07T19:12:00.000000000Z');
    expect(error.message).toContain('available_end E-2026');
    expect(error.message).not.toContain(KEY);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const plain = jest.fn(async () => ({ ok: false, status: 400, text: async () => 'not json' }));
    await expect(fetchScript.createClient({ apiKey: KEY, fetchImpl: plain }).getCost(REQ)).rejects.toThrow(/not json/);
  });

  test('a network error reports its cause code and message, key removed', async () => {
    const down = jest.fn(async () => {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET', message: `reset ${KEY}` } });
    });
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: down, sleep: noSleep });
    const error = await client.getCost(REQ).catch((err) => err);
    expect(error.message).toMatch(/fetch failed \(cause: ECONNRESET reset \[redacted\]\)/);
    expect(error.message).not.toContain(KEY);
  });
});

describe('long downloads (#437 item 3)', () => {
  const noSleep = async () => {};
  const csv = 'ts_event,instrument_id\n1,2\n';
  const goodBody = () => Readable.from([Buffer.from(csv)]);
  const brokenBody = (cause) => {
    const stream = new Readable({ read() {} });
    stream.push(Buffer.from('ts_ev'));
    setImmediate(() => stream.destroy(Object.assign(new Error('terminated'), { cause })));
    return stream;
  };
  const tmpDest = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbn-dl-')), 'ES', 'x.csv');

  test('a body that stalls and is cut is retried, then succeeds; the ledger sees both attempts', async () => {
    const fetchImpl = jest.fn()
      .mockResolvedValueOnce({
        ok: true, status: 200, body: brokenBody({ code: 'UND_ERR_BODY_TIMEOUT', message: 'x' }),
      })
      .mockResolvedValueOnce({ ok: true, status: 200, body: goodBody() });
    const seen = [];
    const ledger = { before: jest.fn(), record: (s) => seen.push(s) };
    const dest = tmpDest();
    await fetchScript.createClient({ apiKey: KEY, fetchImpl, sleep: noSleep }).download(REQ, dest, ledger);
    expect(fs.readFileSync(dest, 'utf8')).toBe(csv);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
    expect(seen).toEqual(['failed', 'finished']);
    expect(ledger.before).toHaveBeenCalledTimes(2);
  });

  test('three cut bodies give up with the cause, the billing warning and no key', async () => {
    const fetchImpl = jest.fn(async () => ({
      ok: true,
      status: 200,
      body: brokenBody({ code: 'UND_ERR_BODY_TIMEOUT', message: `idle ${KEY}` }),
    }));
    const dest = tmpDest();
    const error = await fetchScript.createClient({ apiKey: KEY, fetchImpl, sleep: noSleep })
      .download(REQ, dest).catch((err) => err);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(error.message).toMatch(/download failed: terminated \(cause: UND_ERR_BODY_TIMEOUT idle \[redacted\]\)/);
    expect(error.message).toMatch(/after 3 attempts; a retried request may be billed again/);
    expect(error.message).not.toContain(KEY);
    expect(fs.existsSync(dest) || fs.existsSync(`${dest}.part`)).toBe(false);
  });

  test('a 4xx is recorded as refused and stops at once; a 503 is recorded as failed and retried', async () => {
    const seen = [];
    const ledger = { before() {}, record: (s) => seen.push(s) };
    const refuse = jest.fn(async () => ({ ok: false, status: 422, text: async () => 'too late' }));
    await expect(fetchScript.createClient({ apiKey: KEY, fetchImpl: refuse, sleep: noSleep })
      .download(REQ, tmpDest(), ledger)).rejects.toThrow(/answered 422: too late/);
    expect(seen).toEqual(['refused']);
    seen.length = 0;
    const flaky = jest.fn()
      .mockResolvedValueOnce({ ok: false, status: 503, text: async () => 'busy' })
      .mockResolvedValueOnce({ ok: true, status: 200, body: Readable.toWeb(goodBody()) });
    await fetchScript.createClient({ apiKey: KEY, fetchImpl: flaky, sleep: noSleep }).download(REQ, tmpDest(), ledger);
    expect(seen).toEqual(['failed', 'finished']);
  });

  test('httpsFetch sends only to the Databento host, form-encoded, and has no timer of its own', async () => {
    await expect(fetchScript.httpsFetch('https://example.com/v0/x')).rejects.toThrow(/refusing to send/);
    await expect(fetchScript.httpsFetch('http://hist.databento.com/v0/x')).rejects.toThrow(/refusing to send/);
    const sent = [];
    const requestImpl = (target, options, onResponse) => {
      const req = new (require('events'))();
      req.end = (payload) => {
        sent.push({ target: String(target), options, payload: payload && payload.toString() });
        const res = Readable.from([Buffer.from('{"a":1}')]);
        res.statusCode = 200;
        onResponse(res);
      };
      return req;
    };
    const signal = AbortSignal.timeout(1000);
    const res = await fetchScript.httpsFetch(
      'https://hist.databento.com/v0/timeseries.get_range',
      { method: 'POST', body: new URLSearchParams({ a: 'b' }), headers: { Authorization: 'Basic x' }, signal },
      requestImpl
    );
    expect(res.ok).toBe(true);
    expect(await res.json()).toEqual({ a: 1 });
    expect(sent[0].payload).toBe('a=b');
    expect(sent[0].options).toMatchObject({ method: 'POST', signal });
    expect(sent[0].options.headers).toMatchObject({
      Authorization: 'Basic x', 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': 3,
    });
    const failing = (target, options) => {
      const req = new (require('events'))();
      req.end = () => setImmediate(() => req.emit('error', new Error('socket hang up')));
      return req;
    };
    await expect(fetchScript.httpsFetch('https://hist.databento.com/v0/x', {}, failing)).rejects.toThrow(/hang up/);
  });
});

describe('--resume (#437 item 4) and the spend ledger (#437 item 5)', () => {
  const noSleep = async () => {};
  const planned = (out) => fetchScript.planRequests('ES', Date.UTC(2025, 10, 27), Date.UTC(2025, 11, 1))
    .map((r) => ({ ...r, file: path.join(`${out}.raw`, 'ES', r.name) }));
  const clientOver = (calls, extra) => fetchScript.createClient({
    apiKey: KEY, fetchImpl: mockFetch(() => 1, calls), sleep: noSleep, ...extra,
  });
  const opts = (out, extra = {}) => base({ out, roots: 'ES', ...extra });
  const ledgerOf = (out) => JSON.parse(fs.readFileSync(path.join(`${out}.raw`, 'spend.json'), 'utf8')).entries;

  test('resume keeps a finished file, deletes a .part, buys only the rest and says which is which', async () => {
    const { dataRoot, out } = setup();
    const [def, stat, bars] = planned(out);
    fs.mkdirSync(path.dirname(def.file), { recursive: true });
    fs.writeFileSync(def.file, csvFor({ root: 'ES', schema: 'definition' }));
    fs.writeFileSync(`${stat.file}.part`, 'half');
    fs.writeFileSync(path.join(`${out}.raw`, 'spend.json'), JSON.stringify({
      entries: [{ key: `ES/${def.name}`, cost_usd: 0.1012, at: 'x', status: 'finished' }],
    }));
    const calls = [];
    const lines = [];
    const result = await fetchScript.run(opts(out, { resume: true }), {
      client: clientOver(calls), apiKey: KEY, now: NOW, dataRoot, log: (l) => lines.push(l),
    });
    const quoted = calls.filter((c) => c.url.includes('get_cost'))
      .map((c) => new URL(c.url).searchParams.get('schema'));
    expect(quoted).toEqual(['statistics', 'ohlcv-1m']);
    const loaded = calls.filter((c) => c.url.endsWith('timeseries.get_range'))
      .map((c) => new URLSearchParams(String(c.init.body)).get('schema'));
    expect(loaded).toEqual(['statistics', 'ohlcv-1m']);
    expect(lines.some((l) => l.startsWith('kept ES/definition-'))).toBe(true);
    expect(lines.some((l) => l.startsWith('cost left to buy: $2.0000'))).toBe(true);
    expect(fs.existsSync(`${stat.file}.part`)).toBe(false);
    expect(fs.existsSync(stat.file) && fs.existsSync(bars.file)).toBe(true);
    const info = JSON.parse(fs.readFileSync(path.join(`${out}.raw`, 'fetch.json'), 'utf8'));
    expect(info.requests.map((r) => [r.schema, r.cost_usd, r.source])).toEqual([
      ['definition', 0.1012, 'earlier-run'], ['statistics', 1, 'this-run'], ['ohlcv-1m', 1, 'this-run'],
    ]);
    expect(info.total_cost_usd).toBeCloseTo(2.1012);
    expect(result.manifest.fetch.spend_ledger_total_usd).toBeCloseTo(2.1012);
  });

  test('--resume with --price-only prints only what is left and changes nothing on disk', async () => {
    const { dataRoot, out } = setup();
    const [def, stat] = planned(out);
    fs.mkdirSync(path.dirname(def.file), { recursive: true });
    fs.writeFileSync(def.file, 'done');
    fs.writeFileSync(`${stat.file}.part`, 'half');
    const calls = [];
    const result = await fetchScript.run(opts(out, { resume: true, priceOnly: true }), {
      client: clientOver(calls), apiKey: KEY, now: NOW, dataRoot,
    });
    expect(result.total).toBe(2);
    expect(calls.some((c) => c.url.endsWith('timeseries.get_range'))).toBe(false);
    expect(fs.existsSync(`${stat.file}.part`)).toBe(true);
  });

  test('a rerun without --resume refuses a used raw folder; --resume excludes --convert-only', async () => {
    const { dataRoot, out } = setup();
    fs.mkdirSync(`${out}.raw`);
    fs.writeFileSync(path.join(`${out}.raw`, 'spend.json'), JSON.stringify({ entries: [] }));
    await expect(fetchScript.run(opts(out), { client: clientOver([]), apiKey: KEY, now: NOW, dataRoot }))
      .rejects.toThrow(/\.raw is not empty; use --resume/);
    expect(() => fetchScript.resolveOptions({ ...opts(out), resume: true, convertOnly: true }, NOW))
      .toThrow(/cannot be used/);
    expect(fetchScript.parseArgs(['--resume']).resume).toBe(true);
  });

  test('the ledger carries over: a seeded ledger plus the new quotes over the cap refuses', async () => {
    const { dataRoot, out } = setup();
    fs.mkdirSync(`${out}.raw`);
    const seed = [
      { key: 'ES/definition-seed', cost_usd: 0.1012, at: 'seed', status: 'finished' },
      { key: 'ES/statistics-seed', cost_usd: 0.2846, at: 'seed', status: 'failed' },
      { key: 'ES/refused-seed', cost_usd: 99, at: 'seed', status: 'refused' },
    ];
    fs.writeFileSync(path.join(`${out}.raw`, 'spend.json'), JSON.stringify({ entries: seed }));
    const lines = [];
    const calls = [];
    // 3 quotes of $1 = $3 + $0.3858 counted = $3.3858: over 3.3, under 3.4.
    const over = fetchScript.run(opts(out, { resume: true, maxCostUsd: '3.3' }), {
      client: clientOver(calls), apiKey: KEY, now: NOW, dataRoot, log: (l) => lines.push(l),
    });
    await expect(over).rejects.toThrow(/Ledger \$0\.3858 plus \$3\.0000 to buy is over --max-cost-usd 3\.3; nothing/);
    expect(lines[0]).toMatch(/spend ledger: \$0\.3858/);
    expect(calls.some((c) => c.url.endsWith('timeseries.get_range'))).toBe(false);
    await fetchScript.run(opts(out, { resume: true, maxCostUsd: '3.4' }), {
      client: clientOver([]), apiKey: KEY, now: NOW, dataRoot, log: (l) => lines.push(l),
    });
    expect(lines[lines.length - 2]).toMatch(/spend ledger: \$3\.3858/);
    expect(ledgerOf(out).filter((e) => e.status === 'finished').length).toBe(4);
  });

  test('a failed request is counted, a refused one is not, and a retry cannot pass the cap', async () => {
    const { dataRoot, out } = setup();
    let n = 0;
    const answer = jest.fn(async (url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('get_dataset_range')) return mockFetch(() => 1)(url, init);
      if (parsed.pathname.endsWith('get_cost')) return { ok: true, status: 200, json: async () => 1 };
      n += 1;
      const [status, text] = n === 1 ? [503, 'busy'] : [422, 'late'];
      return { ok: false, status, text: async () => text };
    });
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl: answer, sleep: noSleep });
    await expect(fetchScript.run(opts(out), { client, apiKey: KEY, now: NOW, dataRoot }))
      .rejects.toThrow(/answered 422/);
    expect(ledgerOf(out).map((e) => e.status)).toEqual(['failed', 'refused']);
    const lines = [];
    // Counted so far: $1. Two files are kept, so one $1 quote is left; with a cap of 3.5 a second retry would reach 4.
    const [def, stat] = planned(out);
    fs.writeFileSync(def.file, 'done');
    fs.writeFileSync(stat.file, 'done');
    const second = fetchScript.run(opts(out, { resume: true, maxCostUsd: '3.5' }), {
      client: fetchScript.createClient({ apiKey: KEY, sleep: noSleep, fetchImpl: jest.fn(async (url, init) => {
        const parsed = new URL(url);
        if (parsed.pathname.endsWith('get_dataset_range') || parsed.pathname.endsWith('get_cost')) {
          return mockFetch(() => 1)(url, init);
        }
        return { ok: false, status: 503, text: async () => 'busy' };
      }) }),
      apiKey: KEY, now: NOW, dataRoot, log: (l) => lines.push(l),
    });
    await expect(second).rejects.toThrow(/would take the spend ledger over --max-cost-usd 3.5; stopped/);
    expect(ledgerOf(out).filter((e) => e.status === 'failed').length).toBe(3);
    expect(lines[lines.length - 1]).toBe('spend ledger: $3.0000');
  });

  test('a ledger that is not valid is refused', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbn-led-'));
    const bad = { entries: [{ key: 'a', cost_usd: -1, status: 'finished' }] };
    fs.writeFileSync(path.join(dir, 'spend.json'), JSON.stringify(bad));
    expect(() => fetchScript.openLedger(dir)).toThrow(/not a valid spend ledger/);
    fs.writeFileSync(path.join(dir, 'spend.json'), '{}');
    expect(() => fetchScript.openLedger(dir)).toThrow(/not a valid spend ledger/);
  });
});

describe('a run killed mid-request (#437)', () => {
  test('the ledger holds a pending entry before the request, and it still counts after the kill', async () => {
    const { dataRoot, out } = setup();
    const real = fetchScript.createClient({ apiKey: KEY, fetchImpl: mockFetch(() => 1), sleep: async () => {} });
    let onDisk = null;
    const dying = {
      ...real,
      async download(r, dest, hooks) {
        hooks.before();
        onDisk = JSON.parse(fs.readFileSync(path.join(`${out}.raw`, 'spend.json'), 'utf8')).entries;
        throw new Error('killed');
      },
    };
    const opts = base({ out, roots: 'ES' });
    await expect(fetchScript.run(opts, { client: dying, apiKey: KEY, now: NOW, dataRoot })).rejects.toThrow(/killed/);
    expect(onDisk.map((e) => [e.status, e.cost_usd])).toEqual([['pending', 1]]);
    expect(fetchScript.openLedger(`${out}.raw`).total()).toBe(1);

    // The rerun counts the lost request: $1 pending plus 3 quotes of $1 is over 3.5, and it is not over 4.
    const again = { client: real, apiKey: KEY, now: NOW, dataRoot };
    await expect(fetchScript.run({ ...opts, resume: true, maxCostUsd: '3.5' }, again)).rejects.toThrow(
      /Ledger \$1\.0000 plus \$3\.0000 to buy is over --max-cost-usd 3\.5/
    );
    await fetchScript.run({ ...opts, resume: true, maxCostUsd: '4' }, again);
    expect(fetchScript.openLedger(`${out}.raw`).total()).toBe(4);
  });
});

describe('batch jobs for ohlcv-1m (#437 item 6)', () => {
  const crypto = require('crypto');
  const noSleep = async () => {};
  const csvText = csvFor({ root: 'ES', schema: 'ohlcv-1m' });
  const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
  const PREFIX = 'glbx-mdp3-20181201-20181231';
  const DATA_NAME = `${PREFIX}.ohlcv-1m.csv`;
  const DOWNLOAD_DIR = 'https://hist.databento.com/v0/batch/download/KEY1/GLBX-TEST-1';
  const FILE_URL = `${DOWNLOAD_DIR}/${DATA_NAME}`;
  const opts = (out, extra = {}) => base({ out, roots: 'ES', noBatch: false, ...extra });
  const ledgerOf = (out) => JSON.parse(fs.readFileSync(path.join(`${out}.raw`, 'spend.json'), 'utf8')).entries;
  const jobsOf = (out) => JSON.parse(fs.readFileSync(path.join(`${out}.raw`, 'jobs.json'), 'utf8')).jobs;

  /** A mock Databento: streaming for definition and statistics, batch endpoints for ohlcv-1m. */
  function batchMock(log, cfg = {}) {
    const states = cfg.states || ['queued', 'processing', 'done'];
    const sizeOf = (t) => Buffer.byteLength(t);
    let polls = 0;
    const base1 = mockFetch(() => 1, log);
    const json = (value) => ({ ok: true, status: 200, json: async () => value });
    const fail = (status, text) => ({ ok: false, status, text: async () => text });
    return jest.fn(async (url, init) => {
      const parsed = new URL(url);
      const name = parsed.pathname.split('/').pop();
      if (name === 'batch.submit_job') {
        log.push({ url: String(url), init });
        if (cfg.submit) return cfg.submit();
        return json({ id: 'GLBX-TEST-1', state: 'queued' });
      }
      if (name === 'batch.list_jobs') {
        log.push({ url: String(url), init });
        if (cfg.list) return cfg.list();
        const state = states[Math.min(polls++, states.length - 1)];
        return json([{ id: 'other', state: 'done' }, { id: 'GLBX-TEST-1', state }]);
      }
      if (name === 'batch.list_files') {
        log.push({ url: String(url), init });
        const text = cfg.csv || csvText;
        const entry = (filename, body) => ({
          filename, size: Buffer.byteLength(body), hash: `sha256:${sha(body)}`,
          urls: { https: `${DOWNLOAD_DIR}/${filename}` },
        });
        const file = {
          ...entry(DATA_NAME, text), size: cfg.size === undefined ? sizeOf(text) : cfg.size,
          hash: cfg.hash === undefined ? `sha256:${sha(text)}` : cfg.hash, urls: { https: cfg.url || FILE_URL },
        };
        // The real listing of a finished ohlcv-1m job (2026-12-08): six files, in this order, one of them the data.
        const six = [
          entry('manifest.json', '{"jobs":1}'), entry('condition.json', '[]'), entry('metadata.json', '{"q":1}'),
          file, entry(`${PREFIX}.symbology.json`, '{"result":{}}'), entry(`${PREFIX}.symbology.csv`, 'a,b\n1,2\n'),
        ];
        return json(cfg.files ? cfg.files : six);
      }
      if (parsed.pathname.startsWith('/v0/batch/download/')) {
        log.push({ url: String(url), init });
        const bodies = cfg.bodies || [];
        const text = bodies.length > 0 ? bodies.shift() : cfg.csv || csvText;
        if (text instanceof Error) {
          const stream = new Readable({ read() {} });
          setImmediate(() => stream.destroy(text));
          return { ok: true, status: 200, body: stream };
        }
        return { ok: true, status: 200, body: Readable.from([Buffer.from(text)]) };
      }
      return base1(url, init);
    });
  }
  const names = (calls) => calls.map((c) => new URL(c.url).pathname.split('/').pop());
  const clientFor = (fetchImpl) => fetchScript.createClient({ apiKey: KEY, fetchImpl, sleep: noSleep });
  const deps = (client, dataRoot, extra = {}) => ({
    client, apiKey: KEY, now: NOW, dataRoot, sleep: noSleep, ...extra,
  });

  test('ohlcv-1m goes through one batch job; the others stream; the job id is saved before polling', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const lines = [];
    const fetchImpl = batchMock(calls);
    const client = clientFor(fetchImpl);
    const result = await fetchScript.run(opts(out), deps(client, dataRoot, { log: (l) => lines.push(l) }));
    expect(names(calls).filter((n) => n === 'batch.submit_job').length).toBe(1);
    expect(names(calls).filter((n) => n === 'timeseries.get_range').length).toBe(2);
    const submit = calls.find((c) => c.url.endsWith('batch.submit_job'));
    expect(Object.fromEntries(new URLSearchParams(String(submit.init.body)))).toMatchObject({
      dataset: 'GLBX.MDP3', schema: 'ohlcv-1m', symbols: 'ES.FUT', stype_in: 'parent', encoding: 'csv',
      compression: 'none', split_duration: 'none', delivery: 'download', pretty_px: 'false', pretty_ts: 'false',
    });
    const file = calls.find((c) => c.url === FILE_URL);
    expect(file.init.headers.Authorization).toBe(`Basic ${Buffer.from(`${KEY}:`).toString('base64')}`);
    expect(lines.filter((l) => l.startsWith('batch job GLBX-TEST-1:'))).toEqual([
      'batch job GLBX-TEST-1: queued (poll 1 of 100)',
      'batch job GLBX-TEST-1: processing (poll 2 of 100)',
      'batch job GLBX-TEST-1: done (poll 3 of 100)',
    ]);
    expect(lines.some((l) => /downloaded ES\/ohlcv-1m.* from job GLBX-TEST-1: \d+ bytes, sha256 checked/.test(l)))
      .toBe(true);
    expect(jobsOf(out)['ES/ohlcv-1m-2025-11-27-2025-12-01.csv']).toMatchObject({ id: 'GLBX-TEST-1', cost_usd: 1 });
    expect(ledgerOf(out).map((e) => [e.schema, e.status])).toEqual([
      ['definition', 'finished'], ['statistics', 'finished'], ['ohlcv-1m', 'finished'],
    ]);
    expect(result.manifest.fetch.requests[2]).toMatchObject({ schema: 'ohlcv-1m', job_id: 'GLBX-TEST-1' });
    expect(JSON.stringify(calls.map((c) => c.url))).not.toContain(KEY);
  });

  test('a run that dies after the submit is resumed from the saved job: no second submit, no second bill', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const dead = jest.fn(async () => ({ ok: false, status: 503, text: async () => 'busy' }));
    await expect(fetchScript.run(opts(out), deps(clientFor(batchMock(calls, { list: dead })), dataRoot)))
      .rejects.toThrow(/after 3 attempts/);
    expect(Object.keys(jobsOf(out)).length).toBe(1);
    const billed = fetchScript.openLedger(`${out}.raw`).total();
    expect(billed).toBe(3);

    const again = [];
    const lines = [];
    await fetchScript.run(opts(out, { resume: true }), deps(clientFor(batchMock(again)), dataRoot, {
      log: (l) => lines.push(l),
    }));
    expect(names(again)).not.toContain('batch.submit_job');
    expect(names(again).filter((n) => n === 'metadata.get_cost').length).toBe(0);
    expect(lines.some((l) => l.includes('already submitted') && l.includes('not billed again'))).toBe(true);
    expect(fetchScript.openLedger(`${out}.raw`).total()).toBe(3);
    expect(fs.existsSync(path.join(out, 'ES', 'ESZ2025', 'bars.csv'))).toBe(true);
  });

  test('the poll is bounded and says how to go on; expired, missing and odd states are refused', async () => {
    const { dataRoot, out } = setup();
    const lines = [];
    const slept = [];
    const sleep = async (ms) => { slept.push(ms); };
    const stuck = batchMock([], { states: ['processing'] });
    await expect(fetchScript.run(opts(out), deps(clientFor(stuck), dataRoot, {
      sleep, pollMs: 7, maxPolls: 3, log: (l) => lines.push(l),
    }))).rejects.toThrow(/still processing after 3 polls; run again with --resume \(the job is saved/);
    expect(slept.filter((ms) => ms === 7).length).toBe(2);
    const wait = (list) => fetchScript.waitForJob({ listJobs: async () => list }, 'J1', { sleep, log: () => {} });
    await expect(wait([{ id: 'J1', state: 'expired' }])).rejects.toThrow(/expired.*billed again/);
    await expect(wait([{ id: 'J2', state: 'done' }])).rejects.toThrow(/not in the job list/);
    await expect(wait([{ id: 'J1', state: 'weird' }])).rejects.toThrow(/unexpected state "weird"/);
    await expect(wait('nope')).rejects.toThrow(/not in the job list/);
  });

  test('a file with the wrong size or hash is retried, then refused; a good retry succeeds', async () => {
    const { dataRoot, out } = setup();
    const bad = batchMock([], { size: 5000 });
    await expect(fetchScript.run(opts(out), deps(clientFor(bad), dataRoot)))
      .rejects.toThrow(/size \d+ bytes, the file list says 5000.*after 3 attempts; the job stays saved/);
    const over = setup();
    await expect(fetchScript.run(opts(over.out), deps(clientFor(batchMock([], { size: 5 })), over.dataRoot)))
      .rejects.toThrow(/more than the 5 bytes the file list says/);
    expect(fs.readdirSync(path.join(`${out}.raw`, 'ES')).filter((n) => n.endsWith('.part'))).toEqual([]);
    const dir = setup();
    const wrongHash = batchMock([], { hash: `sha256:${'0'.repeat(64)}` });
    await expect(fetchScript.run(opts(dir.out), deps(clientFor(wrongHash), dir.dataRoot)))
      .rejects.toThrow(/sha256 differs from the file list/);
    const retry = setup();
    const flaky = batchMock([], { bodies: [new Error(`cut ${KEY}`)] });
    const result = await fetchScript.run(opts(retry.out), deps(clientFor(flaky), retry.dataRoot));
    expect(result.manifest.summary.bar_rows).toBeGreaterThan(0);
  });

  test('a file entry with no usable size or URL is refused by name, and nothing is requested', async () => {
    const calls = [];
    const client = clientFor(batchMock(calls));
    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dbn-file-')), 'x.csv');
    const url = { https: FILE_URL };
    await expect(client.downloadFile({ filename: 'a.csv', size: '12', urls: url }, dest))
      .rejects.toThrow(/no usable size for a\.csv/);
    await expect(client.downloadFile({ filename: 'a.csv', urls: { https: 'not a url' }, size: 1 }, dest))
      .rejects.toThrow(/no usable https URL for a\.csv/);
    await expect(client.downloadFile({ filename: 'a.csv', size: 1 }, dest)).rejects.toThrow(/no usable https URL/);
    expect(calls).toEqual([]);
  });

  test('the data file is the one ending .<schema>.csv of the six real files; symbology.csv is ignored', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const result = await fetchScript.run(opts(out), deps(clientFor(batchMock(calls)), dataRoot));
    expect(result.manifest.summary.bar_rows).toBeGreaterThan(0);
    const downloaded = calls.map((c) => c.url).filter((u) => u.startsWith(DOWNLOAD_DIR));
    expect(downloaded).toEqual([FILE_URL]);
    const saved = fs.readdirSync(path.join(`${out}.raw`, 'ES'));
    expect(saved.filter((n) => /symbology|metadata|manifest|condition/.test(n))).toEqual([]);
    expect(saved.filter((n) => n.startsWith('ohlcv-1m-'))).toHaveLength(1);
    expect(saved.filter((n) => n.endsWith('.part'))).toEqual([]);
  });

  test('two files ending .ohlcv-1m.csv are refused before any download', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    const entry = (filename) => ({ filename, size: 1, hash: `sha256:${'0'.repeat(64)}`, urls: { https: FILE_URL } });
    const two = [entry(DATA_NAME), entry('other.ohlcv-1m.csv')];
    await expect(fetchScript.run(opts(out), deps(clientFor(batchMock(calls, { files: two })), dataRoot)))
      .rejects.toThrow(/lists 2 files ending \.ohlcv-1m\.csv, expected 1; nothing downloaded/);
    expect(calls.some((c) => c.url.startsWith(DOWNLOAD_DIR))).toBe(false);
  });

  test('selectBatchDataFile: only the schema csv counts; symbology.csv alone is not a data file', () => {
    const pick = fetchScript.selectBatchDataFile;
    const sym = { filename: `${PREFIX}.symbology.csv` };
    const data = { filename: DATA_NAME };
    expect(pick([sym, data, { filename: 'metadata.json' }], 'ohlcv-1m', 'j')).toBe(data);
    expect(() => pick([sym], 'ohlcv-1m', 'j')).toThrow(/lists 0 files/);
    expect(() => pick(null, 'ohlcv-1m', 'j')).toThrow(/lists 0 files/);
    expect(() => pick([data, { filename: `x.ohlcv-1m.CSV` }], 'ohlcv-1m', 'j')).toThrow(/lists 2 files/);
  });

  test('a hash the list does not give is not checked, and the log says so', async () => {
    const { dataRoot, out } = setup();
    const lines = [];
    const client = clientFor(batchMock([], { hash: null }));
    await fetchScript.run(opts(out), deps(client, dataRoot, { log: (l) => lines.push(l) }));
    expect(lines.some((l) => l.includes('no sha256 in the file list'))).toBe(true);
  });

  test('a file list without exactly one CSV, or with a URL off the batch path, downloads nothing', async () => {
    const { dataRoot, out } = setup();
    await expect(fetchScript.run(opts(out), deps(clientFor(batchMock([], { files: [] })), dataRoot)))
      .rejects.toThrow(/lists 0 files ending \.ohlcv-1m\.csv, expected 1/);
    const odd = ['https://evil.example/v0/batch/download/x.csv', 'https://hist.databento.com/v0/other/x.csv',
      'http://hist.databento.com/v0/batch/download/x.csv'];
    for (const url of odd) {
      const calls = [];
      const s = setup();
      await expect(fetchScript.run(opts(s.out), deps(clientFor(batchMock(calls, { url })), s.dataRoot)))
        .rejects.toThrow(/not under \/v0\/batch\/download\//);
      expect(calls.some((c) => c.url === url)).toBe(false);
    }
  });

  test('a refused submit is not billed; a failed one is counted and not retried; a bad answer is counted', async () => {
    const run = async (submit) => {
      const { dataRoot, out } = setup();
      const calls = [];
      const error = await fetchScript.run(opts(out), deps(clientFor(batchMock(calls, { submit })), dataRoot))
        .catch((err) => err);
      return { error, calls, out };
    };
    const refused = await run(async () => ({ ok: false, status: 422, text: async () => 'bad dates' }));
    expect(refused.error.message).toMatch(/answered 422: bad dates/);
    expect(ledgerOf(refused.out).map((e) => e.status)).toEqual(['finished', 'finished', 'refused']);
    expect(fs.existsSync(path.join(`${refused.out}.raw`, 'jobs.json'))).toBe(false);
    const down = await run(async () => ({ ok: false, status: 503, text: async () => `busy ${KEY}` }));
    expect(down.error.message).toMatch(/answered 503: busy \[redacted\].*check the account's batch jobs/);
    expect(down.error.message).not.toContain(KEY);
    expect(names(down.calls).filter((n) => n === 'batch.submit_job').length).toBe(1);
    expect(ledgerOf(down.out).map((e) => e.status)).toEqual(['finished', 'finished', 'failed']);
    const noId = await run(async () => ({ ok: true, status: 200, json: async () => ({ id: '../x' }) }));
    expect(noId.error.message).toMatch(/without a usable job id/);
    expect(ledgerOf(noId.out)[2].status).toBe('failed');
  });

  test('the cap counts the job at submit time, and --no-batch streams ohlcv-1m', async () => {
    const { dataRoot, out } = setup();
    const calls = [];
    await expect(fetchScript.run(opts(out, { maxCostUsd: '2.5' }), deps(clientFor(batchMock(calls)), dataRoot)))
      .rejects.toThrow(/over --max-cost-usd 2\.5; nothing downloaded/);
    expect(names(calls)).not.toContain('batch.submit_job');
    const streamed = setup();
    const more = [];
    await fetchScript.run(opts(streamed.out, { noBatch: true }), deps(clientFor(batchMock(more)), streamed.dataRoot));
    expect(names(more)).not.toContain('batch.submit_job');
    expect(fetchScript.parseArgs(['--no-batch']).noBatch).toBe(true);
    expect(fetchScript.resolveOptions({ to: '2026-01-01', maxCostUsd: '5' }, NOW).batch).toBe(true);
  });

  test('a job list that is not valid is refused, and an error from the job list carries no key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dbn-jobs-'));
    fs.writeFileSync(path.join(dir, 'jobs.json'), JSON.stringify({ jobs: { a: { id: '../x', cost_usd: 1 } } }));
    expect(() => fetchScript.openJobs(dir)).toThrow(/not a valid job list/);
    fs.writeFileSync(path.join(dir, 'jobs.json'), '{}');
    expect(() => fetchScript.openJobs(dir)).toThrow(/not a valid job list/);
    const { dataRoot, out } = setup();
    const list = async () => ({ ok: false, status: 400, text: async () => `bad ${KEY}` });
    const error = await fetchScript.run(opts(out), deps(clientFor(batchMock([], { list })), dataRoot)).catch((e) => e);
    expect(error.message).toMatch(/answered 400: bad \[redacted\]/);
    expect(error.message).not.toContain(KEY);
  });
});
