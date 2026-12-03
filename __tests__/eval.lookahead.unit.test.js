/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The end-to-end lookahead test (issue #88, E06b; docs/eval-code.md, "Lookahead test").
 *
 * The property: changing bars or funding rows that lie in the future of a cut time T must not change anything the
 * run emitted before T. The test does not care how a leak would happen, only that it shows. It runs the real run
 * command (scripts/backtest/run.js runFromConfig: connector, aggregator, simulated broker, strategy, report glue) on
 * synthetic data, for every strategy the command supports, at several cut times, with four kinds of change:
 *
 *   shift     every price from T on x 1.4 (a large gap)
 *   reflect   every price from T on mirrored around the close before T (every move reversed)
 *   nudge     one tick up or down, one unit of volume (the smallest change)
 *   truncate  the data and the replay simply end at T
 *
 * "Before T" (written down once, here and in the docs):
 * - A bar belongs to the future when its OPEN time is T or later. The 1-minute bar that opens at T-1 minute closes at
 *   T and is still the past.
 * - A higher-timeframe bar that is open at T closes after T, so everything decided on its close is dated after T:
 *   the daily bar (opens 08:00 UTC on this venue) that holds a mid-day T, the hour that holds a mid-hour T.
 * - A funding row belongs to the future when its HOUR begins at T or later. The row of the hour that ends at T is
 *   known at T and may be read by a decision dated T; the hour in progress at T is charged at its own rate by the
 *   broker (a known approximation, pinned below).
 * - The reference is the TRUNCATED run, which never saw anything from T on. Every other run must start with exactly
 *   its ledger rows, order requests and decisions, in order, and its trades closed before T and its equity points
 *   dated up to T must be identical. That is exact where comparing dates is not: a request dated T can be the
 *   answer to a fill on bar T or the answer to the bar that closed at T, and only the truncated run tells which.
 * - A run to T on truncated data does not close an open position at the end: a position held at T stays open, and
 *   the report marks it at the last close. So trades still open at the end are left out of the comparison.
 *
 * The test then proves it can fail: deliberately leaky stand-ins (a strategy that reads a later bar straight from
 * the store, a funding series read one hour early, a broker that fills with the next bar) must each be caught.
 */

const tsmom = require('../src/strategies/tsmom');
const carry = require('../src/strategies/carry');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {STRATEGIES} = require('../scripts/backtest/run');
const {syntheticBars, START} = require('./fixtures/replay-synthetic');
const {warmupSentinel} = require('./fixtures/backtest-scenario');
const {D0, dailyBars, pathFrom} = require('./fixtures/daily-path');
const {MINUTE, HOUR, DAY, KINDS, Workspace, runOriginal, runChanged, firstDifference, activityBefore} =
    require('./fixtures/lookahead');

jest.setTimeout(120000);

const utc = (day, hour, minute = 0) => Date.UTC(2024, 1, day, hour, minute);

// ---------------------------------------------------------------------------------------------------------------
// The scenarios. Each one has real activity before every cut: orders, fills, decisions and (where `held`) a position
// open at the cut. A quiet scenario fails the activity assertions, so it cannot pass empty.

/**
 * Zones: the real engine on seeded 1-minute bars (the replay-equivalence generator), hourly preset, one day of
 * warm-up and one replayed day. Seed 8 trades twice: a long on 05:43 that stops out at 05:48, and a short from 11:33
 * to 13:53 that is held across two hour boundaries, so cuts at every alignment land inside an open position.
 */
function zonesBars() {
    const replayFrom = utc(2, 0);
    const bars = syntheticBars(8, 2 * 1440);
    return {replayFrom, to: replayFrom + DAY, bars: [warmupSentinel(replayFrom, {HTF: 60, ITF: 15, LTF: 5})]
        .concat(bars)};
}

/** Hourly funding rows for the replay: positive, and different every hour so that the hour in force matters. */
function hourlyFunding(from, to) {
    const rows = [];
    for (let t = from + HOUR, k = 1; t <= to; t += HOUR, k++) {
        rows.push({time_ms: t, interest_1h: 0.00001 * (1 + (k * 3) % 7)});
    }
    return rows;
}

/** Daily data for the two benchmarks: up, down, up, so both flip. Decisions are at 08:00 UTC, the daily close. */
const CLOSES = pathFrom(20000, 12, [1.03, 1.02]).concat(pathFrom(26000, 12, [0.96, 0.97]),
    pathFrom(19000, 14, [1.03, 1.025]));
const dayAt = (d, hour = 0, minute = 0) => D0 + d * DAY + hour * HOUR + minute * MINUTE;
const DAILY = {bars: dailyBars(CLOSES), from: dayAt(8), to: dayAt(CLOSES.length - 1)};

/** Funding for carry: high for 15 days, negative for 9, high again. Hour by hour, from a week before the replay. */
function carryFunding() {
    const rate = (day) => (day < 15 ? 0.00002 : (day < 24 ? -0.00001 : 0.00002));
    const rows = [];
    for (let t = DAILY.from - 7 * DAY + HOUR; t <= DAILY.to; t += HOUR) {
        rows.push({time_ms: t, interest_1h: rate((t - 1 - D0) / DAY)});
    }
    return rows;
}

const Z = zonesBars();
const SCENARIOS = [
    {name: 'zones', strategy: 'zones', bars: Z.bars, funding: null, from: Z.replayFrom, to: Z.to, tail: 6 * HOUR,
        config: {timeframes: 'hourly'},
        cuts: [
            {name: 'near the start, after the first fill', T: utc(2, 5, 44), held: true},
            {name: 'last minute of the hour', T: utc(2, 11, 59), held: true},
            {name: 'hour boundary (HTF, ITF and LTF bars all start)', T: utc(2, 12, 0), held: true},
            {name: 'inside a 5-minute and a 15-minute bar', T: utc(2, 12, 7), held: true},
            {name: 'mid-hour (a 15-minute boundary)', T: utc(2, 12, 30), held: true},
            {name: 'the bar the stop fills in', T: utc(2, 13, 53), held: true},
            {name: 'near the end', T: utc(2, 23, 58), held: false, end: true},
        ]},
    // The same bars with funding. Only whole hours: the funding of the hour in progress is pinned separately
    {name: 'zones with fundingHistory', strategy: 'zones', bars: Z.bars, funding: hourlyFunding(Z.replayFrom, Z.to),
        from: Z.replayFrom, to: Z.to, tail: 6 * HOUR, config: {timeframes: 'hourly'},
        cuts: [
            {name: 'hour boundary, position held', T: utc(2, 12, 0), held: true, fundingOnly: true},
            {name: 'the daily boundary of the venue (08:00)', T: utc(2, 8, 0), held: false, fundingOnly: true},
        ]},
    {name: 'tsmom', strategy: 'tsmom', bars: DAILY.bars, funding: null, from: DAILY.from, to: DAILY.to,
        tail: 3 * DAY, config: {tsmom: {lookbackDays: [2, 4, 6], volWindowDays: 4}},
        cuts: [
            {name: 'near the start, one minute after the first fill', T: dayAt(9, 0, 1), held: true},
            {name: 'mid-day (inside the daily bar)', T: dayAt(12, 12), held: true},
            {name: 'the daily boundary', T: dayAt(15), held: true},
            {name: 'one minute into the daily bar', T: dayAt(17, 0, 1), held: true},
            {name: 'last minute of the daily bar', T: dayAt(18, 0, -1), held: true},
            {name: 'a decision day with a flip', T: dayAt(27), held: true},
            {name: 'near the end, in the last bar', T: DAILY.to - MINUTE, held: true, end: true},
        ]},
    {name: 'carry', strategy: 'carry', bars: DAILY.bars, funding: carryFunding(), from: DAILY.from, to: DAILY.to,
        tail: 3 * DAY, config: {carry: {lookbackDays: 7}},
        cuts: [
            {name: 'near the start, 8 hours after the first fill', T: dayAt(9, 8), held: true},
            {name: 'last minute of the daily bar', T: dayAt(12, 0, -1), held: true},
            {name: 'mid-day (inside the daily bar)', T: dayAt(14, 12), held: true},
            {name: 'the daily boundary of the day it goes flat', T: dayAt(20), held: true},
            {name: 'the daily boundary of the day it goes short again', T: dayAt(28), held: false},
            {name: 'mid-day while short again', T: dayAt(30, 12), held: true},
            {name: 'near the end, in the last bar', T: DAILY.to - MINUTE, held: true, end: true},
        ]},
];

// ---------------------------------------------------------------------------------------------------------------

let ws;
let spies;

beforeAll(() => {
    ws = new Workspace();
    // The engine reports unprotected positions and failed events on the console; keep the output quiet
    spies = ['log', 'error', 'warn'].map(m => jest.spyOn(console, m).mockImplementation(() => {}));
});

afterAll(() => {
    spies.forEach(spy => spy.mockRestore());
    ws.cleanup();
});

const iso = (ms) => new Date(ms).toISOString();

/** Run the original and the changed runs at one cut and compare each with the truncated run. */
async function battery(scenario, original, T, {kinds = KINDS, what = 'both'} = {}) {
    const trunc = await runChanged(ws, scenario, T, 'truncate', {tail: scenario.tail});
    const results = [{label: 'the original run', other: original, diff: firstDifference(trunc, original, T)}];
    for (const kind of kinds.filter(k => k !== 'truncate')) {
        const other = await runChanged(ws, scenario, T, kind, {tail: scenario.tail, what});
        results.push({label: other.label, other, diff: firstDifference(trunc, other, T)});
    }
    return {trunc, results};
}

/** Everything a run did from T to `end`: the part that must differ when the future was changed. */
function futureOf(run, T, end) {
    return JSON.stringify([
        run.ledger.filter(e => e.time !== null && e.time >= T && e.time < end),
        run.requests.filter(r => r.time >= T && r.time <= end),
        run.decisions.filter(d => d.time >= T && d.time <= end),
        run.equity.filter(p => p.time > T && p.time <= end),
    ]);
}

describe('every strategy the run command supports has a lookahead scenario', () => {
    test('STRATEGIES and the scenarios list the same strategies', () => {
        const covered = [...new Set(SCENARIOS.map(s => s.strategy))].sort();
        expect(covered).toEqual([...STRATEGIES].sort());
    });

    test('the kinds of change are the four above', () => {
        expect(KINDS).toEqual(['shift', 'reflect', 'nudge', 'truncate']);
    });
});

describe.each(SCENARIOS)('lookahead: $name', (scenario) => {
    let original;

    beforeAll(async () => {
        original = await runOriginal(ws, scenario);
    });

    test('the original run trades: orders, fills and decisions, over the whole replay', () => {
        expect(original.barsReplayed).toBeGreaterThan(0);
        expect(original.requests.filter(r => r.method === 'placeOrder').length).toBeGreaterThanOrEqual(2);
        expect(original.ledger.filter(e => e.type === 'fill').length).toBeGreaterThanOrEqual(2);
        expect(original.decisions.length).toBeGreaterThanOrEqual(2);
        expect(original.trades.length).toBeGreaterThanOrEqual(1);
        if (scenario.funding) {
            expect(original.ledger.filter(e => e.type === 'funding').length).toBeGreaterThan(0);
        }
    });

    test.each(scenario.cuts.map(cut => [`${cut.name} (${iso(cut.T)})`, cut]))('cut: %s', async (_, cut) => {
        const T = cut.T;
        // The fixture must have done something before T, and (unless T is the end) something after it
        const before = activityBefore(original, T);
        expect(before.placeOrders).toBeGreaterThanOrEqual(1);
        expect(before.fills).toBeGreaterThanOrEqual(1);
        expect(before.decisions).toBeGreaterThanOrEqual(1);
        expect(before.heldAtCut).toBe(cut.held);
        if (!cut.end) {
            expect(futureOf(original, T, Infinity)).not.toBe(futureOf({ledger: [], requests: [], decisions: [],
                equity: []}, T, Infinity));
        }

        const {trunc, results} = await battery(scenario, original, T);
        // The truncated run never saw anything from T on: it holds exactly what happened before
        expect(trunc.ledger.every(e => e.time === null || e.time < T)).toBe(true);
        expect(trunc.requests.every(r => r.time <= T)).toBe(true);
        const failures = results.filter(r => r.diff).map(r => r.diff);
        if (failures.length) {
            throw new Error(`Lookahead: ${failures.length} run(s) differ before the cut.\n${failures.join('\n\n')}`);
        }
        // The change must reach the strategy, or the comparison above proves nothing about it
        if (!cut.end) {
            for (const {label, other} of results.filter(r => /^(shift|reflect)/.test(r.label))) {
                expect({label, changed: futureOf(other, T, other.to) !== futureOf(original, T, other.to)})
                    .toEqual({label, changed: true});
            }
        }
    });

    if (scenario.funding) {
        // Carry is cheap, so every cut; the zones replay is slow, so only the cuts flagged `fundingOnly`
        const only = scenario.cuts.filter(c => !c.end && (c.fundingOnly || scenario.strategy !== 'zones'));
        test.each(only.map(c => [`${c.name} (${iso(c.T)})`, c]))(
            'funding rows alone changed, cut: %s', async (_, cut) => {
                const {results} = await battery(scenario, original, cut.T, {what: 'funding'});
                const failures = results.filter(r => r.diff).map(r => r.diff);
                if (failures.length) {
                    throw new Error(`Lookahead through funding: ${failures.join('\n\n')}`);
                }
                // The funding change must reach the run (a charge or a decision after T differs), or it proves nothing
                for (const {label, other} of results.filter(r => /^funding only, (shift|reflect)/.test(r.label))) {
                    expect({label, changed: futureOf(other, cut.T, other.to) !== futureOf(original, cut.T, other.to)})
                        .toEqual({label, changed: true});
                }
            });
    }
});

// ---------------------------------------------------------------------------------------------------------------
// The hour in progress at T. Pinned as a known approximation, not a leak into any decision: see docs/eval-code.md.

describe('the funding of the hour in progress at T (known approximation)', () => {
    test('a run to a mid-hour T charges that hour at the previous rate, the full run at its own; nothing else moves',
        async () => {
            const scenario = SCENARIOS.find(s => s.name === 'zones with fundingHistory');
            const original = await runOriginal(ws, scenario);
            const T = utc(2, 12, 47);   // the short opened at 11:33 is held; the hour 12:00 to 13:00 is in progress
            const trunc = await runChanged(ws, scenario, T, 'truncate');
            // Order calls, decisions and fills before T are identical
            const n = trunc.requests.length;
            expect(original.requests.slice(0, n)).toEqual(trunc.requests);
            expect(original.decisions.slice(0, trunc.decisions.length)).toEqual(trunc.decisions);
            const strip = (e) => {
                const out = Object.assign({}, e);
                delete out.equity;           // the running balance moves with every funding charge before it
                if (e.type === 'funding') {
                    delete out.amount;
                    delete out.rate_8h;
                }
                return out;
            };
            const early = original.ledger.filter(e => e.time === null || e.time < T);
            expect(early.map(strip)).toEqual(trunc.ledger.map(strip));
            // ... but the funding charged in the hour in progress is not: the full run charges that hour's rate
            const hourStart = utc(2, 12, 0);
            const inHour = (run) => run.ledger.filter(e => e.type === 'funding' && e.time >= hourStart && e.time < T);
            expect(inHour(trunc).length).toBeGreaterThan(0);
            expect(inHour(trunc).map(e => e.rate_8h)).not.toEqual(inHour(original).map(e => e.rate_8h));
            // and the hours before it are charged identically
            const earlier = (run) => run.ledger.filter(e => e.type === 'funding' && e.time < hourStart);
            expect(earlier(trunc)).toEqual(earlier(original));
        });
});

// ---------------------------------------------------------------------------------------------------------------
// The comparison itself: it must name a difference in each kind of record, and ignore what is dated after T.

describe('the comparison finds a difference in every kind of record before T, and ignores the future', () => {
    let trunc;
    let full;
    const scenario = SCENARIOS.find(s => s.name === 'carry');
    const cut = scenario.cuts.find(c => c.name.startsWith('mid-day while short'));
    const copy = (run) => JSON.parse(JSON.stringify(run));

    beforeAll(async () => {
        full = await runOriginal(ws, scenario);
        trunc = await runChanged(ws, scenario, cut.T, 'truncate');
    });

    test('a clean full run is the same as the truncated run before T', () => {
        expect(firstDifference(trunc, full, cut.T)).toBeNull();
    });

    test('a changed ledger row before T is named, with its time', () => {
        const other = copy(full);
        const row = other.ledger.filter(e => e.type === 'fill')[0];
        row.price += 0.5;
        expect(firstDifference(trunc, other, cut.T)).toMatch(new RegExp(`ledger row #\\d+ dated ${iso(row.time)}`));
    });

    test('a changed order request before T is named', () => {
        const other = copy(full);
        other.requests[0].args[2] += 10;
        expect(firstDifference(trunc, other, cut.T)).toMatch(new RegExp(`order request #0 dated ${
            iso(other.requests[0].time)}`));
    });

    test('a changed decision before T is named', () => {
        const other = copy(full);
        other.decisions[3].equity *= 1.0000001;
        expect(firstDifference(trunc, other, cut.T)).toMatch(new RegExp(`decision #3 dated ${
            iso(other.decisions[3].time)}`));
    });

    test('a record dated before T that the truncated run did not make is named', () => {
        const other = copy(full);
        const extra = Object.assign({}, other.requests[0], {time: cut.T - HOUR});
        other.requests.push(extra);
        expect(firstDifference(trunc, other, cut.T)).toMatch(/is dated .*, before the cut/);
    });

    test('a trade closed before T that differs is named, an open trade is not compared', () => {
        const other = copy(full);
        const closed = other.trades.find(t => !t.open_at_end && t.exit_ms < cut.T);
        closed.mae_r = 123;
        expect(firstDifference(trunc, other, cut.T)).toMatch(/trade-log row #\d+/);
        const open = copy(full);
        open.trades.filter(t => t.open_at_end).forEach(t => {
            t.net_pnl_ccy = 1;
        });
        expect(firstDifference(trunc, open, cut.T)).toBeNull();
    });

    test('an equity point dated up to T that differs is named', () => {
        const other = copy(full);
        const point = other.equity.filter(p => p.time <= cut.T)[4];
        point.mark += 1;
        expect(firstDifference(trunc, other, cut.T)).toMatch(new RegExp(`equity point #\\d+ \\(${iso(point.time)}\\)`));
    });

    test('anything dated after T is ignored', () => {
        const other = copy(full);
        other.ledger.filter(e => e.time >= cut.T).forEach(e => {
            e.price = 1;
        });
        other.requests.filter(r => r.time > cut.T).forEach(r => {
            r.args = [];
        });
        other.decisions.filter(d => d.time > cut.T).forEach(d => {
            d.equity = 0;
        });
        other.equity.filter(p => p.time > cut.T).forEach(p => {
            p.equity = 0;
        });
        other.trades.filter(t => t.open_at_end || t.exit_ms >= cut.T).forEach(t => {
            t.net_pnl_ccy = 0;
        });
        expect(firstDifference(trunc, other, cut.T)).toBeNull();
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The negative controls. Each stand-in is built from the real classes inside this file and is installed only for
// the duration of one test, through the same module objects the run command reads; the run command itself has no way
// to select one. Each is run through the same battery as the clean strategies, and must be caught.

const MINUTE_MS = MINUTE;

function indexOfTime(times, t) {
    let lo = 0;
    let hi = times.length - 1;
    while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (times[mid] === t) {
            return mid;
        }
        if (times[mid] < t) {
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return -1;
}

/**
 * A momentum strategy that decides on the close of the NEXT daily bar: it reads the last 1-minute bar of the day
 * ahead straight from the connector's store, around the aggregator's guard (which only guards `getBars`).
 */
class LeakyTsmom extends tsmom.TsmomStrategy {
    async onDailyBar(bar) {
        const store = this.connector.store;
        const i = indexOfTime(store.time, bar.tick + 2 * DAY - MINUTE_MS);
        return super.onDailyBar(Object.assign({}, bar, {close: i >= 0 ? store.close[i] : bar.close}));
    }
}

/**
 * The carry benchmark with the classic timestamp slip: a funding row's `time_ms` is the END of its hour, and this
 * stand-in takes it for the start, so a decision dated t reads the hour that is still running (until t + 1 hour).
 */
class LeakyCarry extends carry.CarryStrategy {
    constructor(connector, options) {
        super(connector, Object.assign({}, options, {fundingRows: options.fundingRows.map(
            row => Object.assign({}, row, {time_ms: row.time_ms - HOUR}))}));
    }
}

/** The connector hands the broker each bar widened by the next bar's range: a resting order fills one bar early. */
function leakyProcessBar(bar) {
    this._closePending = false;
    const i = indexOfTime(this.store.time, bar.time);
    const j = i + 1;
    const widened = j < this.store.length ? Object.assign({}, bar, {
        high: Math.max(bar.high, this.store.high[j]), low: Math.min(bar.low, this.store.low[j])}) : bar;
    return this.broker.process(widened, this.instrument);
}

describe('the test can fail: leaky stand-ins are caught', () => {
    const byName = (name) => SCENARIOS.find(s => s.name === name);
    const detected = (results) => results.filter(r => r.diff);

    test('a strategy that reads a later daily close from the store is caught, at the decision before it', async () => {
        const scenario = byName('tsmom');
        const cut = scenario.cuts.find(c => c.name.startsWith('mid-day'));
        const clean = await battery(scenario, await runOriginal(ws, scenario), cut.T);
        expect(detected(clean.results)).toEqual([]);

        const spy = jest.spyOn(tsmom, 'TsmomStrategy').mockImplementation((c, o) => new LeakyTsmom(c, o));
        let leaky;
        try {
            leaky = await battery(scenario, await runOriginal(ws, scenario), cut.T);
        } finally {
            spy.mockRestore();
        }
        // The decision of 08:00 that day reads the close of the bar that ends 24 hours after the cut's day began
        expect(detected(leaky.results).map(r => r.label)).toEqual(expect.arrayContaining(['the original run']));
        expect(detected(leaky.results).length).toBeGreaterThanOrEqual(3);
        expect(leaky.results[0].diff).toMatch(new RegExp(`first difference before ${iso(cut.T)} is at ` +
            `${iso(dayAt(12))}`));
        // The decision and the fill it causes are dated alike; either is named first
        expect(leaky.results[0].diff).toMatch(/(decision|ledger row|order request) #\d+ dated/);
    });

    test('a carry strategy that reads the funding hour in progress is caught on a decision day', async () => {
        const scenario = byName('carry');
        const cut = scenario.cuts.find(c => c.name.startsWith('the daily boundary of the day it goes flat'));
        const original = await runOriginal(ws, scenario);
        const clean = await battery(scenario, original, cut.T, {what: 'funding'});
        expect(detected(clean.results)).toEqual([]);

        const spy = jest.spyOn(carry, 'CarryStrategy').mockImplementation((c, o) => new LeakyCarry(c, o));
        let leaky;
        try {
            leaky = await battery(scenario, await runOriginal(ws, scenario), cut.T, {what: 'funding'});
        } finally {
            spy.mockRestore();
        }
        expect(detected(leaky.results).length).toBeGreaterThanOrEqual(2);
        // The first record to differ is the decision dated exactly T: the hour after it is what the slip reads
        expect(leaky.results[0].diff).toMatch(new RegExp(`first difference before ${iso(cut.T)} is at ${iso(cut.T)}`));
        expect(leaky.results[0].diff).toMatch(/decision #\d+/);
    });

    test('a broker that fills with the next bar is caught, at the fill one bar early', async () => {
        const scenario = byName('zones');
        const cut = scenario.cuts.find(c => c.name === 'the bar the stop fills in');
        // The clean run at this very cut is the zones scenario's own case above: not repeated, to keep the test short
        const spy = jest.spyOn(HistoricalDataConnector.prototype, 'processBar').mockImplementation(leakyProcessBar);
        let leaky;
        try {
            leaky = await battery(scenario, await runOriginal(ws, scenario), cut.T, {kinds: ['shift']});
        } finally {
            spy.mockRestore();
        }
        expect(detected(leaky.results).length).toBeGreaterThanOrEqual(1);
        const caught = leaky.results[0].diff;
        expect(caught).toMatch(new RegExp(`first difference before ${iso(cut.T)} is at ${iso(cut.T - MINUTE)}`));
        expect(caught).toMatch(/ledger row #\d+/);
    });

    test('the stand-ins are not reachable from the run command', () => {
        // The command builds its strategies from the unmodified classes: no stand-in is installed outside a test
        expect(tsmom.TsmomStrategy.name).toBe('TsmomStrategy');
        expect(carry.CarryStrategy.name).toBe('CarryStrategy');
        expect(HistoricalDataConnector.prototype.processBar.name).toBe('processBar');
    });
});
