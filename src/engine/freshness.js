/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Zone freshness: how many times price crossed the zone's edges after the zone formed.
// Pure functions. Moved from `src/tradinglogic.js` (task T17) with the same results: a wick-only touch is not
// counted (KNOWN DEFECT, fixed by T20).

const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');

/**
 * Number of times the bars move into or out of the zone (lowest low to highest high of the zone).
 * @param {Array<Object>} zone
 * @param {Iterable<[*, Object]>} barsFromZoneEnd - `[key, bar]` pairs in time order, from the zone's last bar on
 *        (the engine passes `getBarsMapped(timeframe, lastZoneBarTime)`)
 * @returns {number}
 */
function getZoneTouchCount(zone, barsFromZoneEnd) {
    let zoneMin = candles.getMinBaseLow(zone);
    let zoneMax = candles.getMaxBaseHigh(zone);

    let inside;
    let currentInside;
    let currentAbove;
    let currentBelow;
    let crosses = 0;
    let processFirstBar = true;

    for (const [, bar] of barsFromZoneEnd) {
        currentAbove = Math.max(bar.open, bar.close, bar.low, bar.high) > zoneMax;
        currentBelow = Math.min(bar.open, bar.close, bar.low, bar.high) < zoneMin;
        currentInside = !currentAbove && !currentBelow;
        if (processFirstBar) {
            inside = currentInside;
            processFirstBar = false;
        }

        if (currentInside !== inside) {
            crosses++;
        }

        inside = currentInside;
    }

    return crosses;
}

/**
 * A zone is fresh while its touch count is at most `maxTouches`.
 * @param {number} touchCount
 * @param {number} [maxTouches]
 * @returns {boolean}
 */
function isFresh(touchCount, maxTouches = DEFAULT_PARAMS.freshMaxTouches) {
    let fresh = true;
    if (touchCount > maxTouches) {
        fresh = false;
    }
    return fresh;
}

module.exports = {getZoneTouchCount, isFresh};
