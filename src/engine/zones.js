/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Bases and zones: base discovery, zone type, proximal and distal lines, invalidation and zone selection.
// Pure functions with explicit inputs (bars, zones, the current price, the parameters).
//
// Two detections live here, chosen by the parameter `zoneDetection` (task T19):
// - `spec` (the default): spec sections 4 and 5.1 (wiki/TradingStrategyDoc_text_only.md). A zone is a leg-in of
//   exciting candles, a base of boring candles and a leg-out of exciting candles. Its type, proximal line and
//   distal line are fixed when it is found and carried on the zone (see `findSpecZones`).
// - `legacy`: the detection the engine used before T19 (any run of `baseMinSize` boring bars, type from the
//   price, both lines on the bodies). Kept for backtest comparison only: TradingLogic.init refuses it outside a
//   backtest. Its functions are the `legacy*` ones below.
//
// A zone is an array of its base bars (as before T19, so freshness, the curve and the odds enhancers read it
// unchanged). A spec zone also carries its fixed properties on the array: `zoneType`, `pattern`, `proximal`,
// `distal`, `legInStartTime`, `firstLegOutTime` and `legOutEndTime`.

const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');
const {compareKeys} = require('./barseries');

const ZONE_TYPE = Object.freeze({DEMAND: 'demand', SUPPLY: 'supply'});
const DETECTION = Object.freeze({SPEC: 'spec', LEGACY: 'legacy'});
const DISTAL_SPAN = Object.freeze({BASE_PLUS_FIRST_LEGOUT: 'base_plus_first_legout',
    ENTIRE_STRUCTURE: 'entire_structure'});
// Image1 gives one proximal rule (the highest body in the base, demand; the lowest body, supply). The md's
// "3 areas" give no rule for choosing, so no other mode exists.
const PROXIMAL_MODE = Object.freeze({BASE_BODY: 'base_body'});

/**
 * LEGACY detection (backtest comparison only). Proximal and distal lines of a base, and its type relative to the
 * current price: the line nearer the price is proximal and both lines use the bodies, so a broken zone flips type.
 * @param {Array<Object>} zone
 * @param {number} currentPrice
 * @returns {{proximal: number, distal: number, isSupply: boolean, isDemand: boolean}}
 */
function legacyGetZoneProperties(zone, currentPrice) {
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
 * True when the zone carries the properties fixed by the spec detection.
 * @param {Array<Object>} zone
 * @returns {boolean}
 */
function isSpecZone(zone) {
    return zone.zoneType === ZONE_TYPE.DEMAND || zone.zoneType === ZONE_TYPE.SUPPLY;
}

/**
 * Proximal and distal lines of a zone and its type. A spec zone returns the lines and the type fixed when it was
 * found, whatever the price (spec section 4: the type does not change if price later breaks the zone). A plain
 * base (legacy detection) is read with `legacyGetZoneProperties`.
 * @param {Array<Object>} zone
 * @param {number} currentPrice - used by the legacy reading only
 * @returns {{proximal: number, distal: number, isSupply: boolean, isDemand: boolean}}
 */
function getZoneProperties(zone, currentPrice) {
    if (isSpecZone(zone)) {
        return {
            proximal: zone.proximal,
            distal: zone.distal,
            isSupply: zone.zoneType === ZONE_TYPE.SUPPLY,
            isDemand: zone.zoneType === ZONE_TYPE.DEMAND
        };
    }
    return legacyGetZoneProperties(zone, currentPrice);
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
 * LEGACY detection (backtest comparison only). Runs of at least `baseMinSize` boring bars, keyed by the time of
 * their first bar. Legs are not checked.
 * @param {Map<*, Object>|Array<Object>} bars - iterated with `.values()`, in time order
 * @param {number} [baseMinSize]
 * @param {number} [excitingBodyFraction]
 * @returns {Map<number, Array<Object>>}
 */
function legacyDiscoverBasesFromBars(bars, baseMinSize = DEFAULT_PARAMS.baseMinSize,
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
 * Check the spec detection parameters. Throws on a value the spec does not define.
 * @param {Object} p - parameters
 */
function checkSpecParams(p) {
    if (!Object.values(DISTAL_SPAN).includes(p.distalSpan)) {
        throw new Error(`Unknown distalSpan ${JSON.stringify(p.distalSpan)}: use ` +
            Object.values(DISTAL_SPAN).join(' or '));
    }
    if (!Object.values(PROXIMAL_MODE).includes(p.proximalMode)) {
        throw new Error(`Unknown proximalMode ${JSON.stringify(p.proximalMode)}: image1 defines only ` +
            PROXIMAL_MODE.BASE_BODY);
    }
    for (const name of ['minLegInCandles', 'minLegOutCandles']) {
        if (!(Number.isInteger(p[name]) && p[name] >= 1)) {
            throw new Error(`${name} must be an integer of 1 or more`);
        }
    }
    if (!(p.invalidateDepth >= 0 && p.invalidateDepth <= 1)) {
        throw new Error('invalidateDepth must be between 0 and 1');
    }
}

/**
 * +1 for a candle that closes above its open (a rally candle), -1 for one that closes below it (a drop candle).
 * An exciting candle always has a body, so it is never 0.
 * @param {Object} bar
 * @returns {number}
 */
function barDirection(bar) {
    return Math.sign(bar.close - bar.open);
}

/**
 * The spec zone whose base is the boring run list[first..last], or null when it is not one.
 * @private
 */
function specZoneAt(list, exciting, first, last, p) {
    let legIn = 0;
    for (let k = first - 1; k >= 0 && exciting[k]; k--) {
        legIn++;
    }
    let legOut = 0;
    for (let k = last + 1; k < list.length && exciting[k]; k++) {
        legOut++;
    }
    // Spec section 4 (image2): a leg-in before the base and a leg-out after it, each of exciting candles
    if (legIn < p.minLegInCandles || legOut < p.minLegOutCandles) {
        return null;
    }
    // Image26: the leg-in ends at its LAST exciting candle. Image4: the leg-out begins at its FIRST one.
    let lastLegIn = list[first - 1];
    let firstLegOut = list[last + 1];
    let legInDirection = barDirection(lastLegIn);
    let legOutDirection = barDirection(firstLegOut);
    // Image2: a rally out gives demand, a drop out gives supply. Fixed here, never re-typed.
    let zoneType = legOutDirection > 0 ? ZONE_TYPE.DEMAND : ZONE_TYPE.SUPPLY;
    // Image32, image13: DBR and RBD only. RBR and DBD (same direction in and out) need allowContinuation.
    if (legInDirection === legOutDirection && !p.allowContinuation) {
        return null;
    }
    let base = list.slice(first, last + 1);
    // Distal span (spec 4.3, section 12 item 7): the base plus the first leg-out candle by default; with
    // entire_structure, everything between the two vertical lines of image4 and image26 (image11), that is the
    // last leg-in candle through the first leg-out candle
    let span = p.distalSpan === DISTAL_SPAN.ENTIRE_STRUCTURE ?
        list.slice(first - 1, last + 2) : list.slice(first, last + 2);
    let zone = base;
    zone.zoneType = zoneType;
    zone.pattern = (legInDirection > 0 ? 'R' : 'D') + 'B' + (legOutDirection > 0 ? 'R' : 'D');
    if (zoneType === ZONE_TYPE.DEMAND) {
        // Image1: proximal at the highest candle body in the base, distal at the lowest wick
        zone.proximal = candles.getMaxBaseBody(base);
        zone.distal = candles.getMinBaseLow(span);
    } else {
        // Mirror of image1 (image32, image19 by example)
        zone.proximal = candles.getMinBaseBody(base);
        zone.distal = candles.getMaxBaseHigh(span);
    }
    zone.legInStartTime = list[first - legIn].time;
    zone.firstLegOutTime = firstLegOut.time;
    zone.legOutEndTime = list[last + legOut].time;
    return zone;
}

/**
 * Spec detection (sections 4 and 4.3): every leg-in, base, leg-out structure in the bars, keyed by the time of
 * its first base bar. A base is one or more boring candles (no cap, section 12 item 4); a zero-range candle is
 * boring (item 1). The leg-in is the run of exciting candles that ends at the base, the leg-out the run that
 * starts right after it and ends at the first boring candle (item 3). No strength floor applies to the leg-out
 * (item 5: the strength enhancer scores it).
 * @param {Map<*, Object>|Array<Object>} bars - iterated with `.values()`, in time order
 * @param {Object} [p] - parameters (src/engine/params.js)
 * @returns {Map<number, Array<Object>>} zones: base bars carrying zoneType, proximal, distal and leg times
 */
function findSpecZones(bars, p = DEFAULT_PARAMS) {
    checkSpecParams(p);
    let list = Array.from(bars.values());
    let exciting = list.map((bar) => candles.isExcitingBar(bar, p.excitingBodyFraction));
    let found = new Map();
    let i = 0;
    while (i < list.length) {
        if (exciting[i]) {
            i++;
            continue;
        }
        let j = i;
        while (j + 1 < list.length && !exciting[j + 1]) {
            j++;
        }
        let zone = specZoneAt(list, exciting, i, j, p);
        if (zone) {
            found.set(candles.getZoneTimeStampMilli(zone), zone);
        }
        i = j + 1;
    }
    return found;
}

/**
 * Invalidation (spec section 5.1, research default, low confidence): the first bar after the first leg-out
 * candle that closes beyond the distal line, or more than `invalidateDepth` of the zone height into the zone
 * from the proximal line. A close exactly at that depth keeps the zone ("more than").
 * @param {Array<Object>} zone - a spec zone
 * @param {Map<*, Object>|Array<Object>} bars - iterated with `.values()`, in time order
 * @param {Object} [p] - parameters
 * @returns {{time: number, close: number, reason: string}|null} the invalidating bar, or null
 */
function zoneInvalidation(zone, bars, p = DEFAULT_PARAMS) {
    let demand = zone.zoneType === ZONE_TYPE.DEMAND;
    let height = Math.abs(zone.proximal - zone.distal);
    for (const bar of bars.values()) {
        if (bar.time <= zone.firstLegOutTime) {
            continue;
        }
        // Positive depth is into the zone, measured from the proximal line toward the distal line
        let depth = demand ? zone.proximal - bar.close : bar.close - zone.proximal;
        let beyondDistal = demand ? bar.close < zone.distal : bar.close > zone.distal;
        if (beyondDistal) {
            return {time: bar.time, close: bar.close, reason: 'close beyond distal'};
        }
        if (height > 0 && depth / height > p.invalidateDepth) {
            return {time: bar.time, close: bar.close, reason: 'close deeper than invalidateDepth'};
        }
    }
    return null;
}

/**
 * Split a zone map into the zones still valid and the ones a bar has invalidated. Plain bases (legacy
 * detection) are never invalidated. An invalidated zone is removed, never re-typed.
 * @param {Map<number, Array<Object>>} zoneMap
 * @param {Map<*, Object>|Array<Object>} bars - in time order
 * @param {Object} [p] - parameters
 * @returns {{zones: Map<number, Array<Object>>, invalidated: Array<{key: number, zone: Array<Object>, time: number,
 *          close: number, reason: string}>}}
 */
function pruneInvalidatedZones(zoneMap, bars, p = DEFAULT_PARAMS) {
    let kept = new Map();
    let invalidated = [];
    for (const [key, zone] of zoneMap) {
        let hit = isSpecZone(zone) ? zoneInvalidation(zone, bars, p) : null;
        if (hit) {
            invalidated.push(Object.assign({key: key, zone: zone}, hit));
        } else {
            kept.set(key, zone);
        }
    }
    return {zones: kept, invalidated: invalidated};
}

/**
 * Where the next spec scan starts: the first leg-in bar of the newest zone, so that zone is found again with its
 * leg-out as it now stands, and a zone whose leg-in is that zone's leg-out is found too. Undefined for an empty
 * map (scan every bar).
 * @param {Map<number, Array<Object>>} zoneMap
 * @returns {number|undefined}
 */
function getScanStartTime(zoneMap) {
    let newest = getNewestBaseTime(zoneMap);
    if (newest === undefined) {
        return undefined;
    }
    let zone = zoneMap.get(newest);
    return isSpecZone(zone) ? zone.legInStartTime : newest;
}

/**
 * Bar-eviction rule: bars from this time on are still needed by a known zone (its first leg-in bar for a spec
 * zone, its first base bar for a legacy base). Bars before it, including the bars of removed (invalidated)
 * zones, may be evicted. Infinity for an empty map.
 * @param {Map<number, Array<Object>>} zoneMap
 * @returns {number}
 */
function getOldestRetainedTime(zoneMap) {
    let oldest = Infinity;
    for (const [key, zone] of zoneMap) {
        oldest = Math.min(oldest, isSpecZone(zone) ? zone.legInStartTime : key);
    }
    return oldest;
}

/**
 * One spec update of a timeframe's zones: keep the previous zones whose base starts before `scanStart`, find the
 * zones in `bars` (the bars from `scanStart` on), then drop the zones those bars invalidate. A zone already
 * removed (its key in `removedKeys`) is not found again, so it is reported as invalidated once.
 * @param {Map<number, Array<Object>>} previous
 * @param {Map<*, Object>|Array<Object>} bars - the bars from scanStart on, in time order
 * @param {number|undefined} scanStart - `getScanStartTime(previous)`
 * @param {Object} [p] - parameters
 * @param {Set<number>} [removedKeys] - keys of zones removed by earlier updates
 * @returns {{zones: Map<number, Array<Object>>, invalidated: Array<Object>}}
 */
function updateZoneMap(previous, bars, scanStart, p = DEFAULT_PARAMS, removedKeys = new Set()) {
    let merged = new Map();
    for (const [key, zone] of previous) {
        if (scanStart !== undefined && key < scanStart) {
            merged.set(key, zone);
        }
    }
    for (const [key, zone] of findSpecZones(bars, p)) {
        if (!removedKeys.has(key)) {
            merged.set(key, zone);
        }
    }
    return pruneInvalidatedZones(merged, bars, p);
}

/**
 * Every spec structure the zone updates of one timeframe have found, with its first invalidating bar once it has one
 * (issue #134). With it a zone update can start below the bars still held and give exactly what a scan of every bar
 * from its start would give (`updateZoneMapBounded`). Keys are the zones' first base bar times.
 */
class ZoneRegistry {
    constructor() {
        this.entries = new Map();   // key -> {zone, invalidation: ({time, close, reason}|null), pendingFrom}
        this.keys = [];             // the keys, ascending
        this.pending = new Set();   // keys whose pendingFrom is set
    }

    get size() {
        return this.keys.length;
    }

    get(key) {
        return this.entries.get(key);
    }

    /** Store a structure's latest zone; its invalidation is kept when it already has one. */
    setZone(key, zone) {
        let entry = this.entries.get(key);
        if (entry) {
            entry.zone = zone;
            return entry;
        }
        // pendingFrom: set while the invalidation (or its absence) rests on the newest bar, which may still change; the
        // next update checks the structure again from that bar
        entry = {zone: zone, invalidation: null, pendingFrom: null};
        this.entries.set(key, entry);
        let i = lowerBoundKeys(this.keys, key);
        this.keys.splice(i, 0, key);
        return entry;
    }

    /** Keys with `from <= key < to`, ascending. */
    keysBetween(from, to) {
        let out = [];
        for (let i = lowerBoundKeys(this.keys, from); i < this.keys.length && this.keys[i] < to; i++) {
            out.push(this.keys[i]);
        }
        return out;
    }

    /** Forget the structures with a key at or after `from` that are not in `keep`. */
    deleteFromExcept(from, keep) {
        // Only the tail from `from` on is touched, so the cost does not grow with the registry
        let start = lowerBoundKeys(this.keys, from);
        let tail = this.keys.splice(start);
        for (const key of tail) {
            if (keep.has(key)) {
                this.keys.push(key);
            } else {
                this.entries.delete(key);
                this.pending.delete(key);
            }
        }
    }

    /**
     * Record a structure's first invalidating bar (or none) as of `bars`. When it is the newest bar, or there is none,
     * the answer may change with the newest bar, so the structure is checked again from the newest bar next time.
     * @private
     */
    settle(key, hit, bars) {
        let entry = this.entries.get(key);
        let newest = bars.length > 0 ? bars[bars.length - 1].time : undefined;
        entry.invalidation = hit;
        entry.pendingFrom = hit === null ? (newest === undefined ? entry.pendingFrom : newest) :
            (hit.time === newest ? hit.time : null);
        if (entry.pendingFrom === null) {
            this.pending.delete(key);
        } else {
            this.pending.add(key);
        }
    }

    /** A structure the zone map holds: its own update checks it on every bar. @private */
    markValid(key) {
        let entry = this.entries.get(key);
        entry.invalidation = null;
        entry.pendingFrom = null;
        this.pending.delete(key);
    }

    /**
     * Check again the structures outside the zone map whose invalidation (or its absence) rested on the newest bar,
     * over `bars` from that bar on (the bars before it are final and did not invalidate them).
     * @param {Array<Object>} bars - in time order, starting at or before every pending bar
     * @param {Object} p - parameters
     */
    recheckPending(bars, p) {
        for (const key of Array.from(this.pending)) {
            let entry = this.entries.get(key);
            let from = entry.pendingFrom;
            this.settle(key, zoneInvalidation(entry.zone, bars.filter((bar) => bar.time >= from), p), bars);
        }
    }
}

/** First index in ascending `keys` whose key is >= `t`. @private */
function lowerBoundKeys(keys, t) {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (keys[mid] < t) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * `updateZoneMap` when the bars before `cut` may have been evicted (issue #134). `bars` are the bars from
 * max(scanStart, cut) on. The part of the scan below `cut` comes from `registry`, so the answer is the same as
 * `updateZoneMap(previous, <every bar from scanStart on>, scanStart, p, removedKeys)`, in the same order:
 *
 * - `cut` is a scan start already used (the first leg-in bar of a zone, so the bar before it is boring): no structure
 *   with a key at or after it has a leg-in that starts before it, so a scan of the held bars from `cut` finds those
 *   structures exactly, and the registry holds every structure with a key before it.
 * - A structure below `cut` that the scan would find again is either the zone that starts the scan (still valid: the
 *   same zone, its measures kept) or one removed earlier whose key was since forgotten. The bars before `cut` are
 *   final (only the newest bar of a timeframe changes, as the freshness counter assumes, T20), so its first
 *   invalidating bar is the one recorded when it was removed, and the zones still held have no invalidating bar
 *   before `cut`.
 *
 * Changes `registry`: it records the structures the held bars give and the invalidations found.
 * @param {Map<number, Array<Object>>} previous
 * @param {Map<*, Object>|Array<Object>} bars - the bars from max(scanStart, cut) on, in time order
 * @param {number|undefined} scanStart - `getScanStartTime(previous)`
 * @param {number} cut - the oldest bar time the bars cover in full (-Infinity when none was evicted)
 * @param {ZoneRegistry} registry
 * @param {Object} [p] - parameters
 * @param {Set<number>} [removedKeys]
 * @returns {{zones: Map<number, Array<Object>>, invalidated: Array<Object>}}
 */
function updateZoneMapBounded(previous, bars, scanStart, cut, registry, p = DEFAULT_PARAMS, removedKeys = new Set()) {
    let start = scanStart === undefined ? -Infinity : scanStart;
    let list = Array.from(bars.values());
    // Removed structures whose invalidation rested on the bar that was newest: that bar is final now
    registry.recheckPending(list, p);
    let merged = new Map();
    for (const [key, zone] of previous) {
        if (scanStart !== undefined && key < scanStart) {
            merged.set(key, zone);
        }
    }
    // Below the cut: the structures the scan would find again, from the registry, oldest first
    let known = new Map();
    if (start < cut) {
        for (const key of registry.keysBetween(start, cut)) {
            if (!removedKeys.has(key)) {
                let entry = registry.get(key);
                merged.set(key, previous.has(key) ? previous.get(key) : entry.zone);
                if (entry.invalidation !== null) {
                    known.set(key, entry.invalidation);
                }
            }
        }
    }
    // From the cut (or the scan start) on: the bars themselves
    let found = findSpecZones(list, p);
    registry.deleteFromExcept(Math.max(start, cut), found);
    for (const [key, zone] of found) {
        registry.setZone(key, zone);
        if (!removedKeys.has(key)) {
            merged.set(key, zone);
        } else if (registry.get(key).invalidation === null && !registry.pending.has(key)) {
            // Removed before the registry knew it: check it like the other removed structures
            registry.settle(key, zoneInvalidation(zone, list, p), list);
        }
    }
    let kept = new Map();
    let invalidated = [];
    for (const [key, zone] of merged) {
        let hit = known.has(key) ? known.get(key) : (isSpecZone(zone) ? zoneInvalidation(zone, list, p) : null);
        if (!registry.get(key)) {
            registry.setZone(key, zone);
        }
        if (hit) {
            registry.settle(key, hit, list);
            invalidated.push(Object.assign({key: key, zone: zone}, hit));
        } else {
            registry.markValid(key);
            kept.set(key, zone);
        }
    }
    return {zones: kept, invalidated: invalidated, found: found};
}

/**
 * A scan cut for a timeframe with no zone (issue #134): the first bar of the newest run of exciting bars that follows
 * a boring bar and is itself followed by a boring bar that is not the newest bar. No structure with a key before it
 * reads a bar from it on except that run, which is final, and none with a key at or after it has a leg-in that starts
 * before it, so `updateZoneMapBounded` may take the structures before it from the registry. Undefined when there is
 * none.
 * @param {Array<Object>} bars - bars in time order, the newest last
 * @param {Object} [p] - parameters (`excitingBodyFraction`)
 * @returns {number|undefined}
 */
function getStructureBoundary(bars, p = DEFAULT_PARAMS) {
    let exciting = (i) => candles.isExcitingBar(bars[i], p.excitingBodyFraction);
    // i: the boring bar that ends the run; it must not be the newest bar
    for (let i = bars.length - 2; i >= 2; i--) {
        if (exciting(i) || !exciting(i - 1)) {
            continue;
        }
        let start = i - 1;
        while (start > 0 && exciting(start - 1)) {
            start--;
        }
        if (start > 0) {
            return bars[start].time;
        }
    }
    return undefined;
}

/**
 * Time key of the newest base in a base map, compared as numbers; undefined for an empty map.
 * @param {Map<number, Array<Object>>} baseMap
 * @returns {number|undefined}
 */
function getNewestBaseTime(baseMap) {
    // The largest key, in one pass (issue #134). Keys are finite numbers (bar times); for any other key the old
    // numeric sort decides, so the answer is the same in every case
    let newest;
    for (const key of baseMap.keys()) {
        if (typeof key !== 'number' || !Number.isFinite(key)) {
            return Array.from(baseMap.keys()).sort((a, b) => a - b).pop();
        }
        if (newest === undefined || key > newest) {
            newest = key;
        }
    }
    return newest;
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
 * Sort zones into the zone maps by type. A spec zone goes by its fixed type. A plain base (legacy detection) goes
 * by its type at the current price, so under `legacy` a broken zone still flips type, as before T19.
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
    // One pass instead of a sort (issue #134). `[...entries].sort()` orders the entries by their strings, "key,zone";
    // Map keys are distinct, so the string of the key followed by a comma decides (barseries.compareKeys)
    let latest;
    let latestKey;
    for (const [key, zone] of zoneTypeMap) {
        if (latest === undefined || compareKeys(key, latestKey) > 0) {
            latest = zone;
            latestKey = key;
        }
    }
    return (latest) ? latest : false;
}

/**
 * Opposing zone for a trade: walking the zone map from the last key back, the first zone whose first bar is
 * before `zoneFirstTime`, or the oldest one when none is. False when the map is empty.
 * @param {Map<number, Array<Object>>} zoneTypeMap
 * @param {number} zoneFirstTime
 * @returns {Array<Object>|false}
 */
function getOpposingZoneFrom(zoneTypeMap, zoneFirstTime) {
    // One pass instead of a sort (issue #134), in the order of `getLatestZone`: the last zone in that order whose
    // first bar is before zoneFirstTime, else the first zone in that order
    let first;
    let firstKey;
    let best;
    let bestKey;
    for (const [key, zone] of zoneTypeMap) {
        if (first === undefined || compareKeys(key, firstKey) < 0) {
            first = zone;
            firstKey = key;
        }
        if (zone[0].time < zoneFirstTime && (best === undefined || compareKeys(key, bestKey) > 0)) {
            best = zone;
            bestKey = key;
        }
    }
    if (best !== undefined) {
        return best;
    }
    return first === undefined ? false : first;
}

module.exports = {
    ZONE_TYPE,
    DETECTION,
    DISTAL_SPAN,
    PROXIMAL_MODE,
    getZoneProperties,
    legacyGetZoneProperties,
    isSpecZone,
    isSupply,
    isDemand,
    discoverBasesFromBars: legacyDiscoverBasesFromBars,
    legacyDiscoverBasesFromBars,
    findSpecZones,
    zoneInvalidation,
    pruneInvalidatedZones,
    getScanStartTime,
    getOldestRetainedTime,
    updateZoneMap,
    updateZoneMapBounded,
    getStructureBoundary,
    ZoneRegistry,
    getNewestBaseTime,
    getZoneTypes,
    classifyZones,
    getLatestZone,
    getOpposingZoneFrom
};
