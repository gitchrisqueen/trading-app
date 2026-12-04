/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Two entry filters on together: V02's slow-trend gate (docs/variant-slow-trend.md) and V04's funding-decile filter
// (docs/variant-funding-decile.md). Each can only keep a bracket out of the queue. With both on, a bracket is queued
// only when neither blocks it; the reason recorded is the first filter that blocks (slow trend, then funding), and
// the record carries the facts of both. TradingLogic.determineTrades and StrategyEngine.decideTrades agree.
//
// Bars: the characterisation fixtures with the HTF read as the daily bar and 90 daily bars before T0 (a steady rise
// or fall), as in engine.slowtrend-gate.unit.test.js. Funding: hourly rows ending at the decision hour, a full year,
// flat ("cold") or with the last 8 hours high ("hot"), as in engine.fundingfilter-gate.unit.test.js.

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
const BOTH = Object.freeze({slowTrendGate: 'on', fundingFilter: 'on'});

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

// Low in the curve and an up trend on the ITF: the decision table says buy the LTF demand
const PRICE = f.CURVE_PRICES.low;
const barsFor = (kind) => ({[HTF]: prefix(kind).concat(f.CURVE), [ITF]: f.TREND.strongUp, [LTF]: f.TRADE});

function runLogic(kind, params, rows) {
    const decisions = [];
    const connector = new FakeDataConnector();
    const tl = new TradingLogic(connector, false, Object.assign({params: params, onDecision: (d) => decisions.push(d)},
        rows ? {fundingRows: rows} : {}));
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
    const r = engine.evaluate(Object.assign({
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: bars[HTF], ITF: bars[ITF], LTF: bars[LTF]},
        prices: {HTF: PRICE, ITF: PRICE, LTF: PRICE},
        now: f.NOW,
        orderTypes: ORDER_TYPES
    }, rows ? {fundingRows: rows} : {}));
    return {
        queued: r.intents.filter((i) => i.accepted).map((i) => [i.uid, i.bracketOrder.direction]),
        blocked: r.intents.filter((i) => i.reason === slowtrend.REASON || i.reason === ff.REASON)
            .map((i) => [i.uid, i.bracketOrder.direction, i.reason]),
        intents: r.intents,
    };
}

describe('slow-trend gate and funding-decile filter both on', () => {
    test.each([
        // trend, funding, expected reason (null: queued)
        ['up', 'cold', null],
        ['up', 'hot', ff.REASON],
        ['down', 'cold', slowtrend.REASON],
        ['down', 'hot', slowtrend.REASON],
    ])('%s-trend prefix, %s funding: the buy is %p', (kind, funding, reason) => {
        const logic = runLogic(kind, BOTH, FUNDING[funding]);
        const engine = runEngine(kind, BOTH, FUNDING[funding]);
        expect(engine.queued).toEqual(logic.queued);
        expect(engine.blocked).toEqual(logic.blocked);
        expect(logic.decisions).toHaveLength(1);
        const d = logic.decisions[0];
        // The record carries both filters' facts, whichever blocked
        expect(d).toHaveProperty('slowTrend');
        expect(d).toHaveProperty('fundingFilter');
        expect(d.slowTrend.direction).toBe(kind === 'up' ? 1 : -1);
        expect(d.fundingFilter.topDecile).toBe(funding === 'hot');
        expect(engine.intents).toHaveLength(1);
        expect(engine.intents[0]).toHaveProperty('slowTrend');
        expect(engine.intents[0]).toHaveProperty('fundingFilter');
        expect(engine.intents[0]).not.toHaveProperty('blocked');
        if (reason === null) {
            expect(logic.queued.map(([, side]) => side)).toEqual(['buy']);
            expect(d).toMatchObject({blocked: null, uid: logic.queued[0][0]});
            expect(engine.intents[0]).toMatchObject({accepted: true, reason: null});
        } else {
            expect(logic.queued).toEqual([]);
            expect(logic.blocked).toEqual([[d.blockedUid, 'buy', reason]]);
            expect(engine.intents[0]).toMatchObject({accepted: false, reason: reason});
        }
    });

    test('each filter alone gives its own result; together they block the union', () => {
        const queuedWith = (kind, params, funding) => runLogic(kind, params, FUNDING[funding]).queued.length;
        // Slow trend alone: blocks in a downtrend whatever the funding
        expect(queuedWith('down', {slowTrendGate: 'on'}, 'hot')).toBe(0);
        expect(queuedWith('up', {slowTrendGate: 'on'}, 'hot')).toBe(1);
        // Funding alone: blocks in the top decile whatever the trend
        expect(queuedWith('down', {fundingFilter: 'on'}, 'cold')).toBe(1);
        expect(queuedWith('down', {fundingFilter: 'on'}, 'hot')).toBe(0);
        // Both: queued only when neither blocks
        expect(queuedWith('up', BOTH, 'cold')).toBe(1);
        expect(queuedWith('up', BOTH, 'hot') + queuedWith('down', BOTH, 'cold') + queuedWith('down', BOTH, 'hot'))
            .toBe(0);
    });

    test('with only one filter on, the record carries only that filter\'s facts', () => {
        const slow = runLogic('up', {slowTrendGate: 'on'}, FUNDING.hot).decisions[0];
        expect(slow).toHaveProperty('slowTrend');
        expect(slow).not.toHaveProperty('fundingFilter');
        const fund = runLogic('up', {fundingFilter: 'on'}, FUNDING.cold).decisions[0];
        expect(fund).toHaveProperty('fundingFilter');
        expect(fund).not.toHaveProperty('slowTrend');
    });
});
