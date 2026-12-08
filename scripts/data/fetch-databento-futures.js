#!/usr/bin/env node
/*
 * CME futures fetcher (issue #423): Databento GLBX.MDP3 ohlcv-1m, definition and statistics for ES, NQ and GC, as CSV
 * (no DBN decoder needed), then the converter in src/backtest/futuresdata.js. See docs/cme-futures-data.md.
 *
 * It prices every request with metadata.get_cost first and downloads nothing when the total is over --max-cost-usd
 * (required, never above 199). The key is read from DATABENTO_API_KEY only, sent as the Basic-auth user name, and
 * removed from every error text. Output goes only under the repo's gitignored data/ folder.
 *
 * --max-cost-usd caps the whole spend ledger (<out>.raw/spend.json), not one run. --resume keeps every raw file that
 * already arrived and prices and downloads only the rest. Downloads use Node's https module, so the only limit on a
 * quiet server is DOWNLOAD_TIMEOUT_MS (Node's built-in fetch cuts a body that is idle for 300 s).
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const futures = require('../../src/backtest/futuresdata');
const { parseSymbology } = require('../../src/backtest/futuressymbology');

const BASE_URL = 'https://hist.databento.com/v0';
const DATASET = 'GLBX.MDP3';
const ROOTS = ['ES', 'NQ', 'GC'];
const DEFAULT_FROM = '2018-12-01';
const MAX_COST_CEILING_USD = 199;
const DATA_ROOT = path.resolve(__dirname, '..', '..', 'data');
const DAY_MS = 86400000;
const HOLDOUT_START_MS = Date.UTC(2025, 11, 1);

const HELP = `Usage: node scripts/data/fetch-databento-futures.js --to <YYYY-MM-DD> --max-cost-usd <n> [options]

  --to <date>            UTC, exclusive; required; not after today
  --from <date>          UTC, inclusive (default ${DEFAULT_FROM})
  --max-cost-usd <n>     required; cap on the spend ledger across all runs; at most ${MAX_COST_CEILING_USD}
  --roots <ES,NQ,GC>     product roots (default ${ROOTS.join(',')})
  --out <dir>            under data/ (default data/cme)
  --price-only           print the cost and stop
  --no-batch             stream ohlcv-1m with timeseries.get_range instead of a batch job (batch is the default for
                         ohlcv-1m: billed once at submit, its files can be downloaded again for 30 days)
  --resume               keep raw files that already arrived, delete leftover .part files, and price and download
                         only the missing requests (the spend ledger in <out>.raw/spend.json carries over)
  --symbology-only       download each saved batch job's .symbology.json beside its raw data file (needs the key and
                         jobs.json; submits nothing, bills nothing; give the same --from, --to and --roots as the
                         fetch); then --convert-only cross-checks every outright bar against them
  --convert-only         no key, no pricing, no download: rebuild <out> from a complete <out>.raw (after a failed
                         conversion; give the same --from, --to and --roots as the fetch)
  --help
The API key comes from the environment variable DATABENTO_API_KEY.
`;

function redactor(secrets) {
  const list = secrets.filter((s) => typeof s === 'string' && s.length > 0);
  list.push(...list.map((s) => Buffer.from(`${s}:`).toString('base64')));
  return (text) => list.reduce((t, s) => t.split(s).join('[redacted]'), String(text));
}

function parseDay(value, label) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid ${label}: ${value} (use YYYY-MM-DD)`);
  }
  return ms;
}

const dayString = (ms) => new Date(ms).toISOString().slice(0, 10);

function parseArgs(argv) {
  const o = { from: DEFAULT_FROM, roots: ROOTS, out: path.join(DATA_ROOT, 'cme') };
  const takes = new Set(['--to', '--from', '--max-cost-usd', '--roots', '--out']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help') o.help = true;
    else if (a === '--price-only') o.priceOnly = true;
    else if (a === '--resume') o.resume = true;
    else if (a === '--no-batch') o.noBatch = true;
    else if (a === '--convert-only') o.convertOnly = true;
    else if (a === '--symbology-only') o.symbologyOnly = true;
    else if (takes.has(a)) {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      o[a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = argv[++i];
    } else throw new Error(`Unknown option: ${a}`);
  }
  return o;
}

/** Validates parsed options. `now` is the fetch time in epoch ms. Returns the resolved settings. */
function resolveOptions(o, now = Date.now(), dataRoot = DATA_ROOT) {
  o = { from: DEFAULT_FROM, roots: ROOTS, out: path.join(dataRoot, 'cme'), ...o };
  if (o.convertOnly && o.priceOnly) throw new Error('--convert-only and --price-only cannot be used together');
  if (o.convertOnly && o.resume) throw new Error('--convert-only and --resume cannot be used together');
  if (o.symbologyOnly) {
    for (const [flag, on] of [['--price-only', o.priceOnly], ['--convert-only', o.convertOnly],
      ['--resume', o.resume], ['--no-batch', o.noBatch]]) {
      if (on) throw new Error(`--symbology-only and ${flag} cannot be used together`);
    }
  }
  let maxCost = 0;
  if (!o.convertOnly && !o.symbologyOnly) {
    if (o.maxCostUsd === undefined) throw new Error('--max-cost-usd is required (at most 199)');
    maxCost = Number(o.maxCostUsd);
    if (!/^\d+(\.\d+)?$/.test(String(o.maxCostUsd)) || !(maxCost > 0)) {
      throw new Error('--max-cost-usd must be a positive number');
    }
    if (maxCost > MAX_COST_CEILING_USD) throw new Error(`--max-cost-usd may not exceed ${MAX_COST_CEILING_USD}`);
  }
  if (o.to === undefined) throw new Error('--to is required');
  const to = parseDay(o.to, '--to');
  const from = parseDay(o.from, '--from');
  if (to > Math.floor(now / DAY_MS) * DAY_MS) throw new Error('--to is after the fetch date');
  if (from >= to) throw new Error('--from must be before --to');
  const listed = typeof o.roots === 'string' ? o.roots.split(',') : o.roots;
  if (listed.length === 0 || listed.some((r) => !ROOTS.includes(r))) {
    throw new Error(`--roots must be from ${ROOTS.join(',')}`);
  }
  const roots = [...new Set(listed)];
  const out = path.resolve(o.out);
  const rel = path.relative(dataRoot, out);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('--out must be a folder inside the data/ folder');
  }
  return {
    from, to, maxCost, roots, out,
    priceOnly: Boolean(o.priceOnly), convertOnly: Boolean(o.convertOnly), resume: Boolean(o.resume),
    symbologyOnly: Boolean(o.symbologyOnly),
    batch: !o.noBatch,
  };
}

/** The requests for one root: definition and statistics over the whole range, ohlcv-1m one calendar year at a time. */
function planRequests(root, from, to) {
  const requests = [
    { root, schema: 'definition', start: from, end: to },
    { root, schema: 'statistics', start: from, end: to },
  ];
  for (let start = from; start < to; ) {
    const d = new Date(start);
    const end = Math.min(to, Date.UTC(d.getUTCFullYear() + 1, 0, 1));
    requests.push({ root, schema: 'ohlcv-1m', start, end });
    start = end;
  }
  return requests.map((r) => ({ ...r, name: `${r.schema}-${dayString(r.start)}-${dayString(r.end)}.csv` }));
}

const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 60000;
const DOWNLOAD_TIMEOUT_MS = 30 * 60000;

/** Cost and download requests share every field that sets the price; the download adds only output format. */
function requestParams(r) {
  return {
    dataset: DATASET, symbols: `${r.root}.FUT`, schema: r.schema, stype_in: 'parent',
    start: dayString(r.start), end: dayString(r.end),
  };
}

const DOWNLOAD_FORMAT = { encoding: 'csv', pretty_px: 'false', pretty_ts: 'false', map_symbols: 'false' };
const retryable = (status) => status === 429 || status >= 500;
const API_HOST = new URL(BASE_URL).hostname;
// The batch file list gives download URLs; the Databento docs show them on api.databento.com. Both hosts are
// Databento's, and only the batch download path on them is allowed.
const DOWNLOAD_HOSTS = new Set([API_HOST, 'api.databento.com']);
const BATCH_PATH = '/v0/batch/download/';
const MAX_TEXT_BYTES = 1 << 20;

async function collectText(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > MAX_TEXT_BYTES) break;
    chunks.push(Buffer.from(chunk));
  }
  stream.destroy();
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * A fetch-shaped call on Node's https module (ok, status, text(), json(), body as a Node stream). Unlike the built-in
 * fetch it has no 300 s idle-body limit; only init.signal ends it. It talks to Databento hosts only, with no
 * redirects, so the key cannot be sent anywhere else. `requestImpl` is a test seam.
 */
function httpsFetch(url, init = {}, requestImpl = https.request) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || !DOWNLOAD_HOSTS.has(target.hostname)) {
    return Promise.reject(new Error(`refusing to send a request to ${target.hostname}`));
  }
  const headers = { ...init.headers };
  const payload = init.body === undefined ? null : Buffer.from(String(init.body));
  if (payload) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    headers['Content-Length'] = payload.length;
  }
  return new Promise((resolve, reject) => {
    const req = requestImpl(target, { method: init.method || 'GET', headers, signal: init.signal }, (res) => {
      const status = res.statusCode;
      resolve({
        ok: status >= 200 && status < 300,
        status,
        body: res,
        text: () => collectText(res),
        json: async () => JSON.parse(await collectText(res)),
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** The API's own error text: detail.message plus payload.available_end, or the raw body; key removed. */
function errorText(raw, redact) {
  let text = String(raw);
  try {
    const detail = JSON.parse(text).detail;
    if (detail && typeof detail === 'object') {
      const parts = [detail.message || detail.case || text];
      const end = detail.payload && detail.payload.available_end;
      if (end && !String(parts[0]).includes(end)) parts.push(`available_end ${end}`);
      text = parts.join(' ');
    }
  } catch (err) {
    // not JSON: keep the raw text
  }
  return redact(text).slice(0, 1000);
}

/** An error with its cause (code and message) spelled out, key removed. */
function describeError(err, redact) {
  const c = err && err.cause;
  const own = err && err.code ? `${err.code}: ` : '';
  const cause = c ? ` (cause: ${[c.code, c.message].filter(Boolean).join(' ')})` : '';
  return redact(`${own}${err && err.message}${cause}`);
}

function createClient({
  apiKey, fetchImpl = httpsFetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), timeoutMs,
}) {
  const redact = redactor([apiKey]);
  const auth = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
  // One try. Returns { res } when answered 2xx, else { error, status } (status 0: no answer at all).
  async function once(url, init, defaultMs) {
    let res = null;
    try {
      res = await fetchImpl(url, {
        ...init,
        headers: { Authorization: auth },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs || defaultMs),
      });
    } catch (err) {
      return { error: `request failed: ${describeError(err, redact)}`, status: 0 };
    }
    if (res.ok) return { res };
    const body = errorText(await res.text().catch(() => ''), redact);
    return { error: `answered ${res.status}: ${body}`, status: res.status };
  }
  // Up to MAX_ATTEMPTS tries on a network error, a timeout, a 429 or a 5xx; anything else fails at once.
  async function call(url, init, defaultMs = REQUEST_TIMEOUT_MS) {
    let last = 'no attempt made';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const got = await once(url, init, defaultMs);
      if (got.res) return got.res;
      last = got.error;
      if (got.status !== 0 && !retryable(got.status)) throw new Error(`Databento ${last}`);
      if (attempt < MAX_ATTEMPTS) await sleep(1000 * attempt);
    }
    throw new Error(`Databento ${last} (after ${MAX_ATTEMPTS} attempts)`);
  }
  async function getJson(url, what) {
    const res = await call(url, { method: 'GET' });
    try {
      return await res.json();
    } catch (err) {
      throw new Error(`Databento returned ${what} that is not JSON`);
    }
  }
  return {
    async getCost(r) {
      const qs = new URLSearchParams(requestParams(r)).toString();
      const raw = await getJson(`${BASE_URL}/metadata.get_cost?${qs}`, 'a cost');
      const decimal = typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw);
      const cost = typeof raw === 'number' || decimal ? Number(raw) : NaN;
      if (!Number.isFinite(cost) || cost < 0) throw new Error('Databento returned a cost that is not a number');
      return cost;
    },
    /** The available range of the dataset: { start, end, schema: { <name>: { start, end } } }, as the API gives it. */
    async getDatasetRange() {
      const qs = new URLSearchParams({ dataset: DATASET }).toString();
      return getJson(`${BASE_URL}/metadata.get_dataset_range?${qs}`, 'a dataset range');
    },
    /**
     * Streams to `dest.part` and renames it only when the whole body arrived, so a cut download leaves no `dest`.
     * Tries up to MAX_ATTEMPTS times; a retried request may be billed again. `ledger` (optional) has
     * before() (throws when another request would pass the cap) and record(status): 'finished', 'failed' (billed,
     * counted) or 'refused' (a 4xx before any body: not billed).
     */
    async download(r, dest, ledger = { before() {}, record() {} }) {
      const body = new URLSearchParams({ ...requestParams(r), ...DOWNLOAD_FORMAT });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const part = `${dest}.part`;
      let last = 'no attempt made';
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        ledger.before();
        const got = await once(`${BASE_URL}/timeseries.get_range`, { method: 'POST', body }, DOWNLOAD_TIMEOUT_MS);
        if (!got.res) {
          const refused = got.status >= 400 && got.status < 500;
          ledger.record(refused ? 'refused' : 'failed');
          last = got.error;
          if (got.status !== 0 && !retryable(got.status)) throw new Error(`Databento ${last}`);
        } else {
          try {
            const stream = got.res.body instanceof Readable ? got.res.body : Readable.fromWeb(got.res.body);
            await pipeline(stream, fs.createWriteStream(part));
            fs.renameSync(part, dest);
            ledger.record('finished');
            return;
          } catch (err) {
            fs.rmSync(part, { force: true });
            ledger.record('failed');
            last = `download failed: ${describeError(err, redact)}`;
          }
        }
        if (attempt < MAX_ATTEMPTS) await sleep(1000 * attempt);
      }
      throw new Error(`Databento ${last} (after ${MAX_ATTEMPTS} attempts; a retried request may be billed again)`);
    },
    /**
     * Submits one batch job (CSV, no compression, one file) and returns its id. One try only: a second submit could
     * create and bill a second job. `hooks` has before() (cap check and a 'pending' ledger entry) and record(status)
     * for a request that failed or was refused; on success the caller saves the id first and settles the entry.
     */
    async submitJob(r, hooks) {
      const body = new URLSearchParams({
        ...requestParams(r), ...DOWNLOAD_FORMAT, compression: 'none', split_duration: 'none', delivery: 'download',
      });
      hooks.before();
      const got = await once(`${BASE_URL}/batch.submit_job`, { method: 'POST', body }, REQUEST_TIMEOUT_MS);
      if (!got.res) {
        hooks.record(got.status >= 400 && got.status < 500 ? 'refused' : 'failed');
        throw new Error(`Databento ${got.error}; no job id was saved, so check the account's batch jobs before ` +
          'running again');
      }
      const job = await got.res.json().catch(() => null);
      if (!job || typeof job.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(job.id)) {
        hooks.record('failed');
        throw new Error('Databento answered batch.submit_job without a usable job id; check the account\'s batch ' +
          'jobs and add the id to jobs.json by hand');
      }
      return job.id;
    },
    /** The account's batch jobs: [{ id, state, ... }] with state queued, processing, done or expired. */
    async listJobs() {
      const qs = new URLSearchParams({ states: 'queued,processing,done,expired' }).toString();
      return getJson(`${BASE_URL}/batch.list_jobs?${qs}`, 'the batch job list');
    },
    /** The files of a job: [{ filename, size, hash, urls: { https } }]. */
    async listFiles(jobId) {
      const qs = new URLSearchParams({ job_id: jobId }).toString();
      return getJson(`${BASE_URL}/batch.list_files?${qs}`, 'the batch file list');
    },
    /**
     * Streams one batch file to `dest.part`, checks its size and, when the list gives `sha256:<hex>`, its hash, then
     * renames it. Re-downloading a batch file is free for 30 days, so a failure is retried up to MAX_ATTEMPTS times.
     */
    async downloadFile(file, dest, { requireHash = false } = {}) {
      const name = redact(String(file && file.filename));
      let url;
      try {
        url = new URL(file.urls.https);
      } catch (err) {
        throw new Error(`Databento's file list gives no usable https URL for ${name}; not downloaded`);
      }
      if (!Number.isInteger(file.size) || file.size < 0) {
        throw new Error(`Databento's file list gives no usable size for ${name}; not downloaded`);
      }
      if (url.protocol !== 'https:' || !DOWNLOAD_HOSTS.has(url.hostname) || !url.pathname.startsWith(BATCH_PATH)) {
        throw new Error(`Databento gave a batch file URL that is not under ${BATCH_PATH} on a Databento host ` +
          `(${redact(url.hostname)}); not downloaded`);
      }
      const wanted = /^sha256:([0-9a-f]{64})$/i.exec(String(file.hash));
      if (requireHash && !wanted) {
        throw new Error(`Databento's file list gives no usable sha256 for ${name}; not downloaded`);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const part = `${dest}.part`;
      let last = 'no attempt made';
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const got = await once(url, { method: 'GET' }, DOWNLOAD_TIMEOUT_MS);
        if (!got.res) {
          last = got.error;
          if (got.status !== 0 && !retryable(got.status)) throw new Error(`Databento ${last}`);
        } else {
          try {
            const stream = got.res.body instanceof Readable ? got.res.body : Readable.fromWeb(got.res.body);
            const got2 = await streamToFile(stream, part, file.size);
            if (got2.bytes !== file.size) {
              throw new Error(`size ${got2.bytes} bytes, the file list says ${file.size}`);
            }
            if (wanted && got2.sha256 !== wanted[1].toLowerCase()) throw new Error('sha256 differs from the file list');
            fs.renameSync(part, dest);
            return { bytes: got2.bytes, hashChecked: Boolean(wanted), sha256: got2.sha256 };
          } catch (err) {
            fs.rmSync(part, { force: true });
            last = `batch file download failed: ${describeError(err, redact)}`;
          }
        }
        if (attempt < MAX_ATTEMPTS) await sleep(1000 * attempt);
      }
      throw new Error(`Databento ${last} (after ${MAX_ATTEMPTS} attempts; the job stays saved, so --resume ` +
        'downloads it again at no charge)');
    },
    redact,
  };
}

const emptyOrMissing = (dir) => !fs.existsSync(dir) || fs.readdirSync(dir).length === 0;

const keyOfRequest = (r) => `${r.root}/${r.name}`;
const symbologyNameOf = (r) => r.name.replace(/\.csv$/, '.symbology.json');

/**
 * The parsed symbology file of every ohlcv-1m request (issue #484), or null when none was downloaded (the conversion
 * then runs without the cross-check and the manifest says so). Some files but not all is refused: a half-checked
 * dataset must not look checked. Returns { byKey, hashes, statuses }: the sha256 of each file (from its bytes), and
 * each file's status, partial count and not_found count.
 */
function loadSymbologyFiles(requests, rawDir, log) {
  const wanted = requests.filter((r) => r.schema === 'ohlcv-1m');
  const file = (r) => path.join(rawDir, r.root, symbologyNameOf(r));
  const present = wanted.filter((r) => fs.existsSync(file(r)));
  if (present.length === 0) return null;
  const missing = wanted.find((r) => !present.includes(r));
  if (missing) {
    throw new Error(`${path.join(missing.root, symbologyNameOf(missing))} is missing from ${path.basename(rawDir)}; ` +
      'run --symbology-only again, or move every .symbology.json away to convert without the cross-check');
  }
  const byKey = new Map();
  const hashes = {};
  const statuses = {};
  for (const r of present) {
    const parsed = parseSymbology(fs.readFileSync(file(r), 'utf8'), `${r.root}/${symbologyNameOf(r)}`);
    byKey.set(keyOfRequest(r), parsed);
    const name = `${r.root}/${symbologyNameOf(r)}`;
    hashes[name] = parsed.sha256;
    statuses[name] = { status: parsed.status, partial: parsed.partialCount, not_found: parsed.notFoundCount };
  }
  log(`cross-checking ohlcv-1m bars against ${present.length} symbology files`);
  return { byKey, hashes, statuses };
}

/** Converts the raw files in `rawDir` into the dataset in `settings.out`. `fetchInfo` goes into the manifest. */
function convertRaw(settings, requests, rawDir, fetchInfo, log = () => {}) {
  const raw = (r) => path.join(rawDir, r.root, r.name);
  const defs = new Map();
  defs.expirationChanges = [];
  defs.reused = { count: 0, everOutright: [] };
  const settlements = [];
  settlements.dropped = {};
  const bars = new Map();
  bars.dropped = 0;
  const symbology = loadSymbologyFiles(requests, rawDir, log);
  if (symbology !== null) {
    bars.symbologyFiles = symbology.hashes;
    bars.symbologyStatuses = symbology.statuses;
    bars.crossChecked = 0;
  }
  for (const root of settings.roots) {
    const mine = requests.filter((r) => r.root === root);
    const lines = (schema) => mine.filter((x) => x.schema === schema).map((x) => futures.readLines(raw(x)));
    const defsOfRoot = futures.loadDefinitions(lines('definition')[0], [root]);
    defsOfRoot.forEach((v, k) => defs.set(k, v));
    for (const c of defsOfRoot.expirationChanges) {
      defs.expirationChanges.push(c);
      log(`expiration change: ${c.contract} (id ${c.instrument_id}) ${c.old_expiration} to ${c.new_expiration}, ` +
        `recorded ${c.changed_at}; the later one is used`);
    }
    // Instrument ids reused over time (#483): each bar and settlement goes to the version active at its time.
    defs.reused.count += defsOfRoot.reused.count;
    defs.reused.everOutright.push(...defsOfRoot.reused.everOutright);
    if (defsOfRoot.reused.count > 0) {
      log(`${root}: ${defsOfRoot.reused.count} instrument ids reused over time, ` +
        `${defsOfRoot.reused.everOutright.length} of them an outright at some time (listed in the manifest)`);
    }
    mine.filter((x) => x.schema === 'ohlcv-1m').forEach((x) => {
      futures.addBars(futures.readLines(raw(x)), defsOfRoot, bars, symbology && symbology.byKey.get(keyOfRequest(x)));
    });
    const st = futures.loadSettlements(lines('statistics')[0], defsOfRoot);
    settlements.push(...st);
    settlements.notFinal = (settlements.notFinal || 0) + st.notFinal;
    for (const [reason, n] of Object.entries(st.dropped)) {
      settlements.dropped[reason] = (settlements.dropped[reason] || 0) + n;
    }
  }
  return futures.writeDataset({
    outDir: settings.out,
    defs,
    bars,
    settlements,
    source: `Databento ${DATASET} ohlcv-1m, definition, statistics (CSV); fetched to ${dayString(settings.to)}`,
    fetch: fetchInfo,
  });
}

const FETCH_INFO_FILE = 'fetch.json';

const SPEND_FILE = 'spend.json';
const BILLED = new Set(['pending', 'finished', 'failed']);
const STATUSES = new Set(['pending', 'finished', 'failed', 'refused']);

/**
 * The spend ledger in <rawDir>/spend.json: one entry per request that was sent ({ key, cost_usd, at, status }).
 * An entry is written as 'pending' before the request goes out and updated when the attempt ends, so a run killed
 * mid-download leaves a 'pending' entry that still counts. 'finished', 'failed' and 'pending' are billed (a failed
 * request counts, as the bill may include it); 'refused' (a 4xx answer before any body) is not. It carries over
 * every run, so --max-cost-usd caps the total. Written at every change.
 */
function openLedger(rawDir) {
  const file = path.join(rawDir, SPEND_FILE);
  let entries = [];
  if (fs.existsSync(file)) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    entries = parsed && parsed.entries;
    const bad = !Array.isArray(entries) || entries.some((e) => !e || typeof e.key !== 'string' ||
      !Number.isFinite(e.cost_usd) || e.cost_usd < 0 || !STATUSES.has(e.status));
    if (bad) throw new Error(`${SPEND_FILE} is not a valid spend ledger (entries of key, cost_usd >= 0, status)`);
  }
  const save = () => {
    fs.mkdirSync(rawDir, { recursive: true });
    fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ entries }, null, 2)}\n`);
    fs.renameSync(`${file}.tmp`, file);
  };
  return {
    total: () => entries.filter((e) => BILLED.has(e.status)).reduce((t, e) => t + e.cost_usd, 0),
    finishedCost: (key) => {
      const hit = entries.find((e) => e.key === key && e.status === 'finished');
      return hit ? hit.cost_usd : undefined;
    },
    add(entry) {
      entries.push(entry);
      save();
      return entry;
    },
    settle(entry, status) {
      entry.status = status;
      save();
    },
  };
}

/** Refuses a --to after the end of the data the API has for a schema (never clamps, so file names stay fixed). */
function checkAvailable(range, requests, to) {
  for (const schema of new Set(requests.map((r) => r.schema))) {
    const end = (range && range.schema && range.schema[schema] && range.schema[schema].end) || (range && range.end);
    const endMs = Date.parse(end);
    if (!Number.isFinite(endMs)) throw new Error(`Databento gave no usable end for ${schema} in the dataset range`);
    if (to > endMs) {
      throw new Error(`--to ${dayString(to)} is after the end of the available ${schema} data (${end}); ` +
        `use --to ${dayString(Math.floor(endMs / DAY_MS) * DAY_MS)} or earlier`);
    }
  }
}

function removePartFiles(rawDir) {
  if (!fs.existsSync(rawDir)) return;
  for (const entry of fs.readdirSync(rawDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const name of fs.readdirSync(path.join(rawDir, entry.name))) {
      if (name.endsWith('.part')) fs.rmSync(path.join(rawDir, entry.name, name), { force: true });
    }
  }
}

const JOBS_FILE = 'jobs.json';
const BATCH_POLL_MS = 15000;
const BATCH_MAX_POLLS = 100;

/** Saved batch jobs in <rawDir>/jobs.json: { jobs: { "<root>/<file name>": { id, cost_usd, submitted_at } } }. */
function openJobs(rawDir) {
  const file = path.join(rawDir, JOBS_FILE);
  let jobs = {};
  if (fs.existsSync(file)) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    jobs = parsed && parsed.jobs;
    const bad = !jobs || typeof jobs !== 'object' || Array.isArray(jobs) || Object.values(jobs).some(
      (j) => !j || typeof j.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(j.id) ||
        !Number.isFinite(j.cost_usd) || j.cost_usd < 0
    );
    if (bad) throw new Error(`${JOBS_FILE} is not a valid job list (entries of id and cost_usd >= 0)`);
  }
  return {
    get: (key) => jobs[key],
    set(key, job) {
      jobs[key] = job;
      fs.mkdirSync(rawDir, { recursive: true });
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ jobs }, null, 2)}\n`);
      fs.renameSync(`${file}.tmp`, file);
    },
  };
}

/** Polls batch.list_jobs until the job is done. Bounded: BATCH_MAX_POLLS polls, then it stops and says how to go on. */
async function waitForJob(client, id, { sleep, log, pollMs = BATCH_POLL_MS, maxPolls = BATCH_MAX_POLLS }) {
  for (let poll = 1; ; poll++) {
    const jobs = await client.listJobs();
    const job = Array.isArray(jobs) ? jobs.find((j) => j && j.id === id) : undefined;
    if (!job) throw new Error(`batch job ${id} is not in the job list; check the account, then fix jobs.json`);
    log(`batch job ${id}: ${job.state} (poll ${poll} of ${maxPolls})`);
    if (job.state === 'done') return;
    if (job.state === 'expired') {
      throw new Error(`batch job ${id} expired (files are kept 30 days); remove its entry from jobs.json to submit ` +
        'a new job, which is billed again');
    }
    if (job.state !== 'queued' && job.state !== 'processing') {
      throw new Error(`batch job ${id} is in the unexpected state ${JSON.stringify(job.state)}`);
    }
    if (poll >= maxPolls) {
      throw new Error(`batch job ${id} is still ${job.state} after ${maxPolls} polls; run again with --resume ` +
        '(the job is saved and is not submitted again)');
    }
    await sleep(pollMs);
  }
}

async function streamToFile(stream, part, limit) {
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  const counter = new Transform({
    transform(chunk, enc, done) {
      hash.update(chunk);
      bytes += chunk.length;
      done(bytes > limit ? new Error(`more than the ${limit} bytes the file list says`) : null, chunk);
    },
  });
  await pipeline(stream, counter, fs.createWriteStream(part));
  return { bytes, sha256: hash.digest('hex') };
}

/**
 * The data file of a finished batch job. The real file list (2026-12-08) holds six files for one `ohlcv-1m` job:
 * `manifest.json`, `condition.json`, `metadata.json`, `<prefix>.ohlcv-1m.csv` (the data), `<prefix>.symbology.json`
 * and `<prefix>.symbology.csv`. So a bare `.csv` test is wrong (it also counts the symbology file): the data file is
 * the one whose name ends `.<schema>.csv`. Any other count stops the run before a download. The other files are
 * ignored and not saved.
 */
function selectBatchDataFile(list, schema, jobId) {
  const suffix = `.${schema}.csv`.toLowerCase();
  const files = (Array.isArray(list) ? list : [])
    .filter((f) => f && typeof f.filename === 'string' && f.filename.toLowerCase().endsWith(suffix));
  if (files.length !== 1) {
    throw new Error(`batch job ${jobId} lists ${files.length} files ending ${suffix}, expected 1; nothing downloaded`);
  }
  return files[0];
}

/**
 * The symbology file of a finished batch job (issue #484): the one file ending `.symbology.json`. None, or more than
 * one, stops the run. When the list also holds the data file, both must share the same `<prefix>`, so the symbology
 * belongs to the data it will check. (`symbology.csv` is never selected: its columns are not documented.)
 */
function selectBatchSymbologyFile(list, schema, jobId) {
  const all = Array.isArray(list) ? list.filter((f) => f && typeof f.filename === 'string') : [];
  const found = all.filter((f) => f.filename.toLowerCase().endsWith('.symbology.json'));
  if (found.length !== 1) {
    throw new Error(`batch job ${jobId} lists ${found.length} files ending .symbology.json, expected 1; ` +
      'nothing downloaded');
  }
  const dataSuffix = `.${schema}.csv`;
  const data = all.filter((f) => f.filename.toLowerCase().endsWith(dataSuffix));
  const prefixOf = (name, suffix) => name.slice(0, name.length - suffix.length);
  if (data.length === 1 &&
    prefixOf(data[0].filename, dataSuffix) !== prefixOf(found[0].filename, '.symbology.json')) {
    throw new Error(`batch job ${jobId}: the symbology file ${found[0].filename.slice(0, 100)} does not share a ` +
      'prefix with the data file; nothing downloaded');
  }
  return found[0];
}

/**
 * --symbology-only (issue #484): for each saved ohlcv-1m job in jobs.json, downloads its `.symbology.json` next to the
 * raw data file. It never submits a job and never prices or bills anything (the spend ledger is not opened): a
 * re-download of a finished job's files is free for 30 days. A job that is missing, expired or not done, or a file
 * missing from the listing, stops it with a message. Size and sha256 are checked before the rename. A file already
 * saved is kept. Returns the files as [{ key, bytes, sha256, kept }].
 */
async function fetchSymbology({ client, requests, rawDir, log }) {
  const jobsFile = path.join(rawDir, JOBS_FILE);
  if (!fs.existsSync(jobsFile)) {
    throw new Error(`${path.basename(rawDir)}/${JOBS_FILE} not found: there are no saved batch jobs to download ` +
      'from; nothing submitted, nothing billed');
  }
  const jobs = openJobs(rawDir);
  const wanted = requests.filter((r) => r.schema === 'ohlcv-1m');
  for (const r of wanted) {
    if (!jobs.get(keyOfRequest(r))) {
      throw new Error(`no saved batch job for ${keyOfRequest(r)} in ${JOBS_FILE}; nothing submitted, nothing billed`);
    }
  }
  const out = [];
  let listed = null;
  for (const r of wanted) {
    const key = keyOfRequest(r);
    const dest = path.join(rawDir, r.root, symbologyNameOf(r));
    if (fs.existsSync(dest)) {
      log(`kept ${path.join(r.root, symbologyNameOf(r))} (already downloaded)`);
      out.push({ key, kept: true, sha256: crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex') });
      continue;
    }
    const id = jobs.get(key).id;
    listed = listed || await client.listJobs();
    const job = Array.isArray(listed) ? listed.find((j) => j && j.id === id) : undefined;
    if (!job) throw new Error(`batch job ${id} for ${key} is not in the job list; nothing submitted, nothing billed`);
    if (job.state === 'expired') {
      throw new Error(`batch job ${id} for ${key} expired (files are kept 30 days), so its symbology cannot be ` +
        'downloaded; nothing submitted, nothing billed (a new job would be billed again)');
    }
    if (job.state !== 'done') throw new Error(`batch job ${id} for ${key} is ${job.state}, not done; try again later`);
    const file = selectBatchSymbologyFile(await client.listFiles(id), r.schema, id);
    const got = await client.downloadFile(file, dest, { requireHash: true });
    log(`downloaded ${path.join(r.root, symbologyNameOf(r))} from job ${id}: ${got.bytes} bytes, sha256 checked ` +
      '(no new spend: the ledger is not touched)');
    out.push({ key, kept: false, bytes: got.bytes, sha256: got.sha256 });
  }
  return out;
}

/**
 * Runs the whole job and returns { total, requests, manifest }. `deps` (tests) can set client, apiKey, now, log.
 * With --convert-only it makes no request and needs no key: it rebuilds <out> from a complete <out>.raw.
 */
async function run(options, deps = {}) {
  const log = deps.log || (() => {});
  const settings = resolveOptions(options, deps.now, deps.dataRoot);
  const requests = settings.roots.flatMap((root) => planRequests(root, settings.from, settings.to));
  const rawDir = `${settings.out}.raw`;
  const rel = (dir) => path.relative(process.cwd(), dir);
  if (settings.to > HOLDOUT_START_MS) {
    log('warning: --to is after 2025-12-01; bars from that day are the futures holdout: stored, never read');
  }
  if (settings.convertOnly) {
    if (!emptyOrMissing(settings.out)) throw new Error(`${rel(settings.out)} is not empty; move or delete it first`);
    const missing = requests.filter((r) => !fs.existsSync(path.join(rawDir, r.root, r.name)));
    const infoPath = path.join(rawDir, FETCH_INFO_FILE);
    if (missing.length > 0 || !fs.existsSync(infoPath)) {
      throw new Error(`${rel(rawDir)} is not a complete download for these options (missing: ${
        missing.length > 0 ? missing[0].name : FETCH_INFO_FILE}); run the fetch again`);
    }
    const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
    const manifest = convertRaw(settings, requests, rawDir, { ...info, converted_only: true }, log);
    log(`rebuilt ${manifest.summary.contracts} contracts from ${rel(rawDir)} with no request`);
    return { total: info.total_cost_usd, requests, manifest };
  }

  const apiKey = deps.apiKey !== undefined ? deps.apiKey : process.env.DATABENTO_API_KEY;
  if (!apiKey) throw new Error('DATABENTO_API_KEY is not set');
  const client = deps.client || createClient({ apiKey });
  if (settings.symbologyOnly) {
    const files = await fetchSymbology({ client, requests, rawDir, log });
    log(`symbology files: ${files.length} (rebuild with --convert-only to cross-check the bars)`);
    return { total: 0, requests, manifest: null, symbology: files };
  }
  const nowMs = () => (deps.now === undefined ? Date.now() : deps.now);
  const ledger = openLedger(rawDir);
  const jobs = openJobs(rawDir);
  const sleep = deps.sleep || ((ms) => new Promise((done) => setTimeout(done, ms)));
  const batched = (r) => settings.batch && r.schema === 'ohlcv-1m';
  const finalPath = (r) => path.join(rawDir, r.root, r.name);
  const keyOf = (r) => `${r.root}/${r.name}`;
  log(`spend ledger: $${ledger.total().toFixed(4)} counted in ${rel(path.join(rawDir, SPEND_FILE))}`);

  // --resume keeps every raw file that arrived whole (the .part rename proves it) and plans only the rest.
  const todo = settings.resume ? requests.filter((r) => !fs.existsSync(finalPath(r))) : requests;
  for (const r of requests.filter((x) => !todo.includes(x))) {
    r.source = 'earlier-run';
    r.cost = ledger.finishedCost(keyOf(r));
    log(`kept ${keyOf(r)} (already downloaded; not priced, not bought again)`);
  }
  if (todo.length > 0) checkAvailable(await client.getDatasetRange(), todo, settings.to);

  let total = 0;
  for (const r of todo) {
    r.source = 'this-run';
    const saved = batched(r) ? jobs.get(keyOf(r)) : undefined;
    if (saved) {
      r.cost = saved.cost_usd;
      r.jobId = saved.id;
      log(`job ${saved.id} already submitted for ${keyOf(r)}: not submitted again, not billed again`);
      continue;
    }
    r.cost = await client.getCost(r);
    total += r.cost;
    log(`cost ${r.root} ${r.name}: $${r.cost.toFixed(4)}`);
  }
  const counted = ledger.total();
  log(`${settings.resume ? 'cost left to buy' : 'total cost'}: $${total.toFixed(4)} (limit $${settings.maxCost}, ` +
    `ledger $${counted.toFixed(4)})`);
  if (counted + total > settings.maxCost) {
    throw new Error(`Ledger $${counted.toFixed(4)} plus $${total.toFixed(4)} to buy is over --max-cost-usd ` +
      `${settings.maxCost}; nothing downloaded`);
  }
  if (settings.priceOnly) return { total, requests, manifest: null };

  if (!emptyOrMissing(settings.out)) {
    throw new Error(`${rel(settings.out)} is not empty; move or delete it first (a rerun is billed again)`);
  }
  if (!settings.resume && !emptyOrMissing(rawDir)) {
    throw new Error(`${rel(rawDir)} is not empty; use --resume to keep what arrived, or move it away ` +
      '(a fresh run is billed again)');
  }
  if (settings.resume) removePartFiles(rawDir);
  try {
    for (const r of todo) {
      let open = null;
      const hooks = {
        before() {
          if (ledger.total() + r.cost > settings.maxCost) {
            throw new Error(`Another request for ${keyOf(r)} would take the spend ledger over --max-cost-usd ` +
              `${settings.maxCost}; stopped`);
          }
          open = ledger.add({
            key: keyOf(r), root: r.root, schema: r.schema, start: dayString(r.start), end: dayString(r.end),
            cost_usd: r.cost, at: new Date(nowMs()).toISOString(), status: 'pending',
          });
        },
        record(status) {
          ledger.settle(open, status);
        },
      };
      if (!batched(r)) {
        await client.download(r, finalPath(r), hooks);
        continue;
      }
      if (!r.jobId) {
        // Billed at submit, once: the id is saved before anything else, so a kill never causes a second submit.
        r.jobId = await client.submitJob(r, hooks);
        jobs.set(keyOf(r), { id: r.jobId, cost_usd: r.cost, submitted_at: new Date(nowMs()).toISOString() });
        hooks.record('finished');
        log(`submitted batch job ${r.jobId} for ${keyOf(r)} (saved in ${JOBS_FILE})`);
      }
      await waitForJob(client, r.jobId, { sleep, log, pollMs: deps.pollMs, maxPolls: deps.maxPolls });
      const dataFile = selectBatchDataFile(await client.listFiles(r.jobId), r.schema, r.jobId);
      const got = await client.downloadFile(dataFile, finalPath(r));
      log(`downloaded ${keyOf(r)} from job ${r.jobId}: ${got.bytes} bytes, ` +
        `${got.hashChecked ? 'sha256 checked' : 'no sha256 in the file list'}`);
    }
  } finally {
    log(`spend ledger: $${ledger.total().toFixed(4)}`);
  }
  const info = {
    fetched_at: new Date(nowMs()).toISOString(),
    total_cost_usd: requests.reduce((t, x) => t + (x.cost || 0), 0),
    spend_ledger_total_usd: ledger.total(),
    requests: requests.map((x) => ({
      root: x.root, schema: x.schema, start: dayString(x.start), end: dayString(x.end),
      cost_usd: x.cost === undefined ? null : x.cost, source: x.source, ...(x.jobId ? { job_id: x.jobId } : {}),
    })),
  };
  fs.writeFileSync(path.join(rawDir, FETCH_INFO_FILE), `${JSON.stringify(info, null, 2)}\n`);
  const manifest = convertRaw(settings, requests, rawDir, info, log);
  const { contracts, bar_rows: barRows } = manifest.summary;
  log(`wrote ${contracts} contracts, ${barRows} bar rows to ${rel(settings.out)}`);
  return { total, requests, manifest };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) return console.log(HELP);
  await run(options, { log: (m) => console.log(m) });
  return undefined;
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`error: ${redactor([process.env.DATABENTO_API_KEY])(err.message)}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs, resolveOptions, planRequests, requestParams, createClient, run, redactor, httpsFetch, openLedger,
  openJobs, waitForJob, checkAvailable, selectBatchDataFile, selectBatchSymbologyFile,
  loadSymbologyFiles, MAX_COST_CEILING_USD,
};
