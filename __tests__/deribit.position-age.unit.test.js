/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #169: the position Deribit.getPosition() returns is a cache, filled by a REST read and by the
// `user.changes.<instrument>.100ms` subscription. A failed subscribe or a lost update left it stale for good, and the
// TradeManager trusted a stale number on every poll. The connector now records when the cache was last written and
// re-reads it when it is older than the engine's `maxPositionAgeMs`; a failed subscribe prints one alert line.
//
// These tests drive a real TradingLogic and a real Deribit connector on a faked client (`_deribitApi`): no network.

const EventEmitter = require('events');
const Deribit = require('../src/deribit');
const TradingLogic = require('../src/tradinglogic');
const TradeManager = require('../src/engine/trademanager');

const INSTRUMENT = 'BTC-PERPETUAL';
const LTF = '15';
const CHANNEL = 'user.changes.' + INSTRUMENT + '.100ms';
const T0 = 1764000000000;

let now;
let errorSpy;

beforeEach(() => {
    now = T0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
    jest.restoreAllMocks();
});

/** A faked client: `server.size` is the exchange's position; `handlers` holds the registered channel callbacks. */
function makeApi(options = {}) {
    const api = {
        WSdomain: 'test.deribit.com',
        authenticated: true,
        server: {size: options.size || 0},
        handlers: new Map(),
        readFails: false,
        getPosition: jest.fn(() => api.readFails ? Promise.reject(new Error('socket closed')) :
            Promise.resolve({result: {size: api.server.size, leverage: 1, floating_profit_loss: 0}})),
        subscribe: jest.fn((scope, channel) => {
            if (channel === CHANNEL && options.subscribe === 'reject') {
                return Promise.reject(new Error('Not connected.'));
            }
            if (channel === CHANNEL && options.subscribe === 'error') {
                // The client resolves JSON-RPC errors instead of rejecting them
                return Promise.resolve({error: {code: 11050, message: 'bad_request'}});
            }
            if (channel === CHANNEL && typeof options.subscribe === 'function') {
                return options.subscribe();
            }
            return Promise.resolve({result: [channel]});
        }),
        on: jest.fn((channel, cb) => api.handlers.set(channel, cb)),
        get_open_orders_by_instrument: jest.fn(() => Promise.resolve({result: []})),
        get_account_summary: jest.fn(() => Promise.resolve({result: {equity: 1, currency: 'BTC'}})),
        get_ticker: jest.fn(() => Promise.resolve({result: {mark_price: 10000}})),
        close_position: jest.fn(() => {
            api.server.size = 0;
            return Promise.resolve({result: {}});
        }),
        cancel_order_by_label: jest.fn(() => Promise.resolve({result: 0}))
    };
    return api;
}

async function makeEngine(api, params = {}) {
    const dbit = new Deribit(api, false);
    await dbit.loadChalk();
    const tl = new TradingLogic(dbit, false, {params: Object.assign({instrument: INSTRUMENT}, params)});
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
    await dbit.setupPositionSubscriptions(INSTRUMENT);
    return {dbit, tl};
}

/** One poll every `stepMs` of fake time, `count` times. */
async function polls(tl, count, stepMs) {
    for (let i = 0; i < count; i++) {
        now += stepMs;
        await tl.tradeManager.handleOpenOrders();
    }
}

function alertLines() {
    return errorSpy.mock.calls.map((call) => call[0] + '');
}

describe('a stale position cache is re-read by age (issue #169)', () => {
    test('(a) the subscribe rejects: one alert line, printed with debug off', async () => {
        const api = makeApi({subscribe: 'reject'});
        await makeEngine(api);

        const lines = alertLines().filter((m) => m.includes(CHANNEL));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/ALERT.*Not connected\./);
    });

    test('(a) subscribe rejects, the position opens on the exchange: within the age limit the engine reads it',
        async () => {
            const api = makeApi({subscribe: 'reject'});
            const {dbit, tl} = await makeEngine(api);
            expect(dbit.getPosition().size).toBe(0);

            api.server.size = 30;
            await polls(tl, 4, 10000);

            // The orphan position (no bracket owns it) was read and closed at market
            expect(api.close_position).toHaveBeenCalledWith(INSTRUMENT, 'market');
            expect(dbit.getPosition().size).toBe(0);
            expect(alertLines().some((m) => m.includes('Position 30 with no owning bracket'))).toBe(true);
        });

    test('(a) a subscribe the client resolves with an error counts as failed: one alert line', async () => {
        const api = makeApi({subscribe: 'error'});
        await makeEngine(api);

        expect(alertLines().filter((m) => m.includes(CHANNEL))).toHaveLength(1);
        // Issue #289: the handler is registered whatever the subscribe result, so a later re-subscribe is applied
        expect(api.on).toHaveBeenCalledWith(CHANNEL, expect.any(Function));
    });

    test.each([
        ['an error with no message', () => Promise.resolve({error: {code: 13009}}), '{"code":13009}'],
        ['a rejection with no reason', () => Promise.reject(undefined), 'undefined']
    ])('(a) a subscribe failure with %s still prints one alert line', async (name, subscribe, shown) => {
        await makeEngine(makeApi({subscribe: subscribe}));

        const lines = alertLines().filter((m) => m.includes(CHANNEL));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(shown);
    });

    test('a subscribe that works prints nothing', async () => {
        const api = makeApi();
        await makeEngine(api);

        expect(alertLines()).toHaveLength(0);
        expect(api.handlers.has(CHANNEL)).toBe(true);
    });

    test('(b) an update lost between two polls: re-read once the cache is older than the limit', async () => {
        const api = makeApi();
        const {dbit, tl} = await makeEngine(api);

        // The position opens on the exchange and its update never arrives
        api.server.size = 30;
        await polls(tl, 2, 10000);
        expect(api.getPosition).toHaveBeenCalledTimes(1);
        await polls(tl, 2, 10000);

        expect(api.getPosition.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(api.close_position).toHaveBeenCalledWith(INSTRUMENT, 'market');
        expect(dbit.getPosition().size).toBe(0);
    });

    test('a subscription message with a size counts as a write: no REST read while messages keep coming',
        async () => {
            const api = makeApi();
            const {dbit, tl} = await makeEngine(api);
            const onChange = api.handlers.get(CHANNEL);

            for (let i = 0; i < 6; i++) {
                now += 10000;
                await onChange({positions: [{size: 0, floating_profit_loss: 0}]});
                await tl.tradeManager.handleOpenOrders();
            }

            expect(api.getPosition).toHaveBeenCalledTimes(1);
            expect(dbit.getPosition().size).toBe(0);
        });

    test('a message without a size, or without positions, is not a write', async () => {
        const api = makeApi();
        const {dbit} = await makeEngine(api);
        const onChange = api.handlers.get(CHANNEL);

        now += 31000;
        await onChange({positions: [{leverage: 2}]});
        await onChange({trades: []});
        await dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);

        expect(api.getPosition).toHaveBeenCalledTimes(2);
    });
});

// Issue #289: the handler for the channel was registered only after a subscribe that worked. The client keeps a failed
// channel in its list and subscribes it again after a reconnect, so its messages could arrive with no handler to
// apply them. The handler is now registered once per channel, whatever the subscribe result.
describe('the position handler is registered once per channel (issue #289)', () => {
    /** makeApi with an EventEmitter in place of `on`, so duplicate handlers are counted like the client counts them. */
    function emitterApi(options) {
        const api = makeApi(options);
        const emitter = new EventEmitter();
        api.on = jest.fn((channel, cb) => emitter.on(channel, cb));
        api.listeners = () => emitter.listeners(CHANNEL);
        // Delivers one channel message to every registered handler and waits for each
        api.deliver = (data) => Promise.all(api.listeners().map((cb) => cb(data)));
        return api;
    }

    /** A subscribe that fails first (`Not connected.`), then works. */
    function failsOnce() {
        let calls = 0;
        return () => (++calls === 1) ? Promise.reject(new Error('Not connected.')) :
            Promise.resolve({result: [CHANNEL]});
    }

    test('the first subscribe rejects: a later message on the channel still updates the position', async () => {
        const api = emitterApi({subscribe: 'reject'});
        const dbit = new Deribit(api, false);
        await dbit.subscribePositionChanges(INSTRUMENT);

        // The client subscribes the channel again after a reconnect and its messages arrive
        await api.deliver({positions: [{size: 30, floating_profit_loss: 2}]});

        expect(api.listeners()).toHaveLength(1);
        expect(dbit.getPosition()).toMatchObject({size: 30, floating_profit_loss: 2});
    });

    test('a failed subscribe followed by one that works leaves one handler', async () => {
        const api = emitterApi({subscribe: failsOnce()});
        const dbit = new Deribit(api, false);
        await dbit.subscribePositionChanges(INSTRUMENT);
        await dbit.subscribePositionChanges(INSTRUMENT);

        expect(api.subscribe).toHaveBeenCalledTimes(2);
        expect(api.listeners()).toHaveLength(1);
        await api.deliver({positions: [{size: 30, floating_profit_loss: 0}]});
        expect(dbit._positionMessages).toBe(1);
    });

    test('two subscribes that work do not handle a message twice', async () => {
        const api = emitterApi();
        const dbit = new Deribit(api, false);
        await dbit.subscribePositionChanges(INSTRUMENT);
        await dbit.subscribePositionChanges(INSTRUMENT);

        expect(api.listeners()).toHaveLength(1);
        await api.deliver({positions: [{size: 30, floating_profit_loss: 0}]});
        expect(dbit._positionMessages).toBe(1);
        expect(dbit.getPosition().size).toBe(30);
    });

    test.each([
        ['rejects', 'reject', /ALERT.*Not connected\./],
        ['resolves with a JSON-RPC error', 'error', /ALERT.*bad_request/]
    ])('a subscribe that %s still prints the alert line, and the handler is registered', async (name, mode, alert) => {
        const api = emitterApi({subscribe: mode});
        const dbit = new Deribit(api, false);
        const logSpy = jest.spyOn(dbit, 'log');
        await dbit.subscribePositionChanges(INSTRUMENT);

        const lines = alertLines().filter((m) => m.includes(CHANNEL));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(alert);
        expect(logSpy).not.toHaveBeenCalledWith(`Subscribed To Channel: ${CHANNEL}`);
        expect(api.listeners()).toHaveLength(1);
        await api.deliver({positions: [{size: 0, floating_profit_loss: 0}]});
        expect(dbit.getPosition().size).toBe(0);
    });

    test('the handler keeps its behaviour: leverage is applied, and an empty positions list reads the position',
        async () => {
            const api = emitterApi({size: 20});
            const dbit = new Deribit(api, false);
            await dbit.subscribePositionChanges(INSTRUMENT);

            await api.deliver({positions: [{leverage: 5}]});
            expect(dbit.getPosition().leverage).toBe(5);
            expect(api.getPosition).not.toHaveBeenCalled();

            await api.deliver({positions: []});
            expect(api.getPosition).toHaveBeenCalledWith(INSTRUMENT);
            expect(dbit.getPosition().size).toBe(20);
        });
});

describe('Deribit.refreshPositionIfOlderThan', () => {
    test('re-reads only when the cache is older than the limit', async () => {
        const api = makeApi({size: 10});
        const dbit = new Deribit(api, false);
        await dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);
        expect(api.getPosition).toHaveBeenCalledTimes(1);

        now += 30000;
        await dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);
        expect(api.getPosition).toHaveBeenCalledTimes(1);

        now += 1;
        api.server.size = 20;
        await dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);
        expect(api.getPosition).toHaveBeenCalledTimes(2);
        expect(dbit.getPosition().size).toBe(20);
    });

    test('a failed re-read leaves the size unknown, never the old number, and a call 1 s later tries again',
        async () => {
            const api = makeApi({size: 10});
            const dbit = new Deribit(api, false);
            await dbit.getInitialPosition(INSTRUMENT);
            expect(dbit.getPosition().size).toBe(10);

            now += 31000;
            api.readFails = true;
            await expect(dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000)).resolves.toBeUndefined();
            expect(dbit.getPosition().size).toBeNull();

            // The next read waits 1 s after the failure
            now += 999;
            api.readFails = false;
            await dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);
            expect(dbit.getPosition().size).toBeNull();
            now += 1;
            await dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);
            expect(dbit.getPosition().size).toBe(10);
        });

    test('a read that the client resolves with an error leaves the size unknown', async () => {
        const api = makeApi({size: 10});
        const dbit = new Deribit(api, false);
        await dbit.getInitialPosition(INSTRUMENT);
        now += 31000;
        api.getPosition.mockImplementationOnce(() => Promise.resolve({error: {message: 'too_many_requests'}}));

        await dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);

        expect(dbit.getPosition().size).toBeNull();
    });
});

describe('Deribit position reads: one at a time, messages win, back off after failures', () => {
    function deferred() {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        return {promise, resolve, reject};
    }

    async function subscribed(api) {
        const dbit = new Deribit(api, false);
        await dbit.subscribePositionChanges(INSTRUMENT);
        return {dbit, onChange: api.handlers.get(CHANNEL)};
    }

    test('two calls while a read is in flight send one request', async () => {
        const api = makeApi({size: 10});
        const dbit = new Deribit(api, false);
        const pending = deferred();
        api.getPosition.mockImplementationOnce(() => pending.promise);

        const first = dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);
        const second = dbit.refreshPositionIfOlderThan(INSTRUMENT, 30000);
        pending.resolve({result: {size: 10, leverage: 1, floating_profit_loss: 0}});
        await Promise.all([first, second]);

        expect(api.getPosition).toHaveBeenCalledTimes(1);
        expect(dbit.getPosition().size).toBe(10);
    });

    test.each([
        ['answer', (p) => p.resolve({result: {size: 0, leverage: 1, floating_profit_loss: 0}})],
        ['failure', (p) => p.reject(new Error('socket closed'))]
    ])('a message that arrives while a read is in flight is kept over the read\'s %s', async (name, settle) => {
        const api = makeApi();
        const {dbit, onChange} = await subscribed(api);
        const pending = deferred();
        api.getPosition.mockImplementationOnce(() => pending.promise);

        const read = dbit.getInitialPosition(INSTRUMENT);
        await onChange({positions: [{size: 30, floating_profit_loss: 0}]});
        settle(pending);
        await read;

        expect(dbit.getPosition().size).toBe(30);
    });

    test('after failed reads it waits 1 s, then 2 s, capped at the limit; a success resets the wait', async () => {
        const api = makeApi({size: 10});
        const dbit = new Deribit(api, false);
        api.readFails = true;
        const calls = () => api.getPosition.mock.calls.length;
        const pollFor = async (ms, stepMs) => {
            for (let t = 0; t < ms; t += stepMs) {
                await dbit.refreshPositionIfOlderThan(INSTRUMENT, 3000);
                now += stepMs;
            }
        };

        await pollFor(1000, 100);
        expect(calls()).toBe(1);
        expect(dbit.getPosition().size).toBeNull();
        await pollFor(2000, 100);
        expect(calls()).toBe(2);
        // The third wait would be 4 s; the limit (3 s) caps it
        await pollFor(3000, 100);
        expect(calls()).toBe(3);
        await pollFor(3000, 100);
        expect(calls()).toBe(4);

        api.readFails = false;
        await pollFor(3000, 100);
        expect(calls()).toBe(5);
        expect(dbit.getPosition().size).toBe(10);
        // After the success, read again only once the cache is older than the limit (3 s after that read)
        await dbit.refreshPositionIfOlderThan(INSTRUMENT, 3000);
        expect(calls()).toBe(5);
        now += 1;
        await dbit.refreshPositionIfOlderThan(INSTRUMENT, 3000);
        expect(calls()).toBe(6);
    });
});

describe('TradeManager: the age refresh in the poll', () => {
    function makeConnector(withRefresh) {
        const c = {
            position: {size: 0, leverage: 1, floating_profit_loss: 0},
            getOrderTypes: jest.fn(() => ({buylimit: 'buy_limit', buystopmarket: 'buy_stop_market',
                selllimit: 'sell_limit', sellstopmarket: 'sell_stop_market'})),
            placeOrder: jest.fn(() => Promise.resolve()),
            cancelByLabel: jest.fn(() => Promise.resolve(true)),
            getOpenOrders: jest.fn(() => Promise.resolve({result: []})),
            getPosition: jest.fn(() => c.position),
            closeOpenPosition: jest.fn(() => Promise.resolve(true)),
            editStopOrder: jest.fn(() => Promise.resolve(true)),
            getCurrentPriceStored: jest.fn(() => 10000),
            isLoggedIn: jest.fn(() => true),
            getAccountTotalBTC: jest.fn(() => 1),
            getInitialPosition: jest.fn(() => Promise.resolve())
        };
        if (withRefresh) {
            c.refreshPositionIfOlderThan = jest.fn(() => Promise.resolve());
        }
        return c;
    }

    function makeLogic(c, params = {}) {
        const tl = new TradingLogic(c, false, {params: Object.assign({instrument: INSTRUMENT}, params)});
        tl.LTF = LTF;
        tl.insturmentTimeframeMap = new Map([[LTF, INSTRUMENT]]);
        return tl;
    }

    test('each poll asks the broker with the default limit, 30 s', async () => {
        const c = makeConnector(true);
        const tl = makeLogic(c);

        await tl.tradeManager.handleOpenOrders();
        await tl.tradeManager.handleOpenOrders();

        expect(TradeManager.DEFAULT_MAX_POSITION_AGE_MS).toBe(30000);
        expect(c.refreshPositionIfOlderThan).toHaveBeenCalledTimes(2);
        expect(c.refreshPositionIfOlderThan).toHaveBeenCalledWith(INSTRUMENT, 30000);
        expect(c.getInitialPosition).not.toHaveBeenCalled();
    });

    test('maxPositionAgeMs sets the limit', async () => {
        const c = makeConnector(true);
        const tl = makeLogic(c, {maxPositionAgeMs: 5000});

        await tl.tradeManager.handleOpenOrders();

        expect(c.refreshPositionIfOlderThan).toHaveBeenCalledWith(INSTRUMENT, 5000);
    });

    test('an unknown size is left to the broker\'s refresh: the poll does not also read it directly', async () => {
        const c = makeConnector(true);
        const tl = makeLogic(c);
        c.position.size = null;

        await tl.tradeManager.handleOpenOrders();

        expect(c.refreshPositionIfOlderThan).toHaveBeenCalledTimes(1);
        expect(c.getInitialPosition).not.toHaveBeenCalled();
    });

    test('a broker without the method still reads an unknown size directly, as before', async () => {
        const c = makeConnector(false);
        const tl = makeLogic(c);
        c.position.size = null;

        await tl.tradeManager.handleOpenOrders();

        expect(c.getInitialPosition).toHaveBeenCalledTimes(1);
    });

    test('a broker without the method is not asked, and the poll is unchanged', async () => {
        const c = makeConnector(false);
        const tl = makeLogic(c);

        await expect(tl.tradeManager.handleOpenOrders()).resolves.toBeUndefined();

        expect(c.getInitialPosition).not.toHaveBeenCalled();
        expect(c.getOpenOrders).toHaveBeenCalledTimes(1);
    });

    test('a refresh that throws is logged and the poll carries on', async () => {
        const c = makeConnector(true);
        c.refreshPositionIfOlderThan.mockImplementation(() => Promise.reject(new Error('boom')));
        const tl = makeLogic(c);
        const reconcile = jest.spyOn(tl.tradeManager, 'reconcileActiveBracket');

        await expect(tl.tradeManager.handleOpenOrders()).resolves.toBeUndefined();

        expect(reconcile).toHaveBeenCalledTimes(1);
    });

    test.each([0, 999, 3600001, NaN, Infinity, '30000', null])('maxPositionAgeMs %p is refused at construction',
        (value) => {
            const c = makeConnector(true);
            expect(() => makeLogic(c, {maxPositionAgeMs: value})).toThrow(/maxPositionAgeMs/);
        });

    test.each([1000, 3600000])('maxPositionAgeMs %p is accepted', (value) => {
        expect(() => makeLogic(makeConnector(true), {maxPositionAgeMs: value})).not.toThrow();
    });

    test('a value changed out of range after construction is refused at init', async () => {
        const c = makeConnector(true);
        const tl = makeLogic(c);
        tl.params.maxPositionAgeMs = 0;

        await expect(tl.init()).rejects.toThrow(/maxPositionAgeMs/);
    });
});
