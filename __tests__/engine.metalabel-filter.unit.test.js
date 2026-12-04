/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The meta-label filter wired as an entry filter (variant V07b, issue #102, docs/variant-meta-label.md): the
// default-off rule (config hash and param hash as on master), the run-config checks, the refusals outside a
// backtest, the filter's take and skip in TradingLogic.determineTrades, and a replay with the filter on whose ledger
// and order calls equal the filter off while the model reads only the trades closed before each decision.

const f = require('./fixtures/candles');
const {useFixedClock} = require('./fixtures/harness');
const TradingLogic = require('../src/tradinglogic');
const StrategyEngine = require('../src/engine/strategyengine');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest, hashJson, closedTradesSource} = require('../src/backtest/runner');
const {buildTradeLog} = require('../src/backtest/tradelog');
const {normaliseConfig, engineParams, resolveCosts} = require('../scripts/backtest/run');
const {createParams} = require('../src/engine/params');
const {syntheticReplay} = require('./fixtures/replay-synthetic');
const metaLabel = require('../src/engine/metalabel');

const DAY = 24 * 3600 * 1000;
const HTF = 1440;
const ITF = 5;
const LTF = 1;
const INSTRUMENT = 'BTC-PERPETUAL';

describe('run config: default off', () => {
    const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
    const ETH = {name: 'ETH-PERPETUAL', kind: 'future', inverse: true, tickSize: 0.05, contractSize: 1,
        baseCurrency: 'ETH', quoteCurrency: 'USD', settlementCurrency: 'ETH', makerFee: 0.00015, takerFee: 0.00035};
    const eth = Object.assign({instrument: 'ETH-PERPETUAL', instrumentSpec: ETH, startingEquity: 10,
        broker: {slippageTicks: 3, takerFee: 0.0005}}, base);
    const paramHash = (c) => hashJson({instrument: c.instrument, venue: c.venue, timeframes: c.timeframes,
        params: createParams(engineParams(c)), costs: resolveCosts(c)});
    // Recorded on origin/master 5c097c7, without this change: the same formula as trialInput's paramHash
    const MASTER = [
        {raw: base, config: '4474fec3ea9d9d74aa456a3942e32994e1c4ed79e80551551ce5ebcc2be1abe2',
            param: '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558'},
        {raw: eth, config: '607dd2040424c41202411a6ab833ad23e536fda6dab1ab99d2022711b5fc5f9d',
            param: '38e051d01f03e4e87b88787ef432db015dafc89f8a66400b4d4200fa603fb4c5'},
    ];

    test.each(MASTER.map((m, i) => [i === 0 ? 'BTC venue' : 'ETH spec', m]))(
        '%s: absent or off hashes as on master', (_, m) => {
            for (const raw of [m.raw, Object.assign({metaLabel: 'off'}, m.raw)]) {
                const c = normaliseConfig(raw);
                expect(c).not.toHaveProperty('metaLabel');
                expect(engineParams(c)).not.toHaveProperty('metaLabel');
                expect(hashJson(c)).toBe(m.config);
                expect(paramHash(c)).toBe(m.param);
            }
        });

    test('on: the key is in the config and the engine parameters, both hashes change', () => {
        const c = normaliseConfig(Object.assign({metaLabel: 'on'}, base));
        expect(c.metaLabel).toBe('on');
        expect(engineParams(c).metaLabel).toBe('on');
        expect(hashJson(c)).not.toBe(MASTER[0].config);
        expect(paramHash(c)).not.toBe(MASTER[0].param);
    });

    test('a value other than off or on, and on with break_retest, are refused', () => {
        expect(() => normaliseConfig(Object.assign({metaLabel: 'yes'}, base)))
            .toThrow('Config metaLabel must be one of off, on');
        expect(() => normaliseConfig(Object.assign({metaLabel: 'on', zoneTradeMode: 'break_retest'}, base)))
            .toThrow("Config metaLabel 'on' filters the reversal trades only");
    });
});

describe('the engines refuse the filter outside a backtest', () => {
    const NEEDS = "metaLabel 'on' needs the closed trades and zone features of a backtest";
    const make = (options) => new TradingLogic(new FakeDataConnector(), false,
        Object.assign({params: {metaLabel: 'on'}}, options));

    test('TradingLogic without the trade source, the decision callback or the backtest flag', () => {
        const all = {backtest: true, onDecision: () => {}, metaLabelTrades: () => []};
        expect(() => make(all)).not.toThrow();
        for (const key of Object.keys(all)) {
            const options = Object.assign({}, all);
            delete options[key];
            expect(() => make(options)).toThrow(NEEDS);
        }
        expect(() => new TradingLogic(new FakeDataConnector(), false, {params: {metaLabel: 'maybe'}}))
            .toThrow('metaLabel must be one of off, on');
    });

    test('TradingLogic turned on after construction refuses at init', async () => {
        const tl = new TradingLogic(new FakeDataConnector(), false, {backtest: true});
        tl.params.metaLabel = 'on';
        await expect(tl.init()).rejects.toThrow(NEEDS);
    });

    test('StrategyEngine refuses it in the constructor and per call', () => {
        expect(() => new StrategyEngine({metaLabel: 'on'}, {backtest: true})).toThrow(NEEDS);
        expect(() => new StrategyEngine().evaluate({params: {metaLabel: 'on'}})).toThrow(NEEDS);
    });
});

describe('TradingLogic.determineTrades with the filter on', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    // A 90-day rise before the curve fixture, as in engine.entryfilters-three: the setup is one limit buy
    function prefix() {
        const bars = [];
        for (let k = 90; k >= 1; k--) {
            const close = 110 - (k - 1);
            bars.push({time: f.T0 - k * DAY, open: close - 1, high: close, low: close - 1, close: close});
        }
        return bars;
    }

    function runLogic(params, trades) {
        const decisions = [];
        const connector = new FakeDataConnector();
        const tl = new TradingLogic(connector, false, Object.assign({params: params, backtest: true,
            onDecision: (d) => decisions.push(d)}, trades ? {metaLabelTrades: () => trades} : {}));
        tl.HTF = HTF;
        tl.ITF = ITF;
        tl.LTF = LTF;
        tl.insturmentTimeframeMap = new Map([[HTF, INSTRUMENT], [ITF, INSTRUMENT], [LTF, INSTRUMENT]]);
        const bars = {[HTF]: prefix().concat(f.CURVE), [ITF]: f.TREND.strongUp, [LTF]: f.TRADE};
        for (const tf of [HTF, ITF, LTF]) {
            tl.barMap.set(tf, f.toBarMap(bars[tf]));
        }
        connector.setPrice(INSTRUMENT, f.CURVE_PRICES.low);
        tl.minOddsEnhancerScore = 0;
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        return {queued: [...tl.getQueuedOrders().keys()], decisions: decisions};
    }

    // Earlier closed trades, all with the same features (so the model is the intercept: the share of wins), `wins`
    // of +1R and `losses` of -1R (break-even 0.5). One trade closes after the decision and is never read.
    const closed = (wins, losses, features) => Array.from({length: wins + losses}, (_, i) => ({
        exitTime: f.NOW - (i + 1) * 60000, r: i < wins ? 1 : -1, features: features}))
        .concat([{exitTime: f.NOW + 60000, r: 1, features: features}]);

    const off = runLogic({}, null);

    test('off: one buy is queued and its record has no metaLabel facts', () => {
        expect(off.queued).toHaveLength(1);
        expect(off.decisions).toHaveLength(1);
        expect(off.decisions[0]).not.toHaveProperty('metaLabel');
        expect(off.decisions[0].zoneFeatures).not.toBeNull();
    });

    test('on, too few closed trades: the buy is queued as when off, untrained', () => {
        const on = runLogic({metaLabel: 'on'}, closed(69, 200, off.decisions[0].zoneFeatures));
        expect(on.queued).toEqual(off.queued);
        expect(on.decisions[0].metaLabel).toEqual({trained: false, trainingTrades: 269, wins: 69, minClass: 70,
            probability: null, breakEven: null});
    });

    test('on, trained, chance 0.25 under the break-even 0.5: the buy is skipped and reported once', () => {
        const on = runLogic({metaLabel: 'on'}, closed(70, 210, off.decisions[0].zoneFeatures));
        expect(on.queued).toEqual([]);
        expect(on.decisions).toHaveLength(1);
        const d = on.decisions[0];
        expect(d).toMatchObject({uid: null, blockedUid: off.queued[0]});
        expect(d.blocked).toBe('Meta-label chance of a win 0.2500 is under the break-even 0.5000');
        expect(d.metaLabel).toMatchObject({trained: true, trainingTrades: 280, wins: 70, breakEven: 0.5});
        expect(d.metaLabel.probability).toBeCloseTo(0.25, 12);
    });

    test('on, trained, chance 0.75: the buy is queued with the facts', () => {
        const on = runLogic({metaLabel: 'on'}, closed(210, 70, off.decisions[0].zoneFeatures));
        expect(on.queued).toEqual(off.queued);
        expect(on.decisions[0].metaLabel.probability).toBeCloseTo(0.75, 12);
        expect(on.decisions[0].blocked).toBeNull();
    });
});

describe('a replay with the filter on (runBacktest and the trade source)', () => {
    // The synthetic replay of backtest.replay-equivalence, risk limits widened so none trips
    const WIDE_LIMITS = {maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100};
    const results = {};

    beforeAll(async () => {
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        try {
            for (const mode of ['off', 'on']) {
                const s = syntheticReplay();
                const connector = new HistoricalDataConnector({instrument: s.instrument,
                    timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
                    store: s.store});
                const params = Object.assign({}, WIDE_LIMITS, mode === 'on' ? {metaLabel: 'on'} : {});
                const result = await runBacktest({connector: connector, timeframes: s.timeframes, params: params});
                results[mode] = {result: result, spec: connector.broker.getInstrumentSpec(s.instrument)};
            }
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
    }, 240000);

    test('untrained, the filter takes every trade: ledger, order calls and decisions equal the filter off', () => {
        const {off, on} = {off: results.off.result, on: results.on.result};
        expect(on.ledgerHash).toBe(off.ledgerHash);
        expect(hashJson(on.requests)).toBe(hashJson(off.requests));
        // A kept bracket's record gains the filter's facts and `blocked: null`, as with every entry filter
        const strip = (d) => {
            const c = Object.assign({}, d);
            delete c.metaLabel;
            delete c.blocked;
            return c;
        };
        expect(on.decisions.map(strip)).toEqual(off.decisions);
        expect(on.decisions.every((d) => d.blocked === null && d.metaLabel.trained === false)).toBe(true);
    });

    test('no lookahead: each decision read exactly the trades that had closed before it', () => {
        const {result, spec} = results.on;
        const trades = buildTradeLog({ledger: result.ledger, requests: result.requests,
            decisions: result.decisions, spec: spec}).trades;
        expect(trades.filter((t) => !t.open_at_end).length).toBeGreaterThan(0);
        let reachedSome = false;
        for (const d of result.decisions) {
            const before = trades.filter((t) => !t.open_at_end && t.exit_ms < d.time && t.zf_fvg_present !== null &&
                Number.isFinite(t.r_multiple));
            expect(d.metaLabel.trainingTrades).toBe(before.length);
            expect(d.metaLabel.wins).toBe(before.filter((t) => t.r_multiple > 0).length);
            reachedSome = reachedSome || before.length > 0;
        }
        expect(reachedSome).toBe(true);
    });

    test('the source rebuilds only when the ledger grows; a decision without zone features gives features null', () => {
        const {result, spec} = results.on;
        let ledger = result.ledger.slice(0, 0);
        const connector = {instrument: spec.name, requests: result.requests,
            broker: {getLedger: () => ledger, getInstrumentSpec: () => spec}};
        const source = closedTradesSource(connector, result.decisions.map((d) => Object.assign({}, d,
            {zoneFeatures: null})));
        expect(source()).toEqual([]);
        ledger = result.ledger;
        const trades = source();
        expect(trades.length).toBeGreaterThan(0);
        expect(trades.every((t) => t.features === null && Number.isFinite(t.exitTime))).toBe(true);
        expect(source()).toBe(trades);
    });

    test('the run never trains: the closed trades are far under the minimum class size', () => {
        const last = results.on.result.decisions[results.on.result.decisions.length - 1];
        expect(last.metaLabel.trainingTrades).toBeLessThan(metaLabel.MIN_CLASS);
    });
});
