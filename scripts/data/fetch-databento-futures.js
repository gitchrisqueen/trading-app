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

const HELP = `Usage: node scripts/data/fetch-databento-futures.js --to <YYYY-MM-DD> --max-cost-usd <n> [options]

  --to <date>            UTC, exclusive; required; not after today
  --from <date>          UTC, inclusive (default ${DEFAULT_FROM})
  --max-cost-usd <n>     required; refuse to download above this; at most ${MAX_COST_CEILING_USD}
  --roots <ES,NQ,GC>     product roots (default ${ROOTS.join(',')})
  --out <dir>            under data/ (default data/cme)
  --price-only           print the cost and stop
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
  if (o.maxCostUsd === undefined) throw new Error('--max-cost-usd is required (at most 199)');
  const maxCost = Number(o.maxCostUsd);
  if (!/^\d+(\.\d+)?$/.test(String(o.maxCostUsd)) || !(maxCost > 0)) {
    throw new Error('--max-cost-usd must be a positive number');
  }
  if (maxCost > MAX_COST_CEILING_USD) throw new Error(`--max-cost-usd may not exceed ${MAX_COST_CEILING_USD}`);
  if (o.to === undefined) throw new Error('--to is required');
  const to = parseDay(o.to, '--to');
  const from = parseDay(o.from, '--from');
  if (to > Math.floor(now / DAY_MS) * DAY_MS) throw new Error('--to is after the fetch date');
  if (from >= to) throw new Error('--from must be before --to');
  const roots = typeof o.roots === 'string' ? o.roots.split(',') : o.roots;
  if (roots.length === 0 || roots.some((r) => !ROOTS.includes(r))) {
    throw new Error(`--roots must be from ${ROOTS.join(',')}`);
  }
  const out = path.resolve(o.out);
  const rel = path.relative(dataRoot, out);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('--out must be inside the data/ folder');
  return { from, to, maxCost, roots, out, priceOnly: Boolean(o.priceOnly) };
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

function createClient({ apiKey, fetchImpl = fetch }) {
  const redact = redactor([apiKey]);
  const auth = `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
  const params = (r) => ({
    dataset: DATASET, symbols: `${r.root}.FUT`, schema: r.schema, stype_in: 'parent',
    start: dayString(r.start), end: dayString(r.end),
  });
  async function call(url, init) {
    let res;
    try {
      res = await fetchImpl(url, { ...init, headers: { Authorization: auth } });
    } catch (err) {
      throw new Error(`Databento request failed: ${redact(err.message)}`);
    }
    if (!res.ok) {
      const body = redact(await res.text().catch(() => '')).slice(0, 200);
      throw new Error(`Databento answered ${res.status}: ${body}`);
    }
    return res;
  }
  return {
    async getCost(r) {
      const qs = new URLSearchParams(params(r)).toString();
      const cost = Number(await (await call(`${BASE_URL}/metadata.get_cost?${qs}`, { method: 'GET' })).json());
      if (!Number.isFinite(cost) || cost < 0) throw new Error('Databento returned a cost that is not a number');
      return cost;
    },
    async download(r, dest) {
      const body = new URLSearchParams({
        ...params(r), encoding: 'csv', pretty_px: 'false', pretty_ts: 'false', map_symbols: 'false',
      });
      const res = await call(`${BASE_URL}/timeseries.get_range`, { method: 'POST', body });
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
    },
    redact,
  };
}

/** Runs the whole job and returns { total, requests, manifest }. `deps` (tests) can set client, apiKey, now, log. */
async function run(options, deps = {}) {
  const log = deps.log || (() => {});
  const settings = resolveOptions(options, deps.now, deps.dataRoot);
  const apiKey = deps.apiKey !== undefined ? deps.apiKey : process.env.DATABENTO_API_KEY;
  if (!apiKey) throw new Error('DATABENTO_API_KEY is not set');
  const client = deps.client || createClient({ apiKey });
  const requests = settings.roots.flatMap((root) => planRequests(root, settings.from, settings.to));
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

  const raw = (r) => path.join(settings.out, 'raw', r.root, r.name);
  for (const r of requests) await client.download(r, raw(r));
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
  const manifest = futures.writeDataset({
    outDir: settings.out,
    defs,
    bars,
    settlements,
    source: `Databento ${DATASET} ohlcv-1m, definition, statistics (CSV); fetched to ${dayString(settings.to)}`,
  });
  const { contracts, bar_rows: barRows } = manifest.summary;
  log(`wrote ${contracts} contracts, ${barRows} bar rows to ${path.relative(process.cwd(), settings.out)}`);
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

module.exports = { parseArgs, resolveOptions, planRequests, createClient, run, redactor, MAX_COST_CEILING_USD };
