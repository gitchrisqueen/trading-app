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

/**
 * True range of a bar: the largest of its range and its distance from the previous close.
 * @param {Object} bar
 * @param {number} [previousClose] - close of the bar before; omitted for the first bar, whose true range is its range
 * @returns {number}
 */
function getTrueRange(bar, previousClose) {
    let range = bar.high - bar.low;
    if (previousClose === undefined || previousClose === null) {
        return range;
    }
    return Math.max(range, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
}

/**
 * Average True Range over the last `period` bars. The smoothing method is an explicit parameter because the spec
 * says ATR(14) and does not say which average (research default: simple). Only 'simple' is supported: the plain
 * mean of the true ranges of the last `period` bars. With fewer than `period` bars it averages the bars it has;
 * with no bars it is 0.
 * @param {Array<Object>} bars - oldest first
 * @param {number} [period]
 * @param {string} [method] - 'simple'
 * @returns {number}
 */
function getAtr(bars, period = DEFAULT_PARAMS.atrPeriod, method = DEFAULT_PARAMS.atrSmoothing) {
    if (method !== 'simple') {
        throw new RangeError(`getAtr: unknown smoothing method ${method}; only 'simple' is supported`);
    }
    if (!Array.isArray(bars) || bars.length === 0 || !(period >= 1)) {
        return 0;
    }
    let first = Math.max(0, bars.length - period);
    let total = 0;
    for (let i = first; i < bars.length; i++) {
        total += getTrueRange(bars[i], i > 0 ? bars[i - 1].close : undefined);
    }
    return total / (bars.length - first);
}

module.exports = {
    getTrueRange,
    getAtr,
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
