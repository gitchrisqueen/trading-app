/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The ledger of the carry paper forward test: one append-only, hash-chained JSON Lines file (`ledger.jsonl`) with one
 * chain for every kind of record. Built to section 5.3 of docs/go-no-go/forward-test-carry-testnet.md ("The ledger")
 * and nothing else.
 *
 * Every line is one JSON object: `seq` (0 for the POINT0 line, then 1, 2, ...), `kind`, `prev` (the sha256 in hex of
 * the previous line's bytes without its newline, 64 zeros on line 0, the chaining of `eval/holdout-access.jsonl`),
 * then the kind's fields in the order of its allowlist below. Each kind has exactly the fields of section 5.3: a
 * missing key, an extra key, a non-finite number or a string outside its enum or pattern is refused. No kind holds free
 * text, so no path, host name, message or account identity can enter the file.
 *
 * The module reads the clock never and the network never: the exchange's time is passed in each record (`atMs`). It
 * requires only `fs`, `path` and `crypto` (the never-orders rule of the runner: no exchange client and no package).
 * It does not import `src/backtest/holdout.js` or `src/backtest/trials.js` for the chaining: both load `child_process`
 * and the research tooling, which the runner's module graph must not contain. The chaining is the same sha256 of the
 * line text, and `GENESIS_PREV` is the same 64 zeros as `holdout.GENESIS_PREV`.
 *
 * One writer. The module takes no lock: the runner's unit is the only process that appends. Two writers fork the chain;
 * the fork shows as BAD_CHAIN at the next open, and there is no repair or truncate. The runner must pass
 * `expectedPoint0` (the CARRY_FWD_POINT0 value) to every `openLedger` call, as section 5.3 requires.
 *
 * Every failure is a LedgerError with a fixed message that holds no path and no fragment of the file. After a failed
 * `append` the handle is not usable: stop, reopen the ledger, and never retry the append on the same handle.
 *
 *   code             meaning                                      response (section 3.3)
 *   BAD_KIND         unknown kind, or point0 given to append      runner bug: stop
 *   STOPPED          append after the `stopped` line              runner bug: stop
 *   BAD_RECORD       a record breaks its allowlist                runner bug: stop
 *   CHANGED          the file is not as this handle left it       OF2 (a second writer or tampering): stop
 *   SHORT_WRITE      the write did not complete                   OF2 if it follows a create: a half-written
 *                                                                 ledger.jsonl stays as the record; start a new
 *                                                                 attempt in a new state folder (section 3.3)
 *   EMPTY            no ledger, or no line                        OF5 at start, else OF2
 *   BAD_DIR          the state folder is not a private directory  OF4/OF5: fix the folder, new attempt if written
 *   BAD_FILE         the file is a symlink, not a regular file,   OF2
 *                    shared, not ours or cannot be opened
 *   BAD_CHAIN        the chain, an allowlist or a line is broken  OF2
 *   POINT0_MISMATCH  the POINT0 line differs from the expected    OF4
 *   EXISTS           createLedger found a ledger.jsonl            OF5: never overwrite
 *   IO               any other filesystem error (errno in text)   stop and report
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LEDGER_FILE = 'ledger.jsonl';
const GENESIS_PREV = '0'.repeat(64);
const APPROVAL_ID = 'ruling-279-2026-12-05';

class LedgerError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'LedgerError';
        this.code = code;
    }
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------- field checks (a check returns true when valid)

const isInt = (v) => Number.isSafeInteger(v);
const nat = (v) => isInt(v) && v >= 0;
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const pos = (v) => num(v) && v > 0;
const nonNeg = (v) => num(v) && v >= 0;
const bool = (v) => typeof v === 'boolean';
const orNull = (check) => (v) => v === null || check(v);
const oneOf = (...values) => (v) => values.includes(v);
const matches = (re) => (v) => typeof v === 'string' && re.test(v);
const listOf = (max, check) => (v) => Array.isArray(v) && v.length <= max && v.every(check);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype;
/** An object with exactly these keys, each passing its check. */
const exact = (spec) => (v) => isPlain(v) && Object.keys(v).length === Object.keys(spec).length &&
    Object.keys(spec).every((k) => Object.prototype.hasOwnProperty.call(v, k) && spec[k](v[k]));

const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const POINT0_ISO = /^\d{4}-\d{2}-\d{2}T08:00:00(\.000)?Z$/;
const ATTEMPT_ID = /^[a-z0-9-]{1,32}$/;
const OF_CODES = ['OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6'];
const RL_CODES = ['RL1', 'RL2', 'RL4', 'RL5'];
// Paper mode: RL3 is removed and RL6 is folded into the kill switch, so an operator stop names only a live limit or
// check (section 3); the ledger cannot record a cause the verdict table has no row for.
const STOP_CAUSE = /^(RL1|RL2|RL4|RL5|OF[1-6]|end|owner|operator:(RL1|RL2|RL4|RL5|OF[1-6]))$/;
/** The strings that `rebalanceDecision` returns (src/strategies/tsmom.js:164-175), and `coverage` for a skipped day. */
const REASONS = ['at target', 'direction change', 'outside band', 'inside band', 'coverage'];

/** Every kind's fields, in the order they are written. `seq`, `kind` and `prev` are added by the ledger. */
const KINDS = Object.freeze({
    // Line 0 only. Written by createLedger; it has no `atMs`, so that the line can equal the pre-registered value
    // (CARRY_FWD_POINT0) that is fixed before the exchange's clock at the write is known (section 5.3).
    point0: {
        point0Ms: nat, point0: matches(POINT0_ISO), attemptId: matches(ATTEMPT_ID), commit: matches(HEX40),
        configSha256: matches(HEX64), startingEquityBtc: oneOf(1), approvalId: oneOf(APPROVAL_ID), schema: oneOf(1),
    },
    decision: {
        atMs: nat, pointMs: nat, barMs: nat, price: pos, rowsUsed: nat, coverage: num, annualisedFunding: orNull(num),
        equityBtc: num, positionBefore: num, direction: oneOf(-1, 0, null), target: num,
        action: oneOf('trade', 'hold', 'skip'), reason: oneOf(...REASONS), orderAmount: nonNeg,
        side: oneOf('buy', 'sell', null),
        fundingRows: listOf(400, exact({time_ms: nat, interest_1h: num})), lastRowMs: orNull(nat), balanceBtc: num,
        retries: nat, clockSkewMs: num,
    },
    paperFill: {
        atMs: nat, cause: oneOf('rebalance', 'end', 'stop'), pointMs: orNull(nat), decisionSeq: orNull(nat),
        barMs: nat, laterBar: bool, side: oneOf('buy', 'sell'), amount: pos, open: pos, fillPrice: pos,
        slippageTicks: oneOf(2), tickSize: oneOf(0.5), feeRate: oneOf(0.00035), feeBtc: nonNeg, realizedBtc: num,
        positionAfter: num, averagePriceAfter: orNull(nonNeg), retries: nat,
    },
    snapshot: {
        atMs: nat, reason: oneOf('daily', 'end', 'stop', 'restart'), pointMs: orNull(nat), markBarMs: nat,
        markPrice: pos, balanceBtc: num, equityBtc: num, equityUsd: num, unrealizedBtc: num, positionUsd: num,
        averagePrice: orNull(nonNeg),
        realizedBtcCum: num, feesBtcCum: nonNeg, fundingBtcCum: num, fundingThroughMs: orNull(nat),
        pendingFundingHours: listOf(72, nat), peakEquityUsd: num, peakEquityBtc: num, drawdownUsd: num,
        drawdownBtc: num,
    },
    alert: {
        atMs: nat, code: oneOf('read-failed', 'skipped-day', 'late-row', 'missing-bar', 'clock-skew', 'restart',
            ...RL_CODES, ...OF_CODES),
        pointMs: orNull(nat), positionUsd: orNull(num), values: listOf(4, num),
    },
    stopped: {
        atMs: nat, cause: matches(STOP_CAUSE), positionUsd: num, closeFillSeq: orNull(nat),
        lastSnapshotSeq: orNull(nat),
    },
});

/** The kinds `append` writes. `point0` is excluded: only `createLedger` writes it. */
const APPENDABLE = Object.freeze(['decision', 'paperFill', 'snapshot', 'alert', 'stopped']);

const hasKind = (kind) => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS, kind);

/** The first problem of a record's fields, or null. The record holds the kind's fields only (no seq, kind, prev). */
function fieldProblem(kind, record, ignore = []) {
    const spec = KINDS[kind];
    if (!isPlain(record)) {
        return 'record is not a plain object';
    }
    const have = Object.keys(record).filter((k) => !ignore.includes(k));
    const extra = have.find((k) => !Object.prototype.hasOwnProperty.call(spec, k));
    if (extra !== undefined) {
        return `unexpected key ${JSON.stringify(extra.slice(0, 40))}`;
    }
    const missing = Object.keys(spec).find((k) => !Object.prototype.hasOwnProperty.call(record, k));
    if (missing !== undefined) {
        return `missing key "${missing}"`;
    }
    const bad = Object.keys(spec).find((k) => !spec[k](record[k]));
    return bad === undefined ? crossProblem(kind, record) : `invalid value for "${bad}"`;
}

/**
 * The rules between fields of one record (coordinator rulings, 2026-12-05): a snapshot's `pointMs` is null only on a
 * restart snapshot; an average price is null only when the account is flat.
 */
function crossProblem(kind, record) {
    if (kind === 'snapshot' && record.pointMs === null && record.reason !== 'restart') {
        return 'pointMs is null only on a restart snapshot';
    }
    if (kind === 'snapshot' && record.averagePrice === null && record.positionUsd !== 0) {
        return 'averagePrice is null only when the account is flat';
    }
    if (kind === 'paperFill' && record.averagePriceAfter === null && record.positionAfter !== 0) {
        return 'averagePriceAfter is null only when the fill leaves the account flat';
    }
    return null;
}

/**
 * The rule between a `stopped` line and the lines before it: `lastSnapshotSeq` is the newest snapshot's `seq`, or null
 * when no snapshot came before. `newestSnapshotSeq` is that seq, or null. One helper, used by `append` and by
 * `verifyChain`, so the write and the read cannot disagree.
 */
function stoppedProblem(record, newestSnapshotSeq) {
    return record.lastSnapshotSeq === newestSnapshotSeq ? null :
        'lastSnapshotSeq must be the newest snapshot\'s seq, or null when there is none';
}

/** The ordered line object for a validated record. */
function lineObject(seq, kind, prev, record) {
    const out = {seq, kind, prev};
    for (const k of Object.keys(KINDS[kind])) {
        out[k] = record[k];
    }
    return out;
}

function checkPoint0Time(record) {
    if (Date.parse(record.point0) !== record.point0Ms) {
        throw new LedgerError('point0 does not name the time of point0Ms', 'BAD_RECORD');
    }
}

/** Run a filesystem call; any error that is not a LedgerError becomes one, with the errno and no path. */
function io(fn, code = 'IO') {
    try {
        return fn();
    } catch (err) {
        if (err instanceof LedgerError) {
            throw err;
        }
        throw new LedgerError(`filesystem error ${err.code || 'unknown'}`, err.code === 'EEXIST' ? 'EXISTS' : code);
    }
}

/**
 * A copy of a record made of fresh primitives, arrays and plain objects, read once through property descriptors. An
 * accessor, a Proxy trap, a sparse array, a symbol key, a function, `undefined` or any `toJSON` (own or not
 * enumerable) is refused, so what is validated is exactly what is written.
 */
function plainCopy(value, depth = 0) {
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) {
        return value;
    }
    const fail = () => {
        throw new LedgerError('record holds something other than plain data', 'BAD_RECORD');
    };
    if (typeof value !== 'object' || depth > 4) {
        return fail();
    }
    const keys = Reflect.ownKeys(value);
    const dataOf = (key) => {
        const d = Object.getOwnPropertyDescriptor(value, key);
        return d && 'value' in d && d.enumerable ? d.value : fail();
    };
    if (Array.isArray(value)) {
        const length = Object.getOwnPropertyDescriptor(value, 'length').value;
        if (keys.length !== length + 1) {
            return fail();
        }
        return Array.from({length}, (unused, i) => plainCopy(dataOf(String(i)), depth + 1));
    }
    if (Object.getPrototypeOf(value) !== Object.prototype) {
        return fail();
    }
    const out = {};
    for (const key of keys) {
        if (typeof key !== 'string') {
            return fail();
        }
        Object.defineProperty(out, key, {value: plainCopy(dataOf(key), depth + 1), enumerable: true, writable: true,
            configurable: true});
    }
    return out;
}

// ---------------------------------------------------------------- reading

/** The ledger file must be a regular file with one link, private to its owner, and ours. */
function checkFileStat(st) {
    const mine = typeof process.getuid !== 'function' || st.uid === process.getuid();
    if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o077) !== 0 || !mine) {
        throw new LedgerError('ledger.jsonl is not a private regular file of this user', 'BAD_FILE');
    }
}

/**
 * Read the file through one descriptor opened without following a symlink (and without blocking on a FIFO), checked
 * with `fstat`. Returns null when it does not exist.
 */
function readFile(file) {
    if (fs.constants.O_NOFOLLOW === undefined) {
        throw new LedgerError('O_NOFOLLOW is not available on this platform', 'BAD_FILE');
    }
    let fd;
    try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (err) {
        if (err.code === 'ENOENT') {
            return null;
        }
        const why = err.code === 'ELOOP' ? 'ledger.jsonl is a symlink' : `cannot open ledger.jsonl (${err.code})`;
        throw new LedgerError(why, 'BAD_FILE');
    }
    try {
        const st = fs.fstatSync(fd);
        checkFileStat(st);
        return {text: fs.readFileSync(fd, 'utf8'), st};
    } catch (err) {
        return io(() => {
            throw err;
        }, 'BAD_FILE');
    } finally {
        fs.closeSync(fd);
    }
}

/** The lines of the file as text. A torn last line (no newline) is returned as is, flagged by `torn`. */
function readLines(file) {
    const read = readFile(file);
    if (read === null || read.text === '') {
        return {lines: [], torn: false, bytes: 0, st: read && read.st};
    }
    const parts = read.text.split('\n');
    const torn = parts[parts.length - 1] !== '';
    return {lines: torn ? parts : parts.slice(0, -1), torn, bytes: Buffer.byteLength(read.text), st: read.st};
}

function parseLine(text) {
    try {
        return JSON.parse(text);
    } catch (err) {
        throw new LedgerError('a ledger line is not valid JSON', 'BAD_CHAIN');
    }
}

/**
 * Check the whole file: the chain, the contiguous `seq`, the first line's kind and time, the `stopped` line only last,
 * every line's allowlist, and that every line is written exactly as `append` writes it (key order, number form, no
 * duplicate or `__proto__` key).
 * @returns {{ok: boolean, lines: number, headSha256: (string|null), firstBadSeq: (number|null), reason: (string|null)}}
 */
function checkLines({lines, torn}) {
    let prev = GENESIS_PREV;
    let newestSnapshotSeq = null;
    for (let i = 0; i < lines.length; i++) {
        const bad = (reason) => ({ok: false, lines: lines.length, headSha256: null, firstBadSeq: i, reason});
        if (torn && i === lines.length - 1) {
            return bad('the last line has no newline');
        }
        let entry;
        try {
            entry = JSON.parse(lines[i]);
        } catch (err) {
            return bad('not valid JSON');
        }
        if (!isPlain(entry) || entry.seq !== i || entry.prev !== prev || !hasKind(entry.kind)) {
            return bad('seq, prev or kind is wrong');
        }
        if ((i === 0) !== (entry.kind === 'point0')) {
            return bad('point0 is the first line and only the first line');
        }
        if (entry.kind === 'stopped' && i !== lines.length - 1) {
            return bad('stopped is not the last line');
        }
        const problem = fieldProblem(entry.kind, entry, ['seq', 'kind', 'prev']) ||
            (entry.kind === 'stopped' ? stoppedProblem(entry, newestSnapshotSeq) : null);
        if (problem) {
            return bad(problem);
        }
        if (entry.kind === 'snapshot') {
            newestSnapshotSeq = i;
        }
        if (JSON.stringify(lineObject(i, entry.kind, prev, entry)) !== lines[i]) {
            return bad('the line is not in the form append writes');
        }
        if (i === 0 && Date.parse(entry.point0) !== entry.point0Ms) {
            return bad('point0 does not name the time of point0Ms');
        }
        prev = sha256(lines[i]);
    }
    if (lines.length === 0) {
        return {ok: false, lines: 0, headSha256: null, firstBadSeq: 0, reason: 'the ledger is empty'};
    }
    return {ok: true, lines: lines.length, headSha256: prev, firstBadSeq: null, reason: null};
}

// ---------------------------------------------------------------- the ledger

class Ledger {
    constructor(dir, state) {
        this.dir = dir;
        this.file = path.join(dir, LEDGER_FILE);
        this._seq = state.lines;
        this._prev = state.headSha256;
        this._bytes = state.bytes;
        this._dev = state.dev;
        this._ino = state.ino;
        this._stopped = state.stopped;
    }

    /**
     * Add one record. Refuses `point0`, any unknown kind, and any record that is not exactly the kind's allowlist.
     * The record is copied once into plain data, and the copy is checked and written. The line is written whole with
     * one write, on a descriptor opened for append and never through a symlink, and flushed before this returns.
     * Refuses to write when the file is not the one, at the size, that this handle last left (another writer), and
     * after the `stopped` line.
     * @returns {Object} the line as written (`seq`, `kind`, `prev`, then the fields)
     */
    append(kind, record) {
        if (kind === 'point0' || !hasKind(kind)) {
            throw new LedgerError('cannot append this kind', 'BAD_KIND');
        }
        if (this._stopped) {
            throw new LedgerError('the ledger holds its stopped line; nothing can follow it', 'STOPPED');
        }
        const copy = plainCopy(record);
        const problem = fieldProblem(kind, copy);
        if (problem) {
            throw new LedgerError(`${kind}: ${problem}`, 'BAD_RECORD');
        }
        if (kind === 'stopped') {
            // `lastSnapshotSeq` names the newest snapshot, or is null when the run stopped before its first one.
            const lastSnapshot = this.last('snapshot');
            const stopProblem = stoppedProblem(copy, lastSnapshot === null ? null : lastSnapshot.seq);
            if (stopProblem) {
                throw new LedgerError(`stopped: ${stopProblem}`, 'BAD_RECORD');
            }
        }
        const text = JSON.stringify(lineObject(this._seq, kind, this._prev, copy));
        const data = Buffer.from(text + '\n');
        const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW;
        const fd = io(() => fs.openSync(this.file, flags), 'BAD_FILE');
        try {
            io(() => {
                const st = fs.fstatSync(fd);
                if (st.size !== this._bytes || st.dev !== this._dev || st.ino !== this._ino) {
                    throw new LedgerError('the ledger changed since this handle wrote to it', 'CHANGED');
                }
                if (fs.writeSync(fd, data) !== data.length) {
                    throw new LedgerError('short write to the ledger', 'SHORT_WRITE');
                }
                fs.fsyncSync(fd);
            });
        } finally {
            fs.closeSync(fd);
        }
        this._seq += 1;
        this._prev = sha256(text);
        this._bytes += data.length;
        this._stopped = kind === 'stopped';
        return JSON.parse(text);
    }

    /** The POINT0 line, parsed. */
    firstLine() {
        return parseLine(this.firstLineText());
    }

    /** The POINT0 line as written, without its newline. */
    firstLineText() {
        const {lines} = readLines(this.file);
        if (lines.length === 0) {
            throw new LedgerError('the ledger is empty', 'EMPTY');
        }
        return lines[0];
    }

    /** The newest record of a kind, or null. */
    last(kind) {
        const all = this.records(kind);
        return all.length ? all[all.length - 1] : null;
    }

    /** Every record of a kind, oldest first. A torn or invalid line is a BAD_CHAIN error. */
    records(kind) {
        if (!hasKind(kind)) {
            throw new LedgerError('unknown kind', 'BAD_KIND');
        }
        const {lines, torn} = readLines(this.file);
        if (torn) {
            throw new LedgerError('the last line has no newline', 'BAD_CHAIN');
        }
        return lines.map(parseLine).filter((entry) => entry.kind === kind);
    }

    /** @returns {{ok: boolean, lines: number, headSha256: (string|null), firstBadSeq: (number|null)}} */
    verifyChain() {
        const {ok, lines, headSha256, firstBadSeq} = checkLines(readLines(this.file));
        return {ok, lines, headSha256, firstBadSeq};
    }
}

/** The state folder: a real directory (created with mode 0700 when absent), not a symlink, ours, closed to others. */
function stateDir(dir, create) {
    if (typeof dir !== 'string' || dir === '') {
        throw new LedgerError('dir is required', 'BAD_DIR');
    }
    if (create) {
        io(() => fs.mkdirSync(dir, {recursive: true, mode: 0o700}), 'BAD_DIR');
    }
    const st = io(() => fs.lstatSync(dir), 'BAD_DIR');
    if (!st.isDirectory()) {
        throw new LedgerError('the state folder is not a directory or is a symlink', 'BAD_DIR');
    }
    if ((st.mode & 0o077) !== 0 || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
        throw new LedgerError('the state folder must have mode 0700 and belong to this user', 'BAD_DIR');
    }
}

/**
 * Create `<dir>/ledger.jsonl` with the POINT0 line. Fails when the file exists. The file is created exclusively, with
 * mode 0600, and never through a symlink; the folder must be mode 0700. A write that does not complete throws
 * SHORT_WRITE and leaves the file: see the table above.
 * @param {Object} options
 * @param {string} options.dir
 * @param {Object} options.point0  the fields of the POINT0 line (section 5.3), without seq, kind and prev
 */
function createLedger({dir, point0} = {}) {
    stateDir(dir, true);
    const copy = plainCopy(point0);
    const problem = fieldProblem('point0', copy);
    if (problem) {
        throw new LedgerError(`point0: ${problem}`, 'BAD_RECORD');
    }
    checkPoint0Time(copy);
    const text = JSON.stringify(lineObject(0, 'point0', GENESIS_PREV, copy));
    const data = Buffer.from(text + '\n');
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    const fd = io(() => fs.openSync(path.join(dir, LEDGER_FILE), flags, 0o600));
    let st;
    try {
        io(() => {
            if (fs.writeSync(fd, data) !== data.length) {
                throw new LedgerError('short write to the ledger', 'SHORT_WRITE');
            }
            fs.fsyncSync(fd);
            st = fs.fstatSync(fd);
        });
    } finally {
        fs.closeSync(fd);
    }
    return new Ledger(dir, {lines: 1, headSha256: sha256(text), bytes: data.length, dev: st.dev, ino: st.ino,
        stopped: false});
}

/**
 * Open an existing ledger: runs `verifyChain` and throws when it fails. With `expectedPoint0` (the POINT0 fields as an
 * object, or as the JSON text of the whole line or of its fields) it also requires the first line to equal it. The
 * runner always passes it (section 5.3); the module cannot know the value.
 */
function openLedger({dir, expectedPoint0} = {}) {
    stateDir(dir, false);
    const read = readLines(path.join(dir, LEDGER_FILE));
    if (!read.st) {
        throw new LedgerError('there is no ledger in the state folder', 'EMPTY');
    }
    const check = checkLines(read);
    if (!check.ok) {
        throw new LedgerError(`ledger chain check failed at seq ${check.firstBadSeq}: ${check.reason}`, 'BAD_CHAIN');
    }
    if (expectedPoint0 !== undefined && expectedPoint0 !== null) {
        const notPoint0 = new LedgerError('the expected POINT0 value is not a POINT0 record', 'POINT0_MISMATCH');
        let want;
        try {
            want = typeof expectedPoint0 === 'string' ? JSON.parse(expectedPoint0) : plainCopy(expectedPoint0);
        } catch (err) {
            throw notPoint0;
        }
        if (fieldProblem('point0', want, ['seq', 'kind', 'prev'])) {
            throw notPoint0;
        }
        if (JSON.stringify(lineObject(0, 'point0', GENESIS_PREV, want)) !== read.lines[0]) {
            throw new LedgerError('the POINT0 line differs from the expected value', 'POINT0_MISMATCH');
        }
    }
    const lastKind = parseLine(read.lines[read.lines.length - 1]).kind;
    return new Ledger(dir, {lines: check.lines, headSha256: check.headSha256, bytes: read.bytes, dev: read.st.dev,
        ino: read.st.ino, stopped: lastKind === 'stopped'});
}

module.exports = {
    createLedger, openLedger, LedgerError, KINDS, APPENDABLE, LEDGER_FILE, GENESIS_PREV, APPROVAL_ID, sha256,
};
