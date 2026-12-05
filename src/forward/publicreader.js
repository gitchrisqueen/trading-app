/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The main-market public data reader for the carry paper forward test (issue #343, section 5.3 of
 * docs/go-no-go/forward-test-carry-testnet.md).
 *
 * A read-only client of Deribit's public API on exactly `www.deribit.com`. It places no order, signs nothing, sends
 * no authorization header and reads no credential. It loads no module at all: the network call is the global
 * `fetch`, which a caller (or a test) can replace with `fetchImpl`.
 *
 * Fixed behaviour:
 * - Methods: only `public/get_time`, `public/get_funding_rate_history` and `public/get_tradingview_chart_data`,
 *   matched by exact string equality. Any other method is refused before a request is built.
 * - Host: exactly `www.deribit.com`. A lookalike, another case, a port, a trailing dot, a scheme and any other
 *   string are refused when the reader is built.
 * - Retries: none. Section 5.3 puts retries and deadlines in the runner (section 1.5). Every failed call makes one
 *   request and throws a PublicReadError. The reader never returns a guessed, stale or partial value.
 * - Timeout: 10 000 ms by default (`timeoutMs` is optional). Response limit 5 000 000 bytes. At most 20 000 rows (or
 *   bars) a call.
 * - A redirect (a 3xx reply) is a non-retriable error and is never followed.
 * - It refuses to be built or used while a proxy or TLS override variable is set in its environment.
 *
 * @typedef {Object} FundingRow
 * @property {number} time_ms       the exchange's `timestamp`: epoch ms on a whole hour
 * @property {number} interest_1h   the exchange's `interest_1h`, a fraction per hour, unchanged
 * @property {number} interest_8h   the exchange's `interest_8h`, unchanged
 *
 * @typedef {Object} MinuteBar
 * @property {number} time_ms       the bar's start (the exchange's `ticks` value), epoch ms
 * @property {number} open
 * @property {number} close
 */

const MARKET_HOST = 'www.deribit.com';
const INSTRUMENT = 'BTC-PERPETUAL';

/** The only methods the reader may call. */
const PUBLIC_METHODS = Object.freeze(['public/get_time', 'public/get_funding_rate_history',
    'public/get_tradingview_chart_data']);

const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_RESPONSE_BYTES = 5000000;
const MAX_ROWS = 20000;
// One funding request covers at most 30 days; a longer window is read in consecutive requests of this size
const FUNDING_CHUNK_MS = 30 * 24 * HOUR_MS;
// Environment variables whose presence would route or weaken the https call. Both cases are checked.
const FORBIDDEN_ENV = Object.freeze(['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED',
    'NODE_EXTRA_CA_CERTS']);
// Exchange error codes worth another try by the runner: too_many_requests and an internal error
const RETRIABLE_RPC_CODES = Object.freeze([10028, -32603]);

/** A failed public read. `retriable` tells the runner whether another try can help. */
class PublicReadError extends Error {
    /**
     * @param {string} message
     * @param {Object} info
     * @param {boolean} info.retriable
     * @param {string} info.code     a short machine word: timeout, http-status, redirect, rpc-error, bad-shape ...
     * @param {number} [info.status] the HTTP status, when there was one
     */
    constructor(message, {retriable, code, status} = {}) {
        super(message);
        this.name = 'PublicReadError';
        this.retriable = retriable === true;
        this.code = code || 'error';
        if (status !== undefined) {
            this.status = status;
        }
    }
}

function fail(message, code, retriable = false, status) {
    return new PublicReadError(message, {retriable, code, status});
}

/** Throws unless `host` is exactly `www.deribit.com`: no case change, port, dot, scheme or lookalike. */
function assertHost(host) {
    if (typeof host !== 'string' || host !== MARKET_HOST) {
        throw fail(`the host must be exactly ${MARKET_HOST}`, 'bad-host');
    }
    return host;
}

function assertEnv(env) {
    for (const name of FORBIDDEN_ENV) {
        if (env[name] !== undefined || env[name.toLowerCase()] !== undefined) {
            throw fail(`the reader refuses to run while ${name} is set`, 'bad-env');
        }
    }
}

function isFinitePositive(v) {
    return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function assertInt(name, v) {
    if (!Number.isSafeInteger(v)) {
        throw fail(`${name} must be an integer number of milliseconds`, 'bad-argument');
    }
}

/** Read a response body as text, refusing past maxBytes. */
async function readBody(res, maxBytes) {
    const hasHeaders = res.headers && typeof res.headers.get === 'function';
    const declared = hasHeaders ? Number(res.headers.get('content-length')) : NaN;
    if (Number.isFinite(declared) && declared > maxBytes) {
        throw fail(`the response is larger than ${maxBytes} bytes`, 'too-large');
    }
    let text;
    if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let size = 0;
        text = '';
        for (;;) {
            const {done, value} = await reader.read();
            if (done) {
                break;
            }
            size += value.byteLength;
            if (size > maxBytes) {
                await reader.cancel();
                throw fail(`the response is larger than ${maxBytes} bytes`, 'too-large');
            }
            text += decoder.decode(value, {stream: true});
        }
        text += decoder.decode();
    } else {
        text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > maxBytes) {
            throw fail(`the response is larger than ${maxBytes} bytes`, 'too-large');
        }
    }
    return text;
}

/**
 * Build a reader.
 *
 * @param {Object} options
 * @param {string} options.host            must be exactly `www.deribit.com`
 * @param {number} [options.timeoutMs]     one request's deadline in ms, default 10 000
 * @param {function(string, Object): Promise<Object>} [options.fetchImpl]  default: the global `fetch`
 * @param {Object} [options.env]           the environment to check for proxy and TLS overrides, default process.env
 * @returns {{serverTime: function(): Promise<{ms: number}>,
 *   fundingRows: function({fromMs: number, toMs: number}): Promise<FundingRow[]>,
 *   minuteBars: function({fromMs: number, toMs: number}): Promise<MinuteBar[]>,
 *   minuteBar: function(number): Promise<?MinuteBar>,
 *   rpc: function(string, Object): Promise<*>}}
 */
function createPublicReader({host, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch,
    env = process.env} = {}) {
    assertHost(host);
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
        throw fail('timeoutMs must be a positive integer', 'bad-argument');
    }
    if (typeof fetchImpl !== 'function') {
        throw fail('the reader needs a fetch implementation', 'bad-argument');
    }
    assertEnv(env);
    const base = `https://${MARKET_HOST}/api/v2/`;

    /** One guarded request. Returns the JSON-RPC `result`. */
    async function rpc(method, params = {}) {
        if (typeof method !== 'string' || !PUBLIC_METHODS.includes(method)) {
            throw fail('the method is not on the public allowlist', 'bad-method');
        }
        assertEnv(env);
        const qs = Object.entries(params)
            .map(([name, value]) => `${encodeURIComponent(name)}=${encodeURIComponent(String(value))}`).join('&');
        const url = base + method + (qs ? `?${qs}` : '');
        const controller = new AbortController();
        let timer;
        const deadline = new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                controller.abort();
                reject(fail(`${method} timed out after ${timeoutMs} ms`, 'timeout', true));
            }, timeoutMs);
        });
        const work = (async () => {
            let res;
            try {
                res = await fetchImpl(url, {signal: controller.signal, redirect: 'manual'});
            } catch (err) {
                if (err instanceof PublicReadError) {
                    throw err;
                }
                throw fail(`${method} could not be reached`, 'network', true);
            }
            return parse(method, res);
        })();
        // `work` may reject after the deadline already won: keep that from being an unhandled rejection
        work.catch(() => {});
        try {
            return await Promise.race([work, deadline]);
        } finally {
            clearTimeout(timer);
        }
    }

    async function parse(method, res) {
        const status = res.status;
        if (status >= 300 && status < 400) {
            throw fail(`${method} answered with a redirect (HTTP ${status}), which is not followed`, 'redirect',
                false, status);
        }
        if (!(status >= 200 && status < 300)) {
            const retriable = status === 408 || status === 429 || status >= 500;
            throw fail(`${method} answered HTTP ${status}`, 'http-status', retriable, status);
        }
        let text;
        try {
            text = await readBody(res, MAX_RESPONSE_BYTES);
        } catch (err) {
            if (err instanceof PublicReadError) {
                throw err;
            }
            throw fail(`${method} body could not be read`, 'network', true);
        }
        let body;
        try {
            body = JSON.parse(text);
        } catch (err) {
            throw fail(`${method} answered a body that is not JSON`, 'bad-json', true, status);
        }
        if (body === null || typeof body !== 'object') {
            throw fail(`${method} answered a body that is not an object`, 'bad-shape');
        }
        if (body.error !== undefined && body.error !== null) {
            const code = body.error.code;
            const retriable = RETRIABLE_RPC_CODES.includes(code);
            throw fail(`${method} answered a JSON-RPC error (code ${JSON.stringify(code)})`, 'rpc-error', retriable);
        }
        if (body.result === undefined) {
            throw fail(`${method} answered no result`, 'bad-shape');
        }
        return body.result;
    }

    /**
     * Server time from `public/get_time`.
     * @returns {Promise<{ms: number}>} a positive integer, epoch ms
     */
    async function serverTime() {
        const ms = await rpc('public/get_time');
        if (!Number.isSafeInteger(ms) || ms <= 0) {
            throw fail('public/get_time answered no server time', 'bad-shape');
        }
        return {ms};
    }

    async function fundingChunk(fromMs, toMs, into) {
        const result = await rpc('public/get_funding_rate_history', {instrument_name: INSTRUMENT,
            start_timestamp: fromMs, end_timestamp: toMs});
        if (!Array.isArray(result)) {
            throw fail('public/get_funding_rate_history answered a result that is not a list', 'bad-shape');
        }
        if (result.length > MAX_ROWS) {
            throw fail(`public/get_funding_rate_history answered more than ${MAX_ROWS} rows`, 'too-large');
        }
        for (const r of result) {
            if (r === null || typeof r !== 'object' || !Number.isSafeInteger(r.timestamp) ||
                r.timestamp % HOUR_MS !== 0 || r.timestamp < fromMs || r.timestamp > toMs ||
                typeof r.interest_1h !== 'number' || !Number.isFinite(r.interest_1h) ||
                typeof r.interest_8h !== 'number' || !Number.isFinite(r.interest_8h)) {
                continue;
            }
            // The first row seen for an hour stands
            if (!into.has(r.timestamp)) {
                into.set(r.timestamp, {time_ms: r.timestamp, interest_1h: r.interest_1h, interest_8h: r.interest_8h});
            }
        }
    }

    /**
     * Hourly funding rows of BTC-PERPETUAL from `public/get_funding_rate_history`, oldest first.
     *
     * The bounds are INCLUSIVE at both ends: a row is returned when `fromMs <= time_ms <= toMs`. This reader is the
     * one layer that cleans the data: it drops a row whose `time_ms` is not an integer on a whole hour, or whose
     * `interest_1h` or `interest_8h` is not a finite number, and it collapses duplicate `time_ms` to the first row
     * seen. The caller can trust the output. A window longer than 30 days is read in consecutive requests of at most
     * 30 days; a window of more than 20 000 hours is refused.
     *
     * @param {{fromMs: number, toMs: number}} range
     * @returns {Promise<FundingRow[]>}
     */
    async function fundingRows({fromMs, toMs} = {}) {
        assertInt('fromMs', fromMs);
        assertInt('toMs', toMs);
        if (fromMs > toMs) {
            throw fail('fromMs must not be after toMs', 'bad-argument');
        }
        if ((toMs - fromMs) / HOUR_MS >= MAX_ROWS) {
            throw fail(`a funding window is at most ${MAX_ROWS} hours`, 'bad-argument');
        }
        const rows = new Map();
        for (let start = fromMs; start <= toMs; start += FUNDING_CHUNK_MS) {
            await fundingChunk(start, Math.min(toMs, start + FUNDING_CHUNK_MS - 1), rows);
        }
        return [...rows.values()].sort((a, b) => a.time_ms - b.time_ms);
    }

    /** The raw bars (ticks, open, close) the exchange returned for the bars that start in [fromMs, toMs). */
    async function rawBars(fromMs, toMs) {
        const result = await rpc('public/get_tradingview_chart_data', {instrument_name: INSTRUMENT,
            start_timestamp: fromMs, end_timestamp: toMs - 1, resolution: 1});
        if (result === null || typeof result !== 'object') {
            throw fail('public/get_tradingview_chart_data answered a result that is not an object', 'bad-shape');
        }
        if (result.status === 'no_data') {
            return [];
        }
        const {ticks, open, close} = result;
        if (result.status !== 'ok' || !Array.isArray(ticks) || !Array.isArray(open) || !Array.isArray(close) ||
            open.length !== ticks.length || close.length !== ticks.length) {
            throw fail('public/get_tradingview_chart_data answered a result of the wrong shape', 'bad-shape');
        }
        if (ticks.length > MAX_ROWS) {
            throw fail(`public/get_tradingview_chart_data answered more than ${MAX_ROWS} bars`, 'too-large');
        }
        const bars = new Map();
        ticks.forEach((t, i) => {
            // The exchange's end is inclusive and its start may be rounded: keep only bars that start in the range
            if (typeof t === 'number' && t >= fromMs && t < toMs && !bars.has(t)) {
                bars.set(t, {time_ms: t, open: open[i], close: close[i]});
            }
        });
        return [...bars.values()].sort((a, b) => a.time_ms - b.time_ms);
    }

    /**
     * 1-minute bars of BTC-PERPETUAL that start in `[fromMs, toMs)` (the end is exclusive), oldest first, from
     * `public/get_tradingview_chart_data`. A bar the exchange did not return is not returned. The reader asks the
     * exchange for `toMs - 1`, because the exchange's end is inclusive. Only `time_ms`, `open` and `close` are
     * passed on. A bar with a non-finite or non-positive number, or a `time_ms` that is not an integer, throws.
     *
     * @param {{fromMs: number, toMs: number}} range
     * @returns {Promise<MinuteBar[]>}
     */
    async function minuteBars({fromMs, toMs} = {}) {
        assertInt('fromMs', fromMs);
        assertInt('toMs', toMs);
        if (fromMs >= toMs) {
            throw fail('fromMs must be before toMs', 'bad-argument');
        }
        if ((toMs - fromMs) / MINUTE_MS > MAX_ROWS) {
            throw fail(`a bar window is at most ${MAX_ROWS} minutes`, 'bad-argument');
        }
        const bars = await rawBars(fromMs, toMs);
        for (const b of bars) {
            if (!Number.isSafeInteger(b.time_ms) || !isFinitePositive(b.open) || !isFinitePositive(b.close)) {
                throw fail('public/get_tradingview_chart_data answered a bar with a number that is not valid',
                    'bad-shape');
            }
        }
        return bars;
    }

    /**
     * The one 1-minute bar that starts at `minuteOpenMs`, matched on the exchange's `ticks` value, or `null` when
     * there is none or its open or close is not a finite positive number. No bar is not an error.
     *
     * @param {number} minuteOpenMs  a whole minute, epoch ms
     * @returns {Promise<?MinuteBar>}
     */
    async function minuteBar(minuteOpenMs) {
        assertInt('minuteOpenMs', minuteOpenMs);
        if (minuteOpenMs % MINUTE_MS !== 0) {
            throw fail('minuteOpenMs must be a whole minute', 'bad-argument');
        }
        const bars = await rawBars(minuteOpenMs, minuteOpenMs + MINUTE_MS);
        const bar = bars.find(b => b.time_ms === minuteOpenMs);
        if (!bar || !isFinitePositive(bar.open) || !isFinitePositive(bar.close)) {
            return null;
        }
        return bar;
    }

    return {serverTime, fundingRows, minuteBars, minuteBar, rpc};
}

module.exports = {createPublicReader, PublicReadError, PUBLIC_METHODS, MARKET_HOST, INSTRUMENT, DEFAULT_TIMEOUT_MS,
    MAX_RESPONSE_BYTES, MAX_ROWS, FUNDING_CHUNK_MS};
