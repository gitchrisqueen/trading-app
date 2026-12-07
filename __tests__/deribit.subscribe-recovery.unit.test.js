/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #331, the residuals of #317, in the issue's order:
// 1. every account-currency failure prints the same `ALERT |` line as the other channels, never `ERROR`;
// 2. one rule for a subscribe reply on every channel: it works only when its `result` lists the channel, so an empty
//    or partial reply is a failure with an ALERT line (on `user.orders` too), not a silent success;
// 3. the first message on a channel whose subscribe failed prints exactly one ALERT recovery line;
// 4. a currency that fails a re-subscribe leaves `_trackedCurrencies`, so the age refresh does not re-read it.
//
// These tests drive a real Deribit connector on a faked client (`_deribitApi`): no network, no key.

const EventEmitter = require('events');
const Deribit = require('../src/deribit');

const INSTRUMENT = 'BTC-PERPETUAL';
const ORDERS = `user.orders.${INSTRUMENT}.100ms`;
const POSITION = `user.changes.${INSTRUMENT}.100ms`;
const ETH = 'user.portfolio.eth';

/**
 * A faked client. `modes` lists the result of each subscribe in turn: 'reject', 'error', 'empty' (no reply),
 * 'emptyList' (`result: []`), 'other' (lists another channel) or 'ok'; after the list, subscribes work.
 */
function makeApi(modes = []) {
    const emitter = new EventEmitter();
    let calls = 0;
    const replies = {
        error: () => ({error: {code: 11050, message: 'bad_request'}}),
        empty: () => undefined,
        emptyList: () => ({result: []}),
        other: () => ({result: ['user.orders.ETH-PERPETUAL.100ms']}),
        ok: (channel) => ({result: [channel]})
    };
    return {
        WSdomain: 'test.deribit.com',
        authenticated: true,
        get_account_summary: jest.fn((currency) => Promise.resolve({result: {currency, equity: 30}})),
        getPosition: jest.fn(() => Promise.resolve({result: {size: 0, leverage: 1, floating_profit_loss: 0}})),
        subscribe: jest.fn((scope, channel) => {
            const mode = modes[calls++] || 'ok';
            return mode === 'reject' ? Promise.reject(new Error('Not connected.')) :
                Promise.resolve(replies[mode](channel));
        }),
        on: jest.fn((channel, cb) => emitter.on(channel, cb)),
        listeners: (channel) => emitter.listeners(channel),
        deliver: (channel, data) => Promise.all(emitter.listeners(channel).map((cb) => cb(data)))
    };
}

let errorSpy;
const lines = () => errorSpy.mock.calls.map((c) => String(c[0]));
const alerts = () => lines().filter((m) => m.includes('ALERT'));
const recoveries = () => alerts().filter((m) => m.includes('Recovered'));

beforeEach(() => {
    errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
    jest.restoreAllMocks();
});

describe('1. account-currency failures print the ALERT form (issue #331)', () => {
    test('a failed subscribe prints the same ALERT line as the other channels, and no ERROR line', async () => {
        const dbit = new Deribit(makeApi(['reject']), false);
        await dbit.trackAccountCurrency('ETH');

        expect(lines()).toHaveLength(1);
        expect(lines()[0]).toMatch(/^\[Deribit\.js\] ALERT \| Could not subscribe to user\.portfolio\.eth: /);
        expect(lines()[0]).toContain('Not connected.');
        expect(lines()[0]).toMatch(/ETH account total is unknown/);
        expect(lines()[0]).not.toMatch(/ERROR/);
    });

    test.each([
        ['rejects', () => Promise.reject(new Error('timeout')), /timeout/],
        ['has no finite equity', () => Promise.resolve({result: {currency: 'ETH'}}), /"currency":"ETH"/],
        ['resolves with an error', () => Promise.resolve({error: {message: 'not_found'}}), /not_found/]
    ])('an account summary that %s prints one ALERT line', async (label, summary, reason) => {
        const api = makeApi();
        api.get_account_summary = jest.fn(summary);
        const dbit = new Deribit(api, false);
        await dbit.trackAccountCurrency('ETH');

        expect(lines()).toHaveLength(1);
        expect(lines()[0]).toMatch(/^\[Deribit\.js\] ALERT \| Could not get ETH account summary: /);
        expect(lines()[0]).toMatch(reason);
        expect(dbit.getAccountTotal('ETH')).toBeNaN();
    });

    test('the BTC portfolio line still says the total is re-read; a non-BTC one says it is not', async () => {
        await new Deribit(makeApi(['reject']), false).subscribePortfolioUpdates();
        await new Deribit(makeApi(['reject']), false).trackAccountCurrency('ETH');

        expect(alerts()[0]).toMatch(/re-read when older than the age limit/);
        expect(alerts()[1]).toMatch(/not re-read until the channel delivers/);
    });
});

describe('2. one rule for a reply that omits the channel (issue #331)', () => {
    const CASES = [['no reply', 'empty'], ['an empty list', 'emptyList'], ['a list without the channel', 'other']];
    const PATHS = [
        ['subscribeOrderUpdates', ORDERS, (dbit) => dbit.subscribeOrderUpdates(INSTRUMENT, () => {})],
        ['subscribePositionChanges', POSITION, (dbit) => dbit.subscribePositionChanges(INSTRUMENT)],
        ['trackAccountCurrency', ETH, (dbit) => dbit.trackAccountCurrency('ETH')]
    ];

    describe.each(PATHS)('%s', (name, channel, subscribe) => {
        test.each(CASES)('%s is a failure with one ALERT line naming the channel', async (label, mode) => {
            const dbit = new Deribit(makeApi([mode]), false);
            await subscribe(dbit);

            expect(alerts()).toHaveLength(1);
            expect(alerts()[0]).toContain(`ALERT | Could not subscribe to ${channel}: the subscribe reply does not ` +
                'list the channel');
        });
    });

    test('user.orders: an empty reply is not recorded as subscribed and returns false', async () => {
        const dbit = new Deribit(makeApi(['emptyList']), false);
        await expect(dbit._subscribeChannel(ORDERS, () => {})).resolves.toBe(false);
        expect(dbit._subscribedChannels.has(ORDERS)).toBe(false);
        expect(alerts()[0]).toMatch(/fills and cancels reach the engine only by polling/i);
    });

    test('a ticker whose reply omits the channel is subscribed again on the next call', async () => {
        const api = makeApi(['emptyList']);
        const dbit = new Deribit(api, false);
        await dbit.subscribeTicker(INSTRUMENT);
        await dbit.subscribeTicker(INSTRUMENT);
        await dbit.subscribeTicker(INSTRUMENT);
        expect(api.subscribe).toHaveBeenCalledTimes(2);
    });

    test('trackAccountCurrency: a reply that omits the channel leaves the currency NaN and untracked', async () => {
        const dbit = new Deribit(makeApi(['empty']), false);
        await dbit.trackAccountCurrency('ETH');
        expect(dbit.getAccountTotal('ETH')).toBeNaN();
        expect(dbit._trackedCurrencies.has('ETH')).toBe(false);
    });

    test('a reply that lists the channel works and prints nothing', async () => {
        const dbit = new Deribit(makeApi(), false);
        for (const [, , subscribe] of PATHS) {
            await subscribe(dbit);
        }
        expect(lines()).toEqual([]);
    });
});

describe('3. one recovery line when a failed channel delivers (issue #331)', () => {
    test.each([
        ['user.orders', ORDERS, (dbit) => dbit.subscribeOrderUpdates(INSTRUMENT, () => {}), [{order_id: 'A1'}]],
        ['the position channel', POSITION, (dbit) => dbit.subscribePositionChanges(INSTRUMENT),
            {positions: [{size: 1, floating_profit_loss: 0}]}],
        ['a non-BTC portfolio', ETH, (dbit) => dbit.trackAccountCurrency('ETH'), {currency: 'ETH', equity: 29}]
    ])('%s: the first message after a failure prints one ALERT line, later ones none', async (l, channel, sub, msg) => {
        const api = makeApi(['reject']);
        const dbit = new Deribit(api, false);
        await sub(dbit);
        expect(recoveries()).toHaveLength(0);

        await api.deliver(channel, msg);
        await api.deliver(channel, msg);
        expect(recoveries()).toHaveLength(1);
        expect(recoveries()[0]).toBe(`[Deribit.js] ALERT | Recovered ${channel}: its first message arrived after a ` +
            'failed subscribe.');
    });

    test('no recovery line on a channel that never failed', async () => {
        const api = makeApi();
        const dbit = new Deribit(api, false);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        await api.deliver(ORDERS, [{order_id: 'A1'}]);
        expect(alerts()).toEqual([]);
    });

    test('a later subscribe that works does not print the line; the first message does', async () => {
        const api = makeApi(['reject', 'ok']);
        const dbit = new Deribit(api, false);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        expect(recoveries()).toHaveLength(0);
        await api.deliver(ORDERS, [{order_id: 'A1'}]);
        expect(recoveries()).toHaveLength(1);
    });

    test('a second failure after a recovery gives a second recovery line', async () => {
        const api = makeApi(['reject', 'error']);
        const dbit = new Deribit(api, false);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        await api.deliver(ORDERS, [{order_id: 'A1'}]);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {});
        await api.deliver(ORDERS, [{order_id: 'A2'}]);
        await api.deliver(ORDERS, [{order_id: 'A3'}]);
        expect(recoveries()).toHaveLength(2);
    });

    test('the recovery line is printed even when the message handler throws', async () => {
        const api = makeApi(['reject']);
        const dbit = new Deribit(api, false);
        await dbit.subscribeOrderUpdates(INSTRUMENT, () => {
            throw new Error('handler failed');
        });
        await expect(api.deliver(ORDERS, [{order_id: 'A1'}])).rejects.toThrow('handler failed');
        expect(recoveries()).toHaveLength(1);
    });
});

describe('4. a failed re-subscribe fails closed (issue #331)', () => {
    test('a delivering currency that fails a re-subscribe is NaN, untracked and not age-refreshed', async () => {
        const api = makeApi(['ok', 'reject']);
        const dbit = new Deribit(api, false);
        await dbit.trackAccountCurrency('ETH');
        await api.deliver(ETH, {currency: 'ETH', equity: 29});
        expect(dbit._trackedCurrencies.has('ETH')).toBe(true);

        await dbit.trackAccountCurrency('ETH');
        expect(dbit.getAccountTotal('ETH')).toBeNaN();
        expect(dbit._trackedCurrencies.has('ETH')).toBe(false);
        api.get_account_summary.mockClear();
        await dbit.refreshAccountIfOlderThan(0);
        expect(api.get_account_summary).not.toHaveBeenCalledWith('ETH', true);
        expect(dbit.getAccountTotal('ETH')).toBeNaN();

        // Its channel delivering again brings it back, with one recovery line
        await api.deliver(ETH, {currency: 'ETH', equity: 28});
        expect(dbit.getAccountTotal('ETH')).toBe(28);
        expect(dbit._trackedCurrencies.has('ETH')).toBe(true);
        expect(recoveries()).toHaveLength(1);
    });
});
