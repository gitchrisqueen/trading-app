/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner end to end on the data build's real modules (issue #338): the real public data reader
 * (src/forward/publicreader.js) over a fake `fetch` that plays the main market's public API in virtual time, the real
 * ledger (src/forward/ledger.js) in a temporary folder, and the real paper-account module
 * (src/forward/paperaccount.js). The runner is started through its own entry, `main()`, as the unit starts it.
 *
 * Twelve daily points: a trade at point 0, holds after it, a restart on day 3, a day whose 07:59 bar never comes (a
 * missed day: no snapshot, no decision), and holds to day 11. Then the ledger's hash chain verifies, and `rebuild`
 * from the ledger's paper fills and the final public data equals every runner snapshot at its point (E3), the running
 * peaks moved only by daily snapshots (ruling 5). A second part feeds the reader a funding row off the hour and a bar
 * with no valid price: the reader throws a non-retriable `bad-shape`, a decision read becomes a missed day and a fill
 * read stops the attempt as OF6. A last part (#394) restarts the runner between point 0's daily snapshot and its
 * decision, on the real ledger, paper-account module and #339 hooks with a fake reader: no false OF5, and point 0
 * decides as it would have with no restart.
 *
 * No network: the only `fetch` is the fake one, injected here, in a test file.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const runner = require('../scripts/forward/carry-paper');
const {createPublicReader} = require('../src/forward/publicreader');
const {openLedger} = require('../src/forward/ledger');
const paper = require('../src/forward/paperaccount');
const limits = require('../scripts/forward/carry-paper-limits');
const D = require('../__mocks__/carryPaperDoubles');

const S = 1000;
const MINUTE = 60 * S;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const POINT0 = '2026-12-09T08:00:00Z';
const P0 = Date.parse(POINT0);
const COMMIT = 'f'.repeat(40);
const CONFIG = runner.loadConfig(runner.CONFIG_PATH);
const CONFIG_SHA = require('crypto').createHash('sha256').update(fs.readFileSync(runner.CONFIG_PATH)).digest('hex');

/**
 * The main market in virtual time. A funding row stamped t is published 2 s after t; a 1-minute bar starting t is
 * published 61 s after t. `missingBars` never exist. `badRow` and `badBar` return rows or bars the reader must refuse.
 */
function market(clock, {rate, price, missingBars = new Set(), badRow, badBar} = {}) {
    const log = [];
    const rows = (from, to) => {
        const out = [];
        for (let t = Math.ceil(from / HOUR) * HOUR; t <= to; t += HOUR) {
            if (t + 2 * S <= clock.now()) {
                out.push({timestamp: t, interest_1h: rate(t), interest_8h: 8 * rate(t), index_price: 1,
                    prev_index_price: 1});
            }
        }
        if (badRow && badRow.at(clock.now(), from, to)) {
            out.push({timestamp: badRow.timestamp, interest_1h: 0.00001, interest_8h: 0.00008});
            out.sort((a, b) => a.timestamp - b.timestamp);
        }
        return out;
    };
    const bars = (from, to) => {
        const ticks = [];
        const open = [];
        const close = [];
        for (let t = Math.ceil(from / MINUTE) * MINUTE; t <= to; t += MINUTE) {
            if (t + 61 * S <= clock.now() && !missingBars.has(t)) {
                const bad = badBar && badBar(t);
                ticks.push(t);
                open.push(bad ? 0 : price(t));
                close.push(price(t) + 0.5);
            }
        }
        return ticks.length ? {status: 'ok', ticks, open, close, volume: ticks.map(() => 1), cost: ticks.map(() => 1)}
            : {status: 'no_data'};
    };
    async function fetchImpl(url, options) {
        const u = new URL(url);
        const method = u.pathname.replace('/api/v2/', '');
        const q = Object.fromEntries(u.searchParams.entries());
        log.push(Object.assign({method, now: clock.now(), redirect: options.redirect}, q));
        let result;
        if (method === 'public/get_time') {
            result = clock.now();
        } else if (method === 'public/get_funding_rate_history') {
            result = rows(Number(q.start_timestamp), Number(q.end_timestamp));
        } else {
            result = bars(Number(q.start_timestamp), Number(q.end_timestamp));
        }
        const text = JSON.stringify({jsonrpc: '2.0', result});
        return {status: 200, headers: {get: () => null}, text: async () => text};
    }
    /** The final public data: every row and bar that exists, as the evaluation would load it. */
    function finalData(fromMs, toMs) {
        const fundingRows = [];
        for (let t = Math.ceil(fromMs / HOUR) * HOUR; t <= toMs; t += HOUR) {
            fundingRows.push({time_ms: t, interest_1h: rate(t)});
        }
        const allBars = [];
        for (let t = fromMs; t < toMs; t += MINUTE) {
            if (!missingBars.has(t)) {
                allBars.push({time_ms: t, open: price(t), close: price(t) + 0.5});
            }
        }
        return {fundingRows, bars: allBars};
    }
    return {fetchImpl, log, finalData};
}

/** The home folder of the current run; the state folder is the config's, under it. */
let home;
const newHome = () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-int-'));
};
const dropHome = () => fs.rmSync(home, {recursive: true, force: true});

const STATE = () => path.join(home, CONFIG.stateDir);

/**
 * One start of the runner, through main(), until the virtual horizon or its own exit. `reader` (a reader the test
 * built), `hooks` and `onLedger` replace the runner's own; by default the real reader over `mkt`, the real #339 hooks.
 */
async function start({clock, mkt, reader, hooks, onLedger}) {
    const out = [];
    const err = [];
    let code;
    const deps = {
        homeDir: home,
        gitHead: () => COMMIT,
        clock,
        // The real reader; only a test may give it a fetch and an environment
        reader: reader ? () => reader : (config) => createPublicReader({host: config.marketHost,
            timeoutMs: config.reader.timeoutMs, maxResponseBytes: config.reader.maxResponseBytes,
            maxRows: config.reader.maxRows, maxBarsPerCall: config.reader.maxBarsPerCall, fetchImpl: mkt.fetchImpl,
            env: {}}),
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        // the virtual clock's end is not an error of the runner's: pass it on
        rethrow: (e) => e.name === 'HorizonReached',
    };
    if (hooks) {
        deps.hooks = hooks;
    }
    if (onLedger) {
        deps.onLedger = onLedger;
    }
    try {
        code = await runner.main({argv: [], env: {CARRY_FWD_EXPECTED_COMMIT: COMMIT,
            CARRY_FWD_CONFIG_SHA256: CONFIG_SHA, CARRY_FWD_POINT0: POINT0,
            TRADING_KILL_SWITCH_FILE: path.join(home, CONFIG.killSwitchFile)}, deps});
    } catch (e) {
        if (e.name !== 'HorizonReached') {
            throw e;
        }
        code = 'horizon';
    }
    return {code, out, err};
}

const ledgerLines = () => {
    const ledger = openLedger({dir: STATE(), expectedPoint0: {point0Ms: P0, point0: POINT0, attemptId: CONFIG.attemptId,
        commit: COMMIT, configSha256: CONFIG_SHA, startingEquityBtc: 1, approvalId: D.APPROVAL_ID, schema: 1}});
    const text = fs.readFileSync(path.join(STATE(), 'ledger.jsonl'), 'utf8');
    return {ledger, lines: text.split('\n').filter(Boolean).map((l) => JSON.parse(l))};
};

describe('twelve days on the real reader, ledger and paper-account module', () => {
    const MISSED = P0 + 6 * DAY;
    const rate = (t) => 0.00001 + 0.000002 * Math.sin(t / (5 * HOUR));
    // a price that moves through the day, in half-dollar ticks
    const price = (t) => 10000 + Math.round(400 * Math.sin(t / (9 * HOUR)) + 200 * Math.sin(t / (31 * HOUR))) / 2;
    let lines;
    let ledger;
    let mkt;

    beforeAll(async () => {
        newHome();
        const clock1 = D.fakeClock(P0 - 10 * MINUTE, {horizonMs: P0 + 3 * DAY + 5 * HOUR});
        const opts = {rate, price, missingBars: new Set([MISSED - MINUTE])};
        mkt = market(clock1, opts);
        const first = await start({clock: clock1, mkt});
        expect(first.code).toBe('horizon');
        // the restart: a new process, a new clock, the same state folder
        const clock2 = D.fakeClock(P0 + 3 * DAY + 6 * HOUR, {horizonMs: P0 + 11 * DAY + HOUR});
        const mkt2 = market(clock2, opts);
        const second = await start({clock: clock2, mkt: mkt2});
        expect(second.code).toBe('horizon');
        mkt.log.push(...mkt2.log);
        ({ledger, lines} = ledgerLines());
    }, 120000);

    afterAll(dropHome);

    const ofKind = (k) => lines.filter((l) => l.kind === k);

    test('the hash chain verifies, POINT0 is line 0 and there is no stopped line', () => {
        expect(ledger.verifyChain()).toMatchObject({ok: true, lines: lines.length, firstBadSeq: null});
        expect(lines[0]).toMatchObject({seq: 0, kind: 'point0', point0Ms: P0, commit: COMMIT,
            configSha256: CONFIG_SHA});
        expect(ofKind('stopped')).toEqual([]);
    });

    test('one trade, holds, the restart and the missed day are all in the ledger', () => {
        const decisions = ofKind('decision');
        expect(decisions.map((d) => (d.pointMs - P0) / DAY)).toEqual([0, 1, 2, 3, 4, 5, 7, 8, 9, 10, 11]);
        expect(decisions[0]).toMatchObject({action: 'trade', side: 'sell', reason: 'direction change'});
        expect(decisions.slice(1).every((d) => d.action === 'hold' && d.side === null && d.orderAmount === 0))
            .toBe(true);
        const fills = ofKind('paperFill');
        expect(fills).toHaveLength(1);
        expect(fills[0]).toMatchObject({cause: 'rebalance', pointMs: P0, barMs: P0, decisionSeq: decisions[0].seq,
            side: 'sell', amount: decisions[0].orderAmount, open: price(P0), fillPrice: price(P0) - 1});
        const alerts = ofKind('alert').map((a) => [a.code, a.pointMs]);
        expect(alerts).toEqual([['restart', null], ['read-failed', MISSED]]);
        const restartSnap = ofKind('snapshot').filter((s) => s.reason === 'restart');
        expect(restartSnap).toEqual([expect.objectContaining({pointMs: null,
            positionUsd: fills[0].positionAfter})]);
    });

    test('a missed day writes no snapshot and no decision', () => {
        expect(ofKind('snapshot').filter((s) => s.pointMs === MISSED)).toEqual([]);
        expect(ofKind('decision').filter((d) => d.pointMs === MISSED)).toEqual([]);
    });

    test('each decision read asks for the frozen window (T - 7 d, T] and holds its 168 rows', () => {
        for (const d of ofKind('decision')) {
            const reads = mkt.log.filter((c) => c.method === 'public/get_funding_rate_history' &&
                Number(c.end_timestamp) === d.pointMs + 1);
            expect(reads.length).toBeGreaterThan(0);
            expect(Number(reads[0].start_timestamp)).toBe(d.pointMs - 7 * DAY);
            expect(d.fundingRows).toHaveLength(168);
            expect(d.rowsUsed).toBe(168);
            expect(d.fundingRows[0].time_ms).toBe(d.pointMs - 7 * DAY + HOUR);
        }
        // every request was a public one, and no redirect is followed
        expect(new Set(mkt.log.map((c) => c.method))).toEqual(new Set(['public/get_time',
            'public/get_funding_rate_history', 'public/get_tradingview_chart_data']));
        expect(mkt.log.every((c) => c.redirect === 'manual')).toBe(true);
    });

    test('E3: rebuild from the ledger and the final public data equals every runner snapshot at its point', () => {
        const daily = ofKind('snapshot').filter((s) => s.reason === 'daily');
        expect(daily).toHaveLength(11);
        const endMs = P0 + 11 * DAY;
        const data = market(D.fakeClock(endMs), {rate, price, missingBars: new Set([MISSED - MINUTE])})
            .finalData(P0 - 8 * DAY, endMs + MINUTE);
        const rebuilt = paper.rebuild({point0: lines[0], paperFills: ofKind('paperFill'),
            fundingRows: data.fundingRows, bars: data.bars, endMs});
        expect(rebuilt.fills).toHaveLength(1);
        const ACCOUNT_FIELDS = ['markBarMs', 'markPrice', 'balanceBtc', 'equityBtc', 'equityUsd', 'unrealizedBtc',
            'positionUsd', 'averagePrice', 'realizedBtcCum', 'feesBtcCum', 'fundingBtcCum', 'fundingThroughMs',
            'pendingFundingHours'];
        let peakUsd = -Infinity;
        let peakBtc = -Infinity;
        for (const snap of daily) {
            const point = rebuilt.series.find((p) => p.pointMs === snap.pointMs);
            for (const k of ACCOUNT_FIELDS) {
                expect([snap.pointMs, k, snap[k]]).toEqual([snap.pointMs, k, point[k]]);
            }
            // ruling 5: the runner's peaks are the highest equity of its own daily snapshots so far
            peakUsd = Math.max(peakUsd, point.equityUsd);
            peakBtc = Math.max(peakBtc, point.equityBtc);
            expect(snap.peakEquityUsd).toBe(peakUsd);
            expect(snap.peakEquityBtc).toBe(peakBtc);
            expect(snap.drawdownUsd).toBe((peakUsd - snap.equityUsd) / peakUsd);
        }
        // the funding is real money in the account, not zero
        expect(daily[daily.length - 1].fundingBtcCum).toBeGreaterThan(0);
        // the fill the rebuild recomputes is the one the runner booked
        const f = ofKind('paperFill')[0];
        expect(rebuilt.fills[0]).toEqual({cause: f.cause, barMs: f.barMs, side: f.side, amount: f.amount,
            open: f.open, fillPrice: f.fillPrice, slippageTicks: f.slippageTicks, tickSize: f.tickSize,
            feeRate: f.feeRate, feeBtc: f.feeBtc, realizedBtc: f.realizedBtc, positionAfter: f.positionAfter,
            averagePriceAfter: f.averagePriceAfter});
    });
});

describe('a non-retriable bad-shape reply from the real reader ends the read at once', () => {
    const rate = () => 0.00001;
    const price = () => 10000;
    beforeEach(newHome);
    afterEach(dropHome);

    test('a funding row off the hour in the decision window: one try, a read-failed alert, a missed day', async () => {
        const clock = D.fakeClock(P0 - 10 * MINUTE, {horizonMs: P0 + HOUR});
        const mkt = market(clock, {rate, price, badRow: {timestamp: P0 - 30 * MINUTE,
            at: (now, from, to) => now < P0 + DAY && from < P0 - 30 * MINUTE && P0 - 30 * MINUTE <= to}});
        const r = await start({clock, mkt});
        expect(r.code).toBe('horizon');
        const {lines} = ledgerLines();
        expect(lines.map((l) => l.kind)).toEqual(['point0', 'alert']);
        expect(lines[1]).toMatchObject({code: 'read-failed', pointMs: P0});
        // the start check's server time, then one try of point 0: no retry
        expect(mkt.log.filter((c) => c.method === 'public/get_time').map((c) => c.now))
            .toEqual([P0 - 10 * MINUTE, P0 + 5 * S]);
    });

    test('a bar with no valid open on the fill read: read-failed, then the attempt stops as OF6', async () => {
        const clock = D.fakeClock(P0 - 10 * MINUTE, {horizonMs: P0 + HOUR});
        const mkt = market(clock, {rate, price, badBar: (t) => t === P0});
        const r = await start({clock, mkt});
        expect(r.code).toBe(0);
        const {ledger, lines} = ledgerLines();
        expect(lines.map((l) => l.kind)).toEqual(['point0', 'snapshot', 'decision', 'alert', 'alert', 'stopped']);
        expect(lines[3]).toMatchObject({code: 'read-failed', pointMs: P0});
        expect(lines[4]).toMatchObject({code: 'OF6', pointMs: P0});
        expect(lines[5]).toMatchObject({cause: 'OF6', positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: 1,
            atMs: P0 + 70 * S});
        expect(ledger.verifyChain().ok).toBe(true);
        // nothing can follow the stopped line
        expect(() => ledger.append('alert', {atMs: P0 + HOUR, code: 'restart', pointMs: null, positionUsd: null,
            values: []})).toThrow(/stopped/);
    });
});

describe('#339 on the real ledger: the kill switch at start, the stop, and a ledger changed under the runner', () => {
    const rate = () => 0.00001;
    const price = () => 10000;
    beforeEach(newHome);
    afterEach(dropHome);
    const killFile = (content) => {
        const ks = path.join(home, CONFIG.killSwitchFile);
        fs.writeFileSync(ks, content);
    };

    test('no ledger: an ALERT line, exit 0, nothing written (no ledger created)', async () => {
        fs.mkdirSync(STATE(), {recursive: true, mode: 0o700});
        killFile('owner\n');
        const clock = D.fakeClock(P0 - DAY, {horizonMs: P0});
        const r = await start({clock, mkt: market(clock, {rate, price})});
        expect(r.code).toBe(0);
        expect(r.err.filter((l) => l.startsWith('ALERT'))).toEqual([expect.stringMatching(/kill switch: .+no ledger/)]);
        expect(fs.readdirSync(STATE())).toEqual(['kill-switch']);
    });

    test('a ledger, before point 0: only `stopped` after POINT0, cause mapped (operator:RL6 is owner), '
        + 'lastSnapshotSeq null', async () => {
        const c1 = D.fakeClock(P0 - 2 * DAY, {horizonMs: P0 - DAY});
        expect((await start({clock: c1, mkt: market(c1, {rate, price})})).code).toBe('horizon');
        killFile('operator:RL6\n');
        const c2 = D.fakeClock(P0 - HOUR, {horizonMs: P0 + DAY});
        const r = await start({clock: c2, mkt: market(c2, {rate, price})});
        expect(r.code).toBe(0);
        const {ledger, lines} = ledgerLines();
        expect(lines.map((l) => l.kind)).toEqual(['point0', 'stopped']);
        expect(lines[1]).toMatchObject({cause: 'owner', positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: null});
        expect(r.err.filter((l) => l.startsWith('ALERT'))).toEqual([
            expect.stringMatching(/^ALERT \| carry-fwd \| owner: /)]);
        expect(ledger.verifyChain().ok).toBe(true);
    });

    test('a ledger, after point 0: on the rebuilt account, the alert, the close at the stop bar, the stop snapshot, '
        + 'stopped; no restart records (section 3.1); nothing can follow it', async () => {
        const c1 = D.fakeClock(P0 - 10 * MINUTE, {horizonMs: P0 + HOUR});
        expect((await start({clock: c1, mkt: market(c1, {rate, price})})).code).toBe('horizon');
        killFile('operator:RL1\n');
        const c2 = D.fakeClock(P0 + 5 * HOUR + 30 * S, {horizonMs: P0 + DAY});
        const r = await start({clock: c2, mkt: market(c2, {rate, price})});
        expect(r.code).toBe(0);
        const {ledger, lines} = ledgerLines();
        expect(lines.map((l) => l.kind)).toEqual(['point0', 'snapshot', 'decision', 'paperFill', 'alert',
            'paperFill', 'snapshot', 'stopped']);
        const [rl1, close, stopSnap, stopped] = lines.slice(4);
        expect(rl1).toMatchObject({code: 'RL1'});
        // tripped at 05:00:30: the stop bar is 05:01
        expect(close).toMatchObject({cause: 'stop', pointMs: null, decisionSeq: null, barMs: P0 + 5 * HOUR + MINUTE,
            side: 'buy', positionAfter: 0});
        expect(stopSnap).toMatchObject({reason: 'stop', pointMs: P0 + 5 * HOUR + MINUTE, positionUsd: 0});
        expect(stopped).toMatchObject({cause: 'operator:RL1', positionUsd: 0, closeFillSeq: close.seq,
            lastSnapshotSeq: stopSnap.seq});
        expect(ledger.verifyChain().ok).toBe(true);
        expect(() => ledger.append('alert', {atMs: P0 + DAY, code: 'restart', pointMs: null, positionUsd: null,
            values: []})).toThrow(/stopped/);
    });

    test('a second writer changes the ledger: the next append is CHANGED, one OF2 ALERT line, exit 0', async () => {
        const clock = D.fakeClock(P0 - 10 * MINUTE, {horizonMs: P0 + DAY});
        const mkt = market(clock, {rate, price});
        const real = mkt.fetchImpl;
        let tampered = false;
        mkt.fetchImpl = async (url, options) => {
            if (!tampered && clock.now() >= P0) {
                // another process appends a byte to the ledger before the point-0 snapshot is written
                fs.appendFileSync(path.join(STATE(), 'ledger.jsonl'), ' ');
                tampered = true;
            }
            return real(url, options);
        };
        const r = await start({clock, mkt});
        expect(r.code).toBe(0);
        expect(r.err.filter((l) => l.startsWith('ALERT'))).toEqual([
            expect.stringMatching(/^ALERT \| carry-fwd \| OF2: /)]);
        // the POINT0 line and the other writer's byte: the runner wrote nothing after the change
        const text = fs.readFileSync(path.join(STATE(), 'ledger.jsonl'), 'utf8');
        expect(text.split('\n').map((l) => (l.startsWith('{') ? JSON.parse(l).kind : l))).toEqual(['point0', ' ']);
    });
});

describe('#394: a restart between point 0\'s snapshot and its decision never trips a false OF5', () => {
    // The real ledger, the real paper-account module and the real #339 hooks, through main(); a fake reader and a
    // fake clock. A funding row every hour (at a rate above the entry threshold) up to the restart, a bar every minute
    const RATE = 0.00001;
    const reader = (clock, skewMs = 0) => D.fakeReader({clock, rowRate: () => RATE, barPrice: () => 10000, skewMs});
    // point 0's first try at 08:00:05 finds the host clock 9 s off: one clock-skew alert of point 0 (the start check,
    // before point 0, finds it right)
    const skewFirstTry = (now) => (now >= P0 && now < P0 + 10 * S ? 9 * S : 0);
    beforeEach(newHome);
    afterEach(dropHome);

    /**
     * #339's real hooks over the ledger main opened, except that the runner dies (the fake clock's end) the moment
     * point 0's daily snapshot is written: after that snapshot and before its decision.
     */
    function dieAfterPoint0Snapshot() {
        let ledger = null;
        let real = null;
        const hooks = () => real || (real = limits.createHooks({ledger, killSwitchFile: path.join(home,
            CONFIG.killSwitchFile), files: runner.DEFAULT_DEPS.files, frozenCheck: () => null}));
        return {
            onLedger: (l) => {
                ledger = l;
            },
            hooks: {
                checkLimits: (a) => {
                    if (a.after === 'snapshot' && a.line.reason === 'daily' && a.line.pointMs === P0) {
                        throw new D.HorizonReached(P0);
                    }
                    return hooks().checkLimits(a);
                },
                poll: (...a) => hooks().poll(...a),
                killSwitchAtStart: (...a) => hooks().killSwitchAtStart(...a),
                stop: (...a) => hooks().stop(...a),
            },
        };
    }

    /** Point 0 with no restart, in its own home folder: the decision and fill the restarted runs must match. */
    async function uninterrupted(skewMs) {
        newHome();
        const clock = D.fakeClock(P0 - 10 * MINUTE, {horizonMs: P0 + HOUR});
        expect((await start({clock, reader: reader(clock, skewMs)})).code).toBe('horizon');
        const {lines} = ledgerLines();
        dropHome();
        return lines;
    }

    const CASES = [
        ['after the snapshot', 0, ['point0', 'snapshot']],
        ['after point 0\'s clock-skew alert and the snapshot', skewFirstTry, ['point0', 'alert', 'snapshot']],
    ];
    const RESTARTS = [30 * S, 100 * S];

    for (const [name, skewMs, before] of CASES) {
        for (const restartAfter of RESTARTS) {
            test(`a restart at 08:0${Math.floor(restartAfter / MINUTE)}:${String((restartAfter % MINUTE) / S)
                .padStart(2, '0')} ${name}: no OF5, no stop, point 0 decides as it would have`, async () => {
                const control = await uninterrupted(skewMs);
                newHome();
                const c1 = D.fakeClock(P0 - 10 * MINUTE, {horizonMs: P0 + HOUR});
                const die = dieAfterPoint0Snapshot();
                const first = await start({clock: c1, reader: reader(c1, skewMs), hooks: die.hooks,
                    onLedger: die.onLedger});
                expect(first.code).toBe('horizon');
                const atDeath = ledgerLines().lines;
                expect(atDeath.map((l) => l.kind)).toEqual(before);
                expect(atDeath.filter((l) => l.kind === 'alert')).toEqual(skewMs ? [expect.objectContaining({
                    code: 'clock-skew', pointMs: P0})] : []);

                // The restart: a new process and clock, inside point 0's decision window, the same state folder
                const restartAt = P0 + restartAfter;
                const c2 = D.fakeClock(restartAt, {horizonMs: P0 + HOUR});
                const r2 = reader(c2);
                const second = await start({clock: c2, reader: r2});
                expect(second.code).toBe('horizon');
                const {ledger, lines} = ledgerLines();
                const ofKind = (k) => lines.filter((l) => l.kind === k);

                expect(second.err.filter((l) => /OF5/.test(l))).toEqual([]);
                expect(ofKind('stopped')).toEqual([]);
                expect(ledger.verifyChain().ok).toBe(true);
                expect(lines.map((l) => l.kind)).toEqual([...before, 'snapshot', 'alert', 'snapshot', 'decision',
                    'paperFill']);
                expect(ofKind('alert').map((a) => [a.code, a.pointMs])).toEqual([
                    ...(skewMs ? [['clock-skew', P0]] : []), ['restart', null]]);

                // The restart's rebuild read the funding rows from 7 days before point 0 up to the restart (its first
                // read; point 0's decision read follows at once)
                const rowReads = r2.calls.filter((c) => c.method === 'fundingRows' && c.now === restartAt);
                expect(rowReads[0]).toEqual(expect.objectContaining({fromMs: P0 - 7 * DAY,
                    toMs: Math.floor(restartAt / MINUTE) * MINUTE}));

                // The rebuilt account is flat at exactly 1 BTC: no funding accrues on no position
                const [restartSnap, daily] = ofKind('snapshot').slice(-2);
                expect(restartSnap).toMatchObject({reason: 'restart', pointMs: null, positionUsd: 0, equityBtc: 1,
                    balanceBtc: 1, fundingBtcCum: 0, fundingThroughMs: P0, pendingFundingHours: []});
                // Point 0 decided after the restart, on the same 168 rows and the same account as with no restart
                expect(daily).toMatchObject({reason: 'daily', pointMs: P0, positionUsd: 0, equityBtc: 1,
                    fundingBtcCum: 0});
                const [decision] = ofKind('decision');
                const [want] = control.filter((l) => l.kind === 'decision');
                const PICK = ['pointMs', 'action', 'side', 'orderAmount', 'target', 'positionBefore', 'equityBtc',
                    'rowsUsed', 'coverage', 'barMs', 'price'];
                const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
                expect(pick(decision, PICK)).toEqual(pick(want, PICK));
                expect(decision).toMatchObject({pointMs: P0, action: 'trade', side: 'sell', rowsUsed: 168});
                const FILL = ['cause', 'pointMs', 'barMs', 'side', 'amount', 'open', 'fillPrice', 'feeBtc',
                    'positionAfter', 'averagePriceAfter'];
                expect(pick(ofKind('paperFill')[0], FILL))
                    .toEqual(pick(control.filter((l) => l.kind === 'paperFill')[0], FILL));
                expect(ofKind('paperFill')[0].decisionSeq).toBe(decision.seq);
            });
        }
    }
});
