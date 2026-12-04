/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Zone features (task V10, docs/zone-features.md): facts about a zone's structure, logged on the decision record for
// later meta-labelling (V07). They are reporting only: no trading rule reads them, and nothing here touches an order.
// Pure functions of a zone and bars. Every feature reads only bars that were closed at the decision time `now`: a bar
// counts when `bar.time + length <= now`, and later bars, including the one still forming, are never looked at.

const {ZONE_TYPE} = require('./zones');

/**
 * Number of leading bars of `bars` (oldest first) that were closed at `now`.
 * @private
 */
function closedCount(bars, length, now) {
    let n = bars.length;
    while (n > 0 && bars[n - 1].time + length > now) {
        n--;
    }
    return n;
}

/**
 * The features of a spec zone at decision time `now`, or null when the zone is not a spec zone (the legacy detection
 * carries no leg times) or its first leg-out bar is not among the closed bars.
 *
 *   fvgPresent    true when a three-candle imbalance sits in or at the leg-out (see docs/zone-features.md)
 *   fvgSizeRatio  the largest such gap divided by the zone height |proximal - distal|; 0 when none; null at height 0
 *   orderBlock    true when the last base candle is the last candle of the opposite colour before the leg-out
 *
 * @param {Array<Object>} zone - a spec zone (src/engine/zones.js)
 * @param {Array<Object>} bars - the zone's timeframe, oldest first, from the last base bar on; may hold bars after
 *        `now`
 * @param {number} length - the timeframe's bar length in milliseconds
 * @param {number} now - the decision time in milliseconds
 * @returns {{fvgPresent: boolean, fvgSizeRatio: (number|null), orderBlock: boolean}|null}
 */
function computeZoneFeatures(zone, bars, length, now) {
    if (!zone || !Number.isFinite(zone.firstLegOutTime) || !Number.isFinite(zone.legOutEndTime)) {
        return null;
    }
    const n = closedCount(bars, length, now);
    const first = bars.findIndex((bar, i) => i < n && bar.time === zone.firstLegOutTime);
    if (first < 1) {
        return null;
    }
    const demand = zone.zoneType === ZONE_TYPE.DEMAND;
    // Fair value gap: for each leg-out candle c2 with a closed candle c3 after it, the space c1 and c3 leave open
    let gap = 0;
    for (let i = first; i + 1 < n && bars[i].time <= zone.legOutEndTime; i++) {
        gap = Math.max(gap, demand ? bars[i + 1].low - bars[i - 1].high : bars[i - 1].low - bars[i + 1].high);
    }
    const height = Math.abs(zone.proximal - zone.distal);
    const lastBase = bars[first - 1];
    return {
        fvgPresent: gap > 0,
        fvgSizeRatio: height > 0 ? gap / height : null,
        orderBlock: demand ? lastBase.close < lastBase.open : lastBase.close > lastBase.open,
    };
}

/**
 * Store the features on each zone of a zone map that has none yet, as `zone.features`, when the zone is detected, the
 * way `oddsEnhancers.measureZones` stores `zone.measures`: the bars of an old zone may be evicted by the time it is
 * traded, so a feature read then would depend on how many bars the engine holds. The newest zone is detected again on
 * each bar (a new array), which computes its features again as its leg-out grows.
 * @param {Map<number, Array<Object>>} zoneMap - zone first-bar time -> zone
 * @param {{from: function(number): Array<Object>}} source - `from(t)` gives the bars at or after t, up to now
 * @param {number} length - the timeframe's bar length in milliseconds
 * @param {number} now - the time in milliseconds
 */
function featureZones(zoneMap, source, length, now) {
    for (const zone of zoneMap.values()) {
        if (zone.features === undefined) {
            zone.features = computeZoneFeatures(zone, source.from(zone[zone.length - 1].time), length, now);
        }
    }
}

module.exports = {computeZoneFeatures, featureZones};
