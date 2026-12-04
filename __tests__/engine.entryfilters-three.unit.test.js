/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Three entry filters on together: V02's slow-trend gate, V04's funding-decile filter and V13's cost-aware minimum
// risk (docs/variant-min-risk-cost.md). Each can only keep a bracket out of the queue. With all on, a bracket is queued
// only when none blocks it; the reason recorded is the first filter that blocks (slow trend, then funding, then
// minimum risk), and the record carries the facts of all three. TradingLogic.determineTrades and
// StrategyEngine.decideTrades agree.
//
// Bars and funding as in engine.entryfilters-combined.unit.test.js: the HTF read as the daily bar with 90 daily bars
// before T0 (a steady rise or fall), and a year of hourly funding, flat ("cold") or with the last 8 hours high ("hot").
// The setup has one buy bracket. Its risk and cost fractions are read from a run with a tiny N, and the two values of
// N used are half and double their ratio, so one keeps the bracket and the other blocks it.

const f = require('./fixtures/candles');
const {useFixedClock} = require('./fixtures/harness');
const TradingLogic = require('../src/tradinglogic');
const StrategyEngine = require('../src/engine/strategyengine');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const slowtrend = require('../src/engine/slowtrend');
const ff = require('../src/engine/fundingfilter');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const DAY = 24 * 3600 * 1000;
const HOUR = 3600000;
const HTF = 1440;
const ITF = 5;
const LTF = 1;
const INSTRUMENT = 'BTC-PERPETUAL';
const ORDER_TYPES = new FakeDataConnector().getOrderTypes();
const NOW_HOUR = f.NOW - (f.NOW % HOUR);
const COSTS = {minRiskMakerFee: 0.00015, minRiskTakerFee: 0.00035, minRiskSlippageTicks: 2};
const all = (n) => Object.assign({slowTrendGate: 'on', fundingFilter: 'on', minRiskCostMultiple: n}, COSTS);
const MIN_RISK = /is under .* x the round-trip cost/;

function prefix(kind) {
    const bars = [];
    for (let k = 90; k >= 1; k--) {
        const close = kind === 'up' ? 110 - (k - 1) : 110 + (k - 1);
        const open = kind === 'up' ? close - 1 : close + 1;
        bars.push({time: f.T0 - k * DAY, open: open, high: Math.max(open, close), low: Math.min(open, close),
            close: close});
    }
    return bars;
}

function fundingRows(kind) {
    const count = ff.WINDOW_DAYS * 24 + ff.MEASURE_HOURS;
    const rows = [];
    for (let k = 0; k < count; k++) {
        const hot = kind === 'hot' && k >= count - ff.MEASURE_HOURS;
        rows.push({time_ms: NOW_HOUR - (count - 1 - k) * HOUR, interest_1h: hot ? 0.001 : 0.00001, interest_8h: 0});
    }
    return rows;
}
const FUNDING = {hot: fundingRows('hot'), cold: fundingRows('cold')};

const PRICE = f.CURVE_PRICES.low;
const barsFor = (kind) => ({[HTF]: prefix(kind).concat(f.CURVE), [ITF]: f.TREND.strongUp, [LTF]: f.TRADE});

function runLogic(kind, params, rows) {
    const decisions = [];
    const connector = new FakeDataConnector();
    const tl = new TradingLogic(connector, false, {params: params, onDecision: (d) => decisions.push(d),
        fundingRows: rows});
    tl.HTF = HTF;
    tl.ITF = ITF;
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[HTF, INSTRUMENT], [ITF, INSTRUMENT], [LTF, INSTRUMENT]]);
    const bars = barsFor(kind);
    for (const tf of [HTF, ITF, LTF]) {
        tl.barMap.set(tf, f.toBarMap(bars[tf]));
    }
    connector.setPrice(INSTRUMENT, PRICE);
    tl.minOddsEnhancerScore = 0;
    for (const tf of [HTF, ITF, LTF]) {
        tl.assessTimeFrame(tf);
        tl.determineByTimeFrame(tf);
    }
    return {
        queued: [...tl.getQueuedOrders().entries()].map(([uid, bo]) => [uid, bo.direction]),
        blocked: decisions.filter((d) => d.uid === null).map((d) => [d.blockedUid, d.direction, d.blocked]),
        decisions: decisions,
    };
}

function runEngine(kind, params, rows) {
    const bars = barsFor(kind);
    const engine = new StrategyEngine(Object.assign({minOddsEnhancerScore: 0}, params));
    const r = engine.evaluate({
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: bars[HTF], ITF: bars[ITF], LTF: bars[LTF]},
        prices: {HTF: PRICE, ITF: PRICE, LTF: PRICE},
        now: f.NOW,
        orderTypes: ORDER_TYPES,
        fundingRows: rows,
        tickSize: 0.5
    });
    return {
        queued: r.intents.filter((i) => i.accepted).map((i) => [i.uid, i.bracketOrder.direction]),
        blocked: r.intents.filter((i) => i.reason !== null).map((i) => [i.uid, i.bracketOrder.direction, i.reason]),
        intents: r.intents,
    };
}

// The bracket's risk over its cost, from a run where nothing blocks it
const probe = runLogic('up', all(1e-6), FUNDING.cold).decisions[0].minRiskCost;
const RATIO = probe.riskFraction / probe.costFraction;
const N = {keep: RATIO / 2, block: RATIO * 2};

describe('slow-trend gate, funding-decile filter and cost-aware minimum risk all on', () => {
    test('the probe setup is one limit buy that risks more than one round-trip cost', () => {
        expect(probe.entryKind).toBe('limit');
        expect(RATIO).toBeGreaterThan(1);
    });

    test.each([
        // trend, funding, N, expected reason (null: queued)
        ['up', 'cold', 'keep', null],
        ['up', 'cold', 'block', MIN_RISK],
        ['up', 'hot', 'block', ff.REASON],
        ['down', 'cold', 'block', slowtrend.REASON],
        ['down', 'hot', 'keep', slowtrend.REASON],
    ])('%s-trend prefix, %s funding, N to %s: the buy is %p', (kind, funding, n, reason) => {
        const logic = runLogic(kind, all(N[n]), FUNDING[funding]);
        const engine = runEngine(kind, all(N[n]), FUNDING[funding]);
        expect(engine.queued).toEqual(logic.queued);
        expect(engine.blocked).toEqual(logic.blocked);
        expect(logic.decisions).toHaveLength(1);
        const d = logic.decisions[0];
        // The record carries all three filters' facts, whichever blocked
        for (const key of ['slowTrend', 'fundingFilter', 'minRiskCost']) {
            expect(d).toHaveProperty(key);
            expect(engine.intents[0]).toHaveProperty(key);
        }
        expect(d.minRiskCost.multiple).toBe(N[n]);
        expect(engine.intents[0]).not.toHaveProperty('blocked');
        if (reason === null) {
            expect(logic.queued.map(([, side]) => side)).toEqual(['buy']);
            expect(d).toMatchObject({blocked: null, uid: logic.queued[0][0]});
            expect(engine.intents[0]).toMatchObject({accepted: true, reason: null});
        } else {
            expect(logic.queued).toEqual([]);
            expect(logic.blocked).toHaveLength(1);
            expect(logic.blocked[0][2]).toEqual(reason instanceof RegExp ? expect.stringMatching(reason) : reason);
            expect(engine.intents[0]).toMatchObject({accepted: false, reason: logic.blocked[0][2]});
        }
    });
});
