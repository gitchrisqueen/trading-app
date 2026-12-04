/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #193: one zone pair was traded two or three times. The repeat guard of #121 was keyed on the bracket uid,
// which holds the stop, entry and target prices; the stop buffer has an ATR part, so each LTF bar gave the same zone
// pair a new uid. Several brackets of one pair sat in the queue, each with the freshness score of its own decision
// time, and some filled after the zone had already been traded, still scored as fresh.
//
// The spec rules (spec section 5), under `exitRules: 'spec'`:
// 1. A bracket's score, freshness included, must still hold when its entry would be placed and while it rests. A
//    bracket whose entry zone was visited since it was queued, so that the score no longer takes a limit entry, is
//    dropped (queued) or its entry cancelled (resting). The visit that fills the entry does not count against it.
// 2. A zone pair has at most one bracket in the queue or on the exchange. A newer decision replaces the queued one;
//    a decision for a pair whose bracket is on the exchange is not queued (a resting limit is set-and-forget).
// 3. A pair may trade again when its score, with the freshness of then, still meets the minimum. A finished label is
//    never sent again: a new trade with the same prices gets a repeat label (engine.trademanager.repeat tests).
// Under `exitRules: 'legacy'` (backtest only) the queue is keyed by uid as before.

const TradingLogic = require('../src/tradinglogic');
const tradePlan = require('../src/engine/tradeplan');
const f = require('./fixtures/candles');
const {makeLogic: makeHarnessLogic, useFixedClock, LTF: HARNESS_LTF} = require('./fixtures/harness');

const ORDER_TYPES = {
    buylimit: 'buy_limit',
    buystopmarket: 'buy_stop_market',
    selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market',
    buymarket: 'buy_market',
    sellmarket: 'sell_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';
// One zone pair: target zone 1700000000 s, entry (demand) zone 1700000100 s. Entry 10000, target 10300.
const TARGET_ZONE_MS = 1700000000000;
const ENTRY_ZONE_MS = 1700000100000;
const ZONE_KEY = ENTRY_ZONE_MS;
const uidOf = (stop) => `S:${stop}|E:10000|T:10300|1700000000|1700000100`;
// Scores: strength 2, time 2, so freshness 3 with profit zone 1.5 gives 8.5 (1.5 after a visit: 7, under the
// minimum 8) and with profit zone 3 gives 10 (8.5 after a visit, still a limit entry)
const OE_THIN = {freshness: 3, strength: 2, time: 2, profitZone: 1.5};
const OE_WIDE = {freshness: 3, strength: 2, time: 2, profitZone: 3};

function makeConnector() {
    const connector = {
        position: {size: 0, leverage: 1, floating_profit_loss: 0},
        live: new Map(),
        getOrderTypes: jest.fn(() => ORDER_TYPES),
        placeOrder: jest.fn((instrument, orderType, amount, price, label) => {
            connector.live.set(label, {
                label: label, price: price, direction: orderType.split('_')[0], amount: amount, order_id: label
            });
            return Promise.resolve();
        }),
        cancelByLabel: jest.fn((label) => {
            connector.live.delete(label);
            return Promise.resolve();
        }),
        getOpenOrders: jest.fn(() => Promise.resolve({result: [...connector.live.values()]})),
        getPosition: jest.fn(() => connector.position),
        closeOpenPosition: jest.fn(() => {
            connector.position.size = 0;
            return Promise.resolve(true);
        }),
        editStopOrder: jest.fn(() => Promise.resolve()),
        getCurrentPriceStored: jest.fn(() => 10050),
        isLoggedIn: jest.fn(() => true),
        getAccountTotalBTC: jest.fn(() => 1)
    };
    return connector;
}

/**
 * A TradingLogic on the in-memory exchange. `zone` is what getZoneFreshness answers for the entry zone: visits and
 * whether a visit is in progress (null: the zone is gone).
 */
function makeLogic(c, {legacy = false, params = {}} = {}) {
    const tl = new TradingLogic(c, false, legacy ?
        {backtest: true, params: Object.assign({instrument: INSTRUMENT, exitRules: 'legacy'}, params)} :
        {params: Object.assign({instrument: INSTRUMENT}, params)});
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
    const zone = {visits: 0, inVisit: false};
    jest.spyOn(tl, 'getZoneFreshness').mockImplementation((timeframe, key) =>
        (timeframe === LTF && key === ZONE_KEY && zone.visits !== null ? Object.assign({}, zone) : null));
    return {tl, tm: tl.tradeManager, zone};
}

function bracket(tl, stop, oe = OE_THIN, blank = 'BUY') {
    return tl.createCompleteBracketOrder(tl.getBracketOrderBlank()[blank], stop, 10000, 10300, Object.assign({}, oe));
}

/** What determineTrades passes for a decision on the entry zone with `visits` visits then. */
function decide(tl, stop, oe = OE_THIN, visits = 0) {
    return tl.queueOrder(bracket(tl, stop, oe), TARGET_ZONE_MS, ENTRY_ZONE_MS,
        {timeframe: LTF, zoneKey: ZONE_KEY, visits: visits});
}

const entryCalls = (c) => c.placeOrder.mock.calls.filter((call) => call[4].endsWith('|entry')).map((call) => call[4]);
const pairOf = (uid) => tradePlan.getZonePairKey(uid);

let warnSpy;
beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
    warnSpy.mockRestore();
});

describe('the zone pair of a uid (tradeplan.getZonePairKey)', () => {
    test('two stops a tick apart give one zone pair; prices are left out', () => {
        expect(pairOf(uidOf(9900))).toBe('buy|1700000000|1700000100');
        expect(pairOf(uidOf(9899.5))).toBe(pairOf(uidOf(9900)));
        expect(pairOf(uidOf(9900) + '|r2')).toBe(pairOf(uidOf(9900)));
    });

    test('the direction is part of the pair: a sell on the same zone times is another pair', () => {
        expect(pairOf('S:10100|E:10000|T:9700|1700000000|1700000100')).toBe('sell|1700000000|1700000100');
    });

    test('a uid that is not a bracket uid has no pair', () => {
        expect([pairOf('orphan-1700000000000'), pairOf('halt-1'), pairOf('S:x|E:y|T:z|1|2'),
            pairOf('S:10|E:10|T:12|1|2'), pairOf('E:10|S:9|T:12|1|2')]).toEqual([null, null, null, null, null]);
    });

    test('a repeat label keeps the prices and zone times in their places, and the role last', () => {
        const label = tradePlan.getBracketOrderLabelAsArray(tradePlan.getRepeatUid(uidOf(9900), 2) + '|stop');
        expect(label).toMatchObject({stopPrice: '9900', entryPrice: '10000', targetPrice: '10300',
            targetZoneTimeStamp: '1700000000', entryZoneTimeStamp: '1700000100', orderType: 'stop', repeat: 'r2'});
        expect(tradePlan.getBracketOrderLabelAsArray(uidOf(9900) + '|entry')).not.toHaveProperty('repeat');
    });
});

describe('reading 2: one bracket per zone pair in the queue or on the exchange', () => {
    test('one zone pair signalled on consecutive LTF bars with stops a tick apart: one bracket, the newer', () => {
        const {tl, tm} = makeLogic(makeConnector());

        decide(tl, 9900);
        decide(tl, 9899.5);

        expect([...tm.getQueuedOrders().keys()]).toEqual([uidOf(9899.5)]);
        expect(tl.getZonePairCounts()).toMatchObject({queuedReplaced: 1});
    });

    test('trades per zone pair: three signals a tick apart place one entry for the pair', async () => {
        const c = makeConnector();
        const {tl, tm} = makeLogic(c);

        for (const stop of [9900, 9899.5, 9899]) {
            decide(tl, stop);
        }
        await tm.placeQueuedBracketOrders();
        await tl.handleOpenOrders();
        decide(tl, 9898.5);
        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9899) + '|entry']);
        expect(tl.getZonePairCounts()).toEqual(
            {staleQueuedDropped: 0, staleEntriesCancelled: 0, queuedReplaced: 2, pairBusySkipped: 1});
    });

    test('the same uid decided again keeps its place and its score record', () => {
        const {tl, tm} = makeLogic(makeConnector());

        expect(decide(tl, 9900)).toBe(uidOf(9900));
        expect(decide(tl, 9900, OE_WIDE, 1)).toBeNull();

        expect([...tm.getQueuedOrders().keys()]).toEqual([uidOf(9900)]);
        expect(tm._scored.get(uidOf(9900))).toMatchObject({visits: 0, enhancers: OE_THIN});
        expect(tl.getZonePairCounts().queuedReplaced).toBe(0);
    });

    test('another zone pair is queued beside it', () => {
        const {tl, tm} = makeLogic(makeConnector());

        decide(tl, 9900);
        tl.queueOrder(bracket(tl, 9900), TARGET_ZONE_MS, ENTRY_ZONE_MS + 60000);

        expect(tm.getQueuedOrders().size).toBe(2);
    });

    test('a decision while the pair\'s entry rests on the exchange is not queued: the resting order is kept',
        async () => {
            const c = makeConnector();
            const {tl, tm} = makeLogic(c);
            decide(tl, 9900);
            await tm.placeQueuedBracketOrders();
            await tl.handleOpenOrders();
            expect(tl.activeBracket).toMatchObject({uid: uidOf(9900), state: 'working'});

            expect(decide(tl, 9899.5)).toBeNull();

            expect(tm.getQueuedOrders().size).toBe(0);
            expect(c.cancelByLabel).not.toHaveBeenCalled();
            expect(c.live.has(uidOf(9900) + '|entry')).toBe(true);
        });

    test('an open order of the pair left by an earlier process (restart) blocks the pair too', async () => {
        const c = makeConnector();
        c.live.set(uidOf(9910) + '|entry', {label: uidOf(9910) + '|entry', price: 10000, direction: 'buy',
            amount: 30, order_id: 'e1'});
        const {tl, tm} = makeLogic(c);
        await tl.handleOpenOrders();

        expect(decide(tl, 9900)).toBeNull();
        expect(tm.getQueuedOrders().size).toBe(0);
    });

    test('a decision while the pair\'s trade is open (legs armed) is not queued', async () => {
        const c = makeConnector();
        const {tl, tm} = makeLogic(c);
        decide(tl, 9900);
        await tm.placeQueuedBracketOrders();
        c.live.delete(uidOf(9900) + '|entry');
        c.position.size = 30;
        await tl.handleOrderUpdates([{label: uidOf(9900) + '|entry', order_state: 'filled', filled_amount: 30,
            amount: 30, direction: 'buy'}]);
        expect(tl.activeBracket).toMatchObject({state: 'armed'});

        expect(decide(tl, 9899.5)).toBeNull();
        expect(tm.getQueuedOrders().size).toBe(0);
    });

    test('a pair whose queued bracket waits behind another pair\'s bracket is replaced, not doubled', async () => {
        const c = makeConnector();
        const {tl, tm} = makeLogic(c);
        await tm.placeBracketOrder('S:9800|E:9900|T:10200|1600000000|1600000100',
            tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9800, 9900, 10200, OE_THIN));

        decide(tl, 9900);
        await tm.placeQueuedBracketOrders();
        decide(tl, 9899.5);
        await tm.placeQueuedBracketOrders();

        expect([...tm.getQueuedOrders().keys()]).toEqual([uidOf(9899.5)]);
        expect(entryCalls(c)).toEqual(['S:9800|E:9900|T:10200|1600000000|1600000100|entry']);
    });

    test('the risk limits still refuse the queue during a pause, before any replacement', () => {
        const {tl, tm} = makeLogic(makeConnector());
        decide(tl, 9900);
        jest.spyOn(tl.riskLimits, 'activeTrip').mockReturnValue('daily loss limit');

        expect(decide(tl, 9899.5)).toBeNull();
        expect([...tm.getQueuedOrders().keys()]).toEqual([uidOf(9900)]);
        expect(tl.getZonePairCounts().queuedReplaced).toBe(0);
    });
});

describe('reading 1: the score must still hold when the entry is placed and while it rests', () => {
    test('a bracket queued at freshness 3 whose zone was visited before it could be placed is dropped', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        decide(tl, 9900, OE_THIN, 0);
        zone.visits = 1;

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([]);
        expect(tm.getQueuedOrders().size).toBe(0);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(1);
        expect(tm._scored.size).toBe(0);
    });

    test('the issue\'s case: queued at freshness 3 behind the pair\'s first trade, never filled after it', async () => {
        // Before #193 the second decision (stop a tick away) was queued beside the first, waited behind it and was
        // placed once the first trade finished, still scored 3. Now it is not queued while the first is on the
        // exchange, and a decision after the first trade's fill visit scores 1.5.
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        decide(tl, 9900);
        await tm.placeQueuedBracketOrders();
        await tl.handleOpenOrders();
        decide(tl, 9899.5);

        // The first entry fills (the zone's first visit) and its stop fills
        zone.visits = 1;
        zone.inVisit = true;
        c.live.delete(uidOf(9900) + '|entry');
        c.position.size = 30;
        await tl.handleOrderUpdates([{label: uidOf(9900) + '|entry', order_state: 'filled', filled_amount: 30,
            amount: 30, direction: 'buy'}]);
        c.live.delete(uidOf(9900) + '|stop');
        c.position.size = 0;
        await tl.handleOrderUpdates([{label: uidOf(9900) + '|stop', order_state: 'filled', filled_amount: 30}]);
        zone.inVisit = false;
        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry']);
        expect(tm.getQueuedOrders().size).toBe(0);
    });

    test('a score that still meets the minimum with the lower freshness is placed', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        decide(tl, 9900, OE_WIDE, 0);
        zone.visits = 1;

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry']);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(0);
    });

    test('a visit in progress counts for a queued bracket: no limit was resting during it', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        decide(tl, 9900, OE_THIN, 0);
        Object.assign(zone, {visits: 1, inVisit: true});

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([]);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(1);
    });

    test('a zone the engine no longer holds (invalidated) is never traded', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        decide(tl, 9900, OE_WIDE, 0);
        zone.visits = null;

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([]);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(1);
    });

    test('a stale bracket waiting behind another pair\'s bracket is dropped, not placed later', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        await tm.placeBracketOrder('S:9800|E:9900|T:10200|1600000000|1600000100',
            tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9800, 9900, 10200, OE_THIN));
        decide(tl, 9900, OE_THIN, 0);
        await tm.placeQueuedBracketOrders();
        expect(tm.getQueuedOrders().size).toBe(1);

        zone.visits = 1;
        await tm.placeQueuedBracketOrders();

        expect(tm.getQueuedOrders().size).toBe(0);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(1);
    });

    test('the #179 missed rule comes first: a bracket with price inside its zone is missed, not counted stale',
        async () => {
            const c = makeConnector();
            const {tl, tm, zone} = makeLogic(c);
            decide(tl, 9900, OE_THIN, 0);
            zone.visits = 1;
            c.getCurrentPriceStored.mockReturnValue(9950);

            await tm.placeQueuedBracketOrders();

            expect(entryCalls(c)).toEqual([]);
            expect(tm.getQueuedOrders().size).toBe(0);
            expect(tl.getZonePairCounts().staleQueuedDropped).toBe(0);
        });

    test('a bracket queued without a score record (a direct call) is not re-scored', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        tl.queueOrder(bracket(tl, 9900), TARGET_ZONE_MS, ENTRY_ZONE_MS);
        zone.visits = 2;

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry']);
    });

    test('seiden mode: a limit bracket whose score falls into the confirmation tier is dropped', async () => {
        // 10 with freshness 3; 8.5 after a visit: seiden takes a confirmation entry at 8 to 9, not a limit entry
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c, {params: {scoreMode: 'seiden'}});
        decide(tl, 9900, OE_WIDE, 0);
        zone.visits = 1;

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([]);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(1);
    });

    test('a confirmation (market) entry is single-shot and is not re-scored', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        const bo = bracket(tl, 9900);
        bo.entry.orderType = ORDER_TYPES.buymarket;
        // Near the planned entry, so the market entry is still valid (confirmationMaxSlipR)
        c.getCurrentPriceStored.mockReturnValue(10010);
        tl.queueOrder(bo, TARGET_ZONE_MS, ENTRY_ZONE_MS, {timeframe: LTF, zoneKey: ZONE_KEY, visits: 0});
        zone.visits = 1;

        await tm.placeQueuedBracketOrders();

        expect(c.placeOrder.mock.calls.map((call) => [call[1], call[4]])).toEqual([['buy_market', uidOf(9900) +
            '|entry']]);
        expect(tm.getQueuedOrders().size).toBe(0);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(0);
    });

    describe('an entry resting on the exchange', () => {
        async function resting(oe = OE_THIN) {
            const c = makeConnector();
            const {tl, tm, zone} = makeLogic(c);
            decide(tl, 9900, oe, 0);
            await tm.placeQueuedBracketOrders();
            await tl.handleOpenOrders();
            expect(tl.activeBracket).toMatchObject({uid: uidOf(9900), state: 'working'});
            return {c, tl, tm, zone};
        }

        test('a visit that ended without filling it makes the score stale: the entry is cancelled', async () => {
            const {c, tl, zone} = await resting();
            Object.assign(zone, {visits: 1, inVisit: false});

            await tl.handleOpenOrders();

            expect(c.cancelByLabel.mock.calls.map((call) => call[0])).toEqual([uidOf(9900) + '|entry']);
            expect(tl.getZonePairCounts().staleEntriesCancelled).toBe(1);
            // The cancel's update frees the instrument; nothing is placed in its place
            await tl.handleOrderUpdates([{label: uidOf(9900) + '|entry', order_state: 'cancelled', filled_amount: 0}]);
            expect(tl.activeBracket).toBeNull();
            expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry']);
        });

        test('a visit in progress is not counted: it may be the one that fills the entry', async () => {
            const {c, tl, zone} = await resting();
            Object.assign(zone, {visits: 1, inVisit: true});

            await tl.handleOpenOrders();

            expect(c.cancelByLabel).not.toHaveBeenCalled();
        });

        test('a second visit that started after one ended without a fill: the first counts', async () => {
            const {c, tl, zone} = await resting();
            Object.assign(zone, {visits: 2, inVisit: true});

            await tl.handleOpenOrders();

            expect(c.cancelByLabel.mock.calls.map((call) => call[0])).toEqual([uidOf(9900) + '|entry']);
        });

        test('the score still meets the minimum after the visit: the entry keeps resting', async () => {
            const {c, tl, zone} = await resting(OE_WIDE);
            Object.assign(zone, {visits: 1, inVisit: false});

            await tl.handleOpenOrders();

            expect(c.cancelByLabel).not.toHaveBeenCalled();
        });

        test('a partly filled entry (legs resting) is a trade in progress and is left alone', async () => {
            const {c, tl, zone} = await resting();
            c.position.size = 10;
            await tl.handleOrderUpdates([{label: uidOf(9900) + '|entry', order_state: 'open', filled_amount: 10,
                amount: 30, direction: 'buy'}]);
            Object.assign(zone, {visits: 1, inVisit: false});

            await tl.handleOpenOrders();

            expect(c.cancelByLabel).not.toHaveBeenCalled();
        });

        test('a failed cancel leaves the entry and the instrument as they are; a later poll retries', async () => {
            const {c, tl, zone} = await resting();
            Object.assign(zone, {visits: 1, inVisit: false});
            c.cancelByLabel.mockImplementationOnce(() => Promise.resolve(false));

            await tl.handleOpenOrders();

            expect(tl.getZonePairCounts().staleEntriesCancelled).toBe(0);
            expect(tl.activeBracket).toMatchObject({uid: uidOf(9900), state: 'working'});
            expect(c.live.has(uidOf(9900) + '|entry')).toBe(true);
        });

        test('during a backoff after failed cancels the entry is not cancelled on this poll', async () => {
            const {c, tl, tm, zone} = await resting();
            Object.assign(zone, {visits: 1, inVisit: false});
            jest.spyOn(tl.riskLimits, 'closeRetryAllowed').mockReturnValue(false);

            await tm.cancelStaleRestingEntries(tm.orders);

            expect(c.cancelByLabel).not.toHaveBeenCalled();
        });

        test('the missed-entry rule (item 25) is unchanged and runs first', async () => {
            const {c, tl} = await resting();
            c.getCurrentPriceStored.mockReturnValue(10250);

            await tl.handleOpenOrders();

            expect(c.cancelByLabel.mock.calls.map((call) => call[0])).toEqual([uidOf(9900) + '|entry']);
            expect(tl.getZonePairCounts().staleEntriesCancelled).toBe(0);
        });
    });
});

describe('reading 3: a zone pair may trade again when its score allows', () => {
    async function firstTradeFinished(c, tl, tm, zone) {
        decide(tl, 9900, OE_WIDE, 0);
        await tm.placeQueuedBracketOrders();
        c.live.delete(uidOf(9900) + '|entry');
        c.position.size = 30;
        await tl.handleOrderUpdates([{label: uidOf(9900) + '|entry', order_state: 'filled', filled_amount: 30,
            amount: 30, direction: 'buy'}]);
        c.live.delete(uidOf(9900) + '|target');
        c.position.size = 0;
        await tl.handleOrderUpdates([{label: uidOf(9900) + '|target', order_state: 'filled', filled_amount: 30}]);
        await tl.handleOpenOrders();
        expect(tl.activeBracket).toBeNull();
        // The fill was the zone's first visit
        Object.assign(zone, {visits: 1, inVisit: false});
    }

    test('a later decision scored with the lower freshness that still meets the minimum is traded', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        await firstTradeFinished(c, tl, tm, zone);

        // 1.5 + 2 + 2 + 3 = 8.5: the minimum 8 is met
        decide(tl, 9899.5, Object.assign({}, OE_WIDE, {freshness: 1.5}), 1);
        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry', uidOf(9899.5) + '|entry']);
    });

    test('the same prices again: sent under the repeat label, never the finished one', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        await firstTradeFinished(c, tl, tm, zone);

        expect(decide(tl, 9900, Object.assign({}, OE_WIDE, {freshness: 1.5}), 1)).toBe(uidOf(9900) + '|r2');
        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry', uidOf(9900) + '|r2|entry']);
    });

    test('a second visit before the repeat is placed drops it (freshness 0)', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c);
        await firstTradeFinished(c, tl, tm, zone);
        decide(tl, 9899.5, Object.assign({}, OE_WIDE, {freshness: 1.5}), 1);
        zone.visits = 2;

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry']);
        expect(tl.getZonePairCounts().staleQueuedDropped).toBe(1);
    });
});

// Issue #206, ruling of 2026-12-04: keep this behaviour. The placement line (queuedEntryReadyFraction, 1/3 of the
// reward) and the missed-entry line (missedEntryFraction, 1/3, item 25) are the same distance from the entry, so a
// fresh zone's limit entry can be sent, cancelled as missed and sent again. A re-sent entry is a real entry and can
// fill. Holding re-sends back is a strategy change, deferred to #319 until after the go/no-go verdict.
describe('a fresh zone\'s entry sent, missed and sent again (#206, kept as strategy behaviour)', () => {
    const entryUpdate = (uid, state, filled) =>
        ({label: uid + '|entry', order_state: state, filled_amount: filled, amount: 30, direction: 'buy'});

    test('the zone is never visited, so the pair is sent again under a repeat label and the repeat can fill',
        async () => {
            const c = makeConnector();
            const {tl, tm} = makeLogic(c);
            const first = uidOf(9900);
            const second = first + '|r2';

            // Price is 50 from the entry, inside 1/3 of the 300 reward (100): the limit is sent
            decide(tl, 9900, OE_WIDE, 0);
            await tm.placeQueuedBracketOrders();
            expect(entryCalls(c)).toEqual([first + '|entry']);

            // Price runs to 10250, past the item 25 line (10100): the entry is cancelled, nothing filled
            c.getCurrentPriceStored.mockReturnValue(10250);
            await tl.handleOpenOrders();
            expect(c.cancelByLabel.mock.calls.map((call) => call[0])).toEqual([first + '|entry']);
            await tl.handleOrderUpdates([entryUpdate(first, 'cancelled', 0)]);
            expect(tl.activeBracket).toBeNull();

            // Price comes back inside the placement line. The zone was not visited, so its score is unchanged
            // and the same pair is decided again: it is sent under a repeat label
            c.getCurrentPriceStored.mockReturnValue(10050);
            expect(decide(tl, 9900, OE_WIDE, 0)).toBe(second);
            await tm.placeQueuedBracketOrders();
            expect(entryCalls(c)).toEqual([first + '|entry', second + '|entry']);

            // Price falls to the entry and the repeat fills: the re-send is a trade, not only order churn
            c.getCurrentPriceStored.mockReturnValue(10000);
            c.live.delete(second + '|entry');
            c.position.size = 30;
            await tl.handleOrderUpdates([entryUpdate(second, 'filled', 30)]);

            expect(tl.activeBracket).not.toBeNull();
            expect(c.live.has(second + '|stop')).toBe(true);
            expect(c.live.has(second + '|target')).toBe(true);
        });
});

describe('legacy exit rules: the queue before #193 (backtest comparison only)', () => {
    test('two stops a tick apart are two brackets in the queue', () => {
        const {tl, tm} = makeLogic(makeConnector(), {legacy: true});

        decide(tl, 9900);
        decide(tl, 9899.5);

        expect([...tm.getQueuedOrders().keys()]).toEqual([uidOf(9900), uidOf(9899.5)]);
        expect(tl.getZonePairCounts().queuedReplaced).toBe(0);
    });

    test('the risk limits still refuse the queue during a pause', () => {
        const {tl, tm} = makeLogic(makeConnector(), {legacy: true});
        jest.spyOn(tl.riskLimits, 'activeTrip').mockReturnValue('daily loss limit');

        expect(decide(tl, 9900)).toBeNull();
        expect(tm.getQueuedOrders().size).toBe(0);
    });

    test('a visited zone does not drop a queued bracket', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c, {legacy: true});
        decide(tl, 9900, OE_THIN, 0);
        zone.visits = 1;

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry']);
        expect(tl.getZonePairCounts()).toEqual(
            {staleQueuedDropped: 0, staleEntriesCancelled: 0, queuedReplaced: 0, pairBusySkipped: 0});
    });

    test('a resting entry is not re-scored', async () => {
        const c = makeConnector();
        const {tl, tm, zone} = makeLogic(c, {legacy: true});
        decide(tl, 9900, OE_THIN, 0);
        await tm.placeQueuedBracketOrders();
        await tl.handleOpenOrders();
        Object.assign(zone, {visits: 1, inVisit: false});

        await tl.handleOpenOrders();

        expect(c.cancelByLabel).not.toHaveBeenCalled();
    });
});

describe('legacy freshness or scoring: no re-score (the score is not a visit count of the entry zone)', () => {
    test.each([['freshnessRules'], ['scoringRules']])('%s legacy: a visited zone does not drop the bracket',
        async (key) => {
            const c = makeConnector();
            const tl = new TradingLogic(c, false, {backtest: true, params: {instrument: INSTRUMENT, [key]: 'legacy'}});
            tl.LTF = LTF;
            tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
            jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
            jest.spyOn(tl, 'getZoneFreshness').mockReturnValue({visits: 2, inVisit: false});
            decide(tl, 9900, OE_THIN, 0);

            await tl.placeQueuedBracketOrders();

            expect(entryCalls(c)).toEqual([uidOf(9900) + '|entry']);
        });
});

describe('TradingLogic.getZoneFreshness and the score record of a decision', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    test('visits and a visit in progress for a zone the engine holds; null for one it does not', () => {
        const {tl} = makeHarnessLogic({bars: {[HARNESS_LTF]: f.DBR}, price: 110});
        tl.assessTimeFrame(HARNESS_LTF);
        const zone = tl.getBasesTimeFrame(HARNESS_LTF)[0];
        expect(tl.getZoneFreshness(HARNESS_LTF, zone[0].time)).toEqual({visits: 0, inVisit: false});

        tl.addBarToMap(HARNESS_LTF, f.bar(6, 111, 112, 90, 110));   // a wick into the zone: a visit in progress
        tl.assessTimeFrame(HARNESS_LTF);
        expect(tl.getZoneFreshness(HARNESS_LTF, zone[0].time)).toEqual({visits: 1, inVisit: true});

        tl.addBarToMap(HARNESS_LTF, f.bar(7, 110, 120, 109, 119));  // above the zone: the visit ended
        tl.assessTimeFrame(HARNESS_LTF);
        expect(tl.getZoneFreshness(HARNESS_LTF, zone[0].time)).toEqual({visits: 1, inVisit: false});

        expect(tl.getZoneFreshness(HARNESS_LTF, zone[0].time + 1)).toBeNull();
        expect(tl.getZoneFreshness(999, zone[0].time)).toBeNull();
    });

    test('scoredZone gives the entry zone, its key and its visits under the spec rules only', () => {
        const {tl} = makeHarnessLogic({bars: {[HARNESS_LTF]: f.DBR_WICK_RETEST}, price: 110});
        tl.assessTimeFrame(HARNESS_LTF);
        const zone = tl.getBasesTimeFrame(HARNESS_LTF)[0];
        expect(tl.scoredZone(zone, HARNESS_LTF)).toEqual({timeframe: HARNESS_LTF, zoneKey: zone[0].time, visits: 1});

        tl.params.scoringRules = 'legacy';
        expect(tl.scoredZone(zone, HARNESS_LTF)).toBeUndefined();
    });
});

describe('seeded backtest replays: trades and brackets per zone pair', () => {
    const HistoricalDataConnector = require('../src/backtest/historicalconnector');
    const {runBacktest} = require('../src/backtest/runner');
    const {syntheticReplay} = require('./fixtures/replay-synthetic');
    // Risk limits wide open, so only the trading rules decide (as in the replay-equivalence test)
    const WIDE_LIMITS = {maxDailyLossPct: 0.2, maxDrawdownPct: 0.5, lossStreakLimit: 100};

    async function replay(seed) {
        const s = syntheticReplay({seed});
        const c = new HistoricalDataConnector({instrument: s.instrument,
            timeframes: [s.timeframes.HTF, s.timeframes.ITF, s.timeframes.LTF], replayFrom: s.replayFrom,
            store: s.store});
        const spies = ['log', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
        let result;
        try {
            result = await runBacktest({connector: c, timeframes: s.timeframes, params: WIDE_LIMITS});
        } finally {
            spies.forEach((spy) => spy.mockRestore());
        }
        expect(c.fatalError).toBeNull();
        const entries = result.requests.filter((r) => r.method === 'placeOrder' && /\|entry$/.test(r.args[4]))
            .map((r) => r.args[4].replace(/\|entry$/, ''));
        const fills = result.ledger.filter((e) => e.type === 'fill' && /\|entry$/.test(e.label || ''))
            .map((e) => e.label.replace(/\|entry$/, ''));
        return {result, entries, fills};
    }

    const perPair = (uids) => uids.reduce((o, uid) => Object.assign(o, {[pairOf(uid)]: (o[pairOf(uid)] || 0) + 1}),
        {});

    test('seed 41: the zone pair filled twice before #193 is filled once', async () => {
        // On master 426a942 this replay filled the pair sell|1706799300|1706781600 twice: the second bracket was
        // decided at freshness 3 before the first trade, waited in the queue for two days behind it, and filled on
        // a later visit, still scored 3 (stop 1139.5, then a stop-out). Now every pair fills at most once here.
        const {result, fills} = await replay(41);

        expect(perPair(fills)['sell|1706799300|1706781600']).toBe(1);
        expect(Math.max(...Object.values(perPair(fills)))).toBe(1);
        expect(fills).toHaveLength(5);
        expect(result.engine.getZonePairCounts()).toEqual(
            {staleQueuedDropped: 0, staleEntriesCancelled: 0, queuedReplaced: 18, pairBusySkipped: 2});
    }, 120000);

    test('seed 34 pins #206: the same zone pair is sent six times, each cancelled by item 25, none filled; a pair' +
        ' never has two entries on the exchange at once', async () => {
            // KEPT ON PURPOSE (#206 ruling, 2026-12-04): this is current strategy behaviour, not a defect. The
            // pair buy|1706979000|1707082800 is sent six times in about two hours on the hourly preset, each time
            // cancelled by the missed-entry rule (item 25) without a fill. The zone is never visited, so it still
            // scores 3 after each cancel, and the placement line and the missed-entry line are both 1/3 of the
            // reward, so the next decision sends it again under a repeat label. Re-sent entries elsewhere do fill
            // (see the synthetic case above). The one-placement-per-visit alternative is #319, deferred until
            // after the go/no-go verdict: when it lands, this list shrinks and this test changes with it.
            // History: on master 426a942 this pair was sent under two uids whose stops were a tick apart (936 and
            // 936.5), before #193 held one bracket per pair in the queue or on the exchange.
            const {result, entries, fills} = await replay(34);
            const pair = 'buy|1706979000|1707082800';
            const live = new Set();
            for (const r of result.requests) {
                const label = r.method === 'placeOrder' ? r.args[4] : (r.method === 'cancelByLabel' ? r.args[0] : '');
                if (!/\|entry$/.test(label)) {
                    continue;
                }
                const uid = label.replace(/\|entry$/, '');
                if (r.method === 'placeOrder') {
                    expect([...live].filter((other) => pairOf(other) === pairOf(uid))).toEqual([]);
                    live.add(uid);
                } else {
                    live.delete(uid);
                }
            }
            expect(entries.filter((uid) => pairOf(uid) === pair)).toEqual([
                'S:936|E:946.5|T:978|1706979000|1707082800',
                ...[2, 3, 4, 5, 6].map((n) => `S:936|E:946.5|T:978|1706979000|1707082800|r${n}`)]);
            expect(fills.filter((uid) => pairOf(uid) === pair)).toEqual([]);
        }, 120000);
});
