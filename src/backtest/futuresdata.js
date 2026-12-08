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
const { outrightRootOf, isoDay } = require('./futuressymbology');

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

const describeIdentity = (v) => `${v.rawSymbol} (${v.instrumentClass}, ${v.asset})`;
const byFirst = (x, y) => (x.first < y.first ? -1 : x.first > y.first ? 1 : 0);
const barDrops = () => ({ unknown_instrument: 0, not_outright: 0, outside_life: 0 });
const settlementDrops = () => ({ ...barDrops(), other_version: 0 });

/**
 * The versions of one instrument id in time order (issue #483). CME reuses an instrument id once its instrument has
 * expired, so an id names one instrument only for that instrument's life. A version is one identity (raw_symbol,
 * instrument_class, asset) and starts at the first ts_recv of its records. Records may come in any order, but each
 * version's ts_recv range must not overlap another version's of the same id. So an identity that comes back after
 * another, two identities at one ts_recv, or two identities without a ts_recv column are refused: the version active
 * at a time would not be defined.
 */
function versionTimeline(id, versions, what) {
  const list = [...versions.values()];
  if (list.length > 1) {
    if (list[0].first === null) {
      fail('FORMAT', `${what}: instrument id ${id} has ${list.length} identities and no ts_recv column to order them`);
    }
    list.sort(byFirst);
    for (let i = 1; i < list.length; i++) {
      if (list[i].first <= list[i - 1].last) {
        fail('FORMAT', `${what}: instrument id ${id} has identities ${describeIdentity(list[i - 1])} and ` +
          `${describeIdentity(list[i])} with overlapping ts_recv ranges (an identity that comes back, or two at one ` +
          'time), so the version active at a time is not defined');
      }
    }
  }
  return list;
}

/**
 * The contract of one outright version. Issue #478's rule holds inside the version: when its records carry several
 * expirations, the one with the latest ts_recv wins, and each change is pushed to `changes`. Expirations it cannot
 * order (no ts_recv column, a shared ts_recv, a flip back) are refused.
 */
function outrightOf(id, { fixed, expirations }, changes, what) {
  const list = [...expirations].map(([ms, t]) => ({ ms, ...t }));
  if (list.length > 1) {
    if (list.some((e) => e.first === null)) {
      fail('FORMAT', `${what}: instrument id ${id} has two expirations and no ts_recv column to order them`);
    }
    list.sort(byFirst);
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
    changes.push({
      instrument_id: id,
      contract: symbol,
      old_expiration: new Date(list[i - 1].ms).toISOString(),
      new_expiration: new Date(list[i].ms).toISOString(),
      changed_at: isoOfNs(list[i].first),
    });
  }
  return { def: { symbol, ...fixed, expirationMs: latest.ms }, expirationNs: latest.ns };
}

/**
 * Outright futures from a definition CSV: a Map of unique contract name to
 * { symbol, rawSymbol, instrumentId, root, expirationMs, tickSize, pointValue, unitOfMeasure, currency }, where
 * `symbol` is the unique contract name (contractName) and `rawSymbol` the exchange's own. Spreads and every class
 * other than F are left out of the Map.
 *
 * Instrument ids are reused over time (issue #483), so the Map also carries `.versions`: a Map of instrument_id to its
 * versions in time order (versionTimeline), each { rawSymbol, instrumentClass, asset, start, def, expirationNs,
 * activation }. `start` is the version's first ts_recv (BigInt ns; null without a ts_recv column). `def` is the
 * contract above for an outright of a wanted root, else null. `activation` (BigInt ns or null) comes from an optional
 * `activation` column: the latest defined value among the version's records, the cautious bound. addBars and
 * loadSettlements map each row through `.versions` by its time. `.reused` is { count, everOutright }: the number of
 * ids with two or more versions, and each such id that was an outright (class F) in some version, with its versions.
 *
 * Inside one version, issue #478's rule holds (outrightOf), and every other field (tick size, unit of measure
 * quantity, unit, currency) must be the same in all its records, or the set is refused. Two outright versions with
 * one contract name (same raw symbol and year, a real ambiguity) are refused with both ids and expirations in the
 * message. The file is read one row at a time: per id only its versions are kept, never its rows.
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
  const byId = new Map(); // id -> Map(identity -> { rawSymbol, instrumentClass, asset, first, last, outright })
  for (const f of rowsOf(rest, header, what)) {
    const id = f[col.instrument_id];
    const root = f[col.asset];
    const symbol = f[col.raw_symbol];
    const instrumentClass = f[col.instrument_class];
    const tsRecv = col.ts_recv === undefined ? null : bigIntField(f[col.ts_recv], what, 'ts_recv');
    let versions = byId.get(id);
    if (versions === undefined) {
      versions = new Map();
      byId.set(id, versions);
    }
    const identity = `${symbol}|${instrumentClass}|${root}`;
    let version = versions.get(identity);
    if (version === undefined) {
      version = { rawSymbol: symbol, instrumentClass, asset: root, first: tsRecv, last: tsRecv, outright: null };
      versions.set(identity, version);
    } else if (tsRecv !== null) {
      if (tsRecv < version.first) version.first = tsRecv;
      if (tsRecv > version.last) version.last = tsRecv;
    }
    if (instrumentClass !== 'F' || !roots.includes(root)) continue;
    if (!SYMBOL_PATTERN.test(symbol) || !ROOT_PATTERN.test(root)) fail('FORMAT', `${what}: unsafe symbol or root`);
    const expiration = bigIntField(f[col.expiration], what, 'expiration');
    if (expiration >= UNDEFINED_TS) fail('FORMAT', `${what}: ${symbol} has no expiration`);
    const expirationMs = Number(expiration / NS_PER_MS);
    contractName(symbol, root, expirationMs, what);
    const fixed = {
      rawSymbol: symbol,
      instrumentId: id,
      root,
      tickSize: formatFixed(bigIntField(f[col.min_price_increment], what, 'min_price_increment')),
      pointValue: formatFixed(bigIntField(f[col.unit_of_measure_qty], what, 'unit_of_measure_qty')),
      unitOfMeasure: col.unit_of_measure === undefined ? '' : f[col.unit_of_measure],
      currency: f[col.currency],
    };
    if (version.outright === null) version.outright = { fixed, expirations: new Map(), activation: null };
    const entry = version.outright;
    for (const key of ['tickSize', 'pointValue', 'unitOfMeasure', 'currency']) {
      if (entry.fixed[key] !== fixed[key]) {
        fail('FORMAT', `${what}: instrument id ${id} changes ${key}, ${entry.fixed[key]} and ${fixed[key]}`);
      }
    }
    if (col.activation !== undefined) {
      const activation = bigIntField(f[col.activation], what, 'activation');
      if (activation < UNDEFINED_TS && (entry.activation === null || activation > entry.activation)) {
        entry.activation = activation;
      }
    }
    const seen = entry.expirations.get(expirationMs);
    if (seen === undefined) entry.expirations.set(expirationMs, { ns: expiration, first: tsRecv, last: tsRecv });
    else if (tsRecv !== null) {
      if (tsRecv < seen.first) seen.first = tsRecv;
      if (tsRecv > seen.last) seen.last = tsRecv;
    }
  }
  const out = new Map();
  out.expirationChanges = [];
  out.roots = roots;
  out.versions = new Map();
  out.reused = { count: 0, everOutright: [] };
  for (const [id, versions] of byId) {
    const timeline = versionTimeline(id, versions, what).map((v) => ({
      rawSymbol: v.rawSymbol, instrumentClass: v.instrumentClass, asset: v.asset, start: v.first,
      ...(v.outright === null ? { def: null, expirationNs: null, activation: null } :
        { ...outrightOf(id, v.outright, out.expirationChanges, what), activation: v.outright.activation }),
    }));
    out.versions.set(id, timeline);
    for (const { def } of timeline) {
      if (def === null) continue;
      const other = out.get(def.symbol);
      if (other !== undefined) {
        fail('FORMAT', `${what}: contract ${def.symbol} maps to two instrument ids: ${describeDef(other)} and ` +
          `${describeDef(def)}`);
      }
      out.set(def.symbol, def);
    }
    if (timeline.length < 2) continue;
    out.reused.count++;
    if (timeline.some((v) => v.instrumentClass === 'F')) {
      out.reused.everOutright.push({
        instrument_id: id,
        versions: timeline.map((v) => ({
          raw_symbol: v.rawSymbol, instrument_class: v.instrumentClass, asset: v.asset, start: isoOfNs(v.start),
          contract: v.def === null ? null : v.def.symbol,
        })),
      });
    }
  }
  return out;
}

/** The version of an id active at `at` (ns): the latest whose start is at or before it, else the first version. */
function versionAt(timeline, at) {
  let active = timeline[0];
  for (const v of timeline) if (v.start !== null && v.start <= at) active = v;
  return active;
}

/**
 * True when the span [from, to] (ns, both inclusive) overlaps an outright version's life: from its activation, when
 * the definitions give one, to its expiration. A later version is also bounded below by its start, because before it
 * the id belongs to the version before (versionAt). The first version of an id takes a span before its first record
 * when no activation says otherwise (docs/cme-futures-data.md, issue #483).
 */
const alive = (v, from, to) => (v.activation === null || v.activation <= to) && from <= v.expirationNs;

/** True when the symbology names the id an outright of a wanted root on the UTC day of `ts` (ns). */
function symbologyOutright(symbology, roots, id, ts) {
  const raw = symbology.lookup(id, Number(ts / NS_PER_MS));
  return raw !== undefined && roots.includes(outrightRootOf(raw));
}

/** One bar against the symbology (see addBars): true when an outright bar agrees, false for a dropped bar. */
function crossCheck(symbology, roots, id, ms, def, reason) {
  const day = isoDay(ms);
  const raw = symbology.lookup(id, ms);
  if (def !== null) {
    if (raw === undefined) {
      fail('FORMAT', `ohlcv-1m: instrument id ${id} on ${day}: definitions say ${def.rawSymbol}, ` +
        'the symbology has no mapping for that day');
    }
    if (raw !== def.rawSymbol) {
      fail('FORMAT', `ohlcv-1m: instrument id ${id} on ${day}: definitions say ${def.rawSymbol}, ` +
        `symbology says ${raw}`);
    }
    return true;
  }
  const root = raw === undefined ? null : outrightRootOf(raw);
  if (root !== null && roots.includes(root)) {
    fail('FORMAT', `ohlcv-1m: instrument id ${id} on ${day}: symbology says ${raw}, an outright, but the ` +
      `definitions drop the bar as ${reason}`);
  }
  return false;
}

/**
 * Adds the bars of one ohlcv-1m CSV to `acc` (a Map of contract name to { rows, fromMs, toMs }). Call it once per
 * chunk, in time order. Each bar goes to the version of its instrument_id active at its ts_event (issue #483), never
 * by raw symbol. A bar is dropped, counted in acc.dropped and by reason in acc.droppedBy, when its id has no
 * definition (unknown_instrument), the version is not an outright of a wanted root (not_outright), or the bar's minute
 * does not overlap the outright's life (outside_life). ts_event is taken as the bar START, which is the repo's time_ms
 * (verifyBarStart checks that on a sample).
 *
 * `symbology` (optional, from parseSymbology, issue #484) is a second source for the id to raw symbol mapping. With it,
 * every bar kept as an outright must have the same raw symbol in the symbology on its UTC day, or the conversion is
 * refused naming the id, the day and both symbols (also when the symbology has no entry for that day). A bar dropped
 * as unknown_instrument or not_outright is refused when the symbology names its id an outright of a wanted root on
 * that day, because the bar would be lost. A bar dropped as outside_life is not refused (the definitions' expiration
 * and activation are the rule for a life, issue #483), but it is counted in acc.outsideLifeInSymbology when the
 * symbology says its id is an outright of a wanted root that day, so a reader can see both sides. Bars checked are
 * counted in acc.crossChecked.
 */
function addBars(lines, defs, acc, symbology) {
  const what = 'ohlcv-1m';
  const { headerLine, rest } = splitHeader(lines);
  const header = readHeader(headerLine, ['ts_event', 'instrument_id', 'open', 'high', 'low', 'close', 'volume'], what);
  const col = header.index;
  acc.dropped = acc.dropped || 0;
  acc.droppedBy = acc.droppedBy || barDrops();
  for (const f of rowsOf(rest, header, what)) {
    const timeline = defs.versions.get(f[col.instrument_id]);
    const ts = bigIntField(f[col.ts_event], what, 'ts_event');
    const v = timeline === undefined ? undefined : versionAt(timeline, ts);
    const reason = v === undefined ? 'unknown_instrument' : v.def === null ? 'not_outright' :
      alive(v, ts, ts + NS_PER_MINUTE - 1n) ? null : 'outside_life';
    if (reason !== null) {
      if (symbology && (reason === 'unknown_instrument' || reason === 'not_outright')) {
        crossCheck(symbology, defs.roots, f[col.instrument_id], Number(ts / NS_PER_MS), null, reason);
      }
      const lifeCheck = symbology && reason === 'outside_life';
      if (lifeCheck && symbologyOutright(symbology, defs.roots, f[col.instrument_id], ts)) {
        acc.outsideLifeInSymbology = (acc.outsideLifeInSymbology || 0) + 1;
      }
      acc.dropped++;
      acc.droppedBy[reason]++;
      continue;
    }
    const def = v.def;
    if (symbology && crossCheck(symbology, defs.roots, f[col.instrument_id], Number(ts / NS_PER_MS), def, null)) {
      acc.crossChecked = (acc.crossChecked || 0) + 1;
    }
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
 * sorted by symbol and date. For each contract and session date the LAST settlement record counts (earlier ones are
 * preliminary); it is kept only if its final flag (stat_flags bit 0, value 1) is set. Counts the rest in `.notFinal`.
 * Each record goes to the version of its instrument_id active at its session (ts_ref, issue #483). When the file has a
 * ts_event column, the version active when the record was sent must be the same one, or the record is dropped
 * (other_version): it was sent after the id passed to another instrument. A record is also dropped when its id has no
 * definition, its version is not an outright, or its session day does not overlap the outright's life. Settlement
 * records dropped are counted by reason in `.dropped`.
 */
function loadSettlements(lines, defs) {
  const what = 'statistics';
  const { headerLine, rest } = splitHeader(lines);
  const header = readHeader(headerLine, ['ts_ref', 'instrument_id', 'stat_type', 'price', 'stat_flags'], what);
  const col = header.index;
  const last = new Map();
  const dropped = settlementDrops();
  for (const f of rowsOf(rest, header, what)) {
    if (f[col.stat_type] !== STAT_SETTLEMENT) continue;
    if (col.update_action !== undefined && f[col.update_action] === '2') continue;
    const ref = bigIntField(f[col.ts_ref], what, 'ts_ref');
    const timeline = defs.versions.get(f[col.instrument_id]);
    const v = timeline === undefined ? undefined : versionAt(timeline, ref);
    const sent = v === undefined || col.ts_event === undefined ? v :
      versionAt(timeline, bigIntField(f[col.ts_event], what, 'ts_event'));
    const reason = v === undefined ? 'unknown_instrument' : sent !== v ? 'other_version' :
      v.def === null ? 'not_outright' : alive(v, ref, ref + NS_PER_DAY - 1n) ? null : 'outside_life';
    if (reason !== null) {
      dropped[reason]++;
      continue;
    }
    const def = v.def;
    const day = new Date(Number(ref / NS_PER_DAY) * 86400000).toISOString().slice(0, 10);
    last.set(`${def.symbol}|${day}`, {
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
  kept.dropped = dropped;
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
      dropped_bar_rows_by_reason: bars.droppedBy || barDrops(),
      settlements: settlements.length,
      settlements_not_final: settlements.notFinal || 0,
      settlements_dropped: settlements.dropped || settlementDrops(),
    },
    reused_instrument_ids: {
      count: defs.reused ? defs.reused.count : 0,
      ever_outright: [...(defs.reused ? defs.reused.everOutright : [])].sort(
        (a, b) => a.instrument_id.length - b.instrument_id.length || a.instrument_id.localeCompare(b.instrument_id)
      ),
    },
    expiration_changes: [...(defs.expirationChanges || [])].sort(
      (a, b) => a.changed_at.localeCompare(b.changed_at) || a.instrument_id.localeCompare(b.instrument_id)
    ),
    symbology_cross_check: bars.symbologyFiles === undefined ? { status: 'not-run' } : {
      status: 'passed',
      source: 'batch symbology.json, mapping instrument_id to raw_symbol by date, independent of the definitions',
      outright_bars_checked: bars.crossChecked || 0,
      outside_life_bars_the_symbology_calls_outright: bars.outsideLifeInSymbology || 0,
      files: bars.symbologyFiles,
      file_status: bars.symbologyStatuses || {},
    },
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
