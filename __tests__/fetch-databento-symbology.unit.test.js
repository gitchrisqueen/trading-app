/*
 * Unit tests for the symbology step of scripts/data/fetch-databento-futures.js (issue #484): --symbology-only and the
 * cross-check inside --convert-only. All HTTP is mocked; synthetic ids; no network, no real key.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const fetchScript = require('../scripts/data/fetch-databento-futures');

const KEY = 'db-FAKEKEY0123456789abcdefghijklmn';
const NOW = Date.UTC(2026, 11, 8, 12);
const px = (x) => String(Math.round(x * 1e9));
const exp = (y, m, d) => String(Date.UTC(y, m, d) * 1000000);
const T0 = BigInt(Date.UTC(2025, 10, 28, 14, 30)) * 1000000n;
const noSleep = async () => {};
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const PREFIX = 'glbx-mdp3-20251127-20251201';
const DIR = 'https://hist.databento.com/v0/batch/download/KEY1/GLBX-TEST-1';
const DATA = 'ohlcv-1m-2025-11-27-2025-12-01.csv';
const SYMB_NAME = 'ohlcv-1m-2025-11-27-2025-12-01.symbology.json';

const DEFINITION = [
  'ts_recv,raw_symbol,instrument_id,asset,instrument_class,expiration,min_price_increment,unit_of_measure_qty,' +
    'unit_of_measure,currency',
  `0,ESZ5,10,ES,F,${exp(2025, 11, 19)},${px(0.25)},${px(50)},USD,USD`,
  `0,ESZ5-ESH6,11,ES,S,${exp(2025, 11, 19)},${px(0.01)},0,USD,USD`,
].join('\n');
const STATISTICS = `ts_ref,instrument_id,stat_type,price,stat_flags\n${T0},10,3,${px(100)},3`;
const BARS = `ts_event,instrument_id,open,high,low,close,volume\n${T0},10,${px(1)},${px(2)},${px(1)},${px(2)},5\n` +
  `${T0},11,${px(1)},${px(1)},${px(1)},${px(1)},1`;

const symbology = (raw = 'ESZ5') => JSON.stringify({
  stype_in: 'raw_symbol', stype_out: 'instrument_id', partial: [], not_found: [], message: 'OK', status: 0,
  result: { [raw]: [{ d0: '2025-11-01', d1: '2025-12-20', s: '10' }] },
});
const entry = (filename, body) => ({
  filename, size: Buffer.byteLength(body), hash: `sha256:${sha(body)}`, urls: { https: `${DIR}/${filename}` },
});

/** Mock Databento: the batch endpoints only. Any other call fails the test. `calls` collects the endpoint names. */
function mock(calls, cfg = {}) {
  const text = cfg.symbology === undefined ? symbology() : cfg.symbology;
  const files = cfg.files || [
    entry(`${PREFIX}.ohlcv-1m.csv`, BARS), entry(`${PREFIX}.symbology.json`, text),
    entry(`${PREFIX}.symbology.csv`, 'a,b\n'),
  ];
  return jest.fn(async (url, init) => {
    const parsed = new URL(url);
    const name = parsed.pathname.split('/').pop();
    calls.push(name);
    const json = (v) => ({ ok: true, status: 200, json: async () => v });
    if (name === 'batch.list_jobs') return json([{ id: 'GLBX-TEST-1', state: cfg.state || 'done' }]);
    if (name === 'batch.list_files') return json(files);
    if (parsed.pathname.startsWith('/v0/batch/download/')) {
      const body = cfg.served === undefined ? text : cfg.served;
      return { ok: true, status: 200, body: Readable.from([Buffer.from(body)]) };
    }
    throw new Error(`unexpected call ${name} ${init && init.method}`);
  });
}
const clientFor = (fetchImpl) => fetchScript.createClient({ apiKey: KEY, fetchImpl, sleep: noSleep });
const deps = (client, dataRoot, extra = {}) => ({ client, apiKey: KEY, now: NOW, dataRoot, sleep: noSleep, ...extra });
const only = (out) => ({ from: '2025-11-27', to: '2025-12-01', roots: 'ES', out, symbologyOnly: true });
const convertOnly = (out) => ({ from: '2025-11-27', to: '2025-12-01', roots: 'ES', out, convertOnly: true });

/** A finished fetch on disk: the three raw files, jobs.json and fetch.json. */
function fetched() {
  const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'symb-fetch-test-'));
  const out = path.join(dataRoot, 'cme');
  const rawDir = `${out}.raw`;
  fs.mkdirSync(path.join(rawDir, 'ES'), { recursive: true });
  fs.writeFileSync(path.join(rawDir, 'ES', 'definition-2025-11-27-2025-12-01.csv'), DEFINITION);
  fs.writeFileSync(path.join(rawDir, 'ES', 'statistics-2025-11-27-2025-12-01.csv'), STATISTICS);
  fs.writeFileSync(path.join(rawDir, 'ES', DATA), BARS);
  const jobs = { [`ES/${DATA}`]: { id: 'GLBX-TEST-1', cost_usd: 1 } };
  fs.writeFileSync(path.join(rawDir, 'jobs.json'), JSON.stringify({ jobs }));
  fs.writeFileSync(path.join(rawDir, 'fetch.json'), JSON.stringify({ total_cost_usd: 1, requests: [] }));
  return { dataRoot, out, rawDir };
}

describe('--symbology-only', () => {
  test('downloads the file next to the data, checks it, submits and prices nothing', async () => {
    const { dataRoot, out, rawDir } = fetched();
    const calls = [];
    const lines = [];
    const log = (l) => lines.push(l);
    const result = await fetchScript.run(only(out), deps(clientFor(mock(calls)), dataRoot, { log }));
    expect(calls).toEqual(['batch.list_jobs', 'batch.list_files', `${PREFIX}.symbology.json`]);
    expect(fs.readFileSync(path.join(rawDir, 'ES', SYMB_NAME), 'utf8')).toBe(symbology());
    expect(result.symbology).toEqual([expect.objectContaining({ key: `ES/${DATA}`, sha256: sha(symbology()) })]);
    expect(lines.some((l) => /sha256 checked \(no new spend: the ledger is not touched\)/.test(l))).toBe(true);
    expect(fs.existsSync(path.join(rawDir, 'spend.json'))).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  test('a file already saved is kept and not requested again', async () => {
    const { dataRoot, out, rawDir } = fetched();
    fs.writeFileSync(path.join(rawDir, 'ES', SYMB_NAME), symbology());
    const calls = [];
    const result = await fetchScript.run(only(out), deps(clientFor(mock(calls)), dataRoot));
    expect(calls).toEqual([]);
    expect(result.symbology[0]).toMatchObject({ kept: true, sha256: sha(symbology()) });
  });

  test('a body that does not match the listed hash is retried, then refused, and no file is kept', async () => {
    const { dataRoot, out, rawDir } = fetched();
    await expect(fetchScript.run(only(out), deps(clientFor(mock([], { served: '{"result":{"x":1}}' })), dataRoot)))
      .rejects.toThrow(/after 3 attempts/);
    expect(fs.readdirSync(path.join(rawDir, 'ES')).filter((n) => n.includes('symbology'))).toEqual([]);
  });

  test.each([
    ['an expired job', { state: 'expired' }, /expired.*nothing submitted, nothing billed/],
    ['a job that is not done', { state: 'processing' }, /is processing, not done/],
    ['no symbology file in the listing', { files: [entry(`${PREFIX}.ohlcv-1m.csv`, BARS)] },
      /lists 0 files ending .symbology.json/],
    ['two symbology files', { files: [entry('a.symbology.json', '{}'), entry('b.symbology.json', '{}')] },
      /lists 2 files ending .symbology.json/],
    ['a symbology file of another prefix', {
      files: [entry(`${PREFIX}.ohlcv-1m.csv`, BARS), entry('glbx-mdp3-20200101-20200201.symbology.json', '{}')],
    }, /does not share a prefix/],
    ['a listing with no sha256', { files: [{ ...entry(`${PREFIX}.symbology.json`, '{}'), hash: undefined }] },
      /no usable sha256/],
  ])('%s stops with a clear message and no download', async (name, cfg, pattern) => {
    const { dataRoot, out } = fetched();
    const calls = [];
    await expect(fetchScript.run(only(out), deps(clientFor(mock(calls, cfg)), dataRoot))).rejects.toThrow(pattern);
    expect(calls.some((c) => c.endsWith('.symbology.json'))).toBe(false);
  });

  test('a job missing from the list stops the run', async () => {
    const { dataRoot, out } = fetched();
    const client = { listJobs: async () => [{ id: 'other', state: 'done' }] };
    await expect(fetchScript.run(only(out), deps(client, dataRoot))).rejects.toThrow(/not in the job list/);
  });

  test('no jobs.json, or a request with no saved job, stops before any request', async () => {
    const { dataRoot, out, rawDir } = fetched();
    const calls = [];
    fs.writeFileSync(path.join(rawDir, 'jobs.json'), JSON.stringify({ jobs: {} }));
    await expect(fetchScript.run(only(out), deps(clientFor(mock(calls)), dataRoot)))
      .rejects.toThrow(`no saved batch job for ES/${DATA}`);
    fs.rmSync(path.join(rawDir, 'jobs.json'));
    await expect(fetchScript.run(only(out), deps(clientFor(mock(calls)), dataRoot)))
      .rejects.toThrow(/jobs.json not found/);
    expect(calls).toEqual([]);
  });

  test('does not mix with the other modes and needs no --max-cost-usd', () => {
    const args = { from: '2025-11-27', to: '2025-12-01', symbologyOnly: true };
    expect(fetchScript.resolveOptions(args, NOW).symbologyOnly).toBe(true);
    for (const flag of ['priceOnly', 'convertOnly', 'resume', 'noBatch']) {
      expect(() => fetchScript.resolveOptions({ ...args, [flag]: true }, NOW))
        .toThrow(/--symbology-only and .* cannot be used together/);
    }
    expect(fetchScript.parseArgs(['--symbology-only']).symbologyOnly).toBe(true);
  });
});

describe('the cross-check in --convert-only', () => {
  test('checks every outright bar and records the file hash and the count in the manifest', async () => {
    const { dataRoot, out, rawDir } = fetched();
    fs.writeFileSync(path.join(rawDir, 'ES', SYMB_NAME), symbology());
    const lines = [];
    const { manifest } = await fetchScript.run(convertOnly(out), { dataRoot, now: NOW, log: (l) => lines.push(l) });
    expect(manifest.symbology_cross_check).toMatchObject({
      status: 'passed', outright_bars_checked: 1, files: { [`ES/${SYMB_NAME}`]: sha(symbology()) },
      file_status: { [`ES/${SYMB_NAME}`]: { status: 0, partial: 0, not_found: 0 } },
    });
    expect(lines.some((l) => l.includes('cross-checking ohlcv-1m bars against 1 symbology files'))).toBe(true);
  });

  test('a partially resolved parent file (status 1) is accepted and its counts reach the manifest', async () => {
    const { dataRoot, out, rawDir } = fetched();
    const partly = JSON.stringify({
      ...JSON.parse(symbology()), stype_in: 'parent', status: 1, message: 'Partially resolved', partial: ['ESZ5'],
    });
    fs.writeFileSync(path.join(rawDir, 'ES', SYMB_NAME), partly);
    const { manifest } = await fetchScript.run(convertOnly(out), { dataRoot, now: NOW });
    expect(manifest.symbology_cross_check).toMatchObject({
      status: 'passed', outright_bars_checked: 1,
      file_status: { [`ES/${SYMB_NAME}`]: { status: 1, partial: 1, not_found: 0 } },
    });
  });

  test('status 1 with a partial symbol missing from result stops the conversion', async () => {
    const { dataRoot, out, rawDir } = fetched();
    const partly = JSON.stringify({
      ...JSON.parse(symbology()), status: 1, message: 'Partially resolved', partial: ['ESH6'],
    });
    fs.writeFileSync(path.join(rawDir, 'ES', SYMB_NAME), partly);
    await expect(fetchScript.run(convertOnly(out), { dataRoot, now: NOW }))
      .rejects.toThrow(`ES/${SYMB_NAME}: partial symbol "ESH6" has no entry in result`);
  });

  test('a disagreement refuses the conversion, naming the id, the day and both symbols', async () => {
    const { dataRoot, out, rawDir } = fetched();
    fs.writeFileSync(path.join(rawDir, 'ES', SYMB_NAME), symbology('ESH6'));
    await expect(fetchScript.run(convertOnly(out), { dataRoot, now: NOW }))
      .rejects.toThrow('instrument id 10 on 2025-11-28: definitions say ESZ5, symbology says ESH6');
    expect(fs.existsSync(out)).toBe(false);
  });

  test('with no symbology file it converts and the manifest says the cross-check did not run', async () => {
    const { dataRoot, out } = fetched();
    const { manifest } = await fetchScript.run(convertOnly(out), { dataRoot, now: NOW });
    expect(manifest.symbology_cross_check).toEqual({ status: 'not-run' });
  });

  test('a symbology file that is not valid stops the conversion, naming the file', async () => {
    const { dataRoot, out, rawDir } = fetched();
    fs.writeFileSync(path.join(rawDir, 'ES', SYMB_NAME), '{"status":2}');
    await expect(fetchScript.run(convertOnly(out), { dataRoot, now: NOW }))
      .rejects.toThrow(`ES/${SYMB_NAME}: status is 2`);
  });

  test('one file of two present is refused rather than half checked', () => {
    const { rawDir } = fetched();
    const second = 'ohlcv-1m-2025-12-01-2025-12-02.csv';
    const requests = [{ root: 'ES', schema: 'ohlcv-1m', name: DATA }, { root: 'ES', schema: 'ohlcv-1m', name: second }];
    fs.writeFileSync(path.join(rawDir, 'ES', SYMB_NAME), symbology());
    expect(() => fetchScript.loadSymbologyFiles(requests, rawDir, () => {}))
      .toThrow(/ES.ohlcv-1m-2025-12-01-2025-12-02.symbology.json is missing/);
  });
});
