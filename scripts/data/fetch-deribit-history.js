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
const { datedPlan } = require('../../src/backtest/dateddata');
const { datedSpec } = require('../../src/backtest/datedfutures');
const holdout = require('../../src/backtest/holdout');

const BASE_URL = 'https://www.deribit.com/api/v2';
const MAX_CANDLES_PER_CALL = 5000;
const FUNDING_WINDOW_MS = 30 * 24 * 3600 * 1000; // 720 hourly rows, under the 744-row cap
const DAY_MS = 24 * 3600 * 1000;
const INSTRUMENT_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;
const DEFAULT_INSTRUMENT = 'BTC-PERPETUAL';
const CANDLE_HEADER = 'time_ms,open,high,low,close,volume';
const FUNDING_HEADER = 'time_ms,interest_8h,interest_1h,index_price,prev_index_price';
const RESOLUTION_MINUTES = {
  1: 1, 3: 3, 5: 5, 10: 10, 15: 15, 30: 30, 60: 60, 120: 120, 180: 180, 360: 360, 720: 720, '1D': 1440,
};

const HELP = `Usage: node scripts/data/fetch-deribit-history.js [options]

  --instrument <name>   default ${DEFAULT_INSTRUMENT}; uppercase letters, digits, _ and - only
  --instruments <a,b>   several instruments, fetched one after another (not with --instrument or --out)
  --resolution <res>    1 3 5 10 15 30 60 120 180 360 720 1D (default 1)
  --from <date|s|ms>    UTC, inclusive: ISO date or datetime, 10-digit epoch seconds or 13-digit
                        epoch milliseconds (default: the instrument's creation day, then the
                        first day that has data)
  --to <date|s|ms>      UTC, exclusive, same formats (default now)
  --out <dir>           default data/deribit/<instrument>/<resolution>/
  --delay-ms <n>        pause between requests (default 250)
  --max-retries <n>     retries on 429/5xx/network error (default 6)
  --no-funding          skip funding-rate history
  --dated               the Deribit dated BTC futures a research range needs, by the roll rule (docs/dated-futures.md):
                        needs --from and --to, 1-minute candles, no --instrument, --instruments or --out; each
                        contract is fetched for its own window (a day either side of its rolls) into
                        data/deribit/<contract>/1/, with no funding
  --help
`;

// ---------------------------------------------------------------- helpers

const alignDown = (ms, step) => Math.floor(ms / step) * step;
const alignUp = (ms, step) => Math.ceil(ms / step) * step;
const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/**
 * Accepts exactly three forms: an ISO date or datetime (no zone means UTC),
 * 13-digit epoch milliseconds, or 10-digit epoch seconds. Anything else,
 * including 11, 12 or 14+ digit numbers, is ambiguous and rejected.
 */
function parseTime(value, label) {
  const text = String(value).trim();
  let ms = NaN;
  if (/^\d{13}$/.test(text)) {
    ms = Number(text);
  } else if (/^\d{10}$/.test(text)) {
    ms = Number(text) * 1000;
  } else {
    const m = ISO_PATTERN.exec(text);
    if (m) {
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const day = new Date(Date.UTC(y, mo - 1, d));
      // Date.parse rolls 2024-02-31 into March; reject it instead.
      if (day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d) {
        const iso = text.replace(' ', 'T');
        ms = Date.parse(m[4] === undefined || m[7] !== undefined ? iso : `${iso}Z`);
      }
    }
  }
  if (!Number.isFinite(ms)) {
    throw new Error(
      `Invalid ${label}: ${value} ` +
        '(use an ISO date such as 2024-01-31, 10-digit epoch seconds or 13-digit epoch milliseconds)'
    );
  }
  return ms;
}

function validateInstrument(name) {
  if (typeof name !== 'string' || !INSTRUMENT_PATTERN.test(name)) {
    throw new Error(
      `Invalid instrument name: ${JSON.stringify(name)} ` +
        '(uppercase letters, digits, _ and - only, for example BTC-PERPETUAL)'
    );
  }
  return name;
}

function parseArgs(argv, now = Date.now()) {
  const raw = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (['help', 'no-funding', 'dated'].includes(key)) {
      raw[key] = true;
    } else if (eq !== -1) {
      raw[key] = arg.slice(eq + 1);
    } else {
      if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
      raw[key] = argv[++i];
    }
  }
  const known = [
    'help', 'no-funding', 'dated', 'instrument', 'instruments', 'resolution', 'from', 'to', 'out', 'delay-ms',
    'max-retries',
  ];
  for (const key of Object.keys(raw)) {
    if (!known.includes(key)) throw new Error(`Unknown option: --${key}`);
  }
  if (raw.instrument !== undefined && raw.instruments !== undefined) {
    throw new Error('Use either --instrument or --instruments, not both');
  }
  let instruments = [DEFAULT_INSTRUMENT];
  if (raw.instruments !== undefined) {
    instruments = [...new Set(String(raw.instruments).split(',').map((n) => n.trim()))];
    if (raw.out !== undefined && instruments.length > 1) {
      throw new Error('--out cannot be combined with several --instruments');
    }
  } else if (raw.instrument !== undefined) {
    instruments = [raw.instrument];
  }
  const resolution = String(raw.resolution || '1');
  if (!(resolution in RESOLUTION_MINUTES)) throw new Error(`Unsupported resolution: ${resolution}`);
  const from = raw.from === undefined ? null : parseTime(raw.from, '--from');
  const to = raw.to === undefined ? now : parseTime(raw.to, '--to');
  if (from !== null && to <= from) throw new Error('--to must be after --from');
  let windows;
  if (raw.dated) {
    if (raw.instrument !== undefined || raw.instruments !== undefined || raw.out !== undefined) {
      throw new Error('--dated cannot be combined with --instrument, --instruments or --out');
    }
    if (from === null || raw.to === undefined) throw new Error('--dated needs --from and --to');
    if (resolution !== '1') throw new Error('--dated fetches 1-minute candles only');
    holdout.assertRangeAllowed({ from, to, purpose: 'research' }); // research window only: never the holdout
    const plan = datedPlan(from, to);
    instruments = plan.contracts.map((c) => c.name);
    windows = Object.fromEntries(plan.contracts.map((c) => [c.name, { from: c.from, to: c.to }]));
  }
  instruments.forEach(validateInstrument);
  const instrument = instruments[0];
  const delayMs = raw['delay-ms'] === undefined ? 250 : Number(raw['delay-ms']);
  const maxRetries = raw['max-retries'] === undefined ? 6 : Number(raw['max-retries']);
  if (!(delayMs >= 0) || !Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new Error('--delay-ms and --max-retries must be non-negative numbers');
  }
  return {
    help: !!raw.help,
    funding: !raw['no-funding'],
    dated: !!raw.dated,
    windows,
    instrument,
    instruments,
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

async function fetchFundingWindow(getJson, { instrument, start, end }) {
  // The API window is (start, end], so start one ms early to keep a row at `start`.
  const result = await getJson('get_funding_rate_history', {
    instrument_name: instrument,
    start_timestamp: String(start - 1),
    end_timestamp: String(end),
  });
  const rows = [];
  for (const r of Array.isArray(result) ? result : []) {
    if (!r || typeof r !== 'object') continue;
    const row = [r.timestamp, r.interest_8h, r.interest_1h, r.index_price, r.prev_index_price];
    // Same rule as candles: numbers only, so a malformed row can never add columns or lines to the CSV.
    if (!row.every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    if (r.timestamp >= start && r.timestamp <= end) rows.push(row);
  }
  return rows;
}

async function fetchFunding(getJson, { instrument, from, to }) {
  const byTs = new Map();
  let cursor = from;
  while (cursor < to) {
    const winEnd = Math.min(to - 1, cursor + FUNDING_WINDOW_MS);
    for (const row of await fetchFundingWindow(getJson, { instrument, start: cursor, end: winEnd })) {
      byTs.set(row[0], row);
    }
    cursor = winEnd + 1;
  }
  return [...byTs.values()].sort((a, b) => a[0] - b[0]);
}

/** Existing funding file plus its coverage, or null when absent or no longer matching its sha256. */
function loadFundingState(ctx) {
  let entry;
  try {
    entry = JSON.parse(fs.readFileSync(ctx.fundingManifestPath, 'utf8'));
  } catch (err) {
    return null;
  }
  if (!entry || entry.instrument !== ctx.instrument || fileSha(ctx.fundingPath) !== entry.sha256) return null;
  const lines = loadCsvRows(ctx.fundingPath, FUNDING_HEADER, -Infinity, Infinity);
  return { lines, from_ms: entry.from_ms, to_ms: entry.to_ms };
}

function saveFundingState(ctx, state) {
  const content = [FUNDING_HEADER, ...state.lines].join('\n') + '\n';
  fs.mkdirSync(path.dirname(ctx.fundingPath), { recursive: true });
  writeAtomic(ctx.fundingPath, content);
  writeAtomic(
    ctx.fundingManifestPath,
    JSON.stringify(
      {
        version: 1,
        instrument: ctx.instrument,
        file: path.basename(ctx.fundingPath),
        rows: state.lines.length,
        sha256: sha256(content),
        from_ms: state.from_ms,
        to_ms: state.to_ms,
        source: 'Deribit public API (get_funding_rate_history)',
      },
      null,
      2
    ) + '\n'
  );
}

/**
 * Funding belongs to the instrument, not to a candle resolution: one file and
 * one manifest per instrument, shared by every resolution. The file covers one
 * contiguous range [from_ms, to_ms). A wider request extends it forward and/or
 * backward, saving after every window, so an interrupted run resumes from what
 * is on disk and a narrower request never shrinks it.
 */
async function processFunding(ctx) {
  const { getJson, log } = ctx;
  let state = loadFundingState(ctx);
  const existing = state ? state.lines.length : 0;
  if (!state) state = { lines: [], from_ms: ctx.from, to_ms: ctx.from };
  if (state.from_ms <= ctx.from && state.to_ms >= ctx.to) {
    log('funding: complete, skipped');
    return { skipped: true, rows: state.lines.length };
  }
  while (state.to_ms < ctx.to) {
    const end = Math.min(ctx.to - 1, state.to_ms + FUNDING_WINDOW_MS);
    const rows = await fetchFundingWindow(getJson, { instrument: ctx.instrument, start: state.to_ms, end });
    state = { lines: [...state.lines, ...rows.map((r) => r.join(','))], from_ms: state.from_ms, to_ms: end + 1 };
    saveFundingState(ctx, state);
  }
  while (state.from_ms > ctx.from) {
    const start = Math.max(ctx.from, state.from_ms - FUNDING_WINDOW_MS);
    const rows = await fetchFundingWindow(getJson, { instrument: ctx.instrument, start, end: state.from_ms - 1 });
    state = { lines: [...rows.map((r) => r.join(',')), ...state.lines], from_ms: start, to_ms: state.to_ms };
    saveFundingState(ctx, state);
  }
  log(`funding: ${state.lines.length} rows (${state.lines.length - existing} new)`);
  return { skipped: false, rows: state.lines.length };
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
  manifest.source = 'Deribit public API (get_tradingview_chart_data)';
  writeAtomic(path.join(ctx.out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}

// ------------------------------------------------------------- instrument

/** Confirms the instrument exists (public/get_instrument) and keeps the facts a backtest needs. */
async function fetchInstrumentInfo(getJson, instrument) {
  const r = await getJson('get_instrument', { instrument_name: instrument });
  const valid =
    r &&
    r.instrument_name === instrument &&
    Number.isFinite(r.tick_size) &&
    Number.isFinite(r.contract_size) &&
    Number.isFinite(r.creation_timestamp);
  if (!valid) throw new Error(`Unexpected get_instrument response for ${instrument}`);
  return {
    instrument_name: r.instrument_name,
    kind: r.kind,
    instrument_type: r.instrument_type === undefined ? null : r.instrument_type,
    inverse: r.instrument_type === undefined ? null : r.instrument_type === 'reversed',
    tick_size: r.tick_size,
    contract_size: r.contract_size,
    base_currency: r.base_currency,
    quote_currency: r.quote_currency,
    settlement_currency: r.settlement_currency,
    maker_commission: r.maker_commission,
    taker_commission: r.taker_commission,
    creation_timestamp: r.creation_timestamp,
    creation_date: new Date(r.creation_timestamp).toISOString().slice(0, 10),
    fetched_at: new Date().toISOString(),
    source: 'Deribit public API (get_instrument)',
  };
}

/**
 * A dated contract's facts from the repo's own rule (src/backtest/datedfutures.js): an expired contract is not in
 * `public/get_instruments`, so nothing is asked of the API. Not fetched, so there is no `fetched_at`.
 */
function datedInstrumentInfo(instrument) {
  const spec = datedSpec(instrument);
  return {
    instrument_name: spec.name,
    kind: spec.kind,
    instrument_type: 'reversed',
    inverse: spec.inverse,
    tick_size: spec.tickSize,
    contract_size: spec.contractSize,
    base_currency: spec.baseCurrency,
    quote_currency: spec.quoteCurrency,
    settlement_currency: spec.settlementCurrency,
    maker_commission: spec.makerFee,
    taker_commission: spec.takerFee,
    expiry_ms: spec.expiryMs,
    source: 'dated-futures rule (src/backtest/datedfutures.js), not fetched',
  };
}

/**
 * First day with candle data at or after `from`. Probes daily candles, at most
 * 5,000 days per call, so an instrument with a late start costs a few calls
 * instead of one per window at the requested resolution.
 */
async function findFirstDataDay(getJson, { instrument, from, to, log }) {
  let cursor = from;
  while (cursor < to) {
    const end = Math.max(cursor, Math.min(to - 1, cursor + (MAX_CANDLES_PER_CALL - 1) * DAY_MS));
    const result = await getJson('get_tradingview_chart_data', {
      instrument_name: instrument,
      start_timestamp: String(cursor),
      end_timestamp: String(end),
      resolution: '1D',
    });
    const rows = candleRows(result).filter((row) => row[0] >= cursor && row[0] <= end);
    if (rows.length) {
      const first = alignDown(Math.min(...rows.map((row) => row[0])), DAY_MS);
      if (first > from) log(`no data before ${new Date(first).toISOString().slice(0, 10)}, starting there`);
      return first;
    }
    cursor = end + 1;
  }
  throw new Error(`No candle data for ${instrument} before ${new Date(to).toISOString()}`);
}

function firstBarOf(out, files) {
  for (const file of files) {
    const lines = fs.readFileSync(path.join(out, file), 'utf8').split('\n');
    if (lines.length > 1 && lines[1]) return Number(lines[1].split(',')[0]);
  }
  return null;
}

// ------------------------------------------------------------------- main

async function run(options, deps = {}) {
  validateInstrument(options.instrument); // before any file or network access: the name is part of a path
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
  const info = options.dated
    ? datedInstrumentInfo(options.instrument)
    : await fetchInstrumentInfo(getJson, options.instrument);
  fs.mkdirSync(options.out, { recursive: true });
  const instrumentDir = path.dirname(path.resolve(options.out));
  writeAtomic(path.join(instrumentDir, 'instrument.json'), JSON.stringify(info, null, 2) + '\n');

  let from = options.from;
  if (from === null || from === undefined) {
    from = await findFirstDataDay(getJson, {
      instrument: options.instrument,
      from: alignDown(info.creation_timestamp, DAY_MS),
      to: options.to,
      log,
    });
  }
  if (options.to <= from) throw new Error('--to must be after --from');

  const ctx = {
    out: options.out,
    fundingPath: path.join(instrumentDir, 'funding.csv'),
    fundingManifestPath: path.join(instrumentDir, 'funding.manifest.json'),
    instrument: options.instrument,
    resolution: options.resolution,
    from,
    to: options.to,
    step,
    getJson,
    log,
    manifest: loadManifest(options.out, options.instrument, options.resolution),
  };
  const months = [];
  for (const month of monthsInRange(from, options.to)) {
    const r = await processMonth(ctx, month);
    if (r) months.push(r);
  }
  if (options.dated && months.every((m) => m.rows === 0)) {
    const hint = 'check the name against the quarterly rule (docs/dated-futures.md)';
    throw new Error(`no candles for ${options.instrument}: ${hint}`);
  }
  let funding = null;
  if (options.funding && /-PERPETUAL$/.test(options.instrument)) funding = await processFunding(ctx);
  const firstBar = firstBarOf(options.out, months.filter((m) => m.rows > 0).map((m) => m.file));
  if (firstBar !== null) ctx.manifest.first_bar_ms = firstBar;
  saveManifest(ctx);
  return { instrument: info, from, months, funding, firstBar, summary: ctx.manifest.summary };
}

/** Runs each instrument in sequence; an error stops the batch. */
async function runAll(options, deps = {}) {
  const log = deps.log || ((m) => console.log(m));
  const results = [];
  for (const instrument of options.instruments) {
    const out =
      options.instruments.length === 1
        ? options.out
        : path.join(options.root || path.join('data', 'deribit'), instrument, options.resolution);
    log(`== ${instrument}`);
    const window = (options.windows && options.windows[instrument]) || {};
    const result = await run({ ...options, ...window, instrument, out }, { ...deps, log });
    const { rows, gaps, months } = result.summary;
    log(`done ${instrument}: ${rows} rows, ${gaps} gaps across ${months} month file(s)`);
    results.push(result);
  }
  return results;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(HELP);
    return;
  }
  await runAll(options);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  parseTime,
  validateInstrument,
  monthsInRange,
  createClient,
  fetchCandles,
  fetchFunding,
  run,
  runAll,
  MAX_CANDLES_PER_CALL,
};
