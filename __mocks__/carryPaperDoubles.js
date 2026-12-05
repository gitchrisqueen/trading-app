/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Test doubles for the carry paper runner's injected dependencies (scripts/forward/carry-paper-interfaces.js). The
 * runner loads the real modules (src/forward/publicreader.js, ledger.js, paperaccount.js); these doubles only make
 * the unit tests fast and steerable in virtual time:
 *
 * - fakeClock: a virtual host clock and scheduler. Nothing waits in real time.
 * - fakeReader: the public data reader, `serverTime()`, `fundingRows({fromMs, toMs})`, `minuteBars({fromMs, toMs})`
 *   and `minuteBar(ms)`, with the reader's bounds (`fromMs < time_ms <= toMs` for rows, `[fromMs, toMs)` for bars),
 *   and the reader's own PublicReadError on a failed call. Each row and bar becomes readable at a virtual time, so a
 *   test can make the 08:00 row or the 08:00 bar arrive late.
 * - fakeLedgerStore: `createLedger({dir, point0})` and `openLedger({dir, expectedPoint0})` over in-memory folders,
 *   checking every record against the real ledger's allowlist (`KINDS` of src/forward/ledger.js) and refusing any
 *   line after `stopped`, so a test can prepare a ledger or change a line.
 * - fakePaperAccount: the real paper-account module, with every call recorded. It is not a stand-in.
 *
 * No network, no files. The integration test (__tests__/forward.carry-paper-integration.unit.test.js) uses the real
 * reader (with a fake fetch), the real ledger and the real paper-account module.
 */

const crypto = require('crypto');
const ledgerModule = require('../src/forward/ledger');
const paperAccount = require('../src/forward/paperaccount');
const publicReader = require('../src/forward/publicreader');

const MINUTE = 60000;
const HOUR = 3600000;

class HorizonReached extends Error {
    constructor(ms) {
        super(`the test horizon was reached at ${new Date(ms).toISOString()}`);
        this.name = 'HorizonReached';
    }
}

/**
 * A virtual clock. `sleepUntil(ms)` moves the time forward (never back) and records the wake time. Past `horizonMs`
 * it throws HorizonReached, which ends a test's run of the daily loop.
 */
function fakeClock(startMs, {horizonMs} = {}) {
    const state = {now: startMs};
    const sleeps = [];
    return {
        sleeps,
        now: () => state.now,
        advance(ms) {
            state.now += ms;
        },
        async sleepUntil(ms) {
            sleeps.push(ms);
            if (ms > state.now) {
                state.now = ms;
            }
            if (horizonMs !== undefined && state.now > horizonMs) {
                throw new HorizonReached(state.now);
            }
        },
    };
}

/** The reader's own error class: `new PublicReadError(message, retriable, code)`. */
function PublicReadError(message, retriable, code = retriable ? 'network' : 'bad-shape') {
    return new publicReader.PublicReadError(message, {retriable, code});
}

/**
 * The public data reader of section 5.3.
 * @param {Object} options
 * @param {Object} options.clock          a fakeClock
 * @param {Array<Object>} [options.rows]  `{time_ms, interest_1h, at?}`; `at` is when it becomes readable (host ms),
 *                                        by default 2 s after its stamp
 * @param {Array<Object>} [options.bars]  `{time_ms, open, close, at?}`; by default readable 61 s after its start
 * @param {number|function(number): number} [options.skewMs]  the exchange clock minus the host clock
 * @param {number|function(string, number, Object): number} [options.latencyMs]  virtual time each call takes, or a
 *                                        function of the method, the call's start time and its arguments
 * @param {function(string, Object, number): void} [options.onCall]  may throw, to fail a call
 */
function fakeReader({clock, rows, bars, rowRate, barPrice, rowAt: rowAtFn, barAt: barAtFn, skewMs = 0,
    latencyMs = 0, onCall} = {}) {
    const calls = [];
    // Generated series: a row every hour at rowRate(t), a bar every minute at barPrice(t) (null: no such bar)
    const gen = {
        rows: (fromMs, toMs) => {
            const out = [];
            for (let t = Math.ceil((fromMs + 1) / HOUR) * HOUR; t <= toMs; t += HOUR) {
                const rate = rowRate(t);
                if (rate !== null) {
                    out.push({time_ms: t, interest_1h: rate});
                }
            }
            return out;
        },
        bars: (fromMs, toMs) => {
            const out = [];
            for (let t = Math.ceil(fromMs / MINUTE) * MINUTE; t < toMs; t += MINUTE) {
                const p = barPrice(t);
                if (p !== null) {
                    out.push(typeof p === 'object' ? Object.assign({time_ms: t}, p) : {time_ms: t, open: p, close: p});
                }
            }
            return out;
        },
    };
    const rowSource = rows ? (f, t) => rows.filter(r => r.time_ms > f && r.time_ms <= t) : gen.rows;
    const barSource = bars ? (f, t) => bars.filter(b => b.time_ms >= f && b.time_ms < t) : gen.bars;
    if (!rows && !rowRate) {
        rows = [];
    }
    if (!bars && !barPrice) {
        bars = [];
    }
    const rowAt = (r) => (r.at !== undefined ? r.at : rowAtFn ? rowAtFn(r.time_ms) : r.time_ms + 2000);
    const barAt = (b) => (b.at !== undefined ? b.at : barAtFn ? barAtFn(b.time_ms) : b.time_ms + MINUTE + 1000);
    async function enter(method, args) {
        const now = clock.now();
        calls.push(Object.assign({method, now}, args));
        if (onCall) {
            onCall(method, args, now);
        }
        clock.advance(typeof latencyMs === 'function' ? latencyMs(method, now, args) : latencyMs);
        return now;
    }
    return {
        calls,
        rows,
        bars,
        async serverTime() {
            const now = await enter('serverTime', {});
            return {ms: now + (typeof skewMs === 'function' ? skewMs(now) : skewMs)};
        },
        async fundingRows({fromMs, toMs}) {
            const now = await enter('fundingRows', {fromMs, toMs});
            return rowSource(fromMs, toMs).filter(r => rowAt(r) <= now)
                .sort((a, b) => a.time_ms - b.time_ms)
                .map(r => ({time_ms: r.time_ms, interest_1h: r.interest_1h, interest_8h: 8 * r.interest_1h}));
        },
        async minuteBars({fromMs, toMs}) {
            const now = await enter('minuteBars', {fromMs, toMs});
            return barSource(fromMs, toMs).filter(b => barAt(b) <= now)
                .sort((a, b) => a.time_ms - b.time_ms)
                .map(b => ({time_ms: b.time_ms, open: b.open, close: b.close}));
        },
        async minuteBar(ms) {
            const now = await enter('minuteBar', {ms});
            const b = barSource(ms, ms + 1).find(x => x.time_ms === ms && barAt(x) <= now);
            return b ? {time_ms: b.time_ms, open: b.open, close: b.close} : null;
        },
    };
}

// ------------------------------------------------------------------ the ledger, with the real allowlists

const {APPROVAL_ID, KINDS} = ledgerModule;
const APPEND_KINDS = ledgerModule.APPENDABLE;
const ALERT_CODES = ['read-failed', 'skipped-day', 'late-row', 'missing-bar', 'clock-skew', 'restart', 'RL1', 'RL2',
    'RL4', 'RL5', 'OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6'];

/** The real ledger's allowlist: exactly the kind's keys, each passing its check. */
function checkFields(kind, record) {
    const spec = KINDS[kind];
    const want = Object.keys(spec).sort();
    const got = Object.keys(record || {}).sort();
    if (want.join() !== got.join()) {
        throw new Error(`${kind}: fields ${got.join(',')} are not the allowlist ${want.join(',')}`);
    }
    for (const k of want) {
        if (!spec[k](record[k])) {
            throw new Error(`${kind}.${k} ${JSON.stringify(record[k])} is outside its type or enum`);
        }
    }
}

const sha = (line) => crypto.createHash('sha256').update(JSON.stringify(line)).digest('hex');

/** The in-memory ledger of one state folder. */
function makeLedger(lines, calls) {
    return {
        lines,
        calls,
        append(kind, record) {
            calls.push({method: 'append', kind});
            if (!APPEND_KINDS.includes(kind)) {
                throw new Error(`append refuses the kind ${kind}`);
            }
            if (lines.length && lines[lines.length - 1].kind === 'stopped') {
                throw new Error('the ledger holds its stopped line; nothing can follow it');
            }
            checkFields(kind, record);
            const line = Object.assign({seq: lines.length, kind, prev: sha(lines[lines.length - 1])}, record);
            lines.push(line);
            return line;
        },
        firstLine() {
            calls.push({method: 'firstLine'});
            return lines[0] || null;
        },
        last(kind) {
            calls.push({method: 'last', kind});
            for (let i = lines.length - 1; i >= 0; i--) {
                if (lines[i].kind === kind) {
                    return lines[i];
                }
            }
            return null;
        },
        verifyChain() {
            calls.push({method: 'verifyChain'});
            for (let i = 1; i < lines.length; i++) {
                if (lines[i].prev !== sha(lines[i - 1]) || lines[i].seq !== i) {
                    return {ok: false, lines: lines.length, headSha256: null, firstBadSeq: i};
                }
            }
            return {ok: lines.length > 0 && lines[0].kind === 'point0', lines: lines.length,
                headSha256: lines.length ? sha(lines[lines.length - 1]) : null,
                firstBadSeq: lines.length && lines[0].kind === 'point0' ? null : 0};
        },
        records(kind) {
            calls.push({method: 'records', kind});
            return lines.filter(l => l.kind === kind);
        },
    };
}

/**
 * `createLedger` and `openLedger` over in-memory folders. `exists(dir)` tells whether a folder holds a ledger.
 * `folders` maps a folder to its lines, so a test can prepare a ledger or break its chain.
 */
function fakeLedgerStore() {
    const folders = new Map();
    const calls = [];
    return {
        folders,
        calls,
        exists: (dir) => folders.has(dir),
        createLedger({dir, point0}) {
            calls.push({method: 'createLedger', dir});
            if (folders.has(dir)) {
                throw new Error('ledger.jsonl exists');
            }
            checkFields('point0', point0);
            const lines = [Object.assign({seq: 0, kind: 'point0', prev: '0'.repeat(64)}, point0)];
            folders.set(dir, lines);
            return makeLedger(lines, calls);
        },
        openLedger({dir, expectedPoint0}) {
            calls.push({method: 'openLedger', dir, expectedPoint0});
            if (!folders.has(dir)) {
                throw new Error('no ledger.jsonl in that folder');
            }
            const first = folders.get(dir)[0];
            if (expectedPoint0 && Object.keys(KINDS.point0).some(k => first[k] !== expectedPoint0[k])) {
                throw new Error('the POINT0 line differs from the expected value');
            }
            return makeLedger(folders.get(dir), calls);
        },
        /** A ledger of folder `dir` (prepared by the test). */
        ledger(dir) {
            return makeLedger(folders.get(dir), calls);
        },
    };
}

// ------------------------------------------------------------------ the paper-account module

/** The real paper-account module (section 5.3), with every call recorded. */
function fakePaperAccount() {
    const calls = [];
    const wrap = (name) => (...args) => {
        calls.push({method: name});
        return paperAccount[name](...args);
    };
    return {calls, newAccount: wrap('newAccount'), applyFill: wrap('applyFill'), advance: wrap('advance'),
        snapshotOf: wrap('snapshotOf'), rebuild: wrap('rebuild')};
}

/** Hourly rows `(from, to]` at one rate. */
function hourlyRows(fromMs, toMs, rate, at) {
    const out = [];
    for (let t = fromMs + HOUR; t <= toMs; t += HOUR) {
        out.push(at === undefined ? {time_ms: t, interest_1h: rate} : {time_ms: t, interest_1h: rate, at});
    }
    return out;
}

/** 1-minute bars `[from, to)` at a price given by `price(ms)`, open equal to close. */
function minuteBarsAt(fromMs, toMs, price) {
    const out = [];
    for (let t = fromMs; t < toMs; t += MINUTE) {
        const p = typeof price === 'function' ? price(t) : price;
        out.push({time_ms: t, open: p, close: p});
    }
    return out;
}

module.exports = {fakeClock, HorizonReached, fakeReader, PublicReadError, fakeLedgerStore, fakePaperAccount,
    hourlyRows, minuteBarsAt, APPEND_KINDS, ALERT_CODES, APPROVAL_ID};
