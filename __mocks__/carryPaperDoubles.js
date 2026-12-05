/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Test doubles for the carry paper runner's injected dependencies (scripts/forward/carry-paper-interfaces.js):
 * an in-memory public market-data client, an in-memory ledger, and a fake `fetch` for the real market-data client.
 * Every call is recorded in `calls`. No network, no files.
 */

const {LEDGER_KINDS} = require('../scripts/forward/carry-paper-interfaces');

/**
 * @param {Object} [options]
 * @param {number} [options.serverTime]  what getServerTime returns (ms)
 * @param {Array<{time_ms: number, interest_1h: number}>} [options.fundingRows]  oldest first
 * @param {Object<number, number>} [options.minuteCloses]  minute open time (ms) -> close
 * @returns {import('../scripts/forward/carry-paper-interfaces').MarketData & {calls: Array<Object>}}
 */
function fakeMarket({serverTime = 0, fundingRows = [], minuteCloses = {}} = {}) {
    const calls = [];
    return {
        calls,
        async getServerTime() {
            calls.push({method: 'getServerTime'});
            return serverTime;
        },
        async getFundingRows(instrument, fromExclusive, toInclusive) {
            calls.push({method: 'getFundingRows', instrument, fromExclusive, toInclusive});
            return fundingRows.filter(r => r.time_ms > fromExclusive && r.time_ms <= toInclusive);
        },
        async getMinuteClose(instrument, minuteOpenMs) {
            calls.push({method: 'getMinuteClose', instrument, minuteOpenMs});
            return Object.prototype.hasOwnProperty.call(minuteCloses, minuteOpenMs) ? minuteCloses[minuteOpenMs] : null;
        },
    };
}

/**
 * In-memory ledger with the proposed interface. `broken: true` makes verifyChain fail.
 * @param {Object} [options]
 * @param {Array<{kind: string, record: Object}>} [options.lines]
 * @param {boolean} [options.broken]
 */
function fakeLedger({lines = [], broken = false} = {}) {
    const calls = [];
    const store = lines.slice();
    return {
        calls,
        lines: store,
        append(kind, record) {
            calls.push({method: 'append', kind});
            if (!LEDGER_KINDS.includes(kind)) {
                throw new Error(`unknown ledger kind ${kind}`);
            }
            store.push({kind, record});
            return {kind, record};
        },
        firstLine() {
            calls.push({method: 'firstLine'});
            return store.length ? store[0] : null;
        },
        last(kind) {
            calls.push({method: 'last', kind});
            for (let i = store.length - 1; i >= 0; i--) {
                if (store[i].kind === kind) {
                    return store[i];
                }
            }
            return null;
        },
        verifyChain() {
            calls.push({method: 'verifyChain'});
            return broken ? {ok: false, line: 2, reason: 'line 2 does not carry the sha256 of line 1'} : {ok: true};
        },
    };
}

/**
 * A fake `fetch` that answers Deribit-shaped JSON from `routes` (path -> result or function(url) -> result).
 * Every requested URL is recorded in `urls`.
 */
function fakeFetch(routes = {}) {
    const urls = [];
    const fn = async (url, init) => {
        urls.push(url);
        fn.inits.push(init);
        const u = new URL(url);
        const route = routes[u.pathname];
        if (route === undefined) {
            return {ok: false, status: 404, json: async () => ({})};
        }
        const result = typeof route === 'function' ? route(u) : route;
        if (result && result.__error) {
            return {ok: true, status: 200, json: async () => ({error: result.__error})};
        }
        return {ok: true, status: 200, json: async () => ({jsonrpc: '2.0', result})};
    };
    fn.urls = urls;
    fn.inits = [];
    return fn;
}

module.exports = {fakeMarket, fakeLedger, fakeFetch};
