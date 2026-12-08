#!/usr/bin/env node
/*
 * CME futures fetcher (issue #423): Databento GLBX.MDP3 ohlcv-1m, definition and statistics for ES, NQ and GC, as CSV
 * (no DBN decoder needed), then the converter in src/backtest/futuresdata.js. See docs/cme-futures-data.md.
 *
 * It prices every request with metadata.get_cost first and downloads nothing when the total is over --max-cost-usd
 * (required, never above 199). The key is read from DATABENTO_API_KEY only, sent as the Basic-auth user name, and
 * removed from every error text. Output goes only under the repo's gitignored data/ folder.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const futures = require('../../src/backtest/futuresdata');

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
  --max-cost-usd <n>     required; refuse to download above this; at most ${MAX_COST_CEILING_USD}
  --roots <ES,NQ,GC>     product roots (default ${ROOTS.join(',')})
  --out <dir>            under data/ (default data/cme)
  --price-only           print the cost and stop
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
    else if (a === '--convert-only') o.convertOnly = true;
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
  let maxCost = 0;
  if (!o.convertOnly) {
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
  return { from, to, maxCost, roots, out, priceOnly: Boolean(o.priceOnly), convertOnly: Boolean(o.convertOnly) };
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

function createClient({
  apiKey, fetchImpl = fetch, sleep = (ms) => new Promise((done) => setTimeout(done, ms)), timeoutMs,
}) {
  const redact = redactor([apiKey]);
  const auth = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
  // Up to MAX_ATTEMPTS tries on a network error, a timeout, a 429 or a 5xx; anything else fails at once.
  async function call(url, init, defaultMs = REQUEST_TIMEOUT_MS) {
    let last = 'no attempt made';
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      let res = null;
      try {
        res = await fetchImpl(url, {
          ...init,
          headers: { Authorization: auth },
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs || defaultMs),
        });
      } catch (err) {
        last = `request failed: ${redact(err.message)}`;
      }
      if (res !== null && res.ok) return res;
      if (res !== null) {
        const body = redact(await res.text().catch(() => '')).slice(0, 200);
        last = `answered ${res.status}: ${body}`;
        if (!retryable(res.status)) throw new Error(`Databento ${last}`);
      }
      if (attempt < MAX_ATTEMPTS) await sleep(1000 * attempt);
    }
    throw new Error(`Databento ${last} (after ${MAX_ATTEMPTS} attempts)`);
  }
  return {
    async getCost(r) {
      const qs = new URLSearchParams(requestParams(r)).toString();
      const res = await call(`${BASE_URL}/metadata.get_cost?${qs}`, { method: 'GET' });
      let raw;
      try {
        raw = await res.json();
      } catch (err) {
        throw new Error('Databento returned a cost that is not JSON');
      }
      const decimal = typeof raw === 'string' && /^\d+(\.\d+)?$/.test(raw);
      const cost = typeof raw === 'number' || decimal ? Number(raw) : NaN;
      if (!Number.isFinite(cost) || cost < 0) throw new Error('Databento returned a cost that is not a number');
      return cost;
    },
    /** Streams to `dest.part` and renames it only when the whole body arrived, so a cut download leaves no `dest`. */
    async download(r, dest) {
      const body = new URLSearchParams({ ...requestParams(r), ...DOWNLOAD_FORMAT });
      const res = await call(`${BASE_URL}/timeseries.get_range`, { method: 'POST', body }, DOWNLOAD_TIMEOUT_MS);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const part = `${dest}.part`;
      try {
        await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
        fs.renameSync(part, dest);
      } catch (err) {
        fs.rmSync(part, { force: true });
        throw new Error(`Databento download failed: ${redact(err.message)}`);
      }
    },
    redact,
  };
}

const emptyOrMissing = (dir) => !fs.existsSync(dir) || fs.readdirSync(dir).length === 0;

/** Converts the raw files in `rawDir` into the dataset in `settings.out`. `fetchInfo` goes into the manifest. */
function convertRaw(settings, requests, rawDir, fetchInfo) {
  const raw = (r) => path.join(rawDir, r.root, r.name);
  const defs = new Map();
  const settlements = [];
  const bars = new Map();
  bars.dropped = 0;
  for (const root of settings.roots) {
    const mine = requests.filter((r) => r.root === root);
    const lines = (schema) => mine.filter((x) => x.schema === schema).map((x) => futures.readLines(raw(x)));
    const defsOfRoot = futures.loadDefinitions(lines('definition')[0], [root]);
    defsOfRoot.forEach((v, k) => defs.set(k, v));
    for (const chunk of lines('ohlcv-1m')) futures.addBars(chunk, defsOfRoot, bars);
    const st = futures.loadSettlements(lines('statistics')[0], defsOfRoot);
    settlements.push(...st);
    settlements.notFinal = (settlements.notFinal || 0) + st.notFinal;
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
    const manifest = convertRaw(settings, requests, rawDir, { ...info, converted_only: true });
    log(`rebuilt ${manifest.summary.contracts} contracts from ${rel(rawDir)} with no request`);
    return { total: info.total_cost_usd, requests, manifest };
  }

  const apiKey = deps.apiKey !== undefined ? deps.apiKey : process.env.DATABENTO_API_KEY;
  if (!apiKey) throw new Error('DATABENTO_API_KEY is not set');
  const client = deps.client || createClient({ apiKey });
  let total = 0;
  for (const r of requests) {
    r.cost = await client.getCost(r);
    total += r.cost;
    log(`cost ${r.root} ${r.name}: $${r.cost.toFixed(4)}`);
  }
  log(`total cost: $${total.toFixed(4)} (limit $${settings.maxCost})`);
  if (total > settings.maxCost) {
    throw new Error(`Cost $${total.toFixed(4)} is over --max-cost-usd ${settings.maxCost}; nothing downloaded`);
  }
  if (settings.priceOnly) return { total, requests, manifest: null };

  for (const dir of [settings.out, rawDir]) {
    if (!emptyOrMissing(dir)) {
      throw new Error(`${rel(dir)} is not empty; move or delete it first (a rerun is billed again)`);
    }
  }
  for (const r of requests) await client.download(r, path.join(rawDir, r.root, r.name));
  const info = {
    fetched_at: new Date(deps.now === undefined ? Date.now() : deps.now).toISOString(),
    total_cost_usd: total,
    requests: requests.map((x) => ({
      root: x.root, schema: x.schema, start: dayString(x.start), end: dayString(x.end), cost_usd: x.cost,
    })),
  };
  fs.writeFileSync(path.join(rawDir, FETCH_INFO_FILE), `${JSON.stringify(info, null, 2)}\n`);
  const manifest = convertRaw(settings, requests, rawDir, info);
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
  parseArgs, resolveOptions, planRequests, requestParams, createClient, run, redactor, MAX_COST_CEILING_USD,
};
