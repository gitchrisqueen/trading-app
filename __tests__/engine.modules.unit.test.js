/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Unit tests for the pure engine modules split out of TradingLogic (task T17), and for the wiring that keeps
// one copy of each parameter and of the order state. The behaviour itself is pinned by the tradinglogic.*
// characterisation suites and the code eval; these tests pin the module boundaries.

const TradingLogic = require('../src/tradinglogic');
const TradeManager = require('../src/engine/trademanager');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const {DEFAULT_PARAMS, createParams} = require('../src/engine/params');
const matrix = require('../src/engine/matrix');
const {resolveTimeframes} = require('../src/engine/market');
const candles = require('../src/engine/candles');
const zones = require('../src/engine/zones');
const freshness = require('../src/engine/freshness');
const curve = require('../src/engine/curve');
const trend = require('../src/engine/trend');
const oddsEnhancers = require('../src/engine/oddsenhancers');
const tradePlan = require('../src/engine/tradeplan');
const sizing = require('../src/engine/sizing');
const ChartHelper = require('../src/charthelper');
const f = require('./fixtures/candles');

describe('params', () => {
    test('the defaults are the values the engine used before the split, except the ones a rule task changed', () => {
        expect(DEFAULT_PARAMS).toMatchObject({
            minRewardRiskRatio: 3, minOddsEnhancerScore: 8, tickValue: 10, minTickSize: 0.5,
            contractMultiple: 10, minRiskMultiplier: 1, minLeverage: 0, legacyMaxLeverage: 100,
            sizingMode: 'spec', riskPct: 0.01, includeCostsInRisk: true, exitSlippageTicks: 2, maxLeverage: 3,
            maxAccountRiskPercent: 0.02, leverageCapFraction: 0.75, maxOddsEnhancerScore: 10,
            initialHtfReward: 1, initialHtfRisk: 11, curveDivisions: 3, pivotCount: 2, freshMaxTouches: 1,
            baseMinSize: 2, excitingBodyFraction: 0.5, bracketReleaseGraceMs: 15000, finishedUidsLimit: 200,
            maxAPIBarInterval: 5000, maxEventQueueLength: 100, maxEventDurationMs: 60000,
            queuedEntryReadyFraction: 1 / 3, missedEntryCancelFraction: 2 / 3, trailStepR: 1,
            marketSetup: 'spec', instrument: 'BTC-PERPETUAL', timeframePreset: 'daily', weeklyLtfMinutes: 240,
            // T21: the scoring switch and its defaults. The old minimum of 7 is kept for the legacy scoring only
            scoringRules: 'spec', scoreMode: 'threshold', strengthBestAtr: 1.5, strengthGoodAtr: 1.0,
            seidenLimitMinScore: 9, seidenConfirmMinScore: 8, legacyMinOddsEnhancerScore: 7
        });
        // T25: the Daily set is Daily / 60 / 15 (the old 1D / 180 / 60 is marketSetup 'legacy')
        expect(resolveTimeframes(DEFAULT_PARAMS)).toEqual({HTF: '1D', ITF: 60, LTF: 15});
        expect(Object.isFrozen(DEFAULT_PARAMS)).toBe(true);
    });

    test('createParams returns a fresh mutable copy with overrides on top', () => {
        const a = createParams({tickValue: 5});
        const b = createParams();
        a.minTickSize = 1;
        expect([a.tickValue, a.minTickSize, b.tickValue, b.minTickSize]).toEqual([5, 1, 10, 0.5]);
    });

    test('TradingLogic fields and tl.params are one copy', () => {
        const tl = new TradingLogic(new FakeDataConnector(), false);
        for (const name of TradingLogic.PARAM_FIELDS) {
            expect(tl[name]).toBe(DEFAULT_PARAMS[name]);
        }
        tl.minTickSize = 2;
        expect(tl.params.minTickSize).toBe(2);
        tl.params.minRewardRiskRatio = 4;
        expect(tl.minRewardRiskRatio).toBe(4);
        expect(tl.tradeManager.params).toBe(tl.params);
    });

    test('options.params overrides a default; the event-queue options still win', () => {
        const tl = new TradingLogic(new FakeDataConnector(), false,
            {params: {minOddsEnhancerScore: 5, maxEventQueueLength: 7}, maxEventQueueLength: 9});
        expect([tl.minOddsEnhancerScore, tl.maxEventQueueLength, tl.maxEventDurationMs]).toEqual([5, 9, 60000]);
    });
});

describe('TradeManager state through TradingLogic', () => {
    test('every order-state field reads and writes the TradeManager', () => {
        const tl = new TradingLogic(new FakeDataConnector(), false);
        expect(tl.tradeManager).toBeInstanceOf(TradeManager);
        for (const name of TradeManager.STATE_FIELDS) {
            expect(tl[name]).toBe(tl.tradeManager[name]);
        }
        const bracket = {uid: 'u', state: 'armed'};
        tl.activeBracket = bracket;
        expect(tl.tradeManager.activeBracket).toBe(bracket);
        expect([tl._bracketSeq, tl._ordersKnown, tl.activeBracket]).toEqual([0, true, bracket]);
    });

    test('the connector is one object: replacing tl._DataConnector moves the order side too', async () => {
        const first = new FakeDataConnector();
        const tl = new TradingLogic(first, false);
        expect(tl.tradeManager.broker).toBe(first);
        const second = new FakeDataConnector();
        tl._DataConnector = second;
        tl.insturmentTimeframeMap = new Map(); // set by init() in the live engine
        expect(tl.tradeManager.broker).toBe(second);
        await tl.getOpenOrdersAsBracketOrdersMap();
        expect(second.callsTo('getOpenOrders')).toHaveLength(1);
        expect(first.callsTo('getOpenOrders')).toHaveLength(0);
    });

    const DELEGATED =Object.getOwnPropertyNames(TradeManager.prototype)
        .filter((n) => !['constructor', 'log', 'params'].includes(n));

    test.each(DELEGATED)('TradingLogic.%s forwards its arguments and result to the TradeManager', (name) => {
        const tl = new TradingLogic(new FakeDataConnector(), false);
        const result = {from: name};
        const spy = jest.spyOn(tl.tradeManager, name).mockReturnValue(result);
        const args = ['a', 'b', 'c', 'd', 'e'].slice(0, TradingLogic.prototype[name].length);
        expect(tl[name](...args)).toBe(result);
        expect(spy).toHaveBeenCalledTimes(1);
        // A delegate passes each argument through; a missing default is filled the same way on both sides
        expect(spy.mock.calls[0].slice(0, args.length)).toEqual(args);
    });

    test('the TradeManager logs through its host', () => {
        const tl = new TradingLogic(new FakeDataConnector(), false);
        const log = jest.spyOn(tl, 'log').mockImplementation(() => {});
        tl.tradeManager.log('hello', 1);
        expect(log).toHaveBeenCalledWith('hello', 1);
    });
});

describe('matrix', () => {
    test('every curve and known trend has a cell; anything else trades nothing', () => {
        for (const c of ['HIGH', 'EQUAL', 'LOW']) {
            for (const t of ['UP', 'STRONGUP', 'SIDEWAYS', 'DOWN', 'STRONGDOWN']) {
                expect(matrix.lookup(c, t).length).toBeGreaterThan(0);
            }
        }
        expect(matrix.lookup('UNKOWN', 'UP')).toEqual([]);
        expect(matrix.lookup('HIGH', 'UNKOWN')).toEqual([]);
        expect(matrix.lookup('toString', 'UP')).toEqual([]);
    });

    test('the spec table reads the LTF zone in every cell, including High+Up and Low+Down', () => {
        expect(matrix.lookup('HIGH', 'UP')).toEqual([{zone: 'supply', timeframe: 'LTF'}]);
        expect(matrix.lookup('LOW', 'STRONGDOWN')).toEqual([{zone: 'demand', timeframe: 'LTF'}]);
        expect(matrix.lookup('EQUAL', 'SIDEWAYS')).toEqual([{zone: 'demand', timeframe: 'LTF'},
            {zone: 'supply', timeframe: 'LTF'}]);
    });

    test('the legacy table pins the two ITF cells the spec table fixed', () => {
        expect(matrix.lookupLegacy('HIGH', 'UP')).toEqual([{zone: 'supply', timeframe: 'ITF'}]);
        expect(matrix.lookupLegacy('LOW', 'STRONGDOWN')).toEqual([{zone: 'demand', timeframe: 'ITF'}]);
        expect(matrix.lookupLegacy('UNKOWN', 'UP')).toEqual([]);
    });
});

describe('candles and zones', () => {
    test('ChartHelper gives the same answers as the engine modules', () => {
        const ch = new ChartHelper();
        const base = f.DBR_BASE;
        expect(ch.getMinBaseBody(base)).toBe(candles.getMinBaseBody(base));
        expect(ch.getZoneProperties(base, 105)).toEqual(zones.getZoneProperties(base, 105));
        expect(ch.discoverBasesFromBars(f.toBarMap(f.DBR))).toEqual(zones.discoverBasesFromBars(f.toBarMap(f.DBR)));
        expect(ch.isBoringBar(f.DBR[2])).toBe(candles.isBoringBar(f.DBR[2]));
    });

    test('the exciting-bar fraction is a parameter', () => {
        const bar = {open: 0, close: 6, high: 10, low: 0};
        expect([candles.isExcitingBar(bar), candles.isExcitingBar(bar, 0.7)]).toEqual([true, false]);
        expect([candles.isBoringBar(bar), candles.isBoringBar(bar, 0.7)]).toEqual([false, true]);
    });

    test('getLatestZone and getOpposingZoneFrom return false on an empty map', () => {
        expect(zones.getLatestZone(new Map())).toBe(false);
        expect(zones.getOpposingZoneFrom(new Map(), 0)).toBe(false);
        expect(zones.getNewestBaseTime(new Map([[9, []], [10, []]]))).toBe(10);
    });
});

describe('freshness, curve and trend', () => {
    test('legacyIsFresh allows up to maxTouches', () => {
        expect([freshness.legacyIsFresh(1), freshness.legacyIsFresh(2), freshness.legacyIsFresh(2, 2)])
            .toEqual([true, false, true]);
    });

    test('a missing zone gives Unknown and keeps the HTF reward and risk (legacy: Equal)', () => {
        expect(curve.placeOnCurve(false, f.DBR_BASE, 100)).toEqual(
            {placement: 'UNKOWN', htfReward: undefined, htfRisk: undefined});
        expect(curve.placeOnCurveLegacy(false, f.DBR_BASE, 100)).toEqual(
            {placement: 'EQUAL', htfReward: undefined, htfRisk: undefined});
    });

    test('too few pivots: spec names the trend Unknown, legacy gives no trend', () => {
        expect(trend.determineTrendSpec(f.TREND.tooShort).trend).toBe('UNKOWN');
        expect(trend.determineTrendLegacy(f.TREND.tooShort, 2).trend).toBeNull();
        expect(trend.getPivotSize(15, 5)).toBe(2);
    });
});

describe('odds enhancers, trade plan and sizing', () => {
    test('scores at each threshold', () => {
        expect([0, 1, 2, 3].map((n) => oddsEnhancers.scoreFreshness(n))).toEqual([3, 3, 1.5, 0]);
        expect([3, 4, 6, 7].map((n) => oddsEnhancers.scoreTime(n))).toEqual([2, 1, 1, 0]);
        // The legacy profit zone and strength (T21 keeps them as legacy* functions)
        expect([[3, 1], [2, 1], [1, 1]].map(([r, k]) => oddsEnhancers.legacyScoreProfitZone(r, k)))
            .toEqual([3, 1.5, 0]);
        expect(oddsEnhancers.legacyScoreStrength(false)).toBe(0);
        expect(oddsEnhancers.getTotalScore({a: 1, b: 2.5})).toBe(3.5);
    });

    test('trade plan helpers', () => {
        const blank = tradePlan.getBracketOrderBlank({buylimit: 'bl', selllimit: 'sl', buystopmarket: 'bs',
            sellstopmarket: 'ss'}, 10);
        const bo = tradePlan.createCompleteBracketOrder(blank.BUY, 90, 100, 125, {}, 'pending');
        expect([tradePlan.getBORisk(bo), tradePlan.getBOReward(bo), tradePlan.getBORRratio(bo)]).toEqual([10, 25, 2.5]);
        expect(tradePlan.getBOUID(bo, 2000, 1000)).toBe('S:90|E:100|T:125|2|1');
        expect(tradePlan.getBracketOrderLabelAsArray('S:90|E:100|T:125|2|1|stop')).toMatchObject(
            {stopPrice: '90', entryPrice: '100', targetPrice: '125', targetZoneTimeStampMilli: 2000,
                orderType: 'stop'});
    });

    test('sizing helpers', () => {
        expect(sizing.getRiskInTicks(10, 0.5, 10)).toBe(0.05);
        expect(sizing.getTradeSize(0.05, 100, 10, 10)).toBe(200);
        expect(sizing.getTradeSize(0, 100, 10, 10)).toBe(10);
        expect(sizing.getMaxAccountRiskUSD(-5, 0.02)).toBe(0);
        expect(sizing.getAccountTotalUSD(2, NaN)).toBe(0);
        expect(sizing.getLeverage({leverage: 50}, 1, 100)).toBe(1);
        expect(sizing.getLeverage({}, 0, 100)).toBe(1);
        expect(sizing.getRiskMultiplier(7, 1).riskMultiplier).toBe(1);
    });
});
