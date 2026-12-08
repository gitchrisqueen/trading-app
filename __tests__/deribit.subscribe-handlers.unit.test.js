/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #305: subscribeOrderUpdates, subscribePortfolioUpdates, subscribeTicker and subscribeBars registered their
// handler only after a subscribe that worked. The client keeps a failed channel in its list and subscribes it again
// after a reconnect, so its messages could arrive with no handler to receive them. A JSON-RPC error that the client
// resolves, instead of rejecting, was not counted as a failure. subscribeTicker used the stored price as its
// "already subscribed" guard, so a failed first subscribe was not retried once a price was known.
// Each method now registers one handler per channel whatever the subscribe result, as #289 did for positions.
//
// These tests drive a real Deribit connector on a faked client (`_deribitApi`): no network.

const EventEmitter = require('events');
const Deribit = require('../src/deribit');

const INSTRUMENT = 'BTC-PERPETUAL';
const TIMEFRAME = '15';

/** A subscribe that fails as `mode` says, or works. */
function reply(mode, channel) {
    if (mode === 'reject') {
        return Promise.reject(new Error('Not connected.'));
    }
    if (mode === 'error') {
        // The client resolves JSON-RPC errors instead of rejecting them
        return Promise.resolve({error: {code: 11050, message: 'bad_request'}});
    }
    return Promise.resolve({result: [channel]});
}

/**
 * A faked client whose `on` is an EventEmitter, so duplicate handlers are counted like the client counts them.
 * `modes` lists the result of each subscribe in turn ('reject', 'error' or 'ok'); after the list, subscribes work.
 */
function makeApi(modes = []) {
    const emitter = new EventEmitter();
    let calls = 0;
    const api = {
        WSdomain: 'test.deribit.com',
        authenticated: true,
        subscribe: jest.fn((scope, channel) => reply(modes[calls++], channel)),
        on: jest.fn((channel, cb) => emitter.on(channel, cb)),
        listeners: (channel) => emitter.listeners(channel),
        // Delivers one channel message to every registered handler and waits for each
        deliver: (channel, data) => Promise.all(emitter.listeners(channel).map((cb) => cb(data)))
    };
    return api;
}

// Each case: the channel, how to subscribe, a message for the channel, and what the connector saw of it
const METHODS = [
    {
        name: 'subscribeOrderUpdates',
        channel: `user.orders.${INSTRUMENT}.100ms`,
        subscribe: (dbit, seen) => dbit.subscribeOrderUpdates(INSTRUMENT, (data) => seen.push(data)),
        message: [{order_id: 'A1', order_state: 'filled'}],
        received: (dbit, seen) => seen
    },
    {
        name: 'subscribePortfolioUpdates',
        channel: 'user.portfolio.btc',
        subscribe: (dbit) => dbit.subscribePortfolioUpdates(),
        message: {equity: 2.5, currency: 'BTC'},
        received: (dbit) => [dbit.portfolio]
    },
    {
        name: 'subscribeTicker',
        channel: `ticker.${INSTRUMENT}.100ms`,
        subscribe: (dbit) => dbit.subscribeTicker(INSTRUMENT),
        message: {mark_price: 91000},
        received: (dbit) => dbit.currentPriceMap.has(INSTRUMENT) ?
            [{mark_price: dbit.getCurrentPriceStored(INSTRUMENT)}] : []
    },
    {
        name: 'subscribeBars',
        channel: `chart.trades.${INSTRUMENT}.${TIMEFRAME}`,
        subscribe: (dbit, seen) => dbit.subscribeBars(INSTRUMENT, TIMEFRAME, (data) => seen.push(data)),
        message: {tick: 1700000000000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 3},
        received: (dbit, seen) => seen
    }
];

afterEach(() => {
    jest.restoreAllMocks();
});

describe.each(METHODS)('$name registers its handler whatever the subscribe result (issue #305)', (m) => {
    test.each([
        ['rejects', 'reject', /Not connected\./],
        ['resolves with a JSON-RPC error', 'error', /bad_request/]
    ])('the first subscribe %s: one log line names the channel, and a later message is still handled',
        async (label, mode, reason) => {
            const api = makeApi([mode]);
            const dbit = new Deribit(api, false);
            const logSpy = jest.spyOn(dbit, 'log');
            const seen = [];
            await m.subscribe(dbit, seen);

            const failures = logSpy.mock.calls.filter(([message]) => message.includes(m.channel));
            expect(failures).toHaveLength(1);
            expect(failures[0][0]).toMatch(/^Could Not Subscribe/);
            expect(String(failures[0][1] && failures[0][1].message)).toMatch(reason);

            // The client subscribes the channel again after a reconnect and its messages arrive
            expect(api.listeners(m.channel)).toHaveLength(1);
            await api.deliver(m.channel, m.message);
            expect(m.received(dbit, seen)).toEqual([m.message]);
        });

    test.each([['rejects', 'reject'], ['resolves with a JSON-RPC error', 'error']])(
        'a subscribe that %s, then one that works, leaves one handler', async (label, mode) => {
            const api = makeApi([mode]);
            const dbit = new Deribit(api, false);
            const seen = [];
            await m.subscribe(dbit, seen);
            await m.subscribe(dbit, seen);

            expect(api.subscribe).toHaveBeenCalledTimes(2);
            expect(api.listeners(m.channel)).toHaveLength(1);
            await api.deliver(m.channel, m.message);
            expect(m.received(dbit, seen)).toEqual([m.message]);
        });

    test('two calls leave one handler, and a subscribe that works logs that it did', async () => {
        const api = makeApi();
        const dbit = new Deribit(api, false);
        const logSpy = jest.spyOn(dbit, 'log');
        const seen = [];
        await m.subscribe(dbit, seen);
        await m.subscribe(dbit, seen);

        expect(logSpy).toHaveBeenCalledWith(`Subscribed To Channel: ${m.channel}`);
        expect(api.listeners(m.channel)).toHaveLength(1);
        await api.deliver(m.channel, m.message);
        expect(m.received(dbit, seen)).toEqual([m.message]);
    });
});

describe('a repeated order or bar subscribe hands messages to the newest callback (issue #305)', () => {
    test.each([
        ['subscribeOrderUpdates', `user.orders.${INSTRUMENT}.100ms`,
            (dbit, cb) => dbit.subscribeOrderUpdates(INSTRUMENT, cb)],
        ['subscribeBars', `chart.trades.${INSTRUMENT}.${TIMEFRAME}`,
            (dbit, cb) => dbit.subscribeBars(INSTRUMENT, TIMEFRAME, cb)]
    ])('%s', async (name, channel, subscribe) => {
        const api = makeApi(['reject']);
        const dbit = new Deribit(api, false);
        const first = jest.fn();
        const second = jest.fn();
        await subscribe(dbit, first);
        await subscribe(dbit, second);

        await api.deliver(channel, {n: 1});
        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledWith({n: 1});
    });
});

describe('what counts as a failed subscribe (issue #305)', () => {
    // Issue #331 moved this: an empty reply was counted as working. It is now a failure, like any reply whose
    // result does not list the channel.
    test('a resolved error without a message is logged as the whole error; an empty reply is a failure',
        async () => {
            const api = makeApi();
            const channel = `user.orders.${INSTRUMENT}.100ms`;
            api.subscribe = jest.fn()
                .mockResolvedValueOnce({error: {code: 10028}})
                .mockResolvedValueOnce(undefined)
                .mockResolvedValueOnce({result: [channel]});
            const dbit = new Deribit(api, false);
            const logSpy = jest.spyOn(dbit, 'log');
            await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
            await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});

            expect(logSpy.mock.calls[0][0]).toBe(`Could Not Subscribe to Channel: ${channel}`);
            expect(logSpy.mock.calls[0][1].message).toBe('{"code":10028}');
            expect(logSpy).toHaveBeenLastCalledWith(`Could Not Subscribe to Channel: ${channel}`, expect.any(Error));
            expect(logSpy.mock.calls[1][1].message).toBe('the subscribe reply does not list the channel');
            await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
            expect(logSpy).toHaveBeenLastCalledWith(`Subscribed To Channel: ${channel}`);
        });
});

describe('subscribeTicker retries a failed subscribe even when a price is stored (issue #305)', () => {
    const channel = `ticker.${INSTRUMENT}.100ms`;

    test.each([['rejects', 'reject'], ['resolves with a JSON-RPC error', 'error']])(
        'the first subscribe %s and a price arrives another way: the next call subscribes again',
        async (label, mode) => {
            const api = makeApi([mode]);
            const dbit = new Deribit(api, false);
            await dbit.subscribeTicker(INSTRUMENT);
            // A price read over REST (getCurrentPriceLive) fills the same map the old guard read
            dbit.setCurrentPriceStored(INSTRUMENT, 90000);
            await dbit.subscribeTicker(INSTRUMENT);

            expect(api.subscribe).toHaveBeenCalledTimes(2);
            expect(api.listeners(channel)).toHaveLength(1);
        });

    test('after a subscribe that works, a later call does not subscribe again', async () => {
        const api = makeApi();
        const dbit = new Deribit(api, false);
        const logSpy = jest.spyOn(dbit, 'log');
        await dbit.subscribeTicker(INSTRUMENT);
        await dbit.subscribeTicker(INSTRUMENT);

        expect(api.subscribe).toHaveBeenCalledTimes(1);
        expect(logSpy).toHaveBeenCalledWith(`Already Subscribed to ${channel}`);
    });

    test('a ticker message without a mark price stores nothing', async () => {
        const api = makeApi();
        const dbit = new Deribit(api, false);
        await dbit.subscribeTicker(INSTRUMENT);
        await api.deliver(channel, {best_bid_price: 1});

        expect(dbit.currentPriceMap.has(INSTRUMENT)).toBe(false);
    });
});
