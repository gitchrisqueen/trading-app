/*
 * In-memory fake of the data-connector interface (src/interfaces/iDataConnector.js).
 * Every interface call is recorded in `calls` as {method, args}. State is set through the
 * constructor options or the public fields, and bar/order callbacks are fired with `emitBar()`
 * and `emitOrderUpdate()`, which resolve to whatever the subscribed callback returns.
 */

const iDataConnector = require('../src/interfaces/iDataConnector');

class FakeDataConnector extends iDataConnector {

    /**
     * @param {Object} [options]
     * @param {Map} [options.instruments]  name -> {volume, open_interest}
     * @param {Object} [options.bars]      `${instrument}|${timeframe}` -> array of bars
     * @param {Object} [options.position]
     * @param {Array} [options.openOrders]
     * @param {boolean} [options.loggedIn]
     * @param {number} [options.accountTotalBTC]
     * @param {Object} [options.accountTotals]  currency -> total for getAccountTotal (BTC is accountTotalBTC)
     * @param {Object} [options.instrumentSpec]  what getInstrumentSpec returns (default: BTC-PERPETUAL as Deribit
     *        lists it: inverse, tick 0.5 USD, contract 10 USD, taker fee 0.05%)
     */
    constructor(options = {}) {
        super();
        this.calls = [];
        this.instruments = options.instruments || new Map([['BTC-PERPETUAL', {volume: 1, open_interest: 1}]]);
        this.bars = options.bars || {};
        this.position = options.position || {size: 0, floating_profit_loss: 0, leverage: 1};
        this.openOrders = options.openOrders || [];
        this.loggedIn = options.loggedIn !== undefined ? options.loggedIn : true;
        this.accountTotalBTC = options.accountTotalBTC !== undefined ? options.accountTotalBTC : 1;
        this.accountTotals = options.accountTotals || {};
        this.instrumentSpec = options.instrumentSpec || {
            name: 'BTC-PERPETUAL', inverse: true, tickSize: 0.5, contractSize: 10, settlementCurrency: 'BTC',
            takerFee: 0.0005
        };
        this.prices = new Map();
        this.orderTypes = {
            buylimit: "buy_limit",
            buystopmarket: "buy_stop_market",
            selllimit: "sell_limit",
            sellstopmarket: "sell_stop_market",
            buymarket: "buy_market",
            sellmarket: "sell_market"
        };
        this.barCallbacks = new Map();
        this.orderCallbacks = new Map();
        // Issue #252: {code, message} makes editStopOrder refuse; null accepts
        this.editStopRefusal = options.editStopRefusal || null;
        this.lastStopEditError = null;
    }

    _record(method, args) {
        this.calls.push({method, args: Array.from(args)});
    }

    /** Calls recorded for one method. */
    callsTo(method) {
        return this.calls.filter(c => c.method === method);
    }

    setPrice(instrument, price) {
        this.prices.set(instrument, price);
    }

    async emitBar(instrument, timeframe, update) {
        const cb = this.barCallbacks.get(`${instrument}|${timeframe}`);
        if (cb) {
            return cb(update);
        }
    }

    async emitOrderUpdate(instrument, orders) {
        const cb = this.orderCallbacks.get(instrument);
        if (cb) {
            return cb(orders);
        }
    }

    async init() {
        this._record('init', arguments);
    }

    getInstruments() {
        this._record('getInstruments', arguments);
        return this.instruments;
    }

    getOrderTypes() {
        this._record('getOrderTypes', arguments);
        return this.orderTypes;
    }

    async setupPositionSubscriptions(instrument) {
        this._record('setupPositionSubscriptions', arguments);
    }

    async subscribeOrderUpdates(instrument, onCallback) {
        this._record('subscribeOrderUpdates', arguments);
        this.orderCallbacks.set(instrument, onCallback);
    }

    async subscribeBars(instrument, timeframe, onCallback) {
        this._record('subscribeBars', arguments);
        this.barCallbacks.set(`${instrument}|${timeframe}`, onCallback);
    }

    async getBars(instrument, start, stop, resolution) {
        this._record('getBars', arguments);
        const all = this.bars[`${instrument}|${resolution}`] || [];
        return all.filter(b => b.time >= start && b.time <= stop);
    }

    getCurrentPriceStored(instrument) {
        this._record('getCurrentPriceStored', arguments);
        return this.prices.has(instrument) ? parseFloat(this.prices.get(instrument)) : 0;
    }

    isLoggedIn() {
        this._record('isLoggedIn', arguments);
        return this.loggedIn;
    }

    /** Optional method (not in iDataConnector.METHOD_NAMES): the instrument facts the engine sizes from. */
    getInstrumentSpec(instrument) {
        this._record('getInstrumentSpec', arguments);
        return this.instrumentSpec;
    }

    getAccountTotalBTC() {
        this._record('getAccountTotalBTC', arguments);
        return this.accountTotalBTC;
    }

    /**
     * BTC is accountTotalBTC; any other currency is its accountTotals entry (keys in upper case), NaN when it has
     * none. Matched without regard to case, as Deribit does.
     */
    getAccountTotal(currency) {
        this._record('getAccountTotal', arguments);
        const code = String(currency).toUpperCase();
        if (code === 'BTC') {
            return this.accountTotalBTC;
        }
        return Object.prototype.hasOwnProperty.call(this.accountTotals, code) ? this.accountTotals[code] : NaN;
    }

    getPosition() {
        this._record('getPosition', arguments);
        return this.position;
    }

    async getOpenOrders(instrument) {
        this._record('getOpenOrders', arguments);
        return {result: this.openOrders};
    }

    async placeOrder(instrument, orderType, orderSizeUSD, price, label = "tradingapp") {
        this._record('placeOrder', arguments);
    }

    async cancelByLabel(label) {
        this._record('cancelByLabel', arguments);
    }

    /**
     * Resolves true: the fake accepts every edit (iDataConnector: false would mean the edit failed). With
     * `editStopRefusal` set to {code, message}, it refuses instead: resolves false and keeps the error in
     * `lastStopEditError` with the order id, as the Deribit connector does (issue #252).
     */
    async editStopOrder(orderId, orderSizeUSD, stopPrice) {
        this._record('editStopOrder', arguments);
        if (this.editStopRefusal) {
            this.lastStopEditError = Object.assign({orderId: orderId}, this.editStopRefusal);
            return false;
        }
        this.lastStopEditError = null;
        return true;
    }

    async closeOpenPosition(instrument) {
        this._record('closeOpenPosition', arguments);
    }
}

module.exports = FakeDataConnector;
