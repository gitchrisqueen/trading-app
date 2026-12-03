/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Variant V03 (docs/variant-zone-break.md): the pure break-and-retest rules of src/engine/zonebreak.js on hand-built
// bars. The zones and their breaks come from the engine's own detection (src/engine/zones.js), so the variant reads
// exactly the zones the reversal rules read.

const zoneBreak = require('../src/engine/zonebreak');
const zones = require('../src/engine/zones');
const exits = require('../src/engine/exits');
const tradePlan = require('../src/engine/tradeplan');
const {createParams} = require('../src/engine/params');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const {STEP, supplyBars, demandBars} = require('./fixtures/zonebreak');

const P = createParams({zoneTradeMode: 'break_retest'});
const MARKET = {tick: 0.5, atr: 0};
const BLANK = () => tradePlan.getBracketOrderBlank(new FakeDataConnector().getOrderTypes(), 10);

/** The engine's zone update over all the bars: {zones, invalidated}. */
function update(list, p = P) {
    return zones.updateZoneMap(new Map(), new Map(list.map((bar) => [bar.time, bar])), undefined, p);
}

/** `now` just after the bar closed. */
const closeOf = (bar) => bar.time + STEP;

describe('the break: the engine\'s invalidation with reason "close beyond distal", on the bar that closed last', () => {
    test('a supply zone broken upward is one break; its lines are the zone\'s', () => {
        const b = supplyBars().move(102, 107);
        const hits = zoneBreak.newBreaks(update(b.list).invalidated, closeOf(b.last), STEP);
        expect(hits).toHaveLength(1);
        expect(hits[0].zone.zoneType).toBe('supply');
        expect(hits[0].zone.proximal).toBe(104);
        expect(hits[0].zone.distal).toBe(105.5);
        expect(hits[0].time).toBe(b.last.time);
        expect(hits[0].reason).toBe(zoneBreak.BREAK_REASON);
    });

    test('a demand zone broken downward is one break', () => {
        const b = demandBars().move(108, 103);
        const hits = zoneBreak.newBreaks(update(b.list).invalidated, closeOf(b.last), STEP);
        expect(hits).toHaveLength(1);
        expect(hits[0].zone.zoneType).toBe('demand');
        expect([hits[0].zone.proximal, hits[0].zone.distal]).toEqual([106, 104.5]);
    });

    test('a bar still forming is not a break yet (no lookahead)', () => {
        const b = supplyBars().move(102, 107);
        expect(zoneBreak.newBreaks(update(b.list).invalidated, closeOf(b.last) - 1, STEP)).toEqual([]);
    });

    test('a break older than the bar that closed last is history, never traded', () => {
        const b = supplyBars().move(102, 107).boring(107, 108);
        expect(update(b.list).invalidated).toHaveLength(1);
        expect(zoneBreak.newBreaks(update(b.list).invalidated, closeOf(b.last), STEP)).toEqual([]);
    });

    test('a close deeper than invalidateDepth but not beyond the distal line is not a break', () => {
        // Supply 104-105.5: a close at 105 is two thirds of the way in
        const b = supplyBars().move(102, 105);
        const inv = update(b.list).invalidated;
        expect(inv.map((x) => x.reason)).toEqual(['close deeper than invalidateDepth']);
        expect(zoneBreak.newBreaks(inv, closeOf(b.last), STEP)).toEqual([]);
    });

    test('several breaks on one bar come oldest zone first; an empty update has none', () => {
        const hit = (key) => ({key: key, zone: Object.assign([{time: key}], {zoneType: 'demand'}), time: 10,
            close: 1, reason: zoneBreak.BREAK_REASON});
        expect(zoneBreak.newBreaks([hit(5), hit(3)], 10 + STEP, STEP).map((x) => x.key)).toEqual([3, 5]);
        expect(zoneBreak.newBreaks(undefined, 0, STEP)).toEqual([]);
    });

    test('a plain base (legacy detection) is never a break', () => {
        const base = [{time: 1, open: 1, high: 2, low: 0, close: 1}];
        expect(zoneBreak.newBreaks([{key: 1, zone: base, time: 10, close: 0, reason: zoneBreak.BREAK_REASON}],
            10 + STEP, STEP)).toEqual([]);
    });
});

describe('fresh when broken', () => {
    test('a zone price never came back to before the break bar is fresh; the break bar itself is not read', () => {
        const b = supplyBars().move(102, 107);
        const hit = update(b.list).invalidated[0];
        expect(zoneBreak.freshBeforeBreak(hit.zone, b.list, hit.time, P)).toBe(true);
    });

    test('a zone visited before the break bar was not fresh: no trade', () => {
        // A wick to 104.2 visits the supply zone 104-105.5, then price drops and later breaks through
        const b = supplyBars().add(102, 104.2, 101.5, 102).boring(101, 102).move(102, 107);
        const hit = update(b.list).invalidated[0];
        expect(hit.reason).toBe(zoneBreak.BREAK_REASON);
        expect(zoneBreak.freshBeforeBreak(hit.zone, b.list, hit.time, P)).toBe(false);
    });
});

describe('the trade: limit at the broken distal line, stop beyond the proximal line, the plan\'s R target', () => {
    test('supply break then retest long: entry 105.5, stop 104 minus the buffer, target 3R (plan1)', () => {
        const b = supplyBars().move(102, 107);
        const hit = zoneBreak.newBreaks(update(b.list).invalidated, closeOf(b.last), STEP)[0];
        const order = zoneBreak.buildBreakOrder(hit, P, MARKET, BLANK(), 'pending');
        const bo = order.bracketOrder;
        // Buffer: max(2 ticks x 0.5, 0.1 x ATR 0) = 1, so the stop is 103 and the risk 2.5
        expect(bo.direction).toBe('buy');
        expect([bo.entry.price, bo.stop.price, bo.target.price]).toEqual([105.5, 103, 113]);
        expect(bo.entry.orderType).toBe(new FakeDataConnector().getOrderTypes().buylimit);
        expect(bo.zoneTarget).toBe(113);
        expect(order.entryZoneTimeStampMilli).toBe(hit.key);
        expect(order.targetZoneTimeStampMilli).toBe(hit.time);
        expect(order.setup).toEqual({zoneTime: hit.key, zoneType: 'supply', pattern: 'RBD', proximal: 104,
            distal: 105.5, breakTime: hit.time, breakClose: 107, direction: 'buy',
            windowBars: zoneBreak.RETEST_WINDOW_BARS});
        // The plan's own R passes the 3:1 minimum: a break has no opposing zone, so the room is the R target
        expect(exits.rewardRiskCheck(bo, P)).toEqual({rr: 3, required: 3, pass: true});
    });

    test('demand break then retest short: entry 104.5, stop 106 plus the buffer, target 3R below', () => {
        const b = demandBars().move(108, 103);
        const hit = zoneBreak.newBreaks(update(b.list).invalidated, closeOf(b.last), STEP)[0];
        const bo = zoneBreak.buildBreakOrder(hit, P, MARKET, BLANK(), 'pending').bracketOrder;
        expect(bo.direction).toBe('sell');
        expect([bo.entry.price, bo.stop.price, bo.target.price]).toEqual([104.5, 107, 97]);
    });

    test('the ATR part of the buffer and the target rounding follow the existing exit rules', () => {
        const zone = Object.assign([], {zoneType: 'supply', proximal: 104, distal: 105.5});
        // Buffer max(1, 0.1 x 20) = 2: stop 102, risk 3.5, 3R = 10.5 from 105.5
        expect(zoneBreak.breakTrade(zone, P, {tick: 0.5, atr: 20})).toEqual({direction: 'buy', entry: 105.5,
            stop: 102, target: 116, rTarget: 116});
        // Plan #2: target 2R
        const p2 = createParams({zoneTradeMode: 'break_retest', exitPlan: 'plan2'});
        expect(zoneBreak.breakTrade(zone, p2, MARKET).target).toBe(110.5);
        // entryOffsetTicks moves the limit toward price (above the line for a buy)
        const off = createParams({zoneTradeMode: 'break_retest', entryOffsetTicks: 2});
        expect(zoneBreak.breakTrade(zone, off, MARKET).entry).toBe(106.5);
    });

    test('a plan target under the 3:1 minimum fails the reward-to-risk filter', () => {
        const p = createParams({zoneTradeMode: 'break_retest', takeProfitAtR: 2});
        const b = supplyBars().move(102, 107);
        const hit = zoneBreak.newBreaks(update(b.list).invalidated, closeOf(b.last), STEP)[0];
        const bo = zoneBreak.buildBreakOrder(hit, p, MARKET, BLANK(), 'pending').bracketOrder;
        expect(exits.rewardRiskCheck(bo, p).pass).toBe(false);
    });

    test('a bracket on the wrong side is refused with the reason', () => {
        // A zone with no height and no buffer: stop = entry
        const p = createParams({zoneTradeMode: 'break_retest', stopBufferTicks: 0, stopBufferAtr: 0});
        const zone = Object.assign([{time: 1}], {zoneType: 'supply', proximal: 105.5, distal: 105.5});
        const reasons = [];
        expect(zoneBreak.buildBreakOrder({key: 1, zone: zone, time: 2, close: 107}, p, MARKET, BLANK(), 'pending',
            (r) => reasons.push(r))).toBe(false);
        expect(reasons).toEqual(['buy bracket refused: stop 105.5 is not below entry 105.5']);
        expect(zoneBreak.buildBreakOrder({key: 1, zone: zone, time: 2, close: 107}, p, MARKET, BLANK(), 'pending'))
            .toBe(false);
    });
});

describe('the retest window', () => {
    const SETUP = {direction: 'buy', distal: 105.5, breakTime: 1000, windowBars: 3};
    const bar = (i, close) => ({time: 1000 + i * STEP, close: close});

    test('no retest inside the window: open until the last bar of the window closes, then cancelled', () => {
        expect(zoneBreak.retestStatus(SETUP, [bar(0, 107)])).toBeNull();
        expect(zoneBreak.retestStatus(SETUP, [bar(0, 107), bar(1, 108), bar(2, 109)])).toBeNull();
        expect(zoneBreak.retestStatus(SETUP, [bar(1, 108), bar(2, 109), bar(3, 110)])).toBe(zoneBreak.CANCEL.WINDOW);
    });

    test('a close back across the broken line before the fill cancels at once', () => {
        expect(zoneBreak.retestStatus(SETUP, [bar(1, 106), bar(2, 105.4)])).toBe(zoneBreak.CANCEL.INSIDE);
        // A close on the line is not back inside
        expect(zoneBreak.retestStatus(SETUP, [bar(1, 105.5)])).toBeNull();
        // Short side: above the line
        const sell = Object.assign({}, SETUP, {direction: 'sell', distal: 104.5});
        expect(zoneBreak.retestStatus(sell, [bar(1, 104.6)])).toBe(zoneBreak.CANCEL.INSIDE);
        expect(zoneBreak.retestStatus(sell, [bar(1, 104)])).toBeNull();
    });

    test('a gap through the entry and the whole zone ends the setup (the broker fills a resting limit first)', () => {
        expect(zoneBreak.retestStatus(SETUP, [bar(1, 101)])).toBe(zoneBreak.CANCEL.INSIDE);
    });

    test('bars after the window and bars at or before the break bar are not read', () => {
        expect(zoneBreak.retestStatus(SETUP, [bar(0, 100), bar(-1, 100)])).toBeNull();
        expect(zoneBreak.retestStatus(SETUP, [bar(1, 108), bar(2, 109), bar(3, 110), bar(4, 100)]))
            .toBe(zoneBreak.CANCEL.WINDOW);
    });

    test('the window is a fixed research default of 8 closed LTF bars', () => {
        expect(zoneBreak.RETEST_WINDOW_BARS).toBe(8);
    });
});

describe('the setting', () => {
    test('absent or reversal is off; break_retest is on', () => {
        expect(zoneBreak.isOn(createParams())).toBe(false);
        expect(zoneBreak.isOn(createParams({zoneTradeMode: 'reversal'}))).toBe(false);
        expect(zoneBreak.isOn(P)).toBe(true);
        expect(zoneBreak.isOn(null)).toBe(false);
    });

    test('the default parameters have no zoneTradeMode, so every parameter hash without it is unchanged', () => {
        expect(Object.prototype.hasOwnProperty.call(createParams(), 'zoneTradeMode')).toBe(false);
    });

    test('a config writes the key only when on', () => {
        expect(zoneBreak.configEntry(undefined)).toEqual({});
        expect(zoneBreak.configEntry('reversal')).toEqual({});
        expect(zoneBreak.configEntry('break_retest')).toEqual({zoneTradeMode: 'break_retest'});
        expect(() => zoneBreak.configEntry('breakout')).toThrow(
            'zoneTradeMode must be one of reversal, break_retest; got breakout');
    });

    test.each([
        [{exitRules: 'legacy'}, 'exitRules spec'],
        [{exitPlan: 'zone_target'}, 'an exit plan with an R target (plan1 or plan2)'],
        [{entryMode: 'confirmation'}, 'entryMode limit'],
        [{sizingMode: 'legacy'}, 'sizingMode spec'],
    ])('break_retest refuses %p', (override, need) => {
        const p = createParams(Object.assign({zoneTradeMode: 'break_retest'}, override));
        expect(() => zoneBreak.assertZoneTradeMode(p)).toThrow(`zoneTradeMode break_retest needs ${need}`);
        // The same settings are fine for the reversal rules
        expect(() => zoneBreak.assertZoneTradeMode(Object.assign({}, p, {zoneTradeMode: 'reversal'})))
            .not.toThrow();
    });

    test('zone_target with an explicit R target is accepted', () => {
        expect(() => zoneBreak.assertZoneTradeMode(createParams({zoneTradeMode: 'break_retest',
            exitPlan: 'zone_target', takeProfitAtR: 3}))).not.toThrow();
    });
});
