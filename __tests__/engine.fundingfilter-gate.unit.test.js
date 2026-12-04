/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The funding-decile filter (variant V04, docs/variant-funding-decile.md) in both decision paths:
// TradingLogic.determineTrades and StrategyEngine.decideTrades must queue the same brackets and block the same ones,
// filter on and filter off, on the characterisation fixtures with hand-built hourly funding rows around NOW.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF} = require('./fixtures/harness');
const TradingLogic = require('../src/tradinglogic');
const StrategyEngine = require('../src/engine/strategyengine');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const ff = require('../src/engine/fundingfilter');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const HOUR = 3600000;
const ORDER_TYPES = new FakeDataConnector().getOrderTypes();
// The decision hour at NOW: the last whole hour
const NOW_HOUR = f.NOW - (f.NOW % HOUR);

/** Hourly funding rows ending at the decision hour: a full window, with the last 8 hours at `last`. */
function fundingRows(kind) {
    const count = kind === 'short' ? 1000 : ff.WINDOW_DAYS * 24 + ff.MEASURE_HOURS;
    const rows = [];
    for (let k = 0; k < count; k++) {
        const t = NOW_HOUR - (count - 1 - k) * HOUR;
        const hot = kind !== 'cold' && k >= count - ff.MEASURE_HOURS;
        rows.push({time_ms: t, interest_1h: hot ? 0.001 : 0.00001, interest_8h: 0});
    }
    return rows;
}
const FUNDING = {hot: fundingRows('hot'), cold: fundingRows('cold'), short: fundingRows('short')};

function runLogic(bars, price, params, fundingRows) {
    const decisions = [];
    const legacy = params.contextRules === 'legacy';
    const {tl} = makeLogic({bars: bars, price: price, logic: Object.assign({backtest: legacy, params: params,
        onDecision: (d) => decisions.push(d)}, fundingRows ? {fundingRows: fundingRows} : {})});
    tl.minOddsEnhancerScore = 0;
    let error = null;
    for (const tf of [HTF, ITF, LTF]) {
        tl.assessTimeFrame(tf);
        try {
            tl.determineByTimeFrame(tf);
        } catch (e) {
            error = e.message;
        }
    }
    return {
        queued: [...tl.getQueuedOrders().entries()].map(([uid, bo]) => [uid, bo.direction]),
        blocked: decisions.filter((d) => d.uid === null).map((d) => [d.blockedUid, d.direction]),
        error: error,
        decisions: decisions,
        tl: tl,
    };
}

function runEngine(bars, price, params, fundingRows) {
    const p = Object.assign({minOddsEnhancerScore: 0}, params);
    const engine = new StrategyEngine(p, {backtest: params.contextRules === 'legacy'});
    let r;
    try {
        r = engine.evaluate(Object.assign({
            timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
            bars: {HTF: bars[HTF], ITF: bars[ITF], LTF: bars[LTF]},
            prices: {HTF: price, ITF: price, LTF: price},
            now: f.NOW,
            orderTypes: ORDER_TYPES
        }, fundingRows ? {fundingRows: fundingRows} : {}));
    } catch (e) {
        return {queued: [], blocked: [], error: e.message, intents: []};
    }
    return {
        queued: r.intents.filter((i) => i.accepted).map((i) => [i.uid, i.bracketOrder.direction]),
        blocked: r.intents.filter((i) => i.reason === ff.REASON).map((i) => [i.uid, i.bracketOrder.direction]),
        error: null,
        intents: r.intents,
    };
}

const HTF_SERIES = {CURVE: f.CURVE, TRADE: f.TRADE};
const ITF_SERIES = {TRADE: f.TRADE, strongUp: f.TREND.strongUp, down: f.TREND.down, sideways: f.TREND.sideways,
    strongDown: f.TREND.strongDown, tooShort: f.TREND.tooShort};
const LTF_SERIES = {TRADE: f.TRADE, DBR: f.DBR, RBD: f.RBD, DBR_FULL_RETEST: f.DBR_FULL_RETEST};
const PRICES = [f.TRADE_PRICE, f.CURVE_PRICES.high, f.CURVE_PRICES.low, f.CURVE_PRICES.aboveSupply, 15];

const cases = [];
for (const h of Object.keys(HTF_SERIES)) {
    for (const i of Object.keys(ITF_SERIES)) {
        for (const l of Object.keys(LTF_SERIES)) {
            for (const price of PRICES) {
                cases.push([h, i, l, price]);
            }
        }
    }
}

const barsFor = (h, i, l) => ({[HTF]: HTF_SERIES[h], [ITF]: ITF_SERIES[i], [LTF]: LTF_SERIES[l]});
const strip = ({queued, blocked, error}) => ({queued, blocked, error});

describe.each(['spec', 'legacy'])('filter parity: StrategyEngine matches TradingLogic (%s rules)', (rules) => {
    const base = rules === 'legacy' ? {contextRules: 'legacy'} : {};
    const on = Object.assign({fundingFilter: 'on'}, base);
    const results = [];

    test.each(cases)('HTF %s, ITF %s, LTF %s, price %p: filter off, and on with hot, cold and short funding',
        (h, i, l, price) => {
            const bars = barsFor(h, i, l);
            const off = runLogic(bars, price, base);
            expect(strip(runEngine(bars, price, base))).toEqual(strip(off));
            // Off, a funding source changes nothing; "off" is the same as absent
            expect(strip(runLogic(bars, price, base, FUNDING.hot))).toEqual(strip(off));
            expect(strip(runLogic(bars, price, Object.assign({fundingFilter: 'off'}, base)))).toEqual(strip(off));
            expect(off.blocked).toEqual([]);
            const r = {off: off};
            for (const kind of ['hot', 'cold', 'short']) {
                const logic = runLogic(bars, price, on, FUNDING[kind]);
                expect(strip(runEngine(bars, price, on, FUNDING[kind]))).toEqual(strip(logic));
                expect(logic.error).toBe(off.error);
                // On queues a subset of what off queues and blocks exactly the rest, all of them buys
                expect(logic.queued.concat(logic.blocked).sort()).toEqual(off.queued.slice().sort());
                expect(logic.blocked.every(([, side]) => side === 'buy')).toBe(true);
                if (kind !== 'hot') {
                    expect(strip(logic)).toEqual(strip(off));
                }
                r[kind] = logic;
            }
            results.push(r);
        });

    test('the cases include a blocked buy and a sell the filter let through in a top decile', () => {
        expect(results).toHaveLength(cases.length);
        if (rules === 'legacy') {
            expect(results.some((r) => r.off.error === 'Trend is not known')).toBe(true);
        }
        expect(results.some((r) => r.hot.blocked.length > 0)).toBe(true);
        expect(results.some((r) => r.hot.queued.some(([, side]) => side === 'sell'))).toBe(true);
    });
});

describe('TradingLogic with the filter on', () => {
    // Low in the curve and an up trend on the ITF: the table says buy the LTF demand
    const PRICE = f.CURVE_PRICES.low;
    const BUY = barsFor('CURVE', 'strongUp', 'TRADE');

    test('a buy in the top decile is not queued; the record says why, once per bracket', () => {
        const r = runLogic(BUY, PRICE, {fundingFilter: 'on'}, FUNDING.hot);
        expect(r.queued).toEqual([]);
        expect(r.decisions).toHaveLength(1);
        const d = r.decisions[0];
        expect(d).toMatchObject({uid: null, direction: 'buy', blocked: ff.REASON, zone: 'demand', role: 'LTF',
            fundingFilter: {hour: NOW_HOUR, n: ff.WINDOW_DAYS * 24, below: ff.WINDOW_DAYS * 24 - 1, topDecile: true,
                reason: null}});
        expect(typeof d.blockedUid).toBe('string');
        // Deciding again reports nothing new and still queues nothing
        r.tl.determineTrades();
        expect(r.decisions).toHaveLength(1);
        expect(r.tl.getQueuedOrders().size).toBe(0);
    });

    test('with cold funding the buy is queued and its record carries the filter facts', () => {
        const r = runLogic(BUY, PRICE, {fundingFilter: 'on'}, FUNDING.cold);
        expect(r.queued.map(([, side]) => side)).toEqual(['buy']);
        expect(r.decisions).toHaveLength(1);
        expect(r.decisions[0]).toMatchObject({uid: r.queued[0][0], blocked: null,
            fundingFilter: {topDecile: false, below: 0}});
    });

    test('too little funding history blocks nothing, and the record says so', () => {
        const r = runLogic(BUY, PRICE, {fundingFilter: 'on'}, FUNDING.short);
        expect(r.queued).toHaveLength(1);
        expect(r.decisions[0].fundingFilter).toMatchObject({n: 1000 - 7, reason: 'too little funding history'});
    });

    test('with the filter off the record has no filter fields', () => {
        const r = runLogic(BUY, PRICE, {}, FUNDING.hot);
        expect(r.queued).toHaveLength(1);
        expect(Object.keys(r.decisions[0])).not.toContain('fundingFilter');
        expect(Object.keys(r.decisions[0])).not.toContain('blocked');
    });

    test('a bracket queued before funding turned hot stays queued: the filter does not cancel', () => {
        const r = runLogic(BUY, PRICE, {}, FUNDING.hot);
        expect(r.tl.getQueuedOrders().size).toBe(1);
        r.tl.params.fundingFilter = 'on';
        r.tl.determineTrades();
        expect(r.tl.getQueuedOrders().size).toBe(1);
        // A bracket already waiting in the queue is not reported as blocked
        expect(r.decisions.map((d) => d.uid === null)).toEqual([false]);
    });

    test('without a decision callback a blocked bracket is still kept out of the queue', () => {
        const {tl} = makeLogic({bars: BUY, price: PRICE, logic: {params: {fundingFilter: 'on'},
            fundingRows: FUNDING.hot}});
        tl.minOddsEnhancerScore = 0;
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('a decision callback that throws is logged and changes nothing', () => {
        const {tl} = makeLogic({bars: BUY, price: PRICE, logic: {params: {fundingFilter: 'on'},
            fundingRows: FUNDING.hot, onDecision: () => {
                throw new Error('callback');
            }}});
        const log = jest.spyOn(tl, 'log');
        tl.minOddsEnhancerScore = 0;
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        expect(tl.getQueuedOrders().size).toBe(0);
        expect(log).toHaveBeenCalledWith('onDecision callback failed', expect.any(Error));
    });

    test('no lookahead: later funding rows and later bars do not change the decision', () => {
        const decide = (bars, rows) => {
            const r = runLogic(bars, PRICE, {fundingFilter: 'on'}, rows);
            return {queued: r.queued, blocked: r.blocked, facts: r.decisions.map((d) => d.fundingFilter)};
        };
        const before = decide(BUY, FUNDING.cold);
        expect(before.queued).toHaveLength(1);
        // Hot funding in the hours after NOW: the hour ending at NOW_HOUR + 1h is not known at NOW
        const later = FUNDING.cold.concat([1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({time_ms: NOW_HOUR + k * HOUR,
            interest_1h: 0.01, interest_8h: 0})));
        // And LTF bars after NOW far above the zone
        const laterBars = Object.assign({}, BUY, {[LTF]: BUY[LTF].concat([1, 2, 3].map((k) => ({
            time: f.NOW + k * 60000, open: 900, high: 950, low: 850, close: 900})))});
        expect(decide(laterBars, later)).toEqual(before);
        // The same hot hours, moved back so they end at NOW_HOUR, do block
        const hotNow = FUNDING.cold.slice(0, -8).concat(FUNDING.cold.slice(-8).map((row) =>
            Object.assign({}, row, {interest_1h: 0.01})));
        expect(decide(BUY, hotNow).blocked).toHaveLength(1);
    });

    test('the constructor and init refuse the filter on with no funding source', async () => {
        const connector = new FakeDataConnector();
        expect(() => new TradingLogic(connector, false, {params: {fundingFilter: 'yes'}, fundingRows: []}))
            .toThrow('fundingFilter must be one of off, on');
        expect(() => new TradingLogic(connector, false, {params: {fundingFilter: 'on'}}))
            .toThrow("fundingFilter 'on' needs funding history");
        expect(() => new TradingLogic(connector, false, {params: {fundingFilter: 'off'}})).not.toThrow();
        const tl = new TradingLogic(connector, false, {});
        tl.params.fundingFilter = 'on';
        await expect(tl.init()).rejects.toThrow("fundingFilter 'on' needs funding history");
        expect(() => tl.entryFilter({direction: 'buy'})).toThrow("fundingFilter 'on' needs funding history");
    });
});

describe('StrategyEngine with the filter on', () => {
    const BUY = barsFor('CURVE', 'strongUp', 'TRADE');

    test('a blocked intent is not accepted, has the reason and carries the filter facts', () => {
        const r = runEngine(BUY, f.CURVE_PRICES.low, {fundingFilter: 'on'}, FUNDING.hot);
        expect(r.intents).toHaveLength(1);
        expect(r.intents[0]).toMatchObject({accepted: false, reason: ff.REASON, entryMode: null,
            fundingFilter: {topDecile: true}});
    });

    test('a bracket another rule rejected keeps that reason and is not checked', () => {
        const r = runEngine(BUY, f.CURVE_PRICES.low, {fundingFilter: 'on', minOddsEnhancerScore: 10}, FUNDING.hot);
        expect(r.intents).toHaveLength(1);
        expect(r.intents[0].reason).toBe('Score was too low');
        expect(r.intents[0]).not.toHaveProperty('fundingFilter');
    });

    test('an unknown value, or the filter on with no funding rows, is refused', () => {
        expect(() => new StrategyEngine({fundingFilter: 'yes'})).toThrow('fundingFilter must be one of off, on');
        const r = runEngine(BUY, f.CURVE_PRICES.low, {fundingFilter: 'on'});
        expect(r.error).toMatch("fundingFilter 'on' needs funding history");
    });
});
