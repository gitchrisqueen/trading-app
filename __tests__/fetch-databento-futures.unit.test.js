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

function mockFetch(costs, log = []) {
  return jest.fn(async (url, init) => {
    log.push({ url: String(url), init });
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('metadata.get_cost')) {
      return { ok: true, status: 200, json: async () => costs(parsed.searchParams) };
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

const base = (extra = {}) => ({ from: '2025-11-27', to: '2025-12-01', maxCostUsd: '50', roots: 'ES,GC', ...extra });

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
    expect(calls.every((c) => c.url.includes('metadata.get_cost'))).toBe(true);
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
    expect(barFiles).toEqual(['ES/ESZ5/bars.csv', 'GC/GCZ5/bars.csv']);
    for (const entry of Object.values(manifest.files)) expect(entry.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(manifest.summary).toMatchObject({ contracts: 2, bar_rows: 2, settlements: 2 });
    expect(fs.readFileSync(path.join(out, 'ES', 'ESZ5', 'bars.csv'), 'utf8')).toContain(',1,2,1,2,5\n');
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
      await fetchScript.createClient({ apiKey: KEY, fetchImpl: down }).getCost(REQ);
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
