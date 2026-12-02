/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Bracket safety (issue #47): entry first, reduce_only stop and target only after the entry fills,
// one bracket per instrument, OCO, and no lost queue entries on a failed placement.

// chalk is ESM-only and crashes Jest when src/utils.js or src/deribit.js load it (issue #46).
// These tests never print, so a stub is enough.
jest.mock('chalk', () => {
    const passthrough = (s) => s;
    const stub = {rgb: () => passthrough, red: {bold: passthrough}};
    stub.default = stub;
    return stub;
});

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
    const tl = new TradingLogic(connector, false);
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    tl.bracketReleaseGraceMs = 0;
    // Sizing is owned by another task: pin it so these tests only cover order flow
    jest.spyOn(tl, 'getTradeSize').mockReturnValue(30);
    jest.spyOn(tl, 'getRiskMultiplier').mockReturnValue(1);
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
            instrument: INSTRUMENT, orderType: 'buy_limit', amount: 30, price: 10000, label: UID + '|entry', reduceOnly: false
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
        c.getCurrentPriceStored.mockReturnValue(10000);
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
            expect.objectContaining({orderType: 'sell_stop_market', price: 9900, amount: 30, label: UID + '|stop', reduceOnly: true}),
            expect.objectContaining({orderType: 'sell_limit', price: 10300, amount: 30, label: UID + '|target', reduceOnly: true})
        ]));
        expect(tl.activeBracket.state).toBe('armed');
    });

    test('a sell entry gets buy-side legs', async () => {
        const c = makeConnector();
        const tl = makeLogic(c);
        const SELL_UID = 'S:10100|E:10000|T:9700|1700000000|1700000100';
        await tl.placeBracketOrder(SELL_UID, tl.createCompleteBracketOrder(tl.getBracketOrderBlank().SELL, 10100, 10000, 9700,
            {freshness: 2, strength: 2, time: 2, profitZone: 2}));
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
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|target');
        expect(tl.activeBracket).toBeNull();
    });

    test('a filled stop cancels the target', async () => {
        const {c, tl} = await armedBracket();

        fillLeg(c, 'stop');
        // A single order object (not an array) is accepted too
        await tl.handleOrderUpdates(legFilledUpdate('stop'));

        expect(c.cancelByLabel).toHaveBeenCalledWith(UID + '|target');
        expect(c.cancelByLabel).not.toHaveBeenCalledWith(UID + '|stop');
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

describe('Deribit.placeOrder reduce_only', () => {
    let mc, dbit;

    beforeEach(async () => {
        mc = new Connection();
        mc.buy = jest.fn(() => Promise.resolve({result: {}}));
        mc.sell = jest.fn(() => Promise.resolve({result: {}}));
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

    test('the reduceOnly argument forces reduce_only', async () => {
        await dbit.placeOrder(INSTRUMENT, 'buy_limit', 30, 10000, 'tradingapp', true);

        expect(mc.buy.mock.calls[0][0]).toHaveProperty('reduce_only', true);
    });
});
