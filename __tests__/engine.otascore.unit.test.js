/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The `ota` score mode (issue #421, docs/plans/ota-core-alignment.md section 1): each of the six enhancers, the total,
// the score-to-action map, the start-up refusals (P21), the same scores through StrategyEngine and TradingLogic, and
// the proof that `threshold` and `seiden` and the default parameters did not move. Test names carry the spec's rule
// numbers; each "testable as" line of the spec is at least one test.

const ota = require('../src/engine/otascore');
const oe = require('../src/engine/oddsenhancers');
const freshness = require('../src/engine/freshness');
const exits = require('../src/engine/exits');
const StrategyEngine = require('../src/engine/strategyengine');
const {DEFAULT_PARAMS, OTA_DEFAULTS, createParams, assertScoringRules} = require('../src/engine/params');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const ORDER_TYPES = new FakeDataConnector().getOrderTypes();

describe('rule 1.1 strength of the move, 0 to 2', () => {
    test.each([[1.5, 2], [1.49, 1], [1.0, 1], [0.99, 0], [0, 0], [Infinity, 2]])(
        'rule 1.1: a strengthAtr of %p scores %p', (ratio, points) => {
            expect(ota.strengthPoints({strengthAtr: ratio})).toBe(points);
        });

    test('rule 1.1: the thresholds are strengthBestAtr and strengthGoodAtr', () => {
        const p = {strengthBestAtr: 3, strengthGoodAtr: 2};
        expect([2.99, 2, 1.99, 3].map((r) => ota.strengthPoints({strengthAtr: r}, p))).toEqual([1, 1, 0, 2]);
    });
});

describe('rule 1.2 profit margin, 0 to 2', () => {
    test.each([[30, 10, 2], [29.9, 10, 1], [20, 10, 1], [19.9, 10, 0], [null, 10, 0]])(
        'rule 1.2: reward %p, risk %p gives %p', (reward, risk, points) => {
            expect(ota.profitMarginPoints(reward, risk)).toBe(points);
        });

    test('rule 1.2: exactly 3R in floating point (0.3 over 0.1) scores 2', () => {
        expect(ota.profitMarginPoints(0.3, 0.1)).toBe(2);
        expect(ota.profitMarginPoints(0.2, 0.1)).toBe(1);
    });

    test('rule 1.2: a reward or risk that is not positive, or an undefined reward, scores 0', () => {
        expect([ota.profitMarginPoints(5, 0), ota.profitMarginPoints(-1, 1), ota.profitMarginPoints(0, 1),
            ota.profitMarginPoints(undefined, 1)]).toEqual([0, 0, 0, 0]);
    });

    test('rule 1.2 (P4): the ratios are otaProfitFullR and otaProfitPartR', () => {
        const p = {otaProfitFullR: 4, otaProfitPartR: 2.5};
        expect([ota.profitMarginPoints(40, 10, p), ota.profitMarginPoints(25, 10, p),
            ota.profitMarginPoints(24, 10, p)]).toEqual([2, 1, 0]);
    });
});

describe('rule 1.3 big picture, 0 to 2', () => {
    test.each([
        [true, 'LOW', 'UP', 2], [true, 'LOW', 'SIDEWAYS', 1], [true, 'EQUAL', 'UP', 1], [false, 'HIGH', 'DOWN', 2],
        [false, 'EQUAL', 'UP', 0]
    ])('rule 1.3: buy %p with curve %p and trend %p gives %p', (buy, curve, trend, points) => {
        expect(ota.bigPicturePoints({buy, curve, trend})).toBe(points);
    });

    test('rule 1.3: Unknown curve or trend scores 0 and a strong trend counts as its direction', () => {
        expect(ota.bigPicturePoints({buy: true, curve: 'UNKOWN', trend: 'UNKOWN'})).toBe(0);
        expect(ota.bigPicturePoints({buy: true, curve: 'LOW', trend: 'STRONGUP'})).toBe(2);
        expect(ota.bigPicturePoints({buy: false, curve: 'HIGH', trend: 'STRONGDOWN'})).toBe(2);
        expect(ota.bigPicturePoints({buy: false, curve: 'LOW', trend: 'UP'})).toBe(0);
    });
});

describe('rule 1.4 retracements, 0 to 2', () => {
    test.each([[0, 2], [1, 1], [2, 0], [3, 0]])('rule 1.4: %p earlier visits score %p', (visits, points) => {
        expect(ota.retracementPoints(visits)).toBe(points);
    });

    test('rule 1.4: the visit being traded is not counted', () => {
        // A confirmation entry on the first return to a fresh zone: one visit, in progress, so 0 completed: 2 points
        expect(ota.retracementPoints(ota.completedVisits({inVisit: true}, 1))).toBe(2);
        // The same count with no visit in progress (a limit entry before the fill) is one earlier visit: 1 point
        expect(ota.retracementPoints(ota.completedVisits({inVisit: false}, 1))).toBe(1);
        expect(ota.completedVisits(undefined, 2)).toBe(2);
        expect(ota.completedVisits({inVisit: true}, 0)).toBe(0);
    });
});

describe('rule 1.5 time at the level, 0 to 1', () => {
    test('rule 1.5: 1 and 6 candles score 1, 7 scores 0', () => {
        expect([ota.timePoints(1), ota.timePoints(6), ota.timePoints(7)]).toEqual([1, 1, 0]);
    });

    test('rule 1.5 (P3): the limit is otaTimeMaxBars', () => {
        expect([ota.timePoints(3, {otaTimeMaxBars: 3}), ota.timePoints(4, {otaTimeMaxBars: 3})]).toEqual([1, 0]);
    });
});

// A demand zone as the engine builds it: base bars 10 and 11, leg-out ending at bar 12, lines 100 (proximal) to 98
function demandZone() {
    const zone = [f.bar(10, 100, 101, 98, 100), f.bar(11, 100, 101, 98, 100)];
    zone.proximal = 100;
    zone.distal = 98;
    zone.legOutEndTime = f.bar(12, 100, 110, 100, 109).time;
    return zone;
}

describe('rule 1.6 arrival, 0 to 1', () => {
    const arrival = f.bar(20, 101, 102, 99, 101).time;

    test('rule 1.6: a return with no opposing zone formed after the leg-out scores 1', () => {
        expect(ota.arrivalPoints({zone: demandZone(), opposing: [], arrivalTime: arrival})).toBe(1);
    });

    test('rule 1.6: one opposing zone formed between the leg-out and the return scores 0', () => {
        const supply = [f.bar(15, 108, 109, 107, 108)];
        expect(ota.arrivalPoints({zone: demandZone(), opposing: [supply], arrivalTime: arrival})).toBe(0);
    });

    test('rule 1.6: an opposing zone from before the leg-out, or after the arrival, does not count', () => {
        const before = [f.bar(5, 108, 109, 107, 108)];
        const after = [f.bar(25, 108, 109, 107, 108)];
        expect(ota.arrivalPoints({zone: demandZone(), opposing: [before, after], arrivalTime: arrival})).toBe(1);
    });

    test('rule 1.6: with no arrival yet, any opposing zone formed after the leg-out counts', () => {
        const later = [f.bar(25, 108, 109, 107, 108)];
        expect(ota.arrivalPoints({zone: demandZone(), opposing: [later], arrivalTime: null})).toBe(0);
    });

    test('rule 1.6: a plain base (no leg-out time) measures from its last base bar', () => {
        const plain = [f.bar(10, 100, 101, 98, 100), f.bar(11, 100, 101, 98, 100)];
        const supply = [f.bar(15, 108, 109, 107, 108)];
        expect(ota.arrivalPoints({zone: plain, opposing: [supply], arrivalTime: arrival})).toBe(0);
    });

    test('rule 1.6: the traded visit starts at the first bar of the run that overlaps the zone', () => {
        const p = {freshnessTouch: 'wick'};
        const bars = [f.bar(13, 105, 106, 103, 104), f.bar(14, 103, 104, 99.5, 100.5), f.bar(15, 100, 101, 99, 100.5)];
        expect(ota.visitStartTime(demandZone(), bars, p)).toBe(bars[1].time);
        expect(ota.visitStartTime(demandZone(), bars.slice(0, 1), p)).toBeNull();
    });
});

describe('rule 1.7 total', () => {
    const full = {strength: 2, profitMargin: 2, bigPicture: 2, retracements: 2, time: 1, arrival: 1};
    const none = {strength: 0, profitMargin: 0, bigPicture: 0, retracements: 0, time: 0, arrival: 0};

    test('rule 1.7: maximum inputs give 10 and minimum inputs give 0', () => {
        expect([ota.totalPoints(full), ota.totalPoints(none)]).toEqual([10, 0]);
    });

    test('rule 1.7: every total is an integer', () => {
        const input = {
            measures: {strengthAtr: 1.2, baseCandles: 4}, completed: 1, reward: 25, risk: 10, buy: true, curve: 'LOW',
            trend: 'SIDEWAYS', zone: demandZone(), opposing: [], arrivalTime: null
        };
        const enhancers = ota.scoreOta(input);
        expect(enhancers).toEqual({strength: 1, profitMargin: 1, bigPicture: 1, retracements: 1, time: 1, arrival: 1});
        expect(Number.isInteger(ota.totalPoints(enhancers))).toBe(true);
        expect(ota.OTA_ENHANCERS.length).toBe(6);
        expect(ota.OTA_MAX_SCORE).toBe(10);
    });
});

describe('rule 1.8 score to action', () => {
    test('rule 1.8: 10 and 9 are a limit entry, 8 a confirmation entry, 7 and 0 no trade', () => {
        expect([10, 9, 8, 7, 0].map((s) => ota.otaDecide(s))).toEqual([
            {accepted: true, entryMode: 'limit', reason: null}, {accepted: true, entryMode: 'limit', reason: null},
            {accepted: true, entryMode: 'confirmation', reason: null},
            {accepted: false, entryMode: null, reason: 'Score was too low'},
            {accepted: false, entryMode: null, reason: 'Score was too low'}]);
    });

    test('rule 1.8 (P1, P2): the minimum scores are otaLimitMinScore and otaConfirmMinScore', () => {
        const p = {otaLimitMinScore: 10, otaConfirmMinScore: 7};
        expect([10, 9, 7, 6].map((s) => ota.otaDecide(s, p).entryMode)).toEqual(['limit', 'confirmation',
            'confirmation', null]);
    });

    test('rule 1.8: decide follows the ota map under scoreMode ota and ignores the other minimums', () => {
        const p = createParams({scoreMode: 'ota', minOddsEnhancerScore: 10, seidenLimitMinScore: 10});
        expect([9, 8, 7].map((s) => oe.decide(s, p).entryMode)).toEqual(['limit', 'confirmation', null]);
    });

    test('rule 1.8: entryParams (the interface #422 reads) gives an 8 the confirmation mode, whatever entryMode says', () => {
        const p = createParams({scoreMode: 'ota', entryMode: 'limit'});
        expect(oe.entryParams(p, 8).entryMode).toBe('confirmation');
        expect(oe.entryParams(p, 9).entryMode).toBe('limit');
        expect(oe.entryParams(p, 7).entryMode).toBe('limit');
        expect(oe.entryParams(createParams({scoreMode: 'ota', entryMode: 'confirmation'}), 10).entryMode).toBe('limit');
    });
});

describe('rule 1.9 the 3:1 rule is separate', () => {
    test('rule 1.9: a 9 with 2.9R of room is a limit entry by the map and is not traded: RR was too low', () => {
        // Rule 1.2 gives 1 point at 2.9R; the other five enhancers are full: 1 + 2 + 2 + 2 + 1 + 1 = 9
        const enhancers = {strength: 2, profitMargin: ota.profitMarginPoints(2.9, 1), bigPicture: 2, retracements: 2,
            time: 1, arrival: 1};
        const p = createParams({scoreMode: 'ota'});
        expect(ota.totalPoints(enhancers)).toBe(9);
        expect(ota.otaDecide(9, p).entryMode).toBe('limit');
        const bracket = (room) => ({direction: 'buy', entry: {price: 100}, stop: {price: 99}, target: {price: 103},
            zoneTarget: 100 + room});
        expect(exits.rewardRiskCheck(bracket(2.9), p).pass).toBe(false);
        expect(exits.rewardRiskCheck(bracket(3), p).pass).toBe(true);
    });

    test('rule 1.9: the engine gives an ota setup with less than 3R of room the reason RR was too low', () => {
        // The demand zone (entry 92, stop 88 less the buffer) has the supply at 120 above it: far more than 3R. A
        // minimum of 8R of room is what turns that into a refusal
        const d = byZone(evaluateOta({minRewardRiskRatio: 8, takeProfitAtR: 3}), 'demand');
        expect([d.accepted, d.reason]).toEqual([false, 'RR was too low']);
    });
});

describe('rule 1.10 not scored', () => {
    test('rule 1.10: the ota enhancers have no time-of-day or stack input', () => {
        const keys = ota.OTA_ENHANCERS;
        expect(keys).toEqual(['strength', 'profitMargin', 'bigPicture', 'retracements', 'time', 'arrival']);
        expect(keys.some((k) => /day|stack|session/i.test(k))).toBe(false);
    });
});

describe('start-up refusals and parameters (P21)', () => {
    const check = (params, backtest = false) => assertScoringRules(createParams(params), backtest);
    const otaOk = {scoreMode: 'ota'};

    test('P21: ota starts with the defaults, with plan1 and with zone_target', () => {
        expect(() => check(otaOk)).not.toThrow();
        expect(() => check({...otaOk, exitPlan: 'plan1'})).not.toThrow();
        expect(() => check({...otaOk, exitPlan: 'zone_target'})).not.toThrow();
    });

    test('P21: ota refuses exitPlan plan2 with a clear error', () => {
        expect(() => check({...otaOk, exitPlan: 'plan2'})).toThrow(/scoreMode 'ota' refuses exitPlan 'plan2'/);
    });

    test('P21: ota requires exitRules spec', () => {
        expect(() => check({...otaOk, exitRules: 'legacy'}, true)).toThrow(/scoreMode 'ota' needs exitRules 'spec'/);
    });

    test('ota requires the spec scoring and the spec freshness', () => {
        expect(() => check({...otaOk, scoringRules: 'legacy'}, true)).toThrow(/needs scoringRules 'spec'/);
        expect(() => check({...otaOk, freshnessRules: 'legacy'}, true)).toThrow(/needs freshnessRules 'spec'/);
    });

    test('the other modes still accept plan2 and legacy exits', () => {
        expect(() => check({exitPlan: 'plan2'})).not.toThrow();
        expect(() => check({scoreMode: 'seiden', exitPlan: 'plan2'})).not.toThrow();
        expect(() => check({scoreMode: 'seiden', exitRules: 'legacy'}, true)).not.toThrow();
    });

    test('the ota keys are checked: order, range and type', () => {
        expect(() => check({...otaOk, otaLimitMinScore: 8, otaConfirmMinScore: 8})).toThrow(/otaLimitMinScore/);
        expect(() => check({...otaOk, otaLimitMinScore: 11})).toThrow(/otaLimitMinScore/);
        expect(() => check({...otaOk, otaConfirmMinScore: -1})).toThrow(/otaLimitMinScore/);
        expect(() => check({...otaOk, otaTimeMaxBars: 0})).toThrow(/otaTimeMaxBars/);
        expect(() => check({...otaOk, otaTimeMaxBars: 2.5})).toThrow(/otaTimeMaxBars/);
        expect(() => check({...otaOk, otaProfitFullR: 2, otaProfitPartR: 2})).toThrow(/otaProfitFullR/);
        expect(() => check({...otaOk, otaProfitPartR: 0})).toThrow(/otaProfitFullR/);
        expect(() => check({...otaOk, otaLimitMinScore: 10, otaConfirmMinScore: 7, otaTimeMaxBars: 3,
            otaProfitFullR: 4, otaProfitPartR: 2.5})).not.toThrow();
    });

    test('the ota keys are not checked, and not present, under the other modes', () => {
        expect(() => check({otaLimitMinScore: 1, otaConfirmMinScore: 5})).not.toThrow();
        expect(Object.keys(DEFAULT_PARAMS).filter((k) => k.startsWith('ota'))).toEqual([]);
    });

    test('the defaults of section 7: P1 9, P2 8, P3 6, P4 2, rule 1.2 full 3', () => {
        expect(OTA_DEFAULTS).toEqual({otaLimitMinScore: 9, otaConfirmMinScore: 8, otaTimeMaxBars: 6,
            otaProfitFullR: 3, otaProfitPartR: 2});
        expect(ota.otaTiers()).toEqual([[9, 'limit'], [8, 'confirmation']]);
        expect(ota.otaTiers({otaLimitMinScore: 10})).toEqual([[10, 'limit'], [8, 'confirmation']]);
    });

    test('the engine constructor refuses ota with plan2', () => {
        expect(() => new StrategyEngine({scoreMode: 'ota', exitPlan: 'plan2'})).toThrow(/refuses exitPlan 'plan2'/);
        expect(() => new StrategyEngine({scoreMode: 'ota'})).not.toThrow();
    });

    test('the trading logic refuses ota with plan2 at construction', () => {
        expect(() => makeLogic({logic: {params: {scoreMode: 'ota', exitPlan: 'plan2'}}})).toThrow(/plan2/);
    });
});

describe('the existing modes did not move', () => {
    test('threshold and seiden give the same decisions and scores as before', () => {
        const threshold = createParams({});
        const seiden = createParams({scoreMode: 'seiden'});
        expect([10, 9, 8, 7.5, 0].map((s) => oe.decide(s, threshold).entryMode)).toEqual(['limit', 'limit', 'limit',
            null, null]);
        expect([10, 9, 8.5, 8, 7.5, 0].map((s) => oe.decide(s, seiden).entryMode)).toEqual(['limit', 'limit',
            'confirmation', 'confirmation', null, null]);
        expect(oe.entryParams(threshold, 8)).toBe(threshold);
    });

    test('the default parameters carry no ota key, so no recorded parameter hash changes', () => {
        expect(JSON.stringify(DEFAULT_PARAMS)).not.toMatch(/ota[A-Z]/);
        expect(DEFAULT_PARAMS.scoreMode).toBe('threshold');
    });
});

// ---- Through the engines ----

const buildTrade = (price) => ({HTF: f.CURVE, LTF: f.TRADE, price: price});

function evaluateOta(params, itf = 'strongUp', trade = buildTrade(104), bars) {
    const engine = new StrategyEngine(Object.assign({scoreMode: 'ota'}, params));
    return engine.evaluate({
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: trade.HTF, ITF: f.TREND[itf], LTF: bars || trade.LTF},
        prices: {HTF: trade.price, ITF: trade.price, LTF: trade.price},
        now: f.NOW,
        orderTypes: ORDER_TYPES
    });
}

const byZone = (result, zone) => result.intents.find((i) => i.zone === zone);

describe('StrategyEngine under scoreMode ota', () => {
    test('rules 1.1 to 1.8: a buy from demand on an up trend scores the six enhancers and takes a limit', () => {
        const d = byZone(evaluateOta({}), 'demand');
        // Strength 15 over ATR 8; 28R over 4 is 7R; curve EQUAL scores 0 and trend UP 1; no visit; 4 candles; no
        // supply formed after the leg-out
        expect(d.bracketOrder.oddsEnhancer).toEqual({strength: 2, profitMargin: 2, bigPicture: 1, retracements: 2,
            time: 1, arrival: 1});
        expect([d.score, d.accepted, d.entryMode, d.reason]).toEqual([9, true, 'limit', null]);
    });

    test('rule 1.3 and 1.6: a sell on a sideways trend scores no big picture and a stair-step arrival', () => {
        const s = byZone(evaluateOta({}, 'sideways'), 'supply');
        expect(s.bracketOrder.oddsEnhancer).toEqual({strength: 2, profitMargin: 2, bigPicture: 0, retracements: 2,
            time: 1, arrival: 0});
        expect([s.score, s.accepted, s.entryMode, s.reason]).toEqual([7, false, null, 'Score was too low']);
    });

    test('rule 1.4: a confirmation entry on the first return to a fresh zone scores 2 for retracements, not 1', () => {
        // The TRADE series plus a boring bar that dips into the demand zone (low 90, zone 88 to 92) and closes at 93.5:
        // a confirming bar, and the first visit. Under the threshold scoring that visit scores freshness 1.5
        const confirming = f.TRADE.concat([f.bar(13, 93, 95, 90, 93.5)]);
        const trade = {HTF: f.CURVE, LTF: confirming, price: 93.5};
        const withOta = byZone(evaluateOta({otaConfirmMinScore: 0, otaLimitMinScore: 10}, 'strongUp', trade), 'demand');
        expect(withOta.bracketOrder.oddsEnhancer.retracements).toBe(2);
        expect(withOta.entryMode).toBe(ota.otaDecide(withOta.score, createParams({scoreMode: 'ota'})).entryMode);
        const seiden = new StrategyEngine({scoreMode: 'seiden', seidenLimitMinScore: 10, seidenConfirmMinScore: 0})
            .evaluate({timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
                bars: {HTF: f.CURVE, ITF: f.TREND.strongUp, LTF: confirming},
                prices: {HTF: 93.5, ITF: 93.5, LTF: 93.5}, now: f.NOW, orderTypes: ORDER_TYPES});
        expect(byZone(seiden, 'demand').bracketOrder.oddsEnhancer.freshness).toBe(1.5);
    });

    test('rule 1.4: a visit that has ended before the traded one counts as a retracement', () => {
        // A wick into the zone at bar 13, back out above it at bar 14: one completed visit, none in progress. The
        // setup is a limit entry at the proximal line, so the visit being traded has not started
        const bars = f.TRADE.concat([f.bar(13, 93, 95, 90, 93.5), f.bar(14, 100, 102, 99, 101)]);
        const d = byZone(evaluateOta({otaConfirmMinScore: 0, otaLimitMinScore: 1}, 'strongUp',
            {HTF: f.CURVE, LTF: bars, price: 101}), 'demand');
        expect(d.bracketOrder.oddsEnhancer.retracements).toBe(1);
        expect(d.entryMode).toBe('limit');
    });

    test('rule 1.6: a visit in progress sets the arrival, and no zone formed before it means a sharp return', () => {
        const confirming = f.TRADE.concat([f.bar(13, 93, 95, 90, 93.5)]);
        const d = byZone(evaluateOta({otaConfirmMinScore: 0, otaLimitMinScore: 10, entryMode: 'confirmation'},
            'strongUp', {HTF: f.CURVE, LTF: confirming, price: 93.5}), 'demand');
        expect(d.bracketOrder.oddsEnhancer.arrival).toBe(1);
    });

    test('the same series under threshold and under seiden still scores the four enhancers', () => {
        const d = byZone(new StrategyEngine().evaluate({timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
            bars: {HTF: f.CURVE, ITF: f.TREND.sideways, LTF: f.TRADE}, prices: {HTF: 104, ITF: 104, LTF: 104},
            now: f.NOW, orderTypes: ORDER_TYPES}), 'demand');
        expect(Object.keys(d.bracketOrder.oddsEnhancer)).toEqual(['freshness', 'strength', 'time', 'profitZone']);
    });
});

describe('TradingLogic under scoreMode ota', () => {
    function run(params, itf = 'strongUp') {
        const {tl} = makeLogic({bars: {[HTF]: f.CURVE, [ITF]: f.TREND[itf], [LTF]: f.TRADE}, price: 104,
            logic: {params: Object.assign({scoreMode: 'ota'}, params)}});
        const decisions = [];
        tl.onDecision = (d) => decisions.push(d);
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        return {tl, decisions};
    }

    test('the enhancers, the score and the entry mode match the engine', () => {
        const {decisions} = run({});
        const engineD = byZone(evaluateOta({}), 'demand');
        const d = decisions.find((x) => x.zone === 'demand');
        expect(d.oddsEnhancer).toEqual(engineD.bracketOrder.oddsEnhancer);
        expect(d.oddsEnhancerScore).toBe(engineD.score);
        expect(d.entryMode).toBe('limit');
    });

    test('a score under the limit minimum takes no order', () => {
        const {tl, decisions} = run({otaLimitMinScore: 10, otaConfirmMinScore: 10 - 1});
        expect(decisions.filter((x) => x.zone === 'demand' && x.entryMode === 'limit')).toEqual([]);
        expect(tl.mayConfirmEntries()).toBe(true);
    });

    test('ota keeps every bar and keeps the confirmation trackers', () => {
        const {tl} = run({});
        expect(tl.usesBoundedBars()).toBe(false);
        expect(tl.mayConfirmEntries()).toBe(true);
        const other = makeLogic({logic: {params: {scoreMode: 'seiden'}}}).tl;
        expect(other.usesBoundedBars()).toBe(true);
    });
});

describe('re-scoring a queued bracket under ota (rule 1.4)', () => {
    function managerWith(visits, inVisit, resting, scoredVisits = 0) {
        const {tl} = makeLogic({logic: {params: {scoreMode: 'ota'}}});
        const manager = tl.tradeManager;
        const enhancers = {strength: 2, profitMargin: 2, bigPicture: 1, retracements: 2, time: 1, arrival: 1};
        manager._scored.set('uid', {enhancers: enhancers, timeframe: LTF, zoneKey: 1, visits: scoredVisits});
        tl.getZoneFreshness = () => ({visits: visits, inVisit: inVisit});
        return manager.rescore('uid', resting);
    }

    test('a first visit in progress is the traded one: the score keeps its 2 retracement points', () => {
        expect(managerWith(1, true, true).score).toBe(9);
        expect(managerWith(1, true, false).score).toBe(9);
    });

    test('a completed first visit scores 1 retracement point', () => {
        expect(managerWith(1, false, false).score).toBe(8);
    });

    test('two completed visits score 0 retracement points', () => {
        expect(managerWith(2, false, false).score).toBe(7);
    });

    test('a zone the engine no longer holds is never traded', () => {
        const {tl} = makeLogic({logic: {params: {scoreMode: 'ota'}}});
        tl.tradeManager._scored.set('uid', {enhancers: {}, timeframe: LTF, zoneKey: 1, visits: 0});
        tl.getZoneFreshness = () => null;
        expect(tl.tradeManager.rescore('uid', false).score).toBe(-Infinity);
    });
});

describe('scoreSetup reads the bars of a visit in progress', () => {
    test('with a visit in progress the arrival time is the first bar of that visit', () => {
        const zone = demandZone();
        const bars = [f.bar(13, 105, 106, 103, 104), f.bar(14, 103, 104, 99.5, 100.5)];
        const supply = [f.bar(14, 108, 109, 107, 108)];
        // Formed on the arrival bar itself: not before it, so the return was not stair-step
        const sharp = ota.scoreSetup({zone: zone, measures: {strengthAtr: 2, baseCandles: 2}, visits: 1,
            tracker: {inVisit: true}, reward: 30, risk: 10, buy: true, curve: 'LOW', trend: 'UP',
            opposing: [supply], source: {from: () => bars}}, {freshnessTouch: 'wick'});
        expect(sharp).toEqual({strength: 2, profitMargin: 2, bigPicture: 2, retracements: 2, time: 1, arrival: 1});
        const stair = [f.bar(13, 108, 109, 107, 108)];
        const stepped = ota.scoreSetup({zone: zone, measures: {strengthAtr: 2, baseCandles: 2}, visits: 1,
            tracker: {inVisit: true}, reward: 30, risk: 10, buy: true, curve: 'LOW', trend: 'UP',
            opposing: [stair], source: {from: () => bars}}, {freshnessTouch: 'wick'});
        expect(stepped.arrival).toBe(0);
    });

    test('the visit counter and the arrival agree on what a visit is', () => {
        const zone = demandZone();
        const bars = [f.bar(14, 103, 104, 99.5, 100.5)];
        expect(freshness.countVisits(zone, bars.map((b) => Object.assign({}, b)), {freshnessTouch: 'wick',
            excitingBodyFraction: 0.5})).toBe(1);
        expect(ota.visitStartTime(zone, bars, {freshnessTouch: 'wick'})).toBe(bars[0].time);
    });
});
