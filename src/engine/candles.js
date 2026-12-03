/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Candle helpers: bar body and range, boring and exciting bars, and the base extremes.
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

module.exports = {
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
