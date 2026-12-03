/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Candle helpers: bar body and range, boring and exciting bars, the base extremes, and the Average True Range.
// Pure functions: the input is a bar `{time, open, high, low, close}` or a base (an array of bars).
// Moved from `src/charthelper.js` (task T17) with the same results; `ChartHelper` now calls these.

const {DEFAULT_PARAMS} = require('./params');

/**
 * Lowest low of the base.
 * @param {Array<Object>} base
 * @returns {number}
 */
function getMinBaseLow(base) {
    return parseFloat(base.reduce((min, bar) => Math.min(bar.low, min), base[0].low));
}

/**
 * Lowest open or close of the base.
 * @param {Array<Object>} base
 * @returns {number}
 */
function getMinBaseBody(base) {
    return parseFloat(base.reduce(
        (min, bar) => Math.min(bar.open, bar.close) < min ? Math.min(bar.open, bar.close) : min,
        Math.min(base[0].open, base[0].close)));
}

/**
 * Highest high of the base.
 * @param {Array<Object>} base
 * @returns {number}
 */
function getMaxBaseHigh(base) {
    return parseFloat(base.reduce((max, bar) => Math.max(bar.high, max), base[0].high));
}

/**
 * Highest open or close of the base.
 * @param {Array<Object>} base
 * @returns {number}
 */
function getMaxBaseBody(base) {
    return parseFloat(base.reduce(
        (max, bar) => Math.max(bar.open, bar.close) > max ? Math.max(bar.open, bar.close) : max,
        Math.max(base[0].open, base[0].close)));
}

/**
 * Half way between the highest and the lowest body of the base.
 * @param {Array<Object>} base
 * @returns {number}
 */
function getBaseBodyMid(base) {
    return parseFloat((getMaxBaseBody(base) + getMinBaseBody(base)) / 2);
}

/**
 * Absolute difference between open and close.
 * @param {Object} bar
 * @returns {number}
 */
function getBarBody(bar) {
    return parseFloat(Math.abs(bar.open - bar.close));
}

/**
 * Absolute difference between high and low.
 * @param {Object} bar
 * @returns {number}
 */
function getBarRange(bar) {
    return parseFloat(Math.abs(bar.high - bar.low));
}

/**
 * True when the body is at most `fraction` of the range (default: half).
 * @param {Object} bar
 * @param {number} [fraction]
 * @returns {boolean}
 */
function isBoringBar(bar, fraction = DEFAULT_PARAMS.excitingBodyFraction) {
    return getBarBody(bar) <= (getBarRange(bar) * fraction);
}

/**
 * True when the body is more than `fraction` of the range (default: half).
 * @param {Object} bar
 * @param {number} [fraction]
 * @returns {boolean}
 */
function isExcitingBar(bar, fraction = DEFAULT_PARAMS.excitingBodyFraction) {
    return getBarBody(bar) > (getBarRange(bar) * fraction);
}

/**
 * Time of the earliest bar of the zone, in milliseconds.
 * @param {Array<Object>} zone
 * @returns {number}
 */
function getZoneTimeStampMilli(zone) {
    return parseFloat(zone.reduce((min, bar) => Math.min(bar.time, min), zone[0].time));
}

/**
 * Time of the earliest bar of the zone, in whole seconds.
 * @param {Array<Object>} zone
 * @returns {number}
 */
function getZoneTimeStampSeconds(zone) {
    return parseInt(getZoneTimeStampMilli(zone) / 1000);
}

/**
 * Time of the earliest bar of the zone, in whole minutes.
 * @param {Array<Object>} zone
 * @returns {number}
 */
function getZoneTimeStampMinutes(zone) {
    return parseInt(getZoneTimeStampSeconds(zone) / 60);
}

const ATR_METHOD = Object.freeze({SIMPLE: 'simple', WILDER: 'wilder'});

/**
 * True range of a bar: the largest of its range and the gaps from the previous close to its high and its low.
 * The first bar (no previous bar) uses its range.
 * @param {Object} bar
 * @param {Object} [previousBar]
 * @returns {number}
 */
function getTrueRange(bar, previousBar) {
    let range = bar.high - bar.low;
    if (!previousBar) {
        return range;
    }
    return Math.max(range, Math.abs(bar.high - previousBar.close), Math.abs(bar.low - previousBar.close));
}

/**
 * Average True Range of the bars, ending at the last bar. The spec says ATR(14) and not how it is smoothed, so
 * the method is a parameter (research default `simple`):
 * - `simple`: the mean of the true ranges of the last `period` bars.
 * - `wilder`: the mean of the first `period` true ranges, then `atr = (atr x (period - 1) + tr) / period` for
 *   every later bar.
 * @param {Map<*, Object>|Array<Object>} bars - iterated with `.values()`, in time order
 * @param {number} [period]
 * @param {string} [method]
 * @returns {number|null} null when there are fewer than `period` bars
 */
function getAverageTrueRange(bars, period = DEFAULT_PARAMS.atrPeriod, method = DEFAULT_PARAMS.atrMethod) {
    if (!Object.values(ATR_METHOD).includes(method)) {
        throw new Error(`Unknown atrMethod ${JSON.stringify(method)}: use simple or wilder`);
    }
    if (!(Number.isInteger(period) && period >= 1)) {
        throw new Error('atrPeriod must be an integer of 1 or more');
    }
    let list = Array.from(bars.values());
    if (list.length < period) {
        return null;
    }
    let trueRanges = list.map((bar, i) => getTrueRange(bar, list[i - 1]));
    let mean = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
    if (method === ATR_METHOD.SIMPLE) {
        return mean(trueRanges.slice(-period));
    }
    let atr = mean(trueRanges.slice(0, period));
    for (let i = period; i < trueRanges.length; i++) {
        atr = (atr * (period - 1) + trueRanges[i]) / period;
    }
    return atr;
}

module.exports = {
    ATR_METHOD,
    getTrueRange,
    getAverageTrueRange,
    getMinBaseLow,
    getMinBaseBody,
    getMaxBaseHigh,
    getMaxBaseBody,
    getBaseBodyMid,
    getBarBody,
    getBarRange,
    isBoringBar,
    isExcitingBar,
    getZoneTimeStampMilli,
    getZoneTimeStampSeconds,
    getZoneTimeStampMinutes
};
