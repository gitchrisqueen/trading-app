/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The main-market public data reader (issue #343, section 5.3 of the carry forward pre-registration). No network:
 * every call goes to a fake fetch, and the two fixtures are small recorded replies of the public API. Each is the
 * unedited reply of a plain GET of the public method on the main market (the chart reply says `"testnet":false`),
 * cut to a few rows, recorded on 2026-12-05. To refresh one, GET
 * `/api/v2/public/get_tradingview_chart_data` (instrument_name=BTC-PERPETUAL, resolution=1, start_timestamp and
 * end_timestamp in ms) or `/api/v2/public/get_funding_rate_history` (instrument_name, start_timestamp, end_timestamp).
 */

const fs = require('fs');
const path = require('path');

const {createPublicReader, PublicReadError, PUBLIC_METHODS, DEFAULT_TIMEOUT_MS, MAX_ROWS, MAX_BARS_PER_CALL,
    FUNDING_CHUNK_MS} =
    require('../src/forward/publicreader');

const MODULE_FILE = path.join(__dirname, '..', 'src', 'forward', 'publicreader.js');
const HOUR = 3600000;
const MINUTE = 60000;
const chart = require('./fixtures/deribit-public-chart-1m.json');
const funding = require('./fixtures/deribit-public-funding-1h.json');
const T0 = funding.result[0].timestamp;
const TICK0 = chart.result.ticks[0];

/** A fetch double. `reply` is a function (url, init, n) returning {status, body, headers} or throwing. */
function fakeFetch(reply) {
    const calls = [];
    const f = async (url, init) => {
        calls.push({url, init});
        const r = await reply(url, init, calls.length);
        const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
        return {status: r.status === undefined ? 200 : r.status, headers: {get: n => (r.headers || {})[n] || null},
            text: async () => text};
    };
    f.calls = calls;
    return f;
}

const ok = body => ({body});
const reader = (fetchImpl, extra = {}) => createPublicReader({host: 'www.deribit.com', fetchImpl, env: {}, ...extra});
const rpcOk = result => ({body: {jsonrpc: '2.0', result}});

async function thrown(promise) {
    try {
        await promise;
    } catch (err) {
        return err;
    }
    throw new Error('expected the call to throw');
}

describe('shapes (section 5.3)', () => {
    test('serverTime returns {ms} from public/get_time', async () => {
        const f = fakeFetch(() => rpcOk(1764894000123));
        expect(await reader(f).serverTime()).toEqual({ms: 1764894000123});
        expect(f.calls).toHaveLength(1);
        expect(f.calls[0].url).toBe('https://www.deribit.com/api/v2/public/get_time');
    });

    test('serverTime throws when the result is not a positive integer', async () => {
        for (const bad of ['noon', 0, -5, 1.5, null]) {
            const err = await thrown(reader(fakeFetch(() => rpcOk(bad))).serverTime());
            expect(err).toBeInstanceOf(PublicReadError);
            expect(err.retriable).toBe(false);
        }
    });

    test('fundingRows returns {time_ms, interest_1h, interest_8h} oldest first, unchanged, and drops other fields',
        async () => {
            const f = fakeFetch(() => ({body: funding}));
            const rows = await reader(f).fundingRows({fromMs: T0 - HOUR, toMs: T0 + 5 * HOUR});
            expect(rows).toHaveLength(6);
            expect(Object.getOwnPropertyNames(rows[0]).sort()).toEqual(['interest_1h', 'interest_8h', 'time_ms']);
            expect(rows[1]).toEqual({time_ms: funding.result[1].timestamp, interest_1h: funding.result[1].interest_1h,
                interest_8h: funding.result[1].interest_8h});
            expect(rows.map(r => r.time_ms)).toEqual([...rows.map(r => r.time_ms)].sort((a, b) => a - b));
            const url = f.calls[0].url;
            expect(url).toContain('/api/v2/public/get_funding_rate_history?');
            expect(url).toContain('instrument_name=BTC-PERPETUAL');
            expect(url).toContain(`start_timestamp=${T0 - HOUR}`);
            // The exchange's end handling is not relied on: the reader asks 1 ms past toMs, then applies the window
            expect(url).toContain(`end_timestamp=${T0 + 5 * HOUR + 1}`);
        });

    test('fundingRows sorts rows the exchange sent newest first', async () => {
        const f = fakeFetch(() => rpcOk([...funding.result].reverse()));
        const rows = await reader(f).fundingRows({fromMs: T0 - HOUR, toMs: T0 + 5 * HOUR});
        expect(rows.map(r => r.time_ms)).toEqual(funding.result.map(r => r.timestamp));
    });

    test('minuteBars returns {time_ms, open, close} for bars in [fromMs, toMs), oldest first', async () => {
        const f = fakeFetch(() => ({body: chart}));
        const bars = await reader(f).minuteBars({fromMs: TICK0, toMs: TICK0 + 4 * MINUTE});
        expect(bars).toEqual([
            {time_ms: TICK0, open: 93266.5, close: 93292.0},
            {time_ms: TICK0 + MINUTE, open: 93291.5, close: 93289.5},
            {time_ms: TICK0 + 2 * MINUTE, open: 93290.0, close: 93318.0},
            {time_ms: TICK0 + 3 * MINUTE, open: 93318.0, close: 93332.0}]);
        const url = f.calls[0].url;
        expect(url).toContain('/api/v2/public/get_tradingview_chart_data?');
        expect(url).toContain('instrument_name=BTC-PERPETUAL');
        expect(url).toContain('resolution=1');
        // The exchange's end is inclusive, so the reader asks for toMs - 1
        expect(url).toContain(`start_timestamp=${TICK0}`);
        expect(url).toContain(`end_timestamp=${TICK0 + 4 * MINUTE - 1}`);
    });

    test('minuteBars drops a bar that starts at or after toMs or before fromMs', async () => {
        const f = fakeFetch(() => ({body: chart}));
        const bars = await reader(f).minuteBars({fromMs: TICK0 + MINUTE, toMs: TICK0 + 3 * MINUTE});
        expect(bars.map(b => b.time_ms)).toEqual([TICK0 + MINUTE, TICK0 + 2 * MINUTE]);
    });

    test('minuteBars returns [] on no_data and refuses a bar with a number that is not valid', async () => {
        expect(await reader(fakeFetch(() => rpcOk({status: 'no_data'}))).minuteBars({fromMs: 0, toMs: MINUTE}))
            .toEqual([]);
        for (const bad of [null, 0, -1, 'x']) {
            const f = fakeFetch(() => rpcOk({status: 'ok', ticks: [0], open: [1], close: [bad]}));
            const err = await thrown(reader(f).minuteBars({fromMs: 0, toMs: MINUTE}));
            expect(err.code).toBe('bad-shape');
            expect(err.retriable).toBe(false);
        }
    });

    test('minuteBar returns the bar whose ticks equals the minute, with open and close', async () => {
        const f = fakeFetch(() => ({body: chart}));
        expect(await reader(f).minuteBar(TICK0 + 2 * MINUTE)).toEqual(
            {time_ms: TICK0 + 2 * MINUTE, open: 93290.0, close: 93318.0});
        expect(f.calls[0].url).toContain(`start_timestamp=${TICK0 + 2 * MINUTE}`);
        expect(f.calls[0].url).toContain(`end_timestamp=${TICK0 + 3 * MINUTE - 1}`);
    });

    test('minuteBar is null when no bar starts at that minute, with no error', async () => {
        for (const reply of [{status: 'no_data'}, {status: 'ok', ticks: [], open: [], close: []},
            {status: 'ok', ticks: [TICK0 + MINUTE], open: [1], close: [2]}]) {
            expect(await reader(fakeFetch(() => rpcOk(reply))).minuteBar(TICK0)).toBeNull();
        }
    });

    test('minuteBar is null when the close or open is not a finite positive number', async () => {
        for (const bad of [null, 0, -3, 'x', Infinity]) {
            const closeBad = rpcOk({status: 'ok', ticks: [TICK0], open: [1], close: [bad]});
            const openBad = rpcOk({status: 'ok', ticks: [TICK0], open: [bad], close: [1]});
            expect(await reader(fakeFetch(() => closeBad)).minuteBar(TICK0)).toBeNull();
            expect(await reader(fakeFetch(() => openBad)).minuteBar(TICK0)).toBeNull();
        }
    });

    test('minuteBar refuses an argument that is not a whole minute', async () => {
        const f = fakeFetch(() => ({body: chart}));
        for (const bad of [TICK0 + 1, 1.5, '1764834000000', NaN]) {
            expect((await thrown(reader(f).minuteBar(bad))).code).toBe('bad-argument');
        }
        expect(f.calls).toHaveLength(0);
    });
});

describe('fundingRows bounds, validation and de-duplication', () => {
    test('the window is fromMs < time_ms <= toMs: exclusive at fromMs, inclusive at toMs (section 5.3)', async () => {
        const rows = [-1, 0, 1, 2, 3, 4].map(i => ({timestamp: T0 + i * HOUR, interest_1h: i, interest_8h: i}));
        const f = fakeFetch(() => rpcOk(rows));
        const out = await reader(f).fundingRows({fromMs: T0, toMs: T0 + 3 * HOUR});
        expect(out.map(r => r.time_ms)).toEqual([T0 + HOUR, T0 + 2 * HOUR, T0 + 3 * HOUR]);
    });

    test('a 7-day window (t - 7 d, t] holds exactly 168 hourly rows, with the row at t and without the one at t - 7 d',
        async () => {
            const t = T0 + 200 * HOUR;
            const rows = Array.from({length: 400}, (_, i) => ({timestamp: t - 300 * HOUR + i * HOUR,
                interest_1h: 1e-8, interest_8h: 8e-8}));
            const out = await reader(fakeFetch(() => rpcOk(rows))).fundingRows({fromMs: t - 168 * HOUR, toMs: t});
            expect(out).toHaveLength(168);
            expect(out[0].time_ms).toBe(t - 167 * HOUR);
            expect(out[167].time_ms).toBe(t);
        });

    test('a row in the window that is off the hour or has a rate that is not finite makes the call throw', async () => {
        const bads = [
            {timestamp: T0 + HOUR + 1, interest_1h: 1, interest_8h: 1},
            {timestamp: T0 + 4 * HOUR, interest_1h: null, interest_8h: 1},
            {timestamp: T0 + 4 * HOUR, interest_1h: NaN, interest_8h: 1},
            {timestamp: T0 + 4 * HOUR, interest_1h: Infinity, interest_8h: 1},
            {timestamp: T0 + 4 * HOUR, interest_1h: '0.1', interest_8h: 1},
            {timestamp: T0 + 4 * HOUR, interest_1h: 1, interest_8h: null},
            {timestamp: T0 + 4 * HOUR, interest_1h: 1},
            {timestamp: T0 + 4 * HOUR}];
        for (const bad of bads) {
            const good = {timestamp: T0, interest_1h: 1e-7, interest_8h: 8e-7};
            const err = await thrown(reader(fakeFetch(() => rpcOk([good, bad])))
                .fundingRows({fromMs: T0 - HOUR, toMs: T0 + 6 * HOUR}));
            expect(err).toBeInstanceOf(PublicReadError);
            expect(err).toMatchObject({code: 'bad-shape', retriable: false});
        }
    });

    test('a row with no integer timestamp, or that is not an object, makes the call throw', async () => {
        for (const bad of [{timestamp: T0 + 0.5, interest_1h: 1, interest_8h: 1}, {timestamp: String(T0)},
            {interest_1h: 1, interest_8h: 1}, null, 7, 'x']) {
            const err = await thrown(reader(fakeFetch(() => rpcOk([bad])))
                .fundingRows({fromMs: T0 - HOUR, toMs: T0 + HOUR}));
            expect(err).toMatchObject({code: 'bad-shape', retriable: false});
        }
    });

    test('a bad row outside the window is the exchange\'s own end handling and is ignored', async () => {
        const rows = [{timestamp: T0 - HOUR, interest_1h: null, interest_8h: 1},
            {timestamp: T0, interest_1h: 1, interest_8h: 8},
            {timestamp: T0 + 2 * HOUR + 5, interest_1h: 'x', interest_8h: 1}];
        const out = await reader(fakeFetch(() => rpcOk(rows))).fundingRows({fromMs: T0 - HOUR, toMs: T0 + HOUR});
        expect(out).toEqual([{time_ms: T0, interest_1h: 1, interest_8h: 8}]);
    });

    test('duplicate time_ms collapse to the first row seen', async () => {
        const rows = [{timestamp: T0, interest_1h: 1, interest_8h: 8}, {timestamp: T0 + HOUR, interest_1h: 2,
            interest_8h: 16}, {timestamp: T0, interest_1h: 99, interest_8h: 99}];
        const out = await reader(fakeFetch(() => rpcOk(rows))).fundingRows({fromMs: T0 - HOUR, toMs: T0 + HOUR});
        expect(out).toEqual([{time_ms: T0, interest_1h: 1, interest_8h: 8},
            {time_ms: T0 + HOUR, interest_1h: 2, interest_8h: 16}]);
    });

    test('a window longer than 30 days is read in consecutive requests, joined and de-duplicated', async () => {
        const hours = 31 * 24;
        const all = Array.from({length: hours + 1}, (_, i) => ({timestamp: T0 + i * HOUR, interest_1h: i / 1e9,
            interest_8h: i / 1e8}));
        const f = fakeFetch((url) => {
            const start = Number(/start_timestamp=(\d+)/.exec(url)[1]);
            const end = Number(/end_timestamp=(\d+)/.exec(url)[1]);
            expect(end - start).toBeLessThanOrEqual(FUNDING_CHUNK_MS + 1);
            return rpcOk(all.filter(r => r.timestamp >= start && r.timestamp <= end));
        });
        const out = await reader(f).fundingRows({fromMs: T0 - HOUR, toMs: T0 + hours * HOUR});
        expect(f.calls).toHaveLength(2);
        expect(out).toHaveLength(hours + 1);
        expect(out[0].time_ms).toBe(T0);
        expect(out[hours].time_ms).toBe(T0 + hours * HOUR);
    });

    test('a bad window is refused before any request', async () => {
        const f = fakeFetch(() => rpcOk([]));
        const r = reader(f);
        for (const range of [{fromMs: T0 + 1, toMs: T0}, {fromMs: 1.5, toMs: 3}, {fromMs: '1', toMs: 3}, {},
            {fromMs: T0, toMs: T0}, {fromMs: 0, toMs: (MAX_ROWS + 1) * HOUR}, undefined]) {
            expect((await thrown(r.fundingRows(range))).code).toBe('bad-argument');
        }
        expect(f.calls).toHaveLength(0);
    });

    test('a result that is not a list, or holds too many rows, throws', async () => {
        expect((await thrown(reader(fakeFetch(() => rpcOk({}))).fundingRows({fromMs: T0 - HOUR, toMs: T0})))
            .code).toBe('bad-shape');
        const many = Array.from({length: MAX_ROWS + 1}, () => ({}));
        expect((await thrown(reader(fakeFetch(() => rpcOk(many))).fundingRows({fromMs: T0 - HOUR, toMs: T0})))
            .code).toBe('too-large');
    });
});

describe('minuteBars argument and shape checks', () => {
    test('a bad range is refused before any request', async () => {
        const f = fakeFetch(() => ({body: chart}));
        for (const range of [{fromMs: 5, toMs: 5}, {fromMs: 6, toMs: 5}, {fromMs: 0, toMs: (MAX_ROWS + 1) * MINUTE},
            {fromMs: 0.5, toMs: 3}, undefined]) {
            expect((await thrown(reader(f).minuteBars(range))).code).toBe('bad-argument');
        }
        expect(f.calls).toHaveLength(0);
    });

    test('a result of the wrong shape or too many bars throws', async () => {
        const bad = [rpcOk(null), rpcOk({status: 'error'}), rpcOk({status: 'ok', ticks: [0], open: [], close: [1]}),
            rpcOk({status: 'ok', ticks: 'x', open: [], close: []})];
        for (const reply of bad) {
            expect((await thrown(reader(fakeFetch(() => reply)).minuteBars({fromMs: 0, toMs: MINUTE}))).code)
                .toBe('bad-shape');
        }
        const n = MAX_BARS_PER_CALL + 1;
        const many = rpcOk({status: 'ok', ticks: new Array(n).fill(0), open: new Array(n).fill(1),
            close: new Array(n).fill(1)});
        expect((await thrown(reader(fakeFetch(() => many)).minuteBars({fromMs: 0, toMs: MINUTE}))).code)
            .toBe('too-large');
    });

    test('a range of more than 5 000 bars is split into consecutive calls of at most 5 000, then joined', async () => {
        const minutes = 12000;
        const f = fakeFetch((url) => {
            const start = Number(/start_timestamp=(\d+)/.exec(url)[1]);
            const end = Number(/end_timestamp=(\d+)/.exec(url)[1]);
            const ticks = [];
            for (let t = start; t <= end; t += MINUTE) {
                ticks.push(t);
            }
            return rpcOk({status: 'ok', ticks, open: ticks.map(() => 2), close: ticks.map(() => 3)});
        });
        const bars = await reader(f).minuteBars({fromMs: 0, toMs: minutes * MINUTE});
        expect(f.calls).toHaveLength(3);
        expect(bars).toHaveLength(minutes);
        expect(bars[0].time_ms).toBe(0);
        expect(bars[minutes - 1].time_ms).toBe((minutes - 1) * MINUTE);
        const spans = f.calls.map(c => Number(/end_timestamp=(\d+)/.exec(c.url)[1]) -
            Number(/start_timestamp=(\d+)/.exec(c.url)[1]) + 1);
        expect(spans).toEqual([5000 * MINUTE, 5000 * MINUTE, 2000 * MINUTE]);
    });

    test('duplicate ticks collapse to the first bar', async () => {
        const f = fakeFetch(() => rpcOk({status: 'ok', ticks: [0, 0, MINUTE], open: [1, 9, 3], close: [2, 9, 4]}));
        expect(await reader(f).minuteBars({fromMs: 0, toMs: 2 * MINUTE})).toEqual(
            [{time_ms: 0, open: 1, close: 2}, {time_ms: MINUTE, open: 3, close: 4}]);
    });
});

describe('errors: PublicReadError.retriable', () => {
    const cases = [
        ['an RPC error body, too_many_requests', {body: {error: {code: 10028, message: 'too_many_requests'}}}, true,
            'rpc-error'],
        ['an RPC retry_request', {body: {error: {code: 10040, message: 'retry_request'}}}, true, 'rpc-error'],
        ['an RPC temporarily_unavailable', {body: {error: {code: 13028, message: 'x'}}}, true, 'rpc-error'],
        ['an RPC internal error', {body: {error: {code: -32603, message: 'Internal error'}}}, true, 'rpc-error'],
        ['an RPC error that another try cannot fix', {body: {error: {code: 11050, message: 'bad_request'}}}, false,
            'rpc-error'],
        ['HTTP 500', {status: 500, body: 'oops'}, true, 'http-status'],
        ['HTTP 503', {status: 503, body: ''}, true, 'http-status'],
        ['HTTP 429', {status: 429, body: ''}, true, 'http-status'],
        ['HTTP 408', {status: 408, body: ''}, true, 'http-status'],
        ['HTTP 400', {status: 400, body: ''}, false, 'http-status'],
        ['HTTP 404', {status: 404, body: ''}, false, 'http-status'],
        ['a 301 redirect, never followed', {status: 301, body: '', headers: {location: 'https://evil.example/'}}, false,
            'redirect'],
        ['a 302 redirect', {status: 302, body: ''}, false, 'redirect'],
        ['a body that is not JSON', {body: '<html>bad gateway</html>'}, true, 'bad-json'],
        ['a body that is not an object', {body: '5'}, false, 'bad-shape'],
        ['a body with no result', {body: {jsonrpc: '2.0'}}, false, 'bad-shape'],
    ];

    test.each(cases)('%s throws PublicReadError with a boolean retriable', async (name, reply, retriable, code) => {
        const f = fakeFetch(() => reply);
        const err = await thrown(reader(f).serverTime());
        expect(err).toBeInstanceOf(PublicReadError);
        expect(err.name).toBe('PublicReadError');
        expect(err.retriable).toBe(retriable);
        expect(typeof err.retriable).toBe('boolean');
        expect(err.code).toBe(code);
        // No retry inside the reader (section 5.3): one request, then the throw
        expect(f.calls).toHaveLength(1);
    });

    test('a redirect to another host is not followed: fetch is told to leave it, and one request is made', async () => {
        const f = fakeFetch(() => ({status: 301, body: '', headers: {location: 'https://other.example/'}}));
        await thrown(reader(f).serverTime());
        expect(f.calls).toHaveLength(1);
        expect(f.calls[0].init.redirect).toBe('manual');
    });

    test('the body of a refused reply is cancelled so the connection is freed', async () => {
        let cancelled = 0;
        const f = async () => ({status: 503, headers: {get: () => null},
            body: {cancel: async () => { cancelled += 1; }}});
        expect(await thrown(reader(f).serverTime())).toMatchObject({code: 'http-status'});
        const g = async () => ({status: 302, headers: {get: () => null},
            body: {cancel: () => Promise.reject(new Error('x'))}});
        expect(await thrown(reader(g).serverTime())).toMatchObject({code: 'redirect'});
        expect(cancelled).toBe(1);
    });

    test('a network failure throws a retriable PublicReadError', async () => {
        const f = fakeFetch(() => {
            throw new TypeError('fetch failed');
        });
        const err = await thrown(reader(f).serverTime());
        expect(err).toBeInstanceOf(PublicReadError);
        expect(err).toMatchObject({retriable: true, code: 'network'});
    });

    test('a PublicReadError thrown by the fetch implementation passes through unchanged', async () => {
        const own = new PublicReadError('already classified', {retriable: false, code: 'custom'});
        const f = async () => {
            throw own;
        };
        expect(await thrown(reader(f).serverTime())).toBe(own);
    });

    test('the same errors come from every method', async () => {
        const f = fakeFetch(() => ({status: 503, body: ''}));
        const r = reader(f);
        for (const call of [() => r.serverTime(), () => r.fundingRows({fromMs: T0 - HOUR, toMs: T0}),
            () => r.minuteBars({fromMs: 0, toMs: MINUTE}), () => r.minuteBar(0)]) {
            expect(await thrown(call())).toMatchObject({retriable: true, code: 'http-status', status: 503});
        }
    });

    test('a response larger than the limit throws, by its declared size and by its actual size', async () => {
        const declared = fakeFetch(() => ({body: '{}', headers: {'content-length': '5000001'}}));
        expect(await thrown(reader(declared).serverTime())).toMatchObject({retriable: false, code: 'too-large'});
        const actual = fakeFetch(() => ({body: 'x'.repeat(5000001)}));
        expect(await thrown(reader(actual).serverTime())).toMatchObject({retriable: false, code: 'too-large'});
    });

    test('a streamed response over the limit is cancelled and throws', async () => {
        const chunk = new Uint8Array(3000000);
        let cancelled = false;
        const f = async () => ({status: 200, headers: {get: () => null}, body: {getReader: () => {
            let n = 0;
            return {read: async () => (n++ < 3 ? {done: false, value: chunk} : {done: true}),
                cancel: async () => { cancelled = true; }};
        }}});
        expect(await thrown(reader(f).serverTime())).toMatchObject({code: 'too-large'});
        expect(cancelled).toBe(true);
    });

    test('a streamed response is decoded and parsed', async () => {
        const bytes = new TextEncoder().encode(JSON.stringify({result: 1764894000123}));
        const f = async () => ({status: 200, headers: {get: () => null}, body: {getReader: () => {
            let sent = false;
            return {read: async () => (sent ? {done: true} : (sent = true, {done: false, value: bytes})),
                cancel: async () => {}};
        }}});
        expect(await reader(f).serverTime()).toEqual({ms: 1764894000123});
    });

    test('a body that fails while it is read throws a retriable error', async () => {
        const f = async () => ({status: 200, headers: {get: () => null}, text: async () => {
            throw new Error('socket hang up');
        }});
        expect(await thrown(reader(f).serverTime())).toMatchObject({retriable: true, code: 'network'});
    });
});

describe('timeout', () => {
    test('the default timeout is 10 seconds', () => {
        expect(DEFAULT_TIMEOUT_MS).toBe(10000);
    });

    test('a call that outlasts timeoutMs throws a retriable PublicReadError, and the request is aborted', async () => {
        let signal;
        const f = (url, init) => new Promise(() => {
            signal = init.signal;
        });
        const err = await thrown(reader(f, {timeoutMs: 20}).serverTime());
        expect(err).toBeInstanceOf(PublicReadError);
        expect(err).toMatchObject({retriable: true, code: 'timeout'});
        expect(signal.aborted).toBe(true);
    });

    test('an abort the fetch reports itself is still a retriable error', async () => {
        const f = (url, init) => new Promise((resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        });
        expect(await thrown(reader(f, {timeoutMs: 20}).serverTime())).toMatchObject({retriable: true});
    });

    test('timeoutMs is optional, and a bad one is refused when the reader is built', async () => {
        const f = fakeFetch(() => rpcOk(1764894000123));
        expect(await reader(f).serverTime()).toEqual({ms: 1764894000123});
        expect(await reader(f, {timeoutMs: 30000}).serverTime()).toEqual({ms: 1764894000123});
        for (const bad of [0, -1, 1.5, '10', NaN, null]) {
            expect(() => reader(f, {timeoutMs: bad})).toThrow(PublicReadError);
        }
    });

    test('a call that finishes in time leaves no timer behind', async () => {
        jest.useFakeTimers();
        try {
            const f = fakeFetch(() => rpcOk(1764894000123));
            await reader(f, {timeoutMs: 5000}).serverTime();
            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('the public-method allowlist', () => {
    test('is exactly three public methods and is frozen', () => {
        expect(PUBLIC_METHODS).toEqual(['public/get_time', 'public/get_funding_rate_history',
            'public/get_tradingview_chart_data']);
        expect(Object.isFrozen(PUBLIC_METHODS)).toBe(true);
    });

    const b = ['pri', 'vate/'].join('');
    test.each([`${b}buy`, `${b}sell`, `${b}get_account_summary`, `${b}get_time`, 'public/auth',
        'public/get_instruments', 'public/get_index_price', 'public/ticker', 'public/get_time ',
        'public/get_time?x=1', 'public/get_time/..', 'PUBLIC/GET_TIME', 'public/get_time\n', 'get_time',
        '/public/get_time', '', undefined, null, 5, {}, ['public/get_time']])(
        '%p is refused before any request is built', async (method) => {
        const f = fakeFetch(() => rpcOk(1));
        const err = await thrown(reader(f).rpc(method, {}));
        expect(err).toBeInstanceOf(PublicReadError);
        expect(err).toMatchObject({retriable: false, code: 'bad-method'});
        expect(f.calls).toHaveLength(0);
    });

    test('an allowed method goes through rpc and uses the fixed host', async () => {
        const f = fakeFetch(() => rpcOk(1764894000123));
        expect(await reader(f).rpc('public/get_time', {})).toBe(1764894000123);
        expect(f.calls[0].url).toBe('https://www.deribit.com/api/v2/public/get_time');
    });

    test('parameter names and values are encoded, so they cannot add to the path or the query', async () => {
        const f = fakeFetch(() => rpcOk(1));
        await reader(f).rpc('public/get_time', {'a&b=c': 'x/../y?z#w'});
        expect(f.calls[0].url).toBe('https://www.deribit.com/api/v2/public/get_time?a%26b%3Dc=x%2F..%2Fy%3Fz%23w');
    });

    test('no request carries a header, so nothing identifies or authorizes the caller', async () => {
        const f = fakeFetch(() => rpcOk(1764894000123));
        const r = reader(f);
        await r.serverTime();
        for (const c of f.calls) {
            expect(c.init.headers).toBeUndefined();
            expect(Object.getOwnPropertyNames(c.init).sort()).toEqual(['redirect', 'signal']);
        }
    });
});

describe('the host', () => {
    test('exactly www.deribit.com builds a reader', () => {
        expect(() => createPublicReader({host: 'www.deribit.com', fetchImpl: fakeFetch(() => rpcOk(1)), env: {}}))
            .not.toThrow();
    });

    test.each(['test.deribit.com', 'WWW.DERIBIT.COM', 'Www.Deribit.com', 'www.deribit.com:443', 'www.deribit.com.',
        'https://www.deribit.com', 'https://www.deribit.com/', 'www.deribit.com.evil', 'www.deribit.com.evil.io',
        'deribit.com', 'www.deribit.com/', ' www.deribit.com', 'www.deribit.com ', 'www.deribit.com\n', 'evil.com',
        'www.deribit.com@evil.com', 'user@www.deribit.com', '', undefined, null, 5, ['www.deribit.com']])(
        'a reader for %p cannot be built, and no request is made', (host) => {
            const f = fakeFetch(() => rpcOk(1));
            expect(() => createPublicReader({host, fetchImpl: f, env: {}})).toThrow(PublicReadError);
            expect(f.calls).toHaveLength(0);
        });

    test('the host refusal is a non-retriable bad-host error', () => {
        try {
            createPublicReader({host: 'test.deribit.com', env: {}});
        } catch (err) {
            expect(err).toMatchObject({name: 'PublicReadError', retriable: false, code: 'bad-host'});
            return;
        }
        throw new Error('expected a throw');
    });

    test('building with no options throws, not a TypeError', () => {
        expect(() => createPublicReader()).toThrow(PublicReadError);
    });
});

describe('environment and fetch', () => {
    const ENV_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy',
        'all_proxy', 'no_proxy', 'NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED',
        'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

    test.each(ENV_NAMES)('%s set in the environment refuses to build', (name) => {
        expect(() => createPublicReader({host: 'www.deribit.com', fetchImpl: fakeFetch(() => rpcOk(1)),
            env: {[name]: '0'}})).toThrow(/refuses to run/);
    });

    test('a variable set after the reader was built stops the next call', async () => {
        const env = {};
        const f = fakeFetch(() => rpcOk(1764894000123));
        const r = createPublicReader({host: 'www.deribit.com', fetchImpl: f, env});
        await r.serverTime();
        env.HTTPS_PROXY = 'http://127.0.0.1:1';
        expect(await thrown(r.serverTime())).toMatchObject({code: 'bad-env', retriable: false});
        expect(f.calls).toHaveLength(1);
    });

    test('an unrelated variable is fine, and the default environment is the process environment', () => {
        const f = fakeFetch(() => rpcOk(1));
        expect(() => createPublicReader({host: 'www.deribit.com', fetchImpl: f, env: {PATH: '/bin'}})).not.toThrow();
        const saved = {};
        const names = ENV_NAMES;
        names.forEach((n) => { saved[n] = process.env[n]; delete process.env[n]; });
        try {
            expect(() => createPublicReader({host: 'www.deribit.com', fetchImpl: f})).not.toThrow();
            process.env.ALL_PROXY = 'x';
            expect(() => createPublicReader({host: 'www.deribit.com', fetchImpl: f})).toThrow(/ALL_PROXY/);
        } finally {
            names.forEach((n) => {
                if (saved[n] === undefined) {
                    delete process.env[n];
                } else {
                    process.env[n] = saved[n];
                }
            });
        }
    });

    test('the limits are options, and a bad one is refused when the reader is built', async () => {
        const f = fakeFetch(() => rpcOk(1764894000123));
        for (const name of ['timeoutMs', 'maxResponseBytes', 'maxRows', 'maxBarsPerCall']) {
            for (const bad of [0, -1, 1.5, '5', null]) {
                expect(() => reader(f, {[name]: bad})).toThrow(/positive integer/);
            }
        }
        const small = reader(fakeFetch(() => ({body: '{"result":1764894000123}'})), {maxResponseBytes: 10});
        expect((await thrown(small.serverTime())).code).toBe('too-large');
        const few = reader(fakeFetch(() => rpcOk([])), {maxRows: 3});
        expect((await thrown(few.fundingRows({fromMs: 0, toMs: 4 * HOUR}))).code).toBe('bad-argument');
        const bars = reader(fakeFetch(() => rpcOk({status: 'ok', ticks: [0, MINUTE, 2 * MINUTE], open: [1, 1, 1],
            close: [1, 1, 1]})), {maxBarsPerCall: 2});
        expect((await thrown(bars.minuteBars({fromMs: 0, toMs: 2 * MINUTE}))).code).toBe('too-large');
    });

    test('a reader needs a fetch implementation', () => {
        expect(() => createPublicReader({host: 'www.deribit.com', fetchImpl: null, env: {}})).toThrow(/fetch/);
    });

    test('the default is the global fetch', async () => {
        const original = globalThis.fetch;
        const f = fakeFetch(() => rpcOk(1764894000123));
        globalThis.fetch = f;
        try {
            expect(await createPublicReader({host: 'www.deribit.com', env: {}}).serverTime())
                .toEqual({ms: 1764894000123});
            expect(f.calls).toHaveLength(1);
        } finally {
            globalThis.fetch = original;
        }
    });
});

/*
 * The never-orders constraints, as lane A's runner proof reads them (issue #338): the module graph holds no package,
 * no network module, no dynamic require and no import(); it never names src/deribit.js, a ws client or livegate; it
 * holds no private-method string and no credential variable.
 */
describe('static require graph of the reader', () => {
    const strip = src => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
    const source = fs.readFileSync(MODULE_FILE, 'utf8');

    test('the module has no require() and no import: its graph is itself alone', () => {
        const code = strip(source);
        expect(code).not.toMatch(/\brequire\s*\(/);
        expect(code).not.toMatch(/\bimport\s*\(/);
        expect(code).not.toMatch(/^\s*import\s/m);
        expect(code).not.toMatch(/\bmodule\.require\b|\bprocess\.binding\b|\beval\s*\(|new Function\s*\(/);
    });

    test('it names no live client, no ws client, no livegate, no child process and no network module', () => {
        expect(source).not.toMatch(/deribit-v2-ws|livegate|src\/deribit|\.\.\/deribit|child_process/);
        expect(strip(source)).not.toMatch(/['"`](?:node:)?(?:https?|net|tls|dgram|http2|worker_threads)['"`]/);
    });

    test('it holds no private-method string, no auth method and no credential variable', () => {
        expect(source).not.toMatch(new RegExp(['pri', 'vate/'].join('')));
        expect(source).not.toMatch(/DERIBIT_API_KEY|DERIBIT_API_SECRET|client_credentials|client_secret|public\/auth/);
        expect(strip(source)).not.toMatch(/key|secret|token|password|bearer|signature/i);
    });

    test('the only process.env it reads is the environment it checks for proxy and TLS overrides', () => {
        const hits = strip(source).match(/process\.env(?:\.\w+|\[)?/g) || [];
        expect(hits).toEqual(['process.env']);
    });

    test('every URL it can build is https on the one host', () => {
        // The one place a URL is built: a fixed https scheme, the fixed host constant and the API path
        expect(strip(source).match(/https?:\/\/[^\s'"`]*/g)).toEqual(['https://${MARKET_HOST}/api/v2/']);
        expect(strip(source)).not.toMatch(/\bhttp:\/\//);
        expect(source).toMatch(/const MARKET_HOST = 'www\.deribit\.com';/);
    });

    test('the other files this change adds name no host but www.deribit.com', () => {
        const names = fs.readdirSync(path.join(__dirname, 'fixtures')).filter(n => n.startsWith('deribit-public-'));
        expect(names.length).toBe(2);
        for (const n of names) {
            const hosts = fs.readFileSync(path.join(__dirname, 'fixtures', n), 'utf8').match(/https?:\/\/[^\s"']+/g);
            expect(hosts).toBeNull();
        }
    });
});

describe('hardening before the freeze (#353)', () => {
    /** A fetch double that records the abort signal and the number of body cancels. */
    function overCap(makeBody, headers = {get: () => null}) {
        const seen = {signal: null, cancels: 0};
        const f = async (url, init) => {
            seen.signal = init.signal;
            return {status: 200, headers, body: makeBody(seen)};
        };
        return {f, seen};
    }

    test('an over-cap content-length cancels the body and aborts the request before it throws', async () => {
        const {f, seen} = overCap(s => ({cancel: async () => { s.cancels += 1; }}),
            {get: n => (n === 'content-length' ? '5000001' : null)});
        expect(await thrown(reader(f).serverTime())).toMatchObject({retriable: false, code: 'too-large'});
        expect(seen.cancels).toBe(1);
        expect(seen.signal.aborted).toBe(true);
    });

    test('a body whose cancel rejects or throws does not change the over-cap error', async () => {
        for (const cancel of [() => Promise.reject(new Error('x')), () => { throw new Error('y'); }]) {
            const {f, seen} = overCap(() => ({cancel}), {get: () => '5000001'});
            expect(await thrown(reader(f).serverTime())).toMatchObject({retriable: false, code: 'too-large'});
            expect(seen.signal.aborted).toBe(true);
        }
    });

    test('an over-cap content-length with no cancelable body still aborts the request', async () => {
        const {f, seen} = overCap(() => undefined, {get: () => '5000001'});
        expect(await thrown(reader(f).serverTime())).toMatchObject({code: 'too-large'});
        expect(seen.signal.aborted).toBe(true);
    });

    test('a streamed body that passes the cap is cancelled and the request aborted', async () => {
        const chunk = new Uint8Array(3000000);
        const {f, seen} = overCap(s => ({getReader: () => {
            let n = 0;
            return {read: async () => (n++ < 3 ? {done: false, value: chunk} : {done: true}),
                cancel: () => { s.cancels += 1; return Promise.reject(new Error('x')); }};
        }}));
        expect(await thrown(reader(f).serverTime())).toMatchObject({retriable: false, code: 'too-large'});
        expect(seen.cancels).toBe(1);
        expect(seen.signal.aborted).toBe(true);
    });

    test('a body under the cap is not cancelled and the request is not aborted', async () => {
        const {f, seen} = overCap(s => ({cancel: async () => { s.cancels += 1; }, getReader: () => {
            let sent = false;
            return {read: async () => (sent ? {done: true} : (sent = true,
                {done: false, value: new TextEncoder().encode('{"result":1764894000123}')})),
            cancel: async () => { s.cancels += 1; }};
        }}));
        expect(await reader(f).serverTime()).toEqual({ms: 1764894000123});
        expect(seen.cancels).toBe(0);
        expect(seen.signal.aborted).toBe(false);
    });

    test('the RPC error message carries at most 64 characters of the code', async () => {
        const long = 'c'.repeat(5000);
        const err = await thrown(reader(fakeFetch(() => ({body: {error: {code: long}}}))).serverTime());
        expect(err).toMatchObject({code: 'rpc-error', retriable: false});
        expect(err.message).toBe('public/get_time answered a JSON-RPC error (code ' +
            `${JSON.stringify(long).slice(0, 64)})`);
        expect(err.message.length).toBeLessThan(120);
    });

    test('a short code is shown whole and a missing code is still named', async () => {
        const short = await thrown(reader(fakeFetch(() => ({body: {error: {code: 10028}}}))).serverTime());
        expect(short.message).toBe('public/get_time answered a JSON-RPC error (code 10028)');
        const none = await thrown(reader(fakeFetch(() => ({body: {error: {}}}))).serverTime());
        expect(none.message).toBe('public/get_time answered a JSON-RPC error (code undefined)');
    });
});
