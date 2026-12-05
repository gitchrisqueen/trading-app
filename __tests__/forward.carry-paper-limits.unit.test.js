/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner's risk limits, kill switch and stop procedure (scripts/forward/carry-paper-limits.js, issue
 * #339), as sections 3.2, 3.3, 3.4, 5.3, 6 and 7 of docs/go-no-go/forward-test-carry-testnet.md fix them (with errata
 * 1 and 2) and the coordinator's rulings on #339: RL1, RL2, RL4 and RL5 at the check times of section 3.2 (RL3 is
 * removed in paper mode, RL6 is the kill switch); the kill-switch file seen within 5 minutes and its first line
 * mapped to the recorded cause as the table of section 3.4 says; the stop: the ALERT line and the `alert` record, one
 * paper close fill, cause `stop`, at the open of the first bar that starts at or after the trip time rounded up to the
 * minute, the stop snapshot at that bar's open time, then the `stopped` record, exit 0, or a null `closeFillSeq` when
 * that bar is not read within 30 minutes; before point 0 only `stopped`; the OF2 stops; and the cause-to-verdict table
 * of section 7. Fake time, doubles built to section 5.3 (__mocks__/carryPaperDoubles.js), no network.
 */

const loop = require('../scripts/forward/carry-paper-loop');
const limits = require('../scripts/forward/carry-paper-limits');
const runner = require('../scripts/forward/carry-paper');
const D = require('../__mocks__/carryPaperDoubles');
const evaluate = require('../src/forward/evaluate');

const S = 1000;
const MINUTE = 60 * S;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const P0 = Date.parse('2026-12-09T08:00:00Z');
const CONFIG = runner.loadConfig(runner.CONFIG_PATH);
const POINT0_LINE = {point0Ms: P0, point0: '2026-12-09T08:00:00Z', attemptId: 'carry-paper-a1', commit: 'a'.repeat(40),
    configSha256: 'b'.repeat(64), startingEquityBtc: 1, approvalId: D.APPROVAL_ID, schema: 1};
const DIR = 'state';
const KS = '/ks';
const HIGH = 0.00001;

/**
 * One attempt with #339's hooks, run until the horizon. `kill` is the kill-switch file: undefined (absent), a string
 * (its content), `{error}` (a read error) or a function of the exchange time that returns one of those. `frozen` is
 * the runner's OF4 check (null: unchanged), given to the loop and to the hooks as the runner gives it.
 */
async function attempt({start, horizon, store, reader = {}, kill, frozen, paper, extraHooks = {}, clock: given,
    beforeStop} = {}) {
    const clock = given || D.fakeClock(start, {horizonMs: horizon});
    const s = store || D.fakeLedgerStore();
    const opened = s.exists(DIR);
    const ledger = opened ? s.openLedger({dir: DIR}) : s.createLedger({dir: DIR, point0: POINT0_LINE});
    const r = D.fakeReader(Object.assign({clock, rowRate: () => HIGH, barPrice: () => 10000}, reader));
    const p = paper || D.fakePaperAccount();
    const err = [];
    const out = [];
    const reads = [];
    const killAt = () => (typeof kill === 'function' ? kill(clock.now()) : kill);
    const hooks = Object.assign(limits.createHooks({
        ledger,
        killSwitchFile: KS,
        files: {
            exists: (f) => {
                reads.push(clock.now());
                return f === KS && killAt() !== undefined;
            },
            readFirstLine: () => {
                const k = killAt();
                if (k && k.error) {
                    throw Object.assign(new Error('EACCES'), {code: 'EACCES'});
                }
                return k.split('\n')[0];
            },
        },
        frozenCheck: frozen || (() => null),
    }), extraHooks);
    if (beforeStop) {
        const real = hooks.stop;
        hooks.stop = (run, a) => {
            beforeStop(a);
            return real(run, a);
        };
    }
    let code;
    try {
        code = await loop.runAttempt({config: CONFIG, reader: r, ledger, paper: p, clock, restart: opened, hooks,
            frozenCheck: frozen || (() => null), stdout: (l) => out.push(l), stderr: (l) => err.push(l)});
    } catch (e) {
        if (e.name !== 'HorizonReached') {
            throw e;
        }
        code = 'horizon';
    }
    return {code, store: s, lines: s.folders.get(DIR), reader: r, paper: p, clock, err, out, reads};
}

const kinds = (lines) => lines.map(l => l.kind);
const ofKind = (lines, k) => lines.filter(l => l.kind === k);
const last = (lines) => lines[lines.length - 1];

// ------------------------------------------------------------------ the pure checks

const snap = (over) => Object.assign({kind: 'snapshot', seq: 1, reason: 'daily', pointMs: P0, positionUsd: 0,
    equityBtc: 1, markPrice: 10000, drawdownUsd: 0, drawdownBtc: 0}, over);
const dec = (over) => Object.assign({kind: 'decision', seq: 2, pointMs: P0, positionBefore: 0, target: 0,
    action: 'hold', orderAmount: 0, equityBtc: 1, price: 10000}, over);
const fill = (over) => Object.assign({kind: 'paperFill', seq: 3, cause: 'rebalance', pointMs: P0, barMs: P0,
    side: 'sell', amount: 10000, positionAfter: -10000}, over);

describe('RL1 over-hedge: the short above 1.10 x equity x mark price, at two daily points in a row', () => {
    test('the bound is 1.10 x equityBtc x the mark price: 11,000 USD at 1 BTC and 10,000 USD', () => {
        expect(limits.overHedged(snap({positionUsd: -11000}))).toBe(false);
        expect(limits.overHedged(snap({positionUsd: -11010}))).toBe(true);
        expect(limits.overHedged(snap({positionUsd: -11010, equityBtc: 1.01}))).toBe(false);
        expect(limits.overHedged(snap({positionUsd: -11010, markPrice: 10010}))).toBe(false);
        expect(limits.overHedged(snap({positionUsd: 20000}))).toBe(false);
    });

    test('at a decision the short is the one the decision leaves: its target when it trades, else unchanged', () => {
        expect(limits.overHedged(dec({positionBefore: -11010, action: 'hold', target: -10000}))).toBe(true);
        expect(limits.overHedged(dec({positionBefore: -11010, action: 'skip', target: -11010}))).toBe(true);
        expect(limits.overHedged(dec({positionBefore: -11010, action: 'trade', target: -10000}))).toBe(false);
        expect(limits.overHedged(dec({positionBefore: -11010, action: 'trade', target: -11010, price: 10000})))
            .toBe(true);
    });

    // #383 item 5 (J4 in #379): RL1 counts once per daily point, on the position the point's decision leaves
    const day = (n) => P0 + n * DAY;
    const over = (n, seq) => [snap({seq, pointMs: day(n), positionUsd: -11010}),
        dec({seq: seq + 1, pointMs: day(n), positionBefore: -11010, action: 'hold', target: -11010})];
    const inside = (n, seq) => [snap({seq, pointMs: day(n), positionUsd: -11010}),
        dec({seq: seq + 1, pointMs: day(n), positionBefore: -11010, action: 'trade', target: -10000})];
    const checkAll = (L, lines) => lines.map(line => L.check({after: line.kind, line}));

    test('one day over the limit does not trip: its snapshot and its decision are one point', () => {
        const L = limits.createLimits({ledger: null});
        expect(checkAll(L, over(0, 1))).toEqual([null, null]);
    });

    test('two consecutive days over the limit trip, at the second day\'s decision', () => {
        const L = limits.createLimits({ledger: null});
        expect(checkAll(L, [...over(0, 1), ...over(1, 3)])).toEqual([null, null, null,
            {cause: 'RL1', values: [-11010, 1, 10000]}]);
    });

    // #390 item 2: an owner kill switch maps to RL1 only on RL1's own rule, two consecutive points over the limit
    test.each([[1, 'owner'], [2, 'RL1']])('an owner stop with %i point(s) over the limit is recorded as %s',
        async (points, cause) => {
            const L = limits.createLimits({ledger: null});
            checkAll(L, points === 1 ? over(0, 1) : [...over(0, 1), ...over(1, 3)]);
            const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, limits: L, frozenCheck: () => null,
                files: {exists: () => true, readFirstLine: () => 'owner'}});
            const trip = await hooks.poll({run: {}});
            const writes = [];
            const run = {ledger: {firstLine: () => POINT0_LINE, last: () => null}, exNow: () => day(2) + HOUR,
                accountKnown: () => false, stderr: (l) => writes.push(['stderr', l]),
                alert: (code) => writes.push(['alert', code]), append: (kind, r) => writes.push([kind, r]),
                lastSnapshotSeq: () => 2 * points};
            expect(await hooks.stop(run, trip)).toBe(0);
            expect(writes.filter(w => w[0] === 'stopped')).toEqual([['stopped', expect.objectContaining({cause})]]);
            expect(writes.filter(w => w[0] === 'alert')).toEqual(cause === 'RL1' ? [['alert', 'RL1']] : []);
        });

    test('a day over, a day back inside the band, a day over does not trip', () => {
        const L = limits.createLimits({ledger: null});
        expect(checkAll(L, [...over(0, 1), ...inside(1, 3), ...over(2, 5)])).toEqual([null, null, null, null, null,
            null]);
    });

    test('a snapshot over that its decision trades back inside the band leaves the point inside', () => {
        const L = limits.createLimits({ledger: null});
        expect(checkAll(L, [...inside(0, 1), ...over(1, 3)])).toEqual([null, null, null, null]);
    });

    test('a restart between two over-limit days still trips on the second day; restart snapshots are not points',
        () => {
            const store = D.fakeLedgerStore();
            const l = store.createLedger({dir: DIR, point0: POINT0_LINE});
            l.lines.push(...over(0, 1), snap({seq: 3, reason: 'restart', pointMs: null, positionUsd: -11010}));
            const L = limits.createLimits({ledger: l});
            // the restart snapshot itself neither trips nor advances the count
            expect(L.check({after: 'snapshot', line: snap({seq: 4, reason: 'restart', pointMs: null,
                positionUsd: -11010})})).toBeNull();
            expect(checkAll(L, over(1, 5))).toEqual([null, {cause: 'RL1', values: [-11010, 1, 10000]}]);
            // rebuilt per point: the same ledger with day 1 inside does not trip on day 2
            l.lines.push(...inside(1, 5));
            expect(checkAll(limits.createLimits({ledger: l}), over(2, 7))).toEqual([null, null]);
        });

    test('a point with no decision uses its daily snapshot: the end point P, and a restart before the decision',
        () => {
            const L = limits.createLimits({ledger: null});
            expect(checkAll(L, [...over(0, 1), snap({seq: 3, reason: 'end', pointMs: day(1), positionUsd: -11010})]))
                .toEqual([null, null, {cause: 'RL1', values: [-11010, 1, 10000]}]);
            const store = D.fakeLedgerStore();
            const l = store.createLedger({dir: DIR, point0: POINT0_LINE});
            // day 0 has its daily snapshot only (the runner restarted before the decision, and missed the day)
            l.lines.push(snap({seq: 1, pointMs: day(0), positionUsd: -11010}));
            expect(checkAll(limits.createLimits({ledger: l}), over(1, 2))).toEqual([null,
                {cause: 'RL1', values: [-11010, 1, 10000]}]);
        });
});

describe('RL2 wrong side: any long paper position', () => {
    test('a long snapshot or a decision that holds or makes a long trips at once', () => {
        const L = limits.createLimits({ledger: null});
        expect(L.check({after: 'snapshot', line: snap({positionUsd: 10})})).toEqual({cause: 'RL2', values: [10]});
        expect(limits.createLimits({ledger: null}).check({after: 'decision', line: dec({positionBefore: 10})}))
            .toEqual({cause: 'RL2', values: [10]});
        expect(limits.createLimits({ledger: null}).check({after: 'decision',
            line: dec({positionBefore: 0, action: 'trade', target: 20})})).toEqual({cause: 'RL2', values: [20]});
        expect(limits.createLimits({ledger: null}).check({after: 'snapshot', line: snap({positionUsd: 0})}))
            .toBeNull();
    });
});

describe('RL4 runaway fills: more than 1 paper fill a day, or more traded than the decision plus 10 USD', () => {
    function ledgerWith(lines) {
        const store = D.fakeLedgerStore();
        const l = store.createLedger({dir: DIR, point0: POINT0_LINE});
        lines.forEach((x, i) => l.lines.push(Object.assign({}, x, {seq: i + 1})));
        return l;
    }
    const check = (l) => limits.createLimits({ledger: l}).check({after: 'snapshot',
        line: snap({seq: 99, pointMs: P0 + DAY, positionUsd: -10000})});

    test('one fill of the decision\'s amount passes; a second fill that day trips', () => {
        const trade = dec({action: 'trade', target: -10000, orderAmount: 10000});
        expect(check(ledgerWith([trade, fill()]))).toBeNull();
        expect(check(ledgerWith([trade, fill({amount: 5000}), fill({amount: 5000, barMs: P0 + MINUTE})])))
            .toEqual({cause: 'RL4', values: [P0, 2, 10000, 10000]});
    });

    test('more traded than the decision\'s amount plus 10 USD trips; 10 USD more does not', () => {
        const trade = dec({action: 'trade', target: -10000, orderAmount: 10000});
        expect(check(ledgerWith([trade, fill({amount: 10010})]))).toBeNull();
        expect(check(ledgerWith([trade, fill({amount: 10020})]))).toEqual({cause: 'RL4',
            values: [P0, 1, 10020, 10000]});
        // a fill on a day whose decision held, or with no decision, is traded beyond a decision of 0
        expect(check(ledgerWith([dec(), fill({amount: 20})]))).toMatchObject({cause: 'RL4'});
        expect(check(ledgerWith([fill({amount: 20})]))).toMatchObject({cause: 'RL4'});
    });

    test('the stop and end closes are exempt', () => {
        const trade = dec({action: 'trade', target: -10000, orderAmount: 10000});
        expect(check(ledgerWith([trade, fill(), fill({cause: 'stop', pointMs: null, barMs: P0 + HOUR,
            side: 'buy'}), fill({cause: 'end', barMs: P0 + 2 * HOUR, side: 'buy'})]))).toBeNull();
    });

    test('a later bar (08:01) is still that day\'s fill', () => {
        const trade = dec({action: 'trade', target: -10000, orderAmount: 10000});
        expect(check(ledgerWith([trade, fill({barMs: P0 + MINUTE})]))).toBeNull();
    });
});

describe('RL5 drawdown: the daily equity\'s drawdown above 35% in USD or in BTC', () => {
    test('trips above 0.35 in either currency, after a snapshot only', () => {
        const L = () => limits.createLimits({ledger: null});
        expect(L().check({after: 'snapshot', line: snap({drawdownUsd: 0.35, drawdownBtc: 0.35})})).toBeNull();
        expect(L().check({after: 'snapshot', line: snap({drawdownUsd: 0.351})})).toEqual({cause: 'RL5',
            values: [0.351, 0]});
        expect(L().check({after: 'snapshot', line: snap({drawdownBtc: 0.4})})).toEqual({cause: 'RL5',
            values: [0, 0.4]});
        expect(L().check({after: 'decision', line: Object.assign(dec(), {drawdownUsd: 0.9})})).toBeNull();
    });

    test('a restart or stop snapshot is not a daily point: the last daily snapshot\'s drawdown is the value', () => {
        const store = D.fakeLedgerStore();
        const l = store.createLedger({dir: DIR, point0: POINT0_LINE});
        l.lines.push(snap({seq: 1, drawdownUsd: 0.1}));
        expect(limits.createLimits({ledger: l}).check({after: 'snapshot',
            line: snap({seq: 2, reason: 'restart', drawdownUsd: 0.5})})).toBeNull();
        l.lines.push(snap({seq: 2, drawdownUsd: 0.36}));
        expect(limits.createLimits({ledger: l}).check({after: 'snapshot',
            line: snap({seq: 3, reason: 'restart', drawdownUsd: 0})})).toMatchObject({cause: 'RL5'});
    });
});

describe('the check times of section 3.2', () => {
    test('RL1, RL2 and RL4 after a decision and a snapshot, RL5 after a snapshot; nothing after a paper fill',
        () => {
            const L = limits.createLimits({ledger: null});
            expect(L.check({after: 'paperFill', line: fill({positionAfter: 10})})).toBeNull();
            expect(limits.CHECKS).toEqual({decision: ['RL1', 'RL2', 'RL4'], snapshot: ['RL1', 'RL2', 'RL4', 'RL5']});
            expect(limits.RISK_LIMITS).toEqual(['RL1', 'RL2', 'RL4', 'RL5']);
        });

    test('in the loop: the limits see every snapshot, decision and fill line; a fill line checks nothing',
        async () => {
            const seen = [];
            const L = limits.createLimits({ledger: null});
            const spy = jest.spyOn(L, 'check');
            const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, files: {exists: () => false},
                frozenCheck: () => null, limits: L});
            const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + DAY + HOUR});
            const store = D.fakeLedgerStore();
            const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
            await loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock, rowRate: () => HIGH,
                barPrice: () => 10000}), ledger, paper: D.fakePaperAccount(), clock, restart: false, hooks,
            stdout: () => {}, stderr: () => {}}).catch(e => seen.push(e.name));
            expect(seen).toEqual(['HorizonReached']);
            expect(spy.mock.calls.map(([c]) => c.after)).toEqual(['snapshot', 'decision', 'paperFill', 'snapshot',
                'decision']);
        });
});

// ------------------------------------------------------------------ the stop procedure in the loop

describe('a risk-limit trip: ALERT, alert, close fill, stop snapshot, stopped, exit 0 (section 3.2)', () => {
    // RL5: the paper account's snapshot at point 0 + 1 day reads a 40% drawdown in BTC and in USD (a double: the
    // real module's figures, with the drawdown fields set)
    function crashingPaper() {
        const p = D.fakePaperAccount();
        const real = p.snapshotOf;
        p.snapshotOf = (a, m) => {
            const s = real(a, m);
            return m.markBarMs === P0 + DAY - MINUTE ? Object.assign(s, {drawdownUsd: 0.4, drawdownBtc: 0.4}) : s;
        };
        return p;
    }

    test('RL5 at the daily snapshot: the close at the open of the first bar at or after the trip, worsened 2 ticks',
        async () => {
            const T = P0 + DAY;
            const r = await attempt({start: P0 - MINUTE, horizon: T + 2 * HOUR, paper: crashingPaper(),
                reader: {barPrice: (t) => (t === T + MINUTE ? {open: 10040, close: 10050} : 10000)}});
            expect(r.code).toBe(0);
            expect(kinds(r.lines).slice(4)).toEqual(['snapshot', 'alert', 'paperFill', 'snapshot', 'stopped']);
            const [, , , , trip, alert, close, stopSnap, stopped] = r.lines;
            expect(trip).toMatchObject({reason: 'daily', pointMs: T});
            expect(trip.drawdownBtc).toBeGreaterThan(0.35);
            // tripped at 08:00:05; the first bar that starts after it is 08:01; read from 08:02:10
            expect(close).toMatchObject({cause: 'stop', pointMs: null, decisionSeq: null, barMs: T + MINUTE,
                laterBar: false, side: 'buy', amount: 10000, open: 10040, fillPrice: 10041, feeRate: 0.00035,
                positionAfter: 0});
            expect(close.atMs).toBe(T + 2 * MINUTE + 10 * S);
            // errata 2: the stop snapshot's pointMs is the stop bar's open time
            expect(stopSnap).toMatchObject({reason: 'stop', pointMs: T + MINUTE, markBarMs: T + MINUTE,
                markPrice: 10050, positionUsd: 0});
            expect(alert).toMatchObject({code: 'RL5', pointMs: T});
            expect(alert.values).toHaveLength(2);
            expect(stopped).toMatchObject({cause: 'RL5', positionUsd: 0, closeFillSeq: close.seq,
                lastSnapshotSeq: stopSnap.seq});
            expect(r.err.filter(l => l.startsWith('ALERT'))).toEqual([
                expect.stringMatching(/^ALERT \| carry-fwd \| RL5: .+ \(0\.4, 0\.4\) \| .+$/),
                'ALERT | carry-fwd | stop pending | waiting for the stop bar (cause RL5) | do not stop the unit']);
            expect(r.paper.calls.map(c => c.method)).toContain('applyFill');
            // no decision at the point that tripped
            expect(ofKind(r.lines, 'decision').map(d => d.pointMs)).toEqual([P0]);
        });

    test('the stop bar not read within 30 minutes: read-failed, then stopped with a null closeFillSeq and the '
        + 'open position', async () => {
        const T = P0 + DAY;
        const r = await attempt({start: P0 - MINUTE, horizon: T + 2 * HOUR, paper: crashingPaper(),
            reader: {barAt: (t) => (t > T ? Infinity : t + MINUTE + S)}});
        expect(r.code).toBe(0);
        expect(kinds(r.lines).slice(4)).toEqual(['snapshot', 'alert', 'alert', 'stopped']);
        const [alert, failed, stopped] = r.lines.slice(5);
        expect(failed).toMatchObject({code: 'read-failed', values: [T + MINUTE]});
        expect(alert).toMatchObject({code: 'RL5'});
        expect(stopped).toMatchObject({cause: 'RL5', positionUsd: -10000, closeFillSeq: null, lastSnapshotSeq: 4});
        // the stop read reads from the first bar not yet charged (T), so funding can be charged to the stop bar
        const tries = r.reader.calls.filter(c => c.method === 'minuteBars' && c.fromMs === T);
        expect(tries[0].now).toBe(T + 2 * MINUTE + 10 * S);
        expect(tries[tries.length - 1].now).toBeLessThanOrEqual(T + 5 * S + 29 * MINUTE + 50 * S);
        expect(stopped.atMs).toBeLessThanOrEqual(T + 5 * S + 30 * MINUTE);
    });

    test('a non-retriable error on the stop bar read ends it at once: null closeFillSeq', async () => {
        const T = P0 + DAY;
        const r = await attempt({start: P0 - MINUTE, horizon: T + 2 * HOUR, paper: crashingPaper(),
            reader: {onCall: (m, a) => {
                if (m === 'minuteBars' && a.fromMs === T) {
                    throw new D.PublicReadError('a redirect', false);
                }
            }}});
        expect(last(r.lines)).toMatchObject({cause: 'RL5', closeFillSeq: null, positionUsd: -10000});
    });

    test('the bar after the trip absent: the first later bar is used, laterBar true', async () => {
        const T = P0 + DAY;
        const r = await attempt({start: P0 - MINUTE, horizon: T + 2 * HOUR, paper: crashingPaper(),
            reader: {barPrice: (t) => (t === T + MINUTE ? null : 10000)}});
        const close = ofKind(r.lines, 'paperFill').find(f => f.cause === 'stop');
        expect(close).toMatchObject({barMs: T + 2 * MINUTE, laterBar: true});
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['RL5', 'missing-bar']);
        expect(ofKind(r.lines, 'snapshot').pop()).toMatchObject({reason: 'stop', pointMs: T + 2 * MINUTE});
    });

    test('flat at the trip: no close fill, no bar read; the ALERT, the alert and stopped', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, extraHooks: {
            checkLimits: ({after}) => (after === 'snapshot' ? {cause: 'RL2', values: [5]} : null)}});
        expect(kinds(r.lines)).toEqual(['point0', 'snapshot', 'alert', 'stopped']);
        expect(r.lines[2]).toMatchObject({code: 'RL2', values: [5]});
        expect(r.lines[3]).toMatchObject({cause: 'RL2', positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: 1});
    });

    // Equity 0.88 BTC at point 0 + 1 day while short 10,000 USD: 10,000 > 1.10 x 0.88 x 10,000 = 9,680
    function overHedgedPaper() {
        const p = D.fakePaperAccount();
        const real = p.snapshotOf;
        p.snapshotOf = (a, m) => (m.markBarMs === P0 + DAY - MINUTE ? Object.assign(real(a, m), {equityBtc: 0.88})
            : real(a, m));
        return p;
    }

    test('an over-hedged snapshot that the decision trades back inside the band does not trip RL1', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY + HOUR, paper: overHedgedPaper()});
        expect(ofKind(r.lines, 'stopped')).toEqual([]);
        expect(ofKind(r.lines, 'decision')[1]).toMatchObject({action: 'trade', reason: 'outside band'});
    });

    test('#383 item 5: an over-hedged snapshot then a skipped day (position kept) is one point: no RL1', async () => {
        const T = P0 + DAY;
        const r = await attempt({start: P0 - MINUTE, horizon: T + 2 * HOUR, paper: overHedgedPaper(),
            // 19 hourly rows before T missing: coverage 149 of 168, under 90%
            reader: {rowRate: (t) => (t > T - 20 * HOUR && t < T ? null : HIGH)}});
        expect(ofKind(r.lines, 'decision')[1]).toMatchObject({pointMs: T, action: 'skip'});
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['skipped-day']);
        expect(ofKind(r.lines, 'stopped')).toEqual([]);
    });

    test('#383 item 5: two skipped days over the limit in a row trip RL1 at the second day\'s decision', async () => {
        const T = P0 + DAY;
        const p = D.fakePaperAccount();
        const real = p.snapshotOf;
        p.snapshotOf = (a, m) => (m.markBarMs === T - MINUTE || m.markBarMs === T + DAY - MINUTE ?
            Object.assign(real(a, m), {equityBtc: 0.88}) : real(a, m));
        const r = await attempt({start: P0 - MINUTE, horizon: T + DAY + 2 * HOUR, paper: p,
            reader: {rowRate: (t) => ((t > T - 20 * HOUR && t < T) || (t > T + DAY - 20 * HOUR && t < T + DAY) ? null
                : HIGH)}});
        expect(ofKind(r.lines, 'decision').slice(1).map(d => d.action)).toEqual(['skip', 'skip']);
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['skipped-day', 'skipped-day', 'RL1']);
        expect(ofKind(r.lines, 'alert')[2]).toMatchObject({pointMs: T + DAY, values: [-10000, 0.88, 10000]});
        expect(last(r.lines)).toMatchObject({cause: 'RL1', positionUsd: 0});
        expect(ofKind(r.lines, 'paperFill').map(f => f.cause)).toEqual(['rebalance', 'stop']);
    });
});

describe('ruling 6: the stop bar is the first bar that starts at or after the trip, rounded up to the minute', () => {
    const T = P0 + DAY;
    const at805 = T + 5 * MINUTE;

    test('stopBarStart: 08:05:00.000 is the 08:05 bar; 08:05:00.001 and 08:05:59.999 the 08:06 bar', () => {
        expect(limits.stopBarStart(at805)).toBe(at805);
        expect(limits.stopBarStart(at805 + 1)).toBe(at805 + MINUTE);
        expect(limits.stopBarStart(at805 + MINUTE - 1)).toBe(at805 + MINUTE);
    });

    /**
     * The stop hook on a run double, short 10,000 USD, tripped at exchange time `tripMs`. Every bar exists. Returns
     * what the hook booked and wrote.
     */
    async function stopAt(tripMs, {cause = 'RL1'} = {}) {
        let now = tripMs;
        const writes = [];
        const reads = [];
        const snaps = [{seq: 7}];
        const run = {
            config: CONFIG,
            ledger: {firstLine: () => POINT0_LINE, verifyChain: () => ({ok: true}), records: () => []},
            exNow: () => now,
            sleepUntil: async (ms) => {
                now = Math.max(now, ms);
            },
            reader: {
                minuteBars: async ({fromMs, toMs}) => {
                    reads.push({now, fromMs, toMs});
                    return [{time_ms: fromMs, open: 10000, close: 10001}];
                },
                fundingRows: async () => [],
            },
            readBars: (fromMs, toMs) => run.reader.minuteBars({fromMs, toMs}),
            // funding charged to the stop bar's hour already: the bars are read from the stop bar
            account: () => ({fundingThroughMs: null}),
            advance: (a) => writes.push(['advance', a.toMs]),
            accountKnown: () => true,
            positionUsd: () => (writes.some(w => w[0] === 'paperFill') ? 0 : -10000),
            bookFill: (f) => {
                writes.push(['paperFill', f]);
                return {seq: 8};
            },
            snapshot: (reason, pointMs, bar) => {
                writes.push(['snapshot', {reason, pointMs, bar}]);
                snaps.push({seq: 9});
            },
            alert: (code, o) => writes.push(['alert', Object.assign({code}, o)]),
            stderr: (l) => writes.push(['stderr', l]),
            append: (kind, r) => writes.push([kind, r]),
            lastSnapshotSeq: () => snaps[snaps.length - 1].seq,
        };
        const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, files: {exists: () => false},
            frozenCheck: () => null});
        expect(await hooks.stop(run, {cause, pointMs: T, values: [1]})).toBe(0);
        return {writes, reads};
    }

    test.each([[0, 0], [1, MINUTE]])('a trip at 08:05:00 + %i ms closes at the bar starting 08:05 + %i ms',
        async (late, barOffset) => {
            const {writes, reads} = await stopAt(at805 + late);
            const bar = at805 + barOffset;
            // the first read waits for the bar to be published, as the 08:00 fill does (bar start + 1:10)
            expect(reads[0]).toEqual({now: bar + 70 * S, fromMs: bar, toMs: at805 + late + 30 * MINUTE});
            expect(writes.map(w => w[0])).toEqual(['alert', 'stderr', 'advance', 'paperFill', 'snapshot', 'stopped']);
            // funding is charged up to the stop bar before the close (#371)
            expect(writes[2][1]).toBe(bar);
            expect(writes[3][1]).toMatchObject({cause: 'stop', pointMs: null, decisionSeq: null, side: 'buy',
                amountUsd: 10000});
            expect(writes[3][1].read).toMatchObject({ok: true, laterBar: false, bar: {time_ms: bar}});
            // errata 2: the stop snapshot's pointMs is the open time of the stop bar
            expect(writes[4][1]).toMatchObject({reason: 'stop', pointMs: bar});
            // the stopped record names the newest snapshot: the stop snapshot just written
            expect(writes[5][1]).toEqual({cause: 'RL1', positionUsd: 0, closeFillSeq: 8, lastSnapshotSeq: 9});
        });

    test.each([[0.4, 0], [0.5, MINUTE], [-0.5, 0]])('#387: an exchange time of 08:05:00 + %d ms (the clock offset is '
        + 'a midpoint) is rounded once: the alert atMs and the stop bar agree', async (frac, barOffset) => {
        const {writes} = await stopAt(at805 + frac);
        const alert = writes.find(w => w[0] === 'alert')[1];
        expect(alert.atMs).toBe(Math.round(at805 + frac));
        expect(limits.stopBarStart(alert.atMs)).toBe(at805 + barOffset);
        expect(writes.find(w => w[0] === 'paperFill')[1].read.bar.time_ms).toBe(at805 + barOffset);
    });

    test('`operator:RL<n>` writes the alert code RL<n>; `owner` an ALERT line only (rulings 4, errata 2)',
        async () => {
            for (const n of ['1', '2', '4', '5']) {
                const {writes} = await stopAt(at805, {cause: `operator:RL${n}`});
                expect(writes[0]).toEqual(['alert', {code: `RL${n}`, pointMs: T, values: [1], atMs: at805}]);
                expect(writes[writes.length - 1][1]).toMatchObject({cause: `operator:RL${n}`});
            }
            const {writes} = await stopAt(at805, {cause: 'owner'});
            expect(writes[0]).toEqual(['stderr', expect.stringMatching(/^ALERT \| carry-fwd \| owner: /)]);
            expect(writes.filter(w => w[0] === 'alert')).toEqual([]);
        });
});

describe('the ledger changes under the runner (CHANGED): OF2, one ALERT line, no record, exit 0', () => {
    test('an append refused as CHANGED ends the attempt with exit 0 and writes nothing more', async () => {
        const store = D.fakeLedgerStore();
        const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
        const realAppend = ledger.append;
        ledger.append = (kind, record) => {
            if (kind === 'decision') {
                throw Object.assign(new Error('the ledger changed since this handle wrote to it'),
                    {name: 'LedgerError', code: 'CHANGED'});
            }
            return realAppend(kind, record);
        };
        const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + DAY});
        const err = [];
        const code = await loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock, rowRate: () => HIGH,
            barPrice: () => 10000}), ledger, paper: D.fakePaperAccount(), clock, restart: false,
        hooks: limits.createHooks({ledger, killSwitchFile: KS, files: {exists: () => false}, frozenCheck: () => null}),
        stdout: () => {}, stderr: (l) => err.push(l)});
        expect(code).toBe(0);
        expect(kinds(store.folders.get(DIR))).toEqual(['point0', 'snapshot']);
        expect(err).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| OF2: /)]);
    });

    test('an error that is not the ledger\'s still throws (the runner\'s handler takes it, #371)', async () => {
        const store = D.fakeLedgerStore();
        const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
        ledger.append = () => {
            throw new TypeError('a bug');
        };
        const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + DAY});
        await expect(loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock, rowRate: () => HIGH,
            barPrice: () => 10000}), ledger, paper: D.fakePaperAccount(), clock, restart: false, hooks: {},
        stdout: () => {}, stderr: () => {}})).rejects.toThrow(/a bug/);
    });

    test('another ledger refusal stops as OF2 (#371): one unexpected-error line; a ledger that refuses every '
        + 'record gets none; exit 0', async () => {
        const store = D.fakeLedgerStore();
        const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
        ledger.append = () => {
            throw Object.assign(new Error('snapshot: a field is outside the allowlist'), {name: 'LedgerError',
                code: 'BAD_RECORD'});
        };
        const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + DAY});
        const err = [];
        const code = await loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock, rowRate: () => HIGH,
            barPrice: () => 10000}), ledger, paper: D.fakePaperAccount(), clock, restart: false,
        hooks: limits.createHooks({ledger, killSwitchFile: KS, files: {exists: () => false}, frozenCheck: () => null}),
        stdout: () => {}, stderr: (l) => err.push(l)});
        expect(code).toBe(0);
        expect(kinds(store.folders.get(DIR))).toEqual(['point0']);
        expect(err[0]).toBe('ALERT | carry-fwd | unexpected error: LedgerError BAD_RECORD: snapshot: a field is ' +
            'outside the allowlist | the attempt stops as OF2 (section 3.3)');
    });

    test.each(['IO', 'BAD_FILE', 'SHORT_WRITE'])('a filesystem failure of the ledger (%s) is not a refusal: it '
        + 'throws, so the runner exits 1 and the unit restarts it (#371)', async (code) => {
        const store = D.fakeLedgerStore();
        const ledger = store.createLedger({dir: DIR, point0: POINT0_LINE});
        ledger.append = () => {
            throw Object.assign(new Error('filesystem error ENOSPC'), {name: 'LedgerError', code});
        };
        const clock = D.fakeClock(P0 - MINUTE, {horizonMs: P0 + DAY});
        await expect(loop.runAttempt({config: CONFIG, reader: D.fakeReader({clock, rowRate: () => HIGH,
            barPrice: () => 10000}), ledger, paper: D.fakePaperAccount(), clock, restart: false,
        hooks: limits.createHooks({ledger, killSwitchFile: KS, files: {exists: () => false}, frozenCheck: () => null}),
        stdout: () => {}, stderr: () => {}})).rejects.toThrow(/ENOSPC/);
        expect(kinds(store.folders.get(DIR))).toEqual(['point0']);
    });
});

describe('the end snapshot is a snapshot: the limits run after it', () => {
    test('RL5 at P stops as RL5, not end', async () => {
        const store = D.fakeLedgerStore();
        const first = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const ledger = store.ledger(DIR);
        const hold = Object.assign({}, ofKind(first.lines, 'decision')[0], {action: 'hold', side: null,
            orderAmount: 0, reason: 'at target', positionBefore: -10000, target: -10000});
        for (let d = 1; d < 182; d++) {
            const rec = Object.assign({}, hold, {pointMs: P0 + d * DAY});
            delete rec.seq;
            delete rec.kind;
            delete rec.prev;
            ledger.append('decision', rec);
        }
        const end = P0 + 182 * DAY;
        const p = D.fakePaperAccount();
        const real = p.snapshotOf;
        p.snapshotOf = (a, m) => (m.markBarMs === end - MINUTE ? Object.assign(real(a, m), {drawdownBtc: 0.5})
            : real(a, m));
        const r = await attempt({start: end - HOUR, horizon: end + DAY, store, paper: p,
            // bars around point 0, around P and at every 07:59 between: the restart's rebuild marks each day
            reader: {barPrice: (t) => (t <= P0 + HOUR || t >= end - 2 * HOUR || (t - (P0 - MINUTE)) % DAY === 0
                ? 10000 : null)}});
        expect(last(r.lines)).toMatchObject({kind: 'stopped', cause: 'RL5'});
        expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'stop')).toHaveLength(1);
        expect(ofKind(r.lines, 'paperFill').filter(f => f.cause === 'end')).toHaveLength(0);
    });
});

// ------------------------------------------------------------------ the kill switch (section 3.4)

describe('the kill-switch file: seen within 5 minutes, its first line gives the cause', () => {
    test('parseKillSwitch: operator:RL<n> and operator:OF<n> are kept; owner, empty, unreadable or other text is '
        + 'the owner line', () => {
        for (const c of ['operator:RL1', 'operator:RL2', 'operator:RL4', 'operator:RL5', 'operator:OF1',
            'operator:OF2', 'operator:OF3', 'operator:OF4', 'operator:OF5', 'operator:OF6']) {
            expect(limits.parseKillSwitch(c)).toEqual({operator: c});
            expect(limits.parseKillSwitch(`${c}  \r`)).toEqual({operator: c});
        }
        for (const x of ['owner', '', null, 'operator:RL3', 'operator:RL6', 'operator:OF7', 'Owner', 'stop now',
            'operator:rl1']) {
            expect(limits.parseKillSwitch(x)).toEqual({owner: true});
        }
    });

    test('the poll reads the file at least every 5 minutes while the runner waits', async () => {
        const r = await attempt({start: P0 - 2 * HOUR, horizon: P0 - MINUTE});
        const gaps = r.reads.slice(1).map((t, i) => t - r.reads[i]);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(5 * MINUTE);
        expect(r.reads.length).toBeGreaterThanOrEqual(23);
    });

    test('`operator:RL1` while short: the close fill, and the cause is that string; the alert code is RL1',
        async () => {
            const at = P0 + 3 * HOUR;
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY,
                kill: (now) => (now >= at ? 'operator:RL1\nwhy' : undefined)});
            expect(r.code).toBe(0);
            const close = ofKind(r.lines, 'paperFill')[1];
            expect(close).toMatchObject({cause: 'stop', side: 'buy', amount: 10000, positionAfter: 0});
            // seen within 5 minutes; closed at the first bar that starts after that
            expect(close.barMs).toBeGreaterThan(at);
            expect(close.barMs).toBeLessThanOrEqual(at + 5 * MINUTE + MINUTE);
            expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'RL1'})]);
            expect(last(r.lines)).toMatchObject({cause: 'operator:RL1', positionUsd: 0, closeFillSeq: close.seq});
            expect(r.err.filter(l => l.startsWith('ALERT'))).toEqual([expect.stringMatching(
                /^ALERT \| carry-fwd \| RL1: /), 'ALERT | carry-fwd | stop pending | waiting for the stop bar (cause ' +
                'operator:RL1) | do not stop the unit']);
        });

    test('`owner` with no condition holding: cause owner; an ALERT line but no alert record (no code fits)',
        async () => {
            const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY,
                kill: (now) => (now >= P0 + 3 * HOUR ? 'owner' : undefined)});
            expect(last(r.lines)).toMatchObject({cause: 'owner', positionUsd: 0});
            expect(ofKind(r.lines, 'alert')).toEqual([]);
            expect(r.err.filter(l => l.startsWith('ALERT'))).toEqual([
                expect.stringMatching(/^ALERT \| carry-fwd \| owner: .+ \| .+$/),
                'ALERT | carry-fwd | stop pending | waiting for the stop bar (cause owner) | do not stop the unit']);
        });

    test.each([['owner'], [''], [null], ['nonsense'], ['operator:RL3'], ['operator:RL6']])(
        'the condition decides, not who acted: first line %j with RL1 holding records RL1', async (content) => {
            // two consecutive daily points over the limit (J4, #383), and the kill switch found before the second
            // point's decision trips it (the case section 3.4 lets an operator act in)
            const L = limits.createLimits({ledger: null});
            L.check({after: 'snapshot', line: snap({seq: 1, positionUsd: -11010})});
            L.check({after: 'decision', line: dec({seq: 2, positionBefore: -11010, target: -11010})});
            L.check({after: 'snapshot', line: snap({seq: 3, pointMs: P0 + DAY, positionUsd: -11010})});
            const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, limits: L, frozenCheck: () => null,
                files: {exists: () => true, readFirstLine: () => {
                    if (content === null) {
                        throw new Error('EACCES');
                    }
                    return content;
                }}});
            expect(await hooks.poll({run: {}})).toEqual({cause: 'RL1', values: [-11010, 1, 10000]});
        });

    test('conditionNow: RL1 needs two consecutive daily points over the limit (#390 item 2); RL2 at once',
        async () => {
            const L = limits.createLimits({ledger: null});
            L.check({after: 'snapshot', line: snap({positionUsd: -11010})});
            expect(L.conditionNow()).toBeNull();
            L.check({after: 'snapshot', line: snap({seq: 3, pointMs: P0 + DAY, positionUsd: -11010})});
            expect(L.conditionNow()).toMatchObject({cause: 'RL1', values: [-11010, 1, 10000]});
            const fresh = limits.createLimits({ledger: null});
            expect(fresh.conditionNow()).toBeNull();
            fresh.check({after: 'snapshot', line: snap({positionUsd: 10})});
            expect(fresh.conditionNow()).toMatchObject({cause: 'RL2'});
        });

    test('`owner` with OF4 holding (the checkout changed) records OF4, valued 1, 2 or 3', async () => {
        let changed = false;
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY,
            kill: (now) => {
                changed = now > P0 + HOUR;
                return now >= P0 + 3 * HOUR ? 'owner' : undefined;
            },
            frozen: () => (changed ? {which: 'commit', reason: 'moved'} : null)});
        expect(last(r.lines)).toMatchObject({cause: 'OF4'});
        expect(ofKind(r.lines, 'alert').pop()).toMatchObject({code: 'OF4', values: [1]});
        for (const [which, n] of [['commit', 1], ['config sha256', 2], ['package-lock', 3], ['other', null]]) {
            const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, files: {exists: () => true,
                readFirstLine: () => 'owner'}, frozenCheck: () => ({which}),
            limits: limits.createLimits({ledger: null})});
            expect(await hooks.poll({run: {}})).toEqual({cause: 'OF4', values: n === null ? [] : [n]});
        }
        // #383 ruling (A): a HEAD or lockfile that cannot be read is not OF4; the owner stop stands
        const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, files: {exists: () => true,
            readFirstLine: () => 'owner'}, frozenCheck: () => ({unreadable: 'ALERT | carry-fwd | x | y'}),
        limits: limits.createLimits({ledger: null})});
        expect(await hooks.poll({run: {}})).toEqual({cause: 'owner', values: []});
    });

    test('a hook may return `{cause}` with no values: the alert record carries none', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, extraHooks: {
            checkLimits: ({after}) => (after === 'snapshot' ? {cause: 'RL2'} : null)}});
        expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'RL2', values: []})]);
    });

    test('an error from the existence check counts as the file existing', async () => {
        const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, frozenCheck: () => null,
            files: {exists: () => {
                throw new Error('EACCES');
            }, readFirstLine: () => 'operator:RL5'}});
        expect(await hooks.poll({run: {}})).toEqual({cause: 'operator:RL5', values: []});
    });

    test('a read error other than "no such file" counts as the file existing', async () => {
        const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, frozenCheck: () => null,
            files: {exists: () => true, readFirstLine: () => {
                throw new Error('EIO');
            }}});
        expect(await hooks.poll({run: {}})).toEqual({cause: 'owner', values: []});
    });

    test('before point 0 the kill switch writes only `stopped` (ruling 7, errata 2): no alert record, no snapshot',
        async () => {
            for (const [content, cause, code] of [['operator:OF4', 'operator:OF4', 'OF4'],
                ['operator:RL2', 'operator:RL2', 'RL2'], ['owner', 'owner', 'owner'],
                ['operator:RL6', 'owner', 'owner']]) {
                const r = await attempt({start: P0 - 2 * HOUR, horizon: P0 + HOUR,
                    kill: (now) => (now >= P0 - HOUR ? content : undefined)});
                expect(r.code).toBe(0);
                expect(kinds(r.lines)).toEqual(['point0', 'stopped']);
                expect(r.lines[1]).toMatchObject({cause, positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: null});
                expect(r.err).toEqual([expect.stringMatching(new RegExp(`^ALERT \\| carry-fwd \\| ${code}: `))]);
                expect(r.reader.calls).toEqual([]);
            }
        });

    test('a kill-switch file already there at a start before point 0 stops at once, before any wait', async () => {
        const r = await attempt({start: P0 - 2 * HOUR, horizon: P0 + HOUR, kill: 'operator:RL4'});
        expect(kinds(r.lines)).toEqual(['point0', 'stopped']);
        expect(r.lines[1]).toMatchObject({cause: 'operator:RL4', atMs: P0 - 2 * HOUR});
        expect(r.reads).toEqual([P0 - 2 * HOUR]);
    });

    test('killSwitchAtStart hands the start to the attempt: its first poll stops it', async () => {
        const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, files: {exists: () => true},
            frozenCheck: () => null});
        expect(await hooks.killSwitchAtStart({})).toBeNull();
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        // the runner was down; the file appeared; at the restart the account is rebuilt, then closed
        const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store, kill: 'operator:OF1'});
        expect(r.code).toBe(0);
        expect(r.reads).toEqual([P0 + 5 * HOUR]);
        // section 3.1: a stop at a start writes no restart alert and no restart snapshot; the rebuilt short is closed
        expect(kinds(r.lines).slice(4)).toEqual(['alert', 'paperFill', 'snapshot', 'stopped']);
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['OF1']);
        expect(last(r.lines)).toMatchObject({cause: 'operator:OF1', positionUsd: 0});
    });
});

// ------------------------------------------------------------------ OF stops that had no stop path

describe('OF2: the ledger breaks while running', () => {
    /** A restart over a ledger whose point-0 decision is edited to `hold` and re-chained: its fill is an orphan. */
    async function orphanRestart({extraHooks} = {}) {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const lines = store.folders.get(DIR);
        ofKind(lines, 'decision')[0].action = 'hold';
        // re-chain the edited line so only the orphan check can fail
        const crypto = require('crypto');
        for (let i = 1; i < lines.length; i++) {
            lines[i].prev = crypto.createHash('sha256').update(JSON.stringify(lines[i - 1])).digest('hex');
        }
        return attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store, extraHooks});
    }

    test('an orphan rebalance fill above 10 USD is also RL4 (traded beyond a decision of 0), checked first',
        async () => {
            const r = await orphanRestart();
            expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['restart', 'RL4']);
            expect(last(r.lines)).toMatchObject({cause: 'RL4', positionUsd: 0});
        });

    test('a rebalance fill with no trade decision at its point, RL4 aside, stops as OF2 with the records',
        () => {
            // a 10 USD orphan (the smallest fill) does not trip RL4, so the OF2 check finds it
            const lines = {decision: [dec({seq: 1, action: 'hold'})],
                paperFill: [fill({seq: 2, amount: 10, positionAfter: -10})], snapshot: []};
            const l = {verifyChain: () => ({ok: true}), records: (k) => lines[k]};
            const hooks = limits.createHooks({ledger: l, killSwitchFile: KS, files: {exists: () => false},
                frozenCheck: () => null});
            expect(hooks.checkLimits({after: 'snapshot', line: snap({seq: 3, positionUsd: -10})}))
                .toEqual({cause: 'OF2', values: [2]});
        });

    test('the stop for OF2 with an intact chain: the close fill, the alert and stopped', async () => {
        const r = await orphanRestart({extraHooks: {checkLimits: ({line}) => (line.reason === 'restart'
            ? {cause: 'OF2', values: [3]} : null)}});
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['restart', 'OF2']);
        expect(last(r.lines)).toMatchObject({cause: 'OF2', positionUsd: 0});
        expect(ofKind(r.lines, 'paperFill').map(f => f.cause)).toEqual(['rebalance', 'stop']);
    });

    test('a chain that does not verify: an ALERT line, no record (none can be appended), exit 0', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const lines = store.folders.get(DIR);
        let broke = false;
        const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + 2 * DAY, store, kill: (now) => {
            if (!broke && now > P0 + 6 * HOUR) {
                lines[2].prev = 'f'.repeat(64);
                broke = true;
            }
            return undefined;
        }});
        expect(r.code).toBe(0);
        expect(last(r.lines)).toMatchObject({kind: 'snapshot', reason: 'daily', pointMs: P0 + DAY});
        expect(r.err.filter(l => /OF2/.test(l))).toEqual([
            expect.stringMatching(/^ALERT \| carry-fwd \| OF2: .+ \(2\) \|/)]);
    });

    test('`operator:OF2` with a chain that does not verify: the same ALERT line and no record', async () => {
        const err = [];
        const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, files: {exists: () => false},
            frozenCheck: () => null});
        const run = {exNow: () => P0 + DAY, stderr: (l) => err.push(l), append: () => {
            throw new Error('no record may be written');
        }, ledger: {verifyChain: () => ({ok: false, firstBadSeq: 3})}};
        expect(await hooks.stop(run, {cause: 'operator:OF2'})).toBe(0);
        expect(err).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| OF2: .+ \(3\) \|/)]);
    });

    test('checkIntegrity: the chain first, then the orphan fills', () => {
        const ok = {verifyChain: () => ({ok: true}), records: (k) => (k === 'paperFill' ? [fill()] :
            [dec({action: 'trade'})])};
        expect(limits.checkIntegrity(ok)).toBeNull();
        expect(limits.checkIntegrity({verifyChain: () => ({ok: false, firstBadSeq: 4})}))
            .toEqual({cause: 'OF2', values: [4], writable: false});
        expect(limits.checkIntegrity({verifyChain: () => ({ok: false, firstBadSeq: null})}))
            .toEqual({cause: 'OF2', values: [], writable: false});
        expect(limits.checkIntegrity({verifyChain: () => ({ok: true}), records: (k) => (k === 'paperFill'
            ? [fill({seq: 7, pointMs: P0 + DAY})] : [dec({action: 'trade'})])}))
            .toEqual({cause: 'OF2', values: [7], writable: true});
    });
});

describe('OF4 at a daily point is the runner\'s: it goes through the stop', () => {
    test('a checkout changed after point 0 stops as OF4 at the next daily point, before its reads', async () => {
        let changed = false;
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + 2 * DAY, frozen: () => (changed
            ? {which: 'package-lock', reason: 'changed'} : null), kill: (now) => {
            changed = now > P0 + HOUR;
            return undefined;
        }});
        expect(r.code).toBe(0);
        expect(ofKind(r.lines, 'decision').map(d => d.pointMs)).toEqual([P0]);
        expect(ofKind(r.lines, 'alert')).toEqual([expect.objectContaining({code: 'OF4', pointMs: P0 + DAY})]);
        // short at the stop: closed at the stop bar
        expect(ofKind(r.lines, 'paperFill').map(f => f.cause)).toEqual(['rebalance', 'stop']);
        expect(last(r.lines)).toMatchObject({cause: 'OF4', positionUsd: 0});
    });
});

describe('a stop before the account is rebuilt keeps the ledger\'s open position', () => {
    test('a kill switch during the restart reads (ruling 8): stopped with the last fill\'s position, no close',
        async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store,
            kill: (now) => (now >= P0 + 5 * HOUR + 15 * S ? 'operator:OF3' : undefined),
            reader: {onCall: (m, a, now) => {
                if (now > P0 + 5 * HOUR - 1) {
                    throw new D.PublicReadError('HTTP 503', true);
                }
            }}});
        expect(last(r.lines)).toMatchObject({cause: 'operator:OF3', positionUsd: -10000, closeFillSeq: null});
        expect(ofKind(r.lines, 'paperFill')).toHaveLength(1);
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['OF3']);
    });

    test('OF3 at the restart check (section 3.2): no close; stopped keeps the last fill\'s position', async () => {
        const store = D.fakeLedgerStore();
        await attempt({start: P0 - MINUTE, horizon: P0 + HOUR, store});
        // the snapshot recorded a position 100 USD from the one the fills before it rebuild
        const lines = store.folders.get(DIR);
        const seq = lines.length;
        const prev = require('crypto').createHash('sha256').update(JSON.stringify(lines[seq - 1])).digest('hex');
        lines.push(Object.assign({}, ofKind(lines, 'snapshot')[0], {seq, prev, positionUsd: -10100, pointMs: null,
            reason: 'restart'}));
        const r = await attempt({start: P0 + 5 * HOUR, horizon: P0 + DAY, store});
        expect(r.code).toBe(0);
        expect(ofKind(r.lines, 'alert').map(a => a.code)).toEqual(['OF3']);
        expect(last(r.lines)).toMatchObject({cause: 'OF3', positionUsd: -10000, closeFillSeq: null,
            lastSnapshotSeq: seq});
        expect(ofKind(r.lines, 'paperFill')).toHaveLength(1);
    });
});

// ------------------------------------------------------------------ the ALERT and STATUS lines (section 6)

describe('the ALERT and STATUS lines', () => {
    test('ALERT | carry-fwd | <what> | <next action>, from a fixed template per code, on standard error', () => {
        for (const code of [...D.ALERT_CODES, 'owner']) {
            const line = loop.alertLine(code, [1.5, 2]);
            expect(line).toMatch(/^ALERT \| carry-fwd \| [^|]+ \| [^|]+$/);
            expect(line.startsWith(`ALERT | carry-fwd | ${code}: `)).toBe(true);
            expect(line).toContain('(1.5, 2)');
        }
        expect(loop.alertLine('RL2', [])).toMatch(/long \(USD\) \| none/);
        expect(loop.alertLine('RL2', [10])).toMatch(/long \(USD\) \(10\) \| none/);
        expect(new Set(Object.keys(loop.ALERT_TEXT))).toEqual(new Set([...D.ALERT_CODES, 'owner']));
        // a code with no template still gives a line of the same form
        expect(loop.alertLine('x')).toMatch(/^ALERT \| carry-fwd \| x: the attempt stops \| read the ledger/);
    });

    test('one STATUS line a day, after the decision: state, equity in BTC, action', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + 2 * DAY + HOUR});
        const status = r.out.filter(l => l.startsWith('STATUS'));
        expect(status).toEqual(['STATUS | carry-fwd | short | equity 1 BTC | trade',
            expect.stringMatching(/^STATUS \| carry-fwd \| short \| equity [0-9.]+ BTC \| hold$/),
            expect.stringMatching(/^STATUS \| carry-fwd \| short \| equity [0-9.]+ BTC \| hold$/)]);
    });
});

// ------------------------------------------------------------------ the cause-to-verdict table (sections 3.4, 7)

describe('every way of stopping maps to exactly one row of section 7', () => {
    // Section 7, rows 1 and 2, read from the cause alone; every other cause is judged on the criteria (rows 3 to 7)
    const SECTION7 = [
        ['Stopped by a risk limit', (c) => /^(RL1|RL2|RL4|RL5)$/.test(c) || /^operator:RL[1245]$/.test(c)],
        ['Incomplete', (c) => /^OF[1-6]$/.test(c) || /^operator:OF[1-6]$/.test(c) || c === 'owner'],
        ['judged on the criteria', (c) => c === 'end'],
    ];
    const rowsOf = (cause) => SECTION7.filter(([, when]) => when(cause)).map(([name]) => name);

    // Section 3.4's table: how it stopped, and the cause the runner records
    const WAYS = [
        ...['RL1', 'RL2', 'RL4', 'RL5'].map(c => [`the runner trips ${c}`, c, c, 'Stopped by a risk limit']),
        ...['OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6'].map(c => [`the runner trips ${c}`, c, c, 'Incomplete']),
        ['point P', 'end', 'end', 'judged on the criteria'],
        ...['RL1', 'RL2', 'RL4', 'RL5'].map(c => [`kill switch operator:${c}`, {file: `operator:${c}`},
            `operator:${c}`, 'Stopped by a risk limit']),
        ...['OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6'].map(c => [`kill switch operator:${c}`, {file: `operator:${c}`},
            `operator:${c}`, 'Incomplete']),
        ['kill switch owner, no condition', {file: 'owner'}, 'owner', 'Incomplete'],
        ['kill switch empty, no condition', {file: ''}, 'owner', 'Incomplete'],
        ['kill switch unreadable, no condition', {file: null}, 'owner', 'Incomplete'],
        ['kill switch owner, RL1 holds', {file: 'owner', holds: 'RL1'}, 'RL1', 'Stopped by a risk limit'],
        ['kill switch empty, RL5 holds', {file: '', holds: 'RL5'}, 'RL5', 'Stopped by a risk limit'],
        ['kill switch unreadable, OF4 holds', {file: null, holds: 'OF4'}, 'OF4', 'Incomplete'],
        // runner dead: the evaluation applies the same list; its causes are among the ones above
        ['runner dead, 2 missed days, no file', 'OF1', 'OF1', 'Incomplete'],
        ['runner dead, no file, no condition', 'owner', 'owner', 'Incomplete'],
    ];

    test.each(WAYS)('%s', async (name, how, cause, row) => {
        let recorded = how;
        if (typeof how === 'object') {
            const L = {check: () => null, conditionNow: () => (how.holds && how.holds.startsWith('RL')
                ? {cause: how.holds, values: []} : null)};
            const hooks = limits.createHooks({ledger: null, killSwitchFile: KS, limits: L,
                frozenCheck: () => (how.holds === 'OF4' ? {values: [1]} : null),
                files: {exists: () => true, readFirstLine: () => {
                    if (how.file === null) {
                        throw new Error('EACCES');
                    }
                    return how.file;
                }}});
            recorded = (await hooks.poll({run: {}})).cause;
        }
        expect(recorded).toBe(cause);
        expect(rowsOf(recorded)).toEqual([row]);
        expect(limits.verdictRow(recorded)).toBe(row);
    });

    test('every cause the ledger allows (section 5.3) has exactly one row', () => {
        const all = ['RL1', 'RL2', 'RL4', 'RL5', 'OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6', 'end', 'owner',
            ...['RL1', 'RL2', 'RL4', 'RL5', 'OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6'].map(c => `operator:${c}`)];
        for (const c of all) {
            expect(rowsOf(c)).toHaveLength(1);
            expect(limits.verdictRow(c)).toBe(rowsOf(c)[0]);
        }
        expect(limits.STOP_CAUSES).toEqual(all);
        expect(() => limits.verdictRow('RL3')).toThrow(/not a stop cause/);
        expect(() => limits.verdictRow('operator:RL6')).toThrow(/not a stop cause/);
    });
});

describe('#371 item 9: the stop close charges funding up to the stop bar, as the rebuild does (E3)', () => {
    test('a mid-day trip while short, with funding rows between 08:00 and the trip: the stop snapshot equals '
        + 'paperaccount\'s rebuild at the stop bar', async () => {
        const paper = require('../src/forward/paperaccount');
        // short from point 0; the kill switch with operator:RL1 is found in the afternoon
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY - HOUR,
            kill: (now) => (now >= P0 + 5 * HOUR + 30 * S ? 'operator:RL1' : undefined)});
        expect(r.code).toBe(0);
        const close = ofKind(r.lines, 'paperFill').find(f => f.cause === 'stop');
        const stopSnap = ofKind(r.lines, 'snapshot').find(s => s.reason === 'stop');
        expect(close.barMs).toBeGreaterThan(P0 + 5 * HOUR);
        expect(stopSnap.pointMs).toBe(close.barMs);
        // the final public data, as the evaluation reads it
        const rows = D.hourlyRows(P0 - 8 * DAY, P0 + DAY, HIGH);
        const bars = D.minuteBarsAt(P0 - DAY, P0 + DAY, 10000);
        const rebuilt = paper.rebuild({point0: POINT0_LINE, paperFills: ofKind(r.lines, 'paperFill'),
            fundingRows: rows, bars, endMs: close.barMs});
        const want = paper.snapshotOf(rebuilt.account, {markPrice: stopSnap.markPrice, markBarMs: stopSnap.markBarMs,
            peaks: null});
        expect(stopSnap.fundingBtcCum).toBeGreaterThan(0);
        for (const k of ['balanceBtc', 'equityBtc', 'fundingBtcCum', 'feesBtcCum', 'realizedBtcCum']) {
            expect([k, stopSnap[k]]).toEqual([k, expect.closeTo(want[k], 15)]);
        }
        expect(stopSnap).toMatchObject({positionUsd: want.positionUsd, fundingThroughMs: want.fundingThroughMs,
            pendingFundingHours: want.pendingFundingHours});
        // the funding rows were read from the first hour not yet charged
        const rowReads = r.reader.calls.filter(c => c.method === 'fundingRows' && c.now > P0 + HOUR);
        expect(rowReads[0].fromMs).toBe(P0);
    });
});

describe('#371 item 11: one progress line while a stop waits for its bar', () => {
    test('the stop pending ALERT line is written when the wait starts, after the cause\'s ALERT line', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY - HOUR,
            kill: (now) => (now >= P0 + 5 * HOUR ? 'operator:RL1' : undefined)});
        const pending = 'ALERT | carry-fwd | stop pending | waiting for the stop bar (cause operator:RL1) | ' +
            'do not stop the unit';
        expect(r.err.filter(l => l === pending)).toHaveLength(1);
        expect(r.err.indexOf(pending)).toBeGreaterThan(r.err.findIndex(l => /^ALERT \| carry-fwd \| RL1: /.test(l)));
        expect(last(r.lines)).toMatchObject({cause: 'operator:RL1', positionUsd: 0});
    });

    test('flat at the trip, there is no wait and no stop pending line', async () => {
        const r = await attempt({start: P0 - MINUTE, horizon: P0 + DAY - HOUR, reader: {rowRate: () => -HIGH},
            kill: (now) => (now >= P0 + 5 * HOUR ? 'owner' : undefined)});
        expect(ofKind(r.lines, 'paperFill')).toEqual([]);
        expect(r.err.filter(l => /stop pending/.test(l))).toEqual([]);
    });
});

describe('#387: the trip alert\'s atMs is the exact time the stop bar is chosen from, on every trip path', () => {
    /**
     * A fake clock that moves on by 1 ms at every read once `tripAt` is called: the runner's work between taking the
     * trip time and writing the alert takes time, as on the host.
     */
    function tickingClock(start, horizon) {
        const c = D.fakeClock(start, {horizonMs: horizon});
        const read = c.now;
        let ticking = false;
        c.now = () => {
            const t = read();
            if (ticking) {
                c.advance(1);
            }
            return t;
        };
        c.tripAt = (ms) => {
            c.advance(ms - read());
            ticking = true;
        };
        return c;
    }

    const T = P0 + DAY;
    const changedAfter = (ms) => (now) => (now > ms ? {which: 'commit', reason: 'moved'} : null);
    // Each path stops while short 10,000 USD after point 0, so the stop closes at a stop bar
    const PATHS = [
        ...['RL1', 'RL2', 'RL4', 'RL5'].map((c) => [`${c} from the limits after the daily snapshot`, c, (k) => ({
            extraHooks: {checkLimits: ({after, line}) => (after === 'snapshot' && line.pointMs === T ?
                {cause: c, values: [1]} : null)}})]),
        ['RL5 from a 40% drawdown at the daily snapshot', 'RL5', () => {
            const p = D.fakePaperAccount();
            const real = p.snapshotOf;
            p.snapshotOf = (a, m) => (m.markBarMs === T - MINUTE ? Object.assign(real(a, m),
                {drawdownUsd: 0.4, drawdownBtc: 0.4}) : real(a, m));
            return {paper: p};
        }],
        ['OF4 at the daily point', 'OF4', () => {
            let now = 0;
            return {kill: (t) => {
                now = t;
                return undefined;
            }, frozen: () => changedAfter(P0 + HOUR)(now)};
        }],
        ...['RL1', 'RL2', 'RL4', 'RL5', 'OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6'].map((c) => [
            `the kill switch \`operator:${c}\``, `operator:${c}`, () => ({
                kill: (now) => (now >= P0 + 3 * HOUR ? `operator:${c}` : undefined)})]),
        ['the kill switch `owner` with OF4 holding', 'OF4', () => {
            let now = 0;
            return {kill: (t) => {
                now = t;
                return t >= P0 + 3 * HOUR ? 'owner' : undefined;
            }, frozen: () => changedAfter(P0 + HOUR)(now)};
        }],
    ];

    const CASES = [];
    for (const [name, cause, setup] of PATHS) {
        for (const [when, delta] of [['1 ms before a minute boundary', -1], ['exactly on a minute boundary', 0]]) {
            CASES.push([`${name}, tripped ${when}`, cause, setup, delta]);
        }
    }

    test.each(CASES)('%s: the evaluator\'s stop bar from alert.atMs is the closing fill\'s bar',
        async (name, cause, setup, delta) => {
            const clock = tickingClock(P0 - MINUTE, T + DAY);
            let boundary = null;
            const r = await attempt(Object.assign({start: P0 - MINUTE, horizon: T + DAY, clock,
                // the trip a whole minute or more after the time the runner reached the stop
                beforeStop: () => {
                    boundary = Math.ceil((clock.now() + MINUTE) / MINUTE) * MINUTE;
                    clock.tripAt(boundary + delta);
                }}, setup()));
            expect(r.code).toBe(0);
            const stopped = last(r.lines);
            expect(stopped).toMatchObject({kind: 'stopped', cause, positionUsd: 0});
            const close = ofKind(r.lines, 'paperFill').find((f) => f.cause === 'stop');
            expect(close).toMatchObject({seq: stopped.closeFillSeq, laterBar: false});
            // the alert carries the trip time itself, and lane B's evaluator places the stop bar from it
            const tripMs = evaluate.tripMsOf({stopped: [stopped], alert: ofKind(r.lines, 'alert')});
            expect(tripMs).toBe(boundary + delta);
            expect(evaluate.stopBarStart(tripMs)).toBe(limits.stopBarStart(boundary + delta));
            expect(close.barMs).toBe(evaluate.stopBarStart(tripMs));
            expect(close.barMs).toBe(boundary);
            expect(ofKind(r.lines, 'snapshot').pop()).toMatchObject({reason: 'stop', pointMs: boundary});
        });
});
