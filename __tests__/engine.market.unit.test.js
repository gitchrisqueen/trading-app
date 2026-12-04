/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Task T25: the instrument and the timeframe presets (src/engine/market.js), and how TradingLogic and the backtest
// runner read them.

const market = require('../src/engine/market');
const {createParams} = require('../src/engine/params');
const TradingLogic = require('../src/tradinglogic');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const {resolveTimeframes: runnerResolve, warmupStart, ENGINE_WARMUP_DAYS, runBacktest} =
    require('../src/backtest/runner');
const {normaliseConfig} = require('../scripts/backtest/run');

const DAY = 24 * 60 * 60 * 1000;

describe('timeframe presets', () => {
    test.each([
        ['daily', {HTF: '1D', ITF: 60, LTF: 15}],
        ['hourly', {HTF: 60, ITF: 15, LTF: 5}],
        ['weekly', {HTF: '1W', ITF: '1D', LTF: 240}],
        ['monthly', {HTF: '1M', ITF: '1W', LTF: '1D'}],
    ])('%s names its higher, intermediate and lower timeframe', (name, expected) => {
        expect(market.resolveTimeframes(createParams({timeframePreset: name}))).toEqual(expected);
    });

    test('the default preset is daily: Daily, 60, 15', () => {
        expect(market.resolveTimeframes(createParams())).toEqual({HTF: '1D', ITF: 60, LTF: 15});
    });

    test('the weekly LTF follows weeklyLtfMinutes, 240 or 60, and nothing else', () => {
        const weekly = (m) => createParams({timeframePreset: 'weekly', weeklyLtfMinutes: m});
        expect(market.resolveTimeframes(weekly(60)).LTF).toBe(60);
        expect(market.resolveTimeframes(weekly(240)).LTF).toBe(240);
        expect(() => market.resolveTimeframes(weekly(120))).toThrow(/weeklyLtfMinutes must be 240 or 60/);
    });

    test('a custom triple is accepted when it is HTF > ITF > LTF', () => {
        const tf = {HTF: 180, ITF: 30, LTF: 5};
        expect(market.resolveTimeframes(createParams({timeframePreset: tf}))).toEqual(tf);
        expect(() => market.resolveTimeframes(createParams({timeframePreset: {HTF: 5, ITF: 30, LTF: 180}})))
            .toThrow(/HTF > ITF > LTF/);
        expect(() => market.resolveTimeframes(createParams({timeframePreset: {HTF: 60, ITF: 'x', LTF: 5}})))
            .toThrow(/minutes or a number followed by/);
        expect(() => market.resolveTimeframes(createParams({timeframePreset: {HTF: 60, ITF: 15}})))
            .toThrow(/Unknown timeframePreset/);
    });

    test('an unknown preset name is refused and the message lists the names', () => {
        expect(() => market.resolveTimeframes(createParams({timeframePreset: 'yearly'})))
            .toThrow(/Unknown timeframePreset "yearly": use daily, hourly, weekly, monthly/);
    });

    test('warm-up windows: daily and hourly keep 93 / 31 / 3 days; weekly and monthly are longer', () => {
        const days = (tf) => market.historyDaysFor(market.resolveTimeframes(createParams({timeframePreset: tf})));
        expect(days('daily')).toEqual({HTF: 93, ITF: 31, LTF: 3});
        expect(days('hourly')).toEqual({HTF: 93, ITF: 31, LTF: 3});
        expect(days('weekly')).toEqual({HTF: 364, ITF: 93, LTF: 31});
        expect(days('monthly')).toEqual({HTF: 730, ITF: 364, LTF: 93});
        expect(market.historyDaysFor({HTF: 180, ITF: 30, LTF: 5})).toEqual({HTF: 93, ITF: 31, LTF: 3});
        expect(market.historyDaysFor({HTF: 180, ITF: 30, LTF: 5}, {HTF: 1, ITF: 2, LTF: 3}))
            .toEqual({HTF: 1, ITF: 2, LTF: 3});
    });

    test('the timeframe length helper reads minutes, hours, days, weeks and months', () => {
        const m = market.timeframeMinutes;
        expect([m(15), m('15'), m('1H'), m('1D'), m('1w'), m('1M')]).toEqual([15, 15, 60, 1440, 10080, 43200]);
        expect([m(0), m('x'), m('1.5D'), m('')].every(Number.isNaN)).toBe(true);
    });
});

describe('support for each preset', () => {
    const tfs = (name) => market.resolveTimeframes(createParams({timeframePreset: name}));

    test('daily and hourly can be supplied, live and in a backtest', () => {
        for (const name of ['daily', 'hourly']) {
            expect(() => market.assertTimeframesSupplied(tfs(name), false)).not.toThrow();
            expect(() => market.assertTimeframesSupplied(tfs(name), true)).not.toThrow();
        }
    });

    test('#155: weekly and monthly are supplied in a backtest; live, monthly is, and weekly with a 60-minute LTF',
        () => {
            expect(() => market.assertTimeframesSupplied(tfs('weekly'), true)).not.toThrow();
            expect(() => market.assertTimeframesSupplied(tfs('monthly'), true)).not.toThrow();
            expect(() => market.assertTimeframesSupplied(tfs('monthly'), false)).not.toThrow();
            // Live, the weekly default LTF of 240 minutes is still refused: Deribit has no 4h (the test.failing below)
            expect(() => market.assertTimeframesSupplied(tfs('weekly'), false))
                .toThrow(/cannot start: LTF: Deribit has no 240 resolution/);
            const weekly60 = market.resolveTimeframes(createParams({timeframePreset: 'weekly', weeklyLtfMinutes: 60}));
            expect(() => market.assertTimeframesSupplied(weekly60, false)).not.toThrow();
        });

    test('#155: above one day only 1W and 1M are supplied, live or in a backtest', () => {
        for (const tf of ['1W', '1w', '1M', ' 1M ']) {
            expect(market.supplyProblem(tf, true)).toBeNull();
            expect(market.supplyProblem(tf, false)).toBeNull();
        }
        for (const tf of ['2W', '3M', '2D', 10080, 43200]) {
            expect(market.supplyProblem(tf, true)).toMatch(/not supplied: above one day only 1W and 1M are built/);
        }
    });

    test('a 240-minute bar is refused live (Deribit has no 4h) but the backtest aggregator can build it', () => {
        expect(market.supplyProblem(240, false)).toMatch(/Deribit has no 240 resolution/);
        expect(market.supplyProblem(240, true)).toBeNull();
        expect(market.supplyProblem('1D', false)).toBeNull();
        expect(market.supplyProblem('nope', true)).toMatch(/not minutes or a number followed by/);
    });

    // The pieces that are missing. Each is a spec rule that cannot be met yet and is listed in docs/testing.md.
    test('weekly preset starts: the aggregator and the Deribit connector supply Weekly bars', () => {
        expect(() => market.assertTimeframesSupplied(tfs('weekly'), true)).not.toThrow();
    });

    test('monthly preset starts: the aggregator and the Deribit connector supply Monthly bars', () => {
        expect(() => market.assertTimeframesSupplied(tfs('monthly'), true)).not.toThrow();
    });

    test.failing('weekly preset with a 240-minute LTF starts live: the connector builds 240-minute bars', () => {
        const tf = {HTF: '1D', ITF: 720, LTF: 240};
        expect(() => market.assertTimeframesSupplied(tf, false)).not.toThrow();
    });
});

describe('assertMarketSetup', () => {
    test('the defaults pass and return the daily timeframes', () => {
        expect(market.assertMarketSetup(createParams(), false)).toEqual({HTF: '1D', ITF: 60, LTF: 15});
    });

    test('an unknown setup, an empty instrument and an unsupported preset are refused', () => {
        expect(() => market.assertMarketSetup(createParams({marketSetup: 'x'}), true)).toThrow(/marketSetup must be/);
        expect(() => market.assertMarketSetup(createParams({instrument: ''}), true)).toThrow(/instrument must be/);
        expect(() => market.assertMarketSetup(createParams({timeframePreset: {HTF: '2W', ITF: '1D', LTF: 60}}), true))
            .toThrow(/not supplied/);
    });

    test('legacy is refused outside a backtest and accepted inside one', () => {
        const legacy = createParams({marketSetup: 'legacy'});
        expect(() => market.assertMarketSetup(legacy, false)).toThrow(/legacy.*backtest/);
        expect(market.assertMarketSetup(legacy, true)).toEqual({HTF: '1D', ITF: 180, LTF: 60});
    });

    test('legacy keeps its own presets: intraday exists, weekly does not', () => {
        expect(market.resolveTimeframes(createParams({marketSetup: 'legacy', timeframePreset: 'intraday'})))
            .toEqual({HTF: 30, ITF: 5, LTF: 1});
        expect(() => market.resolveTimeframes(createParams({marketSetup: 'legacy', timeframePreset: 'weekly'})))
            .toThrow(/Unknown timeframePreset/);
    });

    test('assertInstrumentListed names what the connector lists', () => {
        const listed = new Map([['A', {}], ['B', {}]]);
        expect(() => market.assertInstrumentListed(listed, 'A')).not.toThrow();
        expect(() => market.assertInstrumentListed(listed, 'C')).toThrow(/Instrument C is not listed.*A, B/);
        expect(() => market.assertInstrumentListed(undefined, 'C')).toThrow(/lists none/);
    });
});

describe('TradingLogic wiring', () => {
    const make = (params, options) => new TradingLogic(new FakeDataConnector(), false,
        Object.assign({params: params}, options));

    test.each([
        ['daily', '1D', 60, 15], ['hourly', 60, 15, 5],
    ])('the %s preset sets HTF, ITF and LTF at construction', (name, htf, itf, ltf) => {
        const tl = make({timeframePreset: name});
        expect([tl.HTF, tl.ITF, tl.LTF]).toEqual([htf, itf, ltf]);
    });

    test('the default engine is on BTC-PERPETUAL with Daily, 60, 15', () => {
        const tl = make();
        expect([tl.HTF, tl.ITF, tl.LTF]).toEqual(['1D', 60, 15]);
        expect(tl.params.instrument).toBe('BTC-PERPETUAL');
        expect(tl.params.marketSetup).toBe('spec');
    });

    test('construction refuses weekly with its 240-minute LTF, an unknown preset and legacy outside a backtest', () => {
        expect(() => make({timeframePreset: 'weekly'})).toThrow(/cannot start: LTF: Deribit has no 240 resolution/);
        expect(() => make({timeframePreset: 'monthly'})).not.toThrow();
        expect(() => make({timeframePreset: 'weekly', weeklyLtfMinutes: 60})).not.toThrow();
        expect(() => make({timeframePreset: 'yearly'})).toThrow(/Unknown timeframePreset/);
        expect(() => make({marketSetup: 'legacy'})).toThrow(/legacy.*backtest/);
        expect(() => make({marketSetup: 'legacy'}, {backtest: true})).not.toThrow();
    });

    test('setIncomeLevel follows the presets, legacy included', () => {
        const tl = make();
        const levels = tl.getIncomeLevels();
        tl.setIncomeLevel(levels.daily);
        expect([tl.HTF, tl.ITF, tl.LTF]).toEqual(['1D', 60, 15]);
        tl.setIncomeLevel(levels.hourly);
        expect([tl.HTF, tl.ITF, tl.LTF]).toEqual([60, 15, 5]);
        tl.setIncomeLevel(levels.intraday);
        expect([tl.HTF, tl.ITF, tl.LTF]).toEqual([30, 5, 1]);
        expect(() => tl.setIncomeLevel(levels.weekly)).toThrow(/Weekly|1W/);
        const legacy = make({marketSetup: 'legacy'}, {backtest: true});
        legacy.setIncomeLevel(legacy.getIncomeLevels().daily);
        expect([legacy.HTF, legacy.ITF, legacy.LTF]).toEqual(['1D', 180, 60]);
    });

    test('setIncomeLevel refuses an unknown level and keeps the old one; empty means daily', () => {
        const tl = make();
        tl.setIncomeLevel(tl.getIncomeLevels().hourly);
        expect(() => tl.setIncomeLevel('dayly'))
            .toThrow(/Unknown income level "dayly": use one of Intra-Day, Hourly, /);
        expect(tl.getIncomeLevel()).toBe('Hourly');
        expect([tl.HTF, tl.ITF, tl.LTF]).toEqual([60, 15, 5]);
        for (const level of [undefined, null, '']) {
            tl.setIncomeLevel(level);
            expect([tl.getIncomeLevel(), tl.HTF, tl.ITF, tl.LTF]).toEqual(['Daily', '1D', 60, 15]);
        }
        // A level whose bars cannot be supplied changes nothing
        expect(() => tl.setIncomeLevel(tl.getIncomeLevels().weekly)).toThrow(/Deribit has no 240 resolution/);
        expect(tl.getIncomeLevel()).toBe('Daily');
    });

    test('init refuses a preset set after construction whose bars cannot be supplied', async () => {
        const tl = make();
        tl.HTF = '2W';
        await expect(tl.init()).rejects.toThrow(/cannot start: HTF: 2W bars are not supplied/);
        const other = make();
        other.params.timeframePreset = 'weekly';
        await expect(other.init()).rejects.toThrow(/Deribit has no 240 resolution/);
    });

    test('init refuses legacy outside a backtest even when it was set after construction', async () => {
        const tl = make();
        tl.params.marketSetup = 'legacy';
        await expect(tl.init()).rejects.toThrow(/marketSetup 'legacy'.*backtest/);
    });

    test.each([
        ['daily', {HTF: 93, ITF: 31, LTF: 3}], ['hourly', {HTF: 93, ITF: 31, LTF: 3}],
    ])('getAPIBars loads the %s preset history windows', async (name, days) => {
        const connector = new FakeDataConnector();
        const clock = {now: () => Date.UTC(2024, 5, 1)};
        const tl = new TradingLogic(connector, false, {clock: clock, params: {timeframePreset: name}});
        for (const role of ['HTF', 'ITF', 'LTF']) {
            tl.barMap.set(tl[role], new Map());
            connector.calls.length = 0;
            await tl.getAPIBars(tl[role]);
            const first = connector.callsTo('getBars')[0].args;
            expect(clock.now() - first[1]).toBe(days[role] * DAY);
        }
    });

    test('the windows follow a weekly or monthly set when one is forced in (not startable, but sized)', async () => {
        const connector = new FakeDataConnector();
        const clock = {now: () => Date.UTC(2024, 5, 1)};
        const tl = new TradingLogic(connector, false, {clock: clock});
        tl.HTF = 1440 * 7;
        tl.ITF = 1440;
        tl.LTF = 240;
        tl.barMap.set(tl.HTF, new Map());
        await tl.getAPIBars(tl.HTF);
        expect(clock.now() - connector.callsTo('getBars')[0].args[1]).toBe(364 * DAY);
    });

    test('legacy windows come from historyMinutes (3 months, 31 days, 3 days)', async () => {
        const connector = new FakeDataConnector();
        const clock = {now: () => Date.UTC(2024, 5, 1)};
        const tl = new TradingLogic(connector, false, {clock: clock, backtest: true,
            params: {marketSetup: 'legacy', historyMinutes: {HTF: 2 * 1440, ITF: 1440, LTF: 720, other: 1}}});
        tl.barMap.set(tl.HTF, new Map());
        await tl.getAPIBars(tl.HTF);
        expect(clock.now() - connector.callsTo('getBars')[0].args[1]).toBe(2 * DAY);
    });
});

describe('the backtest uses the same definitions', () => {
    test('the runner presets are the engine presets, not a copy', () => {
        expect(runnerResolve('daily')).toEqual(market.resolveTimeframes(createParams()));
        expect(runnerResolve('hourly')).toEqual({HTF: 60, ITF: 15, LTF: 5});
        expect(runnerResolve('daily', 'legacy')).toEqual({HTF: '1D', ITF: 180, LTF: 60});
        expect(require('../src/backtest/runner').PRESETS).toBe(market.TIMEFRAME_PRESETS);
        expect(ENGINE_WARMUP_DAYS).toBe(market.HISTORY_DAYS_DEFAULT);
    });

    test('#155: the runner accepts weekly and monthly, and refuses what it cannot supply with the reason', () => {
        expect(runnerResolve('weekly')).toEqual({HTF: '1W', ITF: '1D', LTF: 240});
        expect(runnerResolve('monthly')).toEqual({HTF: '1M', ITF: '1W', LTF: '1D'});
        expect(() => runnerResolve({HTF: '2W', ITF: '1D', LTF: 60})).toThrow(/not supplied/);
        expect(() => runnerResolve({HTF: 5, ITF: 15, LTF: 1})).toThrow(/HTF > ITF > LTF/);
        expect(() => runnerResolve('yearly')).toThrow(/Unknown timeframePreset/);
    });

    test('warm-up starts from the preset window', () => {
        const replayFrom = Date.UTC(2024, 5, 1, 12, 0);
        const start = warmupStart(replayFrom, {HTF: 180, ITF: 30, LTF: 5});
        expect(replayFrom - start).toBeGreaterThanOrEqual(93 * DAY);
        expect(replayFrom - start).toBeLessThan(94 * DAY);
    });

    test('the run config carries marketSetup, and the legacy Daily set is 1D / 180 / 60', () => {
        const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
        expect(normaliseConfig(base).marketSetup).toBe('spec');
        expect(normaliseConfig(Object.assign({marketSetup: 'legacy'}, base)).timeframes)
            .toEqual({HTF: '1D', ITF: 180, LTF: 60});
    });

    test('runBacktest without a connector fails at once', async () => {
        await expect(runBacktest()).rejects.toThrow(TypeError);
    });

    test('runBacktest passes the connector instrument and the timeframes to the engine as parameters', async () => {
        let engine;
        const connector = {
            instrument: 'BTC-PERPETUAL', store: {length: 0, time: []}, replayStartIndex: 0, requests: [],
            clock: {now: () => 0}, fatalError: null, deliverOrderUpdates: async () => {},
            broker: {getLedger: () => [], getAccount: () => ({})},
        };
        const result = await runBacktest({connector: connector, timeframes: {HTF: 60, ITF: 15, LTF: 5},
            params: {}, engineFactory: (cn) => {
                engine = {init: async () => {}, drain: async () => {}};
                return engine;
            }});
        expect(result.barsReplayed).toBe(0);
        expect([engine.HTF, engine.ITF, engine.LTF]).toEqual([60, 15, 5]);
    });
});
