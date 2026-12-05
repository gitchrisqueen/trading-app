/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The two dependencies the carry paper runner (scripts/forward/carry-paper.js, issue #338) is given, in one place
 * so they can change to match the ledger and funding-reader items of the forward test without touching the runner.
 *
 * The runner reads only the main market's public data and places no order. The market-data client is
 * scripts/forward/carry-paper-market.js; the ledger is a separate item (the forward ledger), and until it lands the
 * runner has no default ledger. Test doubles: __mocks__/carryPaperDoubles.js.
 */

/**
 * Public market data of the main market. Every method reads; none can send an order.
 * @typedef {Object} MarketData
 * @property {function(): Promise<number>} getServerTime
 *           The exchange's clock in epoch ms (`public/get_time`)
 * @property {function(string, number, number): Promise<Array<FundingRow>>} getFundingRows
 *           `(instrument, fromExclusive, toInclusive)`: the hourly rows with fromExclusive < time_ms <= toInclusive,
 *           oldest first (`public/get_funding_rate_history`)
 * @property {function(string, number): Promise<(number|null)>} getMinuteClose
 *           `(instrument, minuteOpenMs)`: the close of the 1-minute bar that opens at minuteOpenMs, or null when the
 *           exchange has no such bar (`public/get_tradingview_chart_data`, resolution 1)
 */

/**
 * One hourly funding row. `time_ms` is the END of the hour it covers, as in the backtest's funding file.
 * @typedef {Object} FundingRow
 * @property {number} time_ms
 * @property {number} interest_1h
 */

/**
 * The forward ledger, as the runner uses it. Append-only and hash-chained; the real one is a separate item.
 * @typedef {Object} Ledger
 * @property {function(string, Object): Object} append   `(kind, record)`; kind is one of LEDGER_KINDS
 * @property {function(): (LedgerLine|null)} firstLine   The attempt's first line; its record holds `point0`
 * @property {function(string): (LedgerLine|null)} last  The newest line of that kind
 * @property {function(): {ok: boolean, line: (number|undefined), reason: (string|undefined)}} verifyChain
 */

/**
 * @typedef {Object} LedgerLine
 * @property {string} kind
 * @property {Object} record
 */

/**
 * How the runner opens the ledger: `(stateDir, {readOnly})`. `readOnly` is true for a `--preflight` run on the
 * attempt's own state folder, which must write nothing there.
 * @typedef {function(string, {readOnly: boolean}): Ledger} OpenLedger
 */

/** The kinds of line the runner appends. */
const LEDGER_KINDS = Object.freeze(['decision', 'paperFill', 'snapshot', 'alert', 'stopped']);

/** Kinds a `--scratch-state` run may never append: it never records a decision. */
const SCRATCH_REFUSED_KINDS = Object.freeze(['decision', 'paperFill']);

const LEDGER_METHODS = Object.freeze(['append', 'firstLine', 'last', 'verifyChain']);
const MARKET_METHODS = Object.freeze(['getServerTime', 'getFundingRows', 'getMinuteClose']);

function assertShape(obj, methods, what) {
    if (!obj || typeof obj !== 'object') {
        throw new Error(`${what} must be an object with ${methods.join(', ')}`);
    }
    for (const m of methods) {
        if (typeof obj[m] !== 'function') {
            throw new Error(`${what} has no ${m}()`);
        }
    }
    return obj;
}

/** @returns {Ledger} */
function assertLedger(ledger) {
    return assertShape(ledger, LEDGER_METHODS, 'the ledger');
}

/** @returns {MarketData} */
function assertMarketData(market) {
    return assertShape(market, MARKET_METHODS, 'the market-data client');
}

/**
 * The ledger a `--scratch-state` run gets: the same ledger, except that a decision or a paper fill is refused.
 * @param {Ledger} ledger
 * @returns {Ledger}
 */
function guardScratchLedger(ledger) {
    return {
        append(kind, record) {
            if (SCRATCH_REFUSED_KINDS.includes(kind)) {
                throw new Error(`scratch state: the runner never records a decision (refused a ${kind} line)`);
            }
            return ledger.append(kind, record);
        },
        firstLine: () => ledger.firstLine(),
        last: (kind) => ledger.last(kind),
        verifyChain: () => ledger.verifyChain(),
    };
}

module.exports = {LEDGER_KINDS, SCRATCH_REFUSED_KINDS, LEDGER_METHODS, MARKET_METHODS, assertLedger,
    assertMarketData, guardScratchLedger};
