/*
 * Unit tests for scripts/data/fetch-deribit-history.js. All network access is mocked.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { run, parseArgs, MAX_CANDLES_PER_CALL } = require('../scripts/data/fetch-deribit-history');

const MIN = 60000;
const T0 = Date.UTC(2024, 0, 1);

function okResponse(result) {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ jsonrpc: '2.0', result }) };
}

function statusResponse(status, retryAfter) {
  return {
    ok: false,
    status,
    headers: { get: (k) => (k.toLowerCase() === 'retry-after' && retryAfter ? String(retryAfter) : null) },
    json: async () => ({}),
  };
}

/**
 * Fake Deribit. Like the real API it returns every candle in [start, end]
 * (inclusive) and, for a wider request, only the newest 5,001.
 */
function makeFake({ skip = () => false, extra = () => [], hook } = {}) {
  const calls = [];
  const fetchImpl = jest.fn(async (url) => {
    const u = new URL(url);
    const q = Object.fromEntries(u.searchParams);
    const method = u.pathname.split('/').pop();
    calls.push({ method, ...q });
    if (hook) {
      const r = hook(method, q, calls.length);
      if (r) return r;
    }
    if (method === 'get_funding_rate_history') {
      const rows = [];
      const s = Number(q.start_timestamp);
      const e = Number(q.end_timestamp);
      for (let t = Math.floor(s / 3600000 + 1) * 3600000; t <= e; t += 3600000) {
        rows.push({ timestamp: t, index_price: 100, interest_8h: 0.0001, interest_1h: 0.00001, prev_index_price: 99 });
      }
      return okResponse(rows.slice(-744));
    }
    const s = Number(q.start_timestamp);
    const e = Number(q.end_timestamp);
    const step = Number(q.resolution) * MIN;
    let ticks = [];
    for (let t = Math.ceil(s / step) * step; t <= e; t += step) if (!skip(t)) ticks.push(t);
    ticks = ticks.slice(-(MAX_CANDLES_PER_CALL + 1));
    ticks = [...ticks, ...extra(s, e, step)];
    if (!ticks.length) return okResponse({ status: 'no_data', ticks: [] });
    return okResponse({
      status: 'ok',
      ticks,
      open: ticks.map((t) => t / 1000),
      high: ticks.map((t) => t / 1000 + 1),
      low: ticks.map((t) => t / 1000 - 1),
      close: ticks.map((t) => t / 1000 + 0.5),
      volume: ticks.map(() => 10),
      cost: ticks.map(() => 1),
    });
  });
  return { fetchImpl, calls };
}

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deribit-test-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const opts = (over = {}) => ({
  instrument: 'BTC-PERPETUAL',
  resolution: '1',
  from: T0,
  to: T0 + 24 * 60 * MIN,
  out: path.join(tmp, 'BTC-PERPETUAL', '1'),
  delayMs: 0,
  maxRetries: 3,
  funding: false,
  ...over,
});
const deps = (fake, extra = {}) => ({
  fetchImpl: fake.fetchImpl,
  sleep: jest.fn(async () => {}),
  log: () => {},
  ...extra,
});
const readCsv = (p) => fs.readFileSync(p, 'utf8').trim().split('\n');
const manifestOf = (o) => JSON.parse(fs.readFileSync(path.join(o.out, 'manifest.json'), 'utf8'));
const chartCalls = (fake) => fake.calls.filter((c) => c.method === 'get_tradingview_chart_data');

describe('fetch-deribit-history', () => {
  test('stitches pages across the 5,000-candle limit', async () => {
    const fake = makeFake();
    const o = opts({ to: T0 + 4 * 24 * 60 * MIN }); // 5,760 minutes
    await run(o, deps(fake));

    const calls = chartCalls(fake);
    expect(calls).toHaveLength(2);
    expect(Number(calls[0].end_timestamp) - Number(calls[0].start_timestamp)).toBe(4999 * MIN);
    expect(Number(calls[1].start_timestamp)).toBe(T0 + 5000 * MIN);

    const lines = readCsv(path.join(o.out, '2024-01.csv'));
    expect(lines[0]).toBe('time_ms,open,high,low,close,volume');
    expect(lines).toHaveLength(5761);
    const ts = lines.slice(1).map((l) => Number(l.split(',')[0]));
    expect(ts[0]).toBe(T0);
    expect(ts[ts.length - 1]).toBe(T0 + 5759 * MIN);
    ts.forEach((t, i) => i && expect(t - ts[i - 1]).toBe(MIN));
    expect(manifestOf(o).files['2024-01.csv']).toMatchObject({ rows: 5760, gaps: 0 });
  });

  test('deduplicates rows repeated at page boundaries and splits by calendar month', async () => {
    // Every response also repeats the candle just before its window and one past it.
    const fake = makeFake({ extra: (s, e, step) => [s - step, e + step, e] });
    const o = opts({ from: Date.UTC(2024, 0, 31, 23, 0), to: Date.UTC(2024, 1, 1, 1, 0) });
    await run(o, deps(fake));

    const jan = readCsv(path.join(o.out, '2024-01.csv')).slice(1).map((l) => Number(l.split(',')[0]));
    const feb = readCsv(path.join(o.out, '2024-02.csv')).slice(1).map((l) => Number(l.split(',')[0]));
    expect(jan).toHaveLength(60);
    expect(feb).toHaveLength(60);
    expect(new Set(jan).size).toBe(60);
    expect(jan[jan.length - 1]).toBe(Date.UTC(2024, 1, 1) - MIN);
    expect(feb[0]).toBe(Date.UTC(2024, 1, 1));
  });

  test('skips complete months in the manifest', async () => {
    const fake = makeFake();
    const o = opts();
    await run(o, deps(fake));
    expect(chartCalls(fake)).toHaveLength(1);
    const before = manifestOf(o);

    const again = makeFake();
    const res = await run(o, deps(again));
    expect(again.calls).toHaveLength(0);
    expect(res.months[0]).toMatchObject({ skipped: true, rows: 1440 });
    expect(manifestOf(o).files).toEqual(before.files);

    // A tampered file no longer matches its sha256, so it is fetched again.
    fs.appendFileSync(path.join(o.out, '2024-01.csv'), 'junk\n');
    const third = makeFake();
    await run(o, deps(third));
    expect(chartCalls(third).length).toBeGreaterThan(0);
    expect(readCsv(path.join(o.out, '2024-01.csv'))).toHaveLength(1441);
  });

  test('resumes a partial month from its last timestamp', async () => {
    const o = opts({ to: T0 + 4 * 24 * 60 * MIN });
    fs.mkdirSync(o.out, { recursive: true });
    const partial = [];
    for (let i = 0; i < 100; i++) {
      const t = T0 + i * MIN;
      partial.push([t, t / 1000, t / 1000 + 1, t / 1000 - 1, t / 1000 + 0.5, 10].join(','));
    }
    // The last line is torn, as after a crash mid-append.
    fs.writeFileSync(
      path.join(o.out, `2024-01.${T0}.csv.part`),
      ['time_ms,open,high,low,close,volume', ...partial].join('\n') + `\n${T0 + 100 * MIN},12`
    );

    const fake = makeFake();
    await run(o, deps(fake));
    const calls = chartCalls(fake);
    expect(Number(calls[0].start_timestamp)).toBe(T0 + 100 * MIN);
    const lines = readCsv(path.join(o.out, '2024-01.csv'));
    expect(lines).toHaveLength(5761);
    expect(manifestOf(o).files['2024-01.csv']).toMatchObject({ rows: 5760, gaps: 0 });
    expect(fs.readdirSync(o.out).filter((f) => f.endsWith('.part'))).toEqual([]);
  });

  test('writes a month atomically: no final file or manifest entry until it is complete', async () => {
    const o = opts({ to: T0 + 4 * 24 * 60 * MIN });
    const failing = makeFake({ hook: (m, q, n) => (n === 2 ? statusResponse(400) : null) });
    await expect(run(o, deps(failing))).rejects.toThrow(/HTTP 400/);

    expect(fs.existsSync(path.join(o.out, '2024-01.csv'))).toBe(false);
    const part = path.join(o.out, `2024-01.${T0}.csv.part`);
    expect(readCsv(part)).toHaveLength(5001); // first page is safe on disk
    expect(fs.existsSync(path.join(o.out, 'manifest.json'))).toBe(false);

    const fake = makeFake();
    await run(o, deps(fake));
    expect(Number(chartCalls(fake)[0].start_timestamp)).toBe(T0 + 5000 * MIN); // resumed, not restarted
    expect(fs.existsSync(part)).toBe(false);
    const csv = fs.readFileSync(path.join(o.out, '2024-01.csv'));
    expect(manifestOf(o).files['2024-01.csv'].sha256).toBe(crypto.createHash('sha256').update(csv).digest('hex'));
    expect(fs.readdirSync(o.out).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  test('counts gaps (missing minutes) and does not fill them', async () => {
    const missing = new Set([5, 6, 7, 500, 1439].map((i) => T0 + i * MIN));
    const fake = makeFake({ skip: (t) => missing.has(t) });
    const o = opts();
    await run(o, deps(fake));
    const lines = readCsv(path.join(o.out, '2024-01.csv'));
    expect(lines).toHaveLength(1 + 1440 - 5);
    expect(manifestOf(o).files['2024-01.csv']).toMatchObject({ rows: 1435, expected: 1440, gaps: 5 });
    expect(manifestOf(o).summary).toMatchObject({ rows: 1435, gaps: 5 });
  });

  test('retries on 429 with backoff and honours Retry-After', async () => {
    const fake = makeFake({
      hook: (m, q, n) => (n <= 2 ? statusResponse(n === 1 ? 429 : 503, n === 1 ? 4 : 0) : null),
    });
    const d = deps(fake);
    const o = opts();
    await run(o, d);
    expect(fake.calls).toHaveLength(3);
    expect(d.sleep).toHaveBeenCalledWith(4000); // Retry-After wins over the 1,000 ms base
    expect(d.sleep).toHaveBeenCalledWith(2000); // second retry doubles the base
    expect(readCsv(path.join(o.out, '2024-01.csv'))).toHaveLength(1441);
  });

  test('gives up after the max-retry cap', async () => {
    const fake = makeFake({ hook: () => statusResponse(429) });
    const o = opts({ maxRetries: 2 });
    await expect(run(o, deps(fake))).rejects.toThrow(/failed after 2 retries: HTTP 429/);
    expect(fake.calls).toHaveLength(3);
  });

  test('fetches funding history in windows into funding.csv', async () => {
    const fake = makeFake();
    const o = opts({ funding: true, to: T0 + 70 * 24 * 3600000 }); // 70 days
    await run(o, deps(fake));
    const fundingCalls = fake.calls.filter((c) => c.method === 'get_funding_rate_history');
    expect(fundingCalls).toHaveLength(3); // 30-day windows
    const lines = readCsv(path.join(tmp, 'BTC-PERPETUAL', 'funding.csv'));
    expect(lines[0]).toBe('time_ms,interest_8h,interest_1h,index_price,prev_index_price');
    expect(lines).toHaveLength(1 + 70 * 24);
    expect(Number(lines[1].split(',')[0])).toBe(T0); // row exactly at --from is kept
    expect(manifestOf(o).funding.rows).toBe(70 * 24);
  });

  test('parseArgs applies defaults and validates input', () => {
    const now = Date.UTC(2025, 0, 1);
    const a = parseArgs([], now);
    expect(a).toMatchObject({
      instrument: 'BTC-PERPETUAL',
      resolution: '1',
      from: Date.UTC(2018, 7, 14),
      to: now,
      delayMs: 250,
    });
    expect(a.out).toBe(path.join('data', 'deribit', 'BTC-PERPETUAL', '1'));
    expect(parseArgs(['--from=2024-01-01', '--to', '2024-01-02', '--resolution', '1D'], now).resolution).toBe('1D');
    expect(() => parseArgs(['--resolution', '7'], now)).toThrow(/resolution/);
    expect(() => parseArgs(['--from', 'nope'], now)).toThrow(/--from/);
    expect(() => parseArgs(['--bogus', '1'], now)).toThrow(/Unknown option/);
  });
});
