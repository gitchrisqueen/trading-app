/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): trade selection (determineTrades, getTradeOrder,
// getOpposingZone, getOddEnhancers, getLegsOut, getBORRratio).
// TRADE fixture at price 104: supply base bars 2-3 (bodies 120-121), demand base bars 7-10
// (bodies 91-92). A buy from the demand has stop 91, entry 92 and target 120.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF, ITF, LEGACY_RULES, LEGACY_SCORING, ZONE_LINE_EXITS} =
    require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const SUPPLY_BASE = f.TRADE.slice(2, 4);
const DEMAND_BASE = f.TRADE.slice(7, 11);

// The brackets here sit on the zone lines (ZONE_LINE_EXITS): this file tests trade selection, not the T23 exits
function tradeLogic(price = f.TRADE_PRICE, logic) {
    logic = Object.assign({}, logic, {params: Object.assign({}, ZONE_LINE_EXITS, logic && logic.params)});
    const {tl, connector} = makeLogic({bars: {[LTF]: f.TRADE, [ITF]: f.TRADE}, price: price, logic: logic});
    tl.assessTimeFrame(LTF);
    tl.assessTimeFrame(ITF);
    return {tl, connector};
}

function bracketSummary(bo) {
    return {direction: bo.direction, stop: bo.stop.price, entry: bo.entry.price, target: bo.target.price,
        entryType: bo.entry.orderType, stopType: bo.stop.orderType, targetType: bo.target.orderType};
}

describe('getOpposingZone', () => {
    test('for a demand zone, returns the latest supply that started before it', () => {
        const {tl} = tradeLogic();
        expect(tl.getOpposingZone(LTF, DEMAND_BASE)[0].time).toBe(f.TRADE[2].time);
    });

    test('for a supply zone with only a newer demand, still returns that newer demand', () => {
        // The do/while returns the last zone popped even when it is not older than the zone
        const {tl} = tradeLogic();
        expect(tl.getOpposingZone(LTF, SUPPLY_BASE)[0].time).toBe(f.TRADE[7].time);
    });

    test('returns false when there is no opposing zone', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        expect(tl.getOpposingZone(LTF, f.DBR_BASE)).toBe(false);
    });

    test('returns false when the timeframe has no zone map', () => {
        const {tl} = makeLogic({price: 105});
        expect(tl.getOpposingDemandZone(LTF, SUPPLY_BASE)).toBe(false);
        expect(tl.getOpposingSupplyZone(LTF, DEMAND_BASE)).toBe(false);
    });
});

describe('getLegsOut', () => {
    test('returns the run of exciting bars after the base', () => {
        const {tl} = tradeLogic();
        expect(tl.getLegsOut(DEMAND_BASE, LTF).map((b) => b.time)).toEqual([f.TRADE[11].time, f.TRADE[12].time]);
    });

    test('stops at the first boring bar after the leg-out (multi-bar leg-out)', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_MULTI_LEG_OUT}, price: 120});
        expect(tl.getLegsOut(f.DBR_BASE, LTF).map((b) => (b.time - f.T0) / f.MINUTE)).toEqual([4, 5, 6]);
    });

    test('returns false when no exciting bar follows', () => {
        const bars = f.DBR.slice(0, 4);
        const {tl} = makeLogic({bars: {[LTF]: bars}, price: 120});
        expect(tl.getLegsOut(f.DBR_BASE, LTF)).toBe(false);
    });
});

describe('getOddEnhancers', () => {
    test('scores the demand base of the trade series (T21: the entry zone)', () => {
        // Freshness 3 (no visit), strength 2 (leg-out 91 to 106 is 15, ATR at bar 10 is 88 / 11 = 8, 1.875 times),
        // time 1 (4 base candles), profit zone 3 (reward 120 - 92 = 28 over risk 92 - 91 = 1)
        const {tl} = tradeLogic();
        expect(tl.getOddEnhancers(DEMAND_BASE, LTF)).toEqual({freshness: 3, strength: 2, time: 1, profitZone: 3});
    });

    test('time: 3 or fewer candles is 2, 4 to 6 is 1, more than 6 is 0', () => {
        const {tl} = tradeLogic();
        const base = (n) => Array.from({length: n}, (_, i) => f.TRADE[7 + (i % 4)]);
        expect([3, 4, 6, 7].map((n) => tl.getOddEnhancers(base(n), LTF).time)).toEqual([2, 1, 1, 0]);
    });

    test('freshness (T20): no visit is 3, one visit is 1.5, two or more is 0', () => {
        const twoVisits = f.DBR_FULL_RETEST.concat([
            f.bar(9, 102, 110, 101, 109), f.bar(10, 93, 93.5, 89, 92), f.bar(11, 92, 103, 91, 102)]);
        const scores = [f.DBR, f.DBR.concat([f.bar(6, 93, 93.5, 89, 92)]), f.DBR_FULL_RETEST, twoVisits].map((bars) => {
            const {tl} = makeLogic({bars: {[LTF]: bars}, price: 110});
            return tl.getOddEnhancers(f.DBR_BASE, LTF).freshness;
        });
        expect(scores).toEqual([3, 1.5, 1.5, 0]);
    });

    test('profit zone (T21): the reward of this trade over its risk, not the HTF number', () => {
        const {tl} = tradeLogic();
        // The HTF numbers that scored 0 before T21 change nothing now
        tl.htfReward = 1;
        tl.htfRisk = 11;
        expect(tl.getOddEnhancers(DEMAND_BASE, LTF).profitZone).toBe(3);
        tl.htfReward = 3;
        tl.htfRisk = 1;
        expect(tl.getOddEnhancers(DEMAND_BASE, LTF).profitZone).toBe(3);
    });

    test('strength (T21): a 30-point leg-out after 2-point bars scores 2 (ATR, not an angle)', () => {
        // DBR_MULTI_LEG_OUT: the leg-out range is far above 1.5 x ATR(14)
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_MULTI_LEG_OUT}, price: 120});
        expect(tl.getOddEnhancers(f.DBR_BASE, LTF).strength).toBe(2);
    });
});

describe('getOddEnhancers, legacy scoring (scoringRules legacy, backtest only)', () => {
    test('profit zone: HTF reward / risk of 3 or more is 3, 2 or more is 1.5, else 0', () => {
        const {tl} = tradeLogic(f.TRADE_PRICE, LEGACY_SCORING);
        const score = (reward, risk) => {
            tl.htfReward = reward;
            tl.htfRisk = risk;
            return tl.getOddEnhancers(DEMAND_BASE, LTF).profitZone;
        };
        expect([score(3, 1), score(2, 1), score(1.9, 1), score(1, 11)]).toEqual([3, 1.5, 0, 0]);
    });

    test('legacy strength is 0 even for a 30-point leg-out (the angle divides price by milliseconds)', () => {
        // Pinned as before T21: the angle is atan(price / milliseconds), always about 0 degrees, and the height uses
        // legEnd.low where legEnd.high is meant.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_MULTI_LEG_OUT}, price: 120, logic: LEGACY_SCORING});
        expect(tl.getOddEnhancers(f.DBR_BASE, LTF).strength).toBe(0);
    });

    test('legacy strength reaches 2 only when the time step is tiny', () => {
        // with 1 ms between leg bars the "angle" is steep
        const legs = [f.bar(0, 92, 94, 89, 91), f.bar(1, 91, 93, 88, 92),
            {time: f.T0 + 2 * f.MINUTE, open: 92, high: 102, low: 91, close: 101},
            {time: f.T0 + 2 * f.MINUTE + 1, open: 101, high: 112, low: 100, close: 111}];
        const {tl} = makeLogic({bars: {[LTF]: legs}, price: 120, logic: LEGACY_SCORING});
        expect(tl.getOddEnhancers(legs.slice(0, 2), LTF).strength).toBe(2);
    });

    test('the legacy minimum is 7 and the new default is not used', () => {
        const {tl} = makeLogic({logic: LEGACY_SCORING});
        expect([tl.params.legacyMinOddsEnhancerScore, tl.minOddsEnhancerScore]).toEqual([7, 8]);
    });
});

describe('getTradeOrder', () => {
    test('a demand zone gives a buy bracket to the opposing supply', () => {
        const {tl} = tradeLogic();
        const order = tl.getTradeOrder(DEMAND_BASE, LTF);
        expect(order.entryZoneTimeStampMilli).toBe(f.TRADE[7].time);
        expect(order.targetZoneTimeStampMilli).toBe(f.TRADE[2].time);
        expect(bracketSummary(order.bracketOrder)).toEqual({direction: 'buy', stop: 91, entry: 92, target: 120,
            entryType: 'buy_limit', stopType: 'sell_stop_market', targetType: 'sell_limit'});
    });

    test('a supply zone gives a sell bracket', () => {
        const {tl} = tradeLogic();
        const order = tl.getTradeOrder(SUPPLY_BASE, LTF);
        expect(bracketSummary(order.bracketOrder)).toEqual({direction: 'sell', stop: 121, entry: 120, target: 92,
            entryType: 'sell_limit', stopType: 'buy_stop_market', targetType: 'buy_limit'});
    });

    test('a zone with zero height gives no order', () => {
        const flat = [f.bar(0, 100, 101, 99, 100), f.bar(1, 100, 101, 99, 100)];
        const {tl} = tradeLogic();
        expect(tl.getTradeOrder(flat, LTF)).toBe(false);
    });

    test('a zone with no opposing zone gives no order', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        expect(tl.getTradeOrder(f.DBR_BASE, LTF)).toBe(false);
    });

    test('odds enhancers are scored on the entry zone (T21)', () => {
        // The entry (demand) base has 4 candles, time score 1. The opposing supply base has 2 candles (time 2), which
        // is what the order carried before T21. Strength 2: the entry zone's leg-out is 15 against an ATR of 8.
        const {tl} = tradeLogic();
        expect(tl.getTradeOrder(DEMAND_BASE, LTF).bracketOrder.oddsEnhancer).toEqual(
            {freshness: 3, strength: 2, time: 1, profitZone: 3});
    });

    test('legacy scoring still scores the opposing zone (pinned, backtest only)', () => {
        const {tl} = tradeLogic(f.TRADE_PRICE, LEGACY_SCORING);
        expect(tl.getTradeOrder(DEMAND_BASE, LTF).bracketOrder.oddsEnhancer).toEqual(
            {freshness: 3, strength: 0, time: 2, profitZone: 0});
    });
});

describe('getBORRratio', () => {
    test('reward 28, risk 1 is 28', () => {
        const {tl} = tradeLogic();
        expect(tl.getBORRratio(tl.getTradeOrder(DEMAND_BASE, LTF).bracketOrder)).toBe(28);
    });

    test('the ratio is not floored (T18): reward 25 over risk 10 is 2.5', () => {
        // The old code floored it to 2. Pinned as fixed.
        const {tl} = makeLogic();
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 90, 100, 125, {});
        expect(tl.getBORRratio(bo)).toBe(2.5);
    });

    test('a 2.9 ratio no longer reads as 2, and stays below the 3.0 minimum', () => {
        const {tl} = makeLogic();
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 90, 100, 129, {});
        expect(tl.getBORRratio(bo)).toBeCloseTo(2.9, 12);
        expect(tl.getBORRratio(bo) >= tl.minRewardRiskRatio).toBe(false);
    });

    test('risk and reward are absolute distances from the entry', () => {
        const {tl} = makeLogic();
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().SELL, 110, 100, 70, {});
        expect([tl.getBORisk(bo), tl.getBOReward(bo), tl.getBORRratio(bo)]).toEqual([10, 30, 3]);
    });
});

describe('determineTrades', () => {
    function decide(curve, trend, highScore) {
        const {tl} = tradeLogic();
        tl.curve = tl.curvePlacements[curve];
        tl.trend = tl.trends[trend];
        if (highScore) {
            // Before T21 these HTF numbers made the profit zone 3. The profit zone is per trade now, so they change
            // nothing; they stay to show that.
            tl.htfReward = 3;
            tl.htfRisk = 1;
        }
        tl.determineTrades();
        return [...tl.getQueuedOrders().entries()].map(([uid, bo]) => [uid, bo.direction]);
    }

    // T19: the stop is the distal line, the extreme wick of the base and the first leg-out candle.
    // Buy: lows of bars 7-10 and 11 are 88, 89, 88.5, 89, 91, so 88. Sell: highs of bars 2-3 and 4 are 123, 124,
    // 121, so 124. (Before T19 the stops were the body edges, 91 and 121.)
    const BUY_LTF = 'S:88|E:92|T:120|1700000160|1700000460';
    const SELL_LTF = 'S:124|E:120|T:92|1700000460|1700000160';

    test('a score below the minimum queues nothing', () => {
        // The buy scores 3 + 2 + 1 + 3 = 9 (T21); a minimum of 10 refuses it
        const {tl} = tradeLogic();
        tl.curve = tl.curvePlacements.EQUAL;
        tl.trend = tl.trends.UP;
        tl.minOddsEnhancerScore = 10;
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('the same buy is queued at the default minimum of 8', () => {
        expect(decide('EQUAL', 'UP', false)).toEqual([[BUY_LTF, 'buy']]);
    });

    test('an R:R below 3 queues nothing', () => {
        const {tl} = tradeLogic();
        tl.curve = tl.curvePlacements.EQUAL;
        tl.trend = tl.trends.UP;
        tl.htfReward = 3;
        tl.htfRisk = 1;
        tl.minRewardRiskRatio = 29;
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test.each([
        ['HIGH', 'UP', [['LTF supply', 'sell']]],
        ['HIGH', 'STRONGUP', [['LTF supply', 'sell']]],
        ['HIGH', 'SIDEWAYS', [['LTF supply', 'sell']]],
        ['HIGH', 'DOWN', [['LTF supply', 'sell']]],
        ['EQUAL', 'UP', [['LTF demand', 'buy']]],
        ['EQUAL', 'SIDEWAYS', [['LTF demand', 'buy'], ['LTF supply', 'sell']]],
        ['EQUAL', 'STRONGDOWN', [['LTF supply', 'sell']]],
        ['LOW', 'UP', [['LTF demand', 'buy']]],
        ['LOW', 'SIDEWAYS', [['LTF demand', 'buy']]],
        ['LOW', 'DOWN', [['LTF demand', 'buy']]]
    ])('curve %s, trend %s queues %j', (curve, trend, expected) => {
        // Every cell reads the LTF zone (image5; spec section 12 item 13)
        const uids = {'LTF supply': SELL_LTF, 'LTF demand': BUY_LTF};
        expect(decide(curve, trend, true)).toEqual(expected.map(([zone, dir]) => [uids[zone], dir]));
    });

    test('a queued order is not queued twice', () => {
        const {tl} = tradeLogic();
        tl.curve = tl.curvePlacements.EQUAL;
        tl.trend = tl.trends.UP;
        tl.htfReward = 3;
        tl.htfRisk = 1;
        tl.determineTrades();
        const first = tl.getQueuedOrders().get(BUY_LTF);
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(1);
        expect(tl.getQueuedOrders().get(BUY_LTF)).toBe(first);
    });

    test('High + Up sells the LTF supply, not the ITF supply: with no ITF supply the LTF sell is still queued', () => {
        // Fixed by T22. Before it, the High + Up cell read the ITF supply (see the legacy test below)
        const {tl} = tradeLogic();
        tl.zoneMap.set(ITF, tl.getZoneTypes());
        tl.curve = tl.curvePlacements.HIGH;
        tl.trend = tl.trends.UP;
        tl.htfReward = 3;
        tl.htfRisk = 1;
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(1);
        expect([...tl.getQueuedOrders().values()][0].direction).toBe('sell');
    });

    test('legacy rules: High + Up uses the ITF zone, so with no ITF supply nothing is queued', () => {
        const {tl} = tradeLogic(f.TRADE_PRICE, LEGACY_RULES);
        tl.zoneMap.set(ITF, tl.getZoneTypes());
        tl.curve = tl.curvePlacements.HIGH;
        tl.trend = tl.trends.UP;
        tl.htfReward = 3;
        tl.htfRisk = 1;
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(0);
    });
});

describe('spec rules (T21)', () => {
    // Spec section 9: freshness, strength and time are scored on the entry zone.
    test('odds enhancers on a trade are scored on the entry zone (4-candle base: time 1)', () => {
        const {tl} = tradeLogic();
        expect(tl.getTradeOrder(DEMAND_BASE, LTF).bracketOrder.oddsEnhancer.time).toBe(1);
    });

    // Spec section 9: profit zone is scored per trade (reward 28 R here, so 3).
    test('profit zone is scored from the trade reward in units of its risk', () => {
        const {tl} = tradeLogic();
        expect(tl.getTradeOrder(DEMAND_BASE, LTF).bracketOrder.oddsEnhancer.profitZone).toBe(3);
    });

    // Spec section 9: leg-out range of at least 1.5 x ATR(14) scores 2.
    test('a 30-point leg-out after 2-point bars scores strength 2', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_MULTI_LEG_OUT}, price: 120});
        expect(tl.getOddEnhancers(f.DBR_BASE, LTF).strength).toBe(2);
    });

    // Spec section 9: the default minimum score is 8.
    test('the default minimum odds-enhancer score is 8', () => {
        const {tl} = makeLogic();
        expect(tl.minOddsEnhancerScore).toBe(8);
    });
});
