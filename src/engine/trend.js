/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Trend (ITF): the last two pivot highs and pivot lows name the trend.
// Pure functions. Moved from `src/tradinglogic.js` (task T17) with the same results: equal highs or lows are not
// Sideways, and too few pivots leave the trend unchanged (fixed by T22).

const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');

/** Trend keys, as in `TradingLogic.trends`. */
const TREND = Object.freeze({
    UP: 'UP', STRONGUP: 'STRONGUP', DOWN: 'DOWN', STRONGDOWN: 'STRONGDOWN', SIDEWAYS: 'SIDEWAYS', UNKNOWN: 'UNKOWN'
});

/**
 * Bars on each side of a pivot: the HTF-to-ITF ratio minus one.
 * @param {number} htfMinutes
 * @param {number} itfMinutes
 * @returns {number}
 */
function getPivotSize(htfMinutes, itfMinutes) {
    return (htfMinutes / itfMinutes) - 1;
}

/**
 * Name the trend from the ITF bars.
 * @param {Array<Object>} bars - ITF bars, oldest first
 * @param {number} pivotSize
 * @param {number} [pivotCount] - pivot highs and lows needed
 * @returns {{trend: (string|null), HL: boolean, HH: boolean, LL: boolean, LH: boolean}} `trend` is null when
 *          too few pivots were found: the caller keeps its previous trend.
 */
function determineTrend(bars, pivotSize, pivotCount = DEFAULT_PARAMS.pivotCount) {
    let pivotHighs = [];
    let pivotLows = [];
    let barRange = [];
    let barRangeMaxLength = (pivotSize * 2) + 1;
    let barMidRangeIndex = pivotSize;

    for (let i = 0; i < bars.length; i++) {
        let rBar = bars[bars.length - 1 - i];
        barRange.unshift(rBar);
        if (barRange.length > barRangeMaxLength) {
            barRange.pop();
        }

        if (barRange.length === barRangeMaxLength) {
            // Is Pivot High
            let barRangeHigh = candles.getMaxBaseHigh(barRange);
            if (barRangeHigh === barRange[barMidRangeIndex].high && pivotHighs.length < pivotCount) {
                pivotHighs.unshift(barRange[barMidRangeIndex]);
            }
            // Is Pivot Low
            let barRangeLow = candles.getMinBaseLow(barRange);
            if (barRangeLow === barRange[barMidRangeIndex].low && pivotLows.length < pivotCount) {
                pivotLows.unshift(barRange[barMidRangeIndex]);
            }
        }

        if (pivotHighs.length >= pivotCount && pivotLows.length >= pivotCount) {
            break;
        }
    }

    let result = {trend: null, HL: false, HH: false, LL: false, LH: false};
    if (pivotHighs.length >= pivotCount && pivotLows.length >= pivotCount) {
        let HL = pivotLows[0].low < pivotLows[1].low;
        let HH = pivotHighs[0].high < pivotHighs[1].high;
        let LL = pivotLows[0].low > pivotLows[1].low;
        let LH = pivotHighs[0].high > pivotHighs[1].high;

        let trend = TREND.SIDEWAYS;
        if (HL) {
            if (HH) {
                trend = TREND.STRONGUP;
            } else {
                trend = TREND.UP;
            }
            if (LH) {
                trend = TREND.SIDEWAYS;
            }
        }
        if (LH) {
            if (LL) {
                trend = TREND.STRONGDOWN;
            } else {
                trend = TREND.DOWN;
            }
            if (HL) {
                trend = TREND.SIDEWAYS;
            }
        }
        result = {trend: trend, HL: HL, HH: HH, LL: LL, LH: LH};
    }
    return result;
}

module.exports = {TREND, getPivotSize, determineTrend};
