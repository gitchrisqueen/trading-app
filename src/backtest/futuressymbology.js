/*
 * Symbology cross-check for the CME futures converter (issue #484). The converter names every outright bar from the
 * time-versioned definitions (issue #483). A batch job's `<prefix>.symbology.json` is a second source: Databento's own
 * mapping between an instrument id and a raw symbol over date ranges, produced by symbology.resolve, not by the
 * definition schema. The converter compares the two for every outright bar and refuses on any disagreement.
 *
 * What the public docs confirm (https://databento.com/docs/standards-and-conventions/symbology, "Batch support files",
 * and https://databento.com/docs/api-reference-historical/symbology/symbology-resolve): the file holds the
 * symbology.resolve response, with the top-level fields result, symbols, stype_in, stype_out, start_date, end_date,
 * partial, not_found, message and status (0 OK, 1 partially resolved, 2 not found); `result` maps each requested symbol
 * to a list of { d0, d1, s } entries (a start date, an end date and the output symbol). NOT confirmed by the docs, so
 * verify at the first real run: whether d1 is exclusive (the docs sample chains d1 of one entry to d0 of the next, and
 * this parser reads [d0, d1)).
 * Confirmed on the real batch files (2026-12-08, #498, top-level fields only): a job requested with stype_in=parent
 * and stype_out=instrument_id returns status 1, message "Partially resolved", an empty not_found, and `partial` listing
 * the symbols that resolve for only part of the job's window (listed during it, or a calendar spread). `result` is
 * keyed by raw symbol, never by the parent symbol. So status 1 is accepted when not_found is empty and every partial
 * symbol also has a `result` entry; status 0 still needs empty lists.
 * The parser therefore accepts exactly two shapes and refuses everything else:
 *   - stype_out instrument_id: keys are raw symbols, s is an instrument id (the resolve example ESM2 to 3403);
 *   - stype_out raw_symbol: keys are instrument ids, s is a raw symbol.
 * The `symbology.csv` file is not read: its columns are not documented.
 */
'use strict';

const crypto = require('crypto');

const DAY_MS = 86400000;
const ID_PATTERN = /^\d{1,12}$/;
const RAW_PATTERN = /^[A-Z0-9]{1,8}(-[A-Z0-9]{1,8})?$/;
// The exchange's outright raw symbol: root, month code, year digit(s) (the same shape futuresdata.js reads).
const OUTRIGHT_RAW_PATTERN = /^([A-Z]{1,4})[FGHJKMNQUVXZ]\d{1,2}$/;

class SymbologyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SymbologyError';
    this.code = 'SYMBOLOGY';
  }
}

const refuse = (what, message) => {
  throw new SymbologyError(`${what}: ${message}`);
};

function parseDate(value, what, label) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value));
  const ms = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== value) {
    refuse(what, `${label} "${value}" is not a YYYY-MM-DD date`);
  }
  return ms;
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Parses the text of a `*.symbology.json` file. Returns { sha256, lookup(id, ms), idCount, entryCount }, where
 * lookup gives the raw symbol the file maps the instrument id to on the UTC day of `ms`, or undefined when no entry
 * covers that day. Fails closed (SymbologyError) on anything it does not expect: bad JSON, a status other than 0 or 1
 * (1 only with the message "Partially resolved", an empty not_found and every partial symbol present in result), a
 * message that does not match, symbols that did not resolve, an output type other than the two above, parent-symbol
 * keys, a malformed
 * entry, or two entries for one id and day that name different raw symbols.
 */
function parseSymbology(text, what = 'symbology') {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return refuse(what, 'is not JSON');
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) refuse(what, 'is not a JSON object');
  const partlyResolved = doc.status === 1;
  if (doc.status !== undefined && doc.status !== 0 && !partlyResolved) {
    refuse(what, `status is ${JSON.stringify(doc.status)}, not 0 (OK) or 1 (Partially resolved)`);
  }
  const expectedMessage = partlyResolved ? 'Partially resolved' : 'OK';
  if (doc.message !== undefined && doc.message !== expectedMessage) {
    refuse(what, `message is ${JSON.stringify(doc.message)}; status ${doc.status} needs ${expectedMessage}`);
  }
  if (doc.not_found !== undefined && (!Array.isArray(doc.not_found) || doc.not_found.length > 0)) {
    refuse(what, 'not_found is not an empty list: some symbols did not resolve');
  }
  if (partlyResolved) {
    // A parent job lists each symbol that resolves for part of the window under `partial`; each must have a result.
    if (!Array.isArray(doc.partial)) refuse(what, 'status is 1 but partial is not a list');
  } else if (doc.partial !== undefined && (!Array.isArray(doc.partial) || doc.partial.length > 0)) {
    refuse(what, 'partial is not an empty list: some symbols did not resolve for the whole range');
  }
  const idKeyed = doc.stype_out === 'raw_symbol';
  if (!idKeyed && doc.stype_out !== 'instrument_id') {
    refuse(what, `stype_out is ${JSON.stringify(doc.stype_out)}; expected instrument_id or raw_symbol`);
  }
  if (!doc.result || typeof doc.result !== 'object' || Array.isArray(doc.result)) refuse(what, 'has no result object');
  const partial = partlyResolved ? doc.partial : [];
  for (const symbol of partial) {
    if (typeof symbol !== 'string' || !Object.prototype.hasOwnProperty.call(doc.result, symbol)) {
      refuse(what, `partial symbol ${JSON.stringify(symbol)} has no entry in result`);
    }
  }
  const byId = new Map();
  let entryCount = 0;
  for (const [key, list] of Object.entries(doc.result)) {
    if (!(idKeyed ? ID_PATTERN : RAW_PATTERN).test(key)) {
      refuse(what, `result key "${key}" is not ${idKeyed ? 'an instrument id' : 'a raw symbol'} (a parent symbol ` +
        'such as ES.FUT carries no raw symbol, so it cannot cross-check the definitions)');
    }
    if (!Array.isArray(list) || list.length === 0) refuse(what, `result "${key}" is not a non-empty list`);
    for (const e of list) {
      if (!e || typeof e !== 'object' || typeof e.s !== 'string') refuse(what, `result "${key}" has a bad entry`);
      const id = idKeyed ? key : e.s;
      const raw = idKeyed ? e.s : key;
      if (!ID_PATTERN.test(id) || !RAW_PATTERN.test(raw)) {
        refuse(what, `result "${key}" has output "${e.s}", not ${idKeyed ? 'a raw symbol' : 'an instrument id'}`);
      }
      const from = parseDate(e.d0, what, `result "${key}" d0`);
      const to = parseDate(e.d1, what, `result "${key}" d1`);
      if (from >= to) refuse(what, `result "${key}" has d0 ${e.d0} that is not before d1 ${e.d1}`);
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push({ from, to, raw });
      entryCount++;
    }
  }
  for (const [id, list] of byId) {
    list.sort((a, b) => a.from - b.from);
    for (let i = 1; i < list.length; i++) {
      // Against every earlier entry, not only the previous one: a long entry can still cover a later short one.
      const clash = list.slice(0, i).find((e) => list[i].from < e.to && e.raw !== list[i].raw);
      if (clash !== undefined) {
        refuse(what, `instrument id ${id} maps to ${clash.raw} and ${list[i].raw} on ${isoDay(list[i].from)}`);
      }
    }
  }
  const lookup = (id, ms) => {
    const day = Math.floor(ms / DAY_MS) * DAY_MS;
    const hit = (byId.get(id) || []).find((e) => e.from <= day && day < e.to);
    return hit === undefined ? undefined : hit.raw;
  };
  return {
    sha256: crypto.createHash('sha256').update(text).digest('hex'), lookup, idCount: byId.size, entryCount,
    status: partlyResolved ? 1 : 0, partialCount: partial.length, notFoundCount: 0,
  };
}

/** The outright root a raw symbol names (ESZ5 gives ES), or null for a spread, an option or anything else. */
function outrightRootOf(raw) {
  const m = OUTRIGHT_RAW_PATTERN.exec(raw);
  return m === null ? null : m[1];
}

module.exports = { SymbologyError, parseSymbology, outrightRootOf, isoDay };
