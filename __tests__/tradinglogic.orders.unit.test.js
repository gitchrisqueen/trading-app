/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): order flow not covered by tradinglogic.bracket.unit.test.js
// (queueOrder, placeQueuedBracketOrders, handleMissedEntries, updateTrailStops,
// removeBrokenBracketOrders). Assertions are on the calls the fake connector records.
// Buy bracket used throughout: stop 9900, entry 10000, target 10300 (risk 100, reward 300).

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF, INSTRUMENT} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';
const SELL_UID = 'S:10100|E:10000|T:9700|1700000000|1700000100';
const OE = {freshness: 3, strength: 2, time: 2, profitZone: 3};

function logic(price) {
    const {tl, connector} = makeLogic({price: price});
    tl.bracketReleaseGraceMs = 0;
    return {tl, connector};
}

/** The pre-T23 exit rules, allowed in a backtest only. */
function legacyLogic(price) {
    const {tl, connector} = makeLogic({price: price, logic: {backtest: true, params: {exitRules: 'legacy'}}});
    tl.bracketReleaseGraceMs = 0;
    return {tl, connector};
}

function buyBracket(tl) {
    return tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300, OE);
}

function sellBracket(tl) {
    return tl.createCompleteBracketOrder(tl.getBracketOrderBlank().SELL, 10100, 10000, 9700, OE);
}

/** A bracket map as getOpenOrdersAsBracketOrdersMap builds it: uid -> Map(leg -> details). */
function bracketMap(uid, legs) {
    const entries = Object.entries(legs).map(([leg, d]) => [leg, Object.assign({label: uid + '|' + leg}, d)]);
    return new Map([[uid, new Map(entries)]]);
}

describe('queueOrder', () => {
    test('queues under the bracket uid (prices and zone times in seconds)', () => {
        const {tl} = logic(10000);
        const bo = buyBracket(tl);
        tl.queueOrder(bo, 1700000000000, 1700000100000);
        expect([...tl.getQueuedOrders().keys()]).toEqual([UID]);
        expect(tl.getQueuedOrders().get(UID)).toBe(bo);
    });

    test('a second order with the same uid does not replace the first', () => {
        const {tl} = logic(10000);
        const first = buyBracket(tl);
        tl.queueOrder(first, 1700000000000, 1700000100000);
        tl.queueOrder(buyBracket(tl), 1700000000000, 1700000100000);
        expect(tl.getQueuedOrders().size).toBe(1);
        expect(tl.getQueuedOrders().get(UID)).toBe(first);
    });
});

describe('placeQueuedBracketOrders', () => {
    function queued(price, bracket = buyBracket, uid = UID, make = logic) {
        const {tl, connector} = make(price);
        tl.ordersQueue.set(uid, bracket(tl));
        return {tl, connector};
    }

    test('price within a third of the reward past the entry: a limit entry', async () => {
        const {tl, connector} = queued(10080);
        await tl.placeQueuedBracketOrders();
        // Size (T18), by hand. Equity 1 BTC, risk 1% = 0.01 BTC. Entry 10000, stop 9900. Stop slippage 2 ticks x 0.5
        // = 1, so the stop fills at 9899; taker fee 0.0005. Loss per USD = (1/9899 - 1/10000) + 0.0005 / 9899
        // = 1.020305e-6 + 5.0510e-8 = 1.070815e-6 BTC. 0.01 / 1.070815e-6 = 9338.68 USD. Leverage cap 3 x 10080 =
        // 30240 USD does not bind. Rounded down to the 10 USD step: 9330
        expect(connector.callsTo('placeOrder').map((c) => c.args)).toEqual(
            [[INSTRUMENT, 'buy_limit', 9330, 10000, UID + '|entry', false]]);
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    // Issue #179 (spec section 10): a limit entry goes "before price reaches the proximal line". Once price is at
    // the entry or past it toward the stop, the limit entry is missed: no order is sent and the bracket leaves the
    // queue. Buy bracket: stop 9900, entry 10000. Sell bracket: stop 10100, entry 10000.
    describe('spec rules: a limit entry is not placed once price is inside the zone (#179)', () => {
        test.each([
            ['buy, price inside the zone', 9950, buyBracket, UID],
            ['buy, price exactly on the entry (the proximal line)', 10000, buyBracket, UID],
            ['buy, price exactly on the stop', 9900, buyBracket, UID],
            ['buy, price beyond the stop', 9800, buyBracket, UID],
            ['sell, price inside the zone', 10050, sellBracket, SELL_UID],
            ['sell, price exactly on the entry (the proximal line)', 10000, sellBracket, SELL_UID],
            ['sell, price exactly on the stop', 10100, sellBracket, SELL_UID],
            ['sell, price beyond the stop', 10200, sellBracket, SELL_UID]
        ])('%s: nothing is sent and the bracket leaves the queue', async (label, price, bracket, uid) => {
            const {tl, connector} = queued(price, bracket, uid);
            await tl.placeQueuedBracketOrders();
            expect(connector.callsTo('placeOrder')).toHaveLength(0);
            expect(tl.getQueuedOrders().has(uid)).toBe(false);
            // A missed entry is not a finished trade (#121): the uid is not refused later
            expect(tl.tradeManager._finishedUids.has(uid)).toBe(false);
        });

        test.each([
            ['buy, one tick above the entry', 10000.5, buyBracket, UID, 'buy_limit'],
            ['sell, one tick below the entry', 9999.5, sellBracket, SELL_UID, 'sell_limit']
        ])('%s: a limit entry is placed', async (label, price, bracket, uid, type) => {
            const {tl, connector} = queued(price, bracket, uid);
            await tl.placeQueuedBracketOrders();
            expect(connector.callsTo('placeOrder').map((c) => [c.args[1], c.args[3]])).toEqual([[type, 10000]]);
        });

        test.each([['no price yet (0)', 0], ['an unknown price', NaN]])('%s: not missed, waits in the queue',
            async (label, price) => {
                const {tl, connector} = queued(price);
                await tl.placeQueuedBracketOrders();
                expect(connector.callsTo('placeOrder')).toHaveLength(0);
                expect(tl.getQueuedOrders().has(UID)).toBe(true);
            });

        test('price inside the zone while another bracket is open: missed, it does not wait for the instrument',
            async () => {
                // Waiting would place it later, after this visit, with the freshness score it was queued with
                const {tl, connector} = queued(9950);
                connector.position = {size: 10, leverage: 1};
                await tl.placeQueuedBracketOrders();
                expect(tl.getQueuedOrders().has(UID)).toBe(false);
                connector.position = {size: 0, leverage: 1};
                connector.setPrice(INSTRUMENT, 10080);
                await tl.placeQueuedBracketOrders();
                expect(connector.callsTo('placeOrder')).toHaveLength(0);
            });

        test('a later signal for the same zone pair is queued again and placed once price is outside the zone',
            async () => {
                const {tl, connector} = queued(9950);
                await tl.placeQueuedBracketOrders();
                expect(tl.getQueuedOrders().size).toBe(0);
                // The strategy evaluates the zone again on a later bar and queues a new bracket with the same uid
                connector.setPrice(INSTRUMENT, 10080);
                tl.queueOrder(buyBracket(tl), 1700000000000, 1700000100000);
                expect(tl.getQueuedOrders().has(UID)).toBe(true);
                await tl.placeQueuedBracketOrders();
                expect(connector.callsTo('placeOrder').map((c) => [c.args[1], c.args[4]])).toEqual(
                    [['buy_limit', UID + '|entry']]);
            });

        test('a confirmation (market) entry is decided by its own path, not by this rule', async () => {
            // Market entry at 10000, price 9990: inside the zone, clear of the stop, not worse than the entry
            const {tl, connector} = queued(9990, (t) => {
                const bo = buyBracket(t);
                bo.entry.orderType = 'buy_market';
                return bo;
            });
            await tl.placeQueuedBracketOrders();
            expect(connector.callsTo('placeOrder').map((c) => c.args[1])).toEqual(['buy_market']);
        });
    });

    // The rule before #179, kept under exitRules 'legacy' (backtest only) for comparison
    describe('legacy exit rules: an entry inside the zone becomes a stop-market order', () => {
        test('price between stop and entry: the entry becomes a stop-market order', async () => {
            const {tl, connector} = queued(9950, buyBracket, UID, legacyLogic);
            await tl.placeQueuedBracketOrders();
            // Size as in the limit test above: 9330 (leverage cap 3 x 9950 = 29850 USD does not bind)
            expect(connector.callsTo('placeOrder').map((c) => c.args)).toEqual(
                [[INSTRUMENT, 'buy_stop_market', 9330, 10000, UID + '|entry', false]]);
            expect(tl.getQueuedOrders().size).toBe(0);
        });

        test('a sell bracket uses the sell order types', async () => {
            const {tl, connector} = queued(10050, sellBracket, SELL_UID, legacyLogic);
            await tl.placeQueuedBracketOrders();
            expect(connector.callsTo('placeOrder').map((c) => [c.args[1], c.args[4]])).toEqual(
                [['sell_stop_market', SELL_UID + '|entry']]);
        });

        test('price exactly on the entry: a limit entry (the between-check is exclusive)', async () => {
            const {tl, connector} = queued(10000, buyBracket, UID, legacyLogic);
            await tl.placeQueuedBracketOrders();
            expect(connector.callsTo('placeOrder').map((c) => c.args[1])).toEqual(['buy_limit']);
        });

        test('price beyond the stop: not placed, stays queued', async () => {
            const {tl, connector} = queued(9800, buyBracket, UID, legacyLogic);
            await tl.placeQueuedBracketOrders();
            expect(connector.callsTo('placeOrder')).toHaveLength(0);
            expect(tl.getQueuedOrders().has(UID)).toBe(true);
        });
    });

    test('a sell bracket with price within a third of the reward past the entry: a sell limit entry', async () => {
        // T19 moved the stops of the engine-built sell brackets in the other suites, which no longer reach
        // this branch; it is pinned here directly. Delta 50 <= 300 / 3
        const {tl, connector} = queued(9950, sellBracket, SELL_UID);
        await tl.placeQueuedBracketOrders();
        expect(connector.callsTo('placeOrder').map((c) => [c.args[1], c.args[4]])).toEqual(
            [['sell_limit', SELL_UID + '|entry']]);
    });

    test('price more than a third of the reward past the entry: not placed, stays queued', async () => {
        const {tl, connector} = queued(10200);
        await tl.placeQueuedBracketOrders();
        expect(connector.callsTo('placeOrder')).toHaveLength(0);
        expect(tl.getQueuedOrders().has(UID)).toBe(true);
    });

    test('price beyond the stop: not placed', async () => {
        const {tl, connector} = queued(9800);
        await tl.placeQueuedBracketOrders();
        expect(connector.callsTo('placeOrder')).toHaveLength(0);
    });

    test('an open position blocks placement', async () => {
        const {tl, connector} = queued(10080);
        connector.position = {size: 10, leverage: 1};
        await tl.placeQueuedBracketOrders();
        expect(connector.callsTo('placeOrder')).toHaveLength(0);
        expect(tl.getQueuedOrders().has(UID)).toBe(true);
    });

    test('only one bracket is placed when two are ready', async () => {
        const {tl, connector} = queued(10050);
        tl.ordersQueue.set('S:9890|E:10010|T:10310|1700000000|1700000200', tl.createCompleteBracketOrder(
            tl.getBracketOrderBlank().BUY, 9890, 10010, 10310, OE));
        await tl.placeQueuedBracketOrders();
        expect(connector.callsTo('placeOrder')).toHaveLength(1);
        expect(tl.getQueuedOrders().size).toBe(1);
    });

    test('a zero trade size is not placed and stays queued', async () => {
        const {tl, connector} = queued(10080);
        connector.loggedIn = false;
        await tl.placeQueuedBracketOrders();
        expect(connector.callsTo('placeOrder')).toHaveLength(0);
        expect(tl.getQueuedOrders().has(UID)).toBe(true);
    });
});

describe('handleMissedEntries', () => {
    // Spec rule (item 25, T23): cancel once price is more than 1/3 of the reward toward the target. Reward 300, so
    // the line is 10100 for the buy bracket
    test('cancels only the entry once price is more than 1/3 of the reward toward the target', async () => {
        const {tl, connector} = logic(10101);
        await tl.handleMissedEntries(bracketMap(UID, {entry: {direction: 'buy'}}));
        expect(connector.callsTo('cancelByLabel').map((c) => c.args)).toEqual([[UID + '|entry']]);
    });

    test('keeps the entry while price is within 1/3 of the reward', async () => {
        const {tl, connector} = logic(10100);
        await tl.handleMissedEntries(bracketMap(UID, {entry: {direction: 'buy'}}));
        expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
    });

    test('a move toward the stop is not a missed entry', async () => {
        const {tl, connector} = logic(9800);
        await tl.handleMissedEntries(bracketMap(UID, {entry: {direction: 'buy'}}));
        expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
    });

    test('a sell entry is missed once price falls more than 1/3 of the reward', async () => {
        const {tl, connector} = logic(9899);
        await tl.handleMissedEntries(bracketMap(SELL_UID, {entry: {direction: 'sell'}}));
        expect(connector.callsTo('cancelByLabel').map((c) => c.args)).toEqual([[SELL_UID + '|entry']]);
    });

    test('missedEntryFraction sets the line', async () => {
        const {tl, connector} = logic(10101);
        tl.params.missedEntryFraction = 0.5;
        await tl.handleMissedEntries(bracketMap(UID, {entry: {direction: 'buy'}}));
        expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
    });

    test('ignores brackets with no open entry', async () => {
        const {tl, connector} = logic(10250);
        await tl.handleMissedEntries(bracketMap(UID, {stop: {}, target: {}}));
        expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
    });

    test('skips a label it cannot parse', async () => {
        const {tl, connector} = logic(10250);
        await tl.handleMissedEntries(bracketMap('S:x|E:y|T:z|1|2', {entry: {direction: 'buy'}}));
        expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
    });

    describe('legacy exit rules (before T23, backtest comparison only)', () => {
        test('cancels only the entry once price is more than 2/3 of the reward past it', async () => {
            const {tl, connector} = legacyLogic(10250);
            await tl.handleMissedEntries(bracketMap(UID, {entry: {direction: 'buy'}}));
            expect(connector.callsTo('cancelByLabel').map((c) => c.args)).toEqual([[UID + '|entry']]);
        });

        test('keeps the entry while price is within 2/3 of the reward', async () => {
            const {tl, connector} = legacyLogic(10150);
            await tl.handleMissedEntries(bracketMap(UID, {entry: {direction: 'buy'}}));
            expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
        });

        test('skips a label it cannot parse', async () => {
            const {tl, connector} = legacyLogic(10250);
            await tl.handleMissedEntries(bracketMap('S:x|E:y|T:z|1|2', {entry: {direction: 'buy'}}));
            expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
        });
    });
});

describe('removeBrokenBracketOrders', () => {
    test('a stop without a target is cancelled', async () => {
        const {tl, connector} = logic(10000);
        await tl.removeBrokenBracketOrders(bracketMap(UID, {stop: {}}));
        expect(connector.callsTo('cancelByLabel').map((c) => c.args[0])).toEqual([UID + '|stop']);
    });

    test('a target without a stop is cancelled with its entry', async () => {
        const {tl, connector} = logic(10000);
        await tl.removeBrokenBracketOrders(bracketMap(UID, {target: {}, entry: {}}));
        expect(connector.callsTo('cancelByLabel').map((c) => c.args[0])).toEqual([UID + '|target', UID + '|entry']);
    });

    test('a full stop-and-target pair or an entry on its own is left alone', async () => {
        const {tl, connector} = logic(10000);
        await tl.removeBrokenBracketOrders(bracketMap(UID, {stop: {}, target: {}}));
        await tl.removeBrokenBracketOrders(bracketMap(UID, {entry: {}}));
        expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
    });

    test('a bracket whose legs are being armed is skipped', async () => {
        const {tl, connector} = logic(10000);
        tl._arming.set(UID, Promise.resolve(true));
        await tl.removeBrokenBracketOrders(bracketMap(UID, {stop: {}}));
        expect(connector.callsTo('cancelByLabel')).toHaveLength(0);
    });
});

describe('updateTrailStops', () => {
    const longLegs = (stopPrice) => ({
        stop: {direction: 'sell', stop_price: stopPrice, order_id: 's1', amount: 400},
        target: {direction: 'sell', price: 10300, order_id: 't1', amount: 400}
    });
    const shortLegs = (stopPrice) => ({
        stop: {direction: 'buy', stop_price: stopPrice, order_id: 's2', amount: 400},
        target: {direction: 'buy', price: 9700, order_id: 't2', amount: 400}
    });

    // Spec (T23, Plan #1 by default): breakeven at +2R, the stop only toward profit (spec section 11.3)
    test('Plan #1: at +1R the stop does not move yet', async () => {
        const {tl, connector} = logic(10100);
        await tl.updateTrailStops(bracketMap(UID, longLegs(9900)));
        expect(connector.callsTo('editStopOrder')).toHaveLength(0);
    });

    test('Plan #1: at +2R the stop moves to breakeven (the entry)', async () => {
        const {tl, connector} = logic(10200);
        await tl.updateTrailStops(bracketMap(UID, longLegs(9900)));
        expect(connector.callsTo('editStopOrder').map((c) => c.args)).toEqual([['s1', 400, 10000]]);
    });

    test('Plan #1, short: at -2R the stop moves down to the entry', async () => {
        const {tl, connector} = logic(9800);
        await tl.updateTrailStops(bracketMap(SELL_UID, shortLegs(10100)));
        expect(connector.callsTo('editStopOrder').map((c) => c.args)).toEqual([['s2', 400, 10000]]);
    });

    test('a stop already past breakeven is left alone', async () => {
        const {tl, connector} = logic(10250);
        await tl.updateTrailStops(bracketMap(UID, longLegs(10100)));
        expect(connector.callsTo('editStopOrder')).toHaveLength(0);
    });

    test('a bracket with its entry still open is not trailed', async () => {
        const {tl, connector} = logic(10500);
        const legs = Object.assign({entry: {direction: 'buy'}}, longLegs(9900));
        await tl.updateTrailStops(bracketMap(UID, legs));
        expect(connector.callsTo('editStopOrder')).toHaveLength(0);
    });

    describe('legacy exit rules (before T23, backtest comparison only)', () => {
        test('a long stop steps up by 1R once price reaches it', async () => {
            // The pre-T23 rule (formerly KNOWN DEFECT (T23)), kept as exitRules 'legacy':
            // no preset plan; the stop moves to max(stop, entry) + 1R
            const {tl, connector} = legacyLogic(10100);
            await tl.updateTrailStops(bracketMap(UID, longLegs(9900)));
            expect(connector.callsTo('editStopOrder').map((c) => c.args)).toEqual([['s1', 400, 10100]]);
        });

        test('a long stop does not move while price is below the next step', async () => {
            const {tl, connector} = legacyLogic(10099);
            await tl.updateTrailStops(bracketMap(UID, longLegs(9900)));
            expect(connector.callsTo('editStopOrder')).toHaveLength(0);
        });

        test('a long stop already above entry steps from the stop', async () => {
            const {tl, connector} = legacyLogic(10250);
            await tl.updateTrailStops(bracketMap(UID, longLegs(10100)));
            expect(connector.callsTo('editStopOrder').map((c) => c.args[2])).toEqual([10200]);
        });

        test('a long stop moves to a fresh LTF demand distal when that is higher', async () => {
            const {tl, connector} = legacyLogic(10600);
            const demand = [f.bar(0, 10490, 10520, 10480, 10500), f.bar(1, 10500, 10520, 10480, 10495)];
            const zones = tl.getZoneTypes();
            zones.freshdemand.set(demand[0].time, demand);
            tl.zoneMap.set(LTF, zones);
            await tl.updateTrailStops(bracketMap(UID, longLegs(9900)));
            // distal (the body farther from 10600) is 10490
            expect(connector.callsTo('editStopOrder').map((c) => c.args[2])).toEqual([10490]);
        });

        test('a short stop steps down by 1R once price reaches it', async () => {
            const {tl, connector} = legacyLogic(9900);
            await tl.updateTrailStops(bracketMap(SELL_UID, shortLegs(10100)));
            expect(connector.callsTo('editStopOrder').map((c) => c.args)).toEqual([['s2', 400, 9900]]);
        });

        test('a short stop moves to a fresh LTF supply distal when that is lower', async () => {
            const {tl, connector} = legacyLogic(9400);
            const supply = [f.bar(0, 9500, 9520, 9480, 9510), f.bar(1, 9510, 9520, 9480, 9505)];
            const zones = tl.getZoneTypes();
            zones.freshsupply.set(supply[0].time, supply);
            tl.zoneMap.set(LTF, zones);
            await tl.updateTrailStops(bracketMap(SELL_UID, shortLegs(10100)));
            expect(connector.callsTo('editStopOrder').map((c) => c.args[2])).toEqual([9510]);
        });

        test('a bracket with its entry still open is not trailed', async () => {
            const {tl, connector} = legacyLogic(10500);
            const legs = Object.assign({entry: {direction: 'buy'}}, longLegs(9900));
            await tl.updateTrailStops(bracketMap(UID, legs));
            expect(connector.callsTo('editStopOrder')).toHaveLength(0);
        });
    });
});
