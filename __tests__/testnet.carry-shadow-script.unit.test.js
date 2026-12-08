/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry shadow script (scripts/testnet/carry-shadow.js), issues #405 and #406: its modes, the start checks in
 * order, the daily decision tries, the order mode (fills, partial fills, refusals, restarts, the kill switch), and
 * that --preflight and --dry-run cannot order or send the key to the main market. No network and no real key:
 * requests go to one fake fetch, the clock is a fake that `sleep` moves.
 */

const fs = require('fs');
const os = require('os');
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
    CARRY_SHADOW_LOG: '/nonexistent/orders.jsonl', CARRY_SHADOW_KILL_FILE: '/nonexistent/kill'});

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
    testnetSkewMs = 0, testnetBar = true, position = 0, fundingStatus = 200, fill = (amount) => amount,
    refuse = false} = {}) {
    const calls = [];
    const book = {position, orders: 0};
    const fetchImpl = async (url, init) => {
        const u = new URL(url);
        calls.push({host: u.host, method: u.pathname.replace('/api/v2/', ''), url, headers: init.headers || {}});
        const q = Object.fromEntries(u.searchParams);
        let result;
        switch (u.pathname.replace('/api/v2/', '')) {
        case 'public/get_time':
            result = clock.now() + (u.host === 'test.deribit.com' ? testnetSkewMs : skewMs);
            break;
        case 'private/buy':
        case 'private/sell': {
            if (refuse) {
                return {status: 400, text: async () => '{"error":{"code":10009,"message":"not_enough_funds"}}'};
            }
            const amount = Number(q.amount);
            const filled = fill(amount, ++book.orders);
            book.position += (u.pathname.endsWith('buy') ? 1 : -1) * filled;
            book.last = {order_id: `O${book.orders}`, filled};
            result = {order: {order_id: `O${book.orders}`, order_state: filled === amount ? 'filled' : 'cancelled',
                filled_amount: filled, average_price: 50000}};
            break;
        }
        case 'private/get_user_trades_by_order':
            result = book.last.filled ? [{amount: book.last.filled, price: 50000}] : [];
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
            result = {size: book.position};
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
    return {calls, deps, book};
}

/** An in-memory order log with the script's seam: record(kind, fields) and read(). */
function capture(initial = []) {
    const lines = initial.slice();
    const writer = {record: (kind, f) => lines.push(Object.assign({kind}, f)), read: () => lines.slice()};
    return {lines, writer, openLog: jest.fn(() => writer)};
}

const orderCalls = (calls) => calls.filter(c => /^private\/(buy|sell)$/.test(c.method));

describe('modes', () => {
    test('exactly one of --preflight or --dry-run; no flag, both or another flag is refused with exit 2', () => {
        expect(script.parseArgs(['--preflight'])).toEqual({mode: 'preflight'});
        expect(script.parseArgs(['--dry-run'])).toEqual({mode: 'dry-run'});
        expect(script.parseArgs(['--orders'])).toEqual({mode: 'orders'});
        expect(() => script.parseArgs([])).toThrow(/exactly one of --preflight, --dry-run or --orders/);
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

    test('--orders without an absolute kill-switch path exits 2 before any check', async () => {
        const {clock} = fakeClock(P);
        const {deps, calls} = fakeExchange(clock);
        const cap = capture();
        for (const kill of ['kill', undefined]) {
            expect(await script.main({argv: ['--orders'], env: Object.assign({}, ENV, {CARRY_SHADOW_KILL_FILE: kill}),
                deps: Object.assign({}, deps, {openLog: cap.openLog}), clock, log: () => {}})).toBe(2);
        }
        expect(calls).toEqual([]);
        expect(cap.openLog).not.toHaveBeenCalled();
    });

    test('the order log: src/orderlog.js, file 0600, directory checked, a partial last line ended with one ALERT',
        () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-log-'));
            try {
                const file = path.join(dir, 'orders.jsonl');
                const env = Object.assign({}, ENV, {CARRY_SHADOW_LOG: file});
                const out = [];
                const {clock} = fakeClock(P);
                const log = script.openLog(env, {clock, alert: (l) => out.push(l)});
                expect(fs.statSync(file).mode & 0o777).toBe(0o600);
                log.record('decision', {source: 'carry-shadow', point_ms: P});
                fs.appendFileSync(file, '{"kind":"posit');
                const again = script.openLog(env, {clock, alert: (l) => out.push(l)});
                again.record('position', {source: 'carry-shadow', position: -10, label: 'fake-secret-7'});
                expect(again.read().map(l => [l.kind, l.atMs, l.account])).toEqual([['decision', P, 'carry'],
                    ['position', P, 'carry']]);
                again.read();
                expect(out).toEqual([expect.stringMatching(/^\[OrderLog\] ALERT \| Line 2 .* not JSON/)]);
                expect(fs.readFileSync(file, 'utf8')).not.toContain('fake-secret-7');
                fs.chmodSync(dir, 0o770);
                expect(() => script.openLog(env, {clock, alert: () => {}})).toThrow(/only its owner can write/);
                expect(() => script.openLog(Object.assign({}, env, {CARRY_SHADOW_LOG: path.join(dir, 'no', 'x')}),
                    {clock, alert: () => {}})).toThrow(/ENOENT/);
            } finally {
                fs.rmSync(dir, {recursive: true, force: true});
            }
        });
});

describe('--preflight', () => {
    test('runs every check in order, exits 0, writes no log and calls only read methods', async () => {
        const {clock} = fakeClock(P + 3 * HOUR);
        const {deps, calls} = fakeExchange(clock);
        const out = [];
        const cap = capture();
        expect(await script.main({argv: ['--preflight'], env: ENV, deps: Object.assign({}, deps,
            {openLog: cap.openLog}), clock, log: (l) => out.push(l)})).toBe(0);
        expect(out.slice(0, 6)).toEqual(['order host', 'market host', 'key', 'clock', 'test-network clock', 'account']
            .map(n => `start check ${n}: ok`));
        expect(cap.openLog).not.toHaveBeenCalled();
        expect(calls.map(c => `${c.host} ${c.method}`)).toEqual(['www.deribit.com public/get_time',
            'test.deribit.com public/get_time', 'test.deribit.com private/get_account_summary']);
        // Built without order methods
        expect(deps.createTestnetClient.mock.calls[0][0]).toMatchObject({orders: false});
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
        ['test-network clock', {}, {testnetSkewMs: -5001}],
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

    test('an API shape error in a check is an ALERT line, exit 1', async () => {
        const {clock} = fakeClock(P);
        const {deps} = fakeExchange(clock);
        const make = deps.createTestnetClient;
        deps.createTestnetClient = (o) => Object.assign(make(o), {accountSummary: async () => {
            throw Object.assign(new Error('API shape: private/get_account_summary has no "type"'), {alert: true});
        }});
        const out = [];
        expect(await script.main({argv: ['--preflight'], env: ENV, deps, clock, log: (l) => out.push(l)})).toBe(1);
        expect(out).toContain('ALERT carry-shadow | API shape: private/get_account_summary has no "type"');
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
            {openLog: cap.openLog}), clock, sleep, log: (l) => out.push(l), days: 1})).toBe(0);
        expect(cap.openLog.mock.calls[0][0]).toBe(ENV);
        const [decision, status] = cap.lines;
        // 0.00002 an hour is 17.5% a year, above the 5% entry: flat goes short one equity, 2 BTC x 50010 USD
        expect(decision).toMatchObject({kind: 'decision', mode: 'dry-run', point_ms: P, last_row_ms: P,
            funding_rows: 168, close: 50010, equity: 2, current_position: 0, action: 'trade', side: 'sell',
            target_position: -100020});
        expect(status).toMatchObject({kind: 'status', point_ms: P, outcome: 'trade'});
        expect(orderCalls(calls)).toEqual([]);
        expect(deps.createTestnetClient.mock.calls[0][0]).toMatchObject({orders: false});
        expect(out[out.length - 1]).toMatch(/^STATUS carry-shadow 2026-12-09T08:00:00.000Z mode=dry-run outcome=trade/);
        const methods = new Set(calls.map(c => `${c.host} ${c.method}`));
        expect([...methods].sort()).toEqual(['test.deribit.com private/get_account_summary',
            'test.deribit.com private/get_position', 'test.deribit.com public/get_time',
            'test.deribit.com public/get_tradingview_chart_data', 'www.deribit.com public/get_funding_rate_history',
            'www.deribit.com public/get_time']);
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
        ['the test network\'s clock beyond 5 s on every try', {testnetSkewMs: 6000}, /more than 5000 ms/],
        ['no 07:59 bar on the test network', {testnetBar: false}, /no 07:59 bar/],
        ['the funding read failing on every try', {fundingStatus: 503}, /answered HTTP 503/],
    ])('%s: a missed STATUS and no decision line', async (name, ex, detail) => {
        const {clock, sleep} = fakeClock(P);
        const {deps} = fakeExchange(clock, ex);
        const reader = deps.createPublicReader({host: 'www.deribit.com', timeoutMs: 10000});
        const testnet = deps.createTestnetClient({host: 'test.deribit.com', clientId: 'a', clientSecret: 'b'});
        const cap = capture();
        const out = [];
        await script.run({mode: 'dry-run', reader, testnet, orderLog: cap.writer, clock, sleep,
            log: (l) => out.push(l), days: 1});
        expect(cap.lines).toEqual([expect.objectContaining({kind: 'status', outcome: 'missed',
            detail: expect.stringMatching(detail)})]);
        expect(out[0]).toMatch(/outcome=missed detail=/);
    });

    test('started after the final try of today, the first decision is tomorrow\'s', async () => {
        const {clock, sleep} = fakeClock(P + 111000);
        const {deps} = fakeExchange(clock);
        const s = await script.startChecks({env: ENV, deps, clock, log: () => {}});
        const cap = capture();
        await script.run(Object.assign({}, s, {mode: 'dry-run', orderLog: cap.writer, clock, sleep, log: () => {},
            days: 2}));
        expect(cap.lines.filter(l => l.kind === 'status').map(l => l.point_ms)).toEqual([P + DAY, P + 2 * DAY]);
    });
});

/** Starts the order mode at `start` against a fake exchange; returns what it logged, sent and printed. */
async function orders({start = P - HOUR, ex = {}, log = [], days = 1, killAt = Infinity} = {}) {
    const {clock, sleep} = fakeClock(start);
    const x = fakeExchange(clock, ex);
    const cap = capture(log);
    const out = [];
    const code = await script.main({argv: ['--orders'], env: ENV, deps: Object.assign({}, x.deps,
        {openLog: cap.openLog, exists: (f) => f === '/nonexistent/kill' && clock.now() >= killAt}), clock, sleep,
    log: (l) => out.push(l), days});
    return {code, lines: cap.lines, out, sent: orderCalls(x.calls).map(c => Object.fromEntries(new URL(c.url)
        .searchParams)), book: x.book, deps: x.deps};
}

const kinds = (lines) => lines.map(l => l.kind);

describe('--orders (issue #406)', () => {
    test('a full fill: one market sell for the difference, the fill read, the position confirmed', async () => {
        const r = await orders();
        expect(r.code).toBe(0);
        expect(r.deps.createTestnetClient.mock.calls[0][0]).toMatchObject({orders: true});
        expect(r.sent).toEqual([{instrument_name: 'BTC-PERPETUAL', amount: '100020', type: 'market',
            label: 'carry-shadow|rebalance', reduce_only: 'false'}]);
        expect(kinds(r.lines)).toEqual(['decision', 'order_sent', 'order_accepted', 'fill', 'position', 'status']);
        expect(r.lines[3]).toMatchObject({order_id: 'O1', filled_amount: 100020, average_price: 50000});
        expect(r.lines[4]).toMatchObject({position: -100020, target: -100020, reason: 'confirmed', point_ms: P});
        expect(r.lines[5]).toMatchObject({mode: 'orders', outcome: 'filled', position: -100020});
        expect(r.out.filter(l => /ALERT/.test(l))).toEqual([]);
    });

    test('a partial fill is completed by one second order, then confirmed', async () => {
        const r = await orders({ex: {fill: (amount, n) => (n === 1 ? 60000 : amount)}});
        expect(r.sent.map(o => [o.label, o.amount])).toEqual([['carry-shadow|rebalance', '100020'],
            ['carry-shadow|complete', '40020']]);
        expect(r.book.position).toBe(-100020);
        expect(r.lines.filter(l => l.kind === 'fill').map(l => l.filled_amount)).toEqual([60000, 40020]);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'status', outcome: 'filled'});
    });

    test('a partial fill one contract short is still completed, with one 10 USD order', async () => {
        const r = await orders({ex: {fill: (amount, n) => (n === 1 ? amount - 10 : amount)}});
        expect(r.sent.map(o => [o.label, o.amount])).toEqual([['carry-shadow|rebalance', '100020'],
            ['carry-shadow|complete', '10']]);
        expect(r.book.position).toBe(-100020);
        // That completion also short: no third order
        const short = await orders({ex: {fill: (amount, n) => (n === 1 ? amount - 10 : 0)}});
        expect(short.sent).toHaveLength(2);
    });

    test('a completion that also fills short is not followed by a third order: off target, an ALERT', async () => {
        const r = await orders({ex: {fill: (amount) => amount / 2 - (amount / 2) % 10}});
        expect(r.sent).toHaveLength(2);
        expect(r.lines.find(l => l.kind === 'position')).toMatchObject({reason: 'off target'});
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'status', outcome: 'off target'});
        expect(r.out.some(l => /^ALERT carry-shadow \| .*not within 10 USD of the target/.test(l))).toBe(true);
    });

    test('a refusal is recorded with an ALERT and not retried; the position is still confirmed', async () => {
        const r = await orders({ex: {refuse: true}, days: 2});
        expect(r.sent).toHaveLength(2); // one a day, never a retry within the day
        expect(kinds(r.lines).slice(0, 5)).toEqual(['decision', 'order_sent', 'order_refused', 'position', 'status']);
        expect(r.lines[2].reason).toBe('private/sell: HTTP 400 error 10009');
        expect(r.lines[4]).toMatchObject({outcome: 'refused', position: 0});
        expect(r.out.filter(l => /^ALERT carry-shadow \| carry-shadow\|rebalance: sell 100020 USD was refused/
            .test(l))).toHaveLength(2);
    });

    test('a restart with a matching position: no ALERT, the day trades', async () => {
        const r = await orders({ex: {position: -50000}, log: [{kind: 'position', position: -49990}]});
        expect(r.out.filter(l => /ALERT/.test(l))).toEqual([]);
        expect(r.sent.map(o => o.amount)).toEqual(['50020']);
    });

    test('a restart with a mismatching position: an ALERT and no order until a person checks it', async () => {
        const r = await orders({ex: {position: -50000}, log: [{kind: 'position', position: -49980}], days: 2});
        expect(r.sent).toEqual([]);
        expect(r.out.filter(l => /^ALERT carry-shadow \| the exchange position -50000 USD differs from the order log's/
            .test(l)).length).toBeGreaterThanOrEqual(1);
        expect(r.lines.filter(l => l.kind === 'status').map(l => l.outcome)).toEqual(['halted', 'halted']);
        // A fresh log is a flat account: a position on a new sub-account also halts
        expect((await orders({ex: {position: -20}})).sent).toEqual([]);
    });

    test('one decision per day: a restart on a day already decided writes no decision and places no order',
        async () => {
            const r = await orders({start: P + 20000, log: [{kind: 'decision', point_ms: P}]});
            expect(r.sent).toEqual([]);
            expect(r.lines.filter(l => l.kind === 'decision')).toHaveLength(1);
            expect(r.out).toContain('carry-shadow: 2026-12-09T08:00:00.000Z already has a decision line in the ' +
                'order log; no second decision and no order');
        });

    test('the kill switch: one reduce-only market order closes the position, exit 0', async () => {
        const r = await orders({ex: {position: -100020}, log: [{kind: 'position', position: -100020}], killAt: 0});
        expect(r.code).toBe(0);
        expect(r.sent).toEqual([{instrument_name: 'BTC-PERPETUAL', amount: '100020', type: 'market',
            label: 'carry-shadow|close', reduce_only: 'true'}]);
        expect(r.book.position).toBe(0);
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'position', position: 0, target: 0,
            reason: 'kill switch'});
        expect(r.lines.filter(l => l.kind === 'decision')).toEqual([]);
    });

    test('the kill switch is watched while waiting, and closes even a halted shadow', async () => {
        const r = await orders({ex: {position: -50000}, log: [{kind: 'position', position: -10}], killAt: P - 1000});
        expect(r.code).toBe(0);
        expect(r.sent.map(o => [o.label, o.reduce_only])).toEqual([['carry-shadow|close', 'true']]);
        // Flat and recorded, so the next start reconciles
        expect(r.lines[r.lines.length - 1]).toMatchObject({kind: 'position', position: 0});
    });

    test('a kill switch on a flat account sends nothing; a close the exchange refuses exits 1', async () => {
        expect((await orders({killAt: 0})).sent).toEqual([]);
        const r = await orders({ex: {position: -10, refuse: true}, log: [{kind: 'position', position: -10}],
            killAt: 0});
        expect(r.code).toBe(1);
        expect(r.out.some(l => /^ALERT carry-shadow \| the kill switch did not close the position/.test(l))).toBe(true);
    });

    test('a position that cannot be read: no order, an ALERT, and the shadow halts', async () => {
        const {clock, sleep} = fakeClock(P - HOUR);
        const x = fakeExchange(clock);
        const make = x.deps.createTestnetClient;
        let reads = 0;
        x.deps.createTestnetClient = (o) => {
            const c = make(o);
            return Object.assign(c, {position: async () => {
                if (++reads === 3) {
                    throw new Error('private/get_position: HTTP 502');
                }
                return {size: x.book.position};
            }});
        };
        const cap = capture();
        const out = [];
        await script.main({argv: ['--orders'], env: ENV, deps: Object.assign({}, x.deps, {openLog: cap.openLog,
            exists: () => false}), clock, sleep, log: (l) => out.push(l), days: 2});
        expect(orderCalls(x.calls)).toHaveLength(1);
        expect(cap.lines.filter(l => l.kind === 'status').map(l => l.outcome)).toEqual(['unconfirmed', 'halted']);
        expect(out.some(l => /^ALERT carry-shadow \| the position could not be read/.test(l))).toBe(true);
    });

    test('the fills cannot be read: an ALERT, the order\'s filled amount is used, the position decides', async () => {
        const {clock, sleep} = fakeClock(P - HOUR);
        const x = fakeExchange(clock);
        const make = x.deps.createTestnetClient;
        x.deps.createTestnetClient = (o) => Object.assign(make(o), {fills: async () => {
            throw new Error('private/get_user_trades_by_order: HTTP 502');
        }});
        const cap = capture();
        const out = [];
        await script.main({argv: ['--orders'], env: ENV, deps: Object.assign({}, x.deps, {openLog: cap.openLog,
            exists: () => false}), clock, sleep, log: (l) => out.push(l), days: 1});
        expect(kinds(cap.lines)).toEqual(['decision', 'order_sent', 'order_accepted', 'position', 'status']);
        expect(cap.lines[4]).toMatchObject({outcome: 'filled'});
        expect(out).toContain('ALERT carry-shadow | carry-shadow|rebalance: the fills could not be read ' +
            '(private/get_user_trades_by_order: HTTP 502); the order\'s filled amount is used');
    });

    test('an API shape error in a decision try is an ALERT line, and the day is missed', async () => {
        const {clock, sleep} = fakeClock(P);
        const x = fakeExchange(clock);
        const make = x.deps.createTestnetClient;
        x.deps.createTestnetClient = (o) => Object.assign(make(o), {closeAt: async () => {
            throw Object.assign(new Error('API shape: public/get_tradingview_chart_data has no "ticks"'),
                {alert: true});
        }});
        const cap = capture();
        const out = [];
        await script.main({argv: ['--orders'], env: ENV, deps: Object.assign({}, x.deps, {openLog: cap.openLog,
            exists: () => false}), clock, sleep, log: (l) => out.push(l), days: 1});
        expect(orderCalls(x.calls)).toEqual([]);
        expect(cap.lines.map(l => l.outcome || l.kind)).toEqual(['missed']);
        expect(out.filter(l => l.startsWith('ALERT carry-shadow | API shape'))).toHaveLength(12);
    });

    test('the kill switch with a position that cannot be read sends nothing and exits 1', async () => {
        const {clock, sleep} = fakeClock(P);
        const x = fakeExchange(clock);
        const make = x.deps.createTestnetClient;
        x.deps.createTestnetClient = (o) => Object.assign(make(o), {position: async () => {
            throw new Error('private/get_position: HTTP 502');
        }});
        expect(await script.main({argv: ['--orders'], env: ENV, deps: Object.assign({}, x.deps,
            {openLog: capture().openLog, exists: () => true}), clock, sleep, log: () => {}, days: 1})).toBe(1);
        expect(orderCalls(x.calls)).toEqual([]);
    });

    test('the kill switch is watched on a day already decided too', async () => {
        const r = await orders({start: P + 20000, ex: {position: -10}, log: [{kind: 'position', position: -10},
            {kind: 'decision', point_ms: P}], killAt: P + 60000});
        expect(r.code).toBe(0);
        expect(r.sent.map(o => o.label)).toEqual(['carry-shadow|close']);
    });

    test('the key goes to the test network only, and every request is to an exact host', async () => {
        const {clock, sleep} = fakeClock(P - HOUR);
        const x = fakeExchange(clock);
        await script.main({argv: ['--orders'], env: ENV, deps: Object.assign({}, x.deps, {openLog: capture().openLog,
            exists: () => false}), clock, sleep, log: () => {}, days: 1});
        expect(new Set(x.calls.map(c => c.host))).toEqual(new Set(['www.deribit.com', 'test.deribit.com']));
        expect(x.calls.filter(c => c.headers.Authorization).every(c => c.host === 'test.deribit.com')).toBe(true);
        expect(x.calls.every(c => !/fake-id-7|fake-secret-7/.test(c.url))).toBe(true);
    });
});

describe('--preflight and --dry-run cannot order', () => {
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
            'src/strategies/tsmom.js', 'src/engine/livegate.js', 'src/orderlog.js']));
        for (const banned of ['src/deribit.js', 'src/app.js', 'deribit-v2-ws-gitchrisqueen', 'src/tradinglogic.js',
            'src/testnet/orderlog.js']) {
            expect(graph).not.toContain(banned);
        }
        expect(fs.existsSync(path.join(ROOT, 'src/testnet/orderlog.js'))).toBe(false);
    });

    test('only the test-network client names an order method', () => {
        for (const f of ['scripts/testnet/carry-shadow.js', 'src/testnet/carryshadow.js',
            'src/testnet/startchecks.js']) {
            expect(fs.readFileSync(path.join(ROOT, f), 'utf8'))
                .not.toMatch(/private\/(buy|sell|edit|cancel|close_position)|placeOrder|buy_market|sell_market/);
        }
    });

    test.each([['--preflight'], ['--dry-run']])('%s builds the client without orders and sends none, ' +
        'even with the kill switch file present', async (flag) => {
        const {clock, sleep} = fakeClock(P - HOUR);
        const x = fakeExchange(clock, {position: -100020});
        const exists = jest.fn(() => true);
        expect(await script.main({argv: [flag], env: ENV, deps: Object.assign({}, x.deps,
            {openLog: capture().openLog, exists}), clock, sleep, log: () => {}, days: 1})).toBe(0);
        expect(x.deps.createTestnetClient.mock.calls[0][0].orders).toBe(false);
        expect(orderCalls(x.calls)).toEqual([]);
        expect(exists).not.toHaveBeenCalled();
    });
});
