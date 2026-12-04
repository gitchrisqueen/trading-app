/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #121: a finished bracket was queued and placed again; its entry fill was then refused by the arming code
// (the uid was finished), so the position sat without a stop or target until the poll closed it at market.
//
// A finished uid is never placed again, and every entry fill ends with protective legs placed or the position closed
// at market. Under `exitRules: 'legacy'` a finished uid is never queued again either (the interim rule of #121). Under
// the spec rules (issue #193) a zone pair may trade again when its score allows, and a new trade whose uid equals a
// finished one is sent under a repeat label (`<uid>|r2`), never under the finished label; the zone-pair rules have
// their own tests in engine.trademanager.zonepair.unit.test.js. These tests drive the TradeManager of a real
// TradingLogic on an in-memory exchange.

const TradingLogic = require('../src/tradinglogic');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {runBacktest} = require('../src/backtest/runner');
const {TIMEFRAMES, INSTRUMENT: BT_INSTRUMENT, PathBuilder, scenario, warmupSentinel, toStore} =
    require('./fixtures/backtest-scenario');

const ORDER_TYPES = {
    buylimit: 'buy_limit',
    buystopmarket: 'buy_stop_market',
    selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';
// Buy: stop 9900, entry 10000, target 10300. Zone times 1700000000000 (target) and 1700000100000 (entry), in ms.
const TARGET_ZONE_MS = 1700000000000;
const ENTRY_ZONE_MS = 1700000100000;
const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';
const OTHER = 'S:9800|E:9900|T:10200|1600000000|1600000100';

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

function makeLogic(connector, legacy = false) {
    const tl = new TradingLogic(connector, false, legacy ?
        {backtest: true, params: {instrument: INSTRUMENT, exitRules: 'legacy'}} : {params: {instrument: INSTRUMENT}});
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    // Pin the size so these tests only cover order flow (sizing has its own tests)
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
    return tl;
}

function buyBracket(tl) {
    return tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300,
        {freshness: 2, strength: 2, time: 2, profitZone: 2});
}

function signal(tl) {
    // What determineTrades does on an LTF bar that finds the same zones again
    tl.tradeManager.queueOrder(buyBracket(tl), TARGET_ZONE_MS, ENTRY_ZONE_MS);
}

function entryUpdate(state, filled, uid = UID, direction = 'buy') {
    return {label: uid + '|entry', order_state: state, filled_amount: filled, amount: 30, direction: direction};
}

function entryCalls(c) {
    return c.placeOrder.mock.calls.filter((call) => call[4].endsWith('|entry'));
}

function legCalls(c) {
    return c.placeOrder.mock.calls.filter((call) => call[4].endsWith('|stop') || call[4].endsWith('|target'));
}

/** The position is protected when it is flat, or both legs rest for its full size. */
function expectProtected(c, uid = UID) {
    const size = Math.abs(c.position.size);
    if (size === 0) {
        return;
    }
    const stop = c.live.get(uid + '|stop');
    const target = c.live.get(uid + '|target');
    expect(stop && stop.amount).toBe(size);
    expect(target && target.amount).toBe(size);
}

/** Queue, place and fill the entry, then fill the stop: the bracket is finished and the instrument free. */
async function finishedBracket(legacy = false) {
    const c = makeConnector();
    const tl = makeLogic(c, legacy);
    const tm = tl.tradeManager;
    signal(tl);
    await tm.placeQueuedBracketOrders();
    expect(entryCalls(c)).toHaveLength(1);
    c.live.delete(UID + '|entry');
    c.position.size = 30;
    await tl.handleOrderUpdates([entryUpdate('filled', 30)]);
    expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
    c.live.delete(UID + '|stop');
    c.position.size = 0;
    await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 30}]);
    expect(tl.activeBracket).toBeNull();
    expect(tm._finishedUids.has(UID)).toBe(true);
    c.placeOrder.mockClear();
    c.cancelByLabel.mockClear();
    return {c, tl, tm};
}

let warnSpy;
let errorSpy;
beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
    warnSpy.mockRestore();
    errorSpy.mockRestore();
});

function alerts() {
    return errorSpy.mock.calls.map((call) => call[0] + '').filter((m) => m.includes('BRACKET ALERT'));
}

describe('a finished bracket signalled again (issue #121)', () => {
    test('legacy exit rules: the repeat is never placed, so its fill can never be left without legs', async () => {
        const {c, tl, tm} = await finishedBracket(true);

        // Two later LTF bars find the same zones and build the same uid
        for (let bar = 0; bar < 2; bar++) {
            signal(tl);
            await tm.placeQueuedBracketOrders();
            await tl.handleOrderUpdates([]);
        }

        expect(entryCalls(c)).toHaveLength(0);
        expect(tm.getQueuedOrders().size).toBe(0);
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(alerts()).toEqual([]);
        expectProtected(c);
        // One line for the refused repeat, however many bars repeat it
        const refused = warnSpy.mock.calls.filter((call) => /Repeat signal refused/.test(call[0]));
        expect(refused).toHaveLength(1);
        expect(refused[0][0]).toContain(UID);
    });

    test('spec rules (#193): the repeat goes out under a repeat label and is protected under that label',
        async () => {
            const {c, tl, tm} = await finishedBracket();
            const repeat = UID + '|r2';

            // Two later LTF bars find the same zones and build the same uid: one bracket, never the finished label
            for (let bar = 0; bar < 2; bar++) {
                signal(tl);
                await tm.placeQueuedBracketOrders();
                await tl.handleOrderUpdates([]);
            }
            expect(entryCalls(c).map((call) => call[4])).toEqual([repeat + '|entry']);

            // Its fill arms legs under the repeat label
            c.live.delete(repeat + '|entry');
            c.position.size = 30;
            await tl.handleOrderUpdates([entryUpdate('filled', 30, repeat)]);
            expect(tl.activeBracket).toMatchObject({uid: repeat, state: 'armed'});
            expect(legCalls(c).map((call) => call[4]).sort()).toEqual([repeat + '|stop', repeat + '|target']);
            expectProtected(c, repeat);

            // A late update for the finished label is still ignored: nothing is placed or closed for it
            c.placeOrder.mockClear();
            await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 30}]);
            expect(c.placeOrder).not.toHaveBeenCalled();
            expect(c.closeOpenPosition).not.toHaveBeenCalled();
            expect(tl.activeBracket).toMatchObject({uid: repeat, state: 'armed'});
            expect(alerts()).toEqual([]);
        });

    test('spec rules (#193): a third trade under the same prices gets the next repeat label', async () => {
        const {c, tl, tm} = await finishedBracket();
        tm.markBracketFinished(UID + '|r2');

        signal(tl);
        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c).map((call) => call[4])).toEqual([UID + '|r3|entry']);
    });

    test('spec rules (#193): a repeat label longer than the exchange allows is not queued', async () => {
        const {c, tl, tm} = await finishedBracket();
        tl.params.uidMaxLength = UID.length + tl.params.uidSuffixReserve;

        signal(tl);
        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toHaveLength(0);
        expect(tm.getQueuedOrders().size).toBe(0);
    });

    test('a finished uid already in the queue is dropped, not placed', async () => {
        const {c, tl, tm} = await finishedBracket();
        tm.ordersQueue.set(UID, buyBracket(tl));

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toHaveLength(0);
        expect(tm.ordersQueue.has(UID)).toBe(false);
    });

    test('placeBracketOrder refuses a finished uid', async () => {
        const {c, tl, tm} = await finishedBracket();

        await expect(tm.placeBracketOrder(UID, buyBracket(tl))).resolves.toBe(false);

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(tl.activeBracket).toBeNull();
    });

    test('a different zone pair is still queued and placed', async () => {
        const {c, tl, tm} = await finishedBracket();
        tm.queueOrder(buyBracket(tl), TARGET_ZONE_MS, ENTRY_ZONE_MS + 60000);

        await tm.placeQueuedBracketOrders();

        expect(entryCalls(c)).toHaveLength(1);
        expect(entryCalls(c)[0][4]).not.toBe(UID + '|entry');
    });
});

describe('every entry fill ends with legs placed or the position closed', () => {
    test('finished uid, position flat: a replayed fill places nothing and closes nothing', async () => {
        const {c, tl} = await finishedBracket();

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toBeNull();
    });

    test('finished uid, position open: the fill is closed at market by the update itself', async () => {
        const {c, tl} = await finishedBracket();
        c.position.size = 30;

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(legCalls(c)).toHaveLength(0);
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(c.position.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
    });

    test('finished uid, another bracket active: ignored, and the poll sizes that bracket\'s legs to the position',
        async () => {
            const {c, tl, tm} = await finishedBracket();
            await tm.placeBracketOrder(OTHER, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY,
                9800, 9900, 10200, {freshness: 2, strength: 2, time: 2, profitZone: 2}));
            c.live.delete(OTHER + '|entry');
            c.position.size = 30;
            await tl.handleOrderUpdates([entryUpdate('filled', 30, OTHER)]);
            expect(tl.activeBracket).toMatchObject({uid: OTHER, state: 'armed'});

            // The finished bracket's entry fills too (it could not be cancelled): the position grows to 60
            c.position.size = 60;
            await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

            expect(c.placeOrder.mock.calls.filter((call) => call[4].startsWith(UID))).toHaveLength(0);
            expectProtected(c, OTHER);
        });

    test('foreign uid while a bracket is armed: the poll that follows protects the larger position', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.live.delete(UID + '|entry');
        c.position.size = 30;
        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        c.position.size = 40;
        await tl.handleOrderUpdates([entryUpdate('filled', 10, OTHER)]);

        expectProtected(c, UID);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
    });

    test.each([['cleanup'], ['unprotected']])('a fill while the bracket is %s is closed by the update itself',
        async (state) => {
            const c = makeConnector();
            const tl = makeLogic(c);
            await tl.placeBracketOrder(UID, buyBracket(tl));
            tl.activeBracket.state = state;
            c.position.size = 10;

            await tl.handleBracketOrderUpdate(entryUpdate('open', 10));

            expect(legCalls(c)).toHaveLength(0);
            expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
            expect(c.position.size).toBe(0);
            expect(tl.activeBracket).toBeNull();
        });

    test('a repeated fill update for an amount already armed changes nothing', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.live.delete(UID + '|entry');
        c.position.size = 30;
        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));
        c.placeOrder.mockClear();

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expectProtected(c);
    });

    test('untracked uid, position flat: nothing to protect, nothing placed', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('untracked uid, position open against the entry: closed at market by the update itself', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.position.size = -30;

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(legCalls(c)).toHaveLength(0);
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
    });

    test('untracked uid, position unknown: not adopted and not closed on a guess; an alert, the poll decides',
        async () => {
            // Issue #152: before, an unknown size was closed at market by the update itself
            const c = makeConnector();
            const tl = makeLogic(c);
            c.position.size = null;

            await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

            expect(c.placeOrder).not.toHaveBeenCalled();
            expect(c.closeOpenPosition).not.toHaveBeenCalled();
            expect(tl.activeBracket).toBeNull();
            expect(alerts().some((m) => m.includes('position unknown'))).toBe(true);
        });

    test('legs that cannot be built (unknown direction) close the position', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 30;

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30, UID, 'sideways'));

        expect(legCalls(c)).toHaveLength(0);
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(tl.activeBracket).toBeNull();
    });

    test('arming that throws still ends with the position closed', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 30;
        c.getOrderTypes.mockImplementationOnce(() => {
            throw new Error('order types unavailable');
        });

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(legCalls(c)).toHaveLength(0);
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(tl.activeBracket).toBeNull();
    });
});

// Issue #152: the connector's position is a cache (REST read plus a subscription), and an order update can arrive
// before the position update. `getInitialPosition` here copies the exchange's position (`server`) into the cache, as
// Deribit's does, or marks the size unknown when the read fails.
function withServer(c, size) {
    c.server = {size: size, leverage: 1, floating_profit_loss: 0};
    c.readFails = false;
    c.getInitialPosition = jest.fn(() => {
        c.position = c.readFails ? Object.assign({}, c.position, {size: null}) : Object.assign({}, c.server);
        return Promise.resolve();
    });
    c.closeOpenPosition.mockImplementation(() => {
        c.server.size = 0;
        c.position.size = 0;
        return Promise.resolve(true);
    });
}

describe('a fill that acts on the position size reads it fresh first (issue #152)', () => {
    test('untracked uid, stale flat cache, position open: adopted and protected for the filled amount', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        withServer(c, 30);

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(c.getInitialPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        expectProtected(c);
    });

    test('finished uid, stale flat cache, position open: closed at market by the update itself', async () => {
        const {c, tl} = await finishedBracket();
        withServer(c, 30);

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        expect(c.getInitialPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(legCalls(c)).toHaveLength(0);
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(c.position.size).toBe(0);
        expect(tl.activeBracket).toBeNull();
    });

    test('untracked uid, the refresh fails: no guess, an alert, and the next poll closes the orphan', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        withServer(c, 30);
        c.readFails = true;

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toBeNull();
        expect(alerts().some((m) => m.includes(UID) && m.includes('position unknown'))).toBe(true);

        c.readFails = false;
        await tl.tradeManager.handleOpenOrders();

        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(c.position.size).toBe(0);
    });

    test('finished uid, the refresh fails: no guess, an alert, and the next poll closes the position', async () => {
        const {c, tl} = await finishedBracket();
        withServer(c, 30);
        c.readFails = true;

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(alerts().some((m) => m.includes(UID) && m.includes('position unknown'))).toBe(true);

        c.readFails = false;
        await tl.tradeManager.handleOpenOrders();

        expect(legCalls(c)).toHaveLength(0);
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(c.position.size).toBe(0);
    });

    test('a tracked fill sizes its legs from the fill and does not refresh the position', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        withServer(c, 30);
        c.position.size = 30;

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(c.getInitialPosition).not.toHaveBeenCalled();
        expectProtected(c);
    });
});

describe('neighbours of issue #121', () => {
    test('legacy exit rules: an entry cancelled through the missed-entry path finishes the uid; the same signal is' +
        ' refused', async () => {
            const c = makeConnector();
            const tl = makeLogic(c, true);
            const tm = tl.tradeManager;
            signal(tl);
            await tm.placeQueuedBracketOrders();
            // Price runs more than 2/3 of the way to the target without filling the entry
            c.getCurrentPriceStored.mockReturnValue(10250);
            await tl.handleOrderUpdates([]);
            expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
            await tl.handleOrderUpdates([entryUpdate('cancelled', 0)]);
            expect(tl.activeBracket).toBeNull();
            c.placeOrder.mockClear();

            // Price comes back to the entry and the strategy signals the same zones
            c.getCurrentPriceStored.mockReturnValue(10050);
            signal(tl);
            await tm.placeQueuedBracketOrders();

            expect(c.placeOrder).not.toHaveBeenCalled();
        });

    test('spec rules (#193): after a missed-entry cancel the same zones may be traded again, under a new label',
        async () => {
            const c = makeConnector();
            const tl = makeLogic(c);
            const tm = tl.tradeManager;
            signal(tl);
            await tm.placeQueuedBracketOrders();
            // Price runs more than 1/3 of the way to the target without filling the entry (item 25)
            c.getCurrentPriceStored.mockReturnValue(10250);
            await tl.handleOrderUpdates([]);
            expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
            await tl.handleOrderUpdates([entryUpdate('cancelled', 0)]);
            expect(tl.activeBracket).toBeNull();
            c.placeOrder.mockClear();

            // Price comes back toward the entry and the strategy signals the same zones, scored again
            c.getCurrentPriceStored.mockReturnValue(10050);
            signal(tl);
            await tm.placeQueuedBracketOrders();

            expect(entryCalls(c).map((call) => call[4])).toEqual([UID + '|r2|entry']);
        });

    test('a stale partial-fill update after the bracket finished places no legs and closes nothing', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 10;
        await tl.handleOrderUpdates([entryUpdate('open', 10)]);
        // The stop fills; the entry remainder is cancelled; the bracket finishes
        c.live.delete(UID + '|stop');
        c.position.size = 0;
        await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 10}]);
        expect(tl.activeBracket).toBeNull();
        c.placeOrder.mockClear();

        await tl.handleOrderUpdates([entryUpdate('open', 10)]);

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
    });

    test('a partial fill of the remainder after the bracket finished is closed, never left without legs',
        async () => {
            const c = makeConnector();
            const tl = makeLogic(c);
            await tl.placeBracketOrder(UID, buyBracket(tl));
            c.position.size = 10;
            await tl.handleOrderUpdates([entryUpdate('open', 10)]);
            c.live.delete(UID + '|stop');
            c.position.size = 0;
            await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 10}]);
            c.placeOrder.mockClear();

            // The remainder was filled on the exchange before its cancel arrived
            c.position.size = 20;
            await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

            expect(legCalls(c)).toHaveLength(0);
            expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
            expect(c.position.size).toBe(0);
        });

    test('restart: an old entry still open is adopted on its fill, then its signal is refused once it finishes',
        async () => {
            // A new process (empty finished set) finds the old bracket's entry resting on the exchange
            const c = makeConnector();
            c.live.set(UID + '|entry',
                {label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'});
            const tl = makeLogic(c);
            const tm = tl.tradeManager;
            await tl.handleOpenOrders();

            // The strategy signals the same zones: the uid is not finished here, but the resting entry blocks it (under
            // the spec rules the signal is not even queued: its zone pair has an order on the exchange, #193)
            signal(tl);
            await tm.placeQueuedBracketOrders();
            expect(entryCalls(c)).toHaveLength(0);

            // The old entry fills: the bracket is adopted and protected
            c.live.delete(UID + '|entry');
            c.position.size = 30;
            await tl.handleOrderUpdates([entryUpdate('filled', 30)]);
            expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
            expectProtected(c);

            // Its stop fills: the uid is finished in this process, and the queued repeat is dropped
            c.live.delete(UID + '|stop');
            c.position.size = 0;
            await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 30}]);
            c.placeOrder.mockClear();
            await tm.placeQueuedBracketOrders();

            expect(c.placeOrder).not.toHaveBeenCalled();
            expect(tm.getQueuedOrders().size).toBe(0);
        });

    test('the finished set keeps the most recent finishedUidsLimit uids and says which one it forgot', () => {
        const c = makeConnector();
        const tl = new TradingLogic(c, false, {params: {finishedUidsLimit: 3}});
        const tm = tl.tradeManager;
        for (const uid of ['a', 'b', 'c']) {
            tm.markBracketFinished(uid);
        }
        tm.refuseRepeat('a');
        expect(tm._repeatRefusalLogged.has('a')).toBe(true);

        tm.markBracketFinished('d');

        expect([...tm._finishedUids]).toEqual(['b', 'c', 'd']);
        expect(tm._repeatRefusalLogged.has('a')).toBe(false);
        expect(warnSpy.mock.calls.some((call) => /Bracket UID: a \| Forgotten as finished \(limit 3/
            .test(call[0]))).toBe(true);
        // A forgotten uid may be traded again
        expect(tm.refuseRepeat('a')).toBe(false);
        // Finishing a uid again moves it to the newest end instead of adding a second entry
        tm.markBracketFinished('b');
        expect([...tm._finishedUids]).toEqual(['c', 'd', 'b']);
    });
});

describe('backtest replay with a repeat signal', () => {
    /**
     * The runner's end-to-end scenario (a demand zone 100-101, target 107), then price falls back to the
     * demand zone: the engine finds the same zones and builds the same uid after the first bracket hit its target.
     */
    function repeatStore() {
        const s = scenario();
        const p = new PathBuilder(s.end, 108);
        p.ramp(102.5, 3).ramp(102, 1).ramp(100.5, 1).ramp(101, 1).ramp(101.5, 1).ramp(101, 1);
        return {store: toStore([warmupSentinel(s.replayFrom)].concat(s.bars, p.bars)), replayFrom: s.replayFrom};
    }

    async function replay(params) {
        const {store, replayFrom} = repeatStore();
        const c = new HistoricalDataConnector({instrument: BT_INSTRUMENT,
            timeframes: [TIMEFRAMES.HTF, TIMEFRAMES.ITF, TIMEFRAMES.LTF], replayFrom: replayFrom, store: store});
        const result = await runBacktest({connector: c, timeframes: TIMEFRAMES, params: params});
        // Stop 99.5: the demand distal line is the lowest wick of the base (T19), not the body (100)
        const uid = `S:99.5|E:101|T:107|${(replayFrom - 13 * 60000) / 1000}|${(replayFrom - 5 * 60000) / 1000}`;
        const entries = result.requests.filter((r) => r.method === 'placeOrder' && /\|entry$/.test(r.args[4]));
        expect(entries.map((r) => r.args[4])).toEqual([uid + '|entry']);
        expect(result.requests.filter((r) => r.method === 'closeOpenPosition')).toEqual([]);
        expect(errorSpy.mock.calls.filter((call) => /POSITION UNPROTECTED/.test(call[0] + ''))).toEqual([]);
        expect(c.fatalError).toBeNull();
        return {result, uid};
    }

    test('legacy exit rules: the repeat is refused: no unprotected position and no market close', async () => {
        const {uid} = await replay(Object.assign({exitRules: 'legacy'}, ZONE_LINE_EXITS));

        const refused = warnSpy.mock.calls.filter((call) => /Repeat signal refused/.test(call[0] + ''));
        expect(refused).toHaveLength(1);
        expect(refused[0][0]).toContain(uid);
    });

    test('spec rules (#193): the repeat signals arrive while the pair\'s bracket is on the exchange and are not' +
        ' queued; no unprotected position and no market close', async () => {
        const {result} = await replay(ZONE_LINE_EXITS);

        expect(warnSpy.mock.calls.filter((call) => /Repeat signal refused/.test(call[0] + ''))).toEqual([]);
        expect(result.engine.getZonePairCounts()).toEqual(
            {staleQueuedDropped: 0, staleEntriesCancelled: 0, queuedReplaced: 0, pairBusySkipped: 4});
        // One decision: the one that was queued
        expect(result.decisions).toHaveLength(1);
    });
});
