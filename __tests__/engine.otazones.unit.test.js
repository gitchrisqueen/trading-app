/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// T28d (issue #422): the confirmation entry and the stacked-zone choice under `scoreMode: 'ota'`, as
// docs/plans/ota-core-alignment.md sections 2 and 3 define them. Synthetic bars and zones only.

jest.mock('deribit-v2-ws-gitchrisqueen');
const otaZones = require('../src/engine/otazones');
const zones = require('../src/engine/zones');
const exits = require('../src/engine/exits');
const oddsEnhancers = require('../src/engine/oddsenhancers');
const StrategyEngine = require('../src/engine/strategyengine');
const {createParams, assertScoringRules, SCORE_MODES} = require('../src/engine/params');
const SimBroker = require('../src/backtest/simbroker');
const otaScore = require('../src/engine/otascore');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF} = require('./fixtures/harness');

const P = createParams({scoreMode: 'ota'});

/** A spec-shaped zone: an array of one bar carrying its type and lines. */
function zone(time, proximal, distal, type = 'demand') {
    return Object.assign([{time: time, open: proximal, high: proximal, low: distal, close: proximal}],
        {zoneType: type, proximal: proximal, distal: distal});
}

function mapOf(...list) {
    return new Map(list.map((z) => [z[0].time, z]));
}

const lines = (z) => [z.proximal, z.distal];

describe('parameters: the ota score mode and P7', () => {
    test('ota is a score mode and the engine starts with it', () => {
        expect(SCORE_MODES).toContain('ota');
        expect(() => assertScoringRules(P, false)).not.toThrow();
        expect(() => new StrategyEngine({scoreMode: 'ota'})).not.toThrow();
    });

    test('P7 defaults to 0.5, is not in DEFAULT_PARAMS (a new default changes every parameter hash) and is checked',
        () => {
            expect(otaZones.DEFAULT_STACK_GAP_FRACTION).toBe(0.5);
            expect(otaZones.stackGapFraction(P)).toBe(0.5);
            expect(otaZones.stackGapFraction({otaStackGapFraction: 0})).toBe(0);
            expect(Object.keys(P).filter((k) => k.startsWith('ota'))).toEqual([]);
            for (const bad of [-0.1, NaN, 'x']) {
                expect(() => otaZones.stackGapFraction({otaStackGapFraction: bad})).toThrow(/otaStackGapFraction/);
            }
        });
});

describe('rule 3.1 and 3.6: candidates', () => {
    test('a demand zone whose proximal line is at or above price is not a candidate; none means no trade', () => {
        const above = zone(1, 101, 99);
        const at = zone(2, 100, 98);
        expect(otaZones.candidates(mapOf(above, at), true, 100)).toEqual([]);
        expect(otaZones.chooseZone(mapOf(above, at), 'demand', 100, P)).toBe(false);
        expect(otaZones.chooseZone(new Map(), 'demand', 100, P)).toBe(false);
        expect(otaZones.chooseZone(undefined, 'demand', 100, P)).toBe(false);
        expect(otaZones.chooseZone(mapOf(zone(1, 95, 94)), 'demand', 0, P)).toBe(false);
    });

    test('a supply zone whose proximal line is at or below price is not a candidate', () => {
        expect(otaZones.chooseZone(mapOf(zone(1, 99, 101, 'supply'), zone(2, 100, 102, 'supply')), 'supply', 100, P))
            .toBe(false);
    });

    test('with one candidate the result is that zone', () => {
        const only = zone(1, 95, 94);
        expect(otaZones.chooseZone(mapOf(only), 'demand', 100, P)).toBe(only);
    });
});

describe('rule 3.2: the nearest zone, a tie to the newer', () => {
    test('proximal lines 95 (older) and 97 (newer), price 100: the 97 zone, whatever the map order', () => {
        const older = zone(1, 95, 94);
        const newer = zone(2, 97, 96);
        expect(otaZones.chooseZone(mapOf(older, newer), 'demand', 100, P)).toBe(newer);
        expect(otaZones.chooseZone(mapOf(newer, older), 'demand', 100, P)).toBe(newer);
    });

    test('the nearest zone beats a newer one that is farther away (unlike getLatestZone)', () => {
        const near = zone(1, 97, 96);
        const newerFar = zone(9, 90, 89);
        const map = mapOf(near, newerFar);
        expect(zones.getLatestZone(map)).toBe(newerFar);
        expect(otaZones.chooseZone(map, 'demand', 100, P)).toBe(near);
    });

    test('both proximal lines at 97: the newer zone is the nearest; they overlap, so the stack then decides', () => {
        const older = zone(1, 97, 96);
        const newer = zone(2, 97, 96.5);
        for (const map of [mapOf(older, newer), mapOf(newer, older)]) {
            expect(otaZones.candidates(map, true, 100)[0].zone).toBe(newer);
            const out = otaZones.chooseStack(map, 'demand', 100, P);
            expect(out.stack[0]).toBe(newer);
            // Rule 3.3 and 3.4: two zones with the same proximal line overlap, so the outer one (the farther
            // distal line, here the older zone) is the zone traded
            expect(out.zone).toBe(older);
        }
        // With equal distal lines too, the newer zone is both the nearest and the outer one
        const twin = zone(3, 97, 96);
        expect(otaZones.chooseZone(mapOf(older, twin), 'demand', 100, P)).toBe(twin);
    });

    test('supply is the mirror: the proximal line nearest above price', () => {
        const near = zone(1, 103, 104, 'supply');
        const far = zone(9, 110, 111, 'supply');
        expect(otaZones.chooseZone(mapOf(near, far), 'supply', 100, P)).toBe(near);
    });
});

describe('rule 3.3: the stack (A: proximal 97, distal 96; stackGap = 0.5 x 1 = 0.5)', () => {
    const A = () => zone(1, 97, 96);

    test('gap clause: B 0.2 below A\'s distal line stacks', () => {
        const B = zone(2, 95.8, 94.8);
        expect(otaZones.chooseStack(mapOf(A(), B), 'demand', 100, P).stack).toHaveLength(2);
    });

    test('gap too wide: B 0.6 below does not stack', () => {
        const a = A();
        const B = zone(2, 95.4, 94.4);
        const out = otaZones.chooseStack(mapOf(a, B), 'demand', 100, P);
        expect(out.stack).toEqual([a]);
        expect(out.zone).toBe(a);
    });

    test('a gap of exactly the limit stacks (0.5 below)', () => {
        const B = zone(2, 95.5, 94.5);
        expect(otaZones.chooseStack(mapOf(A(), B), 'demand', 100, P).stack).toHaveLength(2);
    });

    test('overlap clause: B (96.2 / 95) overlaps A and stacks', () => {
        const B = zone(2, 96.2, 95);
        const out = otaZones.chooseStack(mapOf(A(), B), 'demand', 100, P);
        expect(out.stack).toHaveLength(2);
        expect(out.zone).toBe(B);
    });

    test('a zone inside the outer zone joins the stack and does not move the stop', () => {
        const a = A();
        const inside = zone(2, 96.8, 96.3);
        const out = otaZones.chooseStack(mapOf(a, inside), 'demand', 100, P);
        expect(out.stack).toHaveLength(2);
        expect(out.zone).toBe(a);
    });

    test('the stack grows outward: C joins through B, not through A', () => {
        const a = A();
        const b = zone(2, 95.8, 94.8);
        const c = zone(3, 94.4, 93.4);
        const out = otaZones.chooseStack(mapOf(a, b, c), 'demand', 100, P);
        expect(out.stack).toHaveLength(3);
        expect(out.zone).toBe(c);
        // C is 1.4 below A's distal line, too far from A alone
        expect(otaZones.chooseStack(mapOf(a, c), 'demand', 100, P).stack).toEqual([a]);
    });

    test('stackGap scales with the inner zone height and is a parameter', () => {
        const a = zone(1, 100, 90);
        const b = zone(2, 88, 85);
        expect(otaZones.chooseZone(mapOf(a, b), 'demand', 110, P)).toBe(b);
        expect(otaZones.chooseZone(mapOf(a, b), 'demand', 110, createParams({scoreMode: 'ota',
            otaStackGapFraction: 0.1}))).toBe(a);
    });

    test('supply stacks upward: the outer zone is the farthest distal line', () => {
        const a = zone(1, 103, 104, 'supply');
        const b = zone(2, 104.2, 105.2, 'supply');
        const out = otaZones.chooseStack(mapOf(a, b), 'supply', 100, P);
        expect(out.stack).toHaveLength(2);
        expect(out.zone).toBe(b);
        expect(otaZones.chooseZone(mapOf(a, zone(2, 104.6, 105.6, 'supply')), 'supply', 100, P)).toBe(a);
    });
});

describe('rule 3.4: entry and stop come from the outermost zone', () => {
    test('A with the gap-clause B: the limit is at 95.8 and the stop below 94.8', () => {
        const chosen = otaZones.chooseZone(mapOf(zone(1, 97, 96), zone(2, 95.8, 94.8)), 'demand', 100, P);
        expect(lines(chosen)).toEqual([95.8, 94.8]);
        // The buffered stop sits beyond the distal line, never between the two zones
        const stop = exits.bufferedStop('buy', chosen.distal, P, 0.25, 0);
        expect(stop).toBeLessThan(94.8);
        expect(stop).toBeLessThan(96);
        expect(exits.limitEntry('buy', chosen.proximal, P, 0.25)).toBe(95.8);
    });
});

describe('zoneForCell: only ota changes the choice', () => {
    test('every other mode keeps getLatestZone', () => {
        const near = zone(1, 97, 96);
        const newerFar = zone(9, 90, 89);
        const map = mapOf(near, newerFar);
        for (const scoreMode of ['threshold', 'seiden']) {
            expect(otaZones.zoneForCell(map, 'demand', 100, createParams({scoreMode: scoreMode}))).toBe(newerFar);
        }
        expect(otaZones.zoneForCell(map, 'demand', 100, P)).toBe(near);
        expect(otaZones.isOn(undefined)).toBe(false);
        expect(otaZones.zoneForCell(new Map(), 'demand', 100, createParams())).toBe(false);
    });
});

describe('the entry mode is chosen per setup under ota (the score map itself is #421)', () => {
    test('entryParams gives a copy with the entry mode of the score, not the global entryMode', () => {
        const params = createParams({scoreMode: 'ota', entryMode: 'confirmation', minOddsEnhancerScore: 5});
        const chosen = oddsEnhancers.entryParams(params, 6);
        expect(chosen).not.toBe(params);
        expect(chosen.entryMode).toBe('limit');
        // The other modes are unchanged
        const threshold = createParams({entryMode: 'confirmation'});
        expect(oddsEnhancers.entryParams(threshold, 8)).toBe(threshold);
    });
});

describe('rules 2.3 to 2.6: the confirmation entry', () => {
    const bar = (time, low, high, close) => ({time: time, open: close, high: high, low: low, close: close});

    test('2.4: [low 99 close 99.5, close 101] with proximal 100 and distal 98 confirm on the second bar', () => {
        const bars = [bar(1, 99, 99.9, 99.5), bar(2, 100.2, 101.2, 101)];
        expect(exits.confirmationEntry('buy', 100, 98, bars)).toEqual({price: 101, time: 2});
    });

    test('2.4: a later bar never confirms the same visit', () => {
        const bars = [bar(1, 99, 99.9, 99.5), bar(2, 100.2, 101.2, 101), bar(3, 101, 102.5, 102)];
        expect(exits.confirmationEntry('buy', 100, 98, bars)).toBeNull();
    });

    test('2.3: no bar that reaches the proximal line means no signal', () => {
        expect(exits.confirmationEntry('buy', 100, 98, [bar(1, 101, 102, 101.5), bar(2, 101.2, 103, 102)]))
            .toBeNull();
    });

    test('2.6: a close below the distal line before the confirming bar ends the setup', () => {
        const bars = [bar(1, 97.5, 99, 97.9), bar(2, 100.2, 101.2, 101)];
        expect(exits.confirmationEntry('buy', 100, 98, bars)).toBeNull();
    });

    test('sell is the mirror', () => {
        const bars = [bar(1, 100.1, 101, 100.5), bar(2, 98.8, 99.8, 99)];
        expect(exits.confirmationEntry('sell', 100, 102, bars)).toEqual({price: 99, time: 2});
    });

    test('2.5/2.7: under ota a confirmation entry is a market entry at the confirming close, stop past distal', () => {
        const bo = {direction: 'buy', entry: {price: 100, orderType: 'buy_limit'}, stop: {price: 98},
            target: {price: 130}};
        const market = {tick: 0.25, atr: 0, orderTypes: {buymarket: 'buy_market', sellmarket: 'sell_market'},
            barsAfterLegOut: [bar(1, 99, 99.9, 99.5), bar(2, 100.2, 101.2, 101)]};
        // Stub action: the entry mode the score map gives a score of 8 (rule 1.8, wired in by #421)
        const params = createParams({scoreMode: 'ota', stopBufferAtr: 0, entryMode: 'confirmation'});
        expect(exits.applySpecPlan(bo, params, market)).toBe(bo);
        expect(bo.entry).toEqual({price: 101, orderType: 'buy_market'});
        expect(bo.confirmedBarTime).toBe(2);
        expect(bo.stop.price).toBeLessThan(98);
    });

    test('2.7: a limit entry under ota stays a limit entry at the proximal line', () => {
        const bo = {direction: 'buy', entry: {price: 100, orderType: 'buy_limit'}, stop: {price: 98},
            target: {price: 130}};
        const params = createParams({scoreMode: 'ota', entryMode: 'limit'});
        exits.applySpecPlan(bo, params, {tick: 0.25, atr: 0, barsAfterLegOut: []});
        expect(bo.entry).toEqual({price: 100, orderType: 'buy_limit'});
    });

    test('with no confirming bar, no trade', () => {
        const bo = {direction: 'buy', entry: {price: 100, orderType: 'buy_limit'}, stop: {price: 98},
            target: {price: 130}};
        const params = createParams({scoreMode: 'ota', entryMode: 'confirmation'});
        expect(exits.applySpecPlan(bo, params, {tick: 0.25, atr: 0, barsAfterLegOut: [],
            orderTypes: {buymarket: 'buy_market'}})).toBe(false);
    });
});

describe('fill timing in the simulated broker: an order placed on bar t fills from bar t+1', () => {
    const I = 'BTC-PERPETUAL';
    const T0 = 1700000000000;
    const MIN = 60000;
    const m = (i, open, high, low, close) => ({time: T0 + i * MIN, open, high, low, close});

    // A 5-minute confirming bar c covers 1-minute bars 0 to 4 and closes at the end of bar 4. It is known only
    // when bar 4 has been processed; the order is placed then, so bar 4 can never fill it.
    test('a confirmation market buy placed at the close of bar c fills at the open of the next bar', async () => {
        const b = new SimBroker({depositBTC: 1});
        const oneMinute = [m(0, 100, 100.5, 99, 99.5), m(1, 99.5, 100, 99, 99.5), m(2, 99.5, 100.5, 99.5, 100.5),
            m(3, 100.5, 101, 100.5, 101), m(4, 101, 101.5, 100.5, 101)];
        const confirmed = exits.confirmationEntry('buy', 100, 98, [
            {time: T0 - 5 * MIN, open: 100.5, high: 100.5, low: 99.5, close: 99.8},
            {time: T0, open: 99.8, high: 101.5, low: 99, close: 101}]);
        expect(confirmed).toEqual({price: 101, time: T0});
        let fills = [];
        for (const bar of oneMinute) {
            fills = fills.concat(b.process(bar));
        }
        expect(fills).toEqual([]);
        await b.placeOrder(I, 'buy_market', 30, 0, 'u|entry');
        const next = m(5, 101.5, 102, 101, 101.5);
        const out = b.process(next);
        expect(out).toHaveLength(1);
        // The open of bar 5 plus two ticks of slippage, never the 5-minute close of 101
        expect(out[0]).toMatchObject({price: 102.5, amount: 30, liquidity: 'taker'});
    });

    test('with trade_through (the go/no-go default) a resting limit is not filled by a touch, only by trading through',
        async () => {
            const b = new SimBroker({depositBTC: 1});
            expect(b.fillRule).toBe('trade_through');
            b.process(m(0, 101, 102, 100.5, 101));
            // Decision at the close of bar 0: a buy limit at the proximal line 100. Bar 0 went nowhere near it, and
            // an order placed now is eligible from bar 1 only
            await b.placeOrder(I, 'buy_limit', 30, 100, 'u|entry');
            expect(b.process(m(1, 101, 101.5, 100, 100.5))).toHaveLength(0);
            const out = b.process(m(2, 100.5, 100.5, 99.5, 100));
            expect(out).toHaveLength(1);
            expect(out[0]).toMatchObject({price: 100, liquidity: 'maker'});
        });

    test('an order placed after bar t whose range went through the limit does not fill on bar t', async () => {
        const b = new SimBroker({depositBTC: 1});
        // Bar t trades through 100 and closes above it: the decision follows it
        expect(b.process(m(0, 100.5, 101, 99, 100.5))).toHaveLength(0);
        await b.placeOrder(I, 'buy_limit', 30, 100, 'u|entry');
        // Bar t+1 stays above the limit: still no fill (the order does not reach back to bar t)
        expect(b.process(m(1, 100.5, 101, 100.5, 100.5))).toHaveLength(0);
        expect((await b.getOpenOrders(I)).result).toHaveLength(1);
    });
});

describe('the engine under ota chooses the zone (TRADE fixture)', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    // The six-enhancer score (#421) of these hand-built setups is not what the tests are about: take any score as a
    // limit entry, so the zone choice alone decides the bracket
    const LIMIT_ANY = {otaConfirmMinScore: 0, otaLimitMinScore: 1};

    // The TRADE fixture's demand zone is 92 (proximal) to 88 (distal); its opposing supply sits at 120.
    function setup(extraDemand, params) {
        const {tl, connector} = makeLogic({bars: {[LTF]: f.TRADE}, price: f.TRADE_PRICE, logic: {params: params}});
        tl.assessTimeFrame(LTF);
        const maps = tl.zoneMap.get(LTF);
        const demand = new Map([...maps.demand, ...extraDemand.map((z) => [z[0].time, z])]);
        const result = {zones: {LTF: Object.assign({}, maps, {demand: demand})},
            freshnessStates: {LTF: new Map()}, htfReward: 3, htfRisk: 1, curve: 'EQUAL', trend: 'UP'};
        const snapshot = {timeframes: {LTF: LTF}, prices: {LTF: f.TRADE_PRICE}, now: f.NOW,
            orderTypes: connector.getOrderTypes()};
        const se = new StrategyEngine(params);
        return {tl, se, result, snapshot, barMaps: {LTF: tl.barMap.get(LTF)},
            real: tl.getLatestDemandTimeFrame(LTF)};
    }

    const buyIntent = (se, s) => se.decideTrades(s.result, s.barMaps, s.snapshot, se.params)
        .find((i) => i.bracketOrder.direction === 'buy');

    test('a stacked outer zone sets the entry and the stop; the default mode still takes the newest zone', () => {
        // Older (key 1) and farther: proximal 87.5 is 0.5 below the real zone's distal line (88)
        const outer = zone(1, 87.5, 85);
        const ota = setup([outer], {scoreMode: 'ota', stopBufferAtr: 0, stopBufferTicks: 0,
            ...LIMIT_ANY});
        const intent = buyIntent(ota.se, ota);
        expect(intent.bracketOrder.entry.price).toBe(87.5);
        expect(intent.bracketOrder.stop.price).toBe(85);
        const base = setup([outer], {stopBufferAtr: 0, stopBufferTicks: 0});
        const newest = buyIntent(base.se, base);
        expect(newest.bracketOrder.entry.price).toBe(base.real.proximal);
    });

    test('a farther zone that does not stack is ignored under ota even when it is newer', () => {
        const newerFar = zone(f.NOW, 80, 78);
        const ota = setup([newerFar], {scoreMode: 'ota', stopBufferAtr: 0, stopBufferTicks: 0, ...LIMIT_ANY});
        expect(buyIntent(ota.se, ota).bracketOrder.entry.price).toBe(ota.real.proximal);
        const base = setup([newerFar], {stopBufferAtr: 0, stopBufferTicks: 0});
        expect(buyIntent(base.se, base)).toBeDefined();
        expect(base.se.params.scoreMode).toBe('threshold');
    });

    test('no candidate under ota means no intent for the cell', () => {
        const s = setup([], {scoreMode: 'ota'});
        s.snapshot.prices.LTF = 90;
        expect(s.se.decideTrades(s.result, s.barMaps, s.snapshot, s.se.params)
            .filter((i) => i.bracketOrder.direction === 'buy')).toEqual([]);
    });

    test('TradingLogic and StrategyEngine choose the same zone', () => {
        const params = {scoreMode: 'ota', stopBufferAtr: 0, stopBufferTicks: 0};
        const {tl} = makeLogic({bars: {[LTF]: f.TRADE}, price: f.TRADE_PRICE, logic: {params: params}});
        tl.assessTimeFrame(LTF);
        tl.curve = tl.curvePlacements.EQUAL;
        tl.trend = tl.trends.UP;
        const outer = zone(1, 87.5, 85);
        tl.zoneMap.get(LTF).demand.set(1, outer);
        const chosen = otaZones.chooseZone(tl.zoneMap.get(LTF).demand, 'demand', f.TRADE_PRICE, tl.params);
        expect(chosen).toBe(outer);
        const spy = jest.spyOn(tl, 'getTradeOrder');
        tl.determineTrades();
        expect(spy.mock.calls.some(([z]) => z === outer)).toBe(true);
    });
});

describe('the ota score map reaches the entry through decide (#445)', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.restoreAllMocks());

    // The TRADE fixture's demand zone is 92 (proximal) to 88 (distal). Bars 11 and 12 rally away from it; each tail
    // below is a visit that ends on the last closed bar, which is the bar the confirmation entry reads.
    const tail = (...rows) => f.TRADE.concat(rows.map((r, i) => f.bar(13 + i, ...r)));
    // A bar that reaches the proximal line and closes back above it (rule 2.3: the first branch)
    const REACH = tail([105, 105.5, 91.5, 93]);
    // A bar that closes inside the zone, then one that closes above the proximal line without reaching it (rule 2.4:
    // the second branch, "the prior bar closed inside the zone")
    const PRIOR_INSIDE = tail([105, 105.5, 90, 91.5], [91.5, 94, 92.5, 93]);
    const NO_SIGNAL = f.TRADE;

    /** Stub the six enhancers so their points sum to `total`, filled in the order of the spec (strength first). */
    function scored(total) {
        const order = ['strength', 'profitMargin', 'bigPicture', 'retracements', 'time', 'arrival'];
        const caps = [2, 2, 2, 2, 1, 1];
        let left = total;
        const enhancers = {};
        order.forEach((name, i) => {
            enhancers[name] = Math.min(caps[i], left);
            left -= enhancers[name];
        });
        jest.spyOn(otaScore, 'scoreSetup').mockReturnValue(enhancers);
    }

    function intentFor(bars, price, score, params = {}) {
        scored(score);
        const logic = {scoreMode: 'ota', stopBufferAtr: 0, stopBufferTicks: 0, ...params};
        const {tl, connector} = makeLogic({bars: {[LTF]: bars}, price: price, logic: {params: logic}});
        tl.assessTimeFrame(LTF);
        const maps = tl.zoneMap.get(LTF);
        const result = {zones: {LTF: maps}, freshnessStates: {LTF: new Map()}, htfReward: 3, htfRisk: 1,
            curve: 'EQUAL', trend: 'UP'};
        const snapshot = {timeframes: {LTF: LTF}, prices: {LTF: price}, now: f.NOW,
            orderTypes: connector.getOrderTypes()};
        const se = new StrategyEngine(logic);
        return se.decideTrades(result, {LTF: tl.barMap.get(LTF)}, snapshot, se.params)
            .find((i) => i.bracketOrder.direction === 'buy');
    }

    test('the map itself: 9 limit, 8 confirmation, 7 no trade, at the default scores', () => {
        expect(oddsEnhancers.decide(9, P)).toEqual({accepted: true, entryMode: 'limit', reason: null});
        expect(oddsEnhancers.decide(10, P).entryMode).toBe('limit');
        expect(oddsEnhancers.decide(8, P)).toEqual({accepted: true, entryMode: 'confirmation', reason: null});
        expect(oddsEnhancers.decide(7, P)).toEqual({accepted: false, entryMode: null, reason: 'Score was too low'});
        // The engine's own entry mode follows the score, whatever the global entryMode says
        expect(oddsEnhancers.entryParams(createParams({scoreMode: 'ota', entryMode: 'limit'}), 8).entryMode)
            .toBe('confirmation');
        expect(oddsEnhancers.entryParams(createParams({scoreMode: 'ota', entryMode: 'confirmation'}), 9).entryMode)
            .toBe('limit');
    });

    test('a score of 8 with a confirming bar is a confirmation entry: a market buy at that bar\'s close', () => {
        const intent = intentFor(REACH, 93, 8);
        expect(intent).toMatchObject({accepted: true, score: 8, entryMode: 'confirmation', reason: null});
        expect(intent.bracketOrder.entry).toMatchObject({price: 93, orderType: 'buy_market'});
        expect(intent.bracketOrder.confirmedBarTime).toBe(REACH[REACH.length - 1].time);
        // The stop sits past the distal line (88), not at the proximal line
        expect(intent.bracketOrder.stop.price).toBeLessThan(88 + 1e-9);
    });

    test('a score of 9 on the same bars is a limit entry at the proximal line', () => {
        const intent = intentFor(REACH, 93, 9);
        expect(intent).toMatchObject({accepted: true, score: 9, entryMode: 'limit'});
        expect(intent.bracketOrder.entry).toMatchObject({price: 92, orderType: 'buy_limit'});
        expect(intent.bracketOrder.confirmedBarTime).toBeUndefined();
    });

    test('a score of 7 is no trade, with the reason', () => {
        const intent = intentFor(REACH, 93, 7);
        expect(intent).toMatchObject({accepted: false, score: 7, entryMode: null, reason: 'Score was too low'});
    });

    test('a score of 8 with no confirming bar builds no bracket for the cell', () => {
        expect(intentFor(NO_SIGNAL, f.TRADE_PRICE, 8)).toBeUndefined();
        // A score of 9 on the same bars still rests a limit order
        expect(intentFor(NO_SIGNAL, f.TRADE_PRICE, 9)).toMatchObject({accepted: true, entryMode: 'limit'});
    });

    test('rule 2.4, second branch: the prior bar closed inside the zone and this bar closes back above the line', () => {
        const intent = intentFor(PRIOR_INSIDE, 93, 8);
        expect(intent).toMatchObject({accepted: true, entryMode: 'confirmation'});
        expect(intent.bracketOrder.entry).toMatchObject({price: 93, orderType: 'buy_market'});
        expect(intent.bracketOrder.confirmedBarTime).toBe(PRIOR_INSIDE[PRIOR_INSIDE.length - 1].time);
        // That last bar's low (92.5) stays above the proximal line, so the first branch alone gives no signal
        const last = PRIOR_INSIDE[PRIOR_INSIDE.length - 1];
        expect(last.low).toBeGreaterThan(92);
        expect(exits.confirmationEntry('buy', 92, 88, [last])).toBeNull();
    });

    test('the prior bar outside the zone: the same last bar gives no signal', () => {
        const outside = tail([105, 105.5, 100, 101], [101, 102, 92.5, 93]);
        expect(intentFor(outside, 93, 8)).toBeUndefined();
    });

    test('TradingLogic gives the same entry for a score of 8', () => {
        scored(8);
        const logic = {scoreMode: 'ota', stopBufferAtr: 0, stopBufferTicks: 0};
        const {tl, connector} = makeLogic({bars: {[LTF]: REACH}, price: 93, logic: {params: logic}});
        tl.assessTimeFrame(LTF);
        tl.curve = tl.curvePlacements.EQUAL;
        tl.trend = tl.trends.UP;
        const spy = jest.spyOn(tl, 'getTradeOrder');
        tl.determineTrades();
        const orders = spy.mock.results.map((r) => r.value).filter((o) => o && o.bracketOrder);
        const buy = orders.find((o) => o.bracketOrder.direction === 'buy');
        expect(buy.bracketOrder.entry).toMatchObject({price: 93, orderType: connector.getOrderTypes().buymarket});
    });
});
