/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * A read-only HTTP client of Deribit's test network for the carry shadow (issue #405). It is built only for exactly
 * `test.deribit.com`, so the key it holds can reach no other host. Private calls use HTTP basic authentication with
 * the sub-account's client id and secret, which no message or error ever contains.
 *
 * Its method list holds no order method: part 1 decides and logs only. Orders come with part 2 (#406).
 */

const ORDER_HOST = 'test.deribit.com';
const INSTRUMENT = 'BTC-PERPETUAL';
const METHODS = Object.freeze(['public/get_time', 'public/get_tradingview_chart_data',
    'private/get_account_summary', 'private/get_position']);
const DEFAULT_TIMEOUT_MS = 10000;
const MINUTE_MS = 60000;

/**
 * @param {Object} o
 * @param {string} o.host          must be exactly `test.deribit.com`
 * @param {string} o.clientId
 * @param {string} o.clientSecret
 * @param {number} [o.timeoutMs]
 * @param {function} [o.fetchImpl] default: the global `fetch` (tests only pass another)
 */
function createTestnetClient({host, clientId, clientSecret, timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch} = {}) {
    if (host !== ORDER_HOST) {
        throw new Error(`the test-network client is built only for ${ORDER_HOST}`);
    }
    if (!clientId || !clientSecret) {
        throw new Error('the test-network client needs the client id and secret');
    }
    const auth = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

    async function rpc(method, params = {}) {
        if (!METHODS.includes(method)) {
            throw new Error(`${method} is not on the shadow's method list`);
        }
        const qs = Object.entries(params).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
            .join('&');
        const headers = method.startsWith('private/') ? {Authorization: auth} : {};
        const res = await fetchImpl(`https://${ORDER_HOST}/api/v2/${method}${qs ? `?${qs}` : ''}`,
            {headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs)});
        let body;
        try {
            body = JSON.parse(await res.text());
        } catch (e) {
            throw new Error(`${method}: HTTP ${res.status}, a reply that is not JSON`);
        }
        if (res.status !== 200 || !body || body.error || body.result === undefined) {
            const code = body && body.error ? ` error ${String(body.error.code).slice(0, 16)}` : '';
            throw new Error(`${method}: HTTP ${res.status}${code}`);
        }
        return body.result;
    }

    /** The close of the 1-minute bar starting at `minuteMs`, or null when the exchange has none. */
    async function closeAt(minuteMs) {
        const r = await rpc('public/get_tradingview_chart_data', {instrument_name: INSTRUMENT,
            start_timestamp: minuteMs, end_timestamp: minuteMs + MINUTE_MS - 1, resolution: 1});
        const i = r && Array.isArray(r.ticks) ? r.ticks.indexOf(minuteMs) : -1;
        const close = i >= 0 && Array.isArray(r.close) ? r.close[i] : null;
        return Number.isFinite(close) && close > 0 ? close : null;
    }

    return {
        serverTime: () => rpc('public/get_time'),
        accountSummary: () => rpc('private/get_account_summary', {currency: 'BTC', extended: true}),
        position: () => rpc('private/get_position', {instrument_name: INSTRUMENT}),
        closeAt,
        rpc,
    };
}

module.exports = {createTestnetClient, ORDER_HOST, METHODS, INSTRUMENT};
