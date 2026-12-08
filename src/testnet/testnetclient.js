/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The HTTP client of Deribit's test network for the carry shadow (issues #405 and #406). It is built only for exactly
 * `test.deribit.com`, so the key it holds can reach no other host. Private calls use HTTP basic authentication with
 * the sub-account's client id and secret, which no message or error ever contains.
 *
 * It refuses to be built while a proxy or TLS override is set (the main-market reader's list). Built without
 * `orders: true` (the --preflight and --dry-run modes) it has read methods only. With it, `order` sends a market order
 * of whole 10 USD contracts, asks the live gate (src/engine/livegate.js) before every order, and never buys except
 * reduce-only, so the shadow never goes long. A reply without a field the shadow reads fails with `alert: true`.
 */

const {checkLiveGate} = require('../engine/livegate');

const ORDER_HOST = 'test.deribit.com';
const INSTRUMENT = 'BTC-PERPETUAL';
const CONTRACT_USD = 10;
const METHODS = Object.freeze(['public/get_time', 'public/get_tradingview_chart_data',
    'private/get_account_summary', 'private/get_position', 'private/get_user_trades_by_order']);
const ORDER_METHODS = Object.freeze(['private/buy', 'private/sell']);
/** The same list as src/forward/publicreader.js (section 5.3 of the forward-test doc), mirrored: it is not exported. */
const FORBIDDEN_ENV = Object.freeze(['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy',
    'http_proxy', 'all_proxy', 'no_proxy', 'NODE_OPTIONS', 'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED',
    'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR']);
/** Deribit's codes for a refused key: invalid_credentials, unauthorized, forbidden. */
const AUTH_CODES = Object.freeze([13004, 13009, 13021]);
const DEFAULT_TIMEOUT_MS = 10000;
const MINUTE_MS = 60000;

/** A reply without a field the shadow reads (the field names are from Deribit's documentation, issue #406). */
function shapeError(message) {
    return Object.assign(new Error(`API shape: ${message}`), {alert: true});
}

/**
 * @param {Object} o
 * @param {string} o.host          must be exactly `test.deribit.com`
 * @param {string} o.clientId
 * @param {string} o.clientSecret
 * @param {number} [o.timeoutMs]
 * @param {function} [o.fetchImpl] default: the global `fetch` (tests only pass another)
 * @param {Object} [o.env]         checked for proxy and TLS overrides, default process.env
 * @param {boolean} [o.orders]     true only in the order mode: adds private/buy and private/sell
 */
function createTestnetClient({host, clientId, clientSecret, timeoutMs = DEFAULT_TIMEOUT_MS,
    fetchImpl = globalThis.fetch, env = process.env, orders = false} = {}) {
    if (host !== ORDER_HOST) {
        throw new Error(`the test-network client is built only for ${ORDER_HOST}`);
    }
    if (!clientId || !clientSecret) {
        throw new Error('the test-network client needs the client id and secret');
    }
    for (const name of FORBIDDEN_ENV) {
        if (env[name] !== undefined) {
            throw new Error(`the test-network client refuses to run while ${name} is set`);
        }
    }
    const auth = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
    const methods = orders ? METHODS.concat(ORDER_METHODS) : METHODS;

    async function rpc(method, params = {}) {
        if (!methods.includes(method)) {
            throw new Error(`${method} is not on the shadow's method list`);
        }
        if (ORDER_METHODS.includes(method)) {
            // Asked with an empty environment, so no live-trading setting can open a host other than the test network
            const gate = checkLiveGate(ORDER_HOST, {});
            if (!gate.allowed || !gate.testnet) {
                throw new Error(`${method}: the live gate refused: ${gate.message}`);
            }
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
            body = null;
        }
        if (res.status !== 200 || !body || body.error || body.result === undefined) {
            const code = body && body.error ? body.error.code : undefined;
            const codeText = code === undefined ? '' : ` error ${String(code).slice(0, 16)}`;
            const text = `${method}: HTTP ${res.status}${codeText}`;
            if (method.startsWith('private/') && (res.status === 401 || AUTH_CODES.includes(code))) {
                throw Object.assign(new Error(`${text}; API shape: HTTP basic authentication was refused`),
                    {alert: true});
            }
            throw Object.assign(new Error(body ? text : `${text}, a reply that is not JSON`), {code});
        }
        return body.result;
    }

    async function serverTime() {
        const ms = await rpc('public/get_time');
        if (!Number.isSafeInteger(ms)) {
            throw shapeError('public/get_time has no time');
        }
        return ms;
    }

    async function accountSummary() {
        const r = await rpc('private/get_account_summary', {currency: 'BTC', extended: true});
        for (const field of ['type', 'username']) {
            if (!r || typeof r[field] !== 'string') {
                throw shapeError(`private/get_account_summary has no "${field}"`);
            }
        }
        if (!Number.isFinite(r.equity)) {
            throw shapeError('private/get_account_summary has no numeric "equity"');
        }
        return r;
    }

    async function position() {
        const r = await rpc('private/get_position', {instrument_name: INSTRUMENT});
        if (!r || !Number.isFinite(r.size)) {
            throw shapeError('private/get_position has no numeric "size"');
        }
        return r;
    }

    /** The close of the 1-minute bar starting at `minuteMs`, or null when the exchange has none. */
    async function closeAt(minuteMs) {
        const r = await rpc('public/get_tradingview_chart_data', {instrument_name: INSTRUMENT,
            start_timestamp: minuteMs, end_timestamp: minuteMs + MINUTE_MS - 1, resolution: 1});
        if (r && r.status === 'no_data') {
            return null;
        }
        if (!r || !Array.isArray(r.ticks) || !Array.isArray(r.close)) {
            throw shapeError('public/get_tradingview_chart_data has no "ticks" and "close" arrays (chart data)');
        }
        const i = r.ticks.indexOf(minuteMs);
        const close = i >= 0 ? r.close[i] : null;
        return Number.isFinite(close) && close > 0 ? close : null;
    }

    /**
     * One market order on BTC-PERPETUAL. Returns the exchange's order: {order_id, order_state, filled_amount, ...}.
     * @param {{side: string, amount: number, label: string, reduceOnly: boolean}} o  amount in USD
     */
    async function order({side, amount, label, reduceOnly = false}) {
        if (side !== 'buy' && side !== 'sell') {
            throw new Error(`an order is a buy or sell, got ${JSON.stringify(side)}`);
        }
        if (typeof amount !== 'number' || !Number.isInteger(amount / CONTRACT_USD) || !(amount > 0)) {
            throw new Error(`an order is a whole number of 10 USD contracts above 0, got ${JSON.stringify(amount)}`);
        }
        if (side === 'buy' && reduceOnly !== true) {
            throw new Error('the shadow never goes long: a buy is reduce-only');
        }
        const method = `private/${side}`;
        const r = await rpc(method, {instrument_name: INSTRUMENT, amount, type: 'market', label,
            reduce_only: reduceOnly === true});
        const o = r && r.order;
        if (!o || typeof o.order_id !== 'string' || typeof o.order_state !== 'string' ||
            !Number.isFinite(o.filled_amount)) {
            throw shapeError(`${method} has no order with "order_id", "order_state" and "filled_amount"`);
        }
        return o;
    }

    /** The order's trades: their summed amount (USD) and average price, null with no trade. */
    async function fills(orderId) {
        const r = await rpc('private/get_user_trades_by_order', {order_id: orderId});
        if (!Array.isArray(r) || !r.every(t => t && Number.isFinite(t.amount) && Number.isFinite(t.price))) {
            throw shapeError('private/get_user_trades_by_order has no list of trades with "amount" and "price"');
        }
        const amount = r.reduce((sum, t) => sum + t.amount, 0);
        return {amount, averagePrice: amount > 0 ? r.reduce((sum, t) => sum + t.amount * t.price, 0) / amount : null};
    }

    return {serverTime, accountSummary, position, closeAt, order, fills, rpc};
}

module.exports = {createTestnetClient, ORDER_HOST, METHODS, ORDER_METHODS, FORBIDDEN_ENV, INSTRUMENT, CONTRACT_USD};
