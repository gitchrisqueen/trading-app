/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Bases and zones: base discovery, zone type, proximal and distal lines, and zone selection.
// Pure functions with explicit inputs (bars, zones, the current price). Moved from `src/charthelper.js` and
// `src/tradinglogic.js` (task T17) with the same results, known defects included (see docs/testing.md).

const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');

/**
 * Proximal and distal lines of a zone, and its type relative to the current price.
 * The line nearer the price is proximal. Both lines use the bodies (KNOWN DEFECT, fixed by T19).
 * @param {Array<Object>} zone
 * @param {number} currentPrice
 * @returns {{proximal: number, distal: number, isSupply: boolean, isDemand: boolean}}
 */
function getZoneProperties(zone, currentPrice) {
    let min = candles.getMinBaseBody(zone);
    let max = candles.getMaxBaseBody(zone);
    let d1 = Math.abs(currentPrice - min);
    let d2 = Math.abs(currentPrice - max);

    let prop = (d1 < d2) ? {proximal: min, distal: max} : {proximal: max, distal: min};
    prop['isSupply'] = prop.proximal > currentPrice;
    prop['isDemand'] = prop.proximal < currentPrice;
    return prop;
}

/**
 * True when the zone's proximal line is above the price.
 * @param {Array<Object>} base
 * @param {number} currentPrice
 * @returns {boolean}
 */
function isSupply(base, currentPrice) {
    return getZoneProperties(base, currentPrice).isSupply;
}

/**
 * True when the zone's proximal line is below the price.
 * @param {Array<Object>} base
 * @param {number} currentPrice
 * @returns {boolean}
 */
function isDemand(base, currentPrice) {
    return getZoneProperties(base, currentPrice).isDemand;
}

/**
 * Runs of at least `baseMinSize` boring bars, keyed by the time of their first bar.
 * @param {Map<*, Object>|Array<Object>} bars - iterated with `.values()`, in time order
 * @param {number} [baseMinSize]
 * @param {number} [excitingBodyFraction]
 * @returns {Map<number, Array<Object>>}
 */
function discoverBasesFromBars(bars, baseMinSize = DEFAULT_PARAMS.baseMinSize,
                               excitingBodyFraction = DEFAULT_PARAMS.excitingBodyFraction) {
    let bases = new Map();
    let base = [];

    for (const bar of bars.values()) {
        if (candles.isExcitingBar(bar, excitingBodyFraction)) {
            if (base.length >= baseMinSize) {
                bases.set(candles.getZoneTimeStampMilli(base), base);
            }
            base = [];
        } else {
            base.push(bar);
        }
    }

    if (base.length >= baseMinSize) {
        bases.set(candles.getZoneTimeStampMilli(base), base);
    }
    return bases;
}

/**
 * Time key of the newest base in a base map, compared as numbers; undefined for an empty map.
 * @param {Map<number, Array<Object>>} baseMap
 * @returns {number|undefined}
 */
function getNewestBaseTime(baseMap) {
    return Array.from(baseMap.keys()).sort((a, b) => a - b).pop();
}

/**
 * Empty zone maps, one per zone type, keyed by the zone's first bar time.
 * @returns {{supply: Map, demand: Map, freshsupply: Map, freshdemand: Map}}
 */
function getZoneTypes() {
    return {
        supply: new Map(),
        demand: new Map(),
        freshsupply: new Map(),
        freshdemand: new Map()
    };
}

/**
 * Sort bases into the zone maps by their type at the current price. The type follows the price, so a broken
 * zone flips type (KNOWN DEFECT, fixed by T19).
 * @param {Array<Array<Object>>} bases
 * @param {number} currentPrice
 * @param {function(Array<Object>): boolean} isFresh - freshness of one base
 * @param {Object} [zones] - zone maps to fill; a new set when omitted
 * @returns {{supply: Map, demand: Map, freshsupply: Map, freshdemand: Map}}
 */
function classifyZones(bases, currentPrice, isFresh, zones = getZoneTypes()) {
    for (const base of bases) {
        let baseTime = base[0].time;
        let fresh = isFresh(base);

        if (isSupply(base, currentPrice) === true) {
            zones.supply.set(baseTime, base);
            if (fresh) {
                zones.freshsupply.set(baseTime, base);
            }
        } else if (isDemand(base, currentPrice) === true) {
            zones.demand.set(baseTime, base);
            if (fresh) {
                zones.freshdemand.set(baseTime, base);
            }
        }
    }
    return zones;
}

/**
 * The zone with the last key of a zone map, or false when the map is empty. Keys are ordered the way the engine
 * has always ordered them: `[...entries].sort()` with no comparator.
 * @param {Map<number, Array<Object>>} zoneTypeMap
 * @returns {Array<Object>|false}
 */
function getLatestZone(zoneTypeMap) {
    let mapDesc = new Map([...zoneTypeMap.entries()].sort());
    let desc = Array.from(mapDesc.values());
    let zone = desc.pop();
    return (zone) ? zone : false;
}

/**
 * Opposing zone for a trade: walking the zone map from the last key back, the first zone whose first bar is
 * before `zoneFirstTime`, or the oldest one when none is. False when the map is empty.
 * @param {Map<number, Array<Object>>} zoneTypeMap
 * @param {number} zoneFirstTime
 * @returns {Array<Object>|false}
 */
function getOpposingZoneFrom(zoneTypeMap, zoneFirstTime) {
    let mapDesc = new Map([...zoneTypeMap.entries()].sort());
    let desc = Array.from(mapDesc.values());
    let zone = false;
    if (desc.length > 0) {
        do {
            zone = desc.pop();
        } while (desc.length > 0 && zone[0].time >= zoneFirstTime);
    }
    return zone;
}

module.exports = {
    getZoneProperties,
    isSupply,
    isDemand,
    discoverBasesFromBars,
    getNewestBaseTime,
    getZoneTypes,
    classifyZones,
    getLatestZone,
    getOpposingZoneFrom
};
