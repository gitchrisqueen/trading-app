/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// T23 (issue #68): the exit plans, the stop moves (breakeven and the technical trail), the stop buffer, the entry
// modes and the missed-entry rule (src/engine/exits.js), and how they combine with the order state machine of the
// TradeManager: partial fills, a rejected stop edit, a failed cancel and a restart. Every entry fill must still end
// with protective legs or a closed position, and a stop must only ever move toward profit, never to or past price.

const exits = require('../src/engine/exits');
const {createParams, DEFAULT_PARAMS} = require('../src/engine/params');
const TradingLogic = require('../src/tradinglogic');
const StrategyEngine = require('../src/engine/strategyengine');
const {runBacktest} = require('../src/backtest/runner');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {scenarioStore, TIMEFRAMES, INSTRUMENT: BT_INSTRUMENT} = require('./fixtures/backtest-scenario');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF: H_LTF} = require('./fixtures/harness');

const TICK = 0.5;
const p = (overrides) => createParams(overrides);

// ---------------------------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------------------------

describe('parameters', () => {
    test('defaults: spec rules, Plan #1, trail off, limit entry, buffer 2 ticks or 0.1 ATR, missed at 1/3', () => {
        expect(DEFAULT_PARAMS).toMatchObject({exitRules: 'spec', exitPlan: 'plan1', breakevenAtR: null,
            takeProfitAtR: null, trailMode: 'off', entryMode: 'limit', entryOffsetTicks: 0, stopBufferTicks: 2,
            stopBufferAtr: 0.1, minStopDistanceTicks: 2, missedEntryFraction: 1 / 3});
        expect(() => exits.assertExitRules(p(), false)).not.toThrow();
    });

    test('legacy exit rules are refused outside a backtest and allowed in one', () => {
        expect(() => exits.assertExitRules(p({exitRules: 'legacy'}), false)).toThrow(/backtest comparison only/);
        expect(() => exits.assertExitRules(p({exitRules: 'legacy'}), true)).not.toThrow();
        expect(() => new TradingLogic(makeLogic().connector, false, {params: {exitRules: 'legacy'}}))
            .toThrow(/exitRules 'legacy'/);
        expect(() => new StrategyEngine({exitRules: 'legacy'})).toThrow(/exitRules 'legacy'/);
        expect(() => new StrategyEngine({exitRules: 'legacy'}, {backtest: true})).not.toThrow();
    });

    test('the live start-up refuses legacy exit rules set after construction', async () => {
        const {tl} = makeLogic();
        tl.params.exitRules = 'legacy';
        await expect(tl.init()).rejects.toThrow(/exitRules 'legacy'/);
    });

    test.each([
        [{exitRules: 'old'}, /exitRules must be/],
        [{exitPlan: 'plan3'}, /exitPlan must be/],
        [{trailMode: 'points'}, /trailMode must be/],
        [{entryMode: 'zone'}, /entryMode must be/],
        [{breakevenAtR: 0}, /breakevenAtR/],
        [{takeProfitAtR: -1}, /takeProfitAtR/],
        [{stopBufferTicks: -1}, /stopBufferTicks/],
        [{stopBufferAtr: NaN}, /stopBufferAtr/],
        [{minStopDistanceTicks: 'x'}, /minStopDistanceTicks/],
        [{entryOffsetTicks: -2}, /entryOffsetTicks/],
        [{confirmationMaxSlipR: -0.1}, /confirmationMaxSlipR/],
        [{missedEntryFraction: 0}, /missedEntryFraction/],
        [{missedEntryFraction: 1.5}, /missedEntryFraction/]
    ])('%j is refused', (overrides, message) => {
        expect(() => exits.assertExitRules(p(overrides), true)).toThrow(message);
    });

    test('plan levels: Plan #1 2R and 3R, Plan #2 1R and 2R, zone target none; overrides win', () => {
        expect(exits.planLevels(p())).toEqual({breakevenAtR: 2, takeProfitAtR: 3});
        expect(exits.planLevels(p({exitPlan: 'plan2'}))).toEqual({breakevenAtR: 1, takeProfitAtR: 2});
        expect(exits.planLevels(p({exitPlan: 'zone_target'}))).toEqual({breakevenAtR: null, takeProfitAtR: null});
        expect(exits.planLevels(p({breakevenAtR: 1.5, takeProfitAtR: 4}))).toEqual(
            {breakevenAtR: 1.5, takeProfitAtR: 4});
    });
});

describe('stop buffer and entry', () => {
    test('rounding to the tick: a price on the tick stays, others go the given way', () => {
        expect(exits.roundToTick(86.7, TICK, 'down')).toBe(86.5);
        expect(exits.roundToTick(86.7, TICK, 'up')).toBe(87);
        expect(exits.roundToTick(0.1 + 0.2 + 86.7, TICK, 'down')).toBe(87);
        expect(exits.roundToTick(87, TICK, 'up')).toBe(87);
        expect(exits.roundToTick(86.7, 0, 'down')).toBe(86.7);
    });

    test('buffer = max(2 ticks, 0.1 x ATR): the tick term wins on a small ATR, the ATR term on a large one', () => {
        // 2 x 0.5 = 1 against 0.1 x 5 = 0.5: 1
        expect(exits.stopBuffer(p(), TICK, 5)).toBe(1);
        // 1 against 0.1 x 13 = 1.3: 1.3
        expect(exits.stopBuffer(p(), TICK, 13)).toBeCloseTo(1.3, 12);
        // An unknown ATR leaves the tick term
        expect(exits.stopBuffer(p(), TICK, NaN)).toBe(1);
        expect(exits.stopBuffer(p({stopBufferTicks: 0, stopBufferAtr: 0}), TICK, 13)).toBe(0);
    });

    test('the stop sits beyond the distal line, rounded away from the entry', () => {
        // Buy: 88 - 1.3 = 86.7, rounded down to 86.5. Sell: 111 + 1.3 = 112.3, rounded up to 112.5
        expect(exits.bufferedStop('buy', 88, p(), TICK, 13)).toBe(86.5);
        expect(exits.bufferedStop('sell', 111, p(), TICK, 13)).toBe(112.5);
        // Buffer 1 exactly: 87 and 112
        expect(exits.bufferedStop('buy', 88, p(), TICK, 0)).toBe(87);
        expect(exits.bufferedStop('sell', 111, p(), TICK, 0)).toBe(112);
    });

    test('the limit entry is the proximal line, moved toward price by entryOffsetTicks', () => {
        expect(exits.limitEntry('buy', 92, p(), TICK)).toBe(92);
        expect(exits.limitEntry('buy', 92, p({entryOffsetTicks: 2}), TICK)).toBe(93);
        expect(exits.limitEntry('sell', 108, p({entryOffsetTicks: 2}), TICK)).toBe(107);
    });

    test('targets: 3R, 2R or the opposing zone, rounded toward the entry', () => {
        expect(exits.planTarget('buy', 92, 88, 120, p(), TICK)).toBe(104);
        expect(exits.planTarget('buy', 92, 88, 120, p({exitPlan: 'plan2'}), TICK)).toBe(100);
        expect(exits.planTarget('buy', 92, 88, 120, p({exitPlan: 'zone_target'}), TICK)).toBe(120);
        expect(exits.planTarget('sell', 120, 123, 92, p(), TICK)).toBe(111);
        // Risk 1.3: 3R = 3.9, so 95.9 rounds down to 95.5 (a buy target toward the entry)
        expect(exits.planTarget('buy', 92, 90.7, 120, p(), TICK)).toBe(95.5);
        expect(exits.planTarget('sell', 92, 93.3, 50, p(), TICK)).toBe(88.5);
    });

    test('applySpecPlan: entry, buffered stop and plan target on a bracket built on the zone lines', () => {
        const bo = {direction: 'buy', entry: {price: 92}, stop: {price: 88}, target: {price: 120}};
        exits.applySpecPlan(bo, p(), {tick: TICK, atr: 0});
        // Stop 87 (buffer 1), risk 5, 3R = 15, target 107; the opposing zone 120 is kept for the R:R filter
        expect([bo.entry.price, bo.stop.price, bo.target.price, bo.zoneTarget]).toEqual([92, 87, 107, 120]);
    });
});

describe('reward-to-risk filter', () => {
    const bracket = (zoneTarget, direction = 'buy') => ({direction, entry: {price: 92}, stop: {price: 88},
        target: {price: 0}, zoneTarget});

    test('Plan #1 and the zone target need 3R of room to the opposing zone', () => {
        expect(exits.rewardRiskCheck(bracket(104), p())).toMatchObject({rr: 3, required: 3, pass: true});
        expect(exits.rewardRiskCheck(bracket(103.5), p()).pass).toBe(false);
        expect(exits.rewardRiskCheck(bracket(104), p({exitPlan: 'zone_target'})).pass).toBe(true);
        // A take-profit override above the minimum needs that much room
        expect(exits.rewardRiskCheck(bracket(108), p({takeProfitAtR: 5})).pass).toBe(false);
    });

    test('Plan #2 is the explicit exception: 2R of room is enough (spec item 21)', () => {
        expect(exits.rewardRiskCheck(bracket(100), p({exitPlan: 'plan2'}))).toMatchObject({required: 2, pass: true});
        expect(exits.rewardRiskCheck(bracket(99.5), p({exitPlan: 'plan2'})).pass).toBe(false);
    });

    test('an opposing zone on the wrong side of the entry is negative room, never a pass', () => {
        expect(exits.rewardRiskCheck(bracket(80), p({exitPlan: 'plan2'})).pass).toBe(false);
        expect(exits.rewardRiskCheck({direction: 'sell', entry: {price: 92}, stop: {price: 96}, target: {price: 0},
            zoneTarget: 120}, p({exitPlan: 'plan2'})).pass).toBe(false);
    });
});

// A long: entry 10000, planned stop 9900 (R = 100). A short: entry 10000, stop 10100.
const LONG = {direction: 'buy', entry: 10000, initialStop: 9900};
const SHORT = {direction: 'sell', entry: 10000, initialStop: 10100};

/**
 * Walk a price path through nextStop the way the TradeManager does on each poll (best price kept, the stop
 * updated when a move is returned). Returns the stop after each step.
 */
function walk(trade, path, params, currentStop = trade.initialStop) {
    let best;
    const stops = [];
    for (const price of path) {
        best = exits.favourable(trade.direction, best, price);
        const next = exits.nextStop(Object.assign({}, trade, {currentStop, price, best}), params, TICK);
        if (next) {
            // Every move is toward profit and on the losing side of price
            expect(trade.direction === 'buy' ? next.stop > currentStop : next.stop < currentStop).toBe(true);
            expect(trade.direction === 'buy' ? next.stop < price : next.stop > price).toBe(true);
            currentStop = next.stop;
        }
        stops.push(currentStop);
    }
    return stops;
}

describe('exit plans along price paths (R = 100)', () => {
    test('Plan #1: 1R then reverse leaves the stop; 2R moves it to the entry; it stays after a reversal', () => {
        expect(walk(LONG, [10050, 10100, 10000, 9950], p())).toEqual([9900, 9900, 9900, 9900]);
        expect(walk(LONG, [10100, 10200, 10150, 10050], p())).toEqual([9900, 10000, 10000, 10000]);
        // 3R is the target (the target leg closes the trade); the stop is already at the entry by then
        expect(walk(LONG, [10200, 10300], p())).toEqual([10000, 10000]);
    });

    test('Plan #2: breakeven at 1R; below 1R nothing moves', () => {
        expect(walk(LONG, [10050, 10099.5], p({exitPlan: 'plan2'}))).toEqual([9900, 9900]);
        expect(walk(LONG, [10100, 10000.5, 10200], p({exitPlan: 'plan2'}))).toEqual([10000, 10000, 10000]);
    });

    test('the zone-target plan never moves the stop', () => {
        expect(walk(LONG, [10100, 10200, 10300, 10500], p({exitPlan: 'zone_target'}))).toEqual(
            [9900, 9900, 9900, 9900]);
    });

    test('short side, Plan #1: -2R moves the stop down to the entry', () => {
        expect(walk(SHORT, [9900, 9800, 9950], p())).toEqual([10100, 10000, 10000]);
    });

    test('breakeven reached, then price back at the entry before the poll: the stop is not put on price', () => {
        // Best 10200 was seen, but price is now 10000: moving the stop to 10000 would put it on price. It waits
        // and moves on a later poll once price is again 2 ticks clear
        expect(walk(LONG, [10200], p(), 9900)).toEqual([10000]);
        let best = 10200;
        const at = (price, stop) => exits.nextStop(Object.assign({}, LONG, {currentStop: stop, price, best}), p(),
            TICK);
        expect(at(10000, 9900)).toBeNull();
        expect(at(9999, 9900)).toBeNull();
        expect(at(10000.5, 9900)).toBeNull(); // 1 tick away, below the 2-tick minimum
        expect(at(10001, 9900)).toEqual({stop: 10000, reason: 'breakeven'});
    });

    test('minStopDistanceTicks sets how close to price a stop may be moved', () => {
        const params = p({minStopDistanceTicks: 10});
        const next = (price) => exits.nextStop(Object.assign({}, LONG, {currentStop: 9900, price, best: 10200}),
            params, TICK);
        expect(next(10004.5)).toBeNull();
        expect(next(10005)).toEqual({stop: 10000, reason: 'breakeven'});
    });

    test('a stop already past breakeven never moves back to it', () => {
        expect(walk(LONG, [10200, 10250], p(), 10050)).toEqual([10050, 10050]);
        expect(walk(SHORT, [9800], p(), 9950)).toEqual([9950]);
    });

    test('the trail stop is used when it is more profitable than breakeven, never when it is behind', () => {
        const base = Object.assign({}, LONG, {currentStop: 9900, price: 10300, best: 10300});
        expect(exits.nextStop(Object.assign({trailStop: 10150}, base), p(), TICK)).toEqual(
            {stop: 10150, reason: 'technical trail'});
        expect(exits.nextStop(Object.assign({trailStop: 9950}, base), p(), TICK)).toEqual(
            {stop: 10000, reason: 'breakeven'});
        expect(exits.nextStop(Object.assign({trailStop: 9850}, base, {best: 10100}), p(), TICK)).toBeNull();
        // A trail stop at or past price is refused
        expect(exits.nextStop(Object.assign({trailStop: 10300}, base, {best: 10100}), p(), TICK)).toBeNull();
    });

    test('nonsense inputs give no move', () => {
        expect(exits.nextStop(Object.assign({}, LONG, {initialStop: 10000, currentStop: 9900, price: 1, best: 1}),
            p(), TICK)).toBeNull();
        expect(exits.nextStop(Object.assign({}, LONG, {currentStop: NaN, price: 10300, best: 10300}), p(), TICK))
            .toBeNull();
    });
});

describe('technical trail (image20; spec items 28 and 29)', () => {
    // Times in minutes. The trade's entry zone starts at 0. A supply (distal 103) ends at 2. Bars close at 1, 2, ...
    const bars = (closes) => closes.map((close, i) => ({time: i + 1, close}));
    const trail = (t, params = p({stopBufferTicks: 0, stopBufferAtr: 0})) =>
        exits.technicalTrailStop(Object.assign({direction: 'buy', sinceTime: 0}, t), params, TICK, 0);

    test('a close beyond the supply, then a new demand: the stop goes under the new demand', () => {
        expect(trail({opposing: [{endTime: 2, distal: 103}], candidates: [{firstTime: 6, distal: 104}],
            bars: bars([100, 101, 102, 104, 105, 106, 107])})).toBe(104);
    });

    test('with the buffer, the stop sits below the new demand distal', () => {
        expect(trail({opposing: [{endTime: 2, distal: 103}], candidates: [{firstTime: 6, distal: 104}],
            bars: bars([100, 101, 102, 104, 105, 106, 107])}, p())).toBe(103);
    });

    test('no close beyond the supply (a wick only, or a close on the line): no trail stop', () => {
        expect(trail({opposing: [{endTime: 2, distal: 103}], candidates: [{firstTime: 6, distal: 104}],
            bars: bars([100, 101, 102, 103, 102.5])})).toBeNull();
    });

    test('a demand formed before the violation does not count; the newest one after it does', () => {
        const t = {opposing: [{endTime: 2, distal: 103}], bars: bars([100, 101, 102, 102, 104, 105, 106, 108])};
        expect(trail(Object.assign({candidates: [{firstTime: 3, distal: 99}]}, t))).toBeNull();
        expect(trail(Object.assign({candidates: [{firstTime: 3, distal: 99}, {firstTime: 6, distal: 104},
            {firstTime: 7, distal: 105}]}, t))).toBe(105);
    });

    test('a zone first broken before the fill does not count, by its bars or by its removal time', () => {
        // Closes: bar 4 at 104, 5 at 105, 6 at 106, 7 at 107. The fill is at 5. A new demand forms at 7
        const t = {sinceTime: 5, candidates: [{firstTime: 7, distal: 104}], bars: bars([100, 101, 102, 104, 105,
            106, 107])};
        // Supply distal 103: first broken at bar 4, before the fill
        expect(trail(Object.assign({opposing: [{endTime: 2, distal: 103}]}, t))).toBeNull();
        // The removal record says it was broken at 4, whatever the bars show
        expect(trail(Object.assign({opposing: [{endTime: 2, distal: 105.5, brokenAt: 4}]}, t))).toBeNull();
        // Distal 105.5: first broken at bar 6, after the fill, and the demand formed after it: the stop moves
        expect(trail(Object.assign({opposing: [{endTime: 2, distal: 105.5}]}, t))).toBe(104);
        // Distal 106.5: broken at bar 7, but no demand formed after it
        expect(trail(Object.assign({opposing: [{endTime: 2, distal: 106.5}]}, t))).toBeNull();
    });

    test('zones and violations before the trade (sinceTime) do not count', () => {
        expect(trail({sinceTime: 10, opposing: [{endTime: 2, distal: 103}], candidates: [{firstTime: 6, distal: 104}],
            bars: bars([100, 101, 102, 104, 105, 106, 107])})).toBeNull();
    });

    test('short side is the mirror: a close below the demand, then a new supply above price', () => {
        expect(exits.technicalTrailStop({direction: 'sell', sinceTime: 0, opposing: [{endTime: 2, distal: 97}],
            candidates: [{firstTime: 6, distal: 96}], bars: bars([100, 99, 98, 96, 95, 94, 93])},
        p({stopBufferTicks: 0, stopBufferAtr: 0}), TICK, 0)).toBe(96);
    });
});

describe('missed entry (spec item 25)', () => {
    test('cancel past 1/3 of the way to the target, never on a move toward the stop', () => {
        // Entry 10000, target 10300: the line is 10100
        expect(exits.isMissedEntry('buy', 10000, 10300, 10100, p())).toBe(false);
        expect(exits.isMissedEntry('buy', 10000, 10300, 10100.5, p())).toBe(true);
        expect(exits.isMissedEntry('buy', 10000, 10300, 9000, p())).toBe(false);
        expect(exits.isMissedEntry('sell', 10000, 9700, 9899.5, p())).toBe(true);
        expect(exits.isMissedEntry('buy', 10000, 10300, 10100.5, p({missedEntryFraction: 2 / 3}))).toBe(false);
    });
});

describe('limit entry missed before it is sent (issue #179, spec section 10)', () => {
    test('at the entry or past it toward the stop is missed; short of the entry is not', () => {
        expect(exits.isLimitEntryMissed('buy', 10000, 10000.5)).toBe(false);
        expect(exits.isLimitEntryMissed('buy', 10000, 10000)).toBe(true);
        expect(exits.isLimitEntryMissed('buy', 10000, 9950)).toBe(true);
        expect(exits.isLimitEntryMissed('buy', 10000, 9000)).toBe(true);
        expect(exits.isLimitEntryMissed('sell', 10000, 9999.5)).toBe(false);
        expect(exits.isLimitEntryMissed('sell', 10000, 10000)).toBe(true);
        expect(exits.isLimitEntryMissed('sell', 10000, 11000)).toBe(true);
    });

    test('an unknown price (0, negative, NaN, infinite, missing) decides nothing', () => {
        for (const price of [0, -1, NaN, Infinity, -Infinity, undefined, null]) {
            expect(exits.isLimitEntryMissed('buy', 10000, price)).toBe(false);
            expect(exits.isLimitEntryMissed('sell', 10000, price)).toBe(false);
        }
        expect(exits.isLimitEntryMissed(undefined, 10000, 9950)).toBe(false);
    });
});

describe('confirmation entry (spec section 10, item 22)', () => {
    // Demand: proximal 92, distal 88. Bars after the leg-out
    const bar = (time, high, low, close) => ({time, high, low, close});

    test('a bar that dips into the zone and closes back above the proximal line confirms, at its close', () => {
        expect(exits.confirmationEntry('buy', 92, 88, [bar(1, 96, 93, 95), bar(2, 96.5, 90, 93)])).toEqual(
            {price: 93, time: 2});
    });

    test('a close inside the zone, then a close above the proximal line, confirms on the second bar', () => {
        expect(exits.confirmationEntry('buy', 92, 88, [bar(1, 94, 90, 91), bar(2, 94, 92.5, 93.5)])).toEqual(
            {price: 93.5, time: 2});
    });

    test('only the first confirming bar is a signal, and only while it is the last closed bar', () => {
        const first = [bar(1, 96.5, 90, 93)];
        expect(exits.confirmationEntry('buy', 92, 88, first.concat([bar(2, 95, 91, 94)]))).toBeNull();
    });

    test('no entry into the zone, or a close beyond the distal line first: no confirmation', () => {
        expect(exits.confirmationEntry('buy', 92, 88, [bar(1, 97, 93, 96)])).toBeNull();
        expect(exits.confirmationEntry('buy', 92, 88, [bar(1, 92, 86, 87), bar(2, 94, 86, 93)])).toBeNull();
        expect(exits.confirmationEntry('buy', 92, 88, [])).toBeNull();
        expect(exits.confirmationEntry('buy', 92, 88, undefined)).toBeNull();
    });

    test('supply is the mirror: a close back below the proximal line', () => {
        expect(exits.confirmationEntry('sell', 108, 112, [bar(1, 110, 103.5, 107)])).toEqual({price: 107, time: 1});
        expect(exits.confirmationEntry('sell', 108, 112, [bar(1, 110, 108.5, 109), bar(2, 108, 106, 106.5)]))
            .toEqual({price: 106.5, time: 2});
    });

    test('applySpecPlan in confirmation mode: a market entry at the close, or no trade without a signal', () => {
        const types = {buymarket: 'buy_market', sellmarket: 'sell_market'};
        const bo = () => ({direction: 'buy', entry: {price: 92, orderType: 'buy_limit'}, stop: {price: 88},
            target: {price: 120}});
        const confirmed = exits.applySpecPlan(bo(), p({entryMode: 'confirmation'}),
            {tick: TICK, atr: 0, orderTypes: types, barsAfterLegOut: [bar(5, 96.5, 90, 93)]});
        // Entry 93 at market, stop 87, risk 6, target 93 + 18 = 111
        expect([confirmed.entry.orderType, confirmed.entry.price, confirmed.stop.price, confirmed.target.price])
            .toEqual(['buy_market', 93, 87, 111]);
        expect(exits.applySpecPlan(bo(), p({entryMode: 'confirmation'}),
            {tick: TICK, atr: 0, orderTypes: types, barsAfterLegOut: [bar(5, 97, 93, 96)]})).toBe(false);
        // A connector without market order types cannot take a confirmation entry
        expect(exits.applySpecPlan(bo(), p({entryMode: 'confirmation'}),
            {tick: TICK, atr: 0, orderTypes: {}, barsAfterLegOut: [bar(5, 96.5, 90, 93)]})).toBe(false);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The engine: trade building
// ---------------------------------------------------------------------------------------------------------------

describe('TradingLogic.getTradeOrder under the spec exit rules', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    // TRADE fixture (see tradinglogic.trades.unit.test.js): a demand base, bars 7-10, and an opposing supply
    const DEMAND_BASE = () => f.TRADE.slice(7, 11);

    function build(params) {
        const {tl, connector} = makeLogic({bars: {[H_LTF]: f.TRADE}, price: f.TRADE_PRICE, logic: {params}});
        tl.assessTimeFrame(H_LTF);
        const zone = tl.getLatestDemandTimeFrame(H_LTF);
        return {tl, connector, zone};
    }

    test('Plan #1: the stop sits beyond the distal by the buffer, the target at 3R', () => {
        const {tl, zone} = build({stopBufferAtr: 0});
        const lines = tl.getZonePropertiesAdvanced(zone, H_LTF);
        const bo = tl.getTradeOrder(zone, H_LTF).bracketOrder;
        expect(bo.entry.price).toBe(lines.proximal);
        expect(bo.stop.price).toBe(lines.distal - 1);
        expect(bo.target.price).toBe(bo.entry.price + 3 * (bo.entry.price - bo.stop.price));
        expect(bo.zoneTarget).toBeGreaterThan(bo.target.price);
    });

    test('the ATR term of the buffer uses the closed LTF bars', () => {
        const {tl, zone} = build({stopBufferTicks: 0, stopBufferAtr: 1});
        const lines = tl.getZonePropertiesAdvanced(zone, H_LTF);
        const atr = require('../src/engine/candles').getAtr(tl.getClosedBars(H_LTF), 14, 'simple');
        expect(atr).toBeGreaterThan(0);
        const bo = tl.getTradeOrder(zone, H_LTF).bracketOrder;
        expect(bo.stop.price).toBe(exits.roundToTick(lines.distal - atr, TICK, 'down'));
    });

    test('the bar still forming is not a closed bar', () => {
        const {tl} = build({});
        const closed = tl.getClosedBars(H_LTF);
        const all = tl.getBars(H_LTF);
        expect(closed.length).toBeLessThanOrEqual(all.length);
        tl.clock = {now: () => all[all.length - 1].time + 30 * 1000};
        expect(tl.getClosedBars(H_LTF)).toHaveLength(all.length - 1);
        expect(tl.getClosedBars(999)).toEqual([]);
    });

    test('confirmation mode with no confirming bar builds no trade', () => {
        const {tl, zone} = build({entryMode: 'confirmation'});
        expect(tl.getTradeOrder(zone, H_LTF)).toBe(false);
        expect(DEMAND_BASE().length).toBe(4);
    });

    test('the tick size comes from the instrument spec, else minTickSize', () => {
        const {tl, connector} = build({});
        expect(tl.getTickSize()).toBe(0.5);
        connector.instrumentSpec = null;
        connector.getInstrumentSpec = () => null;
        tl.params.minTickSize = 0.25;
        expect(tl.getTickSize()).toBe(0.25);
        connector.getInstrumentSpec = () => {
            throw new Error('down');
        };
        expect(tl.getTickSize()).toBe(0.25);
    });
});

describe('StrategyEngine applies the same entry, stop and target as TradingLogic', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    /** The TRADE fixture assessed by TradingLogic, and the same inputs in StrategyEngine's terms. */
    function both(params) {
        const {tl, connector} = makeLogic({bars: {[H_LTF]: f.TRADE}, price: f.TRADE_PRICE, logic: {params}});
        tl.assessTimeFrame(H_LTF);
        const se = new StrategyEngine(params);
        const result = {zones: {LTF: tl.zoneMap.get(H_LTF)}, freshnessStates: {LTF: new Map()}, htfReward: 3,
            htfRisk: 1, curve: 'EQUAL', trend: 'UP'};
        const snapshot = {timeframes: {LTF: H_LTF}, prices: {LTF: f.TRADE_PRICE}, now: f.NOW,
            orderTypes: connector.getOrderTypes()};
        const zone = tl.getLatestDemandTimeFrame(H_LTF);
        return {tl, se, result, snapshot, barMaps: {LTF: tl.barMap.get(H_LTF)}, zone};
    }

    const prices = (bo) => [bo.entry.orderType, bo.entry.price, bo.stop.price, bo.target.price];

    test('Plan #1 with the buffer: the same bracket from both', () => {
        const {tl, se, result, snapshot, barMaps, zone} = both({});
        const fromSe = se.tradeOrder(zone, 'LTF', result, barMaps, snapshot, se.params);
        expect(prices(fromSe.bracketOrder)).toEqual(prices(tl.getTradeOrder(zone, H_LTF).bracketOrder));
        // An explicit tick size in the snapshot is used
        const coarse = se.tradeOrder(zone, 'LTF', result, barMaps, Object.assign({tickSize: 5}, snapshot), se.params);
        expect(coarse.bracketOrder.stop.price % 5).toBe(0);
    });

    test('confirmation mode with no confirming bar: no trade from either', () => {
        const {tl, se, result, snapshot, barMaps, zone} = both({entryMode: 'confirmation'});
        expect(se.tradeOrder(zone, 'LTF', result, barMaps, snapshot, se.params)).toBe(false);
        expect(tl.getTradeOrder(zone, H_LTF)).toBe(false);
    });

    test('the reward-to-risk filter: spec room to the zone; legacy the plain ratio', () => {
        const {se, result, snapshot, barMaps} = both({exitPlan: 'plan2'});
        const intents = se.decideTrades(result, barMaps, snapshot, se.params);
        expect(intents.length).toBeGreaterThan(0);
        const legacy = new StrategyEngine({exitRules: 'legacy', minRewardRiskRatio: 1000}, {backtest: true});
        const refused = legacy.decideTrades(result, barMaps, snapshot, legacy.params);
        expect(refused.every((i) => i.reason === 'RR was too low')).toBe(true);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// The order side: the new rules together with fills, edits, cancels and restarts
// ---------------------------------------------------------------------------------------------------------------

const ORDER_TYPES = {
    buylimit: 'buy_limit', buystopmarket: 'buy_stop_market', selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market', buymarket: 'buy_market', sellmarket: 'sell_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';
const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';

/** An exchange fake: resting orders by label (stops keep a stop_price), a position, a settable price. */
function exchange() {
    const x = {
        price: 10000,
        position: {size: 0, leverage: 1, floating_profit_loss: 0},
        live: new Map(),
        failEdit: false,
        refuseEdit: false,
        failCancel: new Set(),
        failPlace: new Set(),
        getOrderTypes: jest.fn(() => ORDER_TYPES),
        placeOrder: jest.fn((instrument, orderType, amount, price, label) => {
            const role = label.split('|').pop();
            if (x.failPlace.has(role)) {
                return Promise.reject(new Error(`rejected ${role}`));
            }
            const o = {label, direction: orderType.split('_')[0], amount, order_id: label, price};
            if (/stop_market$/.test(orderType)) {
                o.stop_price = price;
            }
            if (!/_market$/.test(orderType) || /stop_market$/.test(orderType)) {
                x.live.set(label, o);
            }
            return Promise.resolve();
        }),
        cancelByLabel: jest.fn((label) => {
            if (x.failCancel.has(label.split('|').pop())) {
                return Promise.resolve(false);
            }
            x.live.delete(label);
            return Promise.resolve(true);
        }),
        editStopOrder: jest.fn((orderId, amount, stopPrice) => {
            if (x.failEdit) {
                return Promise.reject(new Error('edit rejected'));
            }
            if (x.refuseEdit) {
                return Promise.resolve(false);
            }
            const o = x.live.get(orderId);
            if (o) {
                o.stop_price = stopPrice;
            }
            return Promise.resolve();
        }),
        getOpenOrders: jest.fn(() => Promise.resolve({result: [...x.live.values()]})),
        getPosition: jest.fn(() => x.position),
        closeOpenPosition: jest.fn(() => {
            x.position = {size: 0, leverage: 1, floating_profit_loss: 0};
            return Promise.resolve(true);
        }),
        getCurrentPriceStored: jest.fn(() => x.price),
        isLoggedIn: jest.fn(() => true),
        getAccountTotalBTC: jest.fn(() => 1)
    };
    return x;
}

function engine(x, params) {
    const tl = new TradingLogic(x, false, {params});
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
    return tl;
}

function buyBracket(tl) {
    return tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300,
        {freshness: 3, strength: 2, time: 2, profitZone: 3});
}

const stopOf = (x) => (x.live.get(UID + '|stop') || {}).stop_price;
const fill = (amount, state = 'filled') =>
    ({label: UID + '|entry', order_state: state, filled_amount: amount, amount: 30, direction: 'buy'});

/** Fill the entry fully (the exchange removes it), with the position open. */
async function filled(tl, x, amount = 30) {
    await tl.placeBracketOrder(UID, buyBracket(tl));
    x.position = {size: amount, leverage: 1, floating_profit_loss: 0};
    x.live.delete(UID + '|entry');
    await tl.handleOrderUpdates([fill(amount)]);
}

/** Price at p, then one poll of the open orders. */
async function poll(tl, x, price) {
    x.price = price;
    await tl.handleOpenOrders();
}

/** No position is open without a resting stop on the exchange (the bracket guarantee). */
function protectedOrFlat(x) {
    return x.position.size === 0 || x.live.has(UID + '|stop');
}

describe('stop moves on the live order flow', () => {
    test('Plan #1 path: 1R, 2R (to breakeven), back toward the entry, never back down', async () => {
        const x = exchange();
        const tl = engine(x);
        await filled(tl, x);
        expect(stopOf(x)).toBe(9900);
        const stops = [];
        for (const price of [10100, 10200, 10050, 10000.5, 10250]) {
            await poll(tl, x, price);
            stops.push(stopOf(x));
            expect(protectedOrFlat(x)).toBe(true);
        }
        expect(stops).toEqual([9900, 10000, 10000, 10000, 10000]);
        expect(x.editStopOrder).toHaveBeenCalledTimes(1);
    });

    test('the best price seen is remembered: the stop moves on a later poll after price fell back', async () => {
        const x = exchange();
        const tl = engine(x, {exitPlan: 'plan2'});
        await filled(tl, x);
        // +1R is seen at a poll whose edit is rejected; at the next poll price is below +1R but still clear of the
        // entry, so breakeven still applies
        x.failEdit = true;
        await poll(tl, x, 10100);
        expect(stopOf(x)).toBe(9900);
        x.failEdit = false;
        await poll(tl, x, 10020);
        expect(stopOf(x)).toBe(10000);
        expect(x.editStopOrder).toHaveBeenCalledTimes(2);
    });

    test('a rejected stop edit leaves the old stop resting and protecting; the next poll retries', async () => {
        const x = exchange();
        const tl = engine(x);
        await filled(tl, x);
        x.failEdit = true;
        await poll(tl, x, 10200);
        expect(stopOf(x)).toBe(9900);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        x.failEdit = false;
        await poll(tl, x, 10200);
        expect(stopOf(x)).toBe(10000);
    });

    describe('a failed stop edit is reported (issue #151)', () => {
        let errorSpy;
        const alerts = () => errorSpy.mock.calls.map((c) => c[0] + '').filter((m) => m.includes('BRACKET ALERT'));

        beforeEach(() => {
            errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        });

        afterEach(() => {
            errorSpy.mockRestore();
        });

        test.each([['refused (false)', 'refuseEdit', 'refused'], ['thrown', 'failEdit', 'edit rejected']])(
            'an edit %s prints one alert naming the uid, the old stop and the wanted stop; a later edit moves it',
            async (name, mode, reason) => {
                const x = exchange();
                const tl = engine(x);
                await filled(tl, x);
                x[mode] = true;
                await poll(tl, x, 10200);
                expect(stopOf(x)).toBe(9900);
                expect(alerts()).toEqual([expect.stringContaining(
                    `UID ${UID} | Stop edit 9900 -> 10000 failed: ${reason} (1 in a row).`)]);
                expect(x.closeOpenPosition).not.toHaveBeenCalled();
                x[mode] = false;
                await poll(tl, x, 10200);
                expect(stopOf(x)).toBe(10000);
                // Issue #252: the success after a failure prints one line
                expect(alerts()).toEqual([expect.anything(), expect.stringContaining(
                    `UID ${UID} | Stop edit 9900 -> 10000 accepted after 1 failure in a row.`)]);
            });

        test('no cap: every poll retries, the alert counts the failures in a row (printed on 1 and 3, issue #252),' +
            ' and a success resets it', async () => {
                const x = exchange();
                const tl = engine(x);
                await filled(tl, x);
                x.refuseEdit = true;
                for (let i = 0; i < 3; i++) {
                    await poll(tl, x, 10200);
                }
                expect(x.editStopOrder).toHaveBeenCalledTimes(3);
                expect(alerts().map((m) => m.match(/\((\d+) in a row\)/)[1])).toEqual(['1', '3']);
                x.refuseEdit = false;
                await poll(tl, x, 10200);
                expect(stopOf(x)).toBe(10000);
                expect(alerts()).toHaveLength(3);
                expect(alerts()[2]).toContain('accepted after 3 failures in a row');
                expect(tl.tradeManager._stopEditFailures.has(UID)).toBe(false);
            });

        test('a rejection without an Error object is still reported with its value', async () => {
            const x = exchange();
            const tl = engine(x);
            x.editStopOrder.mockImplementationOnce(() => Promise.reject('timeout'));
            await expect(tl.moveStop(UID, 'ord-1', 30, 9900, 10000)).resolves.toBe(false);
            expect(alerts()).toEqual([expect.stringContaining('Stop edit 9900 -> 10000 failed: timeout (1 in a row)')]);
        });

        test('the failure count is dropped when the bracket finishes', async () => {
            const x = exchange();
            const tl = engine(x);
            await filled(tl, x);
            x.refuseEdit = true;
            await poll(tl, x, 10200);
            expect(tl.tradeManager._stopEditFailures.get(UID)).toBe(1);
            tl.markBracketFinished(UID);
            expect(tl.tradeManager._stopEditFailures.has(UID)).toBe(false);
        });
    });

    test('partial fill: no stop move while the entry rests; the missed-entry cancel takes only the entry', async () => {
        const x = exchange();
        const tl = engine(x);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        x.position = {size: 10, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(10, 'open')]);
        expect(x.live.get(UID + '|stop')).toMatchObject({amount: 10, stop_price: 9900});
        // +2R with the entry still resting: past the missed-entry line (1/3 of the reward), so the entry is
        // cancelled; the stop is not moved on this poll because the entry was still open when it started
        await poll(tl, x, 10200);
        expect(x.live.has(UID + '|entry')).toBe(false);
        expect(stopOf(x)).toBe(9900);
        expect(protectedOrFlat(x)).toBe(true);
        // The next poll sees legs only: breakeven at +2R for the filled 10
        await poll(tl, x, 10200);
        expect(x.live.get(UID + '|stop')).toMatchObject({amount: 10, stop_price: 10000});
    });

    test('a failed missed-entry cancel leaves the legs of the partial fill in place', async () => {
        const x = exchange();
        const tl = engine(x);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        x.position = {size: 10, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(10, 'open')]);
        x.failCancel.add('entry');
        await poll(tl, x, 10200);
        expect(x.live.has(UID + '|entry')).toBe(true);
        expect(stopOf(x)).toBe(9900);
        expect(x.live.has(UID + '|target')).toBe(true);
        expect(x.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('restart: a new engine adopts the resting legs and moves the stop from the label R', async () => {
        const x = exchange();
        const first = engine(x);
        await filled(first, x);
        // The process restarts with the position open and the legs resting
        const tl = engine(x);
        await poll(tl, x, 10150);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        expect(stopOf(x)).toBe(9900);
        await poll(tl, x, 10200);
        expect(stopOf(x)).toBe(10000);
    });

    test('restart after breakeven: the stop resting above the label stop is never moved back', async () => {
        const x = exchange();
        const first = engine(x);
        await filled(first, x);
        await poll(first, x, 10200);
        expect(stopOf(x)).toBe(10000);
        const tl = engine(x);
        for (const price of [10150, 10250, 10050]) {
            await poll(tl, x, price);
            expect(stopOf(x)).toBe(10000);
        }
    });

    test('a finished bracket is never edited', async () => {
        const x = exchange();
        const tl = engine(x);
        await filled(tl, x);
        tl.markBracketFinished(UID);
        await tl.updateTrailStops(await tl.getOpenOrdersAsBracketOrdersMap());
        expect(x.editStopOrder).not.toHaveBeenCalled();
    });

    test('a bracket being armed is not edited', async () => {
        const x = exchange();
        const tl = engine(x);
        await filled(tl, x);
        x.price = 10200;
        tl._arming.set(UID, Promise.resolve(true));
        await tl.updateTrailStops(await tl.getOpenOrdersAsBracketOrdersMap());
        expect(x.editStopOrder).not.toHaveBeenCalled();
    });
});

describe('technical trail on the order flow', () => {
    test('the stop follows the zone list: no zones, no move; a violated supply and a new demand, a move', async () => {
        const x = exchange();
        const tl = engine(x, {trailMode: 'technical', exitPlan: 'zone_target', stopBufferTicks: 0,
            stopBufferAtr: 0});
        await filled(tl, x);
        // No zone map yet
        await poll(tl, x, 10150);
        expect(stopOf(x)).toBe(9900);
        // Hand-built zone list through the host's interface; the entry filled at T
        const T = 1700000100000;
        tl.tradeManager._filledAt.set(UID, T);
        const zoneAt = (t, lo, hi) => [{time: t, open: lo, close: hi, high: hi, low: lo},
            {time: t + 60000, open: hi, close: lo, high: hi, low: lo}];
        const supply = zoneAt(T + 60000, 10120, 10130);
        const demand = zoneAt(T + 5 * 60000, 10090, 10100);
        tl.getZoneMapFor = () => ({supply: new Map(), demand: new Map([[1, demand]]), freshsupply: new Map(),
            freshdemand: new Map([[1, demand]])});
        tl.getInvalidatedZones = () => [{zoneTime: supply[0].time, zoneType: 'supply', distal: 10130}];
        tl.getClosedBars = () => [
            {time: T + 3 * 60000, open: 10110, high: 10140, low: 10100, close: 10135},
            {time: T + 7 * 60000, open: 10135, high: 10160, low: 10130, close: 10150}];
        await poll(tl, x, 10150);
        // Demand lines at price 10150: proximal 10100, distal 10090
        expect(stopOf(x)).toBe(10090);
        // A later demand that sits above price is not a candidate; the stop stays
        await poll(tl, x, 10095);
        expect(stopOf(x)).toBe(10090);
        expect(protectedOrFlat(x)).toBe(true);
    });

    test('a supply broken before the fill does not move the stop, even with a new demand after the fill', async () => {
        const x = exchange();
        const tl = engine(x, {trailMode: 'technical', exitPlan: 'zone_target', stopBufferTicks: 0,
            stopBufferAtr: 0});
        await filled(tl, x);
        const T = 1700000100000;
        // Filled at T + 5 minutes; the supply was broken at T + 3 minutes, before the fill
        tl.tradeManager._filledAt.set(UID, T + 5 * 60000);
        const demand = [{time: T + 6 * 60000, open: 10090, close: 10100, high: 10100, low: 10090},
            {time: T + 7 * 60000, open: 10100, close: 10090, high: 10100, low: 10090}];
        tl.getZoneMapFor = () => ({supply: new Map(), demand: new Map([[1, demand]]), freshsupply: new Map(),
            freshdemand: new Map([[1, demand]])});
        // Once from the removal record (invalidatedAt), once from the bars alone (no record time)
        tl.getInvalidatedZones = () => [{zoneTime: T + 60000, zoneType: 'supply', distal: 10130,
            invalidatedAt: T + 3 * 60000}];
        tl.getClosedBars = () => [
            {time: T + 3 * 60000, open: 10110, high: 10140, low: 10100, close: 10135},
            {time: T + 8 * 60000, open: 10135, high: 10160, low: 10130, close: 10150}];
        await poll(tl, x, 10150);
        expect(stopOf(x)).toBe(9900);
        tl.getInvalidatedZones = () => [{zoneTime: T + 60000, zoneType: 'supply', distal: 10130}];
        await poll(tl, x, 10150);
        expect(stopOf(x)).toBe(9900);
    });

    test('a bracket first seen with its legs resting counts violations from that poll on', async () => {
        const x = exchange();
        const first = engine(x);
        await filled(first, x);
        const tl = engine(x, {trailMode: 'technical'});
        tl.clock = {now: () => 1800000000000};
        jest.spyOn(tl.tradeManager, 'technicalTrailStop');
        await poll(tl, x, 10050);
        expect(tl.tradeManager._filledAt.get(UID)).toBe(1800000000000);
        expect(tl.tradeManager.technicalTrailStop.mock.calls[0][1]).toBe(tl.tradeManager._filledAt.get(UID));
    });

    test('a host without a zone list gives no trail stop', () => {
        const x = exchange();
        const tl = engine(x, {trailMode: 'technical'});
        tl.tradeManager.host = Object.assign(Object.create(tl), {getZoneMapFor: undefined});
        expect(tl.tradeManager.technicalTrailStop('buy', 0, 10000, TICK)).toBeNull();
    });
});

describe('confirmation (market) entries', () => {
    function marketBracket(tl, entry = 10000) {
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, entry, 10300,
            {freshness: 3, strength: 2, time: 2, profitZone: 3});
        bo.entry.orderType = ORDER_TYPES.buymarket;
        return bo;
    }

    test('placed at market at once; the legs follow the fill; it leaves the queue', async () => {
        const x = exchange();
        const tl = engine(x, {entryMode: 'confirmation'});
        tl.ordersQueue.set(UID, marketBracket(tl));
        x.price = 10010;
        await tl.placeQueuedBracketOrders();
        expect(x.placeOrder.mock.calls.map((c) => [c[1], c[4], c[5]])).toEqual(
            [['buy_market', UID + '|entry', false]]);
        expect(tl.getQueuedOrders().size).toBe(0);
        x.position = {size: 30, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(30)]);
        expect(stopOf(x)).toBe(9900);
        expect(x.live.get(UID + '|target')).toMatchObject({price: 10300});
    });

    test.each([
        ['below the stop', 9890],
        ['within 2 ticks of the stop', 9900.5],
        ['past the missed-entry line', 10101]
    ])('not placed when price is %s, and dropped from the queue', async (label, price) => {
        const x = exchange();
        const tl = engine(x, {entryMode: 'confirmation'});
        tl.ordersQueue.set(UID, marketBracket(tl));
        x.price = price;
        await tl.placeQueuedBracketOrders();
        expect(x.placeOrder).not.toHaveBeenCalled();
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('queued while another bracket is active: expired at once, never sent once the instrument frees', async () => {
        const x = exchange();
        const tl = engine(x, {entryMode: 'confirmation'});
        tl.activeBracket = {uid: 'other', direction: 'buy', tradeSize: 30, state: 'armed', idleSince: null};
        tl.ordersQueue.set(UID, marketBracket(tl));
        x.price = 10010;
        await tl.placeQueuedBracketOrders();
        expect(tl.getQueuedOrders().size).toBe(0);
        tl.activeBracket = null;
        await tl.placeQueuedBracketOrders();
        expect(x.placeOrder).not.toHaveBeenCalled();
    });

    test('stale: a bar later than the one after the confirming bar has closed, so it is not sent', async () => {
        const x = exchange();
        const tl = engine(x, {entryMode: 'confirmation'});
        const bo = marketBracket(tl);
        bo.confirmedBarTime = 1000 * 60000;
        tl.getClosedBars = () => [{time: 1001 * 60000}, {time: 1002 * 60000}];
        tl.ordersQueue.set(UID, bo);
        x.price = 10010;
        await tl.placeQueuedBracketOrders();
        expect(x.placeOrder).not.toHaveBeenCalled();
        expect(tl.getQueuedOrders().size).toBe(0);
        // The bar right after the confirming bar is still in time
        const fresh = marketBracket(tl);
        fresh.confirmedBarTime = 1001 * 60000;
        tl.ordersQueue.set(UID, fresh);
        await tl.placeQueuedBracketOrders();
        expect(x.placeOrder).toHaveBeenCalledTimes(1);
    });

    test('price more than confirmationMaxSlipR worse than the confirming close: refused', async () => {
        const x = exchange();
        const tl = engine(x, {entryMode: 'confirmation'});
        // R = 100. 0.25R = 25: 10025 is allowed, 10060 (20% of the 300 reward) is not
        expect(tl.marketEntryStillValid(marketBracket(tl), 10025)).toBe(true);
        expect(tl.marketEntryStillValid(marketBracket(tl), 10060)).toBe(false);
        tl.ordersQueue.set(UID, marketBracket(tl));
        x.price = 10060;
        await tl.placeQueuedBracketOrders();
        expect(x.placeOrder).not.toHaveBeenCalled();
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('a market entry whose stop leg is rejected after the fill is closed at market', async () => {
        const x = exchange();
        const tl = engine(x, {entryMode: 'confirmation'});
        tl.ordersQueue.set(UID, marketBracket(tl));
        x.price = 10010;
        await tl.placeQueuedBracketOrders();
        x.failPlace.add('stop');
        x.position = {size: 30, leverage: 1, floating_profit_loss: 0};
        await tl.handleOrderUpdates([fill(30)]);
        expect(x.closeOpenPosition).toHaveBeenCalled();
        expect(x.position.size).toBe(0);
    });

    test('a sell market entry uses the sell market type and the mirrored checks', () => {
        const x = exchange();
        const tl = engine(x, {entryMode: 'confirmation'});
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().SELL, 10100, 10000, 9700, {});
        bo.entry.orderType = ORDER_TYPES.sellmarket;
        expect(tl.isMarketEntry(bo)).toBe(true);
        expect(tl.marketEntryStillValid(bo, 9990)).toBe(true);
        expect(tl.marketEntryStillValid(bo, 10100)).toBe(false);
        expect(tl.marketEntryStillValid(bo, 9899)).toBe(false);
        expect(tl.isMarketEntry(buyBracket(tl))).toBe(false);
    });
});

describe('ota confirmation entries: the slip checks of a market entry (#445)', () => {
    // scoreMode ota takes a market entry at a score of 8; the fill must stay within confirmationMaxSlipR (0.25) of
    // the risk from the confirming close, and the stop and missed-entry checks of any market entry still apply
    const OTA = {scoreMode: 'ota'};
    const buy = (tl) => {
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300, {});
        bo.entry.orderType = ORDER_TYPES.buymarket;
        return bo;
    };
    const sell = (tl) => {
        const bo = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().SELL, 10100, 10000, 9700, {});
        bo.entry.orderType = ORDER_TYPES.sellmarket;
        return bo;
    };

    test('the default is 0.25 R; a buy fill 0.25 R worse (R = 100) passes, a tick past it is refused', () => {
        const tl = engine(exchange(), OTA);
        expect(tl.params.confirmationMaxSlipR).toBe(0.25);
        expect(tl.marketEntryStillValid(buy(tl), 10025)).toBe(true);
        expect(tl.marketEntryStillValid(buy(tl), 10025.5)).toBe(false);
        // A better price than the confirming close is not slip
        expect(tl.marketEntryStillValid(buy(tl), 9990)).toBe(true);
    });

    test('a sell is the mirror: 0.25 R below passes, past it is refused', () => {
        const tl = engine(exchange(), OTA);
        expect(tl.marketEntryStillValid(sell(tl), 9975)).toBe(true);
        expect(tl.marketEntryStillValid(sell(tl), 9974.5)).toBe(false);
        expect(tl.marketEntryStillValid(sell(tl), 10010)).toBe(true);
    });

    test('confirmationMaxSlipR is the limit: 0.1 R refuses a fill that 0.25 R would take', () => {
        const tl = engine(exchange(), {...OTA, confirmationMaxSlipR: 0.1});
        expect(tl.marketEntryStillValid(buy(tl), 10010)).toBe(true);
        expect(tl.marketEntryStillValid(buy(tl), 10015)).toBe(false);
        expect(tl.marketEntryStillValid(sell(tl), 9985)).toBe(false);
    });

    test('a queued ota market entry is sent at 0.25 R and dropped from the queue, unsent, past it', async () => {
        const sent = exchange();
        const a = engine(sent, OTA);
        a.ordersQueue.set(UID, buy(a));
        sent.price = 10025;
        await a.placeQueuedBracketOrders();
        expect(sent.placeOrder.mock.calls.map((c) => c[1])).toEqual(['buy_market']);

        const refused = exchange();
        const b = engine(refused, OTA);
        b.ordersQueue.set(UID, buy(b));
        refused.price = 10026;
        await b.placeQueuedBracketOrders();
        expect(refused.placeOrder).not.toHaveBeenCalled();
        expect(b.getQueuedOrders().size).toBe(0);
        expect(b.marketEntryRefusal(buy(b), 10026)).toEqual(expect.any(String));
    });
});

describe('legacy exit rules stay selectable in a backtest', () => {
    test('legacy: the stop steps by 1R and the missed entry is 2/3 either way', async () => {
        const x = exchange();
        const tl = new TradingLogic(x, false, {backtest: true, params: {exitRules: 'legacy'}});
        tl.LTF = LTF;
        tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
        tl.bracketReleaseGraceMs = 0;
        jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
        await filled(tl, x);
        await poll(tl, x, 10100);
        expect(stopOf(x)).toBe(10100);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Synthetic backtest replay: every exit setting, no unprotected position
// ---------------------------------------------------------------------------------------------------------------

describe('synthetic backtest replay (the runner scenario)', () => {
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        jest.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => jest.restoreAllMocks());

    // The scenario's room to the supply is 6 points on a 1.5-point risk, so the 3R filter passes only without the
    // buffer: these runs set it to 0 to get a trade under every setting
    const NO_BUFFER = {stopBufferTicks: 0, stopBufferAtr: 0};
    test.each([
        ['legacy', {exitRules: 'legacy'}],
        ['plan1', Object.assign({exitPlan: 'plan1'}, NO_BUFFER)],
        // Plan #2 needs 2R, so the buffer is no obstacle, but the entry-zone score is 7.5 here (strength 1, the
        // profit zone's reward of 6 over a risk of 2.5 is 1.5): the minimum score of 7 lets it trade (T21)
        ['plan2', {exitPlan: 'plan2', minOddsEnhancerScore: 7}],
        ['zone_target with the technical trail', Object.assign({exitPlan: 'zone_target', trailMode: 'technical'},
            NO_BUFFER)]
    ])('%s: every entry fill gets its stop, and no position is left unprotected', async (name, params) => {
        const {store, replayFrom} = scenarioStore();
        const c = new HistoricalDataConnector({instrument: BT_INSTRUMENT,
            timeframes: [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF], replayFrom, store});
        const result = await runBacktest({connector: c, timeframes: TIMEFRAMES,
            params: Object.assign({contextRules: 'legacy'}, params)});
        expect(c.fatalError).toBeNull();
        const places = result.requests.filter((r) => r.method === 'placeOrder');
        const entries = places.filter((r) => /\|entry$/.test(r.args[4]));
        expect(entries.length).toBeGreaterThan(0);
        const fills = result.ledger.filter((e) => e.type === 'fill' && /\|entry$/.test(e.label || ''));
        expect(fills.length).toBeGreaterThan(0);
        for (const e of fills) {
            const uid = e.label.replace(/\|entry$/, '');
            expect(places.some((r) => r.args[4] === uid + '|stop')).toBe(true);
        }
        expect(errorSpy.mock.calls.filter((call) => /POSITION UNPROTECTED/.test(call[0] + ''))).toEqual([]);
        expect(result.requests.filter((r) => r.method === 'closeOpenPosition')).toEqual([]);
    });
});

describe('issue #179: a signal that fires while price is in its zone', () => {
    // The golden scenario (supply base at 108, demand proximal 92, distal 88), a boring bar that ends the leg-out,
    // then one bar that dips into the demand zone and closes inside it at 90.5 (1.5 of the 4-point height, under the
    // 50% invalidation depth): a visit in progress at the newest bar (spec section 5)
    const FakeDataConnector = require('../__mocks__/fakeDataConnector');
    const {T0, MINUTE, series} = require('./fixtures/golden/bars');
    const {supplyDemand} = require('./fixtures/golden/scenarios');
    const {toBarMap} = require('./fixtures/candles');
    const ROWS = supplyDemand(108).concat([[96, 97, 95, 96.5], [96.5, 96.5, 90, 90.5]]);

    afterEach(() => jest.useRealTimers());

    function inZone(params) {
        jest.useFakeTimers({now: T0 + (ROWS.length + 60) * MINUTE, doNotFake: ['nextTick', 'setImmediate',
            'queueMicrotask']});
        const connector = new FakeDataConnector();
        const tl = new TradingLogic(connector, false, {params: Object.assign({exitPlan: 'zone_target',
            stopBufferTicks: 0, stopBufferAtr: 0, minOddsEnhancerScore: 0}, params)});
        tl.HTF = 15;
        tl.ITF = 5;
        tl.LTF = 1;
        tl.insturmentTimeframeMap = new Map([[15, 'BTC-PERPETUAL'], [5, 'BTC-PERPETUAL'], [1, 'BTC-PERPETUAL']]);
        tl.barMap.set(1, toBarMap(series(1, ROWS)));
        connector.setPrice('BTC-PERPETUAL', 90.5);
        tl.assessTimeFrame(1);
        tl.curve = tl.curvePlacements.LOW;
        tl.trend = tl.trends.UP;
        return {tl, connector};
    }

    test('the visit in progress scores the zone 1.5, the signal is queued, and its limit entry is missed',
        async () => {
            const {tl, connector} = inZone({});
            tl.determineTrades();
            const queued = [...tl.getQueuedOrders().values()];
            expect(queued.map((o) => [o.direction, o.entry.price, o.entry.orderType])).toEqual(
                [['buy', 92, 'buy_limit']]);
            expect(queued[0].oddsEnhancer.freshness).toBe(1.5);
            await tl.placeQueuedBracketOrders();
            expect(connector.callsTo('placeOrder')).toHaveLength(0);
            expect(tl.getQueuedOrders().size).toBe(0);
        });

    test('seiden score mode: a limit entry it chooses follows the same rule', async () => {
        const {tl, connector} = inZone({scoreMode: 'seiden', seidenLimitMinScore: 1, seidenConfirmMinScore: 0});
        tl.determineTrades();
        expect([...tl.getQueuedOrders().values()].map((o) => o.entry.orderType)).toEqual(['buy_limit']);
        await tl.placeQueuedBracketOrders();
        expect(connector.callsTo('placeOrder')).toHaveLength(0);
        expect(tl.getQueuedOrders().size).toBe(0);
    });
});

describe('issue #179: entries by order type and liquidity on a seeded replay', () => {
    // Seed 5 of the replay-equivalence generator (hourly preset, four days): under exitRules 'legacy' one queued
    // buy finds price inside its zone and goes out as a stop-market entry. The legacy path is unchanged by #179, so
    // master gives the same legacy counts. The spec rules send no stop-market entry and every entry fill is a maker
    // fill; before #179 (master 92743a4) they sent 5 stop-market entries (4 buy, 1 sell) here and 6 of the 11 entry
    // fills were taker fills. Every other rule is at its default; the risk limits are wide so none trips.
    const {syntheticReplay} = require('./fixtures/replay-synthetic');
    const WIDE_LIMITS = {maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100};
    const tally = (items, key) => items.reduce((o, i) => Object.assign(o, {[key(i)]: (o[key(i)] || 0) + 1}), {});

    async function entries(exitRules) {
        const s = syntheticReplay({seed: 5});
        const c = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: s.store});
        const spies = ['log', 'error', 'warn'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        let result;
        try {
            result = await runBacktest({connector: c, timeframes: s.timeframes,
                params: Object.assign({exitRules}, WIDE_LIMITS)});
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
        expect(c.fatalError).toBeNull();
        const placed = result.requests.filter((r) => r.method === 'placeOrder' && /\|entry$/.test(r.args[4]));
        const filled = result.ledger.filter((e) => e.type === 'fill' && /\|entry$/.test(e.label || ''));
        return {types: tally(placed, (r) => r.args[1]), liquidity: tally(filled, (e) => e.liquidity)};
    }

    test('spec rules: no stop-market entry, every entry fill is a maker fill', async () => {
        expect(await entries('spec')).toEqual({types: {buy_limit: 2, sell_limit: 1}, liquidity: {maker: 3}});
    }, 120000);

    test('legacy exit rules: the stop-market entry from inside the zone is still sent', async () => {
        expect(await entries('legacy')).toEqual({types: {buy_limit: 5, sell_limit: 5, buy_stop_market: 1},
            liquidity: {maker: 5, taker: 4}});
    }, 120000);
});
