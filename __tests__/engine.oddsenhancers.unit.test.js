/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Odds enhancers (task T21, spec section 9): each enhancer at each tier and at each boundary, the measures taken once
// when a zone is detected (and no later bar read), the profit zone per trade, the entry zone scored instead of the
// target zone, both score modes, and the legacy scoring kept for backtests.
// Candle rows are [open, high, low, close]. A bar is exciting when its body is more than half its range.

const oe = require('../src/engine/oddsenhancers');
const zones = require('../src/engine/zones');
const candles = require('../src/engine/candles');
const barseries = require('../src/engine/barseries');
const StrategyEngine = require('../src/engine/strategyengine');
const TradingLogic = require('../src/tradinglogic');
const {DEFAULT_PARAMS, createParams, assertScoringRules} = require('../src/engine/params');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const ORDER_TYPES = new FakeDataConnector().getOrderTypes();

describe('strength: leg-out range over ATR (image24 gives no numbers; thresholds are research defaults)', () => {
    test.each([
        [2.5, 2], [1.5, 2], [1.4999, 1], [1.0, 1], [0.9999, 0], [0, 0], [Infinity, 2]
    ])('a ratio of %p scores %p', (ratio, score) => {
        expect(oe.scoreStrengthAtr({strengthAtr: ratio})).toBe(score);
    });

    test('the thresholds are the parameters strengthBestAtr and strengthGoodAtr', () => {
        const p = createParams({strengthBestAtr: 3, strengthGoodAtr: 2});
        expect([2.99, 2, 1.99, 3].map((r) => oe.scoreStrengthAtr({strengthAtr: r}, p))).toEqual([1, 1, 0, 2]);
    });
});

describe('time in base (md, image31)', () => {
    test.each([[1, 2], [3, 2], [4, 1], [6, 1], [7, 0], [12, 0]])('a base of %p candles scores %p', (n, score) => {
        expect(oe.scoreTime(n)).toBe(score);
    });
});

describe('profit zone: reward over risk of this trade (image17)', () => {
    test.each([
        [12, 4, 3], [11.9, 4, 1.5], [8, 4, 1.5], [7.9, 4, 0], [7, 4, 0], [100, 4, 3],
        // Exactly on a threshold in floating point: 0.3 / 0.1 is 2.9999999999999996
        [0.3, 0.1, 3], [0.6, 0.3, 1.5]
    ])('reward %p over risk %p scores %p', (reward, risk, score) => {
        expect(oe.scoreProfitZoneR(reward, risk)).toBe(score);
    });

    test('no fresh opposing zone in the trade direction scores 0 (open spec question, conservative reading)', () => {
        expect(oe.scoreProfitZoneR(null, 4)).toBe(0);
    });

    test('a reward or risk that is not positive scores 0', () => {
        expect([oe.scoreProfitZoneR(5, 0), oe.scoreProfitZoneR(-1, 1), oe.scoreProfitZoneR(0, 1)]).toEqual([0, 0, 0]);
    });

    test('the nearest fresh opposing zone ahead of the entry sets the reward', () => {
        const proximalOf = (zone) => zone.line;
        const z = (line) => ({line});
        // A buy at 100 looks up: 110 and 105 are ahead, 95 is behind
        expect(oe.nearestOpposingReward(100, true, [z(110), z(105), z(95)], proximalOf)).toBe(5);
        // A sell at 100 looks down: 90 and 96 are ahead, 105 is behind
        expect(oe.nearestOpposingReward(100, false, [z(90), z(96), z(105)], proximalOf)).toBe(4);
        expect(oe.nearestOpposingReward(100, true, [z(95)], proximalOf)).toBeNull();
        expect(oe.nearestOpposingReward(100, true, [], proximalOf)).toBeNull();
    });
});

describe('the four scores of an entry zone', () => {
    test('scoreEntryZone adds the freshness score, the stored measures and the trade reward', () => {
        expect(oe.scoreEntryZone({measures: {strengthAtr: 2, baseCandles: 3}, touchCount: 0, freshnessScore: 3,
            reward: 12, risk: 4})).toEqual({freshness: 3, strength: 2, time: 2, profitZone: 3});
        expect(oe.scoreEntryZone({measures: {strengthAtr: 1.2, baseCandles: 5}, touchCount: 0, freshnessScore: 1.5,
            reward: 8, risk: 4})).toEqual({freshness: 1.5, strength: 1, time: 1, profitZone: 1.5});
        expect(oe.scoreEntryZone({measures: {strengthAtr: 0.5, baseCandles: 9}, touchCount: 3, freshnessScore: 0,
            reward: null, risk: 4})).toEqual({freshness: 0, strength: 0, time: 0, profitZone: 0});
    });

    test('without a spec freshness score the legacy touch count is scored', () => {
        const input = (touchCount) => ({measures: {strengthAtr: 0, baseCandles: 9}, touchCount: touchCount,
            freshnessScore: null, reward: null, risk: 1});
        expect([0, 1, 2, 3].map((n) => oe.scoreEntryZone(input(n)).freshness)).toEqual([3, 3, 1.5, 0]);
    });

    test('the maximum is 10 (3 + 2 + 2 + 3)', () => {
        expect(oe.getTotalScore(oe.scoreEntryZone({measures: {strengthAtr: 9, baseCandles: 1}, touchCount: 0,
            freshnessScore: 3, reward: 99, risk: 1}))).toBe(10);
    });
});

describe('the minimum score decides the entry', () => {
    const verdict = (score, params) => {
        const d = oe.decide(score, createParams(params));
        return [d.accepted, d.entryMode];
    };

    test('threshold mode (default): 8 or more takes a limit entry, less is skipped', () => {
        expect([10, 9, 8, 7.5, 7, 0].map((s) => verdict(s))).toEqual([
            [true, 'limit'], [true, 'limit'], [true, 'limit'], [false, null], [false, null], [false, null]]);
    });

    test('threshold mode follows minOddsEnhancerScore', () => {
        expect([verdict(9, {minOddsEnhancerScore: 9}), verdict(8.5, {minOddsEnhancerScore: 9}),
            verdict(0, {minOddsEnhancerScore: 0})]).toEqual([[true, 'limit'], [false, null], [true, 'limit']]);
    });

    test('seiden mode: 9 or more is a limit entry, exactly 8 a confirmation entry, 7 or less is skipped', () => {
        const seiden = {scoreMode: 'seiden'};
        expect([10, 9, 8.5, 8, 7.5, 7, 0].map((s) => verdict(s, seiden))).toEqual([
            [true, 'limit'], [true, 'limit'], [true, 'confirmation'], [true, 'confirmation'], [false, null],
            [false, null], [false, null]]);
    });

    test('seiden mode ignores minOddsEnhancerScore', () => {
        expect(verdict(8, {scoreMode: 'seiden', minOddsEnhancerScore: 10})).toEqual([true, 'confirmation']);
    });

    test('legacy scoring: the fixed minimum of 7, whatever the other settings say', () => {
        const legacy = {scoringRules: 'legacy', minOddsEnhancerScore: 10, scoreMode: 'seiden'};
        expect([7, 6.5].map((s) => verdict(s, legacy))).toEqual([[true, 'limit'], [false, null]]);
    });

    test('a skipped setup says why', () => {
        expect(oe.decide(3, DEFAULT_PARAMS).reason).toBe('Score was too low');
        expect(oe.decide(9, DEFAULT_PARAMS).reason).toBeNull();
    });
});

describe('parameter checks', () => {
    const check = (params, backtest = false) => assertScoringRules(createParams(params), backtest);

    test('the defaults pass; legacy needs a backtest', () => {
        expect(() => check({})).not.toThrow();
        expect(() => check({scoringRules: 'legacy'})).toThrow(/backtest comparison only/);
        expect(() => check({scoringRules: 'legacy'}, true)).not.toThrow();
    });

    test('unknown modes and out-of-range values are refused', () => {
        expect(() => check({scoringRules: 'old'}, true)).toThrow(/scoringRules/);
        expect(() => check({scoreMode: 'other'})).toThrow(/scoreMode/);
        expect(() => check({minOddsEnhancerScore: 11})).toThrow(/minOddsEnhancerScore/);
        expect(() => check({minOddsEnhancerScore: -1})).toThrow(/minOddsEnhancerScore/);
        expect(() => check({strengthBestAtr: 1, strengthGoodAtr: 1})).toThrow(/strengthBestAtr/);
        expect(() => check({strengthGoodAtr: 0})).toThrow(/strengthBestAtr/);
        expect(() => check({seidenLimitMinScore: 8, seidenConfirmMinScore: 8})).toThrow(/seidenLimitMinScore/);
    });
});

// ---- Measures: taken once, when the zone is detected ----

const flat = (i) => f.bar(i, 100, 105, 95, 100);

/**
 * Twelve flat bars (true range 10), a falling leg-in (bar 12), a one-candle base (bar 13, true range 10) and the
 * given leg-out rows from bar 14. The ATR(14) at the base bar is the mean of fourteen true ranges of 10: exactly 10.
 */
function demandBars(legOutRows, extra = []) {
    const bars = Array.from({length: 12}, (_, i) => flat(i));
    bars.push(f.bar(12, 100, 101, 91, 92));
    bars.push(f.bar(13, 92, 97, 87, 93));
    legOutRows.forEach((row, k) => bars.push(f.bar(14 + k, ...row)));
    return bars.concat(extra);
}

/** A leg-out candle that rises from 93 by `range`: body equals range, so it is exciting. */
const rise = (range, from = 93) => [from, from + range, from, from + range];

function measure(bars, now = bars[bars.length - 1].time, params) {
    const p = createParams(params);
    const found = zones.findSpecZones(bars.filter((b) => b.time <= now), p);
    const zone = Array.from(found.values()).find((z) => z.zoneType === zones.ZONE_TYPE.DEMAND);
    return oe.computeMeasures(zone, StrategyEngine.barSource(new Map(bars.map((b) => [b.time, b])), now), p);
}

describe('measures at detection', () => {
    test.each([
        // Leg-out range L over ATR 10 (every true range before the leg-out is 10)
        [15, 1.5, 2], [14.9, 1.49, 1], [10, 1.0, 1], [9.9, 0.99, 0], [30, 3, 2], [1, 0.1, 0]
    ])('a leg-out of range %p is %p x ATR and scores strength %p', (range, ratio, score) => {
        const m = measure(demandBars([rise(range)]));
        expect(m.atr).toBe(10);
        expect(m.legOutRange).toBeCloseTo(range, 9);
        expect(m.strengthAtr).toBeCloseTo(ratio, 9);
        expect(oe.scoreStrengthAtr(m)).toBe(score);
    });

    test('the span measured is the whole same-direction leg-out, highest high to lowest low', () => {
        // Two rising candles, 93 to 98 and 98 to 108: range 108 - 93 = 15, 1.5 x ATR
        const m = measure(demandBars([rise(5), rise(10, 98)]));
        expect([m.legOutBars, m.legOutRange, m.strengthAtr]).toEqual([2, 15, 1.5]);
    });

    test('a reversal back toward the zone is not part of the leg-out', () => {
        // Candle 14 rises 10; candle 15 is an exciting drop of 40 (body 39 of range 40). Zone detection runs the
        // leg-out through both, but price returning is not moving away: only candle 14 is measured
        const drop = [103, 103, 63, 64];
        const bars = demandBars([rise(10), drop]);
        const found = zones.findSpecZones(bars, createParams());
        expect(Array.from(found.values())[0].legOutEndTime).toBe(bars[15].time);
        const m = measure(bars);
        expect([m.legOutBars, m.legOutRange, m.strengthAtr]).toEqual([1, 10, 1]);
    });

    test('the ATR is read at the last base bar: a huge leg-out does not inflate its own yardstick', () => {
        const small = measure(demandBars([rise(15)]));
        const huge = measure(demandBars([rise(500)]));
        expect([small.atr, huge.atr]).toEqual([10, 10]);
        expect(huge.atrBarTime).toBe(f.bar(13, 0, 0, 0, 0).time);
    });

    test('the base candles are counted as zone detection defines them', () => {
        const bars = Array.from({length: 12}, (_, i) => flat(i));
        bars.push(f.bar(12, 100, 101, 91, 92));
        for (let i = 13; i < 18; i++) {
            bars.push(f.bar(i, 92, 97, 87, 93));
        }
        bars.push(f.bar(18, ...rise(15)));
        expect(measure(bars).baseCandles).toBe(5);
    });

    test('a plain base with no leg-out bar yet has strength 0, not an error', () => {
        // The first four bars of the DBR fixture: leg-in and base only (a base from the legacy detection)
        const bars = f.DBR.slice(0, 4);
        const source = StrategyEngine.barSource(new Map(bars.map((b) => [b.time, b])), Infinity);
        const m = oe.computeMeasures(f.DBR_BASE, source, createParams());
        expect([m.baseCandles, m.legOutBars, m.legOutRange, m.strengthAtr]).toEqual([2, 0, 0, 0]);
    });

    test('a plain base (legacy detection) is measured on its first run of exciting bars', () => {
        const source = StrategyEngine.barSource(new Map(f.DBR.map((b) => [b.time, b])), Infinity);
        const m = oe.computeMeasures(f.DBR_BASE, source, createParams());
        // Bars 4 and 5 rise from 91 to 112: range 21. True ranges of bars 0 to 3: 11, 11, 5, 5, mean 8 (bar 1 true
        // range is max(11, |102 - 101|, |91 - 101|) = 11)
        expect([m.legOutBars, m.legOutRange, m.atr, m.strengthAtr]).toEqual([2, 21, 8, 2.625]);
    });

    test('with fewer bars than the ATR period the ATR averages the bars there are', () => {
        const bars = [f.bar(0, 100, 101, 91, 92), f.bar(1, 92, 97, 87, 93), f.bar(2, ...rise(10))];
        const found = zones.findSpecZones(bars, createParams());
        const zone = Array.from(found.values())[0];
        const m = oe.computeMeasures(zone, StrategyEngine.barSource(new Map(bars.map((b) => [b.time, b])), Infinity),
            createParams());
        // True ranges of bars 0 and 1: 10 and 10 (|97 - 92| = 5, |87 - 92| = 5)
        expect(m.atr).toBe(10);
    });

    test('a zero ATR with a leg-out is an infinite ratio (strength 2); no leg-out is 0', () => {
        const barsFlat = (n) => Array.from({length: n}, (_, i) => f.bar(i, 100, 100, 100, 100));
        const zone = [barsFlat(3)[2]];
        const source = {from: () => [f.bar(3, 100, 105, 100, 105)], tail: () => barsFlat(3)};
        expect(oe.computeMeasures(zone, source, createParams()).strengthAtr).toBe(Infinity);
        const none = {from: () => [], tail: () => barsFlat(3)};
        expect(oe.computeMeasures(zone, none, createParams()).strengthAtr).toBe(0);
    });
});

describe('no lookahead: nothing after the detection time is read', () => {
    // The leg-out rises on bar 14 and bar 15, then a wild bar 16 that is in the future when the zone is detected
    const wild = f.bar(16, 108, 5000, -5000, 4000);
    const bars = demandBars([rise(5), rise(10, 98)], [wild]);

    test('measured with now at bar 14, the leg-out is that one bar, whatever follows', () => {
        const m = measure(bars, bars[14].time);
        expect([m.legOutBars, m.legOutRange]).toEqual([1, 5]);
        expect(Number.isFinite(m.legOutRange) && Number.isFinite(m.atr)).toBe(true);
    });

    test('the same series with the future bars removed gives the same measures', () => {
        const withFuture = measure(bars, bars[15].time);
        const without = measure(bars.slice(0, 16), bars[15].time);
        expect(withFuture).toEqual(without);
    });

    test('the engine measures each zone when it finds it and stores the result on the zone', () => {
        const engine = new StrategyEngine();
        const barMap = new Map(bars.map((b) => [b.time, b]));
        const first = engine.updateBases(barMap, undefined, bars[14].time, engine.params);
        const zone = Array.from(first.values()).find((z) => z.zoneType === zones.ZONE_TYPE.DEMAND);
        expect(zone.measures).toMatchObject({legOutBars: 1, legOutRange: 5, atr: 10, baseCandles: 1});
        // The next bar extends the leg-out: the zone is found again with its longer leg-out and the same ATR
        const second = engine.updateBases(barMap, first, bars[15].time, engine.params);
        const again = Array.from(second.values()).find((z) => z.zoneType === zones.ZONE_TYPE.DEMAND);
        expect(again.measures).toMatchObject({legOutBars: 2, legOutRange: 15, atr: 10});
    });

    test('a zone that already carries its measures is not measured again, and reads no bar', () => {
        const stored = {baseCandles: 2, legOutBars: 1, legOutRange: 3, atr: 1, atrBarTime: 1, strengthAtr: 3};
        const zone = Object.assign([f.bar(0, 1, 2, 0, 1)], {measures: stored});
        const reads = jest.fn(() => {
            throw new Error('a bar was read');
        });
        expect(oe.measureZone(zone, {from: reads, tail: reads})).toBe(stored);
        const map = new Map([[1, zone]]);
        oe.measureZones(map, undefined, {from: reads, tail: reads});
        expect(reads).not.toHaveBeenCalled();
    });

    test('under legacy scoring nothing is measured', () => {
        const engine = new StrategyEngine({scoringRules: 'legacy'}, {backtest: true});
        const barMap = new Map(bars.map((b) => [b.time, b]));
        const found = engine.updateBases(barMap, undefined, bars[15].time, engine.params);
        expect(Array.from(found.values()).some((z) => z.measures !== undefined)).toBe(false);
    });
});

describe('reading the last bars before a time', () => {
    const bars = Array.from({length: 20}, (_, i) => f.bar(i, 1, 2, 0, 1));

    test('a plain map, a regular bar series and an irregular one give the same bars', () => {
        const plain = new Map(bars.map((b) => [b.time, b]));
        const series = new barseries.BarSeries(plain);
        const odd = new Map(bars.map((b) => [b.time, b]));
        odd.set(5, {time: 5, open: 1, high: 2, low: 0, close: 1});
        const to = bars[12].time;
        const expected = bars.slice(8, 13).map((b) => b.time);
        expect(StrategyEngine.getBarsTail(plain, to, 5).map((b) => b.time)).toEqual(expected);
        expect(StrategyEngine.getBarsTail(series, to, 5).map((b) => b.time)).toEqual(expected);
        expect(StrategyEngine.getBarsTail(odd, to, 5).map((b) => b.time)).toEqual(expected);
    });

    test('fewer bars than asked, none at all, and a time before the first bar', () => {
        const series = new barseries.BarSeries(bars.map((b) => [b.time, b]));
        expect(StrategyEngine.getBarsTail(series, bars[2].time, 10)).toHaveLength(3);
        expect(StrategyEngine.getBarsTail(series, bars[0].time - 1, 10)).toEqual([]);
        expect(StrategyEngine.getBarsTail(new Map(), 5, 3)).toEqual([]);
        expect(series.tail(bars[19].time + 1, 2).map((b) => b.time)).toEqual([bars[18].time, bars[19].time]);
    });
});

// ---- Through the engine ----

function evaluate(params, itf = 'sideways', options = {}) {
    const engine = new StrategyEngine(params, options);
    return engine.evaluate({
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: f.CURVE, ITF: f.TREND[itf], LTF: f.TRADE},
        prices: {HTF: 104, ITF: 104, LTF: 104},
        now: f.NOW,
        orderTypes: ORDER_TYPES
    });
}

const byZone = (result, zone) => result.intents.find((i) => i.zone === zone);

// The TRADE series plus a boring bar that dips into the demand zone (low 90, zone 88 to 92) and closes at 93.5, back
// above the proximal line 92: a confirming bar (spec section 10, item 22). It is a visit to the zone (the leg-out ended
// at bar 12), so the freshness score is 1.5: 1.5 + strength 2 + time 1 + profit zone 3 = 7.5.
const CONFIRMING = f.TRADE.concat([f.bar(13, 93, 95, 90, 93.5)]);

function evaluateConfirming(params, options = {}) {
    return new StrategyEngine(params, options).evaluate({
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: f.CURVE, ITF: f.TREND.strongUp, LTF: CONFIRMING},
        prices: {HTF: 93.5, ITF: 93.5, LTF: 93.5},
        now: f.NOW,
        orderTypes: ORDER_TYPES
    });
}

describe('the entry zone is scored (StrategyEngine)', () => {
    test('a buy from the demand carries the demand zone scores, not the supply it targets', () => {
        // Demand: 4-candle base (time 1), leg-out 15 over ATR 8 (strength 2), no visit (3), reward 28 over risk 4 (3).
        // The target supply has a 2-candle base: before T21 its time score 2 was carried instead
        const demand = byZone(evaluate(), 'demand');
        expect(demand.bracketOrder.oddsEnhancer).toEqual({freshness: 3, strength: 2, time: 1, profitZone: 3});
        expect(demand.score).toBe(9);
    });

    test('a sell from the supply carries the supply zone scores', () => {
        // Supply: 2-candle base (time 2), leg-out of bars 4 to 6 (range 31) over ATR 8.8 (strength 2), no visit (3),
        // reward from 120 down to the demand proximal 92 is 28 over risk 124 - 120 = 4 (3). Total 10
        const supply = byZone(evaluate(), 'supply');
        expect(supply.bracketOrder.oddsEnhancer).toEqual({freshness: 3, strength: 2, time: 2, profitZone: 3});
        expect(supply.score).toBe(10);
    });

    test('the profit zone follows this trade, not the HTF numbers', () => {
        const first = evaluate();
        const other = evaluate({initialHtfReward: 1, initialHtfRisk: 11});
        expect(byZone(other, 'demand').bracketOrder.oddsEnhancer.profitZone)
            .toBe(byZone(first, 'demand').bracketOrder.oddsEnhancer.profitZone);
    });

    test('the zones the engine returns carry their measures', () => {
        const result = evaluate();
        const demand = zones.getLatestZone(result.zones.LTF.demand);
        expect(demand.measures).toMatchObject({baseCandles: 4, legOutBars: 2, legOutRange: 15});
        expect(demand.measures.atr).toBe(8);
    });

    test('a trade with no fresh opposing zone scores 0 for the profit zone', () => {
        // Retest the supply (bars 2-3, proximal 120) with a wick, so it is no longer fresh. The buy still targets it
        const retest = f.bar(13, 105, 120.5, 104, 105);
        const engine = new StrategyEngine();
        const result = engine.evaluate({
            timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
            bars: {HTF: f.CURVE, ITF: f.TREND.strongUp, LTF: f.TRADE.concat([retest])},
            prices: {HTF: 104, ITF: 104, LTF: 104},
            now: f.NOW,
            orderTypes: ORDER_TYPES,
            params: {minOddsEnhancerScore: 0}
        });
        const demand = byZone(result, 'demand');
        // The plan's target is 3R (plan1); the opposing zone's line is kept as the zone target
        expect(demand.bracketOrder.zoneTarget).toBe(120);
        expect(demand.bracketOrder.oddsEnhancer.profitZone).toBe(0);
    });
});

describe('score modes (StrategyEngine intents carry the decision)', () => {
    test('threshold mode: the buy scores 9, so 9 takes it and 9.5 skips it', () => {
        const taken = byZone(evaluate({minOddsEnhancerScore: 9}), 'demand');
        expect([taken.accepted, taken.entryMode, taken.reason]).toEqual([true, 'limit', null]);
        const skipped = byZone(evaluate({minOddsEnhancerScore: 9.5}), 'demand');
        expect([skipped.accepted, skipped.entryMode, skipped.reason]).toEqual([false, null, 'Score was too low']);
    });

    test('seiden mode: a score of 9 or more is a limit entry', () => {
        const d = byZone(evaluate({scoreMode: 'seiden'}), 'demand');
        expect([d.score, d.accepted, d.entryMode]).toEqual([9, true, 'limit']);
    });

    test('seiden mode: under the limit score and at or above the confirmation score is a confirmation entry', () => {
        // The bracket is built with the confirmation entry (T23): a market buy at the confirming close, 93.5
        const d = byZone(evaluateConfirming({scoreMode: 'seiden', seidenLimitMinScore: 9, seidenConfirmMinScore: 7}),
            'demand');
        expect([d.score, d.accepted, d.entryMode]).toEqual([7.5, true, 'confirmation']);
        expect([d.bracketOrder.entry.orderType, d.bracketOrder.entry.price]).toEqual(['buy_market', 93.5]);
    });

    test('seiden mode: a setup scoring 9 gets a limit entry even when the global entry mode is confirmation', () => {
        const d = byZone(evaluate({scoreMode: 'seiden', entryMode: 'confirmation'}), 'demand');
        expect([d.score, d.entryMode, d.bracketOrder.entry.orderType]).toEqual([9, 'limit', 'buy_limit']);
    });

    test('seiden mode: no confirming bar yet means no bracket and no intent, whatever the score', () => {
        const result = evaluate({scoreMode: 'seiden', seidenLimitMinScore: 10, seidenConfirmMinScore: 9});
        expect(byZone(result, 'demand')).toBeUndefined();
    });

    test('threshold mode keeps the global entry mode of T23', () => {
        const d = byZone(evaluateConfirming({entryMode: 'confirmation', minOddsEnhancerScore: 7}), 'demand');
        expect([d.score, d.entryMode, d.bracketOrder.entry.orderType]).toEqual([7.5, 'limit', 'buy_market']);
    });

    test('seiden mode: the default thresholds skip the 7.5 of a confirming setup', () => {
        const d = byZone(evaluateConfirming({scoreMode: 'seiden'}), 'demand');
        expect([d.score, d.accepted, d.entryMode, d.reason]).toEqual([7.5, false, null, 'Score was too low']);
    });

    test('seiden mode needs the spec exit rules for a confirmation entry', () => {
        // exitRules legacy has no confirmation order: the bracket is a limit entry and the intent is refused
        const params = {scoreMode: 'seiden', seidenLimitMinScore: 9, seidenConfirmMinScore: 7, exitRules: 'legacy'};
        const d = byZone(evaluateConfirming(params, {backtest: true}), 'demand');
        expect([d.accepted, d.entryMode, d.reason]).toEqual([false, null, 'Confirmation entry needs exitRules spec']);
    });

    test('seiden mode: a score below the confirmation score is skipped', () => {
        const d = byZone(evaluate({scoreMode: 'seiden', seidenLimitMinScore: 11, seidenConfirmMinScore: 10}), 'demand');
        expect([d.score, d.accepted, d.entryMode, d.reason]).toEqual([9, false, null, 'Score was too low']);
    });

    test('a reward-to-risk below the minimum is still refused first', () => {
        const d = byZone(evaluate({minRewardRiskRatio: 50}), 'demand');
        expect([d.accepted, d.entryMode, d.reason]).toEqual([false, null, 'RR was too low']);
    });
});

describe('legacy scoring (StrategyEngine, backtest only)', () => {
    test('is refused outside a backtest, at construction and per call, and when unknown', () => {
        expect(() => new StrategyEngine({scoringRules: 'legacy'})).toThrow(/backtest comparison only/);
        expect(() => new StrategyEngine({scoringRules: 'old'}, {backtest: true})).toThrow(/scoringRules/);
        expect(() => new StrategyEngine().evaluate({params: {scoringRules: 'legacy'}})).toThrow(/backtest/);
        expect(new StrategyEngine({scoringRules: 'legacy'}, {backtest: true}).params.scoringRules).toBe('legacy');
    });

    test('scores the opposing zone as before: the 2-candle supply base gives time 2, strength 0', () => {
        const d = byZone(evaluate({scoringRules: 'legacy'}, 'sideways', {backtest: true}), 'demand');
        expect(d.bracketOrder.oddsEnhancer).toMatchObject({freshness: 3, strength: 0, time: 2});
    });

    test('keeps the fixed minimum of 7: the new default of 8 and the score mode do not apply', () => {
        const legacy = {scoringRules: 'legacy', minOddsEnhancerScore: 10, scoreMode: 'seiden'};
        const d = byZone(evaluate(legacy, 'sideways', {backtest: true}), 'demand');
        // Legacy total: freshness 3 + strength 0 + time 2 + the HTF profit zone
        expect(d.accepted).toBe(d.score >= 7);
        const strict = byZone(evaluate(Object.assign({legacyMinOddsEnhancerScore: 11}, legacy), 'sideways',
            {backtest: true}), 'demand');
        expect([strict.accepted, strict.reason]).toEqual([false, 'Score was too low']);
    });
});

// ---- Through TradingLogic ----

describe('TradingLogic', () => {
    function ready(params, backtest = false) {
        const {tl} = makeLogic({bars: {[LTF]: f.TRADE, [ITF]: f.TRADE}, price: f.TRADE_PRICE,
            logic: {backtest: backtest, params: params}});
        tl.assessTimeFrame(LTF);
        tl.assessTimeFrame(ITF);
        tl.curve = tl.curvePlacements.EQUAL;
        tl.trend = tl.trends.UP;
        return tl;
    }

    test('scoringRules legacy is refused outside a backtest: at construction and at the live start-up', async () => {
        expect(() => new TradingLogic(new FakeDataConnector(), false, {params: {scoringRules: 'legacy'}}))
            .toThrow(/backtest comparison only/);
        const tl = new TradingLogic(new FakeDataConnector(), false);
        tl.params.scoringRules = 'legacy';
        await expect(tl.init()).rejects.toThrow(/scoringRules 'legacy' is for backtest comparison only/);
    });

    test('measures are stored on each zone when the zones are updated, on every timeframe assessed', () => {
        const tl = ready();
        for (const timeframe of [LTF, ITF]) {
            const bases = tl.getBasesTimeFrame(timeframe);
            expect(bases.length).toBeGreaterThan(0);
            expect(bases.every((zone) => zone.measures && Number.isFinite(zone.measures.baseCandles))).toBe(true);
        }
    });

    test('the queued bracket is scored on its entry zone', () => {
        const tl = ready();
        tl.determineTrades();
        const queued = [...tl.getQueuedOrders().values()];
        expect(queued).toHaveLength(1);
        expect(queued[0].oddsEnhancer).toEqual({freshness: 3, strength: 2, time: 1, profitZone: 3});
    });

    test('seiden mode with a score at the limit score queues a limit order', () => {
        const tl = ready({scoreMode: 'seiden'});
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(1);
    });

    function readyConfirming(params, backtest = false) {
        const {tl} = makeLogic({bars: {[LTF]: CONFIRMING, [ITF]: f.TRADE}, price: 93.5,
            logic: {backtest: backtest, params: params}});
        tl.assessTimeFrame(LTF);
        tl.assessTimeFrame(ITF);
        tl.curve = tl.curvePlacements.LOW;
        tl.trend = tl.trends.UP;
        return tl;
    }

    test('seiden mode with a confirmation score queues a market entry at the confirming close (T23)', () => {
        const tl = readyConfirming({scoreMode: 'seiden', seidenLimitMinScore: 9, seidenConfirmMinScore: 7});
        const seen = [];
        tl.onDecision = (d) => seen.push(d);
        tl.determineTrades();
        const queued = [...tl.getQueuedOrders().values()];
        expect(queued).toHaveLength(1);
        expect([queued[0].entry.orderType, queued[0].entry.price]).toEqual(['buy_market', 93.5]);
        expect(queued[0].oddsEnhancer).toEqual({freshness: 1.5, strength: 2, time: 1, profitZone: 3});
        expect(seen[0]).toMatchObject({oddsEnhancerScore: 7.5, entryMode: 'confirmation'});
    });

    test('seiden mode with a confirmation score and no confirming bar yet queues nothing', () => {
        const tl = ready({scoreMode: 'seiden', seidenLimitMinScore: 10, seidenConfirmMinScore: 9});
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('seiden mode with a confirmation score under the legacy exit rules places nothing and says why', () => {
        const params = {scoreMode: 'seiden', seidenLimitMinScore: 9, seidenConfirmMinScore: 7, exitRules: 'legacy'};
        const tl = readyConfirming(params, true);
        const log = jest.spyOn(tl, 'log').mockImplementation(() => {});
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(0);
        expect(log.mock.calls.some((call) => /Confirmation needs exitRules spec/.test(call[0]))).toBe(true);
    });

    test('the decision callback reports the entry mode', () => {
        const tl = ready();
        const seen = [];
        tl.onDecision = (d) => seen.push(d);
        tl.determineTrades();
        expect(seen[0]).toMatchObject({oddsEnhancerScore: 9, entryMode: 'limit'});
    });

    test('legacy scoring through TradingLogic is the pre-T21 behaviour: opposing zone, minimum 7', () => {
        const tl = ready({scoringRules: 'legacy'}, true);
        tl.htfReward = 3;
        tl.htfRisk = 1;
        tl.determineTrades();
        // Legacy: freshness 3 + strength 0 + time 2 (the supply base) + profit zone 3 (HTF 3 over 1) = 8, queued at 7
        const queued = [...tl.getQueuedOrders().values()];
        expect(queued).toHaveLength(1);
        expect(queued[0].oddsEnhancer).toEqual({freshness: 3, strength: 0, time: 2, profitZone: 3});
    });

    test('the ATR the measures use is the engine ATR helper', () => {
        const tl = ready();
        const zone = zones.getLatestZone(tl.zoneMap.get(LTF).demand);
        const bars = f.TRADE.filter((b) => b.time <= zone[zone.length - 1].time);
        expect(zone.measures.atr).toBe(candles.getAtr(bars, DEFAULT_PARAMS.atrPeriod, DEFAULT_PARAMS.atrSmoothing));
    });
});

describe('the legacy scoring functions (backtest comparison only)', () => {
    const leg = (time, open, high, low, close) => ({time, open, high, low, close});

    test('legacy strength is an angle of price over milliseconds: 60 degrees is 2, 45 is 1, below is 0', () => {
        // Height = max(start high, end low) - min(start low, end low) = 110 - 100 = 10, over a time step in ms
        const legs = (ms) => [leg(1000, 100, 110, 100, 110), leg(1000 + ms, 100, 105, 100, 105)];
        // 10 / 5 = 2: atan 63.4 degrees. 10 / 8 = 1.25: 51.3 degrees. 10 / 20 = 0.5: 26.6 degrees
        expect([5, 8, 20].map((ms) => oe.legacyScoreStrength(legs(ms)))).toEqual([2, 1, 0]);
    });

    test('legacy strength is 0 for no leg-out and for a zero height over a zero time', () => {
        expect(oe.legacyScoreStrength(false)).toBe(0);
        expect(oe.legacyScoreStrength([leg(1000, 100, 100, 100, 100)])).toBe(0);
    });

    test('the legacy four scores read the HTF reward and risk', () => {
        const input = {touchCount: 0, freshnessScore: null, legs: false, zoneLength: 2, htfReward: 3, htfRisk: 1};
        expect(oe.legacyGetOddEnhancers(input)).toEqual({freshness: 3, strength: 0, time: 2, profitZone: 3});
    });

    test('the helpers work with the default parameters', () => {
        expect(oe.decide(9)).toEqual({accepted: true, entryMode: 'limit', reason: null});
        expect(oe.getLegsOut([f.bar(0, 0, 2, 0, 2)])).toHaveLength(1);
        const zone = [f.bar(1, 1, 2, 0, 1)];
        const source = {from: () => [f.bar(2, 1, 3, 1, 3)], tail: () => [f.bar(0, 1, 2, 0, 1), zone[0]]};
        expect(oe.computeMeasures(zone, source).legOutBars).toBe(1);
        expect(oe.measureZone(zone, source).legOutBars).toBe(1);
        expect(oe.scoreStrengthAtr({strengthAtr: 1.2})).toBe(1);
        expect(oe.scoreProfitZoneR(9, 3)).toBe(3);
        expect(oe.scoreEntryZone({measures: {strengthAtr: 0, baseCandles: 2}, touchCount: 0, freshnessScore: 3,
            reward: null, risk: 1}).time).toBe(2);
    });
});

describe('the profit zone reads the trade plan (T23 entry and stop)', () => {
    const {supplyDemand} = require('./fixtures/golden/scenarios');
    const {series} = require('./fixtures/golden/bars');
    const {ZONE_LINE_EXITS} = require('./fixtures/harness');

    // The golden scenario with the supply at 104: the demand zone has proximal 92 and distal 88, the reward to the
    // supply is 12. On the zone lines the risk is 4 (3R: score 3); with the stop buffer of 2 ticks (1.0, larger than
    // 0.1 x ATR here) the stop is 87, the risk 5 and the ratio 2.4 (score 1.5)
    function profitZone(params) {
        const {tl} = makeLogic({bars: {[LTF]: series(LTF, supplyDemand(104))}, price: 96, logic: {params: params}});
        tl.assessTimeFrame(LTF);
        const order = tl.getTradeOrder(zones.getLatestZone(tl.zoneMap.get(LTF).demand), LTF);
        return [order.bracketOrder.stop.price, order.bracketOrder.oddsEnhancer.profitZone];
    }

    test('the buffered stop sets the risk', () => {
        expect(profitZone({})).toEqual([87, 1.5]);
    });

    test('with no buffer the risk is the zone height', () => {
        expect(profitZone(ZONE_LINE_EXITS)).toEqual([88, 3]);
    });

    test('plannedEntryAndStop: limit entry and buffered stop under the spec exits, zone lines otherwise', () => {
        const lines = {entry: 92, stop: 88};
        const market = {tick: 0.5, atr: 20};
        // buffer = max(2 ticks = 1, 0.1 x 20 = 2) = 2 beyond the distal line, away from the entry
        expect(oe.plannedEntryAndStop(lines, true, DEFAULT_PARAMS, market)).toEqual({entry: 92, stop: 86});
        expect(oe.plannedEntryAndStop({entry: 108, stop: 111}, false, DEFAULT_PARAMS, market))
            .toEqual({entry: 108, stop: 113});
        expect(oe.plannedEntryAndStop(lines, true, createParams({entryOffsetTicks: 2}), market).entry).toBe(93);
        expect(oe.plannedEntryAndStop(lines, true, createParams({exitRules: 'legacy'}), market)).toEqual(lines);
        expect(oe.plannedEntryAndStop(lines, true, DEFAULT_PARAMS, null)).toEqual(lines);
    });
});
