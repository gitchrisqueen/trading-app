/*
 * CME futures data converter (issue #423). Turns Databento GLBX.MDP3 CSV text (ohlcv-1m, definition, statistics) into
 * the repo's 1-minute CSV, one directory per outright contract, plus definitions, final settlements and a manifest
 * with a sha256 per file. See docs/cme-futures-data.md.
 *
 * The raw CSV must be requested with fixed-point prices and integer nanosecond timestamps (pretty_px=false,
 * pretty_ts=false). Anything else is refused, so a price is never guessed. Everything here is pure except readLines
 * and writeDataset, which are the only file access.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MINUTE_MS = 60000;
const NS_PER_MS = 1000000n;
const NS_PER_MINUTE = 60000000000n;
const NS_PER_DAY = 86400000000000n;
const PRICE_SCALE = 1000000000n;
const UNDEFINED_TS = 1n << 62n; // Databento's undefined timestamp is 2^64 - 1; anything this large is unset
const STAT_SETTLEMENT = '3';
// Marker the generic bar loader refuses (barstore.js, issue #442); the top-level manifest's `format` carries it too.
const DATASET_ID = 'cme-futures-1';
const BAR_HEADER = 'time_ms,open,high,low,close,volume';
const DEFINITIONS_HEADER =
  'symbol,instrument_id,root,expiration_ms,tick_size,point_value,unit_of_measure,currency,raw_symbol';
const SETTLEMENTS_HEADER = 'symbol,instrument_id,session_date,settlement_price,stat_flags';
const SYMBOL_PATTERN = /^[A-Z0-9]{2,12}$/;
const ROOT_PATTERN = /^[A-Z]{1,4}$/;
const MONTH_CODES = 'FGHJKMNQUVXZ';
// The exchange's raw symbol: root, month code, then the year digit or digits CME reuses every ten years.
const RAW_CONTRACT_PATTERN = /^([A-Z]{1,4})([FGHJKMNQUVXZ])(\d{1,2})$/;

class FuturesDataError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'FuturesDataError';
    this.code = code;
  }
}

const fail = (code, message) => {
  throw new FuturesDataError(code, message);
};

/** Yields the lines of a file without reading it whole. */
function* readLines(filePath, chunkBytes = 1 << 20) {
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.alloc(chunkBytes);
  let rest = '';
  try {
    for (;;) {
      const n = fs.readSync(fd, buffer, 0, chunkBytes, null);
      if (n === 0) break;
      const parts = (rest + buffer.toString('utf8', 0, n)).split('\n');
      rest = parts.pop();
      yield* parts;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (rest !== '') yield rest;
}

/** Parses a header line into a column lookup and checks the named columns exist. */
function readHeader(line, required, what) {
  if (typeof line !== 'string' || line.includes('"')) fail('FORMAT', `${what}: the header is missing or quoted`);
  const names = line.replace(/\r$/, '').split(',');
  const index = {};
  names.forEach((name, i) => {
    index[name] = i;
  });
  for (const name of required) {
    if (index[name] === undefined) fail('FORMAT', `${what}: missing column "${name}"`);
  }
  return { index, width: names.length };
}

/** Yields the fields of each data line after the header, checking the width of every row. */
function* rowsOf(lines, header, what) {
  let n = 1;
  for (const raw of lines) {
    n++;
    const line = raw.replace(/\r$/, '');
    if (line === '') continue;
    if (line.includes('"')) fail('FORMAT', `${what} line ${n}: quoted fields are not supported`);
    const fields = line.split(',');
    if (fields.length !== header.width) fail('FORMAT', `${what} line ${n}: expected ${header.width} fields`);
    yield fields;
  }
}

function splitHeader(lines) {
  const iterator = lines[Symbol.iterator]();
  const first = iterator.next();
  return { headerLine: first.done ? null : first.value, rest: { [Symbol.iterator]: () => iterator } };
}

function bigIntField(value, what, name) {
  if (!/^-?\d+$/.test(value)) {
    fail('FORMAT', `${what}: ${name} must be an integer, got "${value}" (pretty_px or pretty_ts on?)`);
  }
  return BigInt(value);
}

/** A 1e-9 fixed-point integer as an exact decimal string. */
function formatFixed(big) {
  const negative = big < 0n;
  const abs = negative ? -big : big;
  const whole = abs / PRICE_SCALE;
  let frac = (abs % PRICE_SCALE).toString().padStart(9, '0');
  while (frac.endsWith('0')) frac = frac.slice(0, -1);
  return `${negative ? '-' : ''}${whole}${frac === '' ? '' : `.${frac}`}`;
}

/**
 * The unique contract name (issue #475): root, month code and the four-digit expiration year, such as ESZ2018. CME
 * reuses a raw symbol every ten years (ESZ8 is December 2018 and December 2028), so the raw symbol alone is not a key.
 * The raw symbol must be root + month code + 1 or 2 year digits, and its last year digit must be the last digit of the
 * expiration year, or the record is refused rather than named by a guess.
 */
function contractName(rawSymbol, root, expirationMs, what) {
  const m = RAW_CONTRACT_PATTERN.exec(rawSymbol);
  if (m === null || m[1] !== root) {
    fail('FORMAT', `${what}: ${rawSymbol} is not ${root}, a month code (${MONTH_CODES}) and a 1 or 2 digit year`);
  }
  const year = new Date(expirationMs).getUTCFullYear();
  if (year < 1000 || year > 9999 || String(year).slice(-m[3].length) !== m[3]) {
    fail('FORMAT', `${what}: ${rawSymbol} does not agree with its expiration ${new Date(expirationMs).toISOString()}`);
  }
  return `${root}${m[2]}${year}`;
}

const describeDef = (d) => `${d.instrumentId} (${d.rawSymbol}, expires ${new Date(d.expirationMs).toISOString()})`;
const isoOfNs = (ns) => new Date(Number(ns / NS_PER_MS)).toISOString();

/**
 * Outright futures from a definition CSV: Map of instrument_id to
 * { symbol, rawSymbol, instrumentId, root, expirationMs, tickSize, pointValue, unitOfMeasure, currency }, where
 * `symbol` is the unique contract name (contractName) and `rawSymbol` the exchange's own.
 * Spreads and every class other than F are left out.
 * One id may have several records, in any order (issue #478). When CME moves a contract's expiration, the record with
 * the latest ts_recv wins, and each change is listed in `.expirationChanges` (instrument_id, contract,
 * old_expiration, new_expiration, changed_at: the ts_recv of the first record that carries the new expiration).
 * Without a ts_recv column, or when expirations flip back and forth or share a ts_recv, the id is refused. Every
 * other field (raw symbol, asset, class, tick size, unit of measure quantity, unit, currency) must be the same in all
 * records of an id, or the set is refused. Two ids with one contract name (same raw symbol and year, a real
 * ambiguity) are refused with both ids and expirations in the message.
 * point_value is unit_of_measure_qty / 1e9 as Databento names it (docs/cme-futures-data.md says how to read it).
 */
function loadDefinitions(lines, roots) {
  const what = 'definition';
  const { headerLine, rest } = splitHeader(lines);
  const header = readHeader(headerLine, [
    'raw_symbol', 'instrument_id', 'expiration', 'min_price_increment', 'unit_of_measure_qty',
    'instrument_class', 'currency', 'asset',
  ], what);
  const col = header.index;
  const classes = new Map(); // id -> "asset/class", whether or not the record is kept
  const byId = new Map(); // id -> { fixed, expirations: Map(expirationMs -> { first, last }) }
  for (const f of rowsOf(rest, header, what)) {
    const id = f[col.instrument_id];
    const root = f[col.asset];
    const kind = `${root}/${f[col.instrument_class]}`;
    const knownKind = classes.get(id);
    if (knownKind !== undefined && knownKind !== kind) {
      fail('FORMAT', `${what}: instrument id ${id} changes asset or class, ${knownKind} and ${kind}`);
    }
    classes.set(id, kind);
    if (f[col.instrument_class] !== 'F' || !roots.includes(root)) continue;
    const symbol = f[col.raw_symbol];
    if (!SYMBOL_PATTERN.test(symbol) || !ROOT_PATTERN.test(root)) fail('FORMAT', `${what}: unsafe symbol or root`);
    const expiration = bigIntField(f[col.expiration], what, 'expiration');
    if (expiration >= UNDEFINED_TS) fail('FORMAT', `${what}: ${symbol} has no expiration`);
    const expirationMs = Number(expiration / NS_PER_MS);
    contractName(symbol, root, expirationMs, what);
    const tsRecv = col.ts_recv === undefined ? null : bigIntField(f[col.ts_recv], what, 'ts_recv');
    const fixed = {
      rawSymbol: symbol,
      instrumentId: id,
      root,
      tickSize: formatFixed(bigIntField(f[col.min_price_increment], what, 'min_price_increment')),
      pointValue: formatFixed(bigIntField(f[col.unit_of_measure_qty], what, 'unit_of_measure_qty')),
      unitOfMeasure: col.unit_of_measure === undefined ? '' : f[col.unit_of_measure],
      currency: f[col.currency],
    };
    let entry = byId.get(id);
    if (entry === undefined) {
      entry = { fixed, expirations: new Map() };
      byId.set(id, entry);
    }
    for (const key of Object.keys(fixed)) {
      if (entry.fixed[key] !== fixed[key]) {
        fail('FORMAT', `${what}: instrument id ${id} changes ${key}, ${entry.fixed[key]} and ${fixed[key]}`);
      }
    }
    const seen = entry.expirations.get(expirationMs);
    if (seen === undefined) entry.expirations.set(expirationMs, { first: tsRecv, last: tsRecv });
    else if (tsRecv !== null) {
      if (tsRecv < seen.first) seen.first = tsRecv;
      if (tsRecv > seen.last) seen.last = tsRecv;
    }
  }
  const out = new Map();
  out.expirationChanges = [];
  for (const [id, { fixed, expirations }] of byId) {
    const list = [...expirations].map(([ms, t]) => ({ ms, ...t }));
    if (list.length > 1) {
      if (list.some((e) => e.first === null)) {
        fail('FORMAT', `${what}: instrument id ${id} has two expirations and no ts_recv column to order them`);
      }
      list.sort((x, y) => (x.first < y.first ? -1 : x.first > y.first ? 1 : 0));
      for (let i = 1; i < list.length; i++) {
        if (list[i].first <= list[i - 1].last) {
          fail('FORMAT', `${what}: instrument id ${id} has expirations ` +
            `${new Date(list[i - 1].ms).toISOString()} and ${new Date(list[i].ms).toISOString()} with overlapping ` +
            'ts_recv ranges, so the latest is not defined');
        }
      }
    }
    const latest = list[list.length - 1];
    const symbol = contractName(fixed.rawSymbol, fixed.root, latest.ms, what);
    for (let i = 1; i < list.length; i++) {
      out.expirationChanges.push({
        instrument_id: id,
        contract: symbol,
        old_expiration: new Date(list[i - 1].ms).toISOString(),
        new_expiration: new Date(list[i].ms).toISOString(),
        changed_at: isoOfNs(list[i].first),
      });
    }
    out.set(id, { symbol, ...fixed, expirationMs: latest.ms });
  }
  const names = new Map();
  for (const d of out.values()) {
    const other = names.get(d.symbol);
    if (other !== undefined) {
      fail('FORMAT', `${what}: contract ${d.symbol} maps to two instrument ids: ${describeDef(other)} and ` +
        `${describeDef(d)}`);
    }
    names.set(d.symbol, d);
  }
  return out;
}

/**
 * Adds the bars of one ohlcv-1m CSV to `acc` (a Map of contract name to { rows, fromMs, toMs }). Each bar goes to the
 * contract of its instrument_id, never of a raw symbol. Call it once per chunk, in time order. A bar whose
 * instrument is not an outright in `defs` is dropped and counted in acc.dropped. ts_event is taken as the bar START,
 * which is the repo's time_ms (verifyBarStart checks that on a sample).
 */
function addBars(lines, defs, acc) {
  const what = 'ohlcv-1m';
  const { headerLine, rest } = splitHeader(lines);
  const header = readHeader(headerLine, ['ts_event', 'instrument_id', 'open', 'high', 'low', 'close', 'volume'], what);
  const col = header.index;
  acc.dropped = acc.dropped || 0;
  for (const f of rowsOf(rest, header, what)) {
    const def = defs.get(f[col.instrument_id]);
    if (def === undefined) {
      acc.dropped++;
      continue;
    }
    const ts = bigIntField(f[col.ts_event], what, 'ts_event');
    if (ts % NS_PER_MINUTE !== 0n) fail('FORMAT', `${what}: ${def.symbol} has a bar that is not on a minute`);
    const timeMs = Number(ts / NS_PER_MS);
    let entry = acc.get(def.symbol);
    if (entry === undefined) {
      entry = { rows: [], fromMs: timeMs, toMs: timeMs };
      acc.set(def.symbol, entry);
    } else if (timeMs <= entry.toMs) {
      fail('FORMAT', `${what}: ${def.symbol} time is not strictly increasing at ${timeMs}`);
    }
    const [o, h, l, c] = ['open', 'high', 'low', 'close'].map((k) => formatFixed(bigIntField(f[col[k]], what, k)));
    const volume = bigIntField(f[col.volume], what, 'volume');
    entry.rows.push(`${timeMs},${o},${h},${l},${c},${volume}`);
    entry.toMs = timeMs;
  }
  return acc;
}

/**
 * Final settlement prices from a statistics CSV: an array of { symbol, instrumentId, sessionDate, price, flags },
 * sorted by symbol and date. For each instrument and session date the LAST settlement record counts (earlier ones are
 * preliminary); it is kept only if its final flag (stat_flags bit 0, value 1) is set. Counts the rest in `.notFinal`.
 */
function loadSettlements(lines, defs) {
  const what = 'statistics';
  const { headerLine, rest } = splitHeader(lines);
  const header = readHeader(headerLine, ['ts_ref', 'instrument_id', 'stat_type', 'price', 'stat_flags'], what);
  const col = header.index;
  const last = new Map();
  for (const f of rowsOf(rest, header, what)) {
    const def = defs.get(f[col.instrument_id]);
    if (f[col.stat_type] !== STAT_SETTLEMENT || def === undefined) continue;
    if (col.update_action !== undefined && f[col.update_action] === '2') continue;
    const ref = bigIntField(f[col.ts_ref], what, 'ts_ref');
    const day = new Date(Number(ref / NS_PER_DAY) * 86400000).toISOString().slice(0, 10);
    last.set(`${def.instrumentId}|${day}`, {
      symbol: def.symbol,
      instrumentId: def.instrumentId,
      sessionDate: day,
      price: formatFixed(bigIntField(f[col.price], what, 'price')),
      flags: Number(f[col.stat_flags]),
    });
  }
  const all = [...last.values()];
  const kept = all.filter((r) => (r.flags & 1) === 1);
  kept.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.sessionDate.localeCompare(b.sessionDate));
  kept.notFinal = all.length - kept.length;
  return kept;
}

/**
 * Checks that bar time_ms is the bar START. `trades` are { timeMs, price } from a trades sample of the same window.
 * For every bar the trades inside [time_ms, time_ms + 1 minute) must give its open (first), close (last), high and
 * low. A bar stamped at its END fails this. Returns { ok, checked, mismatches } and needs at least one bar.
 */
function verifyBarStart(bars, trades) {
  const mismatches = [];
  let checked = 0;
  for (const bar of bars) {
    const inside = trades.filter((t) => t.timeMs >= bar.time_ms && t.timeMs < bar.time_ms + MINUTE_MS);
    if (inside.length === 0) continue;
    checked++;
    const prices = inside.map((t) => t.price);
    const same =
      inside[0].price === bar.open && inside[inside.length - 1].price === bar.close &&
      Math.max(...prices) === bar.high && Math.min(...prices) === bar.low;
    if (!same) mismatches.push(bar.time_ms);
  }
  return { ok: checked > 0 && mismatches.length === 0, checked, mismatches };
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/**
 * Writes the dataset under outDir:
 *   <root>/<contract name>/bars.csv and manifest.json (the format loadBars reads, resolution "1"),
 *   definitions.csv, settlements.csv, and a top-level manifest.json with the sha256 of every file above.
 * The caller makes sure outDir is under the gitignored data/ folder (the fetch script does). Files are written to a
 * staging folder beside outDir and renamed into place last, so a failure leaves no outDir that looks complete. A
 * non-empty outDir is refused (OUT_EXISTS). `fetch` (optional) is recorded in the manifest as provenance.
 */
function writeDataset({ outDir, defs, bars, settlements, source, fetch }) {
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) {
    fail('OUT_EXISTS', `${path.basename(outDir)} is not empty; move or delete it first`);
  }
  const staging = `${outDir}.tmp-${process.pid}`;
  fs.rmSync(staging, { recursive: true, force: true });
  try {
    const top = writeInto(staging, { defs, bars, settlements, source, fetch });
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.renameSync(staging, outDir);
    return top;
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

function writeInto(dir, { defs, bars, settlements, source, fetch }) {
  const outDir = dir;
  const files = {};
  const put = (rel, text, extra = {}) => {
    const target = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    files[rel] = { sha256: sha256(text), bytes: Buffer.byteLength(text), ...extra };
  };
  const bySymbol = new Map([...defs.values()].map((d) => [d.symbol, d]));
  const symbols = [...bars.keys()].sort();
  for (const symbol of symbols) {
    const def = bySymbol.get(symbol);
    const entry = bars.get(symbol);
    const csv = `${BAR_HEADER}\n${entry.rows.join('\n')}\n`;
    const rel = `${def.root}/${symbol}`;
    put(`${rel}/bars.csv`, csv, { rows: entry.rows.length });
    const local = {
      dataset: DATASET_ID,
      root: def.root,
      source,
      symbol,
      raw_symbol: def.rawSymbol,
      instrument_id: def.instrumentId,
      resolution: '1',
      files: {
        'bars.csv': {
          rows: entry.rows.length,
          sha256: files[`${rel}/bars.csv`].sha256,
          from_ms: entry.fromMs,
          to_ms: entry.toMs,
        },
      },
    };
    put(`${rel}/manifest.json`, `${JSON.stringify(local, null, 2)}\n`);
  }
  const sorted = [...defs.values()].sort(
    (a, b) => a.root.localeCompare(b.root) || a.expirationMs - b.expirationMs || a.symbol.localeCompare(b.symbol)
  );
  const defLines = sorted.map((d) =>
    [d.symbol, d.instrumentId, d.root, d.expirationMs, d.tickSize, d.pointValue, d.unitOfMeasure, d.currency,
      d.rawSymbol].join(',')
  );
  put('definitions.csv', `${DEFINITIONS_HEADER}\n${defLines.map((l) => `${l}\n`).join('')}`, { rows: defLines.length });
  const setLines = settlements.map((s) => [s.symbol, s.instrumentId, s.sessionDate, s.price, s.flags].join(','));
  put('settlements.csv', `${SETTLEMENTS_HEADER}\n${setLines.map((l) => `${l}\n`).join('')}`, { rows: setLines.length });
  const top = {
    format: DATASET_ID,
    source,
    bar_time: 'ts_event, the start of the 1-minute bar (UTC epoch ms)',
    summary: {
      contracts: symbols.length,
      bar_rows: symbols.reduce((n, s) => n + bars.get(s).rows.length, 0),
      dropped_bar_rows: bars.dropped || 0,
      settlements: settlements.length,
      settlements_not_final: settlements.notFinal || 0,
    },
    expiration_changes: [...(defs.expirationChanges || [])].sort(
      (a, b) => a.changed_at.localeCompare(b.changed_at) || a.instrument_id.localeCompare(b.instrument_id)
    ),
    ...(fetch === undefined ? {} : { fetch }),
    files,
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(top, null, 2)}\n`);
  return top;
}

module.exports = {
  FuturesDataError,
  readLines,
  loadDefinitions,
  addBars,
  loadSettlements,
  verifyBarStart,
  writeDataset,
  formatFixed,
  BAR_HEADER,
};
