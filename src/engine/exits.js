/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Entries and exits under `exitRules: 'spec'` (task T23, spec sections 10 and 11): the stop buffer, the preset exit
// plans (Plan #1, Plan #2, the opposing-zone target), the reward-to-risk filter per plan, the stop moves (breakeven
// and the technical trail), the missed-entry rule and the confirmation entry. Pure functions: every input is an
// argument, nothing reads a clock, a connector or the engine. The TradeManager and the trade builders call them.
//
// `exitRules: 'legacy'` keeps the behaviour before T23 (stop on the distal line, target at the opposing zone, stop
// stepped by `trailStepR`, entry cancelled at 2/3 of the reward in either direction). Those paths live where they
// always lived (TradeManager.legacyUpdateTrailStops, TradeManager.legacyHandleMissedEntries) and do not call here.
//
// Exit engineering, variant V08a (docs/exit-engineering.md): `trailMode: 'structure'` (the stop trails the newest
// confirmed swing pivot of the LTF) and `timeStopBars` (a position still open that many closed LTF bars after its
// fill is closed at market). Both are research variants, not course rules, and both are off by default.
// `timeStopBars` is not in DEFAULT_PARAMS: a missing key means 0 (off), so the recorded parameters of a run without
// it are unchanged.
//
// Exit engineering, variant V08b (docs/exit-engineering.md): `partialTarget` takes part of the position off at an
// earlier target with a second reduce_only limit leg, then cuts the stop to what is left (and, when the setting says
// so, moves it to breakeven). A research variant, not a course rule, off by default. Like `timeStopBars` it is not in
// DEFAULT_PARAMS: missing or null means off.

const {getPivots} = require('./trend');

/** The preset plans (spec section 11.3). R multiples; null means "not part of the plan". */
const EXIT_PLANS = Object.freeze({
    plan1: Object.freeze({breakevenAtR: 2, takeProfitAtR: 3}),
    plan2: Object.freeze({breakevenAtR: 1, takeProfitAtR: 2}),
    // The target is the opposing zone's proximal line; no breakeven move
    zone_target: Object.freeze({breakevenAtR: null, takeProfitAtR: null})
});

const EXIT_RULES = Object.freeze(['spec', 'legacy']);
const TRAIL_MODES = Object.freeze(['off', 'technical', 'structure']);
const ENTRY_MODES = Object.freeze(['limit', 'confirmation']);

// Floating-point slack for comparisons of prices that are whole ticks (for example 0.1 + 0.2 against 0.3)
const EPS = 1e-9;

const isNonNegative = (x) => typeof x === 'number' && isFinite(x) && x >= 0;
const isPositive = (x) => typeof x === 'number' && isFinite(x) && x > 0;

/**
 * Refuse unknown or out-of-range exit parameters, and `exitRules: 'legacy'` outside a backtest. Called next to
 * `assertContextRules` (construction, the live start-up and each StrategyEngine evaluation).
 * @param {Object} p - engine parameters
 * @param {boolean} isBacktest
 * @throws {Error}
 */
function assertExitRules(p, isBacktest) {
    if (!EXIT_RULES.includes(p.exitRules)) {
        throw new Error(`exitRules must be one of ${EXIT_RULES.join(', ')}; got ${p.exitRules}`);
    }
    if (p.exitRules === 'legacy' && !isBacktest) {
        throw new Error("exitRules 'legacy' is for backtest comparison only: refused outside a backtest");
    }
    if (!Object.prototype.hasOwnProperty.call(EXIT_PLANS, p.exitPlan)) {
        throw new Error(`exitPlan must be one of ${Object.keys(EXIT_PLANS).join(', ')}; got ${p.exitPlan}`);
    }
    if (!TRAIL_MODES.includes(p.trailMode)) {
        throw new Error(`trailMode must be one of ${TRAIL_MODES.join(', ')}; got ${p.trailMode}`);
    }
    if (!ENTRY_MODES.includes(p.entryMode)) {
        throw new Error(`entryMode must be one of ${ENTRY_MODES.join(', ')}; got ${p.entryMode}`);
    }
    for (const name of ['breakevenAtR', 'takeProfitAtR']) {
        if (p[name] !== null && !isPositive(p[name])) {
            throw new Error(`${name} must be null (the plan's value) or a number above 0; got ${p[name]}`);
        }
    }
    for (const name of ['stopBufferTicks', 'stopBufferAtr', 'entryOffsetTicks', 'minStopDistanceTicks',
        'confirmationMaxSlipR']) {
        if (!isNonNegative(p[name])) {
            throw new Error(`${name} must be a number, 0 or more; got ${p[name]}`);
        }
    }
    if (!(isPositive(p.missedEntryFraction) && p.missedEntryFraction <= 1)) {
        throw new Error(`missedEntryFraction must be above 0 and at most 1; got ${p.missedEntryFraction}`);
    }
    if (p.timeStopBars !== undefined && !(Number.isInteger(p.timeStopBars) && p.timeStopBars >= 0)) {
        throw new Error(`timeStopBars must be an integer, 0 (off) or more; got ${p.timeStopBars}`);
    }
    // The legacy exit paths do not implement the V08a exits: refuse them together rather than ignore a setting
    if (p.exitRules === 'legacy' && (p.trailMode === 'structure' || timeStopBars(p) > 0)) {
        throw new Error("trailMode 'structure' and timeStopBars need exitRules 'spec'");
    }
    assertPartialTarget(p);
}

const PARTIAL_TARGET_KEYS = Object.freeze(['atR', 'fraction', 'breakeven']);

/**
 * Refuse a malformed `partialTarget` (V08b). Off (missing or null) always passes. On, it is an object with exactly
 * `atR` (above 0, and below the plan's take-profit level when the plan has one), `fraction` (above 0 and below 1)
 * and `breakeven` (a boolean), and it needs `exitRules: 'spec'`.
 * @param {Object} p
 * @throws {Error}
 */
function assertPartialTarget(p) {
    const pt = partialTarget(p);
    if (pt === null) {
        return;
    }
    if (typeof pt !== 'object' || Array.isArray(pt)) {
        throw new Error(`partialTarget must be null (off) or an object; got ${JSON.stringify(pt)}`);
    }
    const keys = Object.keys(pt).sort();
    if (keys.join(',') !== PARTIAL_TARGET_KEYS.slice().sort().join(',')) {
        throw new Error(`partialTarget needs exactly the keys ${PARTIAL_TARGET_KEYS.join(', ')};` +
            ` got ${keys.join(', ')}`);
    }
    if (!isPositive(pt.atR)) {
        throw new Error(`partialTarget.atR must be a number above 0; got ${pt.atR}`);
    }
    if (!(isPositive(pt.fraction) && pt.fraction < 1)) {
        throw new Error(`partialTarget.fraction must be above 0 and below 1; got ${pt.fraction}`);
    }
    if (typeof pt.breakeven !== 'boolean') {
        throw new Error(`partialTarget.breakeven must be true or false; got ${pt.breakeven}`);
    }
    const takeProfitAtR = planLevels(p).takeProfitAtR;
    if (takeProfitAtR !== null && !(pt.atR < takeProfitAtR - EPS)) {
        throw new Error(`partialTarget.atR (${pt.atR}) must be below the plan's take-profit level (${takeProfitAtR}R)`);
    }
    if (p.exitRules === 'legacy') {
        throw new Error("partialTarget needs exitRules 'spec'");
    }
}

/**
 * The partial target setting (V08b): `{atR, fraction, breakeven}`, or null when it is off (missing or null).
 * @param {Object} p
 * @returns {{atR: number, fraction: number, breakeven: boolean}|null}
 */
function partialTarget(p) {
    return p.partialTarget === undefined || p.partialTarget === null ? null : p.partialTarget;
}

/**
 * The partial target leg for a filled amount (V08b), or null when the trade gets none.
 *   price:  `atR` x risk from the planned entry, rounded toward the entry to the tick (as planTarget). It must lie
 *           strictly between the entry and the final target, else null (a `zone_target` plan whose opposing zone is
 *           nearer than `atR`).
 *   amount: `fraction` of the filled amount, rounded down to the size step. Null when that is 0 or leaves nothing
 *           for the final target.
 *   rest:   filled - amount, the final target's size. amount + rest is the filled amount: never more.
 * @param {Object} t
 * @param {'buy'|'sell'} t.direction
 * @param {number} t.entry - planned entry (the label's)
 * @param {number} t.stop - planned stop (the label's)
 * @param {number} t.target - the final target
 * @param {number} t.filled - the filled amount the legs are placed for
 * @param {Object} p
 * @param {number} tick
 * @param {number} step - the size step (contract size)
 * @returns {{price: number, amount: number, rest: number}|null}
 */
function partialLeg(t, p, tick, step) {
    const pt = partialTarget(p);
    const risk = Math.abs(t.entry - t.stop);
    if (pt === null || !isPositive(risk) || !isPositive(t.filled) || !isPositive(step)) {
        return null;
    }
    const buy = t.direction === 'buy';
    const price = buy ? roundToTick(t.entry + pt.atR * risk, tick, 'down') :
        roundToTick(t.entry - pt.atR * risk, tick, 'up');
    const between = buy ? price > t.entry + EPS && price < t.target - EPS :
        price < t.entry - EPS && price > t.target + EPS;
    // Whole steps only; the slack keeps 0.5 x 40 at 20, not 19.999...
    const amount = Math.floor(pt.fraction * t.filled / step + EPS) * step;
    const rest = t.filled - amount;
    if (!between || !(amount > 0) || !(rest > EPS)) {
        return null;
    }
    return {price: price, amount: amount, rest: rest};
}

/**
 * The stop price after the partial target filled (V08b). With `breakeven` on, the planned entry, when that moves
 * the stop toward profit and stays more than 0 and at least `minStopDistanceTicks` away from the current price on the
 * losing side (the checks of nextStop). Otherwise, and whenever breakeven fails those checks, the current stop.
 * @param {Object} t
 * @param {'buy'|'sell'} t.direction
 * @param {number} t.entry - planned entry (the label's)
 * @param {number} t.currentStop
 * @param {number} t.price - current price
 * @param {Object} p
 * @param {number} tick
 * @returns {{stop: number, reason: string}}
 */
function stopAfterPartial(t, p, tick) {
    const pt = partialTarget(p);
    const keep = {stop: t.currentStop, reason: 'size only'};
    if (pt === null || !pt.breakeven || !isFinite(t.entry) || !isFinite(t.price)) {
        return keep;
    }
    const buy = t.direction === 'buy';
    const towardProfit = buy ? t.entry > t.currentStop + EPS : t.entry < t.currentStop - EPS;
    const gap = buy ? t.price - t.entry : t.entry - t.price;
    const minGap = isPositive(tick) ? p.minStopDistanceTicks * tick : 0;
    if (!towardProfit || !(gap > EPS) || gap < minGap - EPS) {
        return keep;
    }
    return {stop: t.entry, reason: 'breakeven after the partial target'};
}

/**
 * The time stop's bar count (V08a): `timeStopBars`, or 0 (off) when the key is missing.
 * @param {Object} p
 * @returns {number}
 */
function timeStopBars(p) {
    return p.timeStopBars === undefined ? 0 : p.timeStopBars;
}

/**
 * Breakeven and take-profit levels in R for the parameters: the plan's values, each replaced by its override when
 * the override is not null.
 * @param {Object} p
 * @returns {{breakevenAtR: (number|null), takeProfitAtR: (number|null)}}
 */
function planLevels(p) {
    const plan = EXIT_PLANS[p.exitPlan] || EXIT_PLANS.plan1;
    return {
        breakevenAtR: p.breakevenAtR !== null && p.breakevenAtR !== undefined ? p.breakevenAtR : plan.breakevenAtR,
        takeProfitAtR: p.takeProfitAtR !== null && p.takeProfitAtR !== undefined ? p.takeProfitAtR :
            plan.takeProfitAtR
    };
}

/**
 * A whole number of ticks as the decimal it stands for: 996 x 0.1 is 99.60000000000001 in floating point, and is
 * returned as 99.6 (issue #495, GC's 0.1 tick). A tick that is a binary fraction (0.25, 0.5, 2.5) multiplies
 * exactly, so its prices are unchanged.
 * @param {number} units
 * @param {number} tick
 * @returns {number}
 */
function ticksToPrice(units, tick) {
    const decimals = (String(tick).split('.')[1] || '').length;
    const price = units * tick;
    return /e/i.test(String(tick)) || decimals === 0 ? price : Number(price.toFixed(decimals));
}

/**
 * Round a price to the tick, down or up.
 * @param {number} price
 * @param {number} tick
 * @param {'down'|'up'} way
 * @returns {number}
 */
function roundToTick(price, tick, way) {
    if (!isPositive(tick)) {
        return price;
    }
    const units = price / tick;
    const near = Math.round(units);
    // A price already on the tick (up to float noise) stays where it is
    if (Math.abs(units - near) < EPS) {
        return ticksToPrice(near, tick);
    }
    return ticksToPrice(way === 'down' ? Math.floor(units) : Math.ceil(units), tick);
}

/**
 * The stop buffer beyond the distal line (spec section 11.2, item 19): max(stopBufferTicks x tick,
 * stopBufferAtr x ATR). Research default, untested.
 * @param {Object} p
 * @param {number} tick
 * @param {number} atr - ATR of the zone's timeframe; 0 or not finite when unknown
 * @returns {number}
 */
function stopBuffer(p, tick, atr) {
    const ticks = isPositive(tick) ? p.stopBufferTicks * tick : 0;
    const fromAtr = isFinite(atr) && atr > 0 ? p.stopBufferAtr * atr : 0;
    return Math.max(ticks, fromAtr);
}

/**
 * The stop for a zone: beyond the distal line by the buffer, rounded away from the entry to the tick.
 * @param {'buy'|'sell'} direction
 * @param {number} distal
 * @param {Object} p
 * @param {number} tick
 * @param {number} atr
 * @returns {number}
 */
function bufferedStop(direction, distal, p, tick, atr) {
    const buffer = stopBuffer(p, tick, atr);
    return direction === 'buy' ? roundToTick(distal - buffer, tick, 'down') :
        roundToTick(distal + buffer, tick, 'up');
}

/**
 * The limit entry: the proximal line moved `entryOffsetTicks` toward price, so the limit is met a little before
 * price reaches the line (spec section 12 item 20; default 0, the line itself).
 * @param {'buy'|'sell'} direction
 * @param {number} proximal
 * @param {Object} p
 * @param {number} tick
 * @returns {number}
 */
function limitEntry(direction, proximal, p, tick) {
    const offset = isPositive(tick) ? p.entryOffsetTicks * tick : 0;
    return direction === 'buy' ? proximal + offset : proximal - offset;
}

/**
 * The target for the plan: `takeProfitAtR` x risk from the entry, rounded toward the entry to the tick, or the
 * opposing zone's proximal line when the plan has no R target (`zone_target`).
 * @param {'buy'|'sell'} direction
 * @param {number} entry
 * @param {number} stop
 * @param {number} zoneTarget - the opposing zone's proximal line
 * @param {Object} p
 * @param {number} tick
 * @returns {number}
 */
function planTarget(direction, entry, stop, zoneTarget, p, tick) {
    const levels = planLevels(p);
    if (levels.takeProfitAtR === null) {
        return zoneTarget;
    }
    const risk = Math.abs(entry - stop);
    return direction === 'buy' ? roundToTick(entry + levels.takeProfitAtR * risk, tick, 'down') :
        roundToTick(entry - levels.takeProfitAtR * risk, tick, 'up');
}

/**
 * Apply the spec entry, stop and target to a bracket order built on the zone lines (tradeplan.buildTradeOrder puts
 * the entry on the proximal line, the stop on the distal line and the target on the opposing proximal line). The
 * opposing zone's line is kept as `bo.zoneTarget` for the reward-to-risk filter. Mutates and returns `bo`.
 *
 * `entryMode: 'limit'`: the entry is a limit at the proximal line (plus `entryOffsetTicks`). `'confirmation'`: the
 * entry is a market order at the close of the confirming bar (`confirmationEntry`); with no confirming bar the
 * result is false and no trade is built.
 * @param {Object} bo - bracket order
 * @param {Object} p
 * @param {Object} market
 * @param {number} market.tick - tick size
 * @param {number} market.atr - ATR of the zone's timeframe (0 when unknown)
 * @param {Array<Object>} [market.barsAfterLegOut] - closed bars after the zone's first leg-out bar (confirmation)
 * @param {function(string, number, number): ({price: number, time: number}|null)} [market.confirmEntry] - when
 *        given, used instead of `confirmationEntry(direction, proximal, distal, market.barsAfterLegOut)`; it must give
 *        the same answer (TradingLogic passes a confirmation tracker, issue #134)
 * @param {{buymarket: string, sellmarket: string}} [market.orderTypes] - order-type strings (confirmation)
 * @returns {Object|false} bo, or false when a confirmation entry has no confirming bar
 */
function applySpecPlan(bo, p, market) {
    const direction = bo.direction;
    const zoneTarget = bo.target.price;
    let entry;
    if (p.entryMode === 'confirmation') {
        const confirmed = typeof market.confirmEntry === 'function' ?
            market.confirmEntry(direction, bo.entry.price, bo.stop.price) :
            confirmationEntry(direction, bo.entry.price, bo.stop.price, market.barsAfterLegOut);
        const types = market.orderTypes || {};
        const marketType = direction === 'buy' ? types.buymarket : types.sellmarket;
        if (confirmed === null || !marketType) {
            return false;
        }
        entry = confirmed.price;
        bo.entry.orderType = marketType;
        bo.confirmedBarTime = confirmed.time;
    } else {
        entry = limitEntry(direction, bo.entry.price, p, market.tick);
    }
    const stop = bufferedStop(direction, bo.stop.price, p, market.tick, market.atr);
    bo.entry.price = entry;
    bo.stop.price = stop;
    bo.target.price = planTarget(direction, entry, stop, zoneTarget, p, market.tick);
    bo.zoneTarget = zoneTarget;
    return bo;
}

/**
 * The reward-to-risk filter (spec sections 11.2, 11.3, 12 item 21). The room is the reward to the opposing zone's
 * proximal line over the risk. Plan #1 and the opposing-zone target need at least `minRewardRiskRatio` (and at
 * least the plan's own R target, so the target sits at or before the opposing zone). Plan #2 is the explicit
 * exception to the 3:1 minimum: it needs only room for its own target.
 * @param {Object} bo - bracket order (with `zoneTarget` from applySpecPlan, else the target is the zone line)
 * @param {Object} p
 * @returns {{rr: number, required: number, pass: boolean}}
 */
function rewardRiskCheck(bo, p) {
    const zoneTarget = bo.zoneTarget !== undefined ? bo.zoneTarget : bo.target.price;
    const risk = Math.abs(bo.entry.price - bo.stop.price);
    // Signed: an opposing zone on the wrong side of the entry is negative room, never a pass
    const room = bo.direction === 'buy' ? zoneTarget - bo.entry.price : bo.entry.price - zoneTarget;
    const rr = room / risk;
    const levels = planLevels(p);
    const required = p.exitPlan === 'plan2' ? levels.takeProfitAtR :
        Math.max(p.minRewardRiskRatio, levels.takeProfitAtR || 0);
    return {rr: rr, required: required, pass: rr >= required - EPS};
}

/**
 * The best price seen so far in the trade's favour: the highest for a buy, the lowest for a sell.
 * @param {'buy'|'sell'} direction
 * @param {number|undefined} best
 * @param {number} price
 * @returns {number}
 */
function favourable(direction, best, price) {
    if (!isFinite(best)) {
        return price;
    }
    return direction === 'buy' ? Math.max(best, price) : Math.min(best, price);
}

/**
 * The stop a filled trade should have now, or null to leave it. Candidates are breakeven (the entry, once the best
 * price reached `breakevenAtR`; spec item 26: no fee offset) and the technical trail's stop. A candidate is used
 * only when it moves the stop toward profit and stays at least `minStopDistanceTicks` (and always more than 0)
 * away from the current price on the losing side, so the exchange accepts it and it does not fill at once. The
 * most profitable candidate that passes wins.
 * @param {Object} t
 * @param {'buy'|'sell'} t.direction - the entry's direction
 * @param {number} t.entry
 * @param {number} t.initialStop - the stop the trade was planned with (its R)
 * @param {number} t.currentStop - the stop resting on the exchange
 * @param {number} t.price - current price
 * @param {number} t.best - best price seen since the fill (favourable)
 * @param {number|null} [t.trailStop] - the trail's stop (technical or structure), or null
 * @param {string} [t.trailReason] - the trail's name for the log (default 'technical trail')
 * @param {Object} p
 * @param {number} tick
 * @returns {{stop: number, reason: string}|null}
 */
function nextStop(t, p, tick) {
    const buy = t.direction === 'buy';
    const risk = Math.abs(t.entry - t.initialStop);
    if (!isPositive(risk) || !isFinite(t.price) || !isFinite(t.currentStop)) {
        return null;
    }
    const candidates = [];
    const levels = planLevels(p);
    if (levels.breakevenAtR !== null) {
        const trigger = buy ? t.entry + levels.breakevenAtR * risk : t.entry - levels.breakevenAtR * risk;
        if (buy ? t.best >= trigger - EPS : t.best <= trigger + EPS) {
            candidates.push({stop: t.entry, reason: 'breakeven'});
        }
    }
    if (t.trailStop !== null && t.trailStop !== undefined && isFinite(t.trailStop)) {
        candidates.push({stop: t.trailStop, reason: t.trailReason || 'technical trail'});
    }
    const minGap = Math.max(isPositive(tick) ? p.minStopDistanceTicks * tick : 0, 0);
    let chosen = null;
    for (const c of candidates) {
        const towardProfit = buy ? c.stop > t.currentStop + EPS : c.stop < t.currentStop - EPS;
        const gap = buy ? t.price - c.stop : c.stop - t.price;
        if (!towardProfit || !(gap > EPS) || gap < minGap - EPS) {
            continue;
        }
        if (chosen === null || (buy ? c.stop > chosen.stop : c.stop < chosen.stop)) {
            chosen = c;
        }
    }
    return chosen;
}

/**
 * The technical trail's stop (spec section 11.4, image20; items 28 and 29), or null. Long side: each time a supply
 * zone is violated (an LTF close above its distal line), the stop goes under the newest fresh demand zone that
 * started forming after that violation, at its distal line minus the stop buffer. The short side is the mirror.
 * @param {Object} t
 * @param {'buy'|'sell'} t.direction
 * @param {number} t.sinceTime - the fill time: only violations, and zones formed, after it count
 * @param {Array<{endTime: number, distal: number, brokenAt: (number|undefined)}>} t.opposing - zones against the
 *        trade (supply for a buy); `brokenAt`, when known, is when the zone detection removed the zone
 * @param {Array<{firstTime: number, distal: number}>} t.candidates - fresh zones in the trade's direction that
 *        are on the right side of price (demand below price for a buy)
 * @param {Array<{time: number, close: number}>} t.bars - closed LTF bars, oldest first
 * @param {Object} p
 * @param {number} tick
 * @param {number} atr
 * @returns {number|null}
 */
function technicalTrailStop(t, p, tick, atr) {
    const buy = t.direction === 'buy';
    const violations = [];
    for (const zone of t.opposing) {
        // The first close beyond the zone's distal line. A zone already broken at or before sinceTime (the fill)
        // was not violated during the trade and does not count
        if (isFinite(zone.brokenAt) && zone.brokenAt <= t.sinceTime) {
            continue;
        }
        const broken = t.bars.find((bar) => bar.time > zone.endTime &&
            (buy ? bar.close > zone.distal : bar.close < zone.distal));
        if (broken && broken.time > t.sinceTime) {
            violations.push(broken.time);
        }
    }
    if (violations.length === 0) {
        return null;
    }
    let newest = null;
    for (const zone of t.candidates) {
        const formedAfterViolation = violations.some((v) => v < zone.firstTime);
        if (zone.firstTime > t.sinceTime && formedAfterViolation &&
            (newest === null || zone.firstTime > newest.firstTime)) {
            newest = zone;
        }
    }
    return newest === null ? null : bufferedStop(t.direction, newest.distal, p, tick, atr);
}

/**
 * The structure trail's stop (variant V08a, `trailMode: 'structure'`; research rule, not a course rule), or null.
 * Long side: the newest confirmed swing low whose pivot bar opened at or after the fill, minus the stop buffer,
 * rounded down to the tick. The short side is the mirror (swing high plus the buffer, rounded up). A swing pivot is
 * the trend's (trend.getPivots, spec image7): `pivotLen` bars on each side, strictly beyond the bars on its left and
 * not beyond the bars on its right. It is confirmed only once the `pivotLen` bars after it are in `bars`, which must
 * hold closed bars only, so a later bar never changes an earlier answer. exits.nextStop decides whether the stop
 * moves (only toward profit, never to or past price).
 * @param {Object} t
 * @param {'buy'|'sell'} t.direction
 * @param {number} t.sinceTime - the fill time: only pivot bars that opened at or after it count
 * @param {Array<{time: number, high: number, low: number}>} t.bars - closed LTF bars, oldest first
 * @param {Object} p - `pivotLen` and the stop buffer
 * @param {number} tick
 * @param {number} atr - ATR of the LTF (0 or not finite when unknown)
 * @returns {number|null}
 */
function structureTrailStop(t, p, tick, atr) {
    const len = p.pivotLen >= 1 ? Math.floor(p.pivotLen) : 1;
    const bars = t.bars || [];
    let first = bars.findIndex((bar) => bar.time >= t.sinceTime);
    if (first === -1) {
        return null;
    }
    // getPivots never tests the first `len` bars of what it is given; give it at most `len` bars of left context
    // before the first bar after the fill, so every pivot it can find opened at or after the fill
    const pivots = getPivots(bars.slice(Math.max(0, first - len)), len, 1, t.direction === 'buy' ? 'low' : 'high');
    return pivots.length === 0 ? null : bufferedStop(t.direction, pivots[0], p, tick, atr);
}

/**
 * Is the time stop due (variant V08a, `timeStopBars`; research rule)? True once at least `n` closed bars that
 * opened at or after the fill exist. `n` 0 is off: never due. `bars` must hold closed bars only.
 * @param {number} sinceTime - the fill time
 * @param {Array<{time: number}>} bars - closed LTF bars, oldest first
 * @param {number} n - timeStopBars
 * @returns {boolean}
 */
function timeStopDue(sinceTime, bars, n) {
    if (!(n > 0) || !isFinite(sinceTime)) {
        return false;
    }
    return (bars || []).filter((bar) => bar.time >= sinceTime).length >= n;
}

/**
 * Has an unfilled limit entry been missed (spec section 12 item 25)? True once price has moved more than
 * `missedEntryFraction` of the reward from the entry toward the target. A move away from the target (toward the
 * stop) never counts.
 * @param {'buy'|'sell'} direction
 * @param {number} entry
 * @param {number} target
 * @param {number} price
 * @param {Object} p
 * @returns {boolean}
 */
function isMissedEntry(direction, entry, target, price, p) {
    const reward = Math.abs(target - entry);
    const towardTarget = direction === 'buy' ? price - entry : entry - price;
    return towardTarget > reward * p.missedEntryFraction + EPS;
}

// A buy limit is passed when price falls to it, a sell limit when price rises to it
const LIMIT_SIDE = Object.freeze({buy: 1, sell: -1});

/**
 * Has a queued limit entry been missed before it was sent (issue #179, spec section 10)? The limit goes "before price
 * reaches the proximal line", so once price is at the entry or past it toward the stop (inside the zone, on the stop
 * or beyond it) a limit entry is missed. Exactly on the entry counts as reached (a line touched exactly is a visit,
 * spec section 5). The entry is the proximal line when `entryOffsetTicks` is 0. A price that is not a positive finite
 * number is unknown, and so is a direction other than 'buy' or 'sell': nothing is decided, false.
 * @param {'buy'|'sell'} direction
 * @param {number} entry
 * @param {number} price
 * @returns {boolean}
 */
function isLimitEntryMissed(direction, entry, price) {
    // How far price is past the entry toward the stop: 0 or more is missed. An unknown direction gives NaN: false
    const pastEntry = (entry - price) * LIMIT_SIDE[direction];
    return price > 0 && price < Infinity && pastEntry >= 0;
}

/**
 * The confirmation entry (spec section 10, item 22): an LTF bar closes back across the proximal line after price
 * entered the zone (that bar reached the proximal line, or the bar before it closed inside the zone). Only bars after
 * the zone's first leg-out bar count, only the first such bar is a signal, it must be the last closed bar, and a
 * close beyond the distal line before it cancels the zone. The entry is a market order on that close, as spec item 22
 * states. The order-type table (section 11.1) lists a stop limit for confirmation entries but warns it may not
 * fill; the spec chose a market order so a confirmed signal is always entered (research default, untested).
 * @param {'buy'|'sell'} direction
 * @param {number} proximal
 * @param {number} distal
 * @param {Array<{time: number, high: number, low: number, close: number}>} bars - closed bars after the leg-out,
 *        oldest first
 * @returns {{price: number, time: number}|null}
 */
function confirmationEntry(direction, proximal, distal, bars) {
    if (!bars || bars.length === 0) {
        return null;
    }
    for (let i = 0; i < bars.length; i++) {
        // A close beyond the distal line breaks the zone: no confirmation after it
        if (breaksDistal(direction, distal, bars[i])) {
            return null;
        }
        if (confirmsBar(direction, proximal, distal, bars[i], i > 0 ? bars[i - 1] : null)) {
            // Only the first confirming bar is a signal, and only while it is the last closed bar
            const last = bars[bars.length - 1];
            return i === bars.length - 1 ? {price: last.close, time: last.time} : null;
        }
    }
    return null;
}

/** True when the bar closes beyond the distal line (confirmationEntry). @private */
function breaksDistal(direction, distal, bar) {
    return direction === 'buy' ? bar.close < distal : bar.close > distal;
}

/** True when the bar confirms the entry, given the bar before it or null (confirmationEntry). @private */
function confirmsBar(direction, proximal, distal, bar, prev) {
    const buy = direction === 'buy';
    const closedBack = buy ? bar.close > proximal : bar.close < proximal;
    const prevInside = prev !== null && (buy ? prev.close <= proximal && prev.close >= distal :
        prev.close >= proximal && prev.close <= distal);
    return closedBack && (prevInside || (buy ? bar.low <= proximal : bar.high >= proximal));
}

/**
 * A confirmation tracker (issue #134): `confirmationEntry` for one zone, carried forward bar by bar so it never reads a
 * bar twice and needs no bar older than the last one it examined. Every bar but the newest closed one can only end
 * the search (a break, or a confirming bar that is no longer the last), so the tracker keeps just whether that has
 * happened and the bar before the newest. It assumes, as the freshness counter does (T20), that a closed bar does not
 * change and that closed bars arrive in time order.
 * @param {'buy'|'sell'} direction
 * @param {number} proximal
 * @param {number} distal
 * @param {number} baseEnd - time of the zone's last base bar
 * @returns {Object}
 */
function createConfirmationTracker(direction, proximal, distal, baseEnd) {
    return {direction: direction, proximal: proximal, distal: distal,
        // Time of the last bar taken in; the first bar after the base (the first leg-out bar) is skipped
        lastTime: baseEnd, skipped: false, prev: null, done: false};
}

/**
 * Take in the closed bars after the tracker's last bar, except the newest one, which stays open for
 * `confirmationFromTracker`. Changes the tracker.
 * @param {Object} tracker - from `createConfirmationTracker`
 * @param {Array<Object>} closed - closed bars of the zone's timeframe, oldest first: every one after the tracker's
 *        last bar, and any number before it
 * @returns {Object} the same tracker
 */
function advanceConfirmationTracker(tracker, closed) {
    for (let i = 0; i < closed.length - 1; i++) {
        const bar = closed[i];
        if (bar.time <= tracker.lastTime) {
            continue;
        }
        tracker.lastTime = bar.time;
        if (!tracker.skipped) {
            tracker.skipped = true;
            continue;
        }
        if (!tracker.done && (breaksDistal(tracker.direction, tracker.distal, bar) ||
            confirmsBar(tracker.direction, tracker.proximal, tracker.distal, bar, tracker.prev))) {
            tracker.done = true;
        }
        tracker.prev = bar;
    }
    return tracker;
}

/**
 * `confirmationEntry(direction, proximal, distal, barsAfterLegOut)` from a tracker: the same answer, reading only the
 * bars after the tracker's last bar. Advances the tracker.
 * @param {Object} tracker
 * @param {Array<Object>} closed - as in `advanceConfirmationTracker`
 * @returns {{price: number, time: number}|null}
 */
function confirmationFromTracker(tracker, closed) {
    advanceConfirmationTracker(tracker, closed);
    const last = closed.length > 0 ? closed[closed.length - 1] : null;
    if (tracker.done || !tracker.skipped || last === null || !(last.time > tracker.lastTime)) {
        return null;
    }
    if (breaksDistal(tracker.direction, tracker.distal, last) ||
        !confirmsBar(tracker.direction, tracker.proximal, tracker.distal, last, tracker.prev)) {
        return null;
    }
    return {price: last.close, time: last.time};
}

module.exports = {
    EXIT_PLANS,
    EXIT_RULES,
    TRAIL_MODES,
    ENTRY_MODES,
    assertExitRules,
    planLevels,
    roundToTick,
    ticksToPrice,
    stopBuffer,
    bufferedStop,
    limitEntry,
    planTarget,
    applySpecPlan,
    rewardRiskCheck,
    favourable,
    nextStop,
    technicalTrailStop,
    structureTrailStop,
    timeStopBars,
    timeStopDue,
    partialTarget,
    partialLeg,
    stopAfterPartial,
    isMissedEntry,
    isLimitEntryMissed,
    confirmationEntry,
    createConfirmationTracker,
    advanceConfirmationTracker,
    confirmationFromTracker
};
