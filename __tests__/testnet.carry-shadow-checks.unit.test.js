/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry shadow's start checks (src/testnet/startchecks.js), its test-network client
 * (src/testnet/testnetclient.js), issues #405 and #406. No network: every request goes to a fake fetch.
 */

const fs = require('fs');
const path = require('path');

const checks = require('../src/testnet/startchecks');
const {createTestnetClient, METHODS, ORDER_METHODS, FORBIDDEN_ENV} = require('../src/testnet/testnetclient');
const {createPublicReader} = require('../src/forward/publicreader');

// Every way a host string can look like the right one and not be it
const LOOKALIKES = (host) => [host.toUpperCase(), `${host}.`, `${host}:443`, `https://${host}`, `${host}/`,
    ` ${host}`, `${host} `, `${host}.example.com`, `x${host}`, host.replace('.', '-'), host.replace('i', '1'),
    `user@${host}`, '', undefined, null, 42];

describe('start checks', () => {
    test('the order is fixed: order host, market host, key, clock, test-network clock, account', () => {
        expect(checks.START_CHECKS).toEqual(['order host', 'market host', 'key', 'clock', 'test-network clock',
            'account']);
    });

    test('the order host is exactly test.deribit.com; every lookalike and the main market are refused', () => {
        expect(checks.checkOrderHost('test.deribit.com')).toEqual({ok: true});
        for (const h of [...LOOKALIKES('test.deribit.com'), 'www.deribit.com', 'deribit.com']) {
            expect(checks.checkOrderHost(h)).toMatchObject({ok: false, reason: expect.stringMatching(/exactly/)});
        }
    });

    test('the order host needs both the exact name and the live gate\'s test-network verdict', () => {
        // A live gate that allows every host as live trading cannot open another order host
        jest.isolateModules(() => {
            jest.doMock('../src/engine/livegate', () => ({checkLiveGate: () => ({allowed: true, testnet: false})}));
            const c = require('../src/testnet/startchecks');
            expect(c.checkOrderHost('www.deribit.com').ok).toBe(false);
            expect(c.checkOrderHost('test.deribit.com').ok).toBe(false);
        });
        jest.dontMock('../src/engine/livegate');
    });

    test('the market host is exactly www.deribit.com; every lookalike and the test network are refused', () => {
        expect(checks.checkMarketHost('www.deribit.com')).toEqual({ok: true});
        for (const h of [...LOOKALIKES('www.deribit.com'), 'test.deribit.com', 'deribit.com']) {
            expect(checks.checkMarketHost(h).ok).toBe(false);
        }
    });

    test('the key: both variables set, no white space; the message never holds a value', () => {
        const env = {CARRY_SHADOW_CLIENT_ID: 'id1', CARRY_SHADOW_CLIENT_SECRET: 'sec1'};
        expect(checks.checkKey(env)).toEqual({ok: true});
        for (const bad of [{}, {CARRY_SHADOW_CLIENT_ID: 'id1'}, Object.assign({}, env, {CARRY_SHADOW_CLIENT_ID: ''}),
            Object.assign({}, env, {CARRY_SHADOW_CLIENT_SECRET: 'se c1'})]) {
            const r = checks.checkKey(bad);
            expect(r.ok).toBe(false);
            expect(r.reason).not.toMatch(/id1|sec1|se c1/);
        }
    });

    test('the clock: within 5 s at the midpoint of the request passes, beyond it is refused', () => {
        expect(checks.checkClock({serverMs: 15000, before: 10000, after: 10000})).toEqual({ok: true, offsetMs: 5000});
        expect(checks.checkClock({serverMs: 5000, before: 9000, after: 11000})).toMatchObject({ok: true});
        expect(checks.checkClock({serverMs: 15001, before: 10000, after: 10000})).toMatchObject({ok: false,
            offsetMs: 5001});
        expect(checks.checkClock({serverMs: 4999, before: 10000, after: 10000}).ok).toBe(false);
        expect(checks.checkClock({serverMs: undefined, before: 0, after: 0}).ok).toBe(false);
    });

    test('the account: a sub-account with the expected name; names are not printed', () => {
        expect(checks.checkAccount({type: 'subaccount', username: 'shadow_a'}, 'shadow_a')).toEqual({ok: true});
        const refusals = [[{type: 'main', username: 'shadow_a'}, 'shadow_a'],
            [{type: 'subaccount', username: 'shadow_b'}, 'shadow_a'], [{type: 'subaccount', username: 'shadow_a'}, ''],
            [{type: 'subaccount', username: 'shadow_a'}, undefined], [null, 'shadow_a']];
        for (const [summary, expected] of refusals) {
            const r = checks.checkAccount(summary, expected);
            expect(r.ok).toBe(false);
            expect(r.reason).not.toMatch(/shadow_/);
        }
    });
});

function fakeFetch(reply) {
    const calls = [];
    const f = async (url, init) => {
        calls.push({url, init});
        const r = reply(url, init) || {};
        return {status: r.status === undefined ? 200 : r.status,
            text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body))};
    };
    f.calls = calls;
    return f;
}

describe('the test-network client', () => {
    const base = {host: 'test.deribit.com', clientId: 'id1', clientSecret: 'sec1'};

    test('it is built only for exactly test.deribit.com, and only with a key', () => {
        for (const host of [...LOOKALIKES('test.deribit.com'), 'www.deribit.com']) {
            expect(() => createTestnetClient(Object.assign({}, base, {host}))).toThrow(/only for test.deribit.com/);
        }
        expect(() => createTestnetClient(Object.assign({}, base, {clientSecret: ''}))).toThrow(/client id/);
        expect(() => createTestnetClient()).toThrow(/only for/);
    });

    test('built without orders it has no order method: every order call is refused before a request', async () => {
        const fetchImpl = fakeFetch(() => ({body: {result: {}}}));
        const c = createTestnetClient(Object.assign({}, base, {fetchImpl}));
        for (const m of ['private/buy', 'private/sell', 'private/edit', 'private/cancel', 'private/cancel_all',
            'private/close_position', 'private/withdraw', 'public/auth']) {
            await expect(c.rpc(m)).rejects.toThrow(/not on the shadow's method list/);
        }
        await expect(c.order({side: 'sell', amount: 10, label: 'carry-shadow|rebalance'})).rejects
            .toThrow(/not on the shadow's method list/);
        expect(fetchImpl.calls).toEqual([]);
        expect(METHODS.filter(m => !/^(public\/get_|private\/get_)/.test(m))).toEqual([]);
        expect(ORDER_METHODS).toEqual(['private/buy', 'private/sell']);
    });

    // Issue #406: the order methods
    const order = {body: {result: {order: {order_id: 'O1', order_state: 'filled', filled_amount: 20,
        average_price: 50000}}}};
    const ordering = (reply = () => order) => {
        const fetchImpl = fakeFetch(reply);
        return {fetchImpl, c: createTestnetClient(Object.assign({}, base, {fetchImpl, orders: true}))};
    };

    test('an order: a market order of whole 10 USD contracts to the test network, with basic auth', async () => {
        const {c, fetchImpl} = ordering();
        expect(await c.order({side: 'sell', amount: 20, label: 'carry-shadow|rebalance'})).toMatchObject(
            {order_id: 'O1', filled_amount: 20});
        await c.order({side: 'buy', amount: 10, label: 'carry-shadow|close', reduceOnly: true});
        expect(fetchImpl.calls.map(x => x.url)).toEqual([
            'https://test.deribit.com/api/v2/private/sell?instrument_name=BTC-PERPETUAL&amount=20&type=market&' +
            'label=carry-shadow%7Crebalance&reduce_only=false',
            'https://test.deribit.com/api/v2/private/buy?instrument_name=BTC-PERPETUAL&amount=10&type=market&' +
            'label=carry-shadow%7Cclose&reduce_only=true']);
        expect(fetchImpl.calls[0].init.headers.Authorization).toMatch(/^Basic /);
    });

    test.each([[15], [0], [-10], [10.5], [NaN], ['10']])('an amount of %p USD is refused before a request',
        async (amount) => {
            const {c, fetchImpl} = ordering();
            await expect(c.order({side: 'sell', amount, label: 'x'})).rejects.toThrow(/whole number of 10 USD/);
            expect(fetchImpl.calls).toEqual([]);
        });

    test('the shadow never goes long: a buy that is not reduce-only, or another side, is refused', async () => {
        const {c, fetchImpl} = ordering();
        await expect(c.order({side: 'buy', amount: 10, label: 'x'})).rejects.toThrow(/never goes long/);
        await expect(c.order({side: 'long', amount: 10, label: 'x'})).rejects.toThrow(/buy or sell/);
        expect(fetchImpl.calls).toEqual([]);
    });

    test('the live gate is asked before every order; a refusal sends nothing', async () => {
        const verdicts = [];
        jest.isolateModules(() => {
            jest.doMock('../src/engine/livegate', () => ({checkLiveGate: (host, env) => {
                verdicts.push([host, env]);
                return {allowed: true, testnet: false, message: 'Live gate: not the test network'};
            }}));
            const {createTestnetClient: make} = require('../src/testnet/testnetclient');
            const fetchImpl = fakeFetch(() => order);
            const c = make(Object.assign({}, base, {fetchImpl, orders: true}));
            verdicts.push(c.order({side: 'sell', amount: 10, label: 'x'}).catch(e => e.message));
            verdicts.push(fetchImpl.calls);
        });
        jest.dontMock('../src/engine/livegate');
        expect(verdicts[0]).toEqual(['test.deribit.com', {}]);
        expect(await verdicts[1]).toMatch(/live gate refused: Live gate: not the test network/);
        expect(verdicts[2]).toEqual([]);
    });

    test('an exchange refusal names the method, status and code only; an order reply without its fields alerts',
        async () => {
            const {c} = ordering(() => ({status: 400, body: {error: {code: 10009, message: 'not_enough_funds sec1'}}}));
            const e = await c.order({side: 'sell', amount: 10, label: 'x'}).catch(x => x);
            expect(e.message).toBe('private/sell: HTTP 400 error 10009');
            expect(e.alert).toBeUndefined();
            const bad = ordering(() => ({body: {result: {order: {order_id: 'O1'}}}})).c;
            await expect(bad.order({side: 'sell', amount: 10, label: 'x'})).rejects.toMatchObject({alert: true,
                message: expect.stringMatching(/^API shape: private\/sell .*order_state/)});
        });

    test('fills: the order\'s trades summed, with their average price', async () => {
        const {c, fetchImpl} = ordering(() => ({body: {result: [{amount: 10, price: 50000},
            {amount: 30, price: 50100}]}}));
        expect(await c.fills('O 1')).toEqual({amount: 40, averagePrice: 50075});
        expect(fetchImpl.calls[0].url).toBe(
            'https://test.deribit.com/api/v2/private/get_user_trades_by_order?order_id=O%201');
        expect(await ordering(() => ({body: {result: []}})).c.fills('O1')).toEqual({amount: 0, averagePrice: null});
        await expect(ordering(() => ({body: {result: {trades: []}}})).c.fills('O1')).rejects.toMatchObject(
            {alert: true});
        await expect(ordering(() => ({body: {result: [{amount: 'x'}]}})).c.fills('O1')).rejects.toMatchObject(
            {alert: true});
    });

    test('it refuses to be built while a proxy or TLS override is set: the main-market reader\'s list', () => {
        for (const name of FORBIDDEN_ENV) {
            expect(() => createTestnetClient(Object.assign({}, base, {env: {[name]: ''}}))).toThrow(
                new RegExp(`refuses to run while ${name} is set`));
            // The same list as the reader's, name for name
            expect(() => createPublicReader({host: 'www.deribit.com', fetchImpl: () => {}, env: {[name]: ''}}))
                .toThrow(/refuses to run/);
        }
        const src = fs.readFileSync(path.join(__dirname, '../src/forward/publicreader.js'), 'utf8');
        const listed = /const FORBIDDEN_ENV = Object\.freeze\(\[([^\]]*)\]/.exec(src)[1].match(/'[^']+'/g)
            .map(x => x.slice(1, -1));
        expect([...FORBIDDEN_ENV].sort()).toEqual(listed.sort());
        expect(() => createTestnetClient(Object.assign({}, base, {env: {}}))).not.toThrow();
    });

    test('API shapes: a missing field fails loudly with an alert, never silently', async () => {
        const shape = (result) => createTestnetClient(Object.assign({}, base,
            {fetchImpl: fakeFetch(() => ({body: {result}}))}));
        for (const [result, field] of [[{username: 'a', equity: 1}, 'type'], [{type: 'subaccount', equity: 1},
            'username'], [{type: 'subaccount', username: 'a'}, 'equity']]) {
            await expect(shape(result).accountSummary()).rejects.toMatchObject({alert: true,
                message: expect.stringContaining(`"${field}"`)});
        }
        await expect(shape({}).position()).rejects.toMatchObject({alert: true,
            message: expect.stringContaining('size')});
        await expect(shape({}).serverTime()).rejects.toMatchObject({alert: true});
        await expect(shape({ticks: [1]}).closeAt(1)).rejects.toMatchObject({alert: true,
            message: expect.stringContaining('chart')});
        for (const r of [{status: 401, body: {}}, {status: 400, body: {error: {code: 13004}}},
            {status: 400, body: {error: {code: 13009}}}]) {
            const c = createTestnetClient(Object.assign({}, base, {fetchImpl: fakeFetch(() => r)}));
            await expect(c.position()).rejects.toMatchObject({alert: true,
                message: expect.stringMatching(/basic authentication was refused/)});
        }
    });

    test('private calls carry basic auth, public calls none, and every request goes to the test network', async () => {
        const fetchImpl = fakeFetch((url) => ({body: {result: url.includes('get_time') ? 123 :
            {type: 'subaccount', username: 'shadow', equity: 1, size: -100}}}));
        const c = createTestnetClient(Object.assign({}, base, {fetchImpl}));
        expect(await c.serverTime()).toBe(123);
        expect(await c.accountSummary()).toMatchObject({type: 'subaccount'});
        expect(await c.position()).toMatchObject({size: -100});
        const [t, a, p] = fetchImpl.calls;
        expect(t.init.headers).toEqual({});
        const basic = 'Basic ' + Buffer.from('id1:sec1').toString('base64');
        expect(a.init.headers).toEqual({Authorization: basic});
        expect(p.init.headers).toEqual({Authorization: basic});
        expect(a.url).toBe('https://test.deribit.com/api/v2/private/get_account_summary?currency=BTC&extended=true');
        expect(p.url).toBe('https://test.deribit.com/api/v2/private/get_position?instrument_name=BTC-PERPETUAL');
        for (const call of fetchImpl.calls) {
            expect(new URL(call.url).host).toBe('test.deribit.com');
            expect(call.url).not.toMatch(/id1|sec1/);
            expect(call.init.redirect).toBe('error');
        }
    });

    test('errors name the method and status, never the key', async () => {
        const replies = [{status: 400, body: {error: {code: 13004, message: 'invalid_credentials sec1'}}},
            {status: 502, body: '<html>'}, {status: 200, body: {}}, {status: 200, body: null}];
        for (const r of replies) {
            const c = createTestnetClient(Object.assign({}, base, {fetchImpl: fakeFetch(() => r)}));
            const err = await c.accountSummary().catch(e => e);
            expect(err.message).toMatch(/^private\/get_account_summary: HTTP \d+/);
            expect(err.message).not.toMatch(/id1|sec1|invalid_credentials/);
        }
    });

    test('closeAt returns the close of exactly that minute, or null', async () => {
        const m = Date.UTC(2026, 11, 9, 7, 59);
        const reply = (body) => createTestnetClient(Object.assign({}, base, {fetchImpl: fakeFetch(() => ({body}))}));
        expect(await reply({result: {ticks: [m], close: [50000.5]}}).closeAt(m)).toBe(50000.5);
        expect(await reply({result: {ticks: [m - 60000], close: [1]}}).closeAt(m)).toBeNull();
        expect(await reply({result: {ticks: [m], close: [0]}}).closeAt(m)).toBeNull();
        expect(await reply({result: {status: 'no_data'}}).closeAt(m)).toBeNull();
    });
});
