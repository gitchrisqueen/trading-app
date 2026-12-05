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
const STOP_CAUSE = /^(RL1|RL2|RL4|RL5|OF[1-6]|end|owner|operator:RL[0-9]{1,2}|operator:OF[1-6])$/;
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
        positionAfter: num, averagePriceAfter: nonNeg, retries: nat,
    },
    snapshot: {
        atMs: nat, reason: oneOf('daily', 'end', 'stop', 'restart'), pointMs: nat, markBarMs: nat, markPrice: pos,
        balanceBtc: num, equityBtc: num, equityUsd: num, unrealizedBtc: num, positionUsd: num, averagePrice: nonNeg,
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
        atMs: nat, cause: matches(STOP_CAUSE), positionUsd: num, closeFillSeq: orNull(nat), lastSnapshotSeq: nat,
    },
});

/** The kinds `append` writes. `point0` is excluded: only `createLedger` writes it. */
const APPENDABLE = Object.freeze(['decision', 'paperFill', 'snapshot', 'alert', 'stopped']);

const hasKind = (kind) => typeof kind === 'string' && Object.prototype.hasOwnProperty.call(KINDS, kind);

/** The first problem of a record's fields, or null. The record holds the kind's fields only (no seq, kind, prev). */
function fieldProblem(kind, record) {
    const spec = KINDS[kind];
    if (!isPlain(record)) {
        return 'record is not a plain object';
    }
    const have = Object.keys(record);
    const extra = have.find((k) => !Object.prototype.hasOwnProperty.call(spec, k));
    if (extra !== undefined) {
        return `unexpected key "${extra}"`;
    }
    const missing = Object.keys(spec).find((k) => !Object.prototype.hasOwnProperty.call(record, k));
    if (missing !== undefined) {
        return `missing key "${missing}"`;
    }
    const bad = Object.keys(spec).find((k) => !spec[k](record[k]));
    return bad === undefined ? null : `invalid value for "${bad}"`;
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

// ---------------------------------------------------------------- reading

/** The lines of the file as text. A torn last line (no newline) is returned as is, flagged by `torn`. */
function readLines(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') {
            return {lines: [], torn: false, bytes: 0};
        }
        throw err;
    }
    if (text === '') {
        return {lines: [], torn: false, bytes: 0};
    }
    const parts = text.split('\n');
    const torn = parts[parts.length - 1] !== '';
    return {lines: torn ? parts : parts.slice(0, -1), torn, bytes: Buffer.byteLength(text)};
}

/**
 * Check the whole file: the chain, the contiguous `seq`, the first line's kind, the `stopped` line only last, and
 * every line's allowlist.
 * @returns {{ok: boolean, lines: number, headSha256: (string|null), firstBadSeq: (number|null), reason: (string|null)}}
 */
function checkLines({lines, torn}) {
    let prev = GENESIS_PREV;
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
        const fields = Object.assign({}, entry);
        delete fields.seq;
        delete fields.kind;
        delete fields.prev;
        const problem = fieldProblem(entry.kind, fields);
        if (problem) {
            return bad(problem);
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
        this._stopped = state.stopped;
    }

    /**
     * Add one record. Refuses `point0`, any unknown kind, and any record that is not exactly the kind's allowlist.
     * The line is written whole with one write, on a descriptor opened for append and never through a symlink, and
     * flushed before this returns. Refuses to write when the file is not as this handle last left it (another
     * writer), and after the `stopped` line.
     * @returns {Object} the line as written (`seq`, `kind`, `prev`, then the fields)
     */
    append(kind, record) {
        if (kind === 'point0' || !hasKind(kind)) {
            throw new LedgerError(`cannot append kind ${JSON.stringify(String(kind))}`, 'BAD_KIND');
        }
        if (this._stopped) {
            throw new LedgerError('the ledger holds its stopped line; nothing can follow it', 'STOPPED');
        }
        const problem = fieldProblem(kind, record);
        if (problem) {
            throw new LedgerError(`${kind}: ${problem}`, 'BAD_RECORD');
        }
        const entry = lineObject(this._seq, kind, this._prev, record);
        const text = JSON.stringify(entry);
        const data = Buffer.from(text + '\n');
        const fd = fs.openSync(this.file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
        try {
            if (fs.fstatSync(fd).size !== this._bytes) {
                throw new LedgerError('the ledger changed since this handle wrote to it', 'CHANGED');
            }
            if (fs.writeSync(fd, data) !== data.length) {
                throw new LedgerError('short write to the ledger', 'SHORT_WRITE');
            }
            fs.fsyncSync(fd);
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
        return JSON.parse(this.firstLineText());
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

    /** Every record of a kind, oldest first. */
    records(kind) {
        if (!hasKind(kind)) {
            throw new LedgerError(`unknown kind ${JSON.stringify(String(kind))}`, 'BAD_KIND');
        }
        const out = [];
        for (const line of readLines(this.file).lines) {
            const entry = JSON.parse(line);
            if (entry.kind === kind) {
                out.push(entry);
            }
        }
        return out;
    }

    /** @returns {{ok: boolean, lines: number, headSha256: (string|null), firstBadSeq: (number|null)}} */
    verifyChain() {
        const {ok, lines, headSha256, firstBadSeq} = checkLines(readLines(this.file));
        return {ok, lines, headSha256, firstBadSeq};
    }
}

/** The state folder: a real directory (created with mode 0700 when absent), not a symlink, no access for others. */
function stateDir(dir, create) {
    if (typeof dir !== 'string' || dir === '') {
        throw new LedgerError('dir is required', 'BAD_DIR');
    }
    if (create) {
        fs.mkdirSync(dir, {recursive: true, mode: 0o700});
    }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory()) {
        throw new LedgerError('the state folder is not a directory or is a symlink', 'BAD_DIR');
    }
    if ((st.mode & 0o077) !== 0) {
        throw new LedgerError('the state folder must have mode 0700', 'BAD_DIR');
    }
}

/**
 * Create `<dir>/ledger.jsonl` with the POINT0 line. Fails when the file exists. The file is created exclusively, with
 * mode 0600, and never through a symlink; the folder must be mode 0700.
 * @param {Object} options
 * @param {string} options.dir
 * @param {Object} options.point0  the fields of the POINT0 line (section 5.3), without seq, kind and prev
 */
function createLedger({dir, point0} = {}) {
    stateDir(dir, true);
    const problem = fieldProblem('point0', point0);
    if (problem) {
        throw new LedgerError(`point0: ${problem}`, 'BAD_RECORD');
    }
    checkPoint0Time(point0);
    const text = JSON.stringify(lineObject(0, 'point0', GENESIS_PREV, point0));
    const data = Buffer.from(text + '\n');
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
    const fd = fs.openSync(path.join(dir, LEDGER_FILE), flags, 0o600);
    try {
        fs.writeSync(fd, data);
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    return new Ledger(dir, {lines: 1, headSha256: sha256(text), bytes: data.length, stopped: false});
}

/**
 * Open an existing ledger: runs `verifyChain` and throws when it fails. With `expectedPoint0` (the POINT0 fields as an
 * object, or as the JSON text of the whole line or of its fields) it also requires the first line to equal it.
 */
function openLedger({dir, expectedPoint0} = {}) {
    stateDir(dir, false);
    const file = path.join(dir, LEDGER_FILE);
    if (fs.lstatSync(file).isSymbolicLink()) {
        throw new LedgerError('ledger.jsonl is a symlink', 'BAD_DIR');
    }
    const read = readLines(file);
    const check = checkLines(read);
    if (!check.ok) {
        throw new LedgerError(`ledger chain check failed at seq ${check.firstBadSeq}: ${check.reason}`, 'BAD_CHAIN');
    }
    if (expectedPoint0 !== undefined && expectedPoint0 !== null) {
        let want = typeof expectedPoint0 === 'string' ? JSON.parse(expectedPoint0) : expectedPoint0;
        want = Object.assign({}, want);
        delete want.seq;
        delete want.kind;
        delete want.prev;
        if (fieldProblem('point0', want)) {
            throw new LedgerError('the expected POINT0 value is not a POINT0 record', 'POINT0_MISMATCH');
        }
        const got = JSON.parse(read.lines[0]);
        delete got.seq;
        delete got.kind;
        delete got.prev;
        if (JSON.stringify(lineObject(0, 'point0', GENESIS_PREV, want)) !==
            JSON.stringify(lineObject(0, 'point0', GENESIS_PREV, got))) {
            throw new LedgerError('the POINT0 line differs from the expected value', 'POINT0_MISMATCH');
        }
    }
    const lastKind = JSON.parse(read.lines[read.lines.length - 1]).kind;
    return new Ledger(dir, {lines: check.lines, headSha256: check.headSha256, bytes: read.bytes,
        stopped: lastKind === 'stopped'});
}

module.exports = {
    createLedger, openLedger, LedgerError, KINDS, APPENDABLE, LEDGER_FILE, GENESIS_PREV, APPROVAL_ID, sha256,
};
