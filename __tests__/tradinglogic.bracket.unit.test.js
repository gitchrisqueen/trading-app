/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Bracket safety (issue #47): entry first, reduce_only stop and target only after the entry fills,
// one bracket per instrument, OCO, and no lost queue entries on a failed placement.

jest.mock('deribit-v2-ws-gitchrisqueen');
const Connection = require('deribit-v2-ws-gitchrisqueen');
const TradingLogic = require('../src/tradinglogic');
const Deribit = require('../src/deribit');

const ORDER_TYPES = {
    buylimit: 'buy_limit',
    buystopmarket: 'buy_stop_market',
    selllimit: 'sell_limit',
    sellstopmarket: 'sell_stop_market'
};
const INSTRUMENT = 'BTC-TEST';
const LTF = '1';

function makeConnector() {
    const connector = {
        position: {size: 0, leverage: 1, floating_profit_loss: 0},
        // Orders resting on the fake exchange, keyed by label. Tests can override with openOrders.
        live: new Map(),
        openOrders: null,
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
        getOpenOrders: jest.fn(() => Promise.resolve({
            result: connector.openOrders !== null ? connector.openOrders : [...connector.live.values()]
        })),
        getPosition: jest.fn(() => connector.position),
        closeOpenPosition: jest.fn(() => Promise.resolve()),
        editStopOrder: jest.fn(() => Promise.resolve()),
        getCurrentPriceStored: jest.fn(() => 10000),
        isLoggedIn: jest.fn(() => true),
        getAccountTotalBTC: jest.fn(() => 1)
    };
    return connector;
}

function makeLogic(connector) {
    const tl = new TradingLogic(connector, false, {params: {instrument: INSTRUMENT}});
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    // Pin the size so these tests only cover order flow (sizing has its own tests)
    jest.spyOn(tl, 'getBracketTradeSize').mockReturnValue({size: 30, reason: null});
    return tl;
}

function buyBracket(tl) {
    // Buy: stop 9900, entry 10000, target 10300
    return tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9900, 10000, 10300,
        {freshness: 2, strength: 2, time: 2, profitZone: 2});
}

const UID = 'S:9900|E:10000|T:10300|1700000000|1700000100';

function placedCalls(connector) {
    return connector.placeOrder.mock.calls.map((c) => ({
        instrument: c[0], orderType: c[1], amount: c[2], price: c[3], label: c[4], reduceOnly: c[5]
    }));
}

function entryUpdate(state, filled, direction = 'buy') {
    return {label: UID + '|entry', order_state: state, filled_amount: filled, amount: 30, direction: direction};
}

describe('placeBracketOrder', () => {
    test('places only the entry, not the stop or target', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);

        const placed = await tl.placeBracketOrder(UID, buyBracket(tl));

        expect(placed).toBe(true);
        const calls = placedCalls(c);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
            instrument: INSTRUMENT, orderType: 'buy_limit', amount: 30, price: 10000,
            label: UID + '|entry', reduceOnly: false
        });
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'working'});
    });

    test('target filling before the entry cannot happen: no target exists until the entry fills', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));

        // Price runs to the target with the entry unfilled: the exchange only reports the open entry
        c.openOrders = [{label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'}];
        await tl.handleOrderUpdates([entryUpdate('open', 0)]);

        expect(placedCalls(c).filter((o) => o.label.endsWith('|target') || o.label.endsWith('|stop'))).toHaveLength(0);
        // An entry on its own is the normal pending state and must not be cancelled as "broken"
        expect(c.cancelByLabel).not.toHaveBeenCalled();
    });

    test('failure returns false, keeps the order queued, and leaves no orphan orders or lock', async () => {
        const c = makeConnector();
        c.placeOrder.mockImplementation(() => Promise.reject(new Error('rejected by exchange')));
        const tl = makeLogic(c);
        const bo = buyBracket(tl);
        // Price inside the limit-entry window so placeQueuedBracketOrders tries to place it
        c.getCurrentPriceStored.mockReturnValue(10050);
        tl.ordersQueue.set(UID, bo);

        const placed = await tl.placeBracketOrder(UID, bo);
        expect(placed).toBe(false);

        await tl.placeQueuedBracketOrders();
        expect(tl.ordersQueue.has(UID)).toBe(true);

        // Only entries were attempted, never a stop or target
        expect(placedCalls(c).every((o) => o.label === UID + '|entry')).toBe(true);
        // The entry label is cancelled in case the exchange accepted it despite the error
        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|stop');
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|target');
        expect(tl.activeBracket).toBeNull();
    });

    test('success removes the order from the queue', async () => {
        const c = makeConnector();
        c.getCurrentPriceStored.mockReturnValue(10050);
        const tl = makeLogic(c);
        tl.ordersQueue.set(UID, buyBracket(tl));

        await tl.placeQueuedBracketOrders();

        expect(tl.ordersQueue.has(UID)).toBe(false);
        expect(placedCalls(c)).toHaveLength(1);
    });
});

describe('one bracket per instrument', () => {
    const UID2 = 'S:9800|E:9950|T:10400|1700000200|1700000300';

    test('a second queued bracket waits while one is active', async () => {
        const c = makeConnector();
        // Price above both entries (#179: price exactly on an entry is a missed limit entry), within a third of
        // each reward
        c.getCurrentPriceStored.mockReturnValue(10050);
        const tl = makeLogic(c);
        tl.ordersQueue.set(UID, buyBracket(tl));
        tl.ordersQueue.set(UID2, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 9800, 9950, 10400,
            {freshness: 2, strength: 2, time: 2, profitZone: 2}));

        await tl.placeQueuedBracketOrders();

        expect(placedCalls(c)).toHaveLength(1);
        expect(tl.ordersQueue.has(UID)).toBe(false);
        expect(tl.ordersQueue.has(UID2)).toBe(true);
        expect(await tl.placeBracketOrder(UID2, tl.ordersQueue.get(UID2))).toBe(false);
    });

    test('no new bracket while a position is open', async () => {
        const c = makeConnector();
        c.position.size = -30;
        const tl = makeLogic(c);

        expect(await tl.placeBracketOrder(UID, buyBracket(tl))).toBe(false);
        expect(c.placeOrder).not.toHaveBeenCalled();
    });
});

describe('protective legs after the entry fills', () => {
    test('a full fill places reduce_only stop and target for the filled amount', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.placeOrder.mockClear();
        c.position.size = 30;

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        const calls = placedCalls(c);
        expect(calls).toHaveLength(2);
        expect(calls).toEqual(expect.arrayContaining([
            expect.objectContaining({
                orderType: 'sell_stop_market', price: 9900, amount: 30, label: UID + '|stop', reduceOnly: true
            }),
            expect.objectContaining({
                orderType: 'sell_limit', price: 10300, amount: 30, label: UID + '|target', reduceOnly: true
            })
        ]));
        expect(tl.activeBracket.state).toBe('armed');
    });

    test('a sell entry gets buy-side legs', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        const SELL_UID = 'S:10100|E:10000|T:9700|1700000000|1700000100';
        const sellOrder = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().SELL, 10100, 10000, 9700,
            {freshness: 2, strength: 2, time: 2, profitZone: 2});
        await tl.placeBracketOrder(SELL_UID, sellOrder);
        c.placeOrder.mockClear();

        await tl.handleOrderUpdates([
            {label: SELL_UID + '|entry', order_state: 'filled', filled_amount: 30, direction: 'sell'}
        ]);

        expect(placedCalls(c)).toEqual(expect.arrayContaining([
            expect.objectContaining({orderType: 'buy_stop_market', price: 10100, reduceOnly: true}),
            expect.objectContaining({orderType: 'buy_limit', price: 9700, reduceOnly: true})
        ]));
    });

    test('a partial fill sizes the legs to the filled amount and resizes on further fills', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.placeOrder.mockClear();
        // Exchange state after the partial fill: entry remainder open, legs for 10, position 10
        c.position.size = 10;
        c.openOrders = [
            {label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'},
            {label: UID + '|stop', stop_price: 9900, direction: 'sell', amount: 10, order_id: 's1'},
            {label: UID + '|target', price: 10300, direction: 'sell', amount: 10, order_id: 't1'}
        ];

        await tl.handleOrderUpdates([entryUpdate('open', 10)]);
        expect(placedCalls(c).map((o) => o.amount)).toEqual([10, 10]);

        // The same fill reported again does nothing
        await tl.handleOrderUpdates([entryUpdate('open', 10)]);
        expect(c.placeOrder).toHaveBeenCalledTimes(2);

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);
        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|stop');
        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|target');
        expect(placedCalls(c).slice(2).map((o) => o.amount)).toEqual([30, 30]);
        expect(placedCalls(c).every((o) => o.reduceOnly === true)).toBe(true);
    });

    test('a leg that fails to place flattens the bracket instead of leaving it half protected', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.placeOrder.mockImplementation((i, t, a, p, label) =>
            label.endsWith('|stop') ? Promise.reject(new Error('rejected')) : Promise.resolve());

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|target');
        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(tl.activeBracket).toBeNull();
    });

    test('missed fill update: the poll arms legs from the position size', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.placeOrder.mockClear();
        // The entry is gone from open orders, the position is open, no update arrived
        c.openOrders = [];
        c.position.size = 30;

        await tl.handleOpenOrders();

        expect(placedCalls(c)).toEqual(expect.arrayContaining([
            expect.objectContaining({label: UID + '|stop', amount: 30, reduceOnly: true}),
            expect.objectContaining({label: UID + '|target', amount: 30, reduceOnly: true})
        ]));
        // The position is not closed at market while its bracket is being armed
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
    });
});

describe('entry cancelled or missed', () => {
    test('an entry cancelled without a fill places no legs and frees the instrument', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.placeOrder.mockClear();

        c.live.delete(UID + '|entry');
        await tl.handleOrderUpdates([entryUpdate('cancelled', 0)]);

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(tl.activeBracket).toBeNull();
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('a missed entry is cancelled on its own, with no legs to cancel', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        // Price ran most of the way to the target (reward 300, 2/3 is 200) without filling the entry
        c.getCurrentPriceStored.mockReturnValue(10250);
        c.openOrders = [{label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'}];

        await tl.handleOpenOrders();

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|stop');
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|target');
    });

    test('a missed entry with a partial fill keeps the legs that protect the filled part', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        await tl.handleOrderUpdates([entryUpdate('open', 10)]);
        c.cancelByLabel.mockClear();
        c.position.size = 10;
        c.getCurrentPriceStored.mockReturnValue(10250);
        c.openOrders = [
            {label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'},
            {label: UID + '|stop', stop_price: 9900, direction: 'sell', amount: 10, order_id: 's1'},
            {label: UID + '|target', price: 10300, direction: 'sell', amount: 10, order_id: 't1'}
        ];

        await tl.handleOpenOrders();

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|stop');
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|target');
    });

    test('the poll frees the instrument when the entry vanished and the position is flat', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.openOrders = [];

        await tl.handleOpenOrders();

        expect(tl.activeBracket).toBeNull();
        expect(c.placeOrder).toHaveBeenCalledTimes(1);
    });
});

describe('OCO', () => {
    async function armedBracket() {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        // The entry fills: it leaves the book and the position opens
        c.live.delete(UID + '|entry');
        c.position.size = 30;
        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        expect([...c.live.keys()].sort()).toEqual([UID + '|stop', UID + '|target']);
        c.cancelByLabel.mockClear();
        return {c, tl};
    }

    // A leg fills: it leaves the book and (reduce_only) the position goes flat
    function fillLeg(c, leg) {
        c.live.delete(UID + '|' + leg);
        c.position.size = 0;
    }

    function legFilledUpdate(leg) {
        return {label: UID + '|' + leg, order_state: 'filled', filled_amount: 30, direction: 'sell'};
    }

    test('a filled target cancels the stop (and any entry remainder)', async () => {
        const {c, tl} = await armedBracket();

        fillLeg(c, 'target');
        await tl.handleOrderUpdates([legFilledUpdate('target')]);

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|stop');
        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|entry');
        expect(tl.activeBracket).toBeNull();
    });

    test('a filled stop cancels the target', async () => {
        const {c, tl} = await armedBracket();

        fillLeg(c, 'stop');
        // A single order object (not an array) is accepted too
        await tl.handleOrderUpdates(legFilledUpdate('stop'));

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|target');
        expect(tl.activeBracket).toBeNull();
    });

    test('an armed bracket with an open position is left alone by the poll', async () => {
        const {c, tl} = await armedBracket();

        await tl.handleOpenOrders();

        expect(c.cancelByLabel).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
    });

    test('legs that vanish while the position is open are placed again', async () => {
        const {c, tl} = await armedBracket();
        c.live.clear();
        c.placeOrder.mockClear();

        await tl.handleOpenOrders();

        expect(placedCalls(c)).toEqual(expect.arrayContaining([
            expect.objectContaining({label: UID + '|stop', amount: 30, reduceOnly: true}),
            expect.objectContaining({label: UID + '|target', amount: 30, reduceOnly: true})
        ]));
    });

    test('poll fallback: a lone leg left behind is cancelled', async () => {
        const {c, tl} = await armedBracket();
        c.position.size = 0;
        c.openOrders = [{label: UID + '|stop', stop_price: 9900, direction: 'sell', amount: 30, order_id: 's1'}];

        await tl.handleOpenOrders();

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|stop');
    });
});

async function armedBuyBracket() {
    const c = makeConnector();
    const tl = makeLogic(c);
    await tl.placeBracketOrder(UID, buyBracket(tl));
    c.live.delete(UID + '|entry');
    c.position.size = 30;
    await tl.handleOrderUpdates([entryUpdate('filled', 30)]);
    expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
    c.placeOrder.mockClear();
    c.cancelByLabel.mockClear();
    return {c, tl};
}

describe('flatten that does not complete', () => {
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        errorSpy.mockRestore();
    });

    function failStopLeg(c) {
        c.placeOrder.mockImplementation((i, t, a, p, label) =>
            label.endsWith('|stop') ? Promise.reject(new Error('rejected')) : Promise.resolve());
    }

    test('a rejected market close keeps the instrument locked and retries on the next poll', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.live.delete(UID + '|entry');
        c.position.size = 30;
        failStopLeg(c);
        c.closeOpenPosition.mockImplementation(() => Promise.resolve(false));

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'unprotected'});
        expect(tl.canOpenNewBracket()).toBe(false);
        expect(c.closeOpenPosition).toHaveBeenCalledTimes(1);

        c.closeOpenPosition.mockImplementation(() => {
            c.position.size = 0;
            return Promise.resolve(true);
        });
        await tl.handleOpenOrders();

        expect(c.closeOpenPosition).toHaveBeenCalledTimes(2);
        expect(tl.activeBracket).toBeNull();
    });

    test('a close that leaves the position open keeps the lock', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 30;
        failStopLeg(c);

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        expect(c.closeOpenPosition).toHaveBeenCalled();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'unprotected'});
        expect(tl.canOpenNewBracket()).toBe(false);
    });

    test('a failed leg is reported on console.error even with debug off', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        failStopLeg(c);

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        expect(errorSpy).toHaveBeenCalled();
        expect(errorSpy.mock.calls.some((args) => (args[0] + '').includes(UID))).toBe(true);
    });

    test('a failed cancel is reported by closeBracket', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.cancelByLabel.mockImplementation(() => Promise.resolve(false));

        await expect(tl.closeBracket(UID + '|stop', false, false)).resolves.toBe(false);

        c.cancelByLabel.mockImplementation(() => Promise.resolve(true));
        await expect(tl.closeBracket(UID + '|stop', false, false)).resolves.toBe(true);
    });

    test('a resize whose old-leg cancel fails places no new legs and closes the position', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 10;
        await tl.handleOrderUpdates([entryUpdate('open', 10)]);
        c.placeOrder.mockClear();
        c.cancelByLabel.mockImplementation((label) => Promise.resolve(!label.endsWith('|stop')));

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
    });
});

describe('late, replayed and foreign updates', () => {
    test('an entry update after a filled stop places no legs and takes no lock', async () => {
        const {c, tl} = await armedBuyBracket();
        c.live.delete(UID + '|stop');
        c.position.size = 0;
        await tl.handleOrderUpdates([{label: UID + '|stop', order_state: 'filled', filled_amount: 30}]);
        expect(tl.activeBracket).toBeNull();
        c.placeOrder.mockClear();

        await tl.handleOrderUpdates([entryUpdate('cancelled', 30)]);

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(tl.activeBracket).toBeNull();
    });

    test('an entry update for another uid while a bracket is active places nothing and flattens nothing', async () => {
        const {c, tl} = await armedBuyBracket();
        const OTHER = 'S:9800|E:9900|T:10200|1600000000|1600000100';

        await tl.handleOrderUpdates([
            {label: OTHER + '|entry', order_state: 'filled', filled_amount: 30, direction: 'buy'}
        ]);

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
    });

    test('a fill for an untracked uid is not adopted while the position is flat', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);

        await tl.handleOrderUpdates([entryUpdate('filled', 30)]);

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(tl.activeBracket).toBeNull();
    });

    test('a stop that fills during a resize ends with no open legs and no lock', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 10;
        await tl.handleOrderUpdates([entryUpdate('open', 10)]);

        // Hold the resize's leg placements until the stop-filled update has been queued
        let release;
        const gate = new Promise((resolve) => {
            release = resolve;
        });
        const basePlace = c.placeOrder.getMockImplementation();
        c.placeOrder.mockImplementation((...args) => gate.then(() => basePlace(...args)));

        const resize = tl.handleBracketOrderUpdate(entryUpdate('filled', 30));
        const stopFilled = tl.handleBracketOrderUpdate(
            {label: UID + '|stop', order_state: 'filled', filled_amount: 10});
        c.position.size = 0;
        release();
        await Promise.all([resize, stopFilled]);

        expect([...c.live.keys()].filter((l) => l.endsWith('|stop') || l.endsWith('|target'))).toEqual([]);
        expect(tl.activeBracket).toBeNull();
    });
});

describe('position with no owning bracket (restart)', () => {
    test('a losing position with no orders is closed at market, not left waiting', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.position = {size: 30, leverage: 1, floating_profit_loss: -50};
        c.closeOpenPosition.mockImplementation(() => {
            c.position.size = 0;
            return Promise.resolve(true);
        });
        jest.spyOn(console, 'error').mockImplementation(() => {});

        await tl.handleOpenOrders();

        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(tl.activeBracket).toBeNull();
        console.error.mockRestore();
    });

    test('a position with its open entry and no legs is adopted and protected', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.position.size = 10;
        c.openOrders = [{label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'}];
        jest.spyOn(console, 'error').mockImplementation(() => {});

        await tl.handleOpenOrders();

        expect(placedCalls(c)).toEqual(expect.arrayContaining([
            expect.objectContaining({label: UID + '|stop', amount: 10, reduceOnly: true}),
            expect.objectContaining({label: UID + '|target', amount: 10, reduceOnly: true})
        ]));
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        console.error.mockRestore();
    });
});

describe('unknown position blocks a new bracket', () => {
    test.each([
        ['no position object', undefined],
        ['size missing', {leverage: 1}],
        ['size not a number', {size: 'abc'}]
    ])('%s', (name, position) => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.position = position;
        expect(tl.canOpenNewBracket()).toBe(false);
    });

    test('size 0 still allows a bracket', () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.position = {size: 0};
        expect(tl.canOpenNewBracket()).toBe(true);
    });
});

describe('exchange errors and unknown state', () => {
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        errorSpy.mockRestore();
    });

    test('a failed open-orders fetch during an armed bracket cancels, re-arms and releases nothing', async () => {
        const {c, tl} = await armedBuyBracket();
        c.getOpenOrders.mockImplementation(() => Promise.resolve(null));

        await tl.handleOpenOrders();
        await tl.handleOpenOrders();

        expect(c.cancelByLabel).not.toHaveBeenCalled();
        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).not.toHaveBeenCalled();
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
    });

    test('a failed open-orders fetch blocks a new bracket', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.getOpenOrders.mockImplementation(() => Promise.resolve(null));

        await tl.handleOpenOrders();

        expect(tl.canOpenNewBracket()).toBe(false);
        await expect(tl.placeBracketOrder(UID, buyBracket(tl))).resolves.toBe(false);
        expect(c.placeOrder).not.toHaveBeenCalled();
    });

    test('an unknown position places no bracket', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.position = {leverage: 1, size: null, floating_profit_loss: null};

        await expect(tl.placeBracketOrder(UID, buyBracket(tl))).resolves.toBe(false);
        expect(c.placeOrder).not.toHaveBeenCalled();
    });

    test('a flatten whose position read fails keeps the lock', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 30;
        c.getInitialPosition = jest.fn(() => {
            c.position = {leverage: 1, size: null, floating_profit_loss: null};
            return Promise.resolve();
        });
        c.placeOrder.mockImplementation((i, t, a, p, label) =>
            label.endsWith('|stop') ? Promise.reject(new Error('rejected')) : Promise.resolve());

        await tl.handleBracketOrderUpdate(entryUpdate('filled', 30));

        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'unprotected'});
        expect(tl.canOpenNewBracket()).toBe(false);
    });

    test('legs missing on the poll whose old-leg cancel fails are not re-placed; the position is closed', async () => {
        const {c, tl} = await armedBuyBracket();
        c.live.clear();
        c.cancelByLabel.mockImplementation((label) => Promise.resolve(!label.endsWith('|stop')));

        await tl.handleOpenOrders();

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
    });

    test('a failed entry-remainder cancel after a stop fill holds the instrument until a cancel succeeds', async () => {
        const {c, tl} = await armedBuyBracket();
        c.live.delete(UID + '|stop');
        c.position.size = 0;
        c.cancelByLabel.mockImplementation((label) => Promise.resolve(!label.endsWith('|entry')));

        await tl.handleBracketOrderUpdate({label: UID + '|stop', order_state: 'filled', filled_amount: 30});

        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'cleanup'});
        expect(tl.canOpenNewBracket()).toBe(false);

        c.cancelByLabel.mockImplementation((label) => {
            c.live.delete(label);
            return Promise.resolve(true);
        });
        await tl.handleOpenOrders();

        expect(tl.activeBracket).toBeNull();
    });

    test('a lingering entry that fills after a stop fill is closed, never left without legs', async () => {
        const {c, tl} = await armedBuyBracket();
        // An unfilled entry remainder is still resting when the stop fills
        c.live.set(UID + '|entry', {label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'});
        c.live.delete(UID + '|stop');
        c.position.size = 0;
        c.cancelByLabel.mockImplementation((label) => Promise.resolve(!label.endsWith('|entry')));
        await tl.handleBracketOrderUpdate({label: UID + '|stop', order_state: 'filled', filled_amount: 30});

        // The entry remainder that could not be cancelled fills
        c.position.size = 10;
        c.cancelByLabel.mockImplementation((label) => {
            c.live.delete(label);
            return Promise.resolve(true);
        });
        c.closeOpenPosition.mockImplementation(() => {
            c.position.size = 0;
            return Promise.resolve(true);
        });
        await tl.handleOrderUpdates([entryUpdate('open', 10)]);

        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(tl.activeBracket).toBeNull();
        expect(c.position.size).toBe(0);
    });

    test('an orphan entry for a finished uid is closed, not adopted and left idle', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        tl.markBracketFinished(UID);
        c.position.size = 10;
        c.openOrders = [{label: UID + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: 'e1'}];
        c.closeOpenPosition.mockImplementation(() => {
            c.position.size = 0;
            return Promise.resolve(true);
        });

        await tl.handleOpenOrders();

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
    });
});

describe('fill updates missed while the entry still rests', () => {
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        errorSpy.mockRestore();
    });

    test('the poll arms legs for a partial fill it was not told about, then resizes them', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.placeOrder.mockClear();
        // The entry still rests; 10 of 30 filled but no update arrived
        c.position.size = 10;

        await tl.handleOpenOrders();

        expect(placedCalls(c)).toEqual(expect.arrayContaining([
            expect.objectContaining({label: UID + '|stop', amount: 10, reduceOnly: true}),
            expect.objectContaining({label: UID + '|target', amount: 10, reduceOnly: true})
        ]));
        expect(c.live.has(UID + '|entry')).toBe(true);

        c.placeOrder.mockClear();
        c.position.size = 20;
        await tl.handleOpenOrders();

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|stop');
        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|target');
        expect(placedCalls(c).map((o) => o.amount)).toEqual([20, 20]);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
    });

    test('a resize from the poll whose leg cancel fails closes the position', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        c.position.size = 10;
        await tl.handleOpenOrders();
        c.placeOrder.mockClear();
        c.cancelByLabel.mockImplementation((label) => Promise.resolve(!label.endsWith('|stop')));
        c.closeOpenPosition.mockImplementation(() => {
            c.position.size = 0;
            return Promise.resolve(true);
        });

        c.position.size = 20;
        await tl.handleOpenOrders();

        expect(c.placeOrder).not.toHaveBeenCalled();
        expect(c.closeOpenPosition).toHaveBeenCalledWith(INSTRUMENT);
        expect(tl.activeBracket).not.toMatchObject({state: 'armed'});
    });
});

describe('resting entries of finished or non-active brackets (issue #153)', () => {
    // Same prices as UID (price 10000 sits on the entry, so no missed-entry rule fires), another time stamp
    const OTHER = 'S:9900|E:10000|T:10300|1600000000|1600000100';
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        errorSpy.mockRestore();
    });

    function restEntry(c, uid) {
        c.live.set(uid + '|entry', {label: uid + '|entry', price: 10000, direction: 'buy', amount: 30, order_id: uid});
    }

    function cancelled(c) {
        return c.cancelByLabel.mock.calls.map((call) => call[0]);
    }

    async function polls(tl, n) {
        for (let i = 0; i < n; i++) {
            await tl.handleOpenOrders();
        }
    }

    test('an entry of a finished bracket is cancelled with no bracket active, and the instrument frees', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        tl._finishedUids.add(OTHER);
        restEntry(c, OTHER);

        await polls(tl, 3);

        expect(cancelled(c)).toEqual([OTHER + '|entry']);
        expect(c.live.has(OTHER + '|entry')).toBe(false);
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('an entry of another uid is cancelled while a bracket is active; the active entry stays', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        restEntry(c, OTHER);

        await polls(tl, 3);

        expect(cancelled(c)).toEqual([OTHER + '|entry']);
        expect(c.live.has(UID + '|entry')).toBe(true);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'working'});
    });

    test('only the entry of a finished bracket is cancelled, never its stop or target leg', async () => {
        const {c, tl} = await armedBuyBracket();
        tl._finishedUids.add(OTHER);
        restEntry(c, OTHER);
        c.live.set(OTHER + '|stop', {label: OTHER + '|stop', direction: 'sell', amount: 30, order_id: 's'});
        c.live.set(OTHER + '|target', {label: OTHER + '|target', direction: 'sell', amount: 30, order_id: 't'});

        await polls(tl, 2);

        expect(cancelled(c)).toEqual([OTHER + '|entry']);
        expect(c.live.has(OTHER + '|stop')).toBe(true);
        expect(c.live.has(OTHER + '|target')).toBe(true);
    });

    test('an entry whose uid is arming is never cancelled', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(UID, buyBracket(tl));
        tl._finishedUids.add(OTHER);
        restEntry(c, OTHER);
        tl._arming.set(OTHER, new Promise(() => {}));

        await polls(tl, 2);

        expect(cancelled(c)).toEqual([]);
        expect(c.live.has(OTHER + '|entry')).toBe(true);
    });

    test('an entry adopted by reconcileOrphanPosition is not cancelled in the same poll or later', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        c.position.size = 10;
        restEntry(c, UID);

        await polls(tl, 3);

        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'armed'});
        expect(cancelled(c)).not.toContain(UID + '|entry');
        expect(c.live.has(UID + '|entry')).toBe(true);
    });

    test('a failed cancel is alerted, keeps the instrument held and is retried on the next poll', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        tl._finishedUids.add(OTHER);
        restEntry(c, OTHER);
        const base = c.cancelByLabel.getMockImplementation();
        c.cancelByLabel.mockImplementation(() => Promise.resolve(false));

        await tl.handleOpenOrders();

        expect(cancelled(c)).toEqual([OTHER + '|entry']);
        expect(errorSpy.mock.calls.some((args) => (args[0] + '').includes(OTHER))).toBe(true);
        expect(tl.canOpenNewBracket()).toBe(false);

        c.cancelByLabel.mockImplementation(base);
        await polls(tl, 2);

        expect(cancelled(c)).toEqual([OTHER + '|entry', OTHER + '|entry']);
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('a failed placement whose entry cancel fails keeps the bracket held until a poll cancels it', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        // The exchange accepted the entry but the call errored, and the first cancel fails
        c.placeOrder.mockImplementation((instrument, orderType, amount, price, label) => {
            restEntry(c, label.slice(0, -'|entry'.length));
            return Promise.reject(new Error('timeout'));
        });
        const base = c.cancelByLabel.getMockImplementation();
        c.cancelByLabel.mockImplementation(() => Promise.resolve(false));

        await expect(tl.placeBracketOrder(UID, buyBracket(tl))).resolves.toBe(false);

        expect(c.live.has(UID + '|entry')).toBe(true);
        expect(tl.activeBracket).toMatchObject({uid: UID, state: 'cleanup'});

        c.cancelByLabel.mockImplementation(base);
        await polls(tl, 2);

        expect(c.live.has(UID + '|entry')).toBe(false);
        expect(tl.activeBracket).toBeNull();
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('during a risk trip only enforceRiskLimits cancels the entry; the sweep sends no second cancel', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        tl._finishedUids.add(OTHER);
        restEntry(c, OTHER);
        jest.spyOn(tl.riskLimits, 'activeTrip').mockReturnValue('halted (test)');

        await tl.handleOpenOrders();

        expect(cancelled(c)).toEqual([OTHER + '|entry']);
    });

    test('while the cancel backoff runs the sweep waits: no cancel, the instrument stays held', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        tl._finishedUids.add(OTHER);
        restEntry(c, OTHER);
        jest.spyOn(tl.riskLimits, 'closeRetryAllowed').mockReturnValue(false);

        await polls(tl, 2);

        expect(cancelled(c)).toEqual([]);
        expect(tl.canOpenNewBracket()).toBe(false);
    });

    test('an error in the sweep is logged and the rest of the poll still runs', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        restEntry(c, OTHER);
        jest.spyOn(tl.tradeManager, 'cancelUnownedEntries').mockRejectedValue(new Error('boom'));
        const missed = jest.spyOn(tl.tradeManager, 'handleMissedEntries');

        await expect(tl.handleOpenOrders()).resolves.toBeUndefined();

        expect(missed).toHaveBeenCalledTimes(1);
    });
});

describe('a resting entry with no owning bracket after a restart (issue #277)', () => {
    // A uid this process never placed: not finished, not active (the restart fixture)
    const ORPHAN = 'S:9900|E:10000|T:10300|1600000000|1600000100';
    const NEXT = 'S:9900|E:10000|T:10300|1800000000|1800000100';
    let errorSpy;
    beforeEach(() => {
        errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
        errorSpy.mockRestore();
    });

    function rest(c, uid, leg, direction = 'buy') {
        c.live.set(uid + '|' + leg, {label: uid + '|' + leg, price: 10000, direction: direction, amount: 30,
            order_id: uid + leg});
    }

    function cancelled(c) {
        return c.cancelByLabel.mock.calls.map((call) => call[0]);
    }

    function alerts() {
        return errorSpy.mock.calls.map((args) => args[0] + '');
    }

    async function polls(tl, n) {
        for (let i = 0; i < n; i++) {
            await tl.handleOpenOrders();
        }
    }

    test('flat, no bracket: the entry is cancelled on the first poll, with one alert line naming it', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        rest(c, ORPHAN, 'entry');

        await tl.handleOpenOrders();

        expect(cancelled(c)).toEqual([ORPHAN + '|entry']);
        expect(c.live.has(ORPHAN + '|entry')).toBe(false);
        const lines = alerts().filter((m) => m.includes('no owning bracket'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(ORPHAN + '|entry');

        await tl.handleOpenOrders();
        expect(tl.canOpenNewBracket()).toBe(true);
        await expect(tl.placeBracketOrder(NEXT, buyBracket(tl))).resolves.toBe(true);
    });

    test('only the entry is cancelled: stop and target legs are left alone', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        rest(c, ORPHAN, 'entry');
        rest(c, ORPHAN, 'stop', 'sell');
        rest(c, ORPHAN, 'target', 'sell');
        rest(c, NEXT, 'stop', 'sell');
        rest(c, NEXT, 'target', 'sell');

        await polls(tl, 2);

        expect(cancelled(c)).toEqual([ORPHAN + '|entry']);
        for (const label of [ORPHAN + '|stop', ORPHAN + '|target', NEXT + '|stop', NEXT + '|target']) {
            expect(c.live.has(label)).toBe(true);
        }
    });

    test('an entry reconcileOrphanPosition adopts in the same poll is left alone', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        // Part of the entry filled before the restart: the position is open and the entry still rests
        c.position.size = 10;
        rest(c, ORPHAN, 'entry');

        await polls(tl, 3);

        expect(tl.activeBracket).toMatchObject({uid: ORPHAN, state: 'armed'});
        expect(cancelled(c)).not.toContain(ORPHAN + '|entry');
        expect(c.live.has(ORPHAN + '|entry')).toBe(true);
        expect(alerts().some((m) => m.includes('no owning bracket'))).toBe(false);
    });

    test('a failed cancel is alerted and retried on the next poll; the instrument stays held meanwhile', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        rest(c, ORPHAN, 'entry');
        const base = c.cancelByLabel.getMockImplementation();
        c.cancelByLabel.mockImplementation(() => Promise.resolve(false));

        await tl.handleOpenOrders();

        expect(cancelled(c)).toEqual([ORPHAN + '|entry']);
        expect(alerts().some((m) => m.includes(ORPHAN + '|entry') && m.includes('failed'))).toBe(true);
        expect(tl.canOpenNewBracket()).toBe(false);
        await expect(tl.placeBracketOrder(NEXT, buyBracket(tl))).resolves.toBe(false);

        c.cancelByLabel.mockImplementation(base);
        await polls(tl, 2);

        expect(cancelled(c)).toEqual([ORPHAN + '|entry', ORPHAN + '|entry']);
        expect(c.live.has(ORPHAN + '|entry')).toBe(false);
        expect(tl.canOpenNewBracket()).toBe(true);
    });

    test('while the position is unknown the entry is not cancelled', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        rest(c, ORPHAN, 'entry');
        c.getPosition.mockReturnValue(null);
        jest.spyOn(tl.tradeManager, 'readPositionSize').mockReturnValue(null);

        await polls(tl, 2);

        expect(cancelled(c)).toEqual([]);
        expect(tl.canOpenNewBracket()).toBe(false);
    });

    test('scope: once this process has opened a bracket, the start-up sweep no longer runs', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        await tl.placeBracketOrder(NEXT, buyBracket(tl));
        await tl.handleBracketOrderUpdate({label: NEXT + '|entry', order_state: 'cancelled', filled_amount: 0,
            amount: 30, direction: 'buy'});
        expect(tl.activeBracket).toBeNull();
        rest(c, ORPHAN, 'entry');

        await polls(tl, 2);

        expect(cancelled(c)).not.toContain(ORPHAN + '|entry');
        expect(c.live.has(ORPHAN + '|entry')).toBe(true);
    });
});

describe('Deribit.placeOrder reduce_only', () => {
    let mc, dbit;

    beforeEach(async () => {
        mc = new Connection();
        mc.buy = jest.fn(() => Promise.resolve({result: {}}));
        mc.sell = jest.fn(() => Promise.resolve({result: {}}));
        // The live gate (T24) refuses every order to a host it does not know: the test network needs no setting
        mc.WSdomain = 'test.deribit.com';
        dbit = new Deribit(mc, false);
        await dbit.loadChalk();
    });

    test('stop and target legs are sent reduce_only', async () => {
        await dbit.placeOrder(INSTRUMENT, 'sell_stop_market', 30, 9900, UID + '|stop');
        await dbit.placeOrder(INSTRUMENT, 'sell_limit', 30, 10300, UID + '|target');

        expect(mc.sell).toHaveBeenNthCalledWith(1, expect.objectContaining({
            reduce_only: true, type: 'stop_market', stop_price: 9900, label: UID + '|stop'
        }));
        expect(mc.sell).toHaveBeenNthCalledWith(2, expect.objectContaining({
            reduce_only: true, type: 'limit', price: 10300, label: UID + '|target'
        }));
    });

    test('the entry is not reduce_only', async () => {
        await dbit.placeOrder(INSTRUMENT, 'buy_limit', 30, 10000, UID + '|entry');

        expect(mc.buy).toHaveBeenCalledTimes(1);
        expect(mc.buy.mock.calls[0][0]).not.toHaveProperty('reduce_only');
    });

    test('a position update with size 0 marks the position flat', async () => {
        let handler;
        mc.subscribe = jest.fn(() => Promise.resolve('done'));
        mc.on = jest.fn((channel, cb) => {
            handler = cb;
        });
        dbit.position = {leverage: 10, size: 30, floating_profit_loss: 5};
        await dbit.subscribePositionChanges(INSTRUMENT);

        await handler({positions: [{size: 0, floating_profit_loss: 0}]});

        expect(dbit.getPosition()).toMatchObject({size: 0, floating_profit_loss: 0, leverage: 10});
    });

    test('closeOpenPosition and cancelByLabel report failure as false', async () => {
        mc.close_position = jest.fn(() => Promise.reject(new Error('rejected')));
        mc.cancel_order_by_label = jest.fn(() => Promise.reject(new Error('rejected')));
        await expect(dbit.closeOpenPosition(INSTRUMENT)).resolves.toBe(false);
        await expect(dbit.cancelByLabel(UID + '|stop')).resolves.toBe(false);

        mc.close_position = jest.fn(() => Promise.resolve({result: {}}));
        mc.cancel_order_by_label = jest.fn(() => Promise.resolve({result: 1}));
        await expect(dbit.closeOpenPosition(INSTRUMENT)).resolves.toBe(true);
        await expect(dbit.cancelByLabel(UID + '|stop')).resolves.toBe(true);
    });

    test('error responses that the client resolves count as failures', async () => {
        const errorResponse = {error: {code: 10000, message: 'test error'}};
        mc.close_position = jest.fn(() => Promise.resolve(errorResponse));
        mc.cancel_order_by_label = jest.fn(() => Promise.resolve(errorResponse));
        mc.get_open_orders_by_instrument = jest.fn(() => Promise.resolve(errorResponse));
        mc.getPosition = jest.fn(() => Promise.resolve(errorResponse));
        dbit.position = {leverage: 1, size: 30, floating_profit_loss: 5};

        await expect(dbit.closeOpenPosition(INSTRUMENT)).resolves.toBe(false);
        await expect(dbit.cancelByLabel(UID + '|stop')).resolves.toBe(false);
        await expect(dbit.getOpenOrders(INSTRUMENT)).resolves.toBeNull();
        await dbit.getInitialPosition(INSTRUMENT);
        expect(dbit.getPosition().size).toBeNull();
    });

    test('a position read that throws marks the position unknown', async () => {
        mc.getPosition = jest.fn(() => Promise.reject(new Error('socket closed')));
        dbit.position = {leverage: 1, size: 0, floating_profit_loss: 0};

        await dbit.getInitialPosition(INSTRUMENT);

        expect(dbit.getPosition().size).toBeNull();
    });

    test('getOpenStopOrders reports a failed request as null', async () => {
        mc.get_open_orders_by_instrument = jest.fn(() => Promise.reject(new Error('socket closed')));
        await expect(dbit.getOpenStopOrders(INSTRUMENT)).resolves.toBeNull();
    });

    test('the position is unknown until the exchange reports it', () => {
        const fresh = new Deribit(mc, false);
        expect(fresh.getPosition().size).toBeNull();
    });

    test('the reduceOnly argument forces reduce_only', async () => {
        await dbit.placeOrder(INSTRUMENT, 'buy_limit', 30, 10000, 'tradingapp', true);

        expect(mc.buy.mock.calls[0][0]).toHaveProperty('reduce_only', true);
    });
});
