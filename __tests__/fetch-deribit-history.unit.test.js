/*
 * Unit tests for scripts/data/fetch-deribit-history.js. All network access is mocked.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {
  run,
  runAll,
  parseArgs,
  parseTime,
  MAX_CANDLES_PER_CALL,
} = require('../scripts/data/fetch-deribit-history');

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
function makeFake({ skip = () => false, extra = () => [], hook, created = T0, dataStart = 0, unknown = false } = {}) {
  const calls = [];
  const instrumentCalls = [];
  const fetchImpl = jest.fn(async (url) => {
    const u = new URL(url);
    const q = Object.fromEntries(u.searchParams);
    const method = u.pathname.split('/').pop();
    if (method === 'get_instrument') {
      // Kept apart from `calls` so the per-test call counts stay about candles and funding.
      instrumentCalls.push(q);
      if (unknown) {
        const error = { code: 13020, message: 'instrument_not_found' };
        return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ error }) };
      }
      return okResponse({
        instrument_name: q.instrument_name,
        kind: 'future',
        instrument_type: q.instrument_name.startsWith('SOL_') ? 'linear' : 'reversed',
        tick_size: 0.05,
        contract_size: 1,
        base_currency: 'ETH',
        quote_currency: 'USD',
        settlement_currency: 'ETH',
        maker_commission: 0.00015,
        taker_commission: 0.00035,
        creation_timestamp: created + 5 * 3600000 + 123,
      });
    }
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
    const step = (q.resolution === '1D' ? 1440 : Number(q.resolution)) * MIN;
    let ticks = [];
    for (let t = Math.ceil(s / step) * step; t <= e; t += step) if (t >= dataStart && !skip(t)) ticks.push(t);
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
  return { fetchImpl, calls, instrumentCalls };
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
    const fundingFile = path.join(tmp, 'BTC-PERPETUAL', 'funding.manifest.json');
    const fundingManifest = JSON.parse(fs.readFileSync(fundingFile, 'utf8'));
    expect(fundingManifest.rows).toBe(70 * 24);
    expect(manifestOf(o).funding).toBeUndefined();
  });

  test('parseArgs applies defaults and validates input', () => {
    const now = Date.UTC(2025, 0, 1);
    const a = parseArgs([], now);
    expect(a).toMatchObject({
      instrument: 'BTC-PERPETUAL',
      resolution: '1',
      from: null, // resolved per instrument from get_instrument
      instruments: ['BTC-PERPETUAL'],
      to: now,
      delayMs: 250,
    });
    expect(a.out).toBe(path.join('data', 'deribit', 'BTC-PERPETUAL', '1'));
    expect(parseArgs(['--from=2024-01-01', '--to', '2024-01-02', '--resolution', '1D'], now).resolution).toBe('1D');
    expect(() => parseArgs(['--resolution', '7'], now)).toThrow(/resolution/);
    expect(() => parseArgs(['--from', 'nope'], now)).toThrow(/--from/);
    expect(() => parseArgs(['--bogus', '1'], now)).toThrow(/Unknown option/);
  });

  describe('parseTime', () => {
    test('accepts ISO dates, 13-digit milliseconds and 10-digit seconds', () => {
      expect(parseTime('2024-01-01', '--from')).toBe(T0);
      expect(parseTime('2024-01-01T00:00:00Z', '--from')).toBe(T0);
      expect(parseTime('2024-01-01T00:00', '--from')).toBe(T0); // no zone means UTC
      expect(parseTime('2024-01-01T02:00:00+02:00', '--from')).toBe(T0);
      expect(parseTime('1704067200000', '--from')).toBe(T0);
      expect(parseTime('1704067200', '--from')).toBe(T0); // seconds, not 1970 milliseconds
    });

    test.each([
      '17040672',
      '17040672001',
      '170406720000',
      '17040672000000',
      '2024',
      '2024-02-31',
      '2024-13-01',
      '1704067200.5',
      '',
      'nope',
      '-1704067200',
    ])('rejects ambiguous or invalid %p', (value) => {
      expect(() => parseTime(value, '--from')).toThrow(/Invalid --from/);
    });
  });

  describe('instrument names', () => {
    const bad = ['../evil', '..', 'btc-perpetual', 'BTC/PERPETUAL', 'BTC PERPETUAL', '', '-BTC', 'BTC.PERPETUAL'];
    test.each([...bad, 'A'.repeat(65)])('parseArgs refuses %p', (name) => {
      expect(() => parseArgs(['--instrument', name])).toThrow(/Invalid instrument name/);
    });

    test('accepts real Deribit names', () => {
      for (const name of ['BTC-PERPETUAL', 'ETH-PERPETUAL', 'SOL_USDC-PERPETUAL', 'BTC-27DEC24-60000-C']) {
        expect(parseArgs(['--instrument', name]).instrument).toBe(name);
      }
    });

    test('run refuses a bad name before any network or file access', async () => {
      const fake = makeFake();
      const o = opts({ instrument: '../../escape', out: path.join(tmp, 'x', 'y') });
      await expect(run(o, deps(fake))).rejects.toThrow(/Invalid instrument name/);
      expect(fake.fetchImpl).not.toHaveBeenCalled();
      expect(fs.readdirSync(tmp)).toEqual([]);
    });

    test('an instrument unknown to Deribit stops the run without writing candles', async () => {
      const fake = makeFake({ unknown: true });
      const o = opts({ instrument: 'FOO-PERPETUAL', out: path.join(tmp, 'FOO-PERPETUAL', '1') });
      await expect(run(o, deps(fake))).rejects.toThrow(/13020/);
      expect(fake.calls).toHaveLength(0);
      expect(fs.existsSync(path.join(tmp, 'FOO-PERPETUAL'))).toBe(false);
    });

    test('--instruments parses, de-duplicates and rejects bad combinations', () => {
      const a = parseArgs(['--instruments', 'BTC-PERPETUAL,ETH-PERPETUAL,BTC-PERPETUAL']);
      expect(a.instruments).toEqual(['BTC-PERPETUAL', 'ETH-PERPETUAL']);
      expect(() => parseArgs(['--instruments', 'BTC-PERPETUAL,../x'])).toThrow(/Invalid instrument name/);
      expect(() => parseArgs(['--instruments', 'BTC-PERPETUAL,'])).toThrow(/Invalid instrument name/);
      expect(() => parseArgs(['--instruments', 'A-B,C-D', '--out', 'x'])).toThrow(/--out/);
      expect(() => parseArgs(['--instruments', 'A-B', '--instrument', 'C-D'])).toThrow(/not both/);
    });
  });

  describe('instrument file and default start', () => {
    test('writes instrument.json from get_instrument', async () => {
      const fake = makeFake();
      const o = opts({ instrument: 'ETH-PERPETUAL', out: path.join(tmp, 'ETH-PERPETUAL', '1') });
      await run(o, deps(fake));
      expect(fake.instrumentCalls).toEqual([{ instrument_name: 'ETH-PERPETUAL' }]);
      const info = JSON.parse(fs.readFileSync(path.join(tmp, 'ETH-PERPETUAL', 'instrument.json'), 'utf8'));
      expect(info).toMatchObject({
        instrument_name: 'ETH-PERPETUAL',
        kind: 'future',
        instrument_type: 'reversed',
        inverse: true,
        tick_size: 0.05,
        contract_size: 1,
        settlement_currency: 'ETH',
        maker_commission: 0.00015,
        taker_commission: 0.00035,
        creation_timestamp: T0 + 5 * 3600000 + 123,
        creation_date: '2024-01-01',
      });
    });

    test('a linear instrument is recorded as not inverse', async () => {
      const fake = makeFake();
      const o = opts({ instrument: 'SOL_USDC-PERPETUAL', out: path.join(tmp, 'SOL_USDC-PERPETUAL', '1') });
      await run(o, deps(fake));
      const info = JSON.parse(fs.readFileSync(path.join(tmp, 'SOL_USDC-PERPETUAL', 'instrument.json'), 'utf8'));
      expect(info).toMatchObject({ instrument_type: 'linear', inverse: false });
    });

    test('default --from is the creation day at UTC midnight', async () => {
      const fake = makeFake({ created: T0 });
      const o = opts({ from: null, to: T0 + 2 * 24 * 60 * MIN });
      const res = await run(o, deps(fake));
      expect(res.from).toBe(T0);
      expect(res.firstBar).toBe(T0);
      expect(manifestOf(o).first_bar_ms).toBe(T0);
      expect(readCsv(path.join(o.out, '2024-01.csv'))).toHaveLength(1 + 2 * 1440);
    });

    test('advances past no_data to the first day with data and records the first bar', async () => {
      const start = T0 + 3 * 24 * 60 * MIN + 7 * 60 * MIN; // data starts 3 days after creation, at 07:00
      const fake = makeFake({ created: T0, dataStart: start });
      const o = opts({ from: null, to: T0 + 5 * 24 * 60 * MIN });
      const res = await run(o, deps(fake));
      expect(res.from).toBe(T0 + 4 * 24 * 60 * MIN); // first daily bar at or after the data start
      expect(res.firstBar).toBe(T0 + 4 * 24 * 60 * MIN);
      expect(manifestOf(o).first_bar_ms).toBe(res.firstBar);
      expect(chartCalls(fake)[0].resolution).toBe('1D');
    });

    test('an explicit --from is used as given and skips the probe', async () => {
      const fake = makeFake({ created: T0 - 30 * 24 * 60 * MIN });
      const o = opts();
      await run(o, deps(fake));
      expect(chartCalls(fake).every((c) => c.resolution === '1')).toBe(true);
    });

    test('fails clearly when the instrument has no data in range', async () => {
      const fake = makeFake({ created: T0, dataStart: T0 + 400 * 24 * 60 * MIN });
      const o = opts({ from: null, to: T0 + 5 * 24 * 60 * MIN });
      await expect(run(o, deps(fake))).rejects.toThrow(/No candle data/);
    });

    test('runAll fetches each instrument in sequence into its own folder', async () => {
      const fake = makeFake({ created: T0 });
      const cwd = process.cwd();
      process.chdir(tmp);
      try {
        const base = opts({ funding: false, from: T0, to: T0 + 60 * MIN });
        const res = await runAll({ ...base, instruments: ['BTC-PERPETUAL', 'ETH-PERPETUAL'] }, deps(fake));
        expect(res.map((r) => r.instrument.instrument_name)).toEqual(['BTC-PERPETUAL', 'ETH-PERPETUAL']);
      } finally {
        process.chdir(cwd);
      }
      expect(fake.instrumentCalls.map((c) => c.instrument_name)).toEqual(['BTC-PERPETUAL', 'ETH-PERPETUAL']);
      for (const name of ['BTC-PERPETUAL', 'ETH-PERPETUAL']) {
        const dir = path.join(tmp, 'data', 'deribit', name);
        expect(fs.existsSync(path.join(dir, 'instrument.json'))).toBe(true);
        expect(readCsv(path.join(dir, '1', '2024-01.csv'))).toHaveLength(61);
      }
    });
  });

  describe('funding is independent of resolution', () => {
    const DAYS = 24 * 3600000;
    const fundingPath = () => path.join(tmp, 'BTC-PERPETUAL', 'funding.csv');
    const fundingManifest = () =>
      JSON.parse(fs.readFileSync(path.join(tmp, 'BTC-PERPETUAL', 'funding.manifest.json'), 'utf8'));
    const fundingCalls = (fake) => fake.calls.filter((c) => c.method === 'get_funding_rate_history');
    const at60 = (over) =>
      opts({ funding: true, resolution: '60', out: path.join(tmp, 'BTC-PERPETUAL', '60'), ...over });

    test('fetching a second resolution does not truncate or rewrite funding', async () => {
      await run(opts({ funding: true, to: T0 + 10 * DAYS }), deps(makeFake()));
      const before = fs.readFileSync(fundingPath(), 'utf8');
      expect(before.trim().split('\n')).toHaveLength(1 + 10 * 24);

      // A shorter range at another resolution, with its own (empty) candle manifest.
      const fake = makeFake();
      await run(at60({ to: T0 + 3 * DAYS }), deps(fake));
      expect(fs.readFileSync(fundingPath(), 'utf8')).toBe(before);
      expect(fundingCalls(fake)).toHaveLength(0);
      expect(fundingManifest()).toMatchObject({ rows: 10 * 24, from_ms: T0, to_ms: T0 + 10 * DAYS });
      expect(fs.existsSync(path.join(tmp, 'BTC-PERPETUAL', '60', 'manifest.json'))).toBe(true);
    });

    test('a wider request extends forward and backward and never loses rows', async () => {
      await run(opts({ funding: true, from: T0 + 5 * DAYS, to: T0 + 8 * DAYS }), deps(makeFake()));
      const fake = makeFake();
      await run(at60({ from: T0, to: T0 + 12 * DAYS }), deps(fake));
      const lines = readCsv(fundingPath());
      expect(lines).toHaveLength(1 + 12 * 24);
      lines.slice(1).forEach((l, i) => expect(Number(l.split(',')[0])).toBe(T0 + i * 3600000));
      expect(fundingManifest()).toMatchObject({ rows: 12 * 24, from_ms: T0, to_ms: T0 + 12 * DAYS });
      expect(fundingCalls(fake)).toHaveLength(2); // 5 days before, 4 days after
    });

    test('resumes after an interruption from what is already on disk', async () => {
      const o = opts({ funding: true, to: T0 + 70 * DAYS });
      let fundingSeen = 0;
      const failing = makeFake({
        hook: (m) => (m === 'get_funding_rate_history' && ++fundingSeen === 2 ? statusResponse(400) : null),
      });
      await expect(run(o, deps(failing))).rejects.toThrow(/HTTP 400/);
      const partial = fundingManifest();
      expect(partial.to_ms).toBeLessThan(T0 + 70 * DAYS);
      expect(partial.rows).toBeGreaterThan(0);

      const fake = makeFake();
      await run(o, deps(fake));
      expect(Number(fundingCalls(fake)[0].start_timestamp)).toBe(partial.to_ms - 1); // continued, not restarted
      expect(readCsv(fundingPath())).toHaveLength(1 + 70 * 24);
      const sha = crypto.createHash('sha256').update(fs.readFileSync(fundingPath())).digest('hex');
      expect(fundingManifest().sha256).toBe(sha);
    });

    test('drops funding rows with non-numeric fields instead of writing them', async () => {
      const good = (t) => ({ timestamp: t, interest_8h: 1, interest_1h: 2, index_price: 3, prev_index_price: 4 });
      const hostile = [
        { ...good(T0 + 3600000), interest_8h: '1,2\n3' },
        { timestamp: T0 + 7200000, interest_8h: 1, interest_1h: 2, index_price: 3 }, // missing field
        { ...good(String(T0 + 10800000)) }, // numeric-string timestamp
        { ...good(T0 + 14400000), index_price: null },
        null,
        good(T0),
      ];
      const hook = (m) => (m === 'get_funding_rate_history' ? okResponse(hostile) : null);
      await run(opts({ funding: true, to: T0 + DAYS }), deps(makeFake({ hook })));
      const lines = readCsv(fundingPath());
      expect(lines).toEqual(['time_ms,interest_8h,interest_1h,index_price,prev_index_price', `${T0},1,2,3,4`]);
    });

    test('a tampered funding file is fetched again', async () => {
      const o = opts({ funding: true, to: T0 + 2 * DAYS });
      await run(o, deps(makeFake()));
      fs.appendFileSync(fundingPath(), 'junk\n');
      await run(o, deps(makeFake()));
      expect(readCsv(fundingPath())).toHaveLength(1 + 2 * 24);
    });
  });
});
