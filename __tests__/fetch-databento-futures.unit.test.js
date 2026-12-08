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
    const client = fetchScript.createClient({ apiKey: KEY, fetchImpl });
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
    expect(calls.every((c) => c.url.includes('get_cost'))).toBe(true);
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
      root: 'ES', schema: 'definition', start: '2025-11-27', end: '2025-12-01', cost_usd: 2,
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
    expect(fs.existsSync(path.join(out, 'ES', 'ESZ5', 'bars.csv'))).toBe(true);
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
