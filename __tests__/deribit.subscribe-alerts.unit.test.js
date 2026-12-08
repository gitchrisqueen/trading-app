/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #317: a failed subscribe through Deribit._subscribeChannel (orders, portfolio, ticker, bars) only called
// this.log, which prints only with debug on, so an unattended run gave no sign that the order-update channel was
// down. Positions already print an ALERT line (issue #169). Now every failed subscribe prints one ALERT line that
// names the channel and the reason, whatever the debug setting. trackAccountCurrency also registers its handler
// whatever the subscribe result, with one handler per channel.
//
// These tests drive a real Deribit connector on a faked client (`_deribitApi`): no network.

const EventEmitter = require('events');
const Deribit = require('../src/deribit');

const INSTRUMENT = 'BTC-PERPETUAL';
const ORDERS = `user.orders.${INSTRUMENT}.100ms`;

/** A faked client; `modes` lists the result of each subscribe in turn ('reject', 'error' or 'ok'), then it works. */
function makeApi(modes = []) {
    const emitter = new EventEmitter();
    let calls = 0;
    return {
        WSdomain: 'test.deribit.com',
        authenticated: true,
        subscribe: jest.fn((scope, channel) => {
            const mode = modes[calls++];
            if (mode === 'reject') {
                return Promise.reject(new Error('Not connected.'));
            }
            return Promise.resolve(mode === 'error' ? {error: {code: 11050, message: 'bad_request'}} :
                {result: [channel]});
        }),
        on: jest.fn((channel, cb) => emitter.on(channel, cb)),
        listeners: (channel) => emitter.listeners(channel),
        deliver: (channel, data) => Promise.all(emitter.listeners(channel).map((cb) => cb(data)))
    };
}

let errorSpy;
const alerts = () => errorSpy.mock.calls.map((c) => String(c[0])).filter((m) => m.includes('ALERT'));

beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
});

const METHODS = [
    ['subscribeOrderUpdates', ORDERS, (dbit) => dbit.subscribeOrderUpdates(INSTRUMENT, () => {})],
    ['subscribePortfolioUpdates', 'user.portfolio.btc', (dbit) => dbit.subscribePortfolioUpdates()],
    ['subscribeTicker', `ticker.${INSTRUMENT}.100ms`, (dbit) => dbit.subscribeTicker(INSTRUMENT)],
    ['subscribeBars', `chart.trades.${INSTRUMENT}.15`, (dbit) => dbit.subscribeBars(INSTRUMENT, '15', () => {})]
];

describe('a failed subscribe always prints one ALERT line, with debug off (issue #317)', () => {
    test.each(METHODS)('%s', async (name, channel, subscribe) => {
        const dbit = new Deribit(makeApi(['reject']), false);
        await subscribe(dbit);

        expect(alerts()).toHaveLength(1);
        expect(alerts()[0]).toMatch(/^\[Deribit\.js\] ALERT \| Could not subscribe to /);
        expect(alerts()[0]).toContain(`${channel}: Not connected.`);
    });

    test.each([
        ['rejects', 'reject', /Not connected\./],
        ['resolves with a JSON-RPC error', 'error', /bad_request/]
    ])('a subscribe that %s gives the reason', async (label, mode, reason) => {
        const dbit = new Deribit(makeApi([mode]), false);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});

        expect(alerts()).toHaveLength(1);
        expect(alerts()[0]).toMatch(reason);
    });

    test('a subscribe that works prints no ALERT line', async () => {
        const dbit = new Deribit(makeApi(), false);
        for (const [, , subscribe] of METHODS) {
            await subscribe(dbit);
        }
        expect(alerts()).toEqual([]);
    });

    test('one line per failed call, none for a call that works, and none per message', async () => {
        const api = makeApi(['reject', 'error', 'ok']);
        const dbit = new Deribit(api, false);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        expect(alerts()).toHaveLength(2);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        await api.deliver(ORDERS, [{order_id: 'A1'}]);
        await api.deliver(ORDERS, [{order_id: 'A2'}]);
        // Issue #331: the first message after the failures adds one recovery line, later messages none
        expect(alerts()).toHaveLength(3);
        expect(alerts()[2]).toMatch(/ALERT \| Recovered /);
    });
});

describe('what each ALERT line says will happen (issue #317)', () => {
    test('user.orders: fills and cancels reach the engine only by polling until the channel comes back', async () => {
        await new Deribit(makeApi(['reject']), false).subscribeOrderUpdates(INSTRUMENT, () => {});
        expect(alerts()[0]).toMatch(/fills and cancels reach the engine only by polling until the channel comes back/i);
    });

    test('the other channels do not claim that', async () => {
        for (const [name, , subscribe] of METHODS.slice(1)) {
            errorSpy.mockClear();
            await subscribe(new Deribit(makeApi(['reject']), false));
            expect(alerts()).toHaveLength(1);
            expect(alerts()[0]).not.toMatch(/fills and cancels/i);
        }
    });
});

describe('trackAccountCurrency registers its handler whatever the subscribe result (issue #317)', () => {
    const CHANNEL = 'user.portfolio.eth';
    const equity = (value) => ({currency: 'ETH', equity: value});

    /** An api whose account summary works and whose ETH portfolio subscribes follow `modes`. */
    function ethApi(modes) {
        const api = makeApi();
        let calls = 0;
        api.get_account_summary = jest.fn(() => Promise.resolve({result: equity(30)}));
        api.subscribe = jest.fn((scope, channel) => {
            const mode = modes[calls++];
            if (mode === 'reject') {
                return Promise.reject(new Error('subscribe refused'));
            }
            return Promise.resolve(mode === 'error' ? {error: {code: 11050, message: 'bad_request'}} :
                {result: [channel]});
        });
        return api;
    }

    test.each([['rejects', 'reject'], ['resolves with an error', 'error']])(
        'a first subscribe that %s: total NaN, ALERT line, a later message is handled', async (l, mode) => {
            const api = ethApi([mode]);
            const dbit = new Deribit(api, false);
            await dbit.trackAccountCurrency('ETH');

            expect(dbit.getAccountTotal('ETH')).toBeNaN();
            expect(errorSpy).toHaveBeenCalledTimes(1);
            // Issue #331: the same ALERT form as the other channels
            expect(errorSpy.mock.calls[0][0]).toMatch(/ALERT \| Could not subscribe to user\.portfolio\.eth: .*ETH/);
            expect(api.listeners(CHANNEL)).toHaveLength(1);

            await api.deliver(CHANNEL, equity(29));
            expect(dbit.getAccountTotal('ETH')).toBe(29);
        });

    test('a failed first subscribe then a call that works leaves one handler', async () => {
        const api = ethApi(['reject', 'ok']);
        const dbit = new Deribit(api, false);
        await dbit.trackAccountCurrency('ETH');
        await dbit.trackAccountCurrency('ETH');

        expect(api.listeners(CHANNEL)).toHaveLength(1);
        await api.deliver(CHANNEL, equity(28));
        expect(dbit.getAccountTotal('ETH')).toBe(28);
    });

    test('a failed currency is not age-refreshed until its channel delivers (fail closed)', async () => {
        const api = ethApi(['reject']);
        const dbit = new Deribit(api, false);
        await dbit.trackAccountCurrency('ETH');
        api.get_account_summary.mockClear();
        await dbit.refreshAccountIfOlderThan(0);
        expect(api.get_account_summary).not.toHaveBeenCalledWith('ETH', true);

        await api.deliver(CHANNEL, equity(29));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await dbit.refreshAccountIfOlderThan(1);
        expect(api.get_account_summary).toHaveBeenCalledWith('ETH', true);
    });

    test('a subscribe that works still tracks the currency and registers one handler', async () => {
        const api = ethApi([]);
        const dbit = new Deribit(api, false);
        await dbit.trackAccountCurrency('ETH');

        expect(api.listeners(CHANNEL)).toHaveLength(1);
        expect(dbit._trackedCurrencies.has('ETH')).toBe(true);
        expect(errorSpy).not.toHaveBeenCalled();
    });
});
