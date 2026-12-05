/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner's daily loop (scripts/forward/carry-paper-loop.js, issue #338), in fake time with no
 * network, against doubles built to section 5.3 of docs/go-no-go/forward-test-carry-testnet.md: the first try at
 * 08:00:05, one try every 10 s until the last at or before 08:01:50, the exchange-clock check on every try, the
 * decision at 08:02:00 on the rows held, the decision recorded within 60 s, the fill read from 08:01:10 until 08:30,
 * the fill at the 08:00 bar's open through the paper-account module, nothing but the POINT0 line before point 0
 * (restarts included), the OF5 start check at point 0, restarts, missed days, the end at P, and #339's seams.
 */

const fs = require('fs');
const path = require('path');

const loop = require('../scripts/forward/carry-paper-loop');
const runner = require('../scripts/forward/carry-paper');
const D = require('../__mocks__/carryPaperDoubles');

const S = 1000;
const MINUTE = 60 * S;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const P0 = Date.parse('2026-12-09T08:00:00Z');
const CONFIG = runner.loadConfig(runner.CONFIG_PATH);
const POINT0_LINE = {point0Ms: P0, point0: '2026-12-09T08:00:00Z', attemptId: 'carry-paper-a1', commit: 'a'.repeat(40),
    configSha256: 'b'.repeat(64), startingEquityBtc: 1, approvalId: D.APPROVAL_ID, schema: 1};
const DIR = 'state';
const HIGH = 0.00001; // 8.76% a year: above the 5% entry threshold
const LOW = -0.00002;

/**
 * One attempt run until the horizon. `store` carries the ledger between runs (a restart). `reader` options go to
 * fakeReader; by default every hourly row exists at HIGH and every bar at 10,000 USD.
 */
async function attempt({start, horizon, store, reader = {}, hooks, paper, restart, offsetMs = 0,
    frozenCheck} = {}) {
    const clock = D.fakeClock(start, {horizonMs: horizon});
    const s = store || D.fakeLedgerStore();
    const opened = s.exists(DIR);
    const ledger = opened ? s.openLedger({dir: DIR}) : s.createLedger({dir: DIR, point0: POINT0_LINE});
    const r = D.fakeReader(Object.assign({clock, rowRate: () => HIGH, barPrice: () => 10000}, reader));
    const p = paper || D.fakePaperAccount();
    const out = [];
    const err = [];
    let code;
    try {
        code = await loop.runAttempt({config: CONFIG, reader: r, ledger, paper: p, clock, offsetMs,
            restart: restart === undefined ? opened : restart, hooks, frozenCheck, stdout: (l) => out.push(l),
            stderr: (l) => err.push(l)});
    } catch (e) {
        if (e.name !== 'HorizonReached') {
            throw e;
        }
        code = 'horizon';
    }
    return {code, store: s, lines: s.folders.get(DIR), reader: r, paper: p, clock, out, err};
}

const kinds = (lines) => lines.map(l => l.kind);
const ofKind = (lines, k) => lines.filter(l => l.kind === k);
const callsOf = (reader, method) => reader.calls.filter(c => c.method === method);

describe('before point 0: nothing but the POINT0 line', () => {
    test('the runner reads nothing and writes nothing until point 0', async () => {
        const r = await attempt({start: P0 - 2 * DAY, horizon: P0 - 1});
        expect(r.code).toBe('horizon');
        expect(kinds(r.lines)).toEqual(['point0']);
        expect(r.reader.calls).toEqual([]);
    });

    test('restarts included: three restarts before point 0 leave only the POINT0 line', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - 3 * DAY, horizon: P0 - 2 * DAY, store});
        for (const start of [P0 - 2 * DAY + HOUR, P0 - DAY, P0 - 10 * S]) {
            const r = await attempt({start, horizon: P0 - 1, store});
            expect(r.code).toBe('horizon');
            expect(r.reader.calls).toEqual([]);
        }
        expect(kinds(store.folders.get(DIR))).toEqual(['point0']);
    });

    test('a restart inside point 0\'s window before the decision writes nothing, and point 0 still decides',
        async () => {
            const store = D.fakeLedgerStore();
            await attempt({start: P0 - HOUR, horizon: P0 + 2 * S, store});
            const r = await attempt({start: P0 + 30 * S, horizon: P0 + HOUR, store});
            expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'decision', 'paperFill']);
        });
});

describe('a daily point: the reads, the snapshot, the decision and the fill (sections 1.4 and 1.5)', () => {
    const price = (t) => (t === P0 ? {open: 10010, close: 10030} : 10000);

    test('point 0: first try at 08:00:05; snapshot, then decision within 60 s; fill at the 08:00 bar\'s open',
        async () => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, reader: {barPrice: price}});
            expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'decision', 'paperFill']);
            const [snap] = ofKind(r.lines, 'snapshot');
            const [dec] = ofKind(r.lines, 'decision');
            const [fill] = ofKind(r.lines, 'paperFill');
            expect(r.reader.calls[0]).toEqual({method: 'serverTime', now: P0 + 5 * S});
            expect(snap).toMatchObject({reason: 'daily', pointMs: P0, markBarMs: P0 - MINUTE, markPrice: 10000,
                balanceBtc: 1, equityBtc: 1, equityUsd: 10000, positionUsd: 0, peakEquityBtc: 1, peakEquityUsd: 10000,
                drawdownBtc: 0, drawdownUsd: 0});
            expect(dec).toMatchObject({pointMs: P0, barMs: P0 - MINUTE, price: 10000, rowsUsed: 168, coverage: 1,
                equityBtc: 1, positionBefore: 0, direction: -1, target: -10000, action: 'trade',
                reason: 'direction change', orderAmount: 10000, side: 'sell', lastRowMs: P0, balanceBtc: 1, retries: 0,
                clockSkewMs: 0});
            expect(dec.fundingRows).toHaveLength(168);
            expect(dec.fundingRows[0]).toEqual({time_ms: P0 - 7 * DAY + HOUR, interest_1h: HIGH});
            // recorded within 60 s of the read that made it, and by 08:03:00
            expect(dec.atMs).toBeLessThanOrEqual(P0 + 5 * S + MINUTE);
            expect(dec.atMs).toBeLessThanOrEqual(P0 + 3 * MINUTE);
            expect(snap.seq).toBeLessThan(dec.seq);
            // the fill: the 08:00 bar's open, worsened by 2 ticks; never the 07:59 close
            expect(fill).toMatchObject({cause: 'rebalance', pointMs: P0, decisionSeq: dec.seq, barMs: P0,
                laterBar: false, side: 'sell', amount: 10000, open: 10010, fillPrice: 10009, slippageTicks: 2,
                tickSize: 0.5, feeRate: 0.00035, positionAfter: -10000, retries: 0});
            expect(fill.feeBtc).toBeCloseTo(0.00035 * 10000 / 10009, 15);
            // the fill read starts at 08:01:10 and asks for bars from 08:00
            const fillReads = callsOf(r.reader, 'minuteBars').filter(c => c.fromMs === P0);
            expect(fillReads[0]).toEqual({method: 'minuteBars', now: P0 + 70 * S, fromMs: P0,
                toMs: P0 + 30 * MINUTE});
            expect(r.paper.calls.map(c => c.method)).toEqual(['newAccount', 'advance', 'snapshotOf', 'snapshotOf',
                'applyFill']);
            expect(r.out).toEqual(['STATUS | carry-fwd | short | equity 1 BTC | trade']);
            expect(r.err).toEqual([]);
        });

    test('the decision read asks for 7 days of rows to the point and the bars of the 24 hours before it',
        async () => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR});
            expect(callsOf(r.reader, 'fundingRows')[0]).toMatchObject({fromMs: P0 - 7 * DAY, toMs: P0});
            expect(callsOf(r.reader, 'minuteBars')[0]).toMatchObject({fromMs: P0 - DAY, toMs: P0});
        });

    test('the next day reads bars from the first bar not yet charged, and holds (inside the band)', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR});
        expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'decision', 'paperFill', 'snapshot', 'decision']);
        const d1 = ofKind(r.lines, 'decision')[1];
        expect(d1).toMatchObject({pointMs: P0 + DAY, action: 'hold', positionBefore: -10000, side: null});
        const snap1 = ofKind(r.lines, 'snapshot')[1];
        expect(snap1.fundingBtcCum).toBeGreaterThan(0);
        // the first bar not yet charged is 08:00 of point 0, which is also 24 hours before the point
        const read1 = callsOf(r.reader, 'minuteBars').filter(c => c.toMs === P0 + DAY)[0];
        expect(read1.fromMs).toBe(P0);
        expect(snap1.fundingThroughMs).toBe(P0 + DAY);
        // the funding read is the frozen rule's window, exclusive below: (T - 7 d, T], 168 rows
        expect(callsOf(r.reader, 'fundingRows').filter(c => c.toMs === P0 + DAY)[0]).toMatchObject({
            fromMs: P0 + DAY - 7 * DAY, toMs: P0 + DAY});
        expect(d1.fundingRows).toHaveLength(168);
        expect(d1.fundingRows[0].time_ms).toBe(P0 + DAY - 7 * DAY + HOUR);
        expect(d1.lastRowMs).toBe(P0 + DAY);
    });

    test('ruling 3: the 08:00 row first readable at 08:01:48 is decided at the final try, exactly 08:01:50',
        async () => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR,
                reader: {rowAt: (t) => (t === P0 ? P0 + 108 * S : t + 2 * S)}});
            const [dec] = ofKind(r.lines, 'decision');
            expect(dec).toMatchObject({rowsUsed: 168, lastRowMs: P0, retries: 11, atMs: P0 + 110 * S});
        });

    test('ruling 3 with slow reads: grid slots passed during a try are skipped; the final try is late by at most one '
        + 'request', async () => {
        // each call takes 4 s, so a try (server time, rows, bars) takes 12 s; the exchange clock reads 2 s behind
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, reader: {latencyMs: 4 * S,
            rowAt: (t) => (t === P0 ? Infinity : t + 2 * S)}});
        const tries = callsOf(r.reader, 'serverTime').filter(c => c.now < P0 + HOUR).map(c => c.now - P0);
        // host times; in exchange time the grid tries are 08:00:05, :25, :45, 08:01:05, :25, :45, and the final try
        // is at 08:01:50
        expect(tries).toEqual([5, 27, 47, 67, 87, 107, 112].map(x => x * S));
        // the 08:01:45 try made no request after 08:01:45 (#371): its server time returned at 08:01:49, and it read
        // no rows and no bars, so the final try was not held up past 08:01:50
        const after107 = r.reader.calls.filter(c => c.now > P0 + 107 * S && c.now < P0 + 112 * S);
        expect(after107).toEqual([]);
        const dec = ofKind(r.lines, 'decision')[0];
        expect(dec).toMatchObject({rowsUsed: 167, retries: 6});
        expect(dec.atMs).toBeLessThanOrEqual(P0 + 3 * MINUTE);
    });

    test('a start after 08:01:50 makes no try that day', async () => {
        const r = await attempt({start: P0 + 111 * S, horizon: P0 + HOUR});
        expect(callsOf(r.reader, 'serverTime')).toEqual([]);
        expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'read-failed', pointMs: P0})]);
    });

    test('the 08:00 row arrives late: the runner decides at the first try that holds it', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR,
            reader: {rowAt: (t) => (t === P0 ? P0 + 40 * S : t + 2 * S)}});
        const [dec] = ofKind(r.lines, 'decision');
        expect(callsOf(r.reader, 'serverTime').map(c => c.now - P0)).toEqual([5, 15, 25, 35, 45].map(x => x * S));
        expect(dec).toMatchObject({retries: 4, rowsUsed: 168, lastRowMs: P0});
        expect(dec.atMs).toBe(P0 + 45 * S);
    });

    test('the 08:00 row never comes by 08:01:50: decide at 08:02:00 on the rows held; later it is late-row',
        async () => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR,
                reader: {rowAt: (t) => (t === P0 ? P0 + DAY : t + 2 * S)}});
            const tries = callsOf(r.reader, 'serverTime').filter(c => c.now < P0 + HOUR).map(c => c.now - P0);
            // ruling 3: the 10 s grid from 08:00:05, then one final try at exactly 08:01:50
            expect(tries).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85, 95, 105, 110].map(x => x * S));
            const [dec] = ofKind(r.lines, 'decision');
            expect(dec).toMatchObject({rowsUsed: 167, lastRowMs: P0 - HOUR, retries: 11, atMs: P0 + 120 * S});
            const late = ofKind(r.lines, 'alert').filter(a => a.code === 'late-row');
            expect(late).toEqual([expect.objectContaining({pointMs: P0, values: [P0]})]);
            expect(late[0].atMs).toBeGreaterThan(P0 + DAY);
        });

    test('a try with the host clock more than 5 s off is a failed try; one clock-skew alert', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR,
            reader: {skewMs: (now) => (now < P0 + 20 * S ? 6 * S : 0)}});
        const skew = ofKind(r.lines, 'alert');
        expect(skew).toEqual([expect.objectContaining({code: 'clock-skew', pointMs: P0, values: [6 * S]})]);
        const [dec] = ofKind(r.lines, 'decision');
        expect(dec).toMatchObject({retries: 2, clockSkewMs: 0});
        // the skewed tries read nothing else
        expect(callsOf(r.reader, 'fundingRows')[0].now).toBe(P0 + 25 * S);
        expect(r.err.filter(l => /clock-skew/.test(l))).toHaveLength(1);
    });

    test('an exchange clock 3 s ahead moves the schedule and the record times to the exchange\'s', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, offsetMs: 3 * S, reader: {skewMs: 3 * S}});
        expect(r.reader.calls[0].now).toBe(P0 + 2 * S);
        const [dec] = ofKind(r.lines, 'decision');
        expect(dec).toMatchObject({clockSkewMs: 3 * S, atMs: P0 + 5 * S});
    });

    test('a retriable read error is retried every 10 s', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, reader: {onCall: (m, a, now) => {
            if (m === 'fundingRows' && now < P0 + 20 * S) {
                throw new D.PublicReadError('HTTP 503', true);
            }
        }}});
        expect(ofKind(r.lines, 'decision')[0]).toMatchObject({retries: 2});
    });

    test('a non-retriable error ends the read: no decision, a read-failed alert, a missed day', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, reader: {onCall: (m) => {
            if (m === 'fundingRows') {
                throw new D.PublicReadError('a redirect', false);
            }
        }}});
        expect(kinds(r.lines)).toEqual(['point0', 'alert']);
        expect(r.lines[1]).toMatchObject({code: 'read-failed', pointMs: P0});
        expect(callsOf(r.reader, 'serverTime')).toHaveLength(1);
    });

    test('a coverage skip is a decision with action skip, a skipped-day alert, and no fill', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR,
            reader: {rowRate: (t) => (t % (5 * HOUR) === 0 && t !== P0 ? null : HIGH)}});
        expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'decision', 'alert']);
        expect(ofKind(r.lines, 'decision')[0]).toMatchObject({action: 'skip', reason: 'coverage', direction: null});
        expect(ofKind(r.lines, 'alert')[0]).toMatchObject({code: 'skipped-day', pointMs: P0});
        expect(r.out[0]).toBe('STATUS | carry-fwd | flat | equity 1 BTC | skip');
    });
});

describe('the 07:59 close and missed days (OF1)', () => {
    test('no 07:59 bar by 08:01:50: no decision, read-failed, the day is missed; a second miss stops as OF1',
        async () => {
            const missing = new Set([P0 - MINUTE, P0 + DAY - MINUTE]);
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + 3 * DAY,
                reader: {barPrice: (t) => (missing.has(t) ? null : 10000)}});
            expect(r.code).toBe(0);
            expect(kinds(r.lines)).toEqual(['point0', 'alert', 'alert', 'alert', 'stopped']);
            expect(r.lines[1]).toMatchObject({code: 'read-failed', pointMs: P0});
            expect(r.lines[2]).toMatchObject({code: 'read-failed', pointMs: P0 + DAY});
            expect(r.lines[3]).toMatchObject({code: 'OF1', values: [2]});
            expect(r.lines[4]).toMatchObject({cause: 'OF1', closeFillSeq: null, positionUsd: 0,
                lastSnapshotSeq: null});
            const day0 = callsOf(r.reader, 'serverTime').filter(c => c.now < P0 + HOUR).map(c => c.now - P0);
            expect(Math.max(...day0)).toBeLessThanOrEqual(110 * S);
            expect(r.lines[1].atMs).toBeLessThanOrEqual(P0 + 120 * S);
        });

    test('a first start after 08:01:50 records that day missed and decides the next day', async () => {
        const r = await attempt({start: P0 + 3 * MINUTE, horizon: P0 + DAY + HOUR});
        expect(kinds(r.lines)).toEqual(['point0', 'alert', 'snapshot', 'decision', 'paperFill']);
        expect(r.lines[1]).toMatchObject({code: 'read-failed', pointMs: P0});
        expect(ofKind(r.lines, 'decision')[0].pointMs).toBe(P0 + DAY);
    });

    test('a start between 08:00:05 and 08:01:50 with no decision for the day makes it', async () => {
        const r = await attempt({start: P0 + 100 * S, horizon: P0 + HOUR});
        expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'decision', 'paperFill']);
        expect(r.reader.calls[0]).toEqual({method: 'serverTime', now: P0 + 100 * S});
    });

    test('a restart two days later counts both missed days and stops as OF1', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const r = await attempt({start: P0 + 2 * DAY + 3 * HOUR, horizon: P0 + 4 * DAY, store});
        const alerts = ofKind(r.lines, 'alert').map(a => [a.code, a.pointMs]);
        expect(alerts).toEqual([['restart', null], ['read-failed', P0 + DAY], ['read-failed', P0 + 2 * DAY],
            ['OF1', null]]);
        expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'OF1', positionUsd: -10000})]);
    });
});

describe('the fill read (sections 1.5 and 3.3, OF6)', () => {
    test('the 08:00 bar absent: the first later bar, laterBar true, and a missing-bar alert', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR,
            reader: {barPrice: (t) => (t === P0 ? null : t === P0 + MINUTE ? {open: 10020, close: 10021} : 10000)}});
        const [fill] = ofKind(r.lines, 'paperFill');
        expect(fill).toMatchObject({barMs: P0 + MINUTE, laterBar: true, open: 10020, fillPrice: 10019});
        expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'missing-bar', pointMs: P0,
            values: [P0 + MINUTE]})]);
    });

    test('an empty reply is never absence: the runner tries again until the 08:00 bar is returned', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR,
            reader: {barAt: (t) => (t >= P0 ? P0 + 2 * MINUTE + 5 * S : t + MINUTE + S)}});
        const [fill] = ofKind(r.lines, 'paperFill');
        expect(fill).toMatchObject({barMs: P0, laterBar: false, retries: 6});
        expect(fill.atMs).toBe(P0 + 130 * S);
    });

    test('the fill bar not read by 08:30: read-failed, then the attempt stops as OF6', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY,
            reader: {barAt: (t) => (t >= P0 ? Infinity : t + MINUTE + S)}});
        expect(r.code).toBe(0);
        expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'decision', 'alert', 'alert', 'stopped']);
        expect(r.lines[3]).toMatchObject({code: 'read-failed', pointMs: P0});
        expect(r.lines[4]).toMatchObject({code: 'OF6', pointMs: P0});
        expect(r.lines[5]).toMatchObject({cause: 'OF6', positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: 1});
        const tries = callsOf(r.reader, 'minuteBars').filter(c => c.fromMs === P0).map(c => c.now - P0);
        expect(tries[0]).toBe(70 * S);
        expect(tries[tries.length - 1]).toBe(1790 * S);
        expect(tries).toHaveLength(173);
    });

    test('a non-retriable error on the fill read stops as OF6 at once', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY, reader: {onCall: (m, a) => {
            if (m === 'minuteBars' && a.fromMs === P0) {
                throw new D.PublicReadError('a redirect', false);
            }
        }}});
        expect(ofKind(r.lines, 'stopped')[0]).toMatchObject({cause: 'OF6'});
        expect(ofKind(r.lines, 'stopped')[0].atMs).toBe(P0 + 70 * S);
    });
});

describe('OF5: the fixed start at point 0, through the ledger and the paper-account module', () => {
    test('a ledger holding more than its POINT0 line at point 0 refuses to decide', async () => {
        const store = D.fakeLedgerStore();
        store.createLedger({dir: DIR, point0: POINT0_LINE}).append('alert', {code: 'clock-skew', pointMs: null,
            positionUsd: null, values: [], atMs: P0 - DAY});
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store, restart: false});
        expect(kinds(r.lines)).toEqual(['point0', 'alert', 'alert', 'stopped']);
        expect(r.lines[2]).toMatchObject({code: 'OF5', pointMs: P0, values: [2]});
        expect(r.lines[3]).toMatchObject({cause: 'OF5'});
        expect(r.reader.calls).toEqual([]);
    });

    test('equity other than exactly 1 BTC at point 0 refuses to decide', async () => {
        const paper = D.fakePaperAccount();
        const real = paper.newAccount;
        paper.newAccount = (eq) => Object.assign({}, real(eq), {realizedBtcCum: -0.01});
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, paper});
        expect(kinds(r.lines)).toEqual(['point0', 'alert', 'stopped']);
        expect(r.lines[1]).toMatchObject({code: 'OF5', values: [0, 0.99]});
    });

    test('a position at point 0 refuses to decide', async () => {
        const paper = D.fakePaperAccount();
        const real = paper.newAccount;
        paper.newAccount = (eq) => Object.assign({}, real(eq), {positionUsd: -10, averagePrice: 10000});
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, paper});
        expect(r.lines[1]).toMatchObject({code: 'OF5'});
        expect(ofKind(r.lines, 'decision')).toEqual([]);
    });

    test('a clock-skew alert during point 0\'s read does not trip OF5', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR,
            reader: {skewMs: (now) => (now < P0 + 10 * S ? 9 * S : 0)}});
        expect(kinds(r.lines)).toEqual(['point0', 'alert', 'snapshot', 'decision', 'paperFill']);
    });
});

describe('restarts (sections 6 and 3.3: E4, OF3, OF6)', () => {
    test('a restart rebuilds the account from the ledger, writes the restart snapshot and alert, then goes on',
        async () => {
            const store = D.fakeLedgerStore();
            await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
            const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY + HOUR, store});
            expect(kinds(r.lines).slice(4)).toEqual(['snapshot', 'alert', 'snapshot', 'decision']);
            expect(r.lines[4]).toMatchObject({reason: 'restart', pointMs: null, positionUsd: -10000,
                peakEquityBtc: 1});
            expect(r.lines[5]).toMatchObject({code: 'restart', positionUsd: -10000, values: [-10000]});
            expect(r.lines[7]).toMatchObject({pointMs: P0 + DAY, action: 'hold', positionBefore: -10000});
            expect(r.paper.calls.map(c => c.method)).toContain('rebuild');
            const restartReads = callsOf(r.reader, 'minuteBars').filter(c => c.now === P0 + 5 * HOUR);
            // from a day before point 0, so the rebuild can mark point 0 at its 07:59 close
            expect(restartReads).toEqual([expect.objectContaining({fromMs: P0 - DAY, toMs: P0 + 5 * HOUR})]);
        });

    test('a restart reads the bars since point 0 in chunks the reader can return', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        // the runner was dead for 25 days: OF1 will trip, but the rebuild reads come first
        const r = await attempt({start: P0 + 25 * DAY, horizon: P0 + 26 * DAY, store});
        const reads = callsOf(r.reader, 'minuteBars').filter(c => c.now === P0 + 25 * DAY);
        expect(reads.map(c => [c.fromMs - P0, c.toMs - P0])).toEqual([[-DAY, 9 * DAY], [9 * DAY, 19 * DAY],
            [19 * DAY, 25 * DAY]]);
        expect(reads.every(c => (c.toMs - c.fromMs) / MINUTE <= CONFIG.reader.maxRows)).toBe(true);
    });

    test('OF3: the rebuilt position differs from the last snapshot\'s by more than 10 USD', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR, store});
        const lines = store.folders.get(DIR);
        ofKind(lines, 'snapshot')[1].positionUsd = -9980;
        const r = await attempt({start: P0 + DAY + 2 * HOUR, horizon: P0 + 2 * DAY, store});
        expect(kinds(r.lines).slice(-2)).toEqual(['alert', 'stopped']);
        expect(r.lines[r.lines.length - 2]).toMatchObject({code: 'OF3', values: [-10000, -9980]});
        // within 10 USD is not a break
        ofKind(lines, 'snapshot')[1].positionUsd = -9990;
        lines.splice(lines.length - 2);
        const ok = await attempt({start: P0 + DAY + 2 * HOUR, horizon: P0 + DAY + 3 * HOUR, store});
        expect(ofKind(ok.lines, 'stopped')).toEqual([]);
    });

    test('a restart within 30 minutes of a trade decision with no fill completes the fill', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + MINUTE, store});
        expect(kinds(store.folders.get(DIR))).toEqual(['point0', 'snapshot', 'decision']);
        const r = await attempt({start: P0 + 10 * MINUTE, horizon: P0 + HOUR, store});
        const fill = ofKind(r.lines, 'paperFill')[0];
        expect(fill).toMatchObject({barMs: P0, decisionSeq: 2, positionAfter: -10000});
        expect(fill.atMs).toBe(P0 + 10 * MINUTE);
    });

    test('a restart after 08:30 with an unfilled trade decision stops as OF6', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + MINUTE, store});
        const r = await attempt({start: P0 + 31 * MINUTE, horizon: P0 + HOUR, store});
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['restart', 'read-failed', 'OF6']);
        expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'OF6'})]);
    });

    test('restart reads that never complete: one ALERT line, exit 1, nothing written', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const before = store.folders.get(DIR).length;
        const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store, reader: {onCall: () => {
            throw new D.PublicReadError('HTTP 503', true);
        }}});
        expect(r.code).toBe(1);
        expect(store.folders.get(DIR)).toHaveLength(before);
        expect(r.err).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| restart: the restart reads did not/)]);
        expect(callsOf(r.reader, 'fundingRows').length).toBe(31);
        const nonRetriable = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store, reader: {onCall: () => {
            throw new D.PublicReadError('a redirect', false);
        }}});
        expect(nonRetriable.code).toBe(1);
        expect(callsOf(nonRetriable.reader, 'fundingRows').length).toBe(1);
    });

    test('public data that cannot rebuild the account (a day with no bar): one ALERT line, exit 1, no write',
        async () => {
            const store = D.fakeLedgerStore();
            await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR, store});
            const before = store.folders.get(DIR).length;
            // every bar of the day before point 1 is gone: the rebuild has nothing to mark point 1 at
            const r = await attempt({start: P0 + DAY + 5 * HOUR, horizon: P0 + 2 * DAY, store, reader: {
                barPrice: (t) => (t >= P0 && t < P0 + DAY ? null : 10000)}});
            expect(r.code).toBe(1);
            expect(store.folders.get(DIR)).toHaveLength(before);
            expect(r.err).toEqual([expect.stringMatching(
                /^ALERT \| carry-fwd \| restart: the account cannot be rebuilt from the public data \(paperaccount/)]);
        });

    test('a ledger whose first line is not POINT0 is refused', async () => {
        const fake = {firstLine: () => ({kind: 'alert'})};
        await expect(loop.runAttempt({config: CONFIG, ledger: fake, paper: D.fakePaperAccount(),
            clock: D.fakeClock(0)})).rejects.toThrow(/not a POINT0 line/);
    });
});

describe('#339\'s seams: limits after a decision, fill or snapshot; the poll while waiting; the stop', () => {
    test('checkLimits is called after every snapshot, decision and paper fill line', async () => {
        const after = [];
        await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR, hooks: {checkLimits: ({after: a, line}) => {
            after.push([a, line.kind]);
            return null;
        }}});
        expect(after).toEqual([['snapshot', 'snapshot'], ['decision', 'decision'], ['paperFill', 'paperFill'],
            ['snapshot', 'snapshot'], ['decision', 'decision']]);
    });

    test.each(['snapshot', 'decision', 'paperFill'])('a cause after a %s stops the attempt through the stop seam',
        async (when) => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, hooks: {
                checkLimits: ({after}) => (after === when ? 'RL2' : null)}});
            expect(r.code).toBe(0);
            expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'RL2', pointMs: P0})]);
            expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'RL2', closeFillSeq: null})]);
            expect(ofKind(r.lines, 'paperFill')).toHaveLength(when === 'paperFill' ? 1 : 0);
        });

    test('a restart snapshot also goes through checkLimits', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store, hooks: {
            checkLimits: ({line}) => (line.reason === 'restart' ? 'RL5' : null)}});
        expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'RL5'})]);
    });

    test('poll runs at least every 5 minutes while the runner waits, before point 0 too', async () => {
        const at = [];
        await attempt({start: P0 - 2 * HOUR, horizon: P0 + HOUR, hooks: {poll: ({run}) => {
            at.push(run.exNow());
            return null;
        }}});
        const gaps = at.slice(1).map((t, i) => t - at[i]);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(CONFIG.timings.killSwitchCheckMs);
        expect(at.filter(t => t < P0).length).toBeGreaterThanOrEqual(23);
    });

    test('a cause from poll stops the attempt; the stop seam decides what is written', async () => {
        const seen = [];
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + 2 * DAY, hooks: {
            poll: ({run}) => (run.exNow() >= P0 + 2 * HOUR ? 'owner' : null),
            stop: (run, info) => {
                seen.push(info);
                run.append('stopped', {cause: info.cause, positionUsd: run.positionUsd(), closeFillSeq: null,
                    lastSnapshotSeq: run.lastSnapshotSeq()});
                return 0;
            }}});
        expect(r.code).toBe(0);
        // the poll tripped while the runner waited for the next point's first try
        expect(seen).toEqual([{cause: 'owner', pointMs: P0 + DAY, values: []}]);
        expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'owner', positionUsd: -10000})]);
        expect(ofKind(r.lines, 'alert')).toEqual([]);
    });

    test.each([['the decision read', P0 + 10 * S], ['the fill read', P0 + 75 * S]])(
        'a cause from poll during %s stops it', async (name, when) => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, hooks: {
                poll: ({run}) => (run.exNow() >= when ? 'owner' : null)}});
            expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'owner'})]);
        });
});

describe('every wait stops on a cause from poll', () => {
    const owner = (when) => ({poll: ({run}) => (run.exNow() >= when ? 'owner' : null)});
    const stoppedOwner = (r) => expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'owner'})]);

    test('the wait for 08:02:00 when the 08:00 row has not come', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, hooks: owner(P0 + 111 * S),
            reader: {rowAt: (t) => (t === P0 ? Infinity : t + 2 * S)}});
        stoppedOwner(r);
        expect(ofKind(r.lines, 'decision')).toEqual([]);
    });

    test('the restart reads', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store, hooks: owner(P0 + 5 * HOUR + 15 * S),
            reader: {onCall: () => {
                throw new D.PublicReadError('HTTP 503', true);
            }}});
        stoppedOwner(r);
    });

    test('a scratch run\'s wait', async () => {
        const r = await attempt({start: P0 - DAY, horizon: P0 + DAY, hooks: owner(P0 - HOUR)});
        expect(r.lines.length).toBeGreaterThan(1);
        const scratch = await (async () => {
            const clock = D.fakeClock(P0 - DAY, {horizonMs: P0 + DAY});
            const store = D.fakeLedgerStore();
            const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
            const code = await loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock}), ledger,
                paper: D.fakePaperAccount(), clock, restart: false, scratch: true, hooks: owner(P0 - HOUR),
                stdout: () => {}, stderr: () => {}});
            return {code, lines: store.folders.get(DIR)};
        })();
        expect(scratch.code).toBe(0);
        expect(kinds(scratch.lines)).toEqual(['point0', 'stopped']);
    });
});

describe('a restart after a day already recorded as missed', () => {
    test('does not record it again, and one miss does not stop the attempt', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR, store,
            reader: {barPrice: (t) => (t === P0 + DAY - MINUTE ? null : 10000)}});
        const r = await attempt({start: P0 + DAY + 5 * HOUR, horizon: P0 + 2 * DAY + HOUR, store});
        expect(ofKind(r.lines, 'alert').map(a => [a.code, a.pointMs])).toEqual([['read-failed', P0 + DAY],
            ['restart', null]]);
        expect(ofKind(r.lines, 'decision').map(d => d.pointMs)).toEqual([P0, P0 + 2 * DAY]);
        expect(ofKind(r.lines, 'stopped')).toEqual([]);
    });
});

/**
 * Bars around point 0, around the end point and at every 07:59 in between: the restart's rebuild marks every daily
 * point at its 07:59 close, and the gaps keep the 182-day read small.
 */
const sparseBars = (end) => (t) => (t <= P0 + HOUR || t >= end - 2 * HOUR || (t - (P0 - MINUTE)) % DAY === 0 ? 10000
    : null);

/**
 * A ledger short since point 0 with a hold decided every day to the cap; the restart lands one hour before P. With
 * `missDay`, that day has a read-failed alert instead of a decision.
 */
async function storeAtCap({missDay} = {}) {
    const store = D.fakeLedgerStore();
    const first = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
    const ledger = store.ledger(DIR);
    const hold = Object.assign({}, ofKind(first.lines, 'decision')[0], {action: 'hold', side: null,
        orderAmount: 0, reason: 'at target', positionBefore: -10000, target: -10000});
    for (let d = 1; d < 182; d++) {
        if (d === missDay) {
            ledger.append('alert', {code: 'read-failed', pointMs: P0 + d * DAY, positionUsd: null,
                values: [P0 + d * DAY], atMs: P0 + d * DAY + 2 * MINUTE});
            continue;
        }
        const rec = Object.assign({}, hold, {pointMs: P0 + d * DAY});
        delete rec.seq;
        delete rec.kind;
        delete rec.prev;
        ledger.append('decision', rec);
    }
    return store;
}

describe('the end of the test (section 3.1)', () => {
    test('at P, the first point 56 days after point 0 after a round trip: end snapshot, no decision, stopped',
        async () => {
            // high funding until point 0, then low: entry at point 0, exit once the 7-day mean drops below 0
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + 60 * DAY,
                reader: {rowRate: (t) => (t <= P0 ? HIGH : LOW)}});
            expect(r.code).toBe(0);
            const fills = ofKind(r.lines, 'paperFill');
            expect(fills.map(f => [f.side, loop.fillKind(f)])).toEqual([['sell', 'entry'], ['buy', 'exit']]);
            const decisions = ofKind(r.lines, 'decision');
            expect(decisions).toHaveLength(56);
            expect(decisions[decisions.length - 1].pointMs).toBe(P0 + 55 * DAY);
            expect(kinds(r.lines).slice(-2)).toEqual(['snapshot', 'stopped']);
            expect(r.lines[r.lines.length - 2]).toMatchObject({reason: 'end', pointMs: P0 + 56 * DAY});
            expect(r.lines[r.lines.length - 1]).toMatchObject({cause: 'end', positionUsd: 0, closeFillSeq: null});
        });

    test('without a round trip it runs to the 182-day cap and closes the short with one fill, cause end',
        async () => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + 183 * DAY});
            expect(r.code).toBe(0);
            expect(ofKind(r.lines, 'decision')).toHaveLength(182);
            const fills = ofKind(r.lines, 'paperFill');
            expect(fills).toHaveLength(2);
            const end = fills[1];
            expect(end).toMatchObject({cause: 'end', pointMs: P0 + 182 * DAY, decisionSeq: null, barMs: P0 + 182 * DAY,
                side: 'buy', amount: 10000, positionAfter: 0});
            const stopped = r.lines[r.lines.length - 1];
            expect(stopped).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: 0, closeFillSeq: end.seq});
        }, 60000);

    test('at P with the end bar unread, the stopped record keeps the open position for the evaluation', async () => {
        const end = P0 + 182 * DAY;
        const store = await storeAtCap();
        const r = await attempt({start: end - HOUR, horizon: end + DAY, store, reader: {
            barAt: (t) => (t >= end - MINUTE ? Infinity : t + MINUTE + S),
            barPrice: sparseBars(end)}});
        // #381: the end snapshot is marked at the latest bar before P (07:58); the end bar is never read
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['restart', 'read-failed']);
        expect(ofKind(r.lines, 'snapshot').filter(s => s.reason === 'end')).toEqual([expect.objectContaining({
            pointMs: end, markBarMs: end - 2 * MINUTE})]);
        expect(r.lines[r.lines.length - 1]).toMatchObject({cause: 'end', positionUsd: -10000, closeFillSeq: null});
    });

    test.each([
        // the 07:59 bar comes late, so the decision read is still trying when the poll trips
        ['the end decision read', 182 * DAY + 10 * S, (t, end) => (t === end - MINUTE ? end + 30 * S : t + MINUTE + S)],
        // the end bar never comes, so the fill read is still trying when the poll trips
        ['the end fill read', 182 * DAY + 75 * S, (t, end) => (t >= end ? Infinity : t + MINUTE + S)],
    ])('a cause from poll during %s stops it', async (name, when, barAt) => {
        const store = await storeAtCap();
        const end = P0 + 182 * DAY;
        const r = await attempt({start: end - HOUR, horizon: end + DAY, store, hooks: {
            poll: ({run}) => (run.exNow() >= P0 + when ? 'owner' : null)},
        reader: {barAt: (t) => barAt(t, end),
            barPrice: sparseBars(end)}});
        expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'owner'})]);
        expect(ofKind(r.lines, 'snapshot').filter(x => x.reason === 'end'))
            .toHaveLength(name === 'the end fill read' ? 1 : 0);
    });

    test('fillKind: entry, exit and anything else', () => {
        expect(loop.fillKind({side: 'sell', amount: 10, positionAfter: -10})).toBe('entry');
        expect(loop.fillKind({side: 'buy', amount: 10, positionAfter: 0})).toBe('exit');
        expect(loop.fillKind({side: 'sell', amount: 10, positionAfter: -20})).toBe('other');
    });

    test('pointAtOrBefore: the latest 08:00:00 UTC at or before a time', () => {
        expect(loop.pointAtOrBefore(P0)).toBe(P0);
        expect(loop.pointAtOrBefore(P0 - 1)).toBe(P0 - DAY);
        expect(loop.pointAtOrBefore(P0 + DAY - 1)).toBe(P0);
    });
});

describe('OF4 at every daily point (section 5.1, ruling 4)', () => {
    test('a changed commit or config found at day 1\'s point stops the attempt as OF4 before any day-1 read',
        async () => {
            const seen = [];
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + 3 * DAY, frozenCheck: () => {
                seen.push(true);
                return seen.length >= 2 ? {which: 'commit', reason: 'the checkout is at x, not y'} : null;
            }});
            expect(r.code).toBe(0);
            expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'decision', 'paperFill', 'alert', 'stopped']);
            expect(r.lines[4]).toMatchObject({code: 'OF4', pointMs: P0 + DAY, atMs: P0 + DAY});
            expect(r.lines[5]).toMatchObject({cause: 'OF4', positionUsd: -10000});
            expect(ofKind(r.lines, 'decision').map(d => d.pointMs)).toEqual([P0]);
            expect(callsOf(r.reader, 'serverTime').filter(c => c.now >= P0 + DAY)).toEqual([]);
            expect(r.err[0]).toBe('ALERT | carry-fwd | OF4 commit: the checkout is at x, not y | ' +
                'read the ledger; see sections 3.2 to 3.4');
        });

    test('it is checked once per daily point, at the point', async () => {
        const at = [];
        await attempt({start: P0 - MINUTE, horizon: P0 + 2 * DAY + HOUR, frozenCheck: () => {
            at.push(true);
            return null;
        }});
        expect(at).toHaveLength(3);
    });
});

describe('the end point P on a restart (section 3.1)', () => {
    const end = P0 + 182 * DAY;

    test('a restart after 08:01:50 on P with one missed day already: the test ends, not OF1, and nothing after P',
        async () => {
            const store = await storeAtCap({missDay: 100});
            const r = await attempt({start: end + 5 * MINUTE, horizon: end + 3 * DAY, store,
                reader: {barPrice: sparseBars(end)}});
            expect(r.code).toBe(0);
            const last = r.lines[r.lines.length - 1];
            expect(last).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: 0});
            expect(ofKind(r.lines, 'alert').filter(a => a.code === 'OF1')).toEqual([]);
            expect(ofKind(r.lines, 'decision').filter(d => d.pointMs >= end)).toEqual([]);
            const endFills = ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end');
            expect(endFills).toEqual([expect.objectContaining({pointMs: end, barMs: end, side: 'buy'})]);
            expect(last.closeFillSeq).toBe(endFills[0].seq);
        });

    const nothingAfter = (lines, P) => lines.filter(l => typeof l.pointMs === 'number' && l.pointMs > P);

    test('a restart a day after the cap P, with no end record yet, ends the test at P', async () => {
        const store = await storeAtCap();
        const r = await attempt({start: end + DAY + 5 * MINUTE, horizon: end + 3 * DAY, store,
            reader: {barPrice: sparseBars(end)}});
        expect(r.code).toBe(0);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: -10000});
        expect(nothingAfter(r.lines, end)).toEqual([]);
        // P's reads are past their deadlines: one read-failed alert at P (no end snapshot), no end fill without it
        // (#381), and no OF1
        expect(ofKind(r.lines, 'alert').filter(a => a.code !== 'restart').map(a => [a.code, a.pointMs]))
            .toEqual([['read-failed', end]]);
        expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toEqual([]);
    });

    test('a restart two days after a round-trip P, with no end record yet, ends the test at P', async () => {
        const P = P0 + 56 * DAY;
        const reader = {rowRate: (t) => (t <= P0 ? HIGH : LOW)};
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P - HOUR, store, reader});
        const fills = ofKind(store.folders.get(DIR), 'paperFill');
        expect(fills.map(f => loop.fillKind(f))).toEqual(['entry', 'exit']);
        const r = await attempt({start: P + 2 * DAY + 5 * MINUTE, horizon: P + 4 * DAY, store, reader});
        expect(r.code).toBe(0);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: 0});
        expect(nothingAfter(r.lines, P)).toEqual([]);
        expect(ofKind(r.lines, 'decision').filter(d => d.pointMs >= P)).toEqual([]);
        expect(ofKind(r.lines, 'alert').filter(a => a.code === 'OF1')).toEqual([]);
    }, 60000);

    test('a restart between the end snapshot and the close fill books one end fill and writes stopped', async () => {
        const store = await storeAtCap();
        // the end bar is late, and the runner dies while it waits for it
        await attempt({start: end - HOUR, horizon: end + 10 * MINUTE, store, reader: {
            barAt: (t) => (t >= end ? end + 15 * MINUTE : t + MINUTE + S), barPrice: sparseBars(end)}});
        const mid = store.folders.get(DIR);
        expect(ofKind(mid, 'snapshot').filter(s => s.reason === 'end')).toHaveLength(1);
        expect(ofKind(mid, 'stopped')).toEqual([]);
        const r = await attempt({start: end + 20 * MINUTE, horizon: end + DAY, store,
            reader: {barPrice: sparseBars(end)}});
        expect(r.code).toBe(0);
        expect(ofKind(r.lines, 'snapshot').filter(s => s.reason === 'end')).toHaveLength(1);
        expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toHaveLength(1);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: 0});
        expect(ofKind(r.lines, 'decision').filter(d => d.pointMs >= end)).toEqual([]);
    });

    test('a restart after the end fill was booked writes only stopped, naming that fill', async () => {
        const store = await storeAtCap();
        await attempt({start: end - HOUR, horizon: end + 10 * MINUTE, store, reader: {
            barAt: (t) => (t >= end ? Infinity : t + MINUTE + S), barPrice: sparseBars(end)}});
        // the end close as the runner books it, appended before the process died
        const ledger = store.ledger(DIR);
        const entry = ofKind(store.folders.get(DIR), 'paperFill')[0];
        const close = Object.assign({}, entry, {cause: 'end', pointMs: end, decisionSeq: null, barMs: end,
            side: 'buy', positionAfter: 0, averagePriceAfter: 0, atMs: end + 2 * MINUTE});
        for (const k of ['seq', 'kind', 'prev']) {
            delete close[k];
        }
        const booked = ledger.append('paperFill', close);
        const r = await attempt({start: end + 20 * MINUTE, horizon: end + DAY, store,
            reader: {barPrice: sparseBars(end)}});
        expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toHaveLength(1);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: 0,
            closeFillSeq: booked.seq});
    });
});

describe('ruling 5: only daily and end snapshots move the running peaks', () => {
    test('a restart at a higher equity does not raise the peak the next daily snapshot is measured from',
        async () => {
            const store = D.fakeLedgerStore();
            // short from point 0 at 10,000; the price falls to 9,000 by the restart, then is back at 10,000
            const price = (t) => (t >= P0 + 4 * HOUR && t < P0 + 6 * HOUR ? 9000 : 10000);
            await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store, reader: {barPrice: price}});
            const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY + HOUR, store,
                reader: {barPrice: price}});
            const [daily0, restart, daily1] = ofKind(r.lines, 'snapshot');
            expect(restart).toMatchObject({reason: 'restart', pointMs: null, markPrice: 9000});
            expect(restart.peakEquityBtc).toBeGreaterThan(daily0.peakEquityBtc);
            expect(daily1.reason).toBe('daily');
            expect(daily1.peakEquityBtc).toBe(Math.max(daily0.peakEquityBtc, daily1.equityBtc));
            expect(daily1.peakEquityBtc).toBeLessThan(restart.peakEquityBtc);
            // a second restart restores the peaks from the last daily snapshot, not from the restart one
            const again = await attempt({start: P0 + DAY + 5 * HOUR, horizon: P0 + 2 * DAY + HOUR, store,
                reader: {barPrice: price}});
            const daily2 = ofKind(again.lines, 'snapshot').filter(x => x.reason === 'daily').pop();
            expect(daily2.pointMs).toBe(P0 + 2 * DAY);
            expect(daily2.peakEquityBtc).toBe(Math.max(daily1.peakEquityBtc, daily2.equityBtc));
        });
});

describe('nothing is appended after the stopped line', () => {
    test('a hook that writes stopped and lets the loop go on makes the next append throw', async () => {
        await expect(attempt({start: P0 - MINUTE, horizon: P0 + HOUR, hooks: {checkLimits: ({after, run}) => {
            if (after === 'snapshot') {
                run.append('stopped', {cause: 'owner', positionUsd: 0, closeFillSeq: null,
                    lastSnapshotSeq: run.lastSnapshotSeq()});
            }
            return null;
        }}})).rejects.toThrow(/refused a decision line after the stopped line/);
    });

    test('every stop path leaves stopped as the last line', async () => {
        const missing = new Set([P0 - MINUTE, P0 + DAY - MINUTE]);
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + 5 * DAY,
            reader: {barPrice: (t) => (missing.has(t) ? null : 10000)}});
        expect(kinds(r.lines).pop()).toBe('stopped');
        expect(ofKind(r.lines, 'snapshot')).toEqual([]);
    });
});

describe('the loop never computes the account itself', () => {
    test('its source names no fee rate, tick or funding formula: those are the paper-account module\'s', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'forward', 'carry-paper-loop.js'), 'utf8');
        expect(src).not.toMatch(/0\.00035|slippage\s*\*|interest_1h\s*\*|\/\s*\(60\s*\*/);
    });

    test('nor equity in USD, a peak or a drawdown: snapshotOf gives them', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'forward', 'carry-paper-loop.js'), 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        expect(src).not.toMatch(/equityBtc\s*\*|Math\.max\([^)]*[Ee]quity|1\s*-\s*\w*[Ee]quity|peakUsd|peakBtc/);
        // OF3's position comes from rebuild(), not from a sum of the fills
        expect(src).not.toMatch(/pos\s*\+=|position\w*\s*\+=/);
    });
});

describe('#371 item 1: a restart inside point 0\'s window counts point 0\'s own records as its own', () => {
    const skewFirstTry = {skewMs: (now) => (now < P0 + 10 * S ? 9 * S : 0)};

    test('a clock-skew alert written by point 0\'s first try does not trip OF5 at a restart; point 0 decides',
        async () => {
            const store = D.fakeLedgerStore();
            // the first try at 08:00:05 finds the host clock 9 s off; the runner dies before the next try
            await attempt({start: P0 - HOUR, horizon: P0 + 6 * S, store, reader: skewFirstTry});
            expect(kinds(store.folders.get(DIR))).toEqual(['point0', 'alert']);
            const r = await attempt({start: P0 + 30 * S, horizon: P0 + HOUR, store});
            expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['clock-skew']);
            expect(kinds(r.lines)).toEqual(['point0', 'alert', 'snapshot', 'decision', 'paperFill']);
            expect(ofKind(r.lines, 'decision')[0]).toMatchObject({pointMs: P0});
        });

    test('#390 item 1: a restart between point 0\'s snapshot and its decision decides normally, with no OF5 stop',
        async () => {
            const store = D.fakeLedgerStore();
            // the runner dies after point 0's daily snapshot is written and before its decision
            await attempt({start: P0 - HOUR, horizon: P0 + HOUR, store, hooks: {checkLimits: ({after}) => {
                if (after === 'snapshot') {
                    throw new D.HorizonReached(P0);
                }
                return null;
            }}});
            expect(kinds(store.folders.get(DIR))).toEqual(['point0', 'snapshot']);
            const r = await attempt({start: P0 + 30 * S, horizon: P0 + HOUR, store});
            expect(ofKind(r.lines, 'stopped')).toEqual([]);
            expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['restart']);
            expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'snapshot', 'alert', 'snapshot', 'decision',
                'paperFill']);
            expect(ofKind(r.lines, 'decision')[0]).toMatchObject({pointMs: P0, action: 'trade'});
            expect(r.err.filter(l => /OF5/.test(l))).toEqual([]);
        });

    test('an alert of another point, or a clock-skew alert with no point, still trips OF5', async () => {
        for (const pointMs of [null, P0 - DAY]) {
            const store = D.fakeLedgerStore();
            store.createLedger({dir: DIR, point0: POINT0_LINE}).append('alert', {code: 'clock-skew', pointMs,
                positionUsd: null, values: [9 * S], atMs: P0 - DAY});
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store, restart: true});
            expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'OF5'})]);
        }
    });

    test('a restart inside the window after point 0\'s read already failed does not catch the day up', async () => {
        const store = D.fakeLedgerStore();
        // a non-retriable error at 08:00:05: point 0 is missed (read-failed) and the runner dies
        await attempt({start: P0 - HOUR, horizon: P0 + 6 * S, store, reader: {onCall: (m, a, now) => {
            if (m === 'fundingRows' && now < P0 + 10 * S) {
                throw new D.PublicReadError('a redirect', false);
            }
        }}});
        expect(ofKind(store.folders.get(DIR), 'alert')).toEqual([expect.objectContaining({code: 'read-failed',
            pointMs: P0})]);
        const r = await attempt({start: P0 + 30 * S, horizon: P0 + DAY + HOUR, store});
        // a missed day is never caught up later in the day (section 3.3, OF1)
        expect(ofKind(r.lines, 'decision').map(d => d.pointMs)).toEqual([P0 + DAY]);
        expect(ofKind(r.lines, 'alert').map(a => [a.code, a.pointMs])).toEqual([['read-failed', P0]]);
        expect(ofKind(r.lines, 'stopped')).toEqual([]);
    });
});

describe('#371 item 3: a restart that resumes the end procedure re-checks the frozen state first (OF4)', () => {
    const end = P0 + 182 * DAY;

    test('a changed checkout found when resuming the end stops as OF4: no end fill, stopped OF4', async () => {
        const store = await storeAtCap();
        // the end bar is late, and the runner dies while it waits for it, after the end snapshot
        await attempt({start: end - HOUR, horizon: end + 10 * MINUTE, store, reader: {
            barAt: (t) => (t >= end ? end + 15 * MINUTE : t + MINUTE + S), barPrice: sparseBars(end)}});
        expect(ofKind(store.folders.get(DIR), 'snapshot').filter(s => s.reason === 'end')).toHaveLength(1);
        const seen = [];
        const r = await attempt({start: end + 20 * MINUTE, horizon: end + DAY, store,
            reader: {barPrice: sparseBars(end)}, frozenCheck: () => {
                seen.push(true);
                return {which: 'commit', reason: 'the checkout is at x, not y'};
            }});
        expect(r.code).toBe(0);
        expect(seen).toHaveLength(1);
        expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toEqual([]);
        expect(ofKind(r.lines, 'alert').filter(a => a.code === 'OF4')).toEqual([expect.objectContaining({
            pointMs: end, values: [1]})]);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'OF4'});
        expect(r.err).toContain('ALERT | carry-fwd | OF4 commit: the checkout is at x, not y | ' +
            'read the ledger; see sections 3.2 to 3.4');
    });

    test('an unchanged checkout resumes the end as before', async () => {
        const store = await storeAtCap();
        await attempt({start: end - HOUR, horizon: end + 10 * MINUTE, store, reader: {
            barAt: (t) => (t >= end ? end + 15 * MINUTE : t + MINUTE + S), barPrice: sparseBars(end)}});
        const seen = [];
        const r = await attempt({start: end + 20 * MINUTE, horizon: end + DAY, store,
            reader: {barPrice: sparseBars(end)}, frozenCheck: () => {
                seen.push(true);
                return null;
            }});
        expect(seen).toHaveLength(1);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: 0});
    });
});

describe('#371 item 4: a late restart after P whose end fill succeeds', () => {
    test('a restart at P + 10 min, after the decision window and before the end snapshot: the end close is '
        + 'booked at P\'s bar, and stopped names it', async () => {
        const end = P0 + 182 * DAY;
        const store = await storeAtCap();
        const r = await attempt({start: end + 10 * MINUTE, horizon: end + DAY, store,
            reader: {barPrice: sparseBars(end)}});
        expect(r.code).toBe(0);
        // P's decision read is past its 08:02:00 deadline; since #381 the end snapshot is read after it, so no
        // read-failed alert, and the end snapshot comes before the end fill
        expect(ofKind(r.lines, 'alert').filter(a => a.code !== 'restart')).toEqual([]);
        const endSnaps = ofKind(r.lines, 'snapshot').filter(s => s.reason === 'end');
        const endFills = ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end');
        expect(endSnaps).toEqual([expect.objectContaining({pointMs: end})]);
        expect(endSnaps[0].seq).toBeLessThan(endFills[0].seq);
        expect(endFills).toEqual([expect.objectContaining({pointMs: end, barMs: end, decisionSeq: null, side: 'buy',
            amount: 10000, positionAfter: 0, laterBar: false})]);
        expect(endFills[0].atMs).toBe(end + 10 * MINUTE);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: 0,
            closeFillSeq: endFills[0].seq});
        expect(r.lines.filter(l => typeof l.pointMs === 'number' && l.pointMs > end)).toEqual([]);
        expect(ofKind(r.lines, 'decision').filter(d => d.pointMs >= end)).toEqual([]);
    });
});

describe('#381 item 1: the end at P always writes its end snapshot before its end fill (E2)', () => {
    const end = P0 + 182 * DAY;
    /** The values of a snapshot that do not depend on when it was written. */
    const valuesOf = (s) => {
        const v = Object.assign({}, s);
        for (const k of ['seq', 'prev', 'atMs']) {
            delete v[k];
        }
        return v;
    };

    test('a restart on P after its decision window, with a short held: restart records, the end snapshot, the end '
        + 'fill, then stopped; the attempt ends at P', async () => {
        const store = await storeAtCap();
        const before = store.folders.get(DIR).length;
        const r = await attempt({start: end + 10 * MINUTE, horizon: end + DAY, store,
            reader: {barPrice: sparseBars(end)}});
        expect(r.code).toBe(0);
        const added = r.lines.slice(before);
        expect(kinds(added)).toEqual(['snapshot', 'alert', 'snapshot', 'paperFill', 'stopped']);
        expect(added[0]).toMatchObject({reason: 'restart'});
        expect(added[1]).toMatchObject({code: 'restart'});
        const [endSnap, fill, stopped] = added.slice(2);
        expect(endSnap).toMatchObject({reason: 'end', pointMs: end, markBarMs: end - MINUTE, positionUsd: -10000});
        expect(fill).toMatchObject({cause: 'end', pointMs: end, barMs: end, decisionSeq: null, side: 'buy',
            amount: 10000, positionAfter: 0, laterBar: false});
        expect(endSnap.seq).toBeLessThan(fill.seq);
        expect(stopped).toMatchObject({cause: 'end', positionUsd: 0, closeFillSeq: fill.seq,
            lastSnapshotSeq: endSnap.seq});
        // E2's rule for an end fill: an end snapshot at the fill's bar (src/forward/evaluate.js, checkE2)
        expect(ofKind(r.lines, 'snapshot').filter(s => s.reason === 'end' && s.pointMs === fill.barMs))
            .toHaveLength(1);
        expect(ofKind(r.lines, 'alert').filter(a => a.code === 'read-failed')).toEqual([]);
        expect(r.lines.filter(l => typeof l.pointMs === 'number' && l.pointMs > end)).toEqual([]);
        expect(ofKind(r.lines, 'decision').filter(d => d.pointMs >= end)).toEqual([]);
    });

    test('the late end snapshot holds the same values as the on-time one, and the end fill is the same', async () => {
        const onTime = await attempt({start: end - HOUR, horizon: end + DAY, store: await storeAtCap(),
            reader: {barPrice: sparseBars(end)}});
        const late = await attempt({start: end + 10 * MINUTE, horizon: end + DAY, store: await storeAtCap(),
            reader: {barPrice: sparseBars(end)}});
        const endOf = (lines) => ofKind(lines, 'snapshot').filter(s => s.reason === 'end');
        expect(endOf(onTime.lines)).toHaveLength(1);
        expect(endOf(late.lines)).toHaveLength(1);
        expect(valuesOf(endOf(late.lines)[0])).toEqual(valuesOf(endOf(onTime.lines)[0]));
        const fillOf = (lines) => valuesOf(ofKind(lines, 'paperFill').filter(f => f.cause === 'end')[0]);
        const lateFill = fillOf(late.lines);
        const onTimeFill = fillOf(onTime.lines);
        // the retries differ: the late fill reads at once, the on-time one waits for the bar
        delete lateFill.retries;
        delete onTimeFill.retries;
        expect(lateFill).toEqual(onTimeFill);
    });

    test('P\'s 07:59 bar never comes: the end snapshot is marked at the latest earlier bar, as the evaluation\'s '
        + 'rebuild marks a point, and then the end fill', async () => {
        const store = await storeAtCap();
        const r = await attempt({start: end - HOUR, horizon: end + DAY, store, reader: {
            barAt: (t) => (t === end - MINUTE ? Infinity : t + MINUTE + S), barPrice: sparseBars(end)}});
        expect(r.code).toBe(0);
        const tail = r.lines.slice(-3);
        expect(kinds(tail)).toEqual(['snapshot', 'paperFill', 'stopped']);
        expect(tail[0]).toMatchObject({reason: 'end', pointMs: end, markBarMs: end - 2 * MINUTE});
        expect(tail[1]).toMatchObject({cause: 'end', barMs: end});
        expect(ofKind(r.lines, 'alert').filter(a => a.code === 'read-failed')).toEqual([]);
    });

    test('no end snapshot can be read: no end fill either; stopped keeps the open position for the evaluation',
        async () => {
            const store = await storeAtCap();
            // no bar in the day before P ever comes; P's own bar does
            const r = await attempt({start: end - HOUR, horizon: end + DAY, store, reader: {
                barAt: (t) => (t >= end - DAY && t < end ? Infinity : t + MINUTE + S), barPrice: sparseBars(end)}});
            expect(r.code).toBe(0);
            expect(ofKind(r.lines, 'snapshot').filter(s => s.reason === 'end')).toEqual([]);
            expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toEqual([]);
            expect(ofKind(r.lines, 'alert').filter(a => a.code === 'read-failed').map(a => a.pointMs)).toEqual([end]);
            expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: -10000,
                closeFillSeq: null});
        });

    test('a cause from poll while the end read waits stops the attempt, with no end snapshot', async () => {
        const store = await storeAtCap();
        // P's 07:59 bar never comes, so the end read is still trying when the poll trips
        const r = await attempt({start: end - HOUR, horizon: end + DAY, store, hooks: {
            poll: ({run}) => (run.exNow() >= end + 3 * MINUTE ? 'owner' : null)}, reader: {
            barAt: (t) => (t >= end - DAY && t < end ? Infinity : t + MINUTE + S), barPrice: sparseBars(end)}});
        expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'owner'})]);
        expect(ofKind(r.lines, 'snapshot').filter(s => s.reason === 'end')).toEqual([]);
        expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toEqual([]);
    });

    test('a non-retriable error on the end read ends it at once: read-failed, no end snapshot, no end fill',
        async () => {
            const store = await storeAtCap();
            // the decision read's final try (08:01:50) is the first bar read from then on; the end read, started
            // at the same time, makes the second, and that one fails as non-retriable
            let late = 0;
            const r = await attempt({start: end - HOUR, horizon: end + DAY, store, reader: {
                barAt: (t) => (t === end - MINUTE ? Infinity : t + MINUTE + S), barPrice: sparseBars(end),
                onCall: (method, args, now) => {
                    if (method === 'minuteBars' && now >= end + 110 * S && ++late >= 2) {
                        throw new D.PublicReadError('a bar off the minute', false);
                    }
                }}});
            expect(r.code).toBe(0);
            expect(ofKind(r.lines, 'snapshot').filter(s => s.reason === 'end')).toEqual([]);
            expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toEqual([]);
            expect(ofKind(r.lines, 'alert').filter(a => a.code === 'read-failed').map(a => a.pointMs)).toEqual([end]);
            // one end-read request, then nothing more
            expect(late).toBe(2);
            expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'stopped', cause: 'end', positionUsd: -10000});
        });
});

describe('#371 item 5: fillKind refuses an amount or position that is not whole 10 USD contracts', () => {
    test('a non-multiple of 10 USD throws; whole contracts are classified as before', () => {
        expect(() => loop.fillKind({side: 'sell', amount: 15, positionAfter: -15})).toThrow(/whole 10 USD/);
        expect(() => loop.fillKind({side: 'buy', amount: 10, positionAfter: -0.5})).toThrow(/whole 10 USD/);
        expect(() => loop.fillKind({side: 'buy', amount: 10.000001, positionAfter: 0})).toThrow(/whole 10 USD/);
        expect(loop.fillKind({side: 'sell', amount: 10000, positionAfter: -10000})).toBe('entry');
        expect(loop.fillKind({side: 'buy', amount: 10000, positionAfter: 0})).toBe('exit');
    });
});

describe('#371 item 8: the 08:02:00 cut-off of the decision read (section 1.5, errata 4, ruling (B))', () => {
    // the 07:59 bar is first readable at 08:01:50, so only the final try can hold the 07:59 close
    const closeAtFinal = (t) => (t === P0 - MINUTE ? P0 + 110 * S : t + MINUTE + S);
    const slowFinalBars = (ms) => (m, now) => (m === 'minuteBars' && now >= P0 + 110 * S && now < P0 + 3 * MINUTE
        ? ms : 0);

    test('a final response that completes at 08:01:59.999 is used', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, reader: {barAt: closeAtFinal,
            latencyMs: slowFinalBars(9999)}});
        const finalBars = callsOf(r.reader, 'minuteBars').filter(c => c.now === P0 + 110 * S);
        expect(finalBars).toHaveLength(1);
        const [dec] = ofKind(r.lines, 'decision');
        expect(dec).toMatchObject({pointMs: P0, barMs: P0 - MINUTE, atMs: P0 + 120 * S - 1});
        expect(ofKind(r.lines, 'alert')).toEqual([]);
    });

    test('a final response that completes at 08:02:00.001 is not used: no decision, read-failed, a missed day',
        async () => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, reader: {barAt: closeAtFinal,
                latencyMs: slowFinalBars(10001)}});
            expect(ofKind(r.lines, 'decision')).toEqual([]);
            expect(ofKind(r.lines, 'snapshot')).toEqual([]);
            expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'read-failed', pointMs: P0,
                values: [P0]})]);
            // the next day still decides: one miss does not stop the attempt (OF1 needs two)
            expect(ofKind(r.lines, 'stopped')).toEqual([]);
        });

    test('a response that completes after 08:02:00 with the 08:00 row is not held: the decision is on the rows '
        + 'held at 08:02:00, and the row is late-row the next day', async () => {
        // the 08:00 row is first readable at 08:01:50; the final try's bars complete at 08:02:00.001
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR, reader: {
            rowAt: (t) => (t === P0 ? P0 + 110 * S : t + 2 * S), latencyMs: slowFinalBars(10001)}});
        const [dec] = ofKind(r.lines, 'decision');
        expect(dec).toMatchObject({pointMs: P0, rowsUsed: 167, lastRowMs: P0 - HOUR});
        expect(ofKind(r.lines, 'alert').filter(a => a.code === 'late-row')).toEqual([expect.objectContaining({
            pointMs: P0})]);
    });

    /** The exchange time at which each decision-read try of point 0 started (its server-time call). */
    const tries = (r) => callsOf(r.reader, 'serverTime').filter(c => c.now >= P0 && c.now < P0 + 3 * MINUTE)
        .map(c => c.now - P0);

    test.each([
        // the 08:01:45 try's server time returns at 08:01:49; a rows request then, open for 10 s, would end at
        // 08:01:59: the grid makes no request after 08:01:45, so the final try starts at 08:01:50
        ['a fast server time at 08:01:45', (m, now) => (now === P0 + 105 * S ? 4 * S : 0), 110 * S],
        // the 08:01:45 try's server time is open for its whole 10 s timeout: the final try waits for it
        ['a server time open until 08:01:55', (m, now) => (now === P0 + 105 * S && m === 'serverTime' ? 10 * S : 0),
            115 * S],
        ['no request open at 08:01:50', () => 0, 110 * S],
    ])('the final try starts no earlier than 08:01:50 and no later than 08:01:55: %s', async (name, latency, at) => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, reader: {latencyMs: latency,
            rowAt: (t) => (t === P0 ? Infinity : t + 2 * S)}});
        const final = tries(r).pop();
        expect(final).toBe(at);
        expect(final).toBeGreaterThanOrEqual(110 * S);
        expect(final).toBeLessThanOrEqual(115 * S);
        // ruling (B): one request at a time; no call starts before the previous one has returned
        const calls = r.reader.calls.filter(c => c.now >= P0 && c.now < P0 + 3 * MINUTE);
        for (let i = 1; i < calls.length; i++) {
            expect(calls[i].now).toBeGreaterThanOrEqual(calls[i - 1].now + latency(calls[i - 1].method,
                calls[i - 1].now));
        }
        // no grid try's request starts after 08:01:45
        expect(calls.filter(c => c.now > P0 + 105 * S && c.now < final)).toEqual([]);
    });
});

describe('#383 item 6 (O8 in #379): every bars call of the decision read is cut off at 08:02:00', () => {
    // A data gap: the account has charged nothing for 11 days, so point 0's bars are read in two chunks
    const GAP_FROM = P0 - 11 * DAY;
    function gapPaper() {
        const p = D.fakePaperAccount();
        const real = p.newAccount;
        p.newAccount = (equity) => Object.assign(real(equity), {fundingThroughMs: GAP_FROM});
        return p;
    }
    const closeAtFinal = (t) => (t === P0 - MINUTE ? P0 + 110 * S : t + MINUTE + S);
    // The decision read's bar calls (the fill read's start at P0)
    const barCalls = (r) => callsOf(r.reader, 'minuteBars').filter(c => c.now >= P0 && c.now < P0 + 3 * MINUTE &&
        c.toMs <= P0);

    test('a two-chunk read that completes by 08:02:00 decides, as before', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, paper: gapPaper(),
            reader: {barAt: closeAtFinal}});
        const final = barCalls(r).filter(c => c.now >= P0 + 110 * S);
        expect(final.map(c => [c.fromMs, c.toMs])).toEqual([[GAP_FROM, GAP_FROM + 10 * DAY], [GAP_FROM + 10 * DAY,
            P0]]);
        expect(ofKind(r.lines, 'decision')).toEqual([expect.objectContaining({pointMs: P0})]);
    });

    test('a two-chunk read whose second chunk completes after 08:02:00 is unusable: no decision, a missed day',
        async () => {
            // the final try's first chunk takes 5 s, its second 5.001 s: it completes at 08:02:00.001
            const latency = (m, now, args) => (m === 'minuteBars' && now >= P0 + 110 * S && now < P0 + 3 * MINUTE ?
                (args.fromMs === GAP_FROM ? 5 * S : 5 * S + 1) : 0);
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, paper: gapPaper(),
                reader: {barAt: closeAtFinal, latencyMs: latency}});
            expect(ofKind(r.lines, 'decision')).toEqual([]);
            expect(ofKind(r.lines, 'snapshot')).toEqual([]);
            expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'read-failed', pointMs: P0})]);
        });

    test('a first chunk that completes after 08:02:00 starts no second call: the read stops there', async () => {
        const latency = (m, now, args) => (m === 'minuteBars' && now >= P0 + 110 * S && now < P0 + 3 * MINUTE &&
            args.fromMs === GAP_FROM ? 10 * S + 1 : 0);
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, paper: gapPaper(),
            reader: {barAt: closeAtFinal, latencyMs: latency}});
        expect(barCalls(r).filter(c => c.now > P0 + 2 * MINUTE)).toEqual([]);
        expect(ofKind(r.lines, 'decision')).toEqual([]);
        expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'read-failed', pointMs: P0})]);
    });

    test('a grid try starts no chunk after 08:01:45: a slow first chunk at 08:01:45 leaves the rest to the final try',
        async () => {
            const latency = (m, now, args) => (m === 'minuteBars' && now === P0 + 105 * S && args.fromMs === GAP_FROM
                ? 2 * S : 0);
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, paper: gapPaper(),
                reader: {barAt: closeAtFinal, latencyMs: latency}});
            expect(barCalls(r).filter(c => c.now > P0 + 105 * S && c.now < P0 + 110 * S)).toEqual([]);
            expect(ofKind(r.lines, 'decision')).toEqual([expect.objectContaining({pointMs: P0})]);
        });
});

describe('#371 items 2 and 8: edges of the grid and of a refusal', () => {
    test('a grid slot woken after 08:01:45 makes no request; the final try comes next, at 08:01:50', async () => {
        const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + HOUR});
        const store = D.fakeLedgerStore();
        const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
        const reader = D.fakeReader({clock, rowRate: () => HIGH, barPrice: () => 10000,
            rowAt: (t) => (t === P0 ? Infinity : t + 2 * S)});
        let late = false;
        // the wake at the 08:01:45 slot comes 2 s late (a slow host)
        const poll = () => {
            if (!late && clock.now() === P0 + 105 * S) {
                late = true;
                clock.advance(2 * S);
            }
            return null;
        };
        try {
            await loop.runAttempt({config: CONFIG, reader, ledger, paper: D.fakePaperAccount(), clock, restart: false,
                hooks: {poll}, stdout: () => {}, stderr: () => {}});
        } catch (e) {
            if (e.name !== 'HorizonReached') {
                throw e;
            }
        }
        expect(late).toBe(true);
        const tries = callsOf(reader, 'serverTime').filter(c => c.now >= P0 && c.now < P0 + 3 * MINUTE)
            .map(c => c.now - P0);
        expect(tries.slice(-2)).toEqual([95 * S, 110 * S]);
        expect(ofKind(store.folders.get(DIR), 'decision')[0]).toMatchObject({retries: 10});
    });

    test('a refusal on a ledger that then cannot be read writes nothing more; exit 0', async () => {
        const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + HOUR});
        const store = D.fakeLedgerStore();
        const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
        const realAppend = ledger.append;
        const realLast = ledger.last;
        let refused = false;
        ledger.append = (kind, record) => {
            if (kind === 'decision') {
                refused = true;
                throw Object.assign(new Error('decision: a field is outside the allowlist'),
                    {name: 'LedgerError', code: 'BAD_RECORD'});
            }
            return realAppend(kind, record);
        };
        ledger.last = (kind) => {
            if (refused) {
                throw Object.assign(new Error('the last line has no newline'), {name: 'LedgerError',
                    code: 'BAD_CHAIN'});
            }
            return realLast(kind);
        };
        const err = [];
        const code = await loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock, rowRate: () => HIGH,
            barPrice: () => 10000}), ledger, paper: D.fakePaperAccount(), clock, restart: false, hooks: {},
        stdout: () => {}, stderr: (l) => err.push(l)});
        expect(code).toBe(0);
        expect(kinds(store.folders.get(DIR))).toEqual(['point0', 'snapshot']);
        expect(err).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| unexpected error: LedgerError BAD_RECORD/)]);
    });

    /** Point 0, the host clock 9 s off at the first try; the ledger's clock-skew alert append throws `code`. */
    function skewAlertRefused(code) {
        const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + HOUR});
        const store = D.fakeLedgerStore();
        const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
        const realAppend = ledger.append;
        ledger.append = (kind, record) => {
            if (kind === 'alert' && record.code === 'clock-skew') {
                throw Object.assign(new Error('alert: the ledger refused the record'), {name: 'LedgerError', code});
            }
            return realAppend(kind, record);
        };
        const err = [];
        const run = loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock, rowRate: () => HIGH,
            barPrice: () => 10000, skewMs: (now) => (now < P0 + 10 * S ? 9 * S : 0)}), ledger,
        paper: D.fakePaperAccount(), clock, restart: false, hooks: {}, stdout: () => {}, stderr: (l) => err.push(l)});
        return {run, lines: store.folders.get(DIR), err};
    }

    test('#390 item 3: the ledger refuses the clock-skew alert: OF2, not a missed day; stopped; exit 0',
        async () => {
            const r = skewAlertRefused('BAD_RECORD');
            expect(await r.run).toBe(0);
            expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['OF2']);
            expect(ofKind(r.lines, 'stopped')).toEqual([expect.objectContaining({cause: 'OF2'})]);
            expect(ofKind(r.lines, 'decision')).toEqual([]);
            // the clock-skew line printed before its append, the handler's one unexpected-error line (#371 item 2),
            // then the OF2 stop's own line; no missed-day (read-failed) line
            expect(r.err).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| clock-skew: /),
                'ALERT | carry-fwd | unexpected error: LedgerError BAD_RECORD: alert: the ledger refused the record ' +
                '| the attempt stops as OF2 (section 3.3)', expect.stringMatching(/^ALERT \| carry-fwd \| OF2: /)]);
        });

    test('#390 item 3: a filesystem failure writing the clock-skew alert throws, so the runner exits 1', async () => {
        const r = skewAlertRefused('IO');
        await expect(r.run).rejects.toThrow(/refused the record/);
        expect(kinds(r.lines)).toEqual(['point0']);
    });

    test('unexpectedErrorLine: name, code and the first line of the message; anything thrown is named', () => {
        expect(loop.unexpectedErrorLine(Object.assign(new Error('a\nb'), {code: 'EIO'}), 'next')).toBe(
            'ALERT | carry-fwd | unexpected error: Error EIO: a | next');
        expect(loop.unexpectedErrorLine('text', 'n')).toBe('ALERT | carry-fwd | unexpected error: Error: text | n');
        expect(loop.unexpectedErrorLine(undefined, 'n')).toBe(
            'ALERT | carry-fwd | unexpected error: Error: undefined | n');
        expect(loop.unexpectedErrorLine({name: 'X', code: 'not a code', message: 'm'}, 'n')).toBe(
            'ALERT | carry-fwd | unexpected error: X: m | n');
        // no control character, no pipe and no free-text name reach the line
        expect(loop.unexpectedErrorLine({name: 'Bad name\x1b', message: 'a\x1b[31m|b\rc'}, 'n')).toBe(
            'ALERT | carry-fwd | unexpected error: Error: a?[31m?b | n');
    });
});
