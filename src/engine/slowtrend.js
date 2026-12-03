/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The slow-trend gate (variant V02, docs/variant-slow-trend.md). Off unless the parameter `slowTrendGate` is 'on'.
//
// The slow trend is the time-series momentum benchmark's direction (src/strategies/tsmom.js, docs/benchmark-tsmom.md),
// on the daily bars that have closed: t is the open time of the last closed daily bar, and for each lookback L in
// LOOKBACK_DAYS the sign of close(t) / close(t - L days) - 1. The blend is the mean of the three signs; the direction
// is the sign of the blend: 1 (up), -1 (down) or 0 (flat). A missing close (too little history, or a gap) gives no
// direction (null).
//
// The gate blocks a buy when the direction is -1 and a sell when it is 1. A flat or unknown direction blocks nothing.
// It can only stop a bracket from being queued: it never places, widens or keeps one, and it does not touch a bracket
// already queued, an order already resting or a position already open.
//
// Pure: no clock, no I/O. It reads only bars closed by `now`, whatever else the caller passes.

const {timeframeMinutes} = require('./market');

const DAY_MINUTES = 24 * 60;
const DAY_MS = DAY_MINUTES * 60 * 1000;
/** The benchmark's lookbacks in calendar days (docs/benchmark-tsmom.md, "Parameters"). Fixed: not a parameter. */
const LOOKBACK_DAYS = Object.freeze([28, 56, 84]);
/** Values of `slowTrendGate`. Absent means 'off'. */
const GATE_VALUES = Object.freeze(['off', 'on']);
/** The reason a blocked bracket gets, in the trade intent and the decision record. */
const REASON = 'Against the slow trend';
const ROLES = Object.freeze(['HTF', 'ITF', 'LTF']);

/** True when the gate is on. */
function isOn(params) {
    return params.slowTrendGate === 'on';
}

/**
 * Refuse an unknown `slowTrendGate` value, or the gate on a timeframe set with no daily bar.
 * @param {Object} params
 * @param {{HTF: *, ITF: *, LTF: *}} [timeframes] - checked only when given and the gate is on
 * @throws {Error}
 */
function assertSlowTrendGate(params, timeframes) {
    const value = params.slowTrendGate;
    if (value !== undefined && !GATE_VALUES.includes(value)) {
        throw new Error(`slowTrendGate must be one of ${GATE_VALUES.join(', ')}; got ${JSON.stringify(value)}`);
    }
    if (isOn(params) && timeframes && dailyRole(timeframes) === null) {
        throw new Error(`slowTrendGate 'on' reads the daily bar, and the timeframes ${JSON.stringify(timeframes)} ` +
            'have none: use a preset with a daily timeframe (daily)');
    }
}

/**
 * The role whose timeframe is the daily bar (1D, 1440 minutes), or null.
 * @param {{HTF: *, ITF: *, LTF: *}} timeframes
 * @returns {string|null}
 */
function dailyRole(timeframes) {
    return ROLES.find((role) => timeframeMinutes(timeframes[role]) === DAY_MINUTES) || null;
}

const sign = (x) => (x > 0 ? 1 : (x < 0 ? -1 : 0));

/**
 * The slow trend at `now` from daily bars.
 * @param {Iterable<{time: number, close: number}>} dailyBars - daily bars keyed by their open time; bars not closed by
 *        `now` (the forming bar and anything later) are ignored
 * @param {number} now - epoch ms
 * @returns {{direction: (number|null), blend: (number|null), signs: Object, barTime: (number|null),
 *          reason: (string|null)}}
 */
function slowTrend(dailyBars, now) {
    const closes = new Map();
    let barTime = null;
    for (const bar of dailyBars) {
        if (bar.time + DAY_MS <= now) {
            closes.set(bar.time, bar.close);
            if (barTime === null || bar.time > barTime) {
                barTime = bar.time;
            }
        }
    }
    const signs = {};
    if (barTime === null) {
        return {direction: null, blend: null, signs, barTime, reason: 'no closed daily bar'};
    }
    const close = closes.get(barTime);
    for (const days of LOOKBACK_DAYS) {
        const past = closes.get(barTime - days * DAY_MS);
        if (past === undefined) {
            return {direction: null, blend: null, signs, barTime, reason: `no daily close ${days} days back`};
        }
        signs[days] = sign(close / past - 1);
    }
    const blend = LOOKBACK_DAYS.reduce((a, d) => a + signs[d], 0) / LOOKBACK_DAYS.length;
    return {direction: sign(blend), blend, signs, barTime, reason: null};
}

/**
 * Why the gate blocks a bracket of this direction, or null when it passes.
 * @param {string} direction - the bracket's 'buy' or 'sell'
 * @param {{direction: (number|null)}} trend - from slowTrend
 * @returns {string|null}
 */
function blockReason(direction, trend) {
    if ((direction === 'buy' && trend.direction === -1) || (direction === 'sell' && trend.direction === 1)) {
        return REASON;
    }
    return null;
}

/**
 * The gate for one bracket: null when the gate is off, else the facts for the decision record and the reason it
 * blocks (null when it passes).
 * @param {Object} params
 * @param {string} direction - 'buy' or 'sell'
 * @param {Iterable<Object>} dailyBars
 * @param {number} now
 * @returns {{blocked: (string|null), slowTrend: Object}|null}
 */
function check(params, direction, dailyBars, now) {
    if (!isOn(params)) {
        return null;
    }
    const trend = slowTrend(dailyBars, now);
    return {blocked: blockReason(direction, trend), slowTrend: trend};
}

module.exports = {LOOKBACK_DAYS, GATE_VALUES, REASON, DAY_MS, isOn, assertSlowTrendGate, dailyRole, slowTrend,
    blockReason, check};
