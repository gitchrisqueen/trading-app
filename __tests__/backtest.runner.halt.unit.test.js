/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The risk-limit halt of a backtest (issue #245, docs/eval-trials.md "The halt record"): runBacktest returns it
 * from the engine's own risk limits, not from a log. Synthetic candles only.
 */

const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, haltKind} = require('../src/backtest/runner');
const trials = require('../src/backtest/trials');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {MINUTE, TIMEFRAMES, INSTRUMENT, scenarioStore} = require('./fixtures/backtest-scenario');

const TF_LIST = [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF];

function run(params) {
    const {store, replayFrom} = scenarioStore();
    const connector = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom, store});
    return runBacktest({connector, timeframes: TIMEFRAMES,
        params: Object.assign({contextRules: 'legacy'}, ZONE_LINE_EXITS, params)})
        .then(result => ({result, replayFrom}));
}

// The engine prints every risk alert and refusal; the tests read the result, not the output
beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the halt of a run', () => {
    test('a drawdown halt carries the limit, the last fill, the equity and the drawdown', async () => {
        // The drawdown limit is far below what the entry fee alone costs, so the first fill trips it
        const {result, replayFrom} = await run({maxDrawdownPct: 1e-9});
        expect(result.halt).not.toBeNull();
        const fills = result.ledger.filter(e => e.type === 'fill');
        expect(fills.length).toBeGreaterThan(0);
        expect(result.halt).toMatchObject({kind: 'drawdown', limit: 'drawdown', currency: 'BTC'});
        expect(result.halt.at).toBe(new Date(result.halt.at).toISOString());
        // The last fill at or before the halt, from the ledger
        const before = fills.filter(f => f.time <= Date.parse(result.halt.at)).map(f => f.time);
        expect(result.halt.last_fill_at).toBe(new Date(Math.max(...before)).toISOString());
        expect(Date.parse(result.halt.at)).toBeGreaterThan(replayFrom);
        expect(result.halt.high_water).toBeGreaterThan(result.halt.equity);
        expect(result.halt.drawdown_pct).toBeCloseTo(100 * (result.halt.high_water - result.halt.equity) /
            result.halt.high_water, 3);
        expect(result.halt.measured).toMatch(/%$/);
        expect(trials.internals.isObject(result.halt)).toBe(true);
    });

    test('a run that is not halted has a null halt', async () => {
        const {result} = await run({});
        expect(result.halt).toBeNull();
    });

    test('a custom engine without risk limits has a null halt', async () => {
        const {store, replayFrom} = scenarioStore();
        const connector = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom, store});
        const engine = {init: async () => {}, drain: () => Promise.resolve()};
        const result = await runBacktest({connector, replayTo: replayFrom + MINUTE, engineFactory: () => engine});
        expect(result.halt).toBeNull();
    });

    describe('a stub engine that reports alerts', () => {
        // The engine raises its alerts from init(); `risk` is what its risk limits hold at that moment
        async function runWith(alerts, risk, spec) {
            const {store, replayFrom} = scenarioStore();
            const connector = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: TF_LIST, replayFrom,
                store});
            if (spec !== undefined) jest.spyOn(connector.broker, 'getInstrumentSpec').mockReturnValue(spec);
            return runBacktest({connector, replayTo: replayFrom + MINUTE, engineFactory: (cn, {onAlert}) => ({
                riskLimits: risk, drain: () => Promise.resolve(),
                init: async () => alerts.forEach(a => onAlert(Object.assign({time: replayFrom}, a))),
            })});
        }
        const known = {equity: 0.9, getState: () => ({highWater: 1})};

        test('the first halt is kept; a pause and a later halt are not', async () => {
            const {halt} = await runWith([
                {limit: 'daily-loss', action: 'pause entries until tomorrow', measured: '3%', threshold: '3%'},
                {limit: 'kill-switch', action: 'halt (entries refused)', measured: 'set', threshold: 'not set',
                    reason: 'file'},
                {limit: 'drawdown', action: 'halt (entries refused)', measured: '16%', threshold: '15%'},
            ], known);
            expect(halt).toMatchObject({kind: 'other', limit: 'kill-switch', measured: 'set', reason: 'file',
                last_fill_at: null, equity: 0.9, high_water: 1, drawdown_pct: 10});
        });

        test('an equity or a high-water mark the limits do not know is null, and so is the drawdown', async () => {
            const alert = [{limit: 'clock-skew', action: 'halt (entries refused)'}];
            for (const risk of [{equity: NaN, getState: () => ({highWater: 1})},
                {equity: 0.9, getState: () => ({highWater: null})}, {equity: 0.9, getState: () => ({highWater: 0})}]) {
                const {halt} = await runWith(alert, risk);
                expect(halt).toMatchObject({kind: 'clock-check', measured: null, threshold: null, reason: null,
                    drawdown_pct: null});
            }
        });

        test('a pause leaves a null halt, and a halt with no instrument spec has no currency', async () => {
            expect((await runWith([{limit: 'daily-loss', action: 'pause'}], known)).halt).toBeNull();
            expect((await runWith([{limit: 'drawdown', action: 'halt'}], known, null)).halt.currency).toBeNull();
            expect((await runWith([{limit: 'drawdown', action: 'halt'}], null)).halt).toBeNull();
        });
    });

    test('each engine limit maps to one kind of the record', () => {
        expect(haltKind('drawdown')).toBe('drawdown');
        expect(haltKind('daily-loss')).toBe('daily-loss');
        expect(haltKind('clock-skew')).toBe('clock-check');
        for (const limit of ['kill-switch', 'handler-errors', 'stuck-handler', 'failed-closes', 'state-file']) {
            expect(haltKind(limit)).toBe('other');
        }
        for (const limit of ['drawdown', 'daily-loss', 'clock-skew', 'kill-switch']) {
            expect(trials.HALT_KINDS).toContain(haltKind(limit));
        }
    });
});
