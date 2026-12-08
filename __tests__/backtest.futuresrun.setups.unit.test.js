/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The opening-gap setups of a CME futures run (issue #458, T28a section 5): which setups the run reads from the
 * series, when the connector hands one to the engine, the runner's minute hook, and the first-hour column of the
 * trade log. Synthetic series only; no network and no real CME data.
 */

const {backAdjust} = require('../src/backtest/backadjust');
const {alignToTicks} = require('../src/backtest/datedrun');
const {ctToUtc, isoDate, sessionBounds} = require('../src/backtest/cmesessions');
const {reconciledCalendar} = require('../src/backtest/cmecalendar');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const {tradesToCsv} = require('../src/backtest/walkforward');
const {toCsv, CSV_COLUMNS} = require('../src/backtest/tradelog');
const futuresRun = require('../src/backtest/futuresrun');

const MIN = 60000;
const DAY = 86400000;
const RTH = Array.from({length: 390}, (_, i) => 510 + i);

/** The reconciled calendar of the trade dates a series has, each session running to its 16:00 CT close. */
function calendarOf(s, root = 'ES', make = reconciledCalendar) {
    const dates = [...new Set([...s.time].map((t) => isoDate(t - 8 * 3600000)))].sort();
    return make(dates.map((d) => ({tradeDate: d, firstMs: sessionBounds(d).openMs,
        lastEndMs: sessionBounds(d).closeMs, minutes: 1380})), root);
}

/** One trade date's RTH bars at the CT minutes given, at a price (each bar 2 points high and low). */
function day(date, minutes, price) {
    const d = new Date(Date.parse(`${date}T00:00:00Z`));
    return minutes.map((m) => ({time: ctToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), m),
        open: price, high: price + 2, low: price - 2, close: price, volume: 1}));
}

/**
 * Fifteen trade dates from 2024-01-02 (2024-01-15 is a holiday) with every RTH minute, 08:30 to 14:59 CT, at 100,
 * then 2024-01-24 opening at 110: a gap of 10 over a daily ATR of 4, so a gap up (0.25 x ATR is 1). One contract, no
 * roll.
 */
function series() {
    const bars = [];
    let n = 0;
    for (let ms = Date.UTC(2024, 0, 2); n < 15; ms += DAY) {
        const dow = new Date(ms).getUTCDay();
        if (dow === 0 || dow === 6 || isoDate(ms) === '2024-01-15') continue;
        bars.push(...day(isoDate(ms), RTH, 100));
        n++;
    }
    bars.push(...day('2024-01-24', RTH, 110));
    const col = (k) => Float64Array.from(bars.map((b) => b[k]));
    const store = {length: bars.length, time: col('time'), open: col('open'), high: col('high'), low: col('low'),
        close: col('close'), volume: col('volume')};
    return alignToTicks(backAdjust({bars: {ESH4: store}, rolls: [], initial: 'ESH4'}), 0.25);
}

describe('the setups of a futures run', () => {
    test('ES: one record per trade date keyed by its order time, the last one a gap up', () => {
        const setups = futuresRun.gapSetups(series(), 'ES', calendarOf(series()));
        const last = [...setups.values()].pop();
        const open = ctToUtc(2024, 0, 24, 510);
        expect(last).toMatchObject({tradeDate: '2024-01-24', openTime: open, orderTime: open + MIN, open: 110,
            priorClose: 100, gap: 10, atr: 4, gapDirection: 'UP'});
        expect(setups.get(open + MIN)).toBe(last);
        // The first dates have no ATR(14) yet, so no gap direction
        expect([...setups.values()][0].gapDirection).toBeNull();
    });

    test('a prior day cut short gives no gap, and the record says how many minutes it had', () => {
        const s = series();
        const keep = [...s.time].map((t) => t < ctToUtc(2024, 0, 23, 14 * 60) || t >= ctToUtc(2024, 0, 24, 0));
        const cut = (a) => Float64Array.from([...a].filter((_, i) => keep[i]));
        const short = {...s, length: cut(s.time).length, time: cut(s.time), open: cut(s.open), high: cut(s.high),
            low: cut(s.low), close: cut(s.close), volume: cut(s.volume)};
        const last = [...futuresRun.gapSetups(short, 'ES', calendarOf(short)).values()].pop();
        expect(last).toMatchObject({tradeDate: '2024-01-24', gap: null, gapDirection: null,
            gapSkipped: 'prior-rth-incomplete', priorRthMinutes: 330, priorRthExpectedMinutes: 390});
    });

    /** The series with two minutes of the prior RTH (2024-01-23) taken out of the middle. */
    function holed() {
        const s = series();
        const hole = (t) => t >= ctToUtc(2024, 0, 23, 12 * 60) && t < ctToUtc(2024, 0, 23, 12 * 60 + 2);
        const keep = [...s.time].map((t) => !hole(t));
        const cut = (a) => Float64Array.from([...a].filter((_, i) => keep[i]));
        return {...s, length: cut(s.time).length, time: cut(s.time), open: cut(s.open), high: cut(s.high),
            low: cut(s.low), close: cut(s.close), volume: cut(s.volume)};
    }

    test('the missing minutes a prior RTH may have are the root\'s value in the product table (issue #513)', () => {
        const s = holed();
        const last = (map) => [...map.values()].pop();
        expect(last(futuresRun.gapSetups(s, 'ES', calendarOf(s)))).toMatchObject({gapSkipped: 'prior-rth-incomplete',
            priorRthMinutes: 388, gapDirection: null});
        expect(last(futuresRun.gapSetups(s, 'ES', calendarOf(s), {maxMissingMinutes: 2})))
            .toMatchObject({gapSkipped: null, gapDirection: 'UP'});
        // A product table that allows two minutes for ES gives the gap with no option passed; NQ keeps its own value
        jest.isolateModules(() => {
            const real = jest.requireActual('../src/backtest/cmecontracts');
            jest.doMock('../src/backtest/cmecontracts', () => ({...real, PRODUCTS: Object.freeze({...real.PRODUCTS,
                ES: Object.freeze({...real.PRODUCTS.ES, maxMissingMinutes: 2})})}));
            const isolated = require('../src/backtest/futuresrun');
            const make = require('../src/backtest/cmecalendar').reconciledCalendar;
            expect(last(isolated.gapSetups(s, 'ES', calendarOf(s, 'ES', make)))).toMatchObject({gapSkipped: null,
                gapDirection: 'UP'});
            expect(last(isolated.gapSetups(s, 'NQ', calendarOf(s, 'NQ', make)))).toMatchObject(
                {gapSkipped: 'prior-rth-incomplete'});
        });
        jest.dontMock('../src/backtest/cmecontracts');
    });

    test('every root has a whole, non-negative maxMissingMinutes in the product table', () => {
        const {PRODUCTS} = require('../src/backtest/cmecontracts');
        for (const root of ['ES', 'NQ', 'GC']) {
            expect(Number.isInteger(PRODUCTS[root].maxMissingMinutes)).toBe(true);
            expect(PRODUCTS[root].maxMissingMinutes).toBeGreaterThanOrEqual(0);
            expect(PRODUCTS[root].maxMissingMinutes).toBeLessThanOrEqual(15);
        }
    });

    test('GC has no RTH, so no setup (P14)', () => {
        expect(futuresRun.gapSetups(series(), 'GC', null).size).toBe(0);
    });

    test('the connector hands a setup to the engine only at its order time', () => {
        const s = series();
        s.gapSetups = futuresRun.gapSetups(s, 'ES', calendarOf(s));
        s.rollOpens = {};
        const c = new futuresRun.FuturesConnector({instrument: 'ES-DATED', instrumentSpec: futuresRun.runSpec('ES'),
            timeframes: [15], replayFrom: s.time[0], series: s, venue: HistoricalDataConnector.VENUES.cme,
            broker: {deposits: {USD: 1000000}, feePerSideUsd: 2.30, root: 'ES'}});
        const open = ctToUtc(2024, 0, 24, 510);
        expect(c.getGapSetup(open + MIN)).toMatchObject({tradeDate: '2024-01-24'});
        expect(c.getGapSetup(open)).toBeNull();
        expect(c.getGapSetup(open + 2 * MIN)).toBeNull();
    });
});

describe('the runner\'s minute hook', () => {
    function store(n) {
        const t0 = Date.UTC(2024, 0, 10);
        const rows = Array.from({length: n}, (_, i) => ({time: t0 + i * MIN, open: 100, high: 101, low: 99,
            close: 100, volume: 1}));
        const col = (k) => Float64Array.from(rows.map((r) => r[k]));
        return {length: n, time: col('time'), open: col('open'), high: col('high'), low: col('low'),
            close: col('close'), volume: col('volume'), meta: {files: [], manifestGaps: 0}};
    }

    async function run(withSetups) {
        const s = store(5);
        const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: [1],
            replayFrom: s.time[2], store: s});
        if (withSetups) connector.getGapSetup = () => null;
        const calls = [];
        await runBacktest({connector, engineFactory: () => ({init: async () => {}, drain: async () => {},
            onMinuteClose: async (t) => calls.push(t)})});
        return {calls, s};
    }

    test('calls the engine at the close of every replayed bar when the connector has setups', async () => {
        const {calls, s} = await run(true);
        expect(calls).toEqual([s.time[3], s.time[4], s.time[4] + MIN]);
    });

    test('never calls it on any other connector', async () => {
        expect((await run(false)).calls).toEqual([]);
    });

    test('stops the run when the handler failed, so a failed day never reads as a day with no gap trade', async () => {
        const s = store(5);
        const connector = new HistoricalDataConnector({instrument: 'BTC-PERPETUAL', timeframes: [1],
            replayFrom: s.time[2], store: s});
        connector.getGapSetup = () => null;
        const results = [null, true, false];
        await expect(runBacktest({connector, engineFactory: () => ({init: async () => {}, drain: async () => {},
            onMinuteClose: async () => results.shift()})}))
            .rejects.toThrow(/The opening-gap handler failed at 2024-01-10T00:05:00.000Z/);
    });
});

describe('the first-hour column (rule 5.7, P15 record)', () => {
    test('a futures trade log and walk-forward add first_hour; every other run keeps its columns', () => {
        const trades = [{trade_id: 1, first_hour: true}];
        expect(toCsv(trades, CSV_COLUMNS.concat(['first_hour'])).split('\n')[0].endsWith(',first_hour')).toBe(true);
        expect(toCsv([{trade_id: 1}]).split('\n')[0]).toBe(CSV_COLUMNS.join(','));
        expect(tradesToCsv(trades).split('\n')[0]).toMatch(/,first_hour,fold,candidate_id,run_trade_id$/);
        expect(tradesToCsv([{trade_id: 1}]).split('\n')[0]).not.toMatch(/first_hour/);
    });

    test('a futures walk-forward writes the column whatever its trades carry, so its files share one schema', () => {
        const header = (trades, options) => tradesToCsv(trades, options).split('\n')[0];
        const futures = {firstHour: true};
        expect(header([], futures)).toMatch(/,first_hour,fold,candidate_id,run_trade_id$/);
        expect(header([{trade_id: 1}], futures)).toBe(header([{trade_id: 1, first_hour: false}], futures));
        expect(header([{trade_id: 1, first_hour: null}], futures)).toBe(header([{trade_id: 1}], futures));
        expect(header([], {firstHour: false})).not.toMatch(/first_hour/);
        expect(header([])).toBe(header([{trade_id: 1}]));
    });
});
