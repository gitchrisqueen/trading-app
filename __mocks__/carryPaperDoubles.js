/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Test doubles for the carry paper runner's injected dependencies (scripts/forward/carry-paper-interfaces.js),
 * built to section 5.3 of docs/go-no-go/forward-test-carry-testnet.md as merged (b74351b):
 *
 * - fakeClock: a virtual host clock and scheduler. Nothing waits in real time.
 * - fakeReader: the public data reader, `serverTime()`, `fundingRows({fromMs, toMs})`, `minuteBars({fromMs, toMs})`
 *   and `minuteBar(ms)`, with the bounds of section 5.3 (`fromMs < time_ms <= toMs` for rows, `[fromMs, toMs)` for
 *   bars), and a thrown PublicReadError with a boolean `retriable` on a failed call. Each row and bar becomes
 *   readable at a virtual time, so a test can make the 08:00 row or the 08:00 bar arrive late.
 * - fakeLedgerStore: `createLedger({dir, point0})` and `openLedger({dir})`, and the ledger calls `append`, `firstLine`,
 *   `last`, `verifyChain` and `records`, with every kind's field allowlist of section 5.3 checked exactly.
 * - fakePaperAccount: the paper-account module's five exports (`newAccount`, `applyFill`, `advance`, `snapshotOf`,
 *   `rebuild`), a small implementation of the section 1.5 rules, so the runner's wiring can be tested. The real
 *   module is lane B's (#345); the runner never computes the account itself.
 *
 * No network, no files.
 */

const crypto = require('crypto');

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

class PublicReadError extends Error {
    constructor(message, retriable) {
        super(message);
        this.name = 'PublicReadError';
        this.retriable = retriable;
    }
}

/**
 * The public data reader of section 5.3.
 * @param {Object} options
 * @param {Object} options.clock          a fakeClock
 * @param {Array<Object>} [options.rows]  `{time_ms, interest_1h, at?}`; `at` is when it becomes readable (host ms),
 *                                        by default 2 s after its stamp
 * @param {Array<Object>} [options.bars]  `{time_ms, open, close, at?}`; by default readable 61 s after its start
 * @param {number|function(number): number} [options.skewMs]  the exchange clock minus the host clock
 * @param {number} [options.latencyMs]    virtual time each call takes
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
        clock.advance(latencyMs);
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

// ------------------------------------------------------------------ the ledger, with the allowlists of section 5.3

const APPROVAL_ID = 'ruling-279-2026-12-05';
const REASONS = ['at target', 'direction change', 'outside band', 'inside band', 'coverage'];
const ALERT_CODES = ['read-failed', 'skipped-day', 'late-row', 'missing-bar', 'clock-skew', 'restart', 'RL1', 'RL2',
    'RL4', 'RL5', 'OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6'];
const STOP_CAUSE = /^(RL[1245]|OF[1-6]|end|owner|operator:(RL[1245]|OF[1-6]))$/;

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const numOrNull = (v) => v === null || num(v);
const int = (v) => Number.isInteger(v);
const intOrNull = (v) => v === null || int(v);
const oneOf = (list) => (v) => list.includes(v);
const bool = (v) => typeof v === 'boolean';

const FIELDS = {
    point0: {point0Ms: int, point0: (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\dT08:00:00(\.000)?Z$/.test(v),
        attemptId: (v) => typeof v === 'string' && /^[a-z0-9-]{1,32}$/.test(v),
        commit: (v) => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v),
        configSha256: (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v), startingEquityBtc: (v) => v === 1,
        approvalId: (v) => v === APPROVAL_ID, schema: (v) => v === 1},
    decision: {pointMs: int, barMs: int, price: num, rowsUsed: int, coverage: num, annualisedFunding: numOrNull,
        equityBtc: num, positionBefore: num, direction: oneOf([-1, 0, null]), target: num,
        action: oneOf(['trade', 'hold', 'skip']), reason: oneOf(REASONS), orderAmount: num,
        side: oneOf(['buy', 'sell', null]),
        fundingRows: (v) => Array.isArray(v) && v.every(r => r && Object.keys(r).sort().join() ===
            'interest_1h,time_ms' && int(r.time_ms) && num(r.interest_1h)),
        lastRowMs: intOrNull, balanceBtc: num, retries: int, clockSkewMs: num, atMs: int},
    paperFill: {cause: oneOf(['rebalance', 'end', 'stop']), pointMs: intOrNull, decisionSeq: intOrNull, barMs: int,
        laterBar: bool, side: oneOf(['buy', 'sell']), amount: num, open: num, fillPrice: num,
        slippageTicks: (v) => v === 2, tickSize: (v) => v === 0.5, feeRate: (v) => v === 0.00035, feeBtc: num,
        realizedBtc: num, positionAfter: num, averagePriceAfter: numOrNull, retries: int, atMs: int},
    snapshot: {reason: oneOf(['daily', 'end', 'stop', 'restart']), pointMs: intOrNull, markBarMs: int,
        markPrice: num, balanceBtc: num, equityBtc: num, equityUsd: num, unrealizedBtc: num, positionUsd: num,
        averagePrice: numOrNull, realizedBtcCum: num, feesBtcCum: num, fundingBtcCum: num,
        fundingThroughMs: intOrNull, pendingFundingHours: (v) => Array.isArray(v) && v.length <= 72 && v.every(int),
        peakEquityUsd: num, peakEquityBtc: num, drawdownUsd: num, drawdownBtc: num, atMs: int},
    alert: {code: oneOf(ALERT_CODES), pointMs: intOrNull, positionUsd: numOrNull,
        values: (v) => Array.isArray(v) && v.length <= 4 && v.every(num), atMs: int},
    stopped: {cause: (v) => typeof v === 'string' && STOP_CAUSE.test(v), positionUsd: num, closeFillSeq: intOrNull,
        lastSnapshotSeq: intOrNull, atMs: int},
};
const APPEND_KINDS = ['decision', 'paperFill', 'snapshot', 'alert', 'stopped'];

function checkFields(kind, record) {
    const spec = FIELDS[kind];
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
        openLedger({dir}) {
            calls.push({method: 'openLedger', dir});
            if (!folders.has(dir)) {
                throw new Error('no ledger.jsonl in that folder');
            }
            return makeLedger(folders.get(dir), calls);
        },
        /** A ledger of folder `dir` (prepared by the test). */
        ledger(dir) {
            return makeLedger(folders.get(dir), calls);
        },
    };
}

// ------------------------------------------------------------------ the paper-account module (section 1.5)

const TICK = 0.5;
const SLIPPAGE_TICKS = 2;
const TAKER = 0.00035;

function newAccount(startingEquityBtc) {
    return Object.freeze({balanceBtc: startingEquityBtc, positionUsd: 0, averagePrice: null, realizedBtcCum: 0,
        feesBtcCum: 0, fundingBtcCum: 0, fundingThroughMs: null, pendingFundingHours: []});
}

function applyFill(account, {side, amountUsd, bar, cause}) {
    if (!['buy', 'sell'].includes(side) || !(amountUsd > 0) || !bar || !['rebalance', 'end', 'stop'].includes(cause)) {
        throw new Error('applyFill: bad fill');
    }
    const fillPrice = bar.open + (side === 'buy' ? 1 : -1) * SLIPPAGE_TICKS * TICK;
    const feeBtc = TAKER * amountUsd / fillPrice;
    const signed = side === 'buy' ? amountUsd : -amountUsd;
    const pos = account.positionUsd;
    let realizedBtc = 0;
    let avg = account.averagePrice;
    if (pos === 0 || Math.sign(pos) === Math.sign(signed)) {
        const total = Math.abs(pos) + amountUsd;
        avg = total / ((pos === 0 ? 0 : Math.abs(pos) / avg) + amountUsd / fillPrice);
    } else {
        const closed = Math.min(Math.abs(pos), amountUsd);
        realizedBtc = (pos > 0 ? 1 : -1) * closed * (1 / avg - 1 / fillPrice);
        if (amountUsd > Math.abs(pos)) {
            avg = fillPrice;
        }
    }
    const positionAfter = pos + signed;
    const averagePriceAfter = positionAfter === 0 ? null : avg;
    const next = Object.freeze(Object.assign({}, account, {positionUsd: positionAfter,
        averagePrice: averagePriceAfter, balanceBtc: account.balanceBtc + realizedBtc - feeBtc,
        realizedBtcCum: account.realizedBtcCum + realizedBtc, feesBtcCum: account.feesBtcCum + feeBtc,
        fundingThroughMs: account.fundingThroughMs === null ? bar.time_ms + MINUTE : account.fundingThroughMs}));
    return {account: next, fill: {side, amount: amountUsd, open: bar.open, fillPrice, slippageTicks: SLIPPAGE_TICKS,
        tickSize: TICK, feeRate: TAKER, feeBtc, realizedBtc, positionAfter, averagePriceAfter}};
}

function advance(account, {fundingRows, bars, toMs}) {
    let a = Object.assign({}, account);
    if (a.fundingThroughMs === null) {
        a.fundingThroughMs = Math.floor(toMs / HOUR) * HOUR;
        a.pendingFundingHours = [];
        return Object.freeze(a);
    }
    const lastRow = fundingRows.length ? fundingRows[fundingRows.length - 1].time_ms : -Infinity;
    const rate = new Map(fundingRows.map(r => [r.time_ms, r.interest_1h]));
    const byHour = new Map();
    for (const b of bars) {
        const k = Math.floor(b.time_ms / HOUR) * HOUR;
        if (!byHour.has(k)) {
            byHour.set(k, []);
        }
        byHour.get(k).push(b);
    }
    let h = a.fundingThroughMs;
    let lastRate = 0;
    for (const r of fundingRows) {
        if (r.time_ms <= h) {
            lastRate = r.interest_1h;
        }
    }
    while (h + HOUR <= toMs) {
        let r;
        if (rate.has(h + HOUR)) {
            r = rate.get(h + HOUR);
            lastRate = r;
        } else if (lastRow > h + HOUR) {
            r = lastRate;
        } else {
            break;
        }
        for (const b of byHour.get(h) || []) {
            const received = -Math.sign(a.positionUsd) * r * Math.abs(a.positionUsd) / (60 * b.open);
            a.balanceBtc += received;
            a.fundingBtcCum += received;
        }
        h += HOUR;
    }
    a.fundingThroughMs = h;
    a.pendingFundingHours = [];
    for (let p = h; p + HOUR <= toMs; p += HOUR) {
        a.pendingFundingHours.push(p);
    }
    return Object.freeze(a);
}

function snapshotOf(account, {markPrice, markBarMs}) {
    const p = account.positionUsd;
    const unrealizedBtc = p === 0 ? 0 : p * (1 / account.averagePrice - 1 / markPrice);
    return {markBarMs, markPrice, balanceBtc: account.balanceBtc, equityBtc: account.balanceBtc + unrealizedBtc,
        unrealizedBtc, positionUsd: p, averagePrice: account.averagePrice, realizedBtcCum: account.realizedBtcCum,
        feesBtcCum: account.feesBtcCum, fundingBtcCum: account.fundingBtcCum,
        fundingThroughMs: account.fundingThroughMs, pendingFundingHours: account.pendingFundingHours.slice()};
}

function rebuild({point0, paperFills, fundingRows, bars, endMs}) {
    let a = newAccount(point0.startingEquityBtc);
    for (const f of paperFills.slice().sort((x, y) => x.barMs - y.barMs)) {
        a = advance(a, {fundingRows, bars, toMs: f.barMs});
        const bar = bars.find(b => b.time_ms === f.barMs);
        if (!bar) {
            throw new Error(`rebuild: no bar at ${f.barMs}`);
        }
        a = applyFill(a, {side: f.side, amountUsd: f.amount, bar, cause: f.cause}).account;
    }
    a = advance(a, {fundingRows, bars, toMs: endMs});
    return {account: a, series: []};
}

/** The paper-account module of section 5.3, with every call recorded. */
function fakePaperAccount() {
    const calls = [];
    const wrap = (name, fn) => (...args) => {
        calls.push({method: name});
        return fn(...args);
    };
    return {calls, newAccount: wrap('newAccount', newAccount), applyFill: wrap('applyFill', applyFill),
        advance: wrap('advance', advance), snapshotOf: wrap('snapshotOf', snapshotOf),
        rebuild: wrap('rebuild', rebuild)};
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
    hourlyRows, minuteBarsAt, FIELDS, APPEND_KINDS, ALERT_CODES, APPROVAL_ID};
