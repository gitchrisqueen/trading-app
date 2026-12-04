/*
 * Copyright (c) 2024. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Data-connector interface used by TradingLogic (`this._DataConnector`).
 *
 * Every method below is called by `src/tradinglogic.js`. A connector (live Deribit, a historical
 * backtest connector, a test fake) must extend this class and override all of them. The base
 * implementations throw so a missing override fails loudly instead of returning undefined.
 *
 * Contract is taken from the caller's usage and from `src/deribit.js`. See
 * `docs/connector-interface.md` for the table with call sites.
 *
 * Plain JS with JSDoc: the Jest Babel config has no Flow preset, so `interface` syntax cannot be used.
 */

/**
 * @typedef {Object} Bar
 * @property {number} time   Bar open time, epoch milliseconds
 * @property {number} open
 * @property {number} high
 * @property {number} low
 * @property {number} close
 */

/**
 * Payload of a bar subscription callback (Deribit `chart.trades.*` channel).
 * `status === 'no_data'` means "ignore this update".
 * @typedef {Object} BarUpdate
 * @property {string} [status]
 * @property {number} tick   Bar open time, epoch milliseconds
 * @property {number} open
 * @property {number} high
 * @property {number} low
 * @property {number} close
 */

/**
 * @typedef {Object} Position
 * @property {number|null} size             0 when flat, null when unknown (no successful read yet, or a failed read)
 * @property {number} floating_profit_loss
 * @property {number} leverage
 */

/**
 * Open order as returned by `getOpenOrders` (Deribit order object, fields the logic reads).
 * @typedef {Object} OpenOrder
 * @property {string} label           `<bracketUid>|<stop|target|entry>`
 * @property {string} order_id
 * @property {string} direction       'buy' | 'sell'
 * @property {number} amount          Size in USD
 * @property {number} [stop_price]
 * @property {number} [price]
 * @property {string} [order_type]
 * @property {string} [order_state]
 */

/**
 * @typedef {Object} OrderTypes
 * @property {string} buylimit
 * @property {string} selllimit
 * @property {string} buystopmarket
 * @property {string} sellstopmarket
 * @property {string} [buymarket]   market entries (the confirmation entry mode, T23); a connector without them
 * @property {string} [sellmarket]  cannot take confirmation entries, which are then not built
 */

/**
 * Names of every method in the interface, in declaration order. Used by contract tests.
 * @type {ReadonlyArray<string>}
 */
const METHOD_NAMES = [
    'init',
    'getInstruments',
    'getOrderTypes',
    'setupPositionSubscriptions',
    'subscribeOrderUpdates',
    'subscribeBars',
    'getBars',
    'getCurrentPriceStored',
    'isLoggedIn',
    'getAccountTotalBTC',
    'getAccountTotal',
    'getPosition',
    'getOpenOrders',
    'placeOrder',
    'cancelByLabel',
    'editStopOrder',
    'closeOpenPosition',
];

function notImplemented(connector, name) {
    return new Error(`${connector.constructor.name}.${name}() not implemented`);
}

class iDataConnector {

    /**
     * Connect, authenticate and load instruments and account data. Must be called before any other method.
     * @returns {Promise<void>}
     */
    async init() {
        throw notImplemented(this, 'init');
    }

    /**
     * Instruments available, keyed by instrument name. Each value carries `volume` and `open_interest`
     * (numbers) which the logic sorts on to pick the most liquid instrument. Valid after `init()`.
     * @returns {Map<string, {volume: number, open_interest: number}>}
     */
    getInstruments() {
        throw notImplemented(this, 'getInstruments');
    }

    /**
     * Order type strings accepted by `placeOrder`.
     * @returns {OrderTypes}
     */
    getOrderTypes() {
        throw notImplemented(this, 'getOrderTypes');
    }

    /**
     * Load the initial position for the instrument and start keeping `getPosition()` and
     * `getCurrentPriceStored()` up to date for it.
     * @param {string} instrument
     * @returns {Promise<void>}
     */
    async setupPositionSubscriptions(instrument) {
        throw notImplemented(this, 'setupPositionSubscriptions');
    }

    /**
     * Subscribe to order updates for the instrument.
     * @param {string} instrument
     * @param {function(Array<Object>): (void|Promise<void>)} onCallback  Called with an array of order
     *        objects whenever an order changes. The logic reads `label`, `order_state`, `filled_amount` and
     *        `direction` of each order to arm and cancel bracket legs, then re-reads open orders.
     * @returns {Promise<void>}
     */
    async subscribeOrderUpdates(instrument, onCallback) {
        throw notImplemented(this, 'subscribeOrderUpdates');
    }

    /**
     * Subscribe to bar updates for one timeframe of the instrument. The callback fires on every
     * update of the forming bar and when a new bar opens.
     * @param {string} instrument
     * @param {string} timeframe  Resolution string, e.g. '1', '60', '1D' (the value passed to `getBars`)
     * @param {function(BarUpdate): (void|Promise<void>)} onCallback
     * @returns {Promise<void>}
     */
    async subscribeBars(instrument, timeframe, onCallback) {
        throw notImplemented(this, 'subscribeBars');
    }

    /**
     * Bars for `[start, stop]` in `resolution` steps. The logic iterates the resolved value with
     * `for (const bar of bars)`, so it must resolve to an array, oldest first, empty when there is no data.
     * @param {string} instrument
     * @param {number} start       Epoch milliseconds
     * @param {number} stop        Epoch milliseconds
     * @param {string} resolution  Timeframe string
     * @returns {Promise<Array<Bar>>}
     */
    async getBars(instrument, start, stop, resolution) {
        throw notImplemented(this, 'getBars');
    }

    /**
     * Last stored price for the instrument (from the ticker subscription), 0 when none is stored.
     * Synchronous.
     * @param {string} instrument
     * @returns {number}
     */
    getCurrentPriceStored(instrument) {
        throw notImplemented(this, 'getCurrentPriceStored');
    }

    /**
     * Whether the connection is authenticated. Synchronous.
     * @returns {boolean}
     */
    isLoggedIn() {
        throw notImplemented(this, 'isLoggedIn');
    }

    /**
     * Account total in BTC: the equity, which already includes the open position's profit and loss (the sizing
     * removes that part itself, see sizing.realisedBalance). Synchronous.
     * @returns {number}
     */
    getAccountTotalBTC() {
        throw notImplemented(this, 'getAccountTotalBTC');
    }

    /**
     * Account total in one settlement currency, with the same meaning as `getAccountTotalBTC` (equity including
     * the open P&L); `getAccountTotal('BTC')` equals `getAccountTotalBTC()`. Synchronous. The engine calls it for
     * an instrument that does not settle in BTC. A currency the connector has no total for is NaN, never 0
     * (`Deribit`, the fake), or throws (`SimBroker` and `HistoricalDataConnector`, for a currency no instrument
     * settles in); the sizing treats NaN as no trade.
     * @param {string} currency  e.g. 'ETH', 'USDC'
     * @returns {number}
     */
    getAccountTotal(currency) {
        throw notImplemented(this, 'getAccountTotal');
    }

    /**
     * Current position for the instrument set up in `setupPositionSubscriptions`. Synchronous.
     * @returns {Position}
     */
    getPosition() {
        throw notImplemented(this, 'getPosition');
    }

    /**
     * Open orders for the instrument.
     * @param {string} instrument
     * @returns {Promise<{result: Array<OpenOrder>}|null>}  The logic reads `['result']`. Resolve `{result: []}` on
     *          none, and null when the request failed: a failed fetch must never look like an empty book.
     */
    async getOpenOrders(instrument) {
        throw notImplemented(this, 'getOpenOrders');
    }

    /**
     * Place one order. Rejects (throws) on exchange error; the logic maps the rejection to a failed order.
     * @param {string} instrument
     * @param {string} orderType     A value from `getOrderTypes()`
     * @param {number|string} orderSizeUSD
     * @param {number|string} price  Limit price, or trigger price for stop-market types
     * @param {string} [label]       `<bracketUid>|<index>`; the last `|` part is the order role. Default "tradingapp"
     * @param {boolean} [reduceOnly] Send the order reduce_only. Protective stop and target legs always pass true.
     * @returns {Promise<void>}
     */
    async placeOrder(instrument, orderType, orderSizeUSD, price, label = "tradingapp") {
        throw notImplemented(this, 'placeOrder');
    }

    /**
     * Cancel open orders carrying the label. Must not reject when nothing matches.
     * @param {string} label
     * @returns {Promise<*>}  Resolve false when the cancel failed; any other value counts as success.
     */
    async cancelByLabel(label) {
        throw notImplemented(this, 'cancelByLabel');
    }

    /**
     * Change size and stop price of an existing stop order. Must not throw for an exchange refusal. Optionally, on a
     * failure, keep the error in `this.lastStopEditError` as {orderId, code, message} for the alert line (issue #252).
     * @param {string} orderId
     * @param {number} orderSizeUSD
     * @param {number} stopPrice
     * @returns {Promise<boolean>}  true when the exchange accepted the edit, false when it failed
     */
    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        throw notImplemented(this, 'editStopOrder');
    }

    /**
     * Close the open position on the instrument at market. Must return a Promise.
     * @param {string} instrument
     * @returns {Promise<*>}  Resolve false when the close failed; any other value counts as accepted.
     */
    async closeOpenPosition(instrument) {
        throw notImplemented(this, 'closeOpenPosition');
    }
}

iDataConnector.METHOD_NAMES = METHOD_NAMES;

module.exports = iDataConnector;
