/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Funding-decile filter (variant V04, docs/variant-funding-decile.md). Off by default.
 *
 * Extreme positive perpetual funding marks crowded longs. With the filter on, a zone bracket that would open a NEW
 * long is kept out of the queue when the funding of the last 8 hours is in the top decile of the trailing year. A
 * short is never blocked (the plan's evidence is one-sided). The filter can only stop a bracket from being queued.
 *
 * Pure: everything it reads is passed in. Funding rows are `{time_ms, interest_1h}` as `loadFundingRows`
 * (src/backtest/fundinghistory.js) returns them; a row's `interest_1h` is the funding of the hour that ENDS at
 * `time_ms`, so it is known only from `time_ms` on. At a decision time `now` only rows with `time_ms <= now` are read.
 */

const zoneBreak = require('./zonebreak');

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;

/** Allowed values of the `fundingFilter` parameter. Absent means off. */
const MODES = Object.freeze(['off', 'on']);
/** Hours summed into one funding measure (research default: Deribit quotes funding per 8 hours, `interest_8h`). */
const MEASURE_HOURS = 8;
/** Reference window of the deciles, calendar days back from the decision hour (research default). */
const WINDOW_DAYS = 365;
/** Fewest measures the window must hold before the filter acts: 90% of the window's 8,760 hours (research default). */
const MIN_MEASURES = Math.ceil(0.9 * WINDOW_DAYS * 24);
/** The top decile: at least 9 in 10 of the window's measures are strictly below the current one (integer test). */
const TOP_SHARE = Object.freeze({below: 9, of: 10});
/** The reason a blocked bracket carries in the decision record and in a StrategyEngine intent. */
const REASON = 'Funding in its top decile';

/** True when the parameters turn the filter on. */
function isOn(params) {
    return !!params && params.fundingFilter === 'on';
}

/**
 * Throws unless `params.fundingFilter` is absent, 'off' or 'on'; and, when it is 'on', unless the zone trade mode is
 * the reversal mode: the filter vetoes the reversal entries of determineTrades, and `zoneTradeMode: 'break_retest'`
 * (V03) takes none, so the filter would never act. Works on engine parameters and on a raw config.
 */
function assertMode(params) {
    let value = params ? params.fundingFilter : undefined;
    if (value !== undefined && !MODES.includes(value)) {
        throw new Error(`fundingFilter must be one of ${MODES.join(', ')}`);
    }
    if (isOn(params) && zoneBreak.isOn(params)) {
        throw new Error("fundingFilter 'on' applies to the reversal zone entries; zoneTradeMode break_retest has none");
    }
}

/**
 * Throws as `assertMode` does; and, when the filter is 'on', unless a non-empty funding source is given. There is no
 * live funding source in the engine, so a live start with the filter on is refused here rather than letting every
 * trade pass; an empty array is refused for the same reason (with no rows the filter blocks nothing).
 * @param {Object} params
 * @param {Array|undefined|null} [fundingRows] - the funding source the engine was given
 */
function assertFundingFilter(params, fundingRows) {
    assertMode(params);
    if (!isOn(params)) {
        return;
    }
    if (!Array.isArray(fundingRows)) {
        throw new Error("fundingFilter 'on' needs funding history (the engine option fundingRows); the live engine " +
            'has no funding source, so it refuses to start rather than pass every trade');
    }
    if (fundingRows.length === 0) {
        throw new Error("fundingFilter 'on' needs at least one funding row: an empty fundingRows array would pass " +
            'every trade');
    }
}

/**
 * The first epoch ms of funding a run needs for a decision at `replayFrom`: the window, plus the hours of one
 * measure. Rows before it are never read by `check` for a decision at or after `replayFrom`.
 * @param {number} replayFrom
 * @returns {number}
 */
function fundingFrom(replayFrom) {
    return replayFrom - WINDOW_DAYS * DAY_MS - MEASURE_HOURS * HOUR_MS;
}

/**
 * The funding measure at every hour where it is defined: the sum of `interest_1h` over the MEASURE_HOURS rows that
 * end at that hour, when all of them are present (no gap). Each measure reads only its own row and the earlier ones.
 * @param {Array<{time_ms: number, interest_1h: number}>} rows - oldest first, whole hours, strictly increasing
 * @returns {{times: Array<number>, values: Array<number>}}
 */
function measures(rows) {
    let times = [];
    let values = [];
    for (let i = 0; i < rows.length; i++) {
        let t = rows[i].time_ms;
        if (!Number.isInteger(t) || t % HOUR_MS !== 0 || !Number.isFinite(rows[i].interest_1h) ||
            (i > 0 && t <= rows[i - 1].time_ms)) {
            throw new Error(`fundingFilter: funding row ${i} is not a whole-hour row in time order`);
        }
        if (i < MEASURE_HOURS - 1 || rows[i - MEASURE_HOURS + 1].time_ms !== t - (MEASURE_HOURS - 1) * HOUR_MS) {
            continue;
        }
        let sum = 0;
        for (let k = i - MEASURE_HOURS + 1; k <= i; k++) {
            sum += rows[k].interest_1h;
        }
        times.push(t);
        values.push(sum);
    }
    return {times, values};
}

// One measure series per rows array: both engine paths and every decision of a run share it
const CACHE = new WeakMap();

/** `measures(rows)`, computed once per rows array. */
function series(rows) {
    let s = CACHE.get(rows);
    if (!s) {
        s = measures(rows);
        CACHE.set(rows, s);
    }
    return s;
}

/** Index of the last element of the sorted `times` that is <= `t`, or -1. */
function lastAtOrBefore(times, t) {
    let lo = 0;
    let hi = times.length - 1;
    let found = -1;
    while (lo <= hi) {
        let mid = (lo + hi) >> 1;
        if (times[mid] <= t) {
            found = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    return found;
}

/**
 * Where the funding of the last 8 hours stands at `now`, and whether it blocks a bracket on `direction`.
 *
 * - The current measure is the one of the hour H = `now` rounded down to the whole hour: the 8 hours that ended at H.
 *   With no measure at H (a missing row in those 8 hours, or no funding yet) nothing is blocked.
 * - The reference is every measure of an hour in (H - 365 days, H], the current one included. With fewer than
 *   MIN_MEASURES of them nothing is blocked.
 * - Top decile: at least 90% of the reference is strictly below the current measure. A value tied with others is
 *   ranked by the values strictly below it only, so a tie never pushes a value into the top decile.
 * - Only a 'buy' (a new long) in the top decile is blocked.
 *
 * @param {string} direction - 'buy' or 'sell' (the bracket's direction)
 * @param {Array<{time_ms: number, interest_1h: number}>} rows
 * @param {number} now - the decision time, epoch ms
 * @returns {{blocked: (string|null), fundingFilter: {hour: (number|null), measure: (number|null),
 *          below: (number|null), n: number, topDecile: (boolean|null), reason: (string|null)}}}
 */
function check(direction, rows, now) {
    let s = series(rows);
    let hour = now - (now % HOUR_MS);
    let idx = lastAtOrBefore(s.times, now);
    let facts = {hour: hour, measure: null, below: null, n: 0, topDecile: null, reason: null};
    if (idx < 0 || s.times[idx] !== hour) {
        facts.reason = `no funding for the ${MEASURE_HOURS} hours ending at the decision hour`;
        return {blocked: null, fundingFilter: facts};
    }
    let lo = lastAtOrBefore(s.times, hour - WINDOW_DAYS * DAY_MS) + 1;
    let current = s.values[idx];
    facts.measure = current;
    facts.n = idx - lo + 1;
    if (facts.n < MIN_MEASURES) {
        facts.reason = 'too little funding history';
        return {blocked: null, fundingFilter: facts};
    }
    let below = 0;
    for (let k = lo; k <= idx; k++) {
        if (s.values[k] < current) {
            below++;
        }
    }
    facts.below = below;
    facts.topDecile = below * TOP_SHARE.of >= TOP_SHARE.below * facts.n;
    return {blocked: facts.topDecile && direction === 'buy' ? REASON : null, fundingFilter: facts};
}

module.exports = {MODES, MEASURE_HOURS, WINDOW_DAYS, MIN_MEASURES, TOP_SHARE, REASON, HOUR_MS, isOn,
    assertMode, assertFundingFilter, fundingFrom, measures, series, check};
