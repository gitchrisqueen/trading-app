/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry shadow script, part 1 (scripts/testnet/carry-shadow.js, issue #405): its modes, the start checks in
 * order, the daily decision tries, and that no mode can place an order or send the key to the main market. No
 * network and no real key: requests go to one fake fetch, the clock is a fake that `sleep` moves.
 */

const fs = require('fs');
const path = require('path');

const {createPublicReader} = require('../src/forward/publicreader');
const {createTestnetClient} = require('../src/testnet/testnetclient');
const script = require('../scripts/testnet/carry-shadow');

const ROOT = path.join(__dirname, '..');
const HOUR = 3600000;
const DAY = 24 * HOUR;
const P = Date.UTC(2026, 11, 9, 8); // a daily point
const ENV = Object.freeze({CARRY_SHADOW_ORDER_HOST: 'test.deribit.com', CARRY_SHADOW_MARKET_HOST: 'www.deribit.com',
    CARRY_SHADOW_CLIENT_ID: 'fake-id-7', CARRY_SHADOW_CLIENT_SECRET: 'fake-secret-7', CARRY_SHADOW_ACCOUNT: 'shadow',
    CARRY_SHADOW_LOG: '/nonexistent/orders.jsonl'});

function fakeClock(t) {
    const clock = {t, now: () => clock.t};
    const sleep = async (ms) => {
        clock.t += ms;
    };
    return {clock, sleep};
}

/**
 * One fake exchange for both hosts. `rowsThrough(t)` is the newest funding row out at host time t (default: the
 * row stamped at the hour). Records every request.
 */
function fakeExchange(clock, {rate = 0.00002, rowsThrough = (t) => Math.floor(t / HOUR) * HOUR, skewMs = 0,
    testnetBar = true, position = 0, fundingStatus = 200} = {}) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const u = new URL(url);
        calls.push({host: u.host, method: u.pathname.replace('/api/v2/', ''), url, headers: init.headers || {}});
        const q = Object.fromEntries(u.searchParams);
        let result;
        switch (u.pathname.replace('/api/v2/', '')) {
        case 'public/get_time':
            result = clock.now() + skewMs;
            break;
        case 'public/get_funding_rate_history': {
            if (fundingStatus !== 200) {
                return {status: fundingStatus, headers: {get: () => null}, text: async () => '{}'};
            }
            result = [];
            const last = Math.min(rowsThrough(clock.now()), Number(q.end_timestamp));
            for (let t = Math.ceil((Number(q.start_timestamp) + 1) / HOUR) * HOUR; t <= last; t += HOUR) {
                result.push({timestamp: t, interest_1h: rate, interest_8h: 8 * rate});
            }
            break;
        }
        case 'public/get_tradingview_chart_data':
            result = testnetBar ? {status: 'ok', ticks: [Number(q.start_timestamp)], open: [50000], close: [50010]} :
                {status: 'no_data'};
            break;
        case 'private/get_account_summary':
            result = {type: 'subaccount', username: 'shadow', equity: 2};
            break;
        case 'private/get_position':
            result = {size: position};
            break;
        default:
            return {status: 400, text: async () => '{"error":{"code":1}}'};
        }
        return {status: 200, headers: {get: () => null}, text: async () => JSON.stringify({result})};
    };
    const deps = {
        createPublicReader: jest.fn((opts) => createPublicReader(Object.assign({}, opts, {fetchImpl, env: {}}))),
        createTestnetClient: jest.fn((opts) => createTestnetClient(Object.assign({}, opts, {fetchImpl}))),
    };
    return {calls, deps};
}

function capture() {
    const lines = [];
    const writer = {append: (l) => lines.push(l)};
    return {lines, writer, createWriter: jest.fn(() => writer)};
}

describe('modes', () => {
    test('exactly one of --preflight or --dry-run; no flag, both or another flag is refused with exit 2', () => {
        expect(script.parseArgs(['--preflight'])).toEqual({mode: 'preflight'});
        expect(script.parseArgs(['--dry-run'])).toEqual({mode: 'dry-run'});
        expect(() => script.parseArgs([])).toThrow(/order mode is part 2/);
        expect(() => script.parseArgs(['--preflight', '--dry-run'])).toThrow(/exactly one/);
        expect(() => script.parseArgs(['--dry-run', '--live'])).toThrow(/unknown argument "--live"/);
    });

    test.each([[[]], [['--live']], [['--dry-run', '--preflight']]])('main(%j) exits 2 and builds nothing',
        async (argv) => {
            const {clock} = fakeClock(P);
            const {deps, calls} = fakeExchange(clock);
            const log = jest.fn();
            expect(await script.main({argv, env: ENV, deps, clock, log})).toBe(2);
            expect(deps.createPublicReader).not.toHaveBeenCalled();
            expect(deps.createTestnetClient).not.toHaveBeenCalled();
            expect(calls).toEqual([]);
        });

    test('--dry-run with a relative or unset log path exits 2 before any check', async () => {
        const {clock} = fakeClock(P);
        const {deps, calls} = fakeExchange(clock);
        for (const log of ['orders.jsonl', undefined]) {
            expect(await script.main({argv: ['--dry-run'], env: Object.assign({}, ENV, {CARRY_SHADOW_LOG: log}), deps,
                clock, log: () => {}})).toBe(2);
        }
        expect(calls).toEqual([]);
    });
});

describe('--preflight', () => {
    test('runs every check in order, exits 0, writes no log and calls only read methods', async () => {
        const {clock} = fakeClock(P + 3 * HOUR);
        const {deps, calls} = fakeExchange(clock);
        const out = [];
        const cap = capture();
        expect(await script.main({argv: ['--preflight'], env: ENV, deps: Object.assign({}, deps,
            {createWriter: cap.createWriter}), clock, log: (l) => out.push(l)})).toBe(0);
        expect(out.slice(0, 5)).toEqual(['order host', 'market host', 'key', 'clock', 'account']
            .map(n => `start check ${n}: ok`));
        expect(cap.createWriter).not.toHaveBeenCalled();
        expect(calls.map(c => `${c.host} ${c.method}`)).toEqual(['www.deribit.com public/get_time',
            'test.deribit.com private/get_account_summary']);
    });

    test('the main-market reader is built with only its host and timeout: never the key', async () => {
        const {clock} = fakeClock(P);
        const {deps, calls} = fakeExchange(clock);
        await script.main({argv: ['--preflight'], env: ENV, deps, clock, log: () => {}});
        expect(deps.createPublicReader.mock.calls).toEqual([[{host: 'www.deribit.com', timeoutMs: 10000}]]);
        for (const c of calls.filter(x => x.host === 'www.deribit.com')) {
            expect(c.headers).toEqual({});
            expect(c.url).not.toMatch(/fake-id-7|fake-secret-7/);
        }
    });

    const refusals = [
        ['order host', {CARRY_SHADOW_ORDER_HOST: 'test.deribit.com.'}, {}],
        ['market host', {CARRY_SHADOW_MARKET_HOST: 'test.deribit.com'}, {}],
        ['key', {CARRY_SHADOW_CLIENT_SECRET: ''}, {}],
        ['clock', {}, {skewMs: 5001}],
        ['account', {CARRY_SHADOW_ACCOUNT: 'other'}, {}],
    ];
    test.each(refusals)('a refused %s check stops the start at that check, exit 1', async (name, env, ex) => {
        const {clock} = fakeClock(P);
        const {deps} = fakeExchange(clock, ex);
        const out = [];
        expect(await script.main({argv: ['--preflight'], env: Object.assign({}, ENV, env), deps, clock,
            log: (l) => out.push(l)})).toBe(1);
        expect(out[out.length - 1]).toMatch(new RegExp(`^start check ${name}: REFUSED: `));
        expect(out.join('\n')).not.toMatch(/fake-id-7|fake-secret-7/);
    });

    test('a check that throws (an unreachable exchange) refuses the start, exit 1', async () => {
        const {clock} = fakeClock(P);
        const deps = {createPublicReader: () => ({serverTime: async () => {
            throw new Error('down');
        }}), createTestnetClient: () => ({})};
        const out = [];
        expect(await script.main({argv: ['--preflight'], env: ENV, deps, clock, log: (l) => out.push(l)})).toBe(1);
        expect(out).toContain('carry-shadow: a start check failed: down');
    });
});

describe('--dry-run', () => {
    test('decides at 08:00 on main-market funding and test-network equity, logs, and places no order', async () => {
        const {clock, sleep} = fakeClock(P - 2 * HOUR);
        const {deps, calls} = fakeExchange(clock);
        const cap = capture();
        const out = [];
        expect(await script.main({argv: ['--dry-run'], env: ENV, deps: Object.assign({}, deps,
            {createWriter: cap.createWriter}), clock, sleep, log: (l) => out.push(l), days: 1})).toBe(0);
        expect(cap.createWriter).toHaveBeenCalledWith('/nonexistent/orders.jsonl');
        const [decision, status] = cap.lines;
        // 0.00002 an hour is 17.5% a year, above the 5% entry: flat goes short one equity, 2 BTC x 50010 USD
        expect(decision).toMatchObject({event: 'decision', mode: 'dry-run', point_ms: P, last_row_ms: P,
            funding_rows: 168, close: 50010, equity: 2, current_position: 0, action: 'trade', side: 'sell',
            target_position: -100020, order: 'none: part 1 places no order'});
        expect(decision.at_ms).toBeGreaterThanOrEqual(P + 5000);
        expect(status).toMatchObject({event: 'status', point_ms: P, outcome: 'trade'});
        expect(out[out.length - 1]).toMatch(/^STATUS carry-shadow 2026-12-09T08:00:00.000Z mode=dry-run outcome=trade/);
        const methods = new Set(calls.map(c => `${c.host} ${c.method}`));
        expect([...methods].sort()).toEqual(['test.deribit.com private/get_account_summary',
            'test.deribit.com private/get_position', 'test.deribit.com public/get_tradingview_chart_data',
            'www.deribit.com public/get_funding_rate_history', 'www.deribit.com public/get_time']);
        expect(calls.filter(c => c.headers.Authorization).every(c => c.host === 'test.deribit.com')).toBe(true);
    });

    test('a grid try waits for the row stamped 08:00; the final try at 08:01:50 decides on the rows held',
        async () => {
            const {clock, sleep} = fakeClock(P - HOUR);
            const {deps} = fakeExchange(clock, {rowsThrough: (t) => Math.floor(t / HOUR) * HOUR - HOUR});
            const s = await script.startChecks({env: ENV, deps, clock, log: () => {}});
            const r = await script.decideDay(P, {reader: s.reader, testnet: s.testnet, clock, sleep});
            expect(clock.t).toBe(P + 110000);
            expect(r.lastRowMs).toBe(P - HOUR);
            expect(r.decision).toMatchObject({time: P, funding_rows: 167});
        });

    test('no funding row at all: the grid tries wait, the final try decides a skip on coverage', async () => {
        const {clock, sleep} = fakeClock(P);
        const {deps} = fakeExchange(clock, {rowsThrough: () => 0});
        const s = await script.startChecks({env: ENV, deps, clock, log: () => {}});
        const r = await script.decideDay(P, {reader: s.reader, testnet: s.testnet, clock, sleep});
        expect(r).toMatchObject({lastRowMs: null, decision: {action: 'skip', funding_rows: 0}});
    });

    test('the real sleep waits on a timer', async () => {
        const t0 = Date.now();
        await script.realSleep(20);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(15);
    });

    test('the tries start at 08:00:05 on a 10 s grid to 08:01:45, then 08:01:50', () => {
        expect(script.TRY_OFFSETS_MS).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85, 95, 105, 110].map(s => s * 1000));
    });

    test.each([
        ['a host clock beyond 5 s on every try', {skewMs: 6000}, /more than 5000 ms/],
        ['no 07:59 bar on the test network', {testnetBar: false}, /no 07:59 bar/],
        ['the funding read failing on every try', {fundingStatus: 503}, /answered HTTP 503/],
    ])('%s: a missed STATUS and no decision line', async (name, ex, detail) => {
        const {clock, sleep} = fakeClock(P);
        const {deps} = fakeExchange(clock, ex);
        const reader = deps.createPublicReader({host: 'www.deribit.com', timeoutMs: 10000});
        const testnet = deps.createTestnetClient({host: 'test.deribit.com', clientId: 'a', clientSecret: 'b'});
        const cap = capture();
        const out = [];
        await script.dryRun({reader, testnet, writer: cap.writer, clock, sleep, log: (l) => out.push(l), days: 1});
        expect(cap.lines).toEqual([expect.objectContaining({event: 'status', outcome: 'missed',
            detail: expect.stringMatching(detail)})]);
        expect(out[0]).toMatch(/outcome=missed detail=/);
    });

    test('started after the final try of today, the first decision is tomorrow\'s', async () => {
        const {clock, sleep} = fakeClock(P + 111000);
        const {deps} = fakeExchange(clock);
        const s = await script.startChecks({env: ENV, deps, clock, log: () => {}});
        const cap = capture();
        await script.dryRun(Object.assign({}, s, {writer: cap.writer, clock, sleep, log: () => {}, days: 2}));
        expect(cap.lines.filter(l => l.event === 'status').map(l => l.point_ms)).toEqual([P + DAY, P + 2 * DAY]);
    });
});

describe('no mode can place an order', () => {
    /** Every file the script requires, transitively, inside the repository. */
    function requireGraph(entry) {
        const seen = new Set();
        const visit = (file) => {
            if (seen.has(file)) {
                return;
            }
            seen.add(file);
            const src = fs.readFileSync(file, 'utf8');
            for (const m of src.matchAll(/require\('([^']+)'\)/g)) {
                if (m[1].startsWith('.')) {
                    visit(require.resolve(path.resolve(path.dirname(file), m[1])));
                } else {
                    seen.add(m[1]);
                }
            }
        };
        visit(entry);
        return [...seen].map(f => (path.isAbsolute(f) ? path.relative(ROOT, f) : f));
    }

    test('the script never loads the order connector, the app or the exchange client library', () => {
        const graph = requireGraph(path.join(ROOT, 'scripts/testnet/carry-shadow.js'));
        expect(graph).toEqual(expect.arrayContaining(['src/forward/publicreader.js', 'src/strategies/carry.js',
            'src/strategies/tsmom.js', 'src/engine/livegate.js']));
        for (const banned of ['src/deribit.js', 'src/app.js', 'deribit-v2-ws-gitchrisqueen', 'src/tradinglogic.js']) {
            expect(graph).not.toContain(banned);
        }
    });

    test('no file of the shadow names an order method', () => {
        for (const f of ['scripts/testnet/carry-shadow.js', 'src/testnet/carryshadow.js',
            'src/testnet/startchecks.js', 'src/testnet/testnetclient.js', 'src/testnet/orderlog.js']) {
            expect(fs.readFileSync(path.join(ROOT, f), 'utf8'))
                .not.toMatch(/private\/(buy|sell|edit|cancel|close_position)|placeOrder|buy_market|sell_market/);
        }
    });
});
