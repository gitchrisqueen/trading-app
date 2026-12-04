/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Zone features (task V10, docs/zone-features.md): facts about a zone's structure, logged on the decision record for
// later meta-labelling (V07). They are reporting only: no trading rule reads them, and nothing here touches an order.
// Pure functions of a zone and bars. Every feature reads only bars that were closed at the decision time `now`: a bar
// counts when `bar.time + length <= now`, and later bars, including the one still forming, are never looked at.

const {ZONE_TYPE} = require('./zones');

// Bars before a zone's formation that the sweep and the volume baseline read. With the default ATR period the engine
// keeps atrPeriod + 1 = 15 bars below its zone scan (TradingLogic.getRetainedFromTime), more than this, so a feature
// does not depend on bar eviction. A period under 9 keeps fewer: see docs/zone-features.md.
const LOOKBACK = 10;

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

/** Mean volume of bars, or null when any volume is missing or the mean is not above 0. @private */
function meanVolume(bars) {
    let total = 0;
    for (const bar of bars) {
        total += bar.volume;
    }
    const mean = total / bars.length;
    return bars.length > 0 && Number.isFinite(mean) && mean > 0 ? mean : null;
}

/**
 * The features of a spec zone at decision time `now`, or null when the zone is not a spec zone (the legacy
 * detection carries no leg times) or its first leg-out bar is not among the closed bars.
 *
 *   fvgPresent        true when a three-candle imbalance sits in or at the leg-out (see docs/zone-features.md)
 *   fvgSizeRatio      the largest such gap over the zone height |proximal - distal|; 0 when none; null at no height
 *   orderBlock        true when the last base candle is of the opposite colour to the leg-out
 *   sweep             true when a bar from the leg-in to the first leg-out candle pierced the extreme of the
 *                     LOOKBACK bars before it and closed back inside; null when none had LOOKBACK bars before it
 *   legOutVolumeRatio mean volume of the closed leg-out bars over the mean of the LOOKBACK bars before the leg-in;
 *                     null when that baseline is missing or not above 0
 *   baseVolumeRatio   the same for the base bars
 *
 * @param {Array<Object>} zone - a spec zone (src/engine/zones.js)
 * @param {Array<Object>} bars - the zone's timeframe, oldest first, from LOOKBACK bars before the zone's leg-in on; may
 *        hold bars after `now`
 * @param {number} length - the timeframe's bar length in milliseconds
 * @param {number} now - the decision time in milliseconds
 * @returns {Object|null}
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
    let legOutEnd = first;
    for (let i = first; i < n && bars[i].time <= zone.legOutEndTime; i++) {
        legOutEnd = i;
        if (i + 1 < n) {
            gap = Math.max(gap, demand ? bars[i + 1].low - bars[i - 1].high : bars[i - 1].low - bars[i + 1].high);
        }
    }
    const height = Math.abs(zone.proximal - zone.distal);
    const lastBase = bars[first - 1];
    // Sweep: a bar of the zone's formation takes out the extreme of the bars before it and closes back inside
    const start = bars.findIndex((bar) => bar.time === zone.legInStartTime);
    let swept = null;
    for (let i = Math.max(start, LOOKBACK); start >= 0 && i <= first; i++) {
        const window = bars.slice(i - LOOKBACK, i);
        const level = demand ? Math.min(...window.map((b) => b.low)) : Math.max(...window.map((b) => b.high));
        const hit = demand ? bars[i].low < level && bars[i].close > level :
            bars[i].high > level && bars[i].close < level;
        swept = swept === true || hit;
    }
    // Volume against the mean of the bars before the leg-in
    const baseline = start >= LOOKBACK ? meanVolume(bars.slice(start - LOOKBACK, start)) : null;
    const ratio = (part) => {
        const mean = baseline === null ? null : meanVolume(part);
        return mean === null ? null : mean / baseline;
    };
    return {
        fvgPresent: gap > 0,
        fvgSizeRatio: height > 0 ? gap / height : null,
        orderBlock: demand ? lastBase.close < lastBase.open : lastBase.close > lastBase.open,
        sweep: swept,
        legOutVolumeRatio: ratio(bars.slice(first, legOutEnd + 1)),
        baseVolumeRatio: ratio(bars.slice(first - zone.length, first)),
    };
}

/**
 * Nesting: true when a zone of the same side in `higherZones` holds this zone's price range (its low edge at or below
 * this zone's, its high edge at or above; the edges are the proximal and distal lines). It reads no bars, only the
 * zones the higher timeframes hold when it is asked, so the engine asks at the decision. Null when there is no higher
 * timeframe (`higherZones` is null).
 * @param {Array<Object>} zone - a spec zone
 * @param {Array<Array<Object>>|null} higherZones - the zones of the higher timeframes
 * @returns {boolean|null}
 */
function isNested(zone, higherZones) {
    if (higherZones === null) {
        return null;
    }
    const lo = Math.min(zone.proximal, zone.distal);
    const hi = Math.max(zone.proximal, zone.distal);
    return higherZones.some((h) => h.zoneType === zone.zoneType && Math.min(h.proximal, h.distal) <= lo &&
        Math.max(h.proximal, h.distal) >= hi);
}

/**
 * Store the features on each zone of a zone map that has none yet, as `zone.features`, when the zone is detected, the
 * way `oddsEnhancers.measureZones` stores `zone.measures`: the bars of an old zone may be evicted by the time it is
 * traded, so a feature read then would depend on how many bars the engine holds. The newest zone is detected again on
 * each bar (a new array), which computes its features again as its leg-out grows.
 * @param {Map<number, Array<Object>>} zoneMap - zone first-bar time -> zone
 * @param {{from: function(number): Array<Object>, tail: function(number, number): Array<Object>}} source - bars at or
 *        after a time up to now, and the last n bars at or before a time
 * @param {number} length - the timeframe's bar length in milliseconds
 * @param {number} now - the time in milliseconds
 */
function featureZones(zoneMap, source, length, now) {
    for (const zone of zoneMap.values()) {
        if (zone.features === undefined) {
            const bars = Number.isFinite(zone.legInStartTime) ?
                source.tail(zone.legInStartTime - 1, LOOKBACK).concat(source.from(zone.legInStartTime)) : [];
            zone.features = computeZoneFeatures(zone, bars, length, now);
        }
    }
}

module.exports = {computeZoneFeatures, featureZones, isNested, LOOKBACK};
