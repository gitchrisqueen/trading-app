/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner can never send an order (issue #338). The proof is structural, not one run:
 *
 *   1. The whole require graph of scripts/forward/carry-paper.js, followed recursively through every require() in
 *      every module (not only the ones a run reaches), never loads src/deribit.js, the deribit-v2-ws client,
 *      src/engine/livegate.js, a package, or a network module (http, https, net, tls, ...). Every require takes a
 *      string literal, so the graph read from the source is the whole graph. One process module is in it: the frozen
 *      strategy's holdout guard (src/backtest/holdout.js) runs `git rev-parse HEAD`, and that is its only call.
 *   2. No module of that graph holds a `private/` method string, or reads DERIBIT_API_KEY or DERIBIT_API_SECRET.
 *   3. Only the market-data client calls fetch, and it allows only an allowlist of `public/` methods on exactly
 *      www.deribit.com: any other method is refused before any network call.
 *
 * A node child process also loads the runner and lists what it actually loaded, as a cross-check of (1). No network.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const {execFileSync} = require('child_process');

const {createPublicMarketData, PUBLIC_METHODS} = require('../scripts/forward/carry-paper-market');
const {fakeFetch} = require('../__mocks__/carryPaperDoubles');

const ROOT = path.join(__dirname, '..');
const ENTRY = path.join(ROOT, 'scripts', 'forward', 'carry-paper.js');
const FORBIDDEN_FILES = [path.join(ROOT, 'src', 'deribit.js'), path.join(ROOT, 'src', 'engine', 'livegate.js')];
const FORBIDDEN_NAME = /deribit-v2-ws/;
const ALLOWED_BUILTINS = new Set(['fs', 'path', 'crypto', 'os', 'url']);
// The one exception, in frozen backtest code the strategy file loads: the holdout guard reads the commit with git
const PROCESS_EXCEPTION = {file: path.join(ROOT, 'src', 'backtest', 'holdout.js'), builtin: 'child_process'};

/** Strip comments so a word in a comment is neither a require nor a hit. Strings stay. */
function code(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

/** Every require() in a source, as {spec} for a string literal or {dynamic: text} for anything else. */
function requiresOf(src) {
    const found = [];
    const re = /\brequire\s*\(\s*([^)]*)\)/g;
    let m;
    while ((m = re.exec(code(src))) !== null) {
        const lit = /^(['"])([^'"]+)\1$/.exec(m[1].trim());
        found.push(lit ? {spec: lit[2]} : {dynamic: m[1]});
    }
    return found;
}

/** The require graph from `entry`: local files, builtins and packages, plus any non-literal require. */
function graph(entry) {
    const files = new Set();
    const builtins = new Set();
    const builtinsBy = {};
    const packages = new Set();
    const dynamic = [];
    const stack = [entry];
    while (stack.length) {
        const file = stack.pop();
        if (files.has(file)) {
            continue;
        }
        files.add(file);
        if (!file.endsWith('.js')) {
            continue;
        }
        const src = fs.readFileSync(file, 'utf8');
        if (/\bimport\s*\(/.test(code(src)) || /^\s*import\s/m.test(code(src))) {
            dynamic.push(`${file}: import`);
        }
        for (const r of requiresOf(src)) {
            if (r.dynamic !== undefined) {
                dynamic.push(`${file}: require(${r.dynamic})`);
                continue;
            }
            const name = r.spec.replace(/^node:/, '');
            if (Module.builtinModules.includes(name)) {
                builtins.add(name);
                (builtinsBy[name] = builtinsBy[name] || []).push(file);
            } else if (r.spec.startsWith('.') || r.spec.startsWith('/')) {
                stack.push(require.resolve(r.spec, {paths: [path.dirname(file)]}));
            } else {
                packages.add(r.spec);
            }
        }
    }
    return {files: [...files].sort(), builtins: [...builtins].sort(), builtinsBy, packages: [...packages].sort(),
        dynamic};
}

const G = graph(ENTRY);
const rel = (f) => path.relative(ROOT, f);

describe('1. the require graph', () => {
    test('is found: the runner, its modules and the frozen strategy files', () => {
        const names = G.files.map(rel);
        expect(names).toEqual(expect.arrayContaining(['scripts/forward/carry-paper.js',
            'scripts/forward/carry-paper-core.js', 'scripts/forward/carry-paper-checks.js',
            'scripts/forward/carry-paper-market.js', 'scripts/forward/carry-paper-interfaces.js',
            'src/strategies/carry.js', 'src/strategies/tsmom.js']));
    });

    test('every require takes a string literal, and there is no import(), so the graph is complete', () => {
        expect(G.dynamic).toEqual([]);
    });

    test('never loads src/deribit.js, the deribit-v2-ws client or src/engine/livegate.js', () => {
        for (const f of FORBIDDEN_FILES) {
            expect(G.files).not.toContain(f);
        }
        expect(G.files.filter(f => FORBIDDEN_NAME.test(f))).toEqual([]);
        expect(G.packages.filter(p => FORBIDDEN_NAME.test(p))).toEqual([]);
    });

    test('loads no package and no network module: only fs, path, crypto, os and url, and the one exception', () => {
        expect(G.packages).toEqual([]);
        expect(G.builtins.filter(b => !ALLOWED_BUILTINS.has(b))).toEqual([PROCESS_EXCEPTION.builtin]);
        expect(G.builtinsBy[PROCESS_EXCEPTION.builtin]).toEqual([PROCESS_EXCEPTION.file]);
    });

    test('the exception runs only `git rev-parse HEAD`, and no runner module uses a process', () => {
        const src = code(fs.readFileSync(PROCESS_EXCEPTION.file, 'utf8'));
        // A bare call (not a method such as RegExp's .exec) of any child_process function
        expect(src.match(/(?<![.\w])(execFileSync|execFile|execSync|exec|spawnSync|spawn|fork)\s*\(/g))
            .toEqual(['execFileSync(']);
        expect(src).toMatch(/execFileSync\('git', \['rev-parse', 'HEAD'\], \{/);
        expect(src).toMatch(/const \{ execFileSync \} = require\('child_process'\);/);
        for (const f of G.files.filter(x => x.includes(`${path.sep}scripts${path.sep}forward${path.sep}`))) {
            expect(code(fs.readFileSync(f, 'utf8'))).not.toMatch(/child_process|process\.binding|\beval\s*\(/);
        }
    });

    test('the graph reader itself catches what it must: a forbidden require and a dynamic one', () => {
        expect(requiresOf("const d = require('../../src/deribit');")).toEqual([{spec: '../../src/deribit'}]);
        expect(requiresOf('const m = require(name);')).toEqual([{dynamic: 'name'}]);
        expect(requiresOf("// require('https')\nconst x = 1;")).toEqual([]);
        expect(requiresOf("const u = 'https://x'; require('fs');")).toEqual([{spec: 'fs'}]);
    });

    test('cross-check: a node process that loads the runner loads none of the forbidden files or modules', () => {
        const script = `require(${JSON.stringify(ENTRY)});` +
            'process.stdout.write(JSON.stringify(Object.keys(require.cache)));';
        const loaded = JSON.parse(execFileSync(process.execPath, ['-e', script], {cwd: ROOT, encoding: 'utf8',
            env: {PATH: process.env.PATH}}));
        for (const f of FORBIDDEN_FILES) {
            expect(loaded).not.toContain(f);
        }
        expect(loaded.filter(f => FORBIDDEN_NAME.test(f) || /node_modules/.test(f))).toEqual([]);
        // Everything it loaded is in the static graph
        expect(loaded.filter(f => !G.files.includes(f))).toEqual([]);
    });
});

describe('2. no private method and no key in the graph', () => {
    test.each(G.files.map(rel))('%s holds no private/ method string and reads no API key', (file) => {
        const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
        expect(src).not.toMatch(/private\//);
        expect(src).not.toMatch(/DERIBIT_API_KEY|DERIBIT_API_SECRET/);
        expect(src).not.toMatch(/client_credentials|client_secret|public\/auth/);
    });

    test('only the market-data client calls fetch', () => {
        const callers = G.files.filter(f => /\bfetch\s*\(|globalThis\.fetch/.test(code(fs.readFileSync(f, 'utf8'))));
        expect(callers.map(rel)).toEqual(['scripts/forward/carry-paper-market.js']);
    });
});

describe('3. the market-data client: public methods on www.deribit.com only', () => {
    const routes = {
        '/api/v2/public/get_time': 1591084800123,
        '/api/v2/public/get_funding_rate_history': [
            {timestamp: 1591081200000, interest_1h: 0.00001, interest_8h: 0.00008, index_price: 1, prev_index_price: 1},
            {timestamp: 1591084800000, interest_1h: 0.00002, interest_8h: 0.00009, index_price: 1, prev_index_price: 1},
        ],
        '/api/v2/public/get_tradingview_chart_data': {status: 'ok', ticks: [1591084740000], open: [1], high: [1],
            low: [1], close: [10125.5], volume: [1]},
    };

    test('the allowlist is three public/ methods', () => {
        expect(PUBLIC_METHODS).toEqual(['public/get_time', 'public/get_funding_rate_history',
            'public/get_tradingview_chart_data']);
        expect(Object.isFrozen(PUBLIC_METHODS)).toBe(true);
    });

    test.each(['private/buy', 'private/sell', 'private/get_account_summary', 'public/auth', 'public/get_instruments',
        'private/../public/get_time', 'public/get_time?x=1', 'PUBLIC/GET_TIME', '', 'get_time'])(
        '%p is refused before any network call', async (method) => {
            const f = fakeFetch(routes);
            const client = createPublicMarketData({host: 'www.deribit.com', fetchImpl: f});
            await expect(client.call(method, {})).rejects.toThrow(/not an allowed public method/);
            expect(f.urls).toEqual([]);
        });

    test.each(['test.deribit.com', 'www.deribit.com.evil.io', 'WWW.DERIBIT.COM', 'www.deribit.com:443',
        'www.deribit.com.'])('a client for %p cannot be built', (host) => {
        const f = fakeFetch(routes);
        expect(() => createPublicMarketData({host, fetchImpl: f})).toThrow(/must be exactly www\.deribit\.com/);
        expect(f.urls).toEqual([]);
    });

    test('server time, funding rows and the 1-minute close, over https://www.deribit.com/api/v2/public/ only',
        async () => {
            const f = fakeFetch(routes);
            const client = createPublicMarketData({host: 'www.deribit.com', fetchImpl: f});
            expect(await client.getServerTime()).toBe(1591084800123);
            expect(await client.getFundingRows('BTC-PERPETUAL', 1591077600000, 1591084800000)).toEqual([
                {time_ms: 1591081200000, interest_1h: 0.00001}, {time_ms: 1591084800000, interest_1h: 0.00002}]);
            expect(await client.getMinuteClose('BTC-PERPETUAL', 1591084740000)).toBe(10125.5);
            expect(f.urls.every(u => u.startsWith('https://www.deribit.com/api/v2/public/'))).toBe(true);
            expect(f.urls[1]).toContain('start_timestamp=1591077600000');
            expect(f.urls[1]).toContain('end_timestamp=1591084800000');
            expect(f.urls[2]).toContain('resolution=1');
            // No credentials ride along: no header, no auth parameter
            expect(f.inits.every(i => !i || i.headers === undefined)).toBe(true);
            expect(f.urls.some(u => /auth|key|secret|token/i.test(u))).toBe(false);
        });

    test('funding rows outside (from, to], malformed or out of order are dropped or refused', async () => {
        const f = fakeFetch({'/api/v2/public/get_funding_rate_history': [
            {timestamp: 1591077600000, interest_1h: 9},
            {timestamp: 1591084800000, interest_1h: 0.00002},
            {timestamp: 1591081200000, interest_1h: 0.00001},
            {timestamp: 1591081200000, interest_1h: 0.00001},
            {timestamp: 1591082000000, interest_1h: 0.00001},
            {timestamp: 1591088400000, interest_1h: 9},
            {timestamp: 'x', interest_1h: 1},
            {timestamp: 1591084800000 - 3600000 * 2, interest_1h: 'NaN'},
            null,
        ]});
        const client = createPublicMarketData({host: 'www.deribit.com', fetchImpl: f});
        expect(await client.getFundingRows('BTC-PERPETUAL', 1591077600000, 1591084800000)).toEqual([
            {time_ms: 1591081200000, interest_1h: 0.00001}, {time_ms: 1591084800000, interest_1h: 0.00002}]);
    });

    test('a window longer than one request is refused, not truncated', async () => {
        const client = createPublicMarketData({host: 'www.deribit.com', fetchImpl: fakeFetch(routes)});
        await expect(client.getFundingRows('BTC-PERPETUAL', 0, 31 * 24 * 3600000)).rejects.toThrow(/at most/);
        await expect(client.getFundingRows('BTC-PERPETUAL', 10, 5)).rejects.toThrow(/at most|before/);
    });

    test('a missing minute is null; a wrong instrument name is refused', async () => {
        const f = fakeFetch({'/api/v2/public/get_tradingview_chart_data': {status: 'no_data'}});
        const client = createPublicMarketData({host: 'www.deribit.com', fetchImpl: f});
        expect(await client.getMinuteClose('BTC-PERPETUAL', 1591084740000)).toBeNull();
        await expect(client.getMinuteClose('BTC-PERPETUAL&x=1', 0)).rejects.toThrow(/instrument/);
        await expect(client.getFundingRows('btc', 0, 1)).rejects.toThrow(/instrument/);
        await expect(client.getMinuteClose('BTC-PERPETUAL', 1591084740001)).rejects.toThrow(/whole minute/);
    });

    test('exchange errors, HTTP errors and bad bodies are errors, never guesses', async () => {
        const errClient = createPublicMarketData({host: 'www.deribit.com',
            fetchImpl: fakeFetch({'/api/v2/public/get_time': {__error: {code: 13009, message: 'nope'}}})});
        await expect(errClient.getServerTime()).rejects.toThrow(/Deribit error 13009: nope/);
        const http = createPublicMarketData({host: 'www.deribit.com', fetchImpl: fakeFetch({})});
        await expect(http.getServerTime()).rejects.toThrow(/HTTP 404/);
        const bad = createPublicMarketData({host: 'www.deribit.com',
            fetchImpl: fakeFetch({'/api/v2/public/get_time': 'noon'})});
        await expect(bad.getServerTime()).rejects.toThrow(/server time/);
        const badRows = createPublicMarketData({host: 'www.deribit.com',
            fetchImpl: fakeFetch({'/api/v2/public/get_funding_rate_history': {}})});
        await expect(badRows.getFundingRows('BTC-PERPETUAL', 0, 3600000)).rejects.toThrow(/not a list/);
    });

    test('needs a fetch implementation', () => {
        expect(() => createPublicMarketData({host: 'www.deribit.com', fetchImpl: null})).toThrow(/fetch/);
    });
});
