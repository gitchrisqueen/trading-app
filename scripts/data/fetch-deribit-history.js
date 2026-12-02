#!/usr/bin/env node
/*
 * Free historical-data fetcher for backtesting.
 *
 * Pulls OHLCV candles and funding-rate history from Deribit's public API (no
 * auth), writes one CSV per calendar month plus a manifest.json. Plain Node,
 * CommonJS, built-in fetch (Node 18+). See docs/data.md.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE_URL = 'https://www.deribit.com/api/v2';
const MAX_CANDLES_PER_CALL = 5000;
const FUNDING_WINDOW_MS = 30 * 24 * 3600 * 1000; // 720 hourly rows, under the 744-row cap
const EARLIEST_DEFAULT = '2018-08-14';
const CANDLE_HEADER = 'time_ms,open,high,low,close,volume';
const FUNDING_HEADER = 'time_ms,interest_8h,interest_1h,index_price,prev_index_price';
const RESOLUTION_MINUTES = {
  1: 1, 3: 3, 5: 5, 10: 10, 15: 15, 30: 30, 60: 60, 120: 120, 180: 180, 360: 360, 720: 720, '1D': 1440,
};

const HELP = `Usage: node scripts/data/fetch-deribit-history.js [options]

  --instrument <name>   default BTC-PERPETUAL
  --resolution <res>    1 3 5 10 15 30 60 120 180 360 720 1D (default 1)
  --from <date|ms>      UTC, inclusive (default ${EARLIEST_DEFAULT})
  --to <date|ms>        UTC, exclusive (default now)
  --out <dir>           default data/deribit/<instrument>/<resolution>/
  --delay-ms <n>        pause between requests (default 250)
  --max-retries <n>     retries on 429/5xx/network error (default 6)
  --no-funding          skip funding-rate history
  --help
`;

// ---------------------------------------------------------------- helpers

const alignDown = (ms, step) => Math.floor(ms / step) * step;
const alignUp = (ms, step) => Math.ceil(ms / step) * step;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseTime(value, label) {
  const ms = /^\d{10,}$/.test(String(value)) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid ${label}: ${value}`);
  return ms;
}

function parseArgs(argv, now = Date.now()) {
  const raw = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (['help', 'no-funding'].includes(key)) {
      raw[key] = true;
    } else if (eq !== -1) {
      raw[key] = arg.slice(eq + 1);
    } else {
      if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
      raw[key] = argv[++i];
    }
  }
  const known = ['help', 'no-funding', 'instrument', 'resolution', 'from', 'to', 'out', 'delay-ms', 'max-retries'];
  for (const key of Object.keys(raw)) {
    if (!known.includes(key)) throw new Error(`Unknown option: --${key}`);
  }
  const instrument = raw.instrument || 'BTC-PERPETUAL';
  const resolution = String(raw.resolution || '1');
  if (!(resolution in RESOLUTION_MINUTES)) throw new Error(`Unsupported resolution: ${resolution}`);
  const from = parseTime(raw.from || EARLIEST_DEFAULT, '--from');
  const to = raw.to ? parseTime(raw.to, '--to') : now;
  if (to <= from) throw new Error('--to must be after --from');
  const delayMs = raw['delay-ms'] === undefined ? 250 : Number(raw['delay-ms']);
  const maxRetries = raw['max-retries'] === undefined ? 6 : Number(raw['max-retries']);
  if (!(delayMs >= 0) || !Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error('--delay-ms and --max-retries must be non-negative numbers');
  }
  return {
    help: !!raw.help,
    funding: !raw['no-funding'],
    instrument,
    resolution,
    from,
    to,
    out: raw.out || path.join('data', 'deribit', instrument, resolution),
    delayMs,
    maxRetries,
  };
}

function monthsInRange(fromMs, toMs) {
  const months = [];
  const start = new Date(fromMs);
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth();
  for (;;) {
    const s = Date.UTC(y, m, 1);
    if (s >= toMs) break;
    const e = Date.UTC(y, m + 1, 1);
    months.push({ key: `${y}-${String(m + 1).padStart(2, '0')}`, start: s, end: e });
    m += 1;
    if (m > 11) { m = 0; y += 1; }
  }
  return months;
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fileSha = (p) => (fs.existsSync(p) ? sha256(fs.readFileSync(p)) : null);

function writeAtomic(finalPath, content) {
  const tmp = `${finalPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, finalPath);
}

// ------------------------------------------------------------ HTTP client

/**
 * Sequential JSON client: fixed delay between requests, exponential backoff
 * (honouring Retry-After) on 429/5xx/network errors, hard cap on retries.
 */
function createClient({
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  delayMs = 250,
  maxRetries = 6,
  backoffMs = 1000,
  maxBackoffMs = 30000,
  baseUrl = BASE_URL,
  log = () => {},
} = {}) {
  let first = true;
  return async function getJson(method, params) {
    const qs = new URLSearchParams(params).toString();
    const url = `${baseUrl}/public/${method}?${qs}`;
    for (let attempt = 0; ; attempt++) {
      if (!first) await sleep(delayMs);
      first = false;
      let retryAfterMs = 0;
      let failure;
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
        if (res.status === 429 || res.status >= 500) {
          const ra = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
          if (Number.isFinite(ra) && ra > 0) retryAfterMs = ra * 1000;
          failure = `HTTP ${res.status}`;
        } else if (!res.ok) {
          throw Object.assign(new Error(`HTTP ${res.status} for ${method}`), { fatal: true });
        } else {
          const body = await res.json();
          if (body && body.error) {
            if (body.error.code === 10028) failure = 'rate limited (10028)';
            else {
              const msg = `Deribit error ${body.error.code}: ${body.error.message}`;
              throw Object.assign(new Error(msg), { fatal: true });
            }
          } else {
            return body.result;
          }
        }
      } catch (err) {
        if (err.fatal) throw err;
        failure = err.message;
      }
      if (attempt >= maxRetries) throw new Error(`${method} failed after ${maxRetries} retries: ${failure}`);
      const wait = Math.min(maxBackoffMs, Math.max(retryAfterMs, backoffMs * 2 ** attempt));
      log(`retry ${attempt + 1}/${maxRetries} in ${wait} ms (${failure})`);
      await sleep(wait);
    }
  };
}

// ---------------------------------------------------------------- candles

function candleRows(result) {
  if (!result || result.status === 'no_data' || !Array.isArray(result.ticks)) return [];
  const rows = [];
  for (let i = 0; i < result.ticks.length; i++) {
    const row = [result.ticks[i], result.open[i], result.high[i], result.low[i], result.close[i], result.volume[i]];
    if (row.every((v) => typeof v === 'number' && Number.isFinite(v))) rows.push(row);
  }
  return rows;
}

/**
 * Fetch candles for slots [cursor, endExclusive) in non-overlapping windows of
 * at most 5,000 candles. Calls onPage(rows) with sorted, deduplicated rows
 * strictly newer than the previous page. Returns the number of rows emitted.
 */
async function fetchCandles(getJson, { instrument, resolution, step, cursor, endExclusive, onPage }) {
  let lastTs = cursor - 1;
  let count = 0;
  while (cursor < endExclusive) {
    const winEnd = Math.min(endExclusive - step, cursor + (MAX_CANDLES_PER_CALL - 1) * step);
    const result = await getJson('get_tradingview_chart_data', {
      instrument_name: instrument,
      start_timestamp: String(cursor),
      end_timestamp: String(winEnd),
      resolution,
    });
    const byTs = new Map();
    for (const row of candleRows(result)) {
      if (row[0] >= cursor && row[0] <= winEnd && row[0] > lastTs) byTs.set(row[0], row);
    }
    const rows = [...byTs.values()].sort((a, b) => a[0] - b[0]);
    if (rows.length) {
      onPage(rows);
      lastTs = rows[rows.length - 1][0];
      count += rows.length;
    }
    cursor = winEnd + step;
  }
  return count;
}

function loadCsvRows(filePath, header, minTs, maxTs) {
  if (!fs.existsSync(filePath)) return [];
  const rows = [];
  let prev = -Infinity;
  const width = header.split(',').length;
  for (const line of fs.readFileSync(filePath, 'utf8').split('\n').slice(1)) {
    const cols = line.split(',');
    // A torn final line (crash mid-append) fails these checks and is dropped.
    if (cols.length !== width) continue;
    const nums = cols.map(Number);
    if (!nums.every(Number.isFinite)) continue;
    if (nums[0] < minTs || nums[0] > maxTs || nums[0] <= prev) continue;
    prev = nums[0];
    rows.push(cols.join(','));
  }
  return rows;
}

async function processMonth(ctx, month) {
  const { out, manifest, step, getJson, log } = ctx;
  const first = alignUp(Math.max(month.start, ctx.from), step);
  const last = Math.min(month.end, alignDown(ctx.to, step)) - step;
  if (last < first) return null;
  const expected = (last - first) / step + 1;
  const file = `${month.key}.csv`;
  const finalPath = path.join(out, file);
  const entry = manifest.files[file];
  const entryOk = entry && fileSha(finalPath) === entry.sha256;

  if (entryOk && entry.from_ms <= first && entry.to_ms >= last) {
    log(`${month.key}: complete, skipped`);
    return { file, skipped: true, rows: entry.rows, gaps: entry.gaps };
  }

  // The part name carries the first slot, so a run with another --from never
  // resumes into a file that starts in the wrong place.
  const partPath = path.join(out, `${month.key}.${first}.csv.part`);
  let lines = [];
  if (fs.existsSync(partPath)) {
    lines = loadCsvRows(partPath, CANDLE_HEADER, first, last);
  } else if (entryOk && entry.from_ms <= first) {
    lines = loadCsvRows(finalPath, CANDLE_HEADER, first, last); // extend a month finished earlier
  }
  fs.writeFileSync(partPath, [CANDLE_HEADER, ...lines].join('\n') + '\n');

  let cursor = first;
  if (lines.length) {
    cursor = Number(lines[lines.length - 1].split(',')[0]) + step;
    log(`${month.key}: resuming at ${new Date(cursor).toISOString()} (${lines.length} rows on disk)`);
  }
  let rowCount = lines.length;
  await fetchCandles(getJson, {
    instrument: ctx.instrument,
    resolution: ctx.resolution,
    step,
    cursor,
    endExclusive: last + step,
    onPage: (rows) => {
      fs.appendFileSync(partPath, rows.map((r) => r.join(',')).join('\n') + '\n');
      rowCount += rows.length;
    },
  });

  // Month complete: only now does the final file appear (rename is atomic).
  const sha = sha256(fs.readFileSync(partPath));
  fs.renameSync(partPath, finalPath);
  const result = { rows: rowCount, expected, gaps: expected - rowCount, sha256: sha, from_ms: first, to_ms: last };
  manifest.files[file] = result;
  saveManifest(ctx);
  log(`${month.key}: ${rowCount} rows, ${result.gaps} gaps`);
  return { file, skipped: false, rows: rowCount, gaps: result.gaps };
}

// ---------------------------------------------------------------- funding

async function fetchFunding(getJson, { instrument, from, to }) {
  const byTs = new Map();
  let cursor = from;
  while (cursor < to) {
    const winEnd = Math.min(to - 1, cursor + FUNDING_WINDOW_MS);
    // The API window is (start, end], so start one ms early to keep a row at `cursor`.
    const result = await getJson('get_funding_rate_history', {
      instrument_name: instrument,
      start_timestamp: String(cursor - 1),
      end_timestamp: String(winEnd),
    });
    for (const r of Array.isArray(result) ? result : []) {
      if (r.timestamp >= from && r.timestamp < to) {
        byTs.set(r.timestamp, [r.timestamp, r.interest_8h, r.interest_1h, r.index_price, r.prev_index_price]);
      }
    }
    cursor = winEnd + 1;
  }
  return [...byTs.values()].sort((a, b) => a[0] - b[0]);
}

async function processFunding(ctx) {
  const { manifest, log } = ctx;
  const finalPath = ctx.fundingPath;
  const entry = manifest.funding;
  if (entry && fileSha(finalPath) === entry.sha256 && entry.from_ms <= ctx.from && entry.to_ms >= ctx.to) {
    log('funding: complete, skipped');
    return { skipped: true, rows: entry.rows };
  }
  const rows = await fetchFunding(ctx.getJson, { instrument: ctx.instrument, from: ctx.from, to: ctx.to });
  const content = [FUNDING_HEADER, ...rows.map((r) => r.join(','))].join('\n') + '\n';
  fs.mkdirSync(path.dirname(finalPath), { recursive: true });
  writeAtomic(finalPath, content);
  manifest.funding = {
    file: path.basename(finalPath),
    rows: rows.length,
    sha256: sha256(content),
    from_ms: ctx.from,
    to_ms: ctx.to,
  };
  saveManifest(ctx);
  log(`funding: ${rows.length} rows`);
  return { skipped: false, rows: rows.length };
}

// --------------------------------------------------------------- manifest

function loadManifest(out, instrument, resolution) {
  const p = path.join(out, 'manifest.json');
  if (!fs.existsSync(p)) return { version: 1, instrument, resolution, files: {} };
  const manifest = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (manifest.instrument !== instrument || manifest.resolution !== resolution) {
    throw new Error(
      `manifest.json in ${out} is for ${manifest.instrument}/${manifest.resolution}; use a different --out`
    );
  }
  manifest.files = manifest.files || {};
  return manifest;
}

function saveManifest(ctx) {
  const { manifest } = ctx;
  const files = Object.values(manifest.files);
  manifest.summary = {
    months: files.length,
    rows: files.reduce((a, f) => a + f.rows, 0),
    gaps: files.reduce((a, f) => a + f.gaps, 0),
  };
  manifest.source = 'Deribit public API (get_tradingview_chart_data, get_funding_rate_history)';
  writeAtomic(path.join(ctx.out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

// ------------------------------------------------------------------- main

async function run(options, deps = {}) {
  const step = RESOLUTION_MINUTES[options.resolution] * 60000;
  const log = deps.log || ((m) => console.log(m));
  const getJson = createClient({
    fetchImpl: deps.fetchImpl,
    sleep: deps.sleep,
    delayMs: options.delayMs,
    maxRetries: options.maxRetries,
    backoffMs: deps.backoffMs,
    log,
  });
  fs.mkdirSync(options.out, { recursive: true });
  const ctx = {
    out: options.out,
    fundingPath: path.join(path.dirname(path.resolve(options.out)), 'funding.csv'),
    instrument: options.instrument,
    resolution: options.resolution,
    from: options.from,
    to: options.to,
    step,
    getJson,
    log,
    manifest: loadManifest(options.out, options.instrument, options.resolution),
  };
  const months = [];
  for (const month of monthsInRange(options.from, options.to)) {
    const r = await processMonth(ctx, month);
    if (r) months.push(r);
  }
  let funding = null;
  if (options.funding && /-PERPETUAL$/.test(options.instrument)) funding = await processFunding(ctx);
  saveManifest(ctx);
  return { months, funding, summary: ctx.manifest.summary };
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(HELP);
    return;
  }
  const result = await run(options);
  const { rows, gaps, months } = result.summary;
  console.log(`done: ${rows} rows, ${gaps} gaps across ${months} month file(s)`);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { parseArgs, monthsInRange, createClient, fetchCandles, fetchFunding, run, MAX_CANDLES_PER_CALL };
