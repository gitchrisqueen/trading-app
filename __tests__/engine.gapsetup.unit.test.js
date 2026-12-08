/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The opening-gap entry of the `ota` mode (T28a rules 5.5 and 5.6, pre-registration P11 to P14 and P22, issue #458):
 * when the engine acts on a setup, which zone it fades, and that the order is a market order planned from the open.
 * The engine runs on the fake connector; the setups are hand-made records in the shape of cmesetups.buildSetups.
 */

const exits = require('../src/engine/exits');
const {makeLogic, LTF} = require('./fixtures/harness');

const OTA = {backtest: true, params: {scoreMode: 'ota'}};
const T = Date.UTC(2024, 0, 10, 14, 31);

/** A spec zone: one bar, with its type and lines. */
function zone(type, proximal, distal, time) {
    const z = [{time: time, open: proximal, high: Math.max(proximal, distal), low: Math.min(proximal, distal),
        close: proximal, volume: 1}];
    return Object.assign(z, {zoneType: type, proximal: proximal, distal: distal});
}

const setup = (extra = {}) => Object.assign({tradeDate: '2024-01-10', openTime: T - 60000, open: 105,
    orderTime: T, gap: 6, atr: 20, gapDirection: 'UP', lateOpen: false, priorClose: 99, firstHour: null}, extra);

/** An engine in `ota` mode with one LTF supply zone 104-108 and one demand zone 90-88; high on the curve, downtrend. */
function engine({params = {}, trend = 'DOWN', curve = 'HIGH', withSetups = true} = {}) {
    const {tl, connector} = makeLogic({logic: Object.assign({}, OTA, {params: Object.assign({}, OTA.params,
        params)}), price: 105});
    const maps = tl.getZoneTypes();
    maps.supply.set(1, zone('supply', 104, 108, 1));
    maps.demand.set(2, zone('demand', 90, 88, 2));
    tl.zoneMap.set(LTF, maps);
    tl.trend = tl.trends[trend];
    tl.curve = tl.curvePlacements[curve];
    // The zones here are hand-made: no freshness tracker, so no re-score record (scoredZone)
    jest.spyOn(tl, 'scoredZone').mockReturnValue(undefined);
    if (withSetups) connector.getGapSetup = (now) => (now === T ? setup() : null);
    return {tl, connector};
}

/** A sell bracket as getGapTradeOrder would build it: market entry at the open 105, stop above 108, 3R target. */
function sellOrder(tl) {
    const types = tl._DataConnector.getOrderTypes();
    return {entryZoneTimeStampMilli: 1, targetZoneTimeStampMilli: 2, bracketOrder: {direction: 'sell',
        entry: {price: 105, orderType: types.sellmarket}, stop: {price: 108.5}, target: {price: 94.5},
        zoneTarget: 90, oddsEnhancer: {}}};
}

describe('when the engine acts on a setup', () => {
    test('only under scoreMode ota, only with a connector that has setups, only on a gap', async () => {
        const off = engine({params: {scoreMode: 'threshold'}});
        const spy = jest.spyOn(off.tl, 'enterGapSetup');
        expect(await off.tl.onMinuteClose(T)).toBeNull();
        const none = engine({withSetups: false});
        expect(await none.tl.onMinuteClose(T)).toBeNull();
        const flat = engine();
        flat.connector.getGapSetup = () => setup({gapDirection: null});
        expect(await flat.tl.onMinuteClose(T)).toBeNull();
        expect(spy).not.toHaveBeenCalled();
    });

    test('a setup is looked up for the minute that closed; any other minute gives nothing', async () => {
        const {tl} = engine();
        const spy = jest.spyOn(tl, 'enterGapSetup').mockResolvedValue('u');
        expect(await tl.onMinuteClose(T + 60000)).toBeNull();
        expect(await tl.onMinuteClose(T)).toBe(true);
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy.mock.calls[0][0]).toMatchObject({tradeDate: '2024-01-10', orderTime: T});
    });
});

describe('the gap fade (rule 5.5) and the market order (rule 5.6, P22)', () => {
    /** The engine's answer to the setup of minute T: the uid placed, or null. */
    async function act(tl) {
        const enter = jest.spyOn(tl, 'enterGapSetup');
        expect(await tl.onMinuteClose(T)).toBe(true);
        return enter.mock.results[0].value;
    }

    function placed(tl) {
        const calls = [];
        jest.spyOn(tl.tradeManager, 'placeBracketOrder').mockImplementation(async (uid, bo) => {
            calls.push({uid, bo});
            return true;
        });
        jest.spyOn(tl.tradeManager, 'marketEntryRefusal').mockReturnValue(null);
        return calls;
    }

    test('a gap up into supply in a downtrend, scoring 8, is a market sell placed now, out of the queue', async () => {
        const {tl} = engine();
        const calls = placed(tl);
        const order = jest.spyOn(tl, 'getGapTradeOrder').mockImplementation(() => sellOrder(tl));
        jest.spyOn(tl, 'getBracketOrderOddsEnhancerScore').mockReturnValue(8);
        const enter = jest.spyOn(tl, 'enterGapSetup');
        expect(await tl.onMinuteClose(T)).toBe(true);
        const uid = await enter.mock.results[0].value;
        expect(order.mock.calls[0][0].zoneType).toBe('supply');
        expect(calls).toHaveLength(1);
        expect(calls[0].uid).toBe(uid);
        expect(calls[0].bo.entry.orderType).toBe(tl._DataConnector.getOrderTypes().sellmarket);
        expect(tl.ordersQueue.has(uid)).toBe(false);
    });

    test('a score of 7 or a reward under 3:1 takes no trade', async () => {
        for (const [score, target] of [[7, 90], [10, 101]]) {
            const {tl} = engine();
            const calls = placed(tl);
            jest.spyOn(tl, 'getGapTradeOrder').mockImplementation(() => {
                const o = sellOrder(tl);
                o.bracketOrder.zoneTarget = target;
                return o;
            });
            jest.spyOn(tl, 'getBracketOrderOddsEnhancerScore').mockReturnValue(score);
            expect(await act(tl)).toBeNull();
            expect(calls).toHaveLength(0);
        }
    });

    test('an up trend blocks the sell, and an open outside every supply zone gives no candidate', async () => {
        const up = engine({trend: 'UP'});
        const order = jest.spyOn(up.tl, 'getGapTradeOrder');
        expect(await act(up.tl)).toBeNull();
        const outside = engine();
        outside.connector.getGapSetup = () => setup({open: 110});
        jest.spyOn(outside.tl, 'getGapTradeOrder');
        expect(await act(outside.tl)).toBeNull();
        expect(order).not.toHaveBeenCalled();
        expect(outside.tl.getGapTradeOrder).not.toHaveBeenCalled();
    });

    test('a gap down into demand in an uptrend is a buy candidate', async () => {
        const {tl, connector} = engine({trend: 'UP', curve: 'LOW'});
        connector.getGapSetup = () => setup({gapDirection: 'DOWN', open: 89, gap: -10});
        const order = jest.spyOn(tl, 'getGapTradeOrder').mockReturnValue(false);
        expect(await act(tl)).toBeNull();
        expect(order.mock.calls[0][0].zoneType).toBe('demand');
    });

    test('a refused market entry (the instrument busy, price past the plan) is not placed and leaves the queue',
        async () => {
            const {tl} = engine();
            const place = jest.spyOn(tl.tradeManager, 'placeBracketOrder');
            jest.spyOn(tl.tradeManager, 'marketEntryRefusal').mockReturnValue('another bracket is active');
            jest.spyOn(tl, 'getGapTradeOrder').mockImplementation(() => sellOrder(tl));
            jest.spyOn(tl, 'getBracketOrderOddsEnhancerScore').mockReturnValue(9);
            expect(await act(tl)).toBeNull();
            expect(place).not.toHaveBeenCalled();
            expect(tl.ordersQueue.size).toBe(0);
        });

    test('a bracket of the same zone pair on the exchange stops it (the queue refuses the pair)', async () => {
        const {tl} = engine();
        const calls = placed(tl);
        jest.spyOn(tl, 'getGapTradeOrder').mockImplementation(() => sellOrder(tl));
        jest.spyOn(tl, 'getBracketOrderOddsEnhancerScore').mockReturnValue(9);
        jest.spyOn(tl.tradeManager, 'zonePairOnExchange').mockReturnValue(true);
        expect(await act(tl)).toBeNull();
        expect(calls).toHaveLength(0);
    });
});

describe('the gap bracket', () => {
    test('is the spec plan with a market entry at the open: entryMode confirmation, entry price the open', () => {
        const {tl} = engine();
        const supply = zone('supply', 104, 108, 1);
        jest.spyOn(tl, 'getOpposingZone').mockReturnValue(zone('demand', 90, 88, 2));
        jest.spyOn(tl, 'getOddEnhancers').mockReturnValue({});
        jest.spyOn(tl, 'getExitMarket').mockReturnValue({tick: 0.25, atr: 0, barsAfterLegOut: [],
            orderTypes: tl._DataConnector.getOrderTypes()});
        const plan = jest.spyOn(exits, 'applySpecPlan');
        const order = tl.getGapTradeOrder(supply, LTF, setup());
        expect(plan.mock.calls[0][1].entryMode).toBe('confirmation');
        expect(order.bracketOrder).toMatchObject({direction: 'sell', entry: {price: 105,
            orderType: tl._DataConnector.getOrderTypes().sellmarket}, confirmedBarTime: T - 60000, zoneTarget: 90});
        // The stop is beyond the distal line and the target 3R from the open
        const risk = order.bracketOrder.stop.price - 105;
        expect(risk).toBeGreaterThan(3);
        expect(order.bracketOrder.target.price).toBeCloseTo(105 - 3 * risk, 6);
        plan.mockRestore();
    });

    test('is false when the bracket sides are wrong, or when the plan refuses it', () => {
        const {tl} = engine();
        jest.spyOn(tl, 'getOddEnhancers').mockReturnValue({});
        jest.spyOn(tl, 'getExitMarket').mockReturnValue({tick: 0.25, atr: 0, barsAfterLegOut: [],
            orderTypes: tl._DataConnector.getOrderTypes()});
        const errors = jest.spyOn(tl, 'logError').mockImplementation(() => {});
        // A target above a sell's entry: the bracket is refused and the reason logged
        jest.spyOn(tl, 'getOpposingZone').mockReturnValue(zone('demand', 120, 118, 2));
        expect(tl.getGapTradeOrder(zone('supply', 104, 108, 1), LTF, setup())).toBe(false);
        expect(errors).toHaveBeenCalled();
        tl.getOpposingZone.mockReturnValue(zone('demand', 90, 88, 2));
        const plan = jest.spyOn(exits, 'applySpecPlan').mockReturnValue(false);
        expect(tl.getGapTradeOrder(zone('supply', 104, 108, 1), LTF, setup())).toBe(false);
        plan.mockRestore();
    });

    test('is false without an opposing zone', () => {
        const {tl} = engine();
        jest.spyOn(tl, 'getOpposingZone').mockReturnValue(undefined);
        expect(tl.getGapTradeOrder(zone('supply', 104, 108, 1), LTF, setup())).toBe(false);
    });
});
