/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// BarSeries: the engine's bar map for one timeframe, kept in sorted order (issue #123).
//
// It is a Map (bar time -> bar), so every existing reader still works, and it also keeps its keys in the order
// the engine has always used, `[...map.entries()].sort()` with no comparator. Range reads then become binary
// searches instead of a copy and sort of the whole map, and zone touch counts are extended bar by bar instead
// of recounted from the zone's end on every call.
//
// The results are the same as the old code's in every case:
// - The fast paths run only while the series is "regular": every key is an integer time with 13 digits
//   (2001-09-09 to 2286-11-20) and equals its bar's `time`. Then the default sort order is numeric order, and a
//   time range is a contiguous run of keys. Any other key or bar (a test with small numbers, a key that differs
//   from its bar's time) switches the series to the old copy-and-sort code until that entry is removed.
// - A cached touch count is reused only when nothing at or before the last bar it counted has changed since:
//   any edit of an existing bar, any insert before the last key and any delete other than the oldest bar resets
//   every cache of the series. Appending a newer bar and evicting the oldest bar keep them.
// Not detected: changing a bar object's `time` in place after it was added. The engine never does; set a new bar
// object instead.

/** True when `key` is a 13-digit integer time equal to its bar's time. */
function isRegular(key, bar) {
    return Number.isInteger(key) && key >= 1e12 && key < 1e13 && bar !== null && typeof bar === 'object' &&
        bar.time === key;
}

/** Order of `[key, bar]` entries under the default sort: by the string of the key followed by a comma. */
function compareKeys(a, b) {
    const sa = String(a) + ',';
    const sb = String(b) + ',';
    return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

/** First index in sorted `keys` whose key is >= `t` (numeric; regular series only). */
function lowerBound(keys, t) {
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

/** First index in sorted `keys` whose key is > `t` (numeric; regular series only). */
function upperBound(keys, t) {
    let lo = 0;
    let hi = keys.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (keys[mid] <= t) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

class BarSeries extends Map {

    /**
     * @param {Iterable<[number, Object]>} [entries]
     */
    constructor(entries) {
        super();
        this._keys = [];        // keys in default-sort order
        this._irregular = 0;    // entries for which isRegular() is false
        this._epoch = 0;        // bumped by every change other than an append or an eviction of the oldest bar
        this._touch = new WeakMap();    // zone array -> cached touch count state
        if (entries) {
            for (const [key, bar] of entries) {
                this.set(key, bar);
            }
        }
    }

    set(key, bar) {
        if (super.has(key)) {
            this._irregular -= isRegular(key, super.get(key)) ? 0 : 1;
            this._epoch++;
        } else {
            const keys = this._keys;
            const n = keys.length;
            if (n === 0 || compareKeys(keys[n - 1], key) < 0) {
                keys.push(key);
            } else {
                let lo = 0;
                let hi = n;
                while (lo < hi) {
                    const mid = (lo + hi) >>> 1;
                    if (compareKeys(keys[mid], key) < 0) {
                        lo = mid + 1;
                    } else {
                        hi = mid;
                    }
                }
                keys.splice(lo, 0, key);
                this._epoch++;
            }
        }
        this._irregular += isRegular(key, bar) ? 0 : 1;
        return super.set(key, bar);
    }

    delete(key) {
        if (!super.has(key)) {
            return false;
        }
        this._irregular -= isRegular(key, super.get(key)) ? 0 : 1;
        const keys = this._keys;
        // findIndex with Object.is finds NaN too, which indexOf would miss (Map treats NaN as one key)
        const index = keys.findIndex((k) => Object.is(k, key) || k === key);
        if (index === 0) {
            keys.shift();
        } else {
            keys.splice(index, 1);
            this._epoch++;
        }
        return super.delete(key);
    }

    clear() {
        this._keys = [];
        this._irregular = 0;
        this._epoch++;
        return super.clear();
    }

    /** True while every entry is regular, so the fast paths give the old results. */
    isRegular() {
        return this._irregular === 0;
    }

    /** Smallest key, or Infinity when empty (regular series only). */
    firstKey() {
        return this._keys.length > 0 ? this._keys[0] : Infinity;
    }

    /**
     * Index range [start, end) of the bars `getBarsMapped(this, from, to, now)` returns. Regular series only.
     * Throws a TypeError on an empty series, as the old code did.
     * @private
     */
    _span(from, to, now) {
        const keys = this._keys;
        if (keys.length === 0) {
            // The old code read `.time` of the missing first bar
            throw new TypeError("Cannot read properties of undefined (reading 'time')");
        }
        from = Math.min(Math.max(from, keys[0]), now);
        to = Math.min(Math.min(to, keys[keys.length - 1]), now);
        if (!(from <= to)) {
            return [0, 0];
        }
        return [lowerBound(keys, from), upperBound(keys, to)];
    }

    /**
     * Bars between `from` and `to`, clamped to the first and last bar and to `now`, as a Map in time order.
     * Same result as the old `getBarsMapped`.
     * @returns {Map<number, Object>}
     */
    range(from, to, now) {
        if (!this.isRegular()) {
            return sortedRange(this, from, to, now);
        }
        const [start, end] = this._span(from, to, now);
        const out = new Map();
        for (let i = start; i < end; i++) {
            const key = this._keys[i];
            out.set(key, super.get(key));
        }
        return out;
    }

    /**
     * `Array.from(range(from, to, now).values())` without building the Map (issue #134). Regular series only.
     * @returns {Array<Object>}
     */
    rangeValues(from, to, now) {
        const [start, end] = this._span(from, to, now);
        const out = [];
        for (let i = start; i < end; i++) {
            out.push(super.get(this._keys[i]));
        }
        return out;
    }

    /**
     * The last `count` bars at or before `to`, oldest first (a binary search; regular series only).
     * @param {number} to
     * @param {number} count
     * @returns {Array<Object>}
     */
    tail(to, count) {
        const keys = this._keys;
        const end = upperBound(keys, to);
        const out = [];
        for (let i = Math.max(0, end - count); i < end; i++) {
            out.push(super.get(keys[i]));
        }
        return out;
    }

    /**
     * The newest `count` bars at or before `now` that `keep` accepts, oldest first (issue #514): the last `count`
     * entries of `rangeValues(-Infinity, now, now).filter(keep)`, found by walking back from `now`, so a reader of
     * the newest closed bars does not copy the whole series. Regular series only.
     * @param {number} now
     * @param {number} count
     * @param {function(Object): boolean} keep
     * @returns {Array<Object>}
     */
    lastWhere(now, count, keep) {
        const keys = this._keys;
        const out = [];
        for (let i = upperBound(keys, now) - 1; i >= 0 && out.length < count; i--) {
            const bar = super.get(keys[i]);
            if (keep(bar)) {
                out.push(bar);
            }
        }
        return out.reverse();
    }

    /**
     * The bars after `after` and at or before `now` that `keep` accepts, oldest first (issue #514): the entries of
     * `rangeValues(-Infinity, now, now)` whose time is above `after`, filtered by `keep`, found by a binary search
     * for `after`. Regular series only.
     * @param {number} after
     * @param {number} now
     * @param {function(Object): boolean} keep
     * @returns {Array<Object>}
     */
    afterWhere(after, now, keep) {
        const keys = this._keys;
        const out = [];
        for (let i = upperBound(keys, after); i < keys.length && keys[i] <= now; i++) {
            const bar = super.get(keys[i]);
            if (keep(bar)) {
                out.push(bar);
            }
        }
        return out;
    }

    /**
     * The first bar after `after` and at or before `now` that `keep` accepts, or null (issue #514): the first entry
     * of `afterWhere(after, now, keep)`, without reading the bars past it. Regular series only.
     * @param {number} after
     * @param {number} now
     * @param {function(Object): boolean} keep
     * @returns {?Object}
     */
    firstAfter(after, now, keep) {
        const keys = this._keys;
        for (let i = upperBound(keys, after); i < keys.length && keys[i] <= now; i++) {
            const bar = super.get(keys[i]);
            if (keep(bar)) {
                return bar;
            }
        }
        return null;
    }

    /**
     * Touch count of `zone` over `range(zone's last bar time, to, now)`, extended from the last call when the
     * bars it already counted are unchanged.
     * @param {Array<Object>} zone
     * @param {number} to
     * @param {number} now
     * @param {function(Array<Object>): {add: function(Object): void, count: function(): number, key: string}}
     *        createCounter - freshness.createTouchCounter
     * @param {function(Array<Object>, Iterable): number} countAll - freshness.getZoneTouchCount, for the slow path
     * @returns {number}
     */
    touchCount(zone, to, now, createCounter, countAll) {
        const from = zone[zone.length - 1].time;
        if (!this.isRegular()) {
            return countAll(zone, sortedRange(this, from, to, now));
        }
        const [start, end] = this._span(from, to, now);
        const keys = this._keys;
        const counter = createCounter(zone);
        let state = this._touch.get(zone);
        let next = start;
        if (state && state.epoch === this._epoch && state.startKey === keys[start] && state.zoneKey === counter.key) {
            // The cached count covered keys[start] .. state.lastKey; that run is unchanged, so carry on after it
            const resume = state.lastKey === undefined ? start : upperBound(keys, state.lastKey);
            if (resume <= end) {
                next = resume;
            } else {
                state = undefined;
            }
        } else {
            state = undefined;
        }
        if (state === undefined) {
            state = {epoch: this._epoch, startKey: keys[start], zoneKey: counter.key, counter: counter,
                lastKey: undefined};
            this._touch.set(zone, state);
        }
        for (let i = next; i < end; i++) {
            state.counter.add(super.get(keys[i]));
            state.lastKey = keys[i];
        }
        return state.counter.count();
    }
}

/**
 * The old `getBarsMapped`: copy and sort the whole map, clamp, filter. Used for plain Maps and irregular series.
 * @param {Map<number, Object>} barMap
 * @returns {Map<number, Object>}
 */
function sortedRange(barMap, from, to, now) {
    let sorted = [...Map.prototype.entries.call(barMap)].sort();
    let firstBar = sorted.length > 0 ? sorted[0][1] : undefined;
    let lastBar = sorted.length > 0 ? sorted[sorted.length - 1][1] : undefined;
    from = Math.min(Math.max(from, firstBar.time), now);
    to = Math.min(Math.min(to, lastBar.time), now);
    return new Map(sorted.filter(([, v]) => (from <= v.time && v.time <= to)));
}

/**
 * Bars of any bar map between `from` and `to`, clamped to the first and last bar and to `now`: a BarSeries
 * answers with binary searches, any other Map with the old copy and sort.
 * @param {Map<number, Object>} barMap
 * @returns {Map<number, Object>}
 */
function getRange(barMap, from, to, now) {
    if (barMap instanceof BarSeries) {
        return barMap.range(from, to, now);
    }
    return sortedRange(barMap, from, to, now);
}

module.exports = {BarSeries, getRange, sortedRange, compareKeys, isRegular};
