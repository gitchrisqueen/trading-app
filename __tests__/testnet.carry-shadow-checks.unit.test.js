/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry shadow's start checks (src/testnet/startchecks.js), its test-network client
 * (src/testnet/testnetclient.js) and its order-log writer (src/testnet/orderlog.js), issue #405. No network: every
 * request goes to a fake fetch.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const checks = require('../src/testnet/startchecks');
const {createTestnetClient, METHODS} = require('../src/testnet/testnetclient');
const {createJsonlWriter} = require('../src/testnet/orderlog');

// Every way a host string can look like the right one and not be it
const LOOKALIKES = (host) => [host.toUpperCase(), `${host}.`, `${host}:443`, `https://${host}`, `${host}/`,
    ` ${host}`, `${host} `, `${host}.example.com`, `x${host}`, host.replace('.', '-'), host.replace('i', '1'),
    `user@${host}`, '', undefined, null, 42];

describe('start checks', () => {
    test('the order is fixed: order host, market host, key, clock, account', () => {
        expect(checks.START_CHECKS).toEqual(['order host', 'market host', 'key', 'clock', 'account']);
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

    test('it has no order method: every order call is refused before a request', async () => {
        const fetchImpl = fakeFetch(() => ({body: {result: {}}}));
        const c = createTestnetClient(Object.assign({}, base, {fetchImpl}));
        for (const m of ['private/buy', 'private/sell', 'private/edit', 'private/cancel', 'private/cancel_all',
            'private/close_position', 'private/withdraw', 'public/auth']) {
            await expect(c.rpc(m)).rejects.toThrow(/not on the shadow's method list/);
        }
        expect(fetchImpl.calls).toEqual([]);
        expect(METHODS.filter(m => !/^(public\/get_|private\/get_)/.test(m))).toEqual([]);
    });

    test('private calls carry basic auth, public calls none, and every request goes to the test network', async () => {
        const fetchImpl = fakeFetch((url) => ({body: {result: url.includes('get_time') ? 123 :
            {type: 'subaccount', size: -100}}}));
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
        expect(await reply({result: {ticks: [m]}}).closeAt(m)).toBeNull();
    });
});

describe('the order-log writer', () => {
    test('appends one JSON line per call to an absolute path; refuses a relative one', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-log-'));
        try {
            const file = path.join(dir, 'orders.jsonl');
            const w = createJsonlWriter(file);
            w.append({event: 'decision', a: 1});
            w.append({event: 'status'});
            expect(fs.readFileSync(file, 'utf8')).toBe('{"event":"decision","a":1}\n{"event":"status"}\n');
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
        expect(() => createJsonlWriter('orders.jsonl')).toThrow(/absolute/);
        expect(() => createJsonlWriter(undefined)).toThrow(/absolute/);
    });
});
