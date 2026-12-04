/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Broker interface used by the TradeManager (`src/engine/trademanager.js`, `this.broker`): the order, position
 * and account methods of a data connector, and nothing about market data.
 *
 * These are a subset of `iDataConnector` (`src/interfaces/iDataConnector.js`), with the same signatures and
 * the same contract; read the JSDoc there for each method. Every connector that implements iDataConnector
 * already implements iBroker:
 *
 * - `Deribit` (`src/deribit.js`), the live connector
 * - `SimBroker` (`src/backtest/simbroker.js`), the simulated broker for backtests
 * - `FakeDataConnector` (`__mocks__/fakeDataConnector.js`), the in-memory test fake
 *
 * `__tests__/iBroker.contract.unit.test.js` checks all three, method by method, with the same arity.
 *
 * Optional: `getInitialPosition(instrument)`. When a broker has it, the TradeManager calls it to refresh the
 * position after a market close, before a fill for an untracked or finished bracket acts on the position size, or
 * when the position reads unknown. A failed read must leave the size unknown (null), never a stale value. `Deribit`
 * has it; the others do not need it.
 *
 * Optional: `refreshPositionIfOlderThan(instrument, maxAgeMs)` (issue #169). When a broker has it, the TradeManager
 * calls it once per poll instead of reading an unknown size itself, so a position that is unknown or older than
 * `maxAgeMs` is read again. The same rule holds: a failed read leaves the size unknown. `Deribit` has it; SimBroker's
 * position is always current.
 *
 * Plain JS with JSDoc, like iDataConnector: the base methods throw so a missing override fails loudly.
 */

/**
 * Names of every method in the interface, in declaration order. Used by contract tests.
 * @type {ReadonlyArray<string>}
 */
const METHOD_NAMES = Object.freeze([
    'getOrderTypes',
    'isLoggedIn',
    'getAccountTotalBTC',
    'getAccountTotal',
    'getPosition',
    'getOpenOrders',
    'placeOrder',
    'cancelByLabel',
    'editStopOrder',
    'closeOpenPosition',
]);

function notImplemented(broker, name) {
    return new Error(`${broker.constructor.name}.${name}() not implemented`);
}

class iBroker {

    /**
     * Exchange order-type strings, synchronous.
     * @returns {{buylimit: string, selllimit: string, buystopmarket: string, sellstopmarket: string}}
     */
    getOrderTypes() {
        throw notImplemented(this, 'getOrderTypes');
    }

    /**
     * Whether the connection is authenticated, synchronous.
     * @returns {boolean}
     */
    isLoggedIn() {
        throw notImplemented(this, 'isLoggedIn');
    }

    /**
     * Account total in BTC, synchronous.
     * @returns {number}
     */
    getAccountTotalBTC() {
        throw notImplemented(this, 'getAccountTotalBTC');
    }

    /**
     * Account total in one settlement currency, synchronous; BTC equals `getAccountTotalBTC()`.
     * @param {string} currency
     * @returns {number}
     */
    getAccountTotal(currency) {
        throw notImplemented(this, 'getAccountTotal');
    }

    /**
     * Current position, synchronous. `size` is 0 when flat and null when unknown.
     * @returns {{size: (number|null), floating_profit_loss: number, leverage: number}}
     */
    getPosition() {
        throw notImplemented(this, 'getPosition');
    }

    /**
     * Open orders for the instrument; null when the request failed (never an empty book on failure).
     * @param {string} instrument
     * @returns {Promise<{result: Array<Object>}|null>}
     */
    async getOpenOrders(instrument) {
        throw notImplemented(this, 'getOpenOrders');
    }

    /**
     * Place one order; rejects on an exchange error.
     * @param {string} instrument
     * @param {string} orderType
     * @param {number|string} orderSizeUSD
     * @param {number|string} price
     * @param {string} [label]
     * @param {boolean} [reduceOnly]
     * @returns {Promise<void>}
     */
    async placeOrder(instrument, orderType, orderSizeUSD, price, label = "tradingapp", reduceOnly = false) {
        throw notImplemented(this, 'placeOrder');
    }

    /**
     * Cancel open orders carrying the label; resolves false when the cancel failed.
     * @param {string} label
     * @returns {Promise<*>}
     */
    async cancelByLabel(label) {
        throw notImplemented(this, 'cancelByLabel');
    }

    /**
     * Change size and stop price of an existing stop order; resolves false when the edit failed. Optionally, on a
     * failure, keep the error in `this.lastStopEditError` as {orderId, code, message} for the alert line (issue #252).
     * @param {string} orderId
     * @param {number} orderSizeUSD
     * @param {number} stopPrice
     * @returns {Promise<boolean>}
     */
    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        throw notImplemented(this, 'editStopOrder');
    }

    /**
     * Close the open position at market; resolves false when the close failed.
     * @param {string} instrument
     * @returns {Promise<*>}
     */
    async closeOpenPosition(instrument) {
        throw notImplemented(this, 'closeOpenPosition');
    }
}

iBroker.METHOD_NAMES = METHOD_NAMES;

module.exports = iBroker;
