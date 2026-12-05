/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry paper runner's only network surface: a read-only client for the main market's public API.
 *
 * - It is built for exactly one host, www.deribit.com, and refuses any other string (a lookalike, another case, a
 *   port, a trailing dot, a scheme).
 * - It calls only the methods in PUBLIC_METHODS. Any other method is refused before any request is made.
 * - It sends no credential: no header, no auth parameter. It holds no key and reads no key variable.
 *
 * The endpoints and field mappings are the ones scripts/data/fetch-deribit-history.js uses for the funding file the
 * carry rule was built and judged on: `get_funding_rate_history` (`timestamp` -> time_ms, `interest_1h`) and
 * `get_tradingview_chart_data` at resolution 1.
 */

const {checkHost, MARKET_HOST} = require('./carry-paper-checks');

/** The only methods this client may call. */
const PUBLIC_METHODS = Object.freeze(['public/get_time', 'public/get_funding_rate_history',
    'public/get_tradingview_chart_data']);

const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
// One request returns at most 744 hourly rows; the runner asks for 7 days (168)
const MAX_FUNDING_WINDOW_MS = 30 * 24 * HOUR_MS;
const INSTRUMENT = /^[A-Z]{2,10}(_[A-Z]{2,10})?-PERPETUAL$/;
const TIMEOUT_MS = 30000;

function assertInstrument(instrument) {
    if (typeof instrument !== 'string' || !INSTRUMENT.test(instrument)) {
        throw new Error(`instrument ${JSON.stringify(instrument)} is not a perpetual name`);
    }
}

/**
 * @param {Object} options
 * @param {string} options.host  must be exactly www.deribit.com
 * @param {function(string, Object): Promise<Object>} [options.fetchImpl]  defaults to the global fetch
 * @returns {import('./carry-paper-interfaces').MarketData & {call: function(string, Object): Promise<*>}}
 */
function createPublicMarketData({host, fetchImpl = globalThis.fetch} = {}) {
    const h = checkHost(host);
    if (!h.ok) {
        throw new Error(h.reason);
    }
    if (typeof fetchImpl !== 'function') {
        throw new Error('the market-data client needs a fetch implementation');
    }
    const base = `https://${MARKET_HOST}/api/v2/`;

    async function call(method, params) {
        if (!PUBLIC_METHODS.includes(method)) {
            throw new Error(`${JSON.stringify(method)} is not an allowed public method`);
        }
        const qs = new URLSearchParams(params || {}).toString();
        const url = base + method + (qs ? `?${qs}` : '');
        const res = await fetchImpl(url, {signal: AbortSignal.timeout(TIMEOUT_MS)});
        if (!res.ok) {
            throw new Error(`HTTP ${res.status} for ${method}`);
        }
        const body = await res.json();
        if (body && body.error) {
            throw new Error(`Deribit error ${body.error.code}: ${body.error.message}`);
        }
        return body ? body.result : undefined;
    }

    async function getServerTime() {
        const t = await call('public/get_time', {});
        if (!Number.isInteger(t) || t <= 0) {
            throw new Error(`public/get_time returned no server time (${JSON.stringify(t)})`);
        }
        return t;
    }

    async function getFundingRows(instrument, fromExclusive, toInclusive) {
        assertInstrument(instrument);
        if (!(toInclusive > fromExclusive) || toInclusive - fromExclusive > MAX_FUNDING_WINDOW_MS) {
            throw new Error(`a funding window must end after it starts and span at most ${MAX_FUNDING_WINDOW_MS} ms`);
        }
        const result = await call('public/get_funding_rate_history', {instrument_name: instrument,
            start_timestamp: String(fromExclusive), end_timestamp: String(toInclusive)});
        if (!Array.isArray(result)) {
            throw new Error('public/get_funding_rate_history returned not a list');
        }
        const byTime = new Map();
        for (const r of result) {
            if (!r || !Number.isInteger(r.timestamp) || r.timestamp % HOUR_MS !== 0 ||
                typeof r.interest_1h !== 'number' || !Number.isFinite(r.interest_1h)) {
                continue;
            }
            if (r.timestamp > fromExclusive && r.timestamp <= toInclusive) {
                byTime.set(r.timestamp, {time_ms: r.timestamp, interest_1h: r.interest_1h});
            }
        }
        return [...byTime.values()].sort((a, b) => a.time_ms - b.time_ms);
    }

    async function getMinuteClose(instrument, minuteOpenMs) {
        assertInstrument(instrument);
        if (!Number.isInteger(minuteOpenMs) || minuteOpenMs % MINUTE_MS !== 0) {
            throw new Error(`${minuteOpenMs} is not a whole minute`);
        }
        const result = await call('public/get_tradingview_chart_data', {instrument_name: instrument,
            start_timestamp: String(minuteOpenMs), end_timestamp: String(minuteOpenMs), resolution: '1'});
        if (!result || result.status === 'no_data' || !Array.isArray(result.ticks) || !Array.isArray(result.close)) {
            return null;
        }
        const i = result.ticks.indexOf(minuteOpenMs);
        const close = i >= 0 ? result.close[i] : undefined;
        return typeof close === 'number' && Number.isFinite(close) && close > 0 ? close : null;
    }

    return {call, getServerTime, getFundingRows, getMinuteClose};
}

module.exports = {createPublicMarketData, PUBLIC_METHODS, MAX_FUNDING_WINDOW_MS};
