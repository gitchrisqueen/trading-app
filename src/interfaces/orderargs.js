/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The argument checks every broker's `placeOrder` makes before it builds a request (issue #258). `Deribit` and
 * `SimBroker` both call `validateOrderArgs`, so a malformed call fails with the same message after the broker's name
 * in a backtest and live, and nothing reaches the exchange. Exchange-side rules (tick size, contract size) stay in
 * each broker.
 *
 * Messages, after the `<broker>: ` prefix:
 *   missing order label
 *   invalid order size <size>: must be a finite number above 0
 *   invalid order price <price> for <orderType>: must be a finite number above 0
 */

/** Market orders carry no price; every other order type does (limit price or stop trigger price). */
const MARKET_TYPE = /^(buy|sell)_market$/;

/** @param {string} orderType @returns {boolean} true when the order type takes a price */
function takesPrice(orderType) {
    return !MARKET_TYPE.test(String(orderType));
}

/**
 * Throw when the label, size or (for a type that takes one) price is malformed. Call after the order type is known
 * to be supported. Numbers may arrive as strings; they are read with `parseFloat`, as the brokers do.
 * @param {string} broker  name for the message prefix, for example 'Deribit' or 'SimBroker'
 * @param {string} orderType
 * @param {number|string} size
 * @param {number|string} price
 * @param {string} label
 */
function validateOrderArgs(broker, orderType, size, price, label) {
    if (typeof label !== 'string' || label.trim() === '') {
        throw new Error(`${broker}: missing order label`);
    }
    if (!(Number.isFinite(parseFloat(size)) && parseFloat(size) > 0)) {
        throw new Error(`${broker}: invalid order size ${size}: must be a finite number above 0`);
    }
    if (takesPrice(orderType) && !(Number.isFinite(parseFloat(price)) && parseFloat(price) > 0)) {
        throw new Error(`${broker}: invalid order price ${price} for ${orderType}: must be a finite number above 0`);
    }
}

module.exports = {validateOrderArgs, takesPrice};
