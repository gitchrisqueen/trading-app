/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// StrategyEngine.evaluate (task T17) must give the answers TradingLogic gives on the same inputs: the curve,
// the trend, the HTF reward and risk, the zones of each timeframe and the orders TradingLogic queues. Each case
// runs TradingLogic the way init does (HTF, ITF, LTF: assess, then decide) and compares.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF} = require('./fixtures/harness');
const StrategyEngine = require('../src/engine/strategyengine');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const ORDER_TYPES = new FakeDataConnector().getOrderTypes();

function zoneKeys(zoneMaps) {
    const out = {};
    for (const type of ['supply', 'demand', 'freshsupply', 'freshdemand']) {
        out[type] = [...zoneMaps[type].keys()];
    }
    return out;
}

function keyOf(table, value) {
    return Object.keys(table).find((k) => table[k] === value);
}

/** Run TradingLogic like init does; returns what it decided, or the error the LTF decision threw. */
function runLogic(bars, price, minScore, detection = 'spec') {
    const {tl} = makeLogic({bars: bars, price: price, params: {zoneDetection: detection}});
    if (minScore !== undefined) {
        tl.minOddsEnhancerScore = minScore;
    }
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
        curve: keyOf(tl.curvePlacements, tl.curve),
        trend: keyOf(tl.trends, tl.trend),
        htfReward: tl.htfReward,
        htfRisk: tl.htfRisk,
        zones: {HTF: zoneKeys(tl.zoneMap.get(HTF)), ITF: zoneKeys(tl.zoneMap.get(ITF)),
            LTF: zoneKeys(tl.zoneMap.get(LTF))},
        queued: [...tl.getQueuedOrders().entries()].map(([uid, bo]) => [uid, bo.direction]),
        error: error
    };
}

function runEngine(bars, price, minScore, detection = 'spec') {
    const engine = new StrategyEngine(Object.assign({zoneDetection: detection},
        minScore !== undefined ? {minOddsEnhancerScore: minScore} : {}));
    const snapshot = {
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: bars[HTF], ITF: bars[ITF], LTF: bars[LTF]},
        prices: {HTF: price, ITF: price, LTF: price},
        now: f.NOW,
        orderTypes: ORDER_TYPES
    };
    let r;
    try {
        r = engine.evaluate(snapshot);
    } catch (e) {
        return {error: e.message};
    }
    return {
        curve: r.curve,
        trend: r.trend,
        htfReward: r.htfReward,
        htfRisk: r.htfRisk,
        zones: {HTF: zoneKeys(r.zones.HTF), ITF: zoneKeys(r.zones.ITF), LTF: zoneKeys(r.zones.LTF)},
        queued: r.intents.filter((i) => i.accepted).map((i) => [i.uid, i.bracketOrder.direction]),
        error: null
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
                for (const minScore of [undefined, 0]) {
                    // T19: both zone detections, the spec one (default) and the legacy one kept for backtests
                    for (const detection of ['spec', 'legacy']) {
                        cases.push([h, i, l, price, minScore, detection]);
                    }
                }
            }
        }
    }
}

describe('StrategyEngine.evaluate matches TradingLogic', () => {
    test.each(cases)('HTF %s, ITF %s, LTF %s, price %p, min score %p, %s detection',
        (h, i, l, price, minScore, detection) => {
        const bars = {[HTF]: HTF_SERIES[h], [ITF]: ITF_SERIES[i], [LTF]: LTF_SERIES[l]};
        const logic = runLogic(bars, price, minScore, detection);
        const engine = runEngine(bars, price, minScore, detection);
        if (logic.error) {
            // TradingLogic throws from the LTF decision after the HTF and ITF are set; the engine throws too
            expect(engine).toEqual({error: logic.error});
        } else {
            expect(engine).toEqual(logic);
        }
    });

    test('the cases include queued orders, rejected orders and the unknown-trend error', () => {
        for (const detection of ['spec', 'legacy']) {
            const results = cases.filter((c) => c[5] === detection).map(([h, i, l, price, minScore]) =>
                runLogic({[HTF]: HTF_SERIES[h], [ITF]: ITF_SERIES[i], [LTF]: LTF_SERIES[l]}, price, minScore,
                    detection));
            expect(results.some((r) => r.queued.length > 0)).toBe(true);
            expect(results.some((r) => !r.error && r.queued.length === 0)).toBe(true);
            expect(results.some((r) => r.error === 'Trend is not known')).toBe(true);
        }
    });

    test('previous bases are merged with the new ones, as updateBaseMap does', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.updateBaseMap(LTF);
        const previous = new Map(tl.baseMap.get(LTF));
        const later = f.DBR.concat(f.RBD.map((b, k) => f.bar(f.DBR.length + k, b.open, b.high, b.low, b.close)));
        later.forEach((b) => tl.barMap.get(LTF).set(b.time, b));
        tl.updateBaseMap(LTF);

        const engine = new StrategyEngine();
        const bases = engine.updateBases(StrategyEngine.toBarMap(later), previous, f.NOW, engine.params);
        expect([...bases.keys()]).toEqual([...tl.baseMap.get(LTF).keys()]);
        expect([...bases.values()]).toEqual([...tl.baseMap.get(LTF).values()]);
    });

    test('legacy detection: previous bases are merged, and an empty previous map starts at the first bar', () => {
        const legacy = {zoneDetection: 'legacy'};
        const later = f.DBR.concat(f.RBD.map((b, k) => f.bar(f.DBR.length + k, b.open, b.high, b.low, b.close)));
        const {tl} = makeLogic({bars: {[LTF]: later}, price: 105, params: legacy});
        tl.updateBaseMap(LTF);
        const engine = new StrategyEngine(legacy);
        const first = engine.updateBases(f.toBarMap(f.DBR), undefined, f.NOW, engine.params);
        const merged = engine.updateBases(f.toBarMap(later), first, f.NOW, engine.params);
        expect([...merged.entries()]).toEqual([...tl.baseMap.get(LTF).entries()]);
        expect([...engine.updateBases(f.toBarMap(later), new Map(), f.NOW, engine.params).entries()])
            .toEqual([...tl.baseMap.get(LTF).entries()]);
    });

    test('an empty previous base map starts at the first bar, as updateBaseMap does', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.baseMap.set(LTF, new Map());
        tl.updateBaseMap(LTF);
        const engine = new StrategyEngine();
        const bases = engine.updateBases(f.toBarMap(f.DBR), new Map(), f.NOW, engine.params);
        expect([...tl.baseMap.get(LTF).keys()].length).toBeGreaterThan(0);
        expect([...bases.entries()]).toEqual([...tl.baseMap.get(LTF).entries()]);
    });

    test('a known previous trend is kept when the ITF has too few pivots', () => {
        const engine = new StrategyEngine();
        const r = engine.evaluate({
            timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
            bars: {HTF: f.CURVE, ITF: f.TREND.tooShort, LTF: f.TRADE},
            prices: {HTF: 104, ITF: 104, LTF: 104},
            now: f.NOW,
            orderTypes: ORDER_TYPES,
            trend: 'UP',
            params: {minOddsEnhancerScore: 0}
        });
        expect(r.trend).toBe('UP');
        expect(r.intents.length).toBeGreaterThan(0);
        expect(r.intents.every((i) => i.accepted || typeof i.reason === 'string')).toBe(true);
    });
});

describe('StrategyEngine.getBarsMapped', () => {
    test('clamps to the first and last bar and to now', () => {
        const map = f.toBarMap(f.DBR);
        const all = StrategyEngine.getBarsMapped(map, 0, Infinity, f.NOW);
        expect([...all.keys()]).toEqual(f.DBR.map((b) => b.time));
        const tail = StrategyEngine.getBarsMapped(map, f.DBR[3].time, Infinity, f.DBR[4].time);
        expect([...tail.keys()]).toEqual([f.DBR[3].time, f.DBR[4].time]);
    });

    test('an empty bar map throws, as TradingLogic.getBarsMapped always has', () => {
        expect(() => StrategyEngine.getBarsMapped(new Map(), 0, 1, 1)).toThrow(TypeError);
    });
});
