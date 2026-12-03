/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Zone freshness (spec section 5, images 28 and 29). Pure functions. Two rule sets, chosen by `freshnessRules`:
//
// - `spec` (default, task T20): count VISITS. A visit is a run of consecutive bars that overlap the zone between its
//   proximal and distal lines, by wick or by body (`freshnessTouch`). Counting starts after the leg-out ends. Price
//   must leave the zone completely before a new visit can start. A visit still in progress at the newest bar is
//   counted. Score: 0 visits 3, 1 visit 1.5, 2 or more 0 (image29). The visit count is kept per zone and advanced
//   from the last bar examined (`advanceTracker`), so the engine does not rescan history on every bar.
//   The one definition of "fresh" is `isFreshVisits`: a zone is fresh while its visits are at most
//   `freshMaxVisits` (default 0, spec section 12 item 9). Both the curve (through `classifyZones`) and any trade
//   selection ask this one function.
// - `legacy`: the count before T20 (`legacyGetZoneTouchCount`, `legacyIsFresh`). Kept for backtest comparison only:
//   TradingLogic.init refuses it outside a backtest.
//
// What is from the source and what is a research default (untested) is in spec section 5 and section 12 items 8 and 9.

const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');

// ---- Legacy (before T20). Backtest comparison only. ----

/**
 * LEGACY. A touch counter for one zone: feed it the bars after the zone, in time order, one at a time with `add`, and
 * read the count so far with `count`. It counts how often the bars move into or out of the zone (lowest low to
 * highest high of the zone). A bar counts as inside only when all four of its prices are inside, so a wick that
 * pokes in and leaves is missed, and the leg-out itself counts as one crossing. The engine's bar series
 * (src/engine/barseries.js) keeps one per zone and feeds it only the bars added since its last call (issue #123).
 * `key` names the zone extremes the count depends on.
 * @param {Array<Object>} zone
 * @returns {{add: function(Object): void, count: function(): number, key: string}}
 */
function legacyCreateTouchCounter(zone) {
    let zoneMin = candles.getMinBaseLow(zone);
    let zoneMax = candles.getMaxBaseHigh(zone);

    let inside;
    let currentInside;
    let currentAbove;
    let currentBelow;
    let crosses = 0;
    let processFirstBar = true;

    return {
        key: zoneMin + '|' + zoneMax,
        add(bar) {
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
        },
        count() {
            return crosses;
        }
    };
}

/**
 * LEGACY count over a whole range.
 * @param {Array<Object>} zone
 * @param {Iterable<[*, Object]>} barsFromZoneEnd - `[key, bar]` pairs in time order, from the zone's last bar on
 * @returns {number}
 */
function legacyGetZoneTouchCount(zone, barsFromZoneEnd) {
    let counter = legacyCreateTouchCounter(zone);
    for (const [, bar] of barsFromZoneEnd) {
        counter.add(bar);
    }
    return counter.count();
}

/**
 * LEGACY. A zone is fresh while its touch count is at most `maxTouches`.
 * @param {number} touchCount
 * @param {number} [maxTouches]
 * @returns {boolean}
 */
function legacyIsFresh(touchCount, maxTouches = DEFAULT_PARAMS.freshMaxTouches) {
    let fresh = true;
    if (touchCount > maxTouches) {
        fresh = false;
    }
    return fresh;
}

// ---- Spec (task T20) ----

/**
 * The lines a visit is measured against, low and high. A spec zone carries its proximal and distal lines (fixed at
 * detection). A plain base (found by the legacy zone detection) has none: its lines are the lowest and highest
 * candle bodies in the base, which is where that detection draws them (`zones.legacyGetZoneProperties`).
 * @param {Array<Object>} zone
 * @returns {{low: number, high: number}}
 */
function zoneBounds(zone) {
    if (Number.isFinite(zone.proximal) && Number.isFinite(zone.distal)) {
        return {low: Math.min(zone.proximal, zone.distal), high: Math.max(zone.proximal, zone.distal)};
    }
    return {low: candles.getMinBaseBody(zone), high: candles.getMaxBaseBody(zone)};
}

/**
 * Where counting starts. A spec zone knows where its leg-out ends (`legOutEndTime`): bars after that bar count. A
 * plain base does not: bars after its last base bar count, except the exciting bars that follow it at once (its
 * leg-out), which are skipped.
 * @param {Array<Object>} zone
 * @returns {{after: number, skipLegOut: boolean}}
 */
function countingStart(zone) {
    if (Number.isFinite(zone.legOutEndTime)) {
        return {after: zone.legOutEndTime, skipLegOut: false};
    }
    return {after: zone[zone.length - 1].time, skipLegOut: true};
}

/**
 * True when the bar overlaps the zone: its wick (`wick`) or its body (`body`) reaches at least one line of the
 * zone, or spans it. Touching a line exactly counts.
 * @param {Object} bar
 * @param {{low: number, high: number}} bounds
 * @param {string} touch - 'wick' or 'body'
 * @returns {boolean}
 */
function overlapsZone(bar, bounds, touch) {
    let low = touch === 'body' ? Math.min(bar.open, bar.close) : bar.low;
    let high = touch === 'body' ? Math.max(bar.open, bar.close) : bar.high;
    return low <= bounds.high && high >= bounds.low;
}

// The last signature built for each spec zone, with the values it was built from (issue #134: building the string for
// every zone on every bar was a tenth of a long replay). Reused only while those values are the same.
const SIGNATURES = new WeakMap();

/** What makes a tracker's earlier answer invalid: the zone, the start of counting or a setting changed. @private */
function trackerSignature(zone, p) {
    let spec = Number.isFinite(zone.proximal) && Number.isFinite(zone.distal) && Number.isFinite(zone.legOutEndTime);
    if (spec) {
        let memo = SIGNATURES.get(zone);
        if (memo && memo.proximal === zone.proximal && memo.distal === zone.distal &&
            memo.legOutEndTime === zone.legOutEndTime && memo.touch === p.freshnessTouch &&
            memo.fraction === p.excitingBodyFraction) {
            return memo.signature;
        }
        let signature = buildSignature(zone, p);
        SIGNATURES.set(zone, {proximal: zone.proximal, distal: zone.distal, legOutEndTime: zone.legOutEndTime,
            touch: p.freshnessTouch, fraction: p.excitingBodyFraction, signature: signature});
        return signature;
    }
    return buildSignature(zone, p);
}

/** @private */
function buildSignature(zone, p) {
    let bounds = zoneBounds(zone);
    let start = countingStart(zone);
    return [start.after, start.skipLegOut, bounds.low, bounds.high, p.freshnessTouch, p.excitingBodyFraction].join('|');
}

/**
 * A new visit counter for a zone, at the start of counting.
 * @param {Array<Object>} zone
 * @param {Object} [p] - parameters (`freshnessTouch`, `excitingBodyFraction`)
 * @returns {{signature: string, visits: number, inVisit: boolean, skipLegOut: boolean, lastTime: number,
 *          hasBar: boolean, before: (Object|null)}}
 */
function createTracker(zone, p = DEFAULT_PARAMS) {
    let start = countingStart(zone);
    return {
        signature: trackerSignature(zone, p),
        visits: 0,
        inVisit: false,
        skipLegOut: start.skipLegOut,
        // Time of the last bar examined (or of the bar counting starts after, while hasBar is false)
        lastTime: start.after,
        hasBar: false,
        // The counter as it was before the last bar examined, so that bar can be examined again when it grows
        before: null
    };
}

/**
 * Advance a visit counter over the bars it has not seen. The newest bar it saw is examined again, because the bar
 * in progress changes until it closes; every older bar is examined once. A visit in progress at the newest bar
 * counts as a visit. Changes the tracker.
 * @param {Object} tracker - from `createTracker`
 * @param {Array<Object>} bars - bars in time order (the whole series, or any part that starts at or before the
 *        tracker's last bar)
 * @param {Object} zone - the zone the tracker belongs to
 * @param {Object} [p] - parameters
 * @returns {Object} the same tracker
 */
function advanceTracker(tracker, bars, zone, p = DEFAULT_PARAMS) {
    let bounds = zoneBounds(zone);
    // First bar at or after the last one examined (binary search: the bars before it are not touched)
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
        let mid = (lo + hi) >> 1;
        if (bars[mid].time < tracker.lastTime) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    for (let i = lo; i < bars.length; i++) {
        let bar = bars[i];
        if (bar.time === tracker.lastTime) {
            if (!tracker.hasBar) {
                continue; // the last bar of the leg-out (or of the base), not counted
            }
            tracker.visits = tracker.before.visits;
            tracker.inVisit = tracker.before.inVisit;
            tracker.skipLegOut = tracker.before.skipLegOut;
        }
        tracker.before = {visits: tracker.visits, inVisit: tracker.inVisit, skipLegOut: tracker.skipLegOut};
        tracker.lastTime = bar.time;
        tracker.hasBar = true;

        if (tracker.skipLegOut) {
            if (candles.isExcitingBar(bar, p.excitingBodyFraction)) {
                continue;
            }
            tracker.skipLegOut = false;
        }
        if (overlapsZone(bar, bounds, p.freshnessTouch)) {
            if (!tracker.inVisit) {
                tracker.visits++;
                tracker.inVisit = true;
            }
        } else {
            tracker.inVisit = false;
        }
    }
    return tracker;
}

/**
 * Visits to a zone, counted from scratch over the bars.
 * @param {Array<Object>} zone
 * @param {Array<Object>|function(number): Array<Object>} bars - bars in time order, from any time at or before the
 *        zone's leg-out end; or a function that returns the bars at or after the time it is given (a bar series
 *        answers it with a binary search)
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function countVisits(zone, bars, p = DEFAULT_PARAMS) {
    let tracker = createTracker(zone, p);
    return advanceTracker(tracker, typeof bars === 'function' ? bars(tracker.lastTime) : bars, zone, p).visits;
}

/**
 * Visits to a zone, advanced from the counter kept in `trackers` (a Map keyed by the zone's first bar time) when
 * one is given and still valid, else counted from scratch.
 * @param {Array<Object>} zone
 * @param {Array<Object>|function(number): Array<Object>} bars - bars in time order, or a function that returns the
 *        bars at or after the time it is given (the counter asks for the bars from its last bar on)
 * @param {Object} [p] - parameters
 * @param {Map<number, Object>} [trackers] - changed: the zone's counter is stored in it
 * @returns {number}
 */
function visitsOf(zone, bars, p = DEFAULT_PARAMS, trackers) {
    if (!trackers) {
        return countVisits(zone, bars, p);
    }
    let key = zone[0].time;
    let tracker = trackers.get(key);
    if (!tracker || tracker.signature !== trackerSignature(zone, p)) {
        tracker = createTracker(zone, p);
        trackers.set(key, tracker);
    }
    return advanceTracker(tracker, typeof bars === 'function' ? bars(tracker.lastTime) : bars, zone, p).visits;
}

/**
 * The oldest bar time the spec freshness of a zone reads on its next call (issue #134): its visit counter's last bar,
 * which `advanceTracker` examines again, or the start of counting when the zone has no counter yet (or one built for
 * other lines, which `visitsOf` replaces). Bars before it are never read again.
 * @param {Array<Object>} zone
 * @param {Object} [p] - parameters
 * @param {Map<number, Object>} [trackers]
 * @returns {number}
 */
function oldestTimeNeeded(zone, p = DEFAULT_PARAMS, trackers) {
    let tracker = trackers ? trackers.get(zone[0].time) : undefined;
    if (tracker && tracker.signature === trackerSignature(zone, p)) {
        return tracker.lastTime;
    }
    return countingStart(zone).after;
}

/**
 * Freshness score from the visit count (image29): no return is Best, the first retracement Good, the second or
 * later Poor.
 * @param {number} visits
 * @param {Object} [p] - parameters (`freshnessScoreFresh`, `freshnessScoreRetested`, `freshnessScoreStale`)
 * @returns {number}
 */
function scoreVisits(visits, p = DEFAULT_PARAMS) {
    if (visits === 0) {
        return p.freshnessScoreFresh;
    }
    return visits === 1 ? p.freshnessScoreRetested : p.freshnessScoreStale;
}

/**
 * THE definition of a fresh zone under the spec rules: its visits are at most `maxVisits` (spec section 12 item 9:
 * 0, so a zone scored 1.5 is not fresh). The curve and trade selection both ask this function.
 * @param {number} visits
 * @param {number} [maxVisits]
 * @returns {boolean}
 */
function isFreshVisits(visits, maxVisits = DEFAULT_PARAMS.freshMaxVisits) {
    return visits <= maxVisits;
}

/**
 * A zone's freshness under the rules in `p.freshnessRules`.
 * @param {Array<Object>} zone
 * @param {Array<Object>|function(number): Array<Object>} bars - bars in time order, up to now; or a function that
 *        returns the bars at or after the time it is given
 * @param {Object} [p] - parameters
 * @param {Map<number, Object>} [trackers] - visit counters kept between calls (spec rules only)
 * @returns {{count: number, fresh: boolean, score: (number|null)}} `count` is the visit count (spec) or the
 *          legacy touch count; `score` is the freshness score under the spec rules, null under legacy (the odds
 *          enhancers score the legacy touch count)
 */
function assess(zone, bars, p = DEFAULT_PARAMS, trackers) {
    if (p.freshnessRules === 'legacy') {
        let from = zone[zone.length - 1].time;
        let pairs = [];
        for (const bar of (typeof bars === 'function' ? bars(from) : bars)) {
            if (bar.time >= from) {
                pairs.push([bar.time, bar]);
            }
        }
        let touches = legacyGetZoneTouchCount(zone, pairs);
        return {count: touches, fresh: legacyIsFresh(touches, p.freshMaxTouches), score: null};
    }
    let visits = visitsOf(zone, bars, p, trackers);
    return {count: visits, fresh: isFreshVisits(visits, p.freshMaxVisits), score: scoreVisits(visits, p)};
}

module.exports = {
    legacyGetZoneTouchCount, legacyCreateTouchCounter, legacyIsFresh,
    // The names the legacy functions had before T20, which the bar series and its tests still use
    getZoneTouchCount: legacyGetZoneTouchCount, createTouchCounter: legacyCreateTouchCounter, isFresh: legacyIsFresh,
    zoneBounds, countingStart, overlapsZone, createTracker, advanceTracker, countVisits, visitsOf, scoreVisits,
    isFreshVisits, assess, oldestTimeNeeded
};
