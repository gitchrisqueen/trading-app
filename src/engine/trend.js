/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Trend (ITF): the last two pivot highs and the last two pivot lows name the trend. Pure functions.
//
// Two rule sets, chosen by the `contextRules` parameter (see `determine`):
//   'spec'   (default, task T22; spec section 7, images 35, 7, 10): a pivot has `pivotLen` bars on each side (2);
//            two pivots are "relatively equal" when they differ by at most `equalToleranceAtr` x ATR (0.25 x
//            ATR(14), simple average); never throws, and an undetermined trend is the named value UNKNOWN.
//   'legacy' (before T22, backtest comparison only): `determineTrendLegacy`, strict comparisons with no tolerance,
//            a pivot size from the timeframe ratio, null when there are too few pivots, and STRONGUP/STRONGDOWN.
//
// Which parts come from a diagram and which are research defaults (untested):
//   image35: uptrend is higher lows (higher highs optional); downtrend is lower highs (lower lows optional);
//   sideways is relatively equal highs and lows. image7, image10: use 2 pivot highs and 2 pivot lows.
//   research default: pivot length 2; tolerance 0.25 x ATR(14); a pivot is strictly higher (lower) than the bars on
//   its left and not lower (higher) than the bars on its right, so a flat top is one pivot; only confirmed pivots
//   count (the swing in progress does not); Up is higher lows with highs not lower beyond the tolerance and Down is
//   lower highs with lows not higher beyond it (image35: the other side is optional); the rest is Sideways:
//   higher lows with lower highs, lower lows with higher highs, lower lows with level highs, higher highs with
//   level lows, and both sides level; fewer than 2 pivot highs or 2 pivot lows is UNKNOWN.
//   The spec says Wait for an unknown trend; it does not say whether the engine keeps the previous trend, and
//   this does not.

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
 * Name the trend from the ITF bars as before T22 (known defects included). Backtest comparison only.
 * @param {Array<Object>} bars - ITF bars, oldest first
 * @param {number} pivotSize
 * @param {number} [pivotCount] - pivot highs and lows needed
 * @returns {{trend: (string|null), HL: boolean, HH: boolean, LL: boolean, LH: boolean}} `trend` is null when
 *          too few pivots were found: the caller keeps its previous trend.
 */
function determineTrendLegacy(bars, pivotSize, pivotCount = DEFAULT_PARAMS.pivotCount) {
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

/**
 * The last `count` confirmed pivots of one side, oldest first. A pivot high is strictly higher than the `len` bars
 * on its left and not lower than the `len` bars on its right (a pivot low is the mirror), so a flat top is one
 * pivot, its first bar. The newest `len` bars cannot be pivots yet: the swing in progress is not counted.
 * @param {Array<Object>} bars - oldest first
 * @param {number} len - bars on each side
 * @param {number} count - how many pivots to return
 * @param {string} side - 'high' or 'low'
 * @returns {Array<number>} the pivot prices, oldest first
 */
function getPivots(bars, len, count, side) {
    let found = [];
    for (let i = bars.length - 1 - len; i >= len && found.length < count; i--) {
        let value = bars[i][side];
        let isPivot = true;
        for (let k = 1; k <= len && isPivot; k++) {
            if (side === 'high') {
                isPivot = bars[i - k].high < value && bars[i + k].high <= value;
            } else {
                isPivot = bars[i - k].low > value && bars[i + k].low >= value;
            }
        }
        if (isPivot) {
            found.unshift(value);
        }
    }
    return found;
}

/**
 * Name the trend from the ITF bars with the spec rules. Never throws.
 * @param {Array<Object>} bars - ITF bars, oldest first
 * @param {Object} [params] - `pivotLen`, `equalToleranceAtr`, `atrPeriod`, `atrSmoothing`
 * @returns {{trend: string, HL: boolean, HH: boolean, LL: boolean, LH: boolean}} `trend` is TREND.UP, DOWN,
 *          SIDEWAYS, or UNKNOWN when there are fewer than 2 pivot highs or 2 pivot lows. The flags are true when
 *          that side moved by more than the tolerance (HL: higher lows, HH: higher highs, LL: lower lows,
 *          LH: lower highs).
 */
function determineTrendSpec(bars, params = DEFAULT_PARAMS) {
    let result = {trend: TREND.UNKNOWN, HL: false, HH: false, LL: false, LH: false};
    if (!Array.isArray(bars)) {
        return result;
    }
    let len = params.pivotLen >= 1 ? Math.floor(params.pivotLen) : DEFAULT_PARAMS.pivotLen;
    let highs = getPivots(bars, len, 2, 'high');
    let lows = getPivots(bars, len, 2, 'low');
    if (highs.length < 2 || lows.length < 2) {
        return result;
    }
    let tolerance = params.equalToleranceAtr * candles.getAtr(bars, params.atrPeriod, params.atrSmoothing);
    if (!Number.isFinite(tolerance) || tolerance < 0) {
        tolerance = 0;
    }
    let HL = lows[1] - lows[0] > tolerance;
    let LL = lows[0] - lows[1] > tolerance;
    let HH = highs[1] - highs[0] > tolerance;
    let LH = highs[0] - highs[1] > tolerance;

    let name = TREND.SIDEWAYS;
    if (HL && !LH) {
        name = TREND.UP;
    } else if (LH && !HL) {
        name = TREND.DOWN;
    }
    return {trend: name, HL: HL, HH: HH, LL: LL, LH: LH};
}

/**
 * The oldest bar the spec trend can read on its next call, as an index into `bars` (issue #134), so a caller that
 * evicts old bars keeps every bar from it on and gets exactly the trend it would get with every bar.
 *
 * `getPivots` reads, from the newest bar back, the bars of the two newest pivots of each side and the `len` bars left
 * of the older one; the ATR reads the newest `atrPeriod` + 1 bars. On the next call the bars before the newest are
 * final (as the freshness counter assumes, T20), so every pivot found now stays a pivot, except the newest pivot of
 * a side, whose right-hand bars may include the newest bar. New bars only add newer pivots. So the next call's two
 * newest pivots of a side are at or after the third newest found now, and reading from that pivot's left bars on is
 * enough. With fewer than three pivots of a side, every bar may be read: the answer is 0.
 * @param {Array<Object>} bars - ITF bars, oldest first (the bars `determineTrendSpec` was given)
 * @param {Object} [params] - `pivotLen`, `atrPeriod`
 * @returns {number} an index from 0 to `bars.length`
 */
function specRetainFromIndex(bars, params = DEFAULT_PARAMS) {
    if (!Array.isArray(bars) || bars.length === 0) {
        return 0;
    }
    let len = params.pivotLen >= 1 ? Math.floor(params.pivotLen) : DEFAULT_PARAMS.pivotLen;
    let oldest = bars.length;
    for (const side of ['high', 'low']) {
        let index = -1;
        let found = 0;
        for (let i = bars.length - 1 - len; i >= len && found < 3; i--) {
            if (isPivotAt(bars, i, len, side)) {
                found++;
                index = i;
            }
        }
        if (found < 3) {
            return 0;
        }
        oldest = Math.min(oldest, index - len);
    }
    let atrPeriod = params.atrPeriod >= 1 ? Math.floor(params.atrPeriod) : DEFAULT_PARAMS.atrPeriod;
    return Math.max(0, Math.min(oldest, bars.length - (atrPeriod + 1)));
}

/** True when bars[i] is a pivot of the side, as `getPivots` decides it. @private */
function isPivotAt(bars, i, len, side) {
    let value = bars[i][side];
    for (let k = 1; k <= len; k++) {
        if (side === 'high' ? !(bars[i - k].high < value && bars[i + k].high <= value) :
            !(bars[i - k].low > value && bars[i + k].low >= value)) {
            return false;
        }
    }
    return true;
}

/**
 * Name the trend by the `contextRules` parameter. 'spec' never returns a null trend; 'legacy' returns null when
 * there are too few pivots (the caller keeps its previous trend), as before T22.
 * @param {Array<Object>} bars - ITF bars, oldest first
 * @param {Object} [params] - the engine parameters
 * @param {number} [legacyPivotSize] - the pivot size 'legacy' uses (`getPivotSize`)
 * @returns {{trend: (string|null), HL: boolean, HH: boolean, LL: boolean, LH: boolean}}
 */
/**
 * `determineTrendSpec(allBars, params)` read from the newest bars only (issue #514), where `tail(count)` gives the
 * newest `count` of `allBars` (all of them when there are fewer). The spec trend reads, from the newest bar back,
 * the bars of the two newest pivots of each side with `len` bars on their left, and the ATR's newest `atrPeriod` + 1
 * bars. In a suffix every index at or past `len` is checked as a pivot against the same bars as in the whole array,
 * in the same order, so when the suffix holds two pivots of each side at such indexes and at least `atrPeriod` + 1
 * bars, the answer is the whole array's. Otherwise the suffix grows, up to every bar.
 * @param {function(number): Array<Object>} tail
 * @param {Object} [params] - `pivotLen`, `equalToleranceAtr`, `atrPeriod`, `atrSmoothing`
 * @param {number} [first] - the first suffix length tried
 * @returns {{trend: string, HL: boolean, HH: boolean, LL: boolean, LH: boolean}}
 */
function determineSpecFromTail(tail, params = DEFAULT_PARAMS, first = 256) {
    let len = params.pivotLen >= 1 ? Math.floor(params.pivotLen) : DEFAULT_PARAMS.pivotLen;
    let atrBars = Number.isInteger(params.atrPeriod) && params.atrPeriod >= 1 ? params.atrPeriod + 1 : Infinity;
    for (let count = Math.max(first, 1); ; count *= 4) {
        let bars = tail(count);
        if (bars.length < count) {
            // Every bar: the whole array
            return determineTrendSpec(bars, params);
        }
        if (bars.length >= atrBars && getPivots(bars, len, 2, 'high').length === 2 &&
            getPivots(bars, len, 2, 'low').length === 2) {
            return determineTrendSpec(bars, params);
        }
    }
}

function determine(bars, params = DEFAULT_PARAMS, legacyPivotSize) {
    if (params.contextRules === 'legacy') {
        return determineTrendLegacy(bars, legacyPivotSize, params.pivotCount);
    }
    return determineTrendSpec(bars, params);
}

module.exports = {TREND, getPivotSize, getPivots, determine, determineTrendSpec, determineTrendLegacy,
    specRetainFromIndex, determineSpecFromTail};
