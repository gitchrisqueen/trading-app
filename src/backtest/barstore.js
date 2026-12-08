/*
 * Bar store: loads 1-minute bars from the monthly CSV files that
 * scripts/data/fetch-deribit-history.js writes. See docs/backtest-data.md.
 *
 * Each file is read whole (one month is a few MB), hashed against the manifest, parsed
 * into preallocated typed arrays, then released, so several years fit in memory as
 * columns. No runtime dependency beyond Node built-ins.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MINUTE_MS = 60000;
const CSV_HEADER = 'time_ms,open,high,low,close,volume';
// A month of 1-minute data is 44,640 rows and about 2.5 MB; these caps are far above that.
const MAX_ROWS_PER_FILE = 5000000;
const MAX_TOTAL_ROWS = 20000000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
// CME futures marks (issue #442). See docs/futures-read-guard.md, "How a futures manifest is recognised".
const FUTURES_DATASET_PREFIX = 'cme-futures';
const FUTURES_ROOTS = ['ES', 'NQ', 'GC'];
const FUTURES_SYMBOL = /^(ES|NQ|GC)[FGHJKMNQUVXZ](\d{4}|\d{1,2})$/;

class BarStoreError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'BarStoreError';
        this.code = code;
    }
}

function parseBound(value, label, fallback) {
    if (value === undefined || value === null) return fallback;
    const ms = typeof value === 'number' ? value : Date.parse(value);
    if (!Number.isFinite(ms)) throw new BarStoreError('RANGE', `Invalid ${label}: ${value}`);
    return ms;
}

/**
 * Why a manifest is a CME futures one, or null. Five independent marks, any one is enough: a `dataset` field or a
 * `format` field the converter writes (futuresdata.js), a `root` field naming ES, NQ or GC, a contract `symbol`
 * field, or an ES, NQ or GC folder anywhere in the manifest's path (the converter's layout is
 * `<out>/<ROOT>/<SYMBOL>/manifest.json`).
 */
function futuresMark(manifest, manifestPath) {
    const startsCme = (v) => typeof v === 'string' && v.startsWith(FUTURES_DATASET_PREFIX);
    if (startsCme(manifest.dataset)) return `dataset "${manifest.dataset}"`;
    if (startsCme(manifest.format)) return `format "${manifest.format}"`;
    if (FUTURES_ROOTS.includes(manifest.root)) return `root "${manifest.root}"`;
    if (typeof manifest.symbol === 'string' && FUTURES_SYMBOL.test(manifest.symbol)) {
        return `symbol "${manifest.symbol}"`;
    }
    const folder = path.resolve(path.dirname(manifestPath)).split(path.sep).find((c) => FUTURES_ROOTS.includes(c));
    return folder === undefined ? null : `folder "${folder}"`;
}

function readManifest(manifestPath, allowFutures = false) {
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (error) {
        throw new BarStoreError('MANIFEST', `Cannot read manifest ${manifestPath}: ${error.message}`);
    }
    if (!manifest || typeof manifest.files !== 'object' || manifest.files === null) {
        throw new BarStoreError('MANIFEST', 'Manifest has no "files" object');
    }
    const mark = allowFutures ? null : futuresMark(manifest, manifestPath);
    if (mark !== null) {
        throw new BarStoreError(
            'FUTURES_GUARDED',
            `Manifest ${manifestPath} is a CME futures manifest (${mark}); read it with loadFuturesBars from ` +
                'src/backtest/futuresguard.js (docs/futures-read-guard.md)'
        );
    }
    if (String(manifest.resolution) !== '1') {
        throw new BarStoreError(
            'MANIFEST',
            `Manifest resolution is ${manifest.resolution}; 1-minute data is required`
        );
    }
    return manifest;
}

/** Selects manifest entries that overlap [from, to), oldest first, and checks each name. */
function selectFiles(manifest, from, to) {
    const selected = [];
    for (const [name, entry] of Object.entries(manifest.files)) {
        if (name !== path.basename(name) || !name.endsWith('.csv')) {
            throw new BarStoreError('MANIFEST', `Manifest file name must be a plain .csv name: ${name}`);
        }
        for (const key of ['rows', 'sha256', 'from_ms', 'to_ms']) {
            if (entry === null || typeof entry !== 'object' || entry[key] === undefined) {
                throw new BarStoreError('MANIFEST', `Manifest entry ${name} is missing "${key}"`);
            }
        }
        if (!Number.isSafeInteger(entry.rows) || entry.rows < 0 || entry.rows > MAX_ROWS_PER_FILE) {
            throw new BarStoreError(
                'MANIFEST',
                `Manifest entry ${name}: rows must be a whole number up to ${MAX_ROWS_PER_FILE}`
            );
        }
        if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) {
            throw new BarStoreError(
                'MANIFEST',
                `Manifest entry ${name}: sha256 must be 64 lowercase hex characters`
            );
        }
        if (!Number.isFinite(entry.from_ms) || !Number.isFinite(entry.to_ms) || entry.from_ms > entry.to_ms) {
            throw new BarStoreError(
                'MANIFEST',
                `Manifest entry ${name}: from_ms and to_ms must be numbers, from_ms <= to_ms`
            );
        }
        if (entry.to_ms >= from && entry.from_ms < to) selected.push({ name, entry });
    }
    selected.sort((a, b) => a.entry.from_ms - b.entry.from_ms);
    return selected;
}

/** Reads one CSV whole; any I/O problem or an oversize file becomes a BarStoreError. */
function readCsv(file, name) {
    try {
        if (fs.statSync(file).size > MAX_FILE_BYTES) {
            throw new BarStoreError('FORMAT', `${name} is larger than ${MAX_FILE_BYTES} bytes`);
        }
        return fs.readFileSync(file);
    } catch (error) {
        if (error instanceof BarStoreError) throw error;
        throw new BarStoreError('IO', `Cannot read ${name}: ${error.message}`);
    }
}

function sha256Hex(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * Loads 1-minute bars with `from <= time_ms < to`.
 *
 * @param {object} options
 * @param {string} options.manifestPath path to manifest.json; the CSV files sit beside it
 * @param {number|string} [options.from] epoch ms or date string, inclusive (default: all)
 * @param {number|string} [options.to] epoch ms or date string, exclusive (default: all)
 * @returns {{length: number, time: Float64Array, open: Float64Array, high: Float64Array,
 *   low: Float64Array, close: Float64Array, volume: Float64Array,
 *   meta: {files: string[], manifestGaps: number}}}
 * A CME futures manifest (ES, NQ, GC) is refused with code FUTURES_GUARDED; futuresguard.js reads those.
 * @throws {BarStoreError} on a bad manifest (code MANIFEST), an unreadable or missing file (IO), a sha256
 *   mismatch (SHA_MISMATCH), malformed or unsorted rows (FORMAT), or a bad or too large range (RANGE)
 */
function loadBars(options = {}) {
    return readBars(options, false);
}

/**
 * The reader behind loadBars, without the futures refusal. Only src/backtest/futuresguard.js may call it, after its
 * own check; a test fails if any other source file names it. Same options and result as loadBars.
 */
function loadBarsBehindFuturesGuard(options = {}) {
    return readBars(options, true);
}

function readBars({ manifestPath, from, to } = {}, allowFutures) {
    if (!manifestPath) throw new BarStoreError('MANIFEST', 'manifestPath is required');
    const fromMs = parseBound(from, 'from', -Infinity);
    const toMs = parseBound(to, 'to', Infinity);
    if (toMs <= fromMs) throw new BarStoreError('RANGE', '"to" must be after "from"');

    const dir = path.dirname(manifestPath);
    const files = selectFiles(readManifest(manifestPath, allowFutures), fromMs, toMs);
    const capacity = files.reduce((sum, f) => sum + f.entry.rows, 0);
    if (capacity > MAX_TOTAL_ROWS) {
        throw new BarStoreError(
            'RANGE',
            `Range holds ${capacity} rows; the limit is ${MAX_TOTAL_ROWS}. Load a narrower range`
        );
    }
    const cols = {
        time: new Float64Array(capacity),
        open: new Float64Array(capacity),
        high: new Float64Array(capacity),
        low: new Float64Array(capacity),
        close: new Float64Array(capacity),
        volume: new Float64Array(capacity),
    };

    let n = 0;
    let previous = -Infinity;
    let manifestGaps = 0;
    for (const { name, entry } of files) {
        const buffer = readCsv(path.join(dir, name), name);
        const actual = sha256Hex(buffer);
        if (actual !== entry.sha256) {
            throw new BarStoreError(
                'SHA_MISMATCH',
                `sha256 mismatch for ${name}: manifest ${entry.sha256}, file ${actual}`
            );
        }
        const lines = buffer.toString('utf8').split('\n');
        if (lines[0] !== CSV_HEADER) throw new BarStoreError('FORMAT', `${name}: unexpected header "${lines[0]}"`);
        let rows = 0;
        for (let i = 1; i < lines.length; i++) {
            if (lines[i] === '') continue;
            const f = lines[i].split(',');
            const t = Number(f[0]);
            const numeric = f.every((x) => x !== '' && Number.isFinite(Number(x)));
            if (f.length !== 6 || !numeric) {
                throw new BarStoreError('FORMAT', `${name} line ${i + 1}: malformed row`);
            }
            if (t % MINUTE_MS !== 0) {
                throw new BarStoreError('FORMAT', `${name} line ${i + 1}: time is not on a minute`);
            }
            if (t <= previous) {
                throw new BarStoreError('FORMAT', `${name} line ${i + 1}: time is not strictly increasing`);
            }
            previous = t;
            rows++;
            if (t < fromMs || t >= toMs) continue;
            cols.time[n] = t;
            cols.open[n] = Number(f[1]);
            cols.high[n] = Number(f[2]);
            cols.low[n] = Number(f[3]);
            cols.close[n] = Number(f[4]);
            cols.volume[n] = Number(f[5]);
            n++;
        }
        if (rows !== entry.rows) {
            throw new BarStoreError('FORMAT', `${name}: manifest says ${entry.rows} rows, file has ${rows}`);
        }
        manifestGaps += entry.gaps || 0;
    }

    const trim = (a) => (n === capacity ? a : a.slice(0, n));
    return {
        length: n,
        time: trim(cols.time),
        open: trim(cols.open),
        high: trim(cols.high),
        low: trim(cols.low),
        close: trim(cols.close),
        volume: trim(cols.volume),
        meta: { files: files.map((f) => f.name), manifestGaps },
    };
}

/** Yields each stored bar as `{time, open, high, low, close, volume}`, oldest first. */
function* iterateBars(store) {
    for (let i = 0; i < store.length; i++) {
        yield {
            time: store.time[i],
            open: store.open[i],
            high: store.high[i],
            low: store.low[i],
            close: store.close[i],
            volume: store.volume[i],
        };
    }
}

module.exports = { loadBars, loadBarsBehindFuturesGuard, iterateBars, BarStoreError, CSV_HEADER };
