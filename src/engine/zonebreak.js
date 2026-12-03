/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Zone-break continuation (variant V03, docs/variant-zone-break.md). Off by default.
//
// The written strategy trades a reversal at a fresh zone. This variant asks the opposite question on the same zones:
// when a fresh zone breaks, trade the continuation on the retest of the broken line. `zoneTradeMode: 'break_retest'`
// replaces the reversal trades (the two are never mixed in one run); absent or 'reversal' is the engine before it.
//
// - Break: the engine's own invalidation event (src/engine/zones.js zoneInvalidation) with the reason
//   'close beyond distal', on the LTF bar that closed last, for a zone that was fresh on the bars before that bar.
// - Trade: a limit at the broken distal line in the direction of the break (a broken supply buys, a broken demand
//   sells), the stop beyond the proximal line by the existing stop buffer, the target from the preset R plan.
// - Window: the setup ends after RETEST_WINDOW_BARS closed LTF bars after the break bar, or as soon as one of them
//   closes back across the distal line. An entry not filled by then is cancelled.
//
// Pure functions: every input is an argument; nothing reads a clock, a connector or the engine.

const zones = require('./zones');
const freshness = require('./freshness');
const exits = require('./exits');
const tradePlan = require('./tradeplan');

const ZONE_TRADE_MODES = Object.freeze(['reversal', 'break_retest']);
// The only invalidation reason that is a break (zones.zoneInvalidation)
const BREAK_REASON = 'close beyond distal';
// Closed LTF bars after the break bar during which the retest may fill (research default, fixed before any run,
// never swept; docs/variant-zone-break.md gives the reason)
const RETEST_WINDOW_BARS = 8;
const CANCEL = Object.freeze({INSIDE: 'closed back across the broken line', WINDOW: 'retest window ended'});

/**
 * True when the parameters ask for break-and-retest trades instead of reversal trades.
 * @param {Object} p - engine parameters or a raw config
 * @returns {boolean}
 */
function isOn(p) {
    return !!p && p.zoneTradeMode === 'break_retest';
}

/**
 * Refuse an unknown `zoneTradeMode`, and settings the break trade cannot honour: it needs the spec exit rules, a
 * preset plan with an R target (a break has no opposing zone to target), a limit entry and the spec sizing.
 * Absent or 'reversal' checks nothing else.
 * @param {Object} p - engine parameters (defaults included)
 * @throws {Error}
 */
function assertZoneTradeMode(p) {
    configEntry(p.zoneTradeMode);
    if (!isOn(p)) {
        return;
    }
    const checks = [
        [p.exitRules === 'spec', 'exitRules spec'],
        [exits.planLevels(p).takeProfitAtR !== null, 'an exit plan with an R target (plan1 or plan2)'],
        [p.entryMode === 'limit', 'entryMode limit'],
        [p.sizingMode === 'spec', 'sizingMode spec']
    ];
    const failed = checks.find(([holds]) => !holds);
    if (failed) {
        throw new Error(`zoneTradeMode break_retest needs ${failed[1]}`);
    }
}

/**
 * What a config writes for the mode: nothing for absent or 'reversal' (so its hash is the one before this variant),
 * else `{zoneTradeMode}`. Throws on an unknown value; the other settings are checked with `assertZoneTradeMode`.
 * @param {*} value - the config's `zoneTradeMode`
 * @returns {Object}
 */
function configEntry(value) {
    if (value !== undefined && !ZONE_TRADE_MODES.includes(value)) {
        throw new Error(`zoneTradeMode must be one of ${ZONE_TRADE_MODES.join(', ')}; got ${value}`);
    }
    return value === 'break_retest' ? {zoneTradeMode: value} : {};
}

/**
 * The breaks among one zone update's invalidated zones (zones.updateZoneMap) that may be traded now: reason
 * 'close beyond distal', and the breaking bar is the LTF bar that closed last (it closed within the last bar length
 * before `now`). A bar not yet closed, or an older one (history read at start-up), is never a tradable break.
 * @param {Array<{key: number, zone: Array<Object>, time: number, close: number, reason: string}>} invalidated
 * @param {number} now
 * @param {number} lengthMs - the LTF bar length
 * @returns {Array<Object>} the same entries, oldest zone first
 */
function newBreaks(invalidated, now, lengthMs) {
    return (invalidated || []).filter((hit) => hit.reason === BREAK_REASON && zones.isSpecZone(hit.zone) &&
        hit.time + lengthMs <= now && hit.time + 2 * lengthMs > now)
        .sort((a, b) => a.key - b.key);
}

/**
 * Was the zone fresh on the bars before the breaking bar (`freshness.assess` under the engine's freshness rules,
 * counted from scratch on those bars)? The breaking bar itself is not read.
 * @param {Array<Object>} zone
 * @param {Array<Object>} barsBefore - bars in time order, from the zone's first bar to before the breaking bar
 * @param {number} breakTime
 * @param {Object} p - parameters
 * @returns {boolean}
 */
function freshBeforeBreak(zone, barsBefore, breakTime, p) {
    return freshness.assess(zone, barsBefore.filter((bar) => bar.time < breakTime), p).fresh;
}

/**
 * The trade for a break: a limit at the broken distal line (plus `entryOffsetTicks` toward price), in the direction
 * of the break; the stop beyond the proximal line by the stop buffer (exits.bufferedStop); the target the plan's R
 * multiple from the entry (exits.planTarget).
 * @param {{zoneType: string, proximal: number, distal: number}} zone - the broken zone's fixed lines
 * @param {Object} p - parameters
 * @param {{tick: number, atr: number}} market
 * @returns {{direction: string, entry: number, stop: number, target: number, rTarget: number}}
 */
function breakTrade(zone, p, market) {
    // A supply zone broken upward is bought on the retest; a demand zone broken downward is sold
    const direction = zone.zoneType === zones.ZONE_TYPE.SUPPLY ? 'buy' : 'sell';
    const entry = exits.limitEntry(direction, zone.distal, p, market.tick);
    const stop = exits.bufferedStop(direction, zone.proximal, p, market.tick, market.atr);
    const target = exits.planTarget(direction, entry, stop, NaN, p, market.tick);
    // The plan's own target before tick rounding: the room the reward-to-risk filter reads (no opposing zone)
    const risk = Math.abs(entry - stop);
    const levels = exits.planLevels(p);
    const rTarget = direction === 'buy' ? entry + levels.takeProfitAtR * risk : entry - levels.takeProfitAtR * risk;
    return {direction: direction, entry: entry, stop: stop, target: target, rTarget: rTarget};
}

/**
 * The trade order for a break, in the shape tradePlan.buildTradeOrder returns, plus the setup the retest window
 * reads. The bracket's `zoneTarget` is the plan's unrounded R target, so exits.rewardRiskCheck compares the plan's
 * own R with the minimum. The uid's target-zone slot holds the break bar's time (a break has no target zone), which
 * makes the uid unique per zone and break. False when the bracket is on the wrong side (tradePlan.checkBracketSides).
 * @param {{key: number, zone: Array<Object>, time: number}} hit - a break from `newBreaks`
 * @param {Object} p
 * @param {{tick: number, atr: number}} market
 * @param {{BUY: Object, SELL: Object}} blank - tradePlan.getBracketOrderBlank(...)
 * @param {string} pendingStatus
 * @param {function(string): void} [onRefused]
 * @returns {{entryZoneTimeStampMilli: number, targetZoneTimeStampMilli: number, bracketOrder: Object,
 *          setup: Object}|false}
 */
function buildBreakOrder(hit, p, market, blank, pendingStatus, onRefused) {
    const zone = hit.zone;
    const t = breakTrade(zone, p, market);
    const refusal = tradePlan.checkBracketSides(t.direction, t.stop, t.entry, t.target);
    if (refusal !== null) {
        if (onRefused) {
            onRefused(refusal);
        }
        return false;
    }
    const bo = tradePlan.createCompleteBracketOrder(t.direction === 'buy' ? blank.BUY : blank.SELL, t.stop, t.entry,
        t.target, {freshness: 0, strength: 0, time: 0, profitZone: 0}, pendingStatus);
    bo.zoneTarget = t.rTarget;
    return {
        entryZoneTimeStampMilli: hit.key,
        targetZoneTimeStampMilli: hit.time,
        bracketOrder: bo,
        setup: {
            zoneTime: hit.key, zoneType: zone.zoneType, pattern: zone.pattern, proximal: zone.proximal,
            distal: zone.distal, breakTime: hit.time, breakClose: hit.close, direction: t.direction,
            windowBars: RETEST_WINDOW_BARS
        }
    };
}

/**
 * Why a break setup's unfilled entry is to be cancelled now, or null while it may still fill. Reads the closed LTF
 * bars after the break bar, oldest first, up to the window: the first one that closes back across the distal line
 * (below it after a broken supply, above it after a broken demand) ends the setup; so does the last bar of the window
 * closing without a fill. Bars at or before the break bar are skipped.
 * @param {{direction: string, distal: number, breakTime: number, windowBars: number}} setup
 * @param {Array<{time: number, close: number}>} closedBars - closed LTF bars, oldest first
 * @returns {string|null}
 */
function retestStatus(setup, closedBars) {
    const after = closedBars.filter((bar) => bar.time > setup.breakTime).slice(0, setup.windowBars);
    const buy = setup.direction === 'buy';
    if (after.some((bar) => (buy ? bar.close < setup.distal : bar.close > setup.distal))) {
        return CANCEL.INSIDE;
    }
    return after.length >= setup.windowBars ? CANCEL.WINDOW : null;
}

module.exports = {
    ZONE_TRADE_MODES,
    BREAK_REASON,
    RETEST_WINDOW_BARS,
    CANCEL,
    isOn,
    assertZoneTradeMode,
    configEntry,
    newBreaks,
    freshBeforeBreak,
    breakTrade,
    buildBreakOrder,
    retestStatus
};
