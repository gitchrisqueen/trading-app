/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// StrategyEngine: one pure evaluation of the strategy. Give it the bars of each timeframe, the existing bases,
// the parameters and the current time; it returns the curve, the trend, the zones and the trade intents. No I/O,
// no clock, no hidden state: everything it reads is in the snapshot, so a test or a backtest can call it on any
// slice of history and score each rule on its own.
//
// It composes the same pure modules TradingLogic uses (task T17), in the same order TradingLogic's `init` runs
// them (HTF, then ITF, then LTF), so on the same inputs it gives the same answers, known defects included.
// `__tests__/engine.strategyengine.unit.test.js` checks that against TradingLogic on the fixtures.

const zones = require('./zones');
const otaZones = require('./otazones');
const freshness = require('./freshness');
const curve = require('./curve');
const trend = require('./trend');
const oddsEnhancers = require('./oddsenhancers');
const otaScore = require('./otascore');
const matrix = require('./matrix');
const tradePlan = require('./tradeplan');
const {createParams, assertContextRules, assertZoneDetection, assertFreshnessRules, assertScoringRules} =
    require('./params');
const exits = require('./exits');
const fundingFilter = require('./fundingfilter');
const slowTrend = require('./slowtrend');
const zoneBreak = require('./zonebreak');
const minRiskCost = require('./minriskcost');
const metaLabel = require('./metalabel');
const candles = require('./candles');
const tlUtils = require('../utils');
const barseries = require('./barseries');

const ROLES = Object.freeze(['HTF', 'ITF', 'LTF']);

/**
 * The bars of a bar map between `from` and `to`, clamped to the first and last bar and to `now`, as a Map in the
 * engine's order (`[...entries].sort()` with no comparator). Same result as `TradingLogic.getBarsMapped`, which
 * calls this. A BarSeries (src/engine/barseries.js) answers with binary searches; any other Map is copied and
 * sorted, as before.
 * @param {Map<number, Object>} barMap - bar time -> bar
 * @param {number} from
 * @param {number} to
 * @param {number} now
 * @returns {Map<number, Object>}
 */
function getBarsMapped(barMap, from, to, now) {
    return barseries.getRange(barMap, from, to, now);
}

/**
 * Touch count of a zone over the bars from its last bar to `now` (freshness.getZoneTouchCount on
 * `getBarsMapped(barMap, lastZoneBarTime, now, now)`). A BarSeries extends a cached count instead of recounting.
 * @param {Array<Object>} zone
 * @param {Map<number, Object>} barMap
 * @param {number} now
 * @returns {number}
 */
function getZoneTouchCount(zone, barMap, now) {
    if (barMap instanceof barseries.BarSeries) {
        return barMap.touchCount(zone, now, now, freshness.createTouchCounter, freshness.getZoneTouchCount);
    }
    return freshness.getZoneTouchCount(zone, getBarsMapped(barMap, zone[zone.length - 1].time, now, now));
}

/**
 * Bars of a bar map that have closed by `now` (a bar opened at t closes at t plus the timeframe), oldest first.
 * Same result as `TradingLogic.getClosedBars`.
 * @param {Map<number, Object>} barMap
 * @param {*} timeframe - minutes or a resolution string
 * @param {number} now
 * @returns {Array<Object>}
 */
function closedBars(barMap, timeframe, now) {
    if (!barMap || barMap.size === 0) {
        return [];
    }
    return Array.from(getBarsMapped(barMap, 0, now, now).values())
        .filter((bar) => tlUtils.getBarCloseTime(timeframe, bar.time) <= now).sort((a, b) => a.time - b.time);
}

/**
 * The bars at or after `from` and up to `now`, oldest first, as an array. A BarSeries answers with binary searches;
 * any other Map is sorted by time. An empty map gives an empty array.
 * @param {Map<number, Object>} barMap
 * @param {number} from
 * @param {number} now
 * @returns {Array<Object>}
 */
function getBarsFrom(barMap, from, now) {
    if (barMap.size === 0) {
        return [];
    }
    if (barMap instanceof barseries.BarSeries && barMap.isRegular()) {
        return barMap.rangeValues(from, now, now).filter((bar) => bar.time >= from);
    }
    let bars = [];
    for (const bar of barMap.values()) {
        if (bar.time >= from && bar.time <= now) {
            bars.push(bar);
        }
    }
    return bars.sort((a, b) => a.time - b.time);
}

/**
 * The last `count` bars at or before `to`, oldest first. A regular BarSeries answers with a binary search; any other
 * Map is sorted by time.
 * @param {Map<number, Object>} barMap
 * @param {number} to
 * @param {number} count
 * @returns {Array<Object>}
 */
function getBarsTail(barMap, to, count) {
    if (barMap.size === 0) {
        return [];
    }
    if (barMap instanceof barseries.BarSeries && barMap.isRegular()) {
        return barMap.tail(to, count);
    }
    let bars = [];
    for (const bar of barMap.values()) {
        if (bar.time <= to) {
            bars.push(bar);
        }
    }
    return bars.sort((a, b) => a.time - b.time).slice(-count);
}

/**
 * Where `oddsEnhancers.measureZone` reads bars: those at or after a time up to `now`, and the last few at or before a
 * time.
 * @param {Map<number, Object>} barMap
 * @param {number} now
 * @returns {{from: function(number): Array<Object>, tail: function(number, number): Array<Object>}}
 */
function barSource(barMap, now) {
    return {
        from: (time) => getBarsFrom(barMap, time, now),
        tail: (to, count) => getBarsTail(barMap, Math.min(to, now), count)
    };
}

/**
 * Freshness of a zone under `p.freshnessRules`: `{count, fresh, score}` (src/engine/freshness.js). `spec` advances
 * the zone's visit counter in `trackers` over the bars it has not seen; `legacy` is the touch count before T20
 * (`getZoneTouchCount`, so a BarSeries still extends its cached count), with no score (the odds enhancers score the
 * touch count).
 * @param {Array<Object>} zone
 * @param {Map<number, Object>} barMap
 * @param {number} now
 * @param {Object} p - parameters
 * @param {Map<number, Object>} [trackers]
 * @returns {{count: number, fresh: boolean, score: (number|null)}}
 */
function assessFreshness(zone, barMap, now, p, trackers) {
    if (p.freshnessRules === 'legacy') {
        let count = getZoneTouchCount(zone, barMap, now);
        return {count: count, fresh: freshness.legacyIsFresh(count, p.freshMaxTouches), score: null};
    }
    return freshness.assess(zone, (from) => getBarsFrom(barMap, from, now), p, trackers);
}

/**
 * Bars as a Map keyed by time. A Map is returned as is; an array of bars is keyed by each bar's `time`.
 * @param {Map<number, Object>|Array<Object>} bars
 * @returns {Map<number, Object>}
 */
function toBarMap(bars) {
    if (bars instanceof Map) {
        return bars;
    }
    return new Map((bars || []).map((bar) => [bar.time, bar]));
}

/** The facts of an entry-filter result: every key but `blocked`. */
function filterFacts(result) {
    let facts = Object.assign({}, result);
    delete facts.blocked;
    return facts;
}

/**
 * The entry filters' results for one bracket as one: null when no filter is on, else `{blocked, ...facts}`, where
 * `blocked` is the reason of the first filter that blocks, in the order given (slow trend V02, funding V04, minimum
 * risk V13, then the meta-label V07), or null, and the facts are every filter's. StrategyEngine.entryFilter builds
 * the first three only: it refuses the meta-label filter, which TradingLogic.entryFilter adds last. A filter can only
 * keep a bracket out of the queue, so with several on a bracket is queued only when none blocks it.
 * @param {Array<{blocked: (string|null)}>} results
 * @returns {{blocked: (string|null)}|null}
 */
function combineFilters(results) {
    if (results.length === 0) {
        return null;
    }
    let out = {blocked: null};
    for (const result of results) {
        Object.assign(out, filterFacts(result));
        if (out.blocked === null && result.blocked !== null) {
            out.blocked = result.blocked;
        }
    }
    return out;
}

class StrategyEngine {

    /**
     * @param {Object} [params] - overrides for the defaults in src/engine/params.js
     * @param {Object} [options]
     * @param {boolean} [options.backtest] - true when the engine replays history. Only a backtest may use
     *        `contextRules: 'legacy'`; this constructor and `evaluate` refuse it otherwise.
     */
    constructor(params, options = {}) {
        this.params = createParams(params);
        this.isBacktest = !!(options && options.backtest === true);
        zoneBreak.assertZoneTradeMode(this.params);
        assertContextRules(this.params, this.isBacktest);
        assertZoneDetection(this.params, this.isBacktest);
        exits.assertExitRules(this.params, this.isBacktest);
        assertFreshnessRules(this.params, this.isBacktest);
        assertScoringRules(this.params, this.isBacktest);
        minRiskCost.assertMinRiskCost(this.params);
        slowTrend.assertSlowTrendGate(this.params);
        // The meta-label filter (V07) needs the zone features and closed trades of a TradingLogic backtest: refused
        metaLabel.assertMetaLabel(this.params);
        fundingFilter.assertMode(this.params);
    }

    /**
     * Evaluate the strategy on one snapshot.
     *
     * @param {Object} snapshot
     * @param {{HTF: *, ITF: *, LTF: *}} snapshot.timeframes - timeframe of each role (minutes or a resolution)
     * @param {{HTF: (Map|Array), ITF: (Map|Array), LTF: (Map|Array)}} snapshot.bars - bars of each role
     * @param {{HTF: number, ITF: number, LTF: number}} snapshot.prices - current price of each role's instrument
     * @param {number} snapshot.now - current time, epoch milliseconds
     * @param {{buylimit: string, selllimit: string, buystopmarket: string, sellstopmarket: string}}
     *        snapshot.orderTypes - order-type strings for the bracket orders
     * @param {{HTF: Map, ITF: Map, LTF: Map}} [snapshot.baseMaps] - bases found so far; new bases are merged in
     * @param {{HTF: Map, ITF: Map, LTF: Map}} [snapshot.freshnessStates] - the visit counters a previous call
     *        returned (spec freshness, T20). Passing them back makes each call count only the new bars; without
     *        them every call counts from scratch. The answer is the same either way.
     * @param {number} [snapshot.htfReward] - kept when the curve cannot be placed (default: params)
     * @param {number} [snapshot.htfRisk] - kept when the curve cannot be placed (default: params)
     * @param {string} [snapshot.trend] - previous trend key, kept when too few pivots are found under
     *        `contextRules: 'legacy'` (default unknown). Under 'spec' too few pivots name the trend Unknown.
     * @param {Object} [snapshot.params] - parameter overrides for this call only
     * @param {number} [snapshot.tickSize] - tick size of the order instrument for the stop buffer and plan targets
     *        (T23; default: `params.minTickSize`)
     * @param {Array<{time_ms: number, interest_1h: number}>} [snapshot.fundingRows] - hourly funding history for the
     *        funding-decile filter (variant V04); required when `fundingFilter` is 'on'
     * @returns {{baseMaps: Object, freshnessStates: Object, zones: Object, curve: string, trend: string,
     *          htfReward: number, htfRisk: number, intents: Array<Object>}}
     * @throws {Error} Under `contextRules: 'legacy'` only: "Trend is not known" when the ITF has too few pivots and
     *         no previous trend is given, and "Curve is not known", as TradingLogic.determineTrades does. Under
     *         'spec' an unknown curve or trend means no intents.
     */
    evaluate(snapshot) {
        let p = snapshot.params ? Object.assign({}, this.params, snapshot.params) : this.params;
        zoneBreak.assertZoneTradeMode(p);
        assertContextRules(p, this.isBacktest);
        assertZoneDetection(p, this.isBacktest);
        exits.assertExitRules(p, this.isBacktest);
        assertFreshnessRules(p, this.isBacktest);
        assertScoringRules(p, this.isBacktest);
        minRiskCost.assertMinRiskCost(p);
        slowTrend.assertSlowTrendGate(p, snapshot.timeframes);
        // The meta-label filter (V07) needs the zone features and closed trades of a TradingLogic backtest: refused
        metaLabel.assertMetaLabel(p);
        fundingFilter.assertFundingFilter(p, snapshot.fundingRows);
        let now = snapshot.now;
        let result = {
            baseMaps: {},
            freshnessStates: {},
            zones: {},
            curve: curve.CURVE.UNKNOWN,
            trend: snapshot.trend || trend.TREND.UNKNOWN,
            htfReward: snapshot.htfReward !== undefined ? snapshot.htfReward : p.initialHtfReward,
            htfRisk: snapshot.htfRisk !== undefined ? snapshot.htfRisk : p.initialHtfRisk,
            intents: []
        };
        let barMaps = {};
        // The zones each role's update removed (variant V03 reads the LTF's)
        let invalidated = {};

        for (const role of ROLES) {
            let barMap = toBarMap(snapshot.bars[role]);
            barMaps[role] = barMap;
            let previous = snapshot.baseMaps && snapshot.baseMaps[role];
            invalidated[role] = [];
            result.baseMaps[role] = this.updateBases(barMap, previous, now, p, invalidated[role]);

            let bases = Array.from(result.baseMaps[role].values());
            let trackers = this.trackersFor(snapshot, result, role, result.baseMaps[role]);
            result.zones[role] = zones.classifyZones(bases, snapshot.prices[role],
                (base) => assessFreshness(base, barMap, now, p, trackers).fresh);

            if (role === 'HTF') {
                this.placeCurve(result, p, snapshot.prices.HTF, barMap, now);
            } else if (role === 'ITF') {
                let pivotSize = trend.getPivotSize(tlUtils.getTimeFrameInMinutes(snapshot.timeframes.HTF),
                    tlUtils.getTimeFrameInMinutes(snapshot.timeframes.ITF));
                let bars = Array.from(getBarsMapped(barMap, 0, now, now).values());
                let found = trend.determine(bars, p, pivotSize);
                if (found.trend !== null) {
                    result.trend = found.trend;
                }
            } else if (zoneBreak.isOn(p)) {
                // Variant V03: break-and-retest intents replace the reversal intents (TradingLogic.determineTrades)
                result.intents = this.decideBreakTrades(invalidated.LTF, barMap, snapshot, p);
            } else {
                result.intents = this.decideTrades(result, barMaps, snapshot, p);
            }
        }
        return result;
    }

    /**
     * Bases of one timeframe: all of them on the first call, else the previous ones with the bases found from
     * the first bar of the newest previous base onward merged in (TradingLogic.updateBaseMap).
     * @private
     */
    updateBases(barMap, previous, now, p, invalidated = []) {
        let found = this.findBases(barMap, previous, now, p, invalidated);
        // Measure each new zone once, now that it is detected (T21); later scoring reads the stored measures
        oddsEnhancers.measureZones(found, previous, barSource(barMap, now), p);
        return found;
    }

    /** @private */
    findBases(barMap, previous, now, p, invalidated = []) {
        if (p.zoneDetection !== zones.DETECTION.LEGACY) {
            // Spec detection (T19), as TradingLogic.updateSpecZoneMap. Invalidated zones are dropped here; the
            // engine keeps no history of them, only this update's list in `invalidated` (variant V03).
            let prev = previous || new Map();
            let scanStart = zones.getScanStartTime(prev);
            let bars = getBarsMapped(barMap, scanStart === undefined ? 0 : scanStart, now, now);
            let updated = zones.updateZoneMap(prev, bars, scanStart, p);
            invalidated.push(...updated.invalidated);
            return updated.zones;
        }
        if (previous) {
            // An empty previous map has no newest base: start at the first bar, as updateBaseMap's default does
            let newest = zones.getNewestBaseTime(previous);
            let bars = getBarsMapped(barMap, newest === undefined ? 0 : newest, now, now);
            let found = zones.legacyDiscoverBasesFromBars(bars, p.baseMinSize, p.excitingBodyFraction);
            return new Map([...previous, ...found]);
        }
        return zones.legacyDiscoverBasesFromBars(getBarsMapped(barMap, 0, now, now), p.baseMinSize,
            p.excitingBodyFraction);
    }

    /**
     * The visit counters of one role: the ones passed in, kept for the zones that still exist, else new. Stored in
     * `result.freshnessStates` for the caller to pass back. @private
     */
    trackersFor(snapshot, result, role, baseMap) {
        let given = snapshot.freshnessStates && snapshot.freshnessStates[role];
        let trackers = new Map();
        if (given) {
            for (const [key, tracker] of given) {
                if (baseMap.has(key)) {
                    trackers.set(key, tracker);
                }
            }
        }
        result.freshnessStates[role] = trackers;
        return trackers;
    }


    /** @private */
    placeCurve(result, p, price, barMap, now) {
        let htfBars = barMap.size > 0 ? Array.from(getBarsMapped(barMap, 0, now, now).values()) : [];
        let placed = curve.determine(result.zones.HTF, price, p, htfBars);
        result.curve = placed.placement;
        if (placed.htfReward !== undefined) {
            result.htfReward = placed.htfReward;
            result.htfRisk = placed.htfRisk;
        }
    }

    /** @private */
    decideTrades(result, barMaps, snapshot, p) {
        if (p.contextRules === 'legacy') {
            if (result.curve === curve.CURVE.UNKNOWN) {
                throw new Error("Curve is not known");
            }
            if (result.trend === trend.TREND.UNKNOWN) {
                throw new Error("Trend is not known");
            }
        }
        let intents = [];
        for (const cell of matrix.lookupFor(result.curve, result.trend, p.contextRules)) {
            // The newest zone of the cell; under `scoreMode: 'ota'` the nearest, or the outermost of a stack (T28d)
            let zone = otaZones.zoneForCell(result.zones[cell.timeframe][cell.zone], cell.zone,
                snapshot.prices[cell.timeframe], p);
            if (!zone) {
                continue;
            }
            let tradeOrder = this.tradeOrder(zone, cell.timeframe, result, barMaps, snapshot, p);
            if (tradeOrder === false) {
                continue;
            }
            let bo = tradeOrder.bracketOrder;
            let rr = tradePlan.getBORRratio(bo);
            let score = oddsEnhancers.getTotalScore(bo.oddsEnhancer);
            let decision = oddsEnhancers.decide(score, p);
            let reason = null;
            // Spec exit rules (T23): the room to the opposing zone, Plan #2 exempt from the 3:1 minimum
            let rrPass = p.exitRules === 'spec' ? exits.rewardRiskCheck(bo, p).pass : rr >= p.minRewardRiskRatio;
            if (!rrPass) {
                reason = 'RR was too low';
            } else if (!decision.accepted) {
                reason = decision.reason;
            } else if (decision.entryMode === 'confirmation' && p.exitRules !== 'spec') {
                // The confirmation order is part of the spec exit rules (T23); the legacy exit rules have none
                reason = 'Confirmation entry needs exitRules spec';
            }
            // Entry filters (variants, off by default) see only a bracket that passed every rule, as in TradingLogic
            let filter = reason === null ? this.entryFilter(bo, barMaps, snapshot, p) : null;
            if (filter !== null && filter.blocked !== null) {
                reason = filter.blocked;
            }
            let intent = {
                uid: tradePlan.getBOUID(bo, tradeOrder.targetZoneTimeStampMilli, tradeOrder.entryZoneTimeStampMilli),
                timeframe: cell.timeframe,
                zone: cell.zone,
                bracketOrder: bo,
                entryZoneTimeStampMilli: tradeOrder.entryZoneTimeStampMilli,
                targetZoneTimeStampMilli: tradeOrder.targetZoneTimeStampMilli,
                rewardRisk: rr,
                score: score,
                accepted: reason === null,
                // How the setup is to be entered (T21): 'limit', or 'confirmation' (`scoreMode: 'seiden'` at a score
                // under the limit score; the bracket's entry is then the confirming bar's close, T23). Null when the
                // setup is not accepted.
                entryMode: reason === null ? decision.entryMode : null,
                reason: reason
            };
            // Every filter's facts go on the intent; `blocked` is already in `reason`
            intents.push(filter === null ? intent : Object.assign(intent, filterFacts(filter)));
        }
        return intents;
    }

    /**
     * Variant V03 (TradingLogic.determineBreakTrades): one intent per LTF zone the bar that closed last broke and that
     * was fresh before that bar (src/engine/zonebreak.js). The curve, the trend, the decision table and the
     * odds-enhancer minimum do not gate it; the reward-to-risk filter reads the plan's own R target. Each intent
     * carries the setup the retest window reads (`breakRetest`).
     * @private
     */
    decideBreakTrades(invalidated, barMap, snapshot, p) {
        let now = snapshot.now;
        let hits = zoneBreak.newBreaks(invalidated, now,
            tlUtils.getTimeFrameInMinutes(snapshot.timeframes.LTF) * 60 * 1000);
        if (hits.length === 0) {
            return [];
        }
        let market = {tick: snapshot.tickSize > 0 ? snapshot.tickSize : p.minTickSize,
            atr: candles.getAtr(closedBars(barMap, snapshot.timeframes.LTF, now), p.atrPeriod, p.atrSmoothing)};
        let intents = [];
        for (const hit of hits) {
            let before = Array.from(getBarsMapped(barMap, hit.zone[0].time, hit.time - 1, now).values());
            if (!zoneBreak.freshBeforeBreak(hit.zone, before, hit.time, p)) {
                continue;
            }
            let order = zoneBreak.buildBreakOrder(hit, p, market,
                tradePlan.getBracketOrderBlank(snapshot.orderTypes, p.contractMultiple), 'pending');
            if (!order) {
                continue;
            }
            let bo = order.bracketOrder;
            let pass = exits.rewardRiskCheck(bo, p).pass;
            intents.push({
                uid: tradePlan.getBOUID(bo, order.targetZoneTimeStampMilli, order.entryZoneTimeStampMilli),
                timeframe: 'LTF',
                zone: hit.zone.zoneType,
                bracketOrder: bo,
                entryZoneTimeStampMilli: order.entryZoneTimeStampMilli,
                targetZoneTimeStampMilli: order.targetZoneTimeStampMilli,
                rewardRisk: tradePlan.getBORRratio(bo),
                score: null,
                accepted: pass,
                entryMode: pass ? 'limit' : null,
                reason: pass ? null : 'RR was too low',
                breakRetest: order.setup
            });
        }
        return intents;
    }

    /**
     * The four odds-enhancer scores of a setup. `spec` scoring (T21): the ENTRY zone is scored, strength and time from
     * the measures stored on it, the profit zone from this trade's reward and risk. `legacy`: the opposing zone is
     * scored as before T21. A zone with no measures yet (built outside the engine's own detection) is measured now.
     * `market` (tick and ATR, null under the legacy exit rules) gives the planned entry and stop of the trade.
     * @private
     */
    scoreSetup(zone, opposing, entryAndStop, role, result, barMap, snapshot, p, market) {
        let now = snapshot.now;
        if (p.scoringRules === 'legacy') {
            let lastTime = opposing[opposing.length - 1].time;
            let fresh = assessFreshness(opposing, barMap, now, p, result.freshnessStates[role]);
            return oddsEnhancers.legacyGetOddEnhancers({
                touchCount: fresh.count,
                freshnessScore: fresh.score,
                legs: oddsEnhancers.getLegsOut(Array.from(getBarsMapped(barMap, lastTime, now, now).values()),
                    p.excitingBodyFraction),
                zoneLength: opposing.length,
                htfReward: result.htfReward,
                htfRisk: result.htfRisk
            }, p);
        }
        let price = snapshot.prices[role];
        let fresh = assessFreshness(zone, barMap, now, p, result.freshnessStates[role]);
        let buy = zones.isDemand(zone, price);
        let zoneMaps = result.zones[role];
        let planned = oddsEnhancers.plannedEntryAndStop(entryAndStop, buy, p, market);
        let reward = oddsEnhancers.nearestOpposingReward(planned.entry, buy,
            (buy ? zoneMaps.freshsupply : zoneMaps.freshdemand).values(),
            (other) => zones.getZoneProperties(other, price).proximal);
        if (p.scoreMode === 'ota') {
            // The six enhancers of the OTA score (issue #421, src/engine/otascore.js)
            const trackers = result.freshnessStates[role];
            return otaScore.scoreSetup({
                zone: zone,
                measures: oddsEnhancers.measureZone(zone, barSource(barMap, now), p),
                visits: fresh.count,
                tracker: trackers ? trackers.get(zone[0].time) : undefined,
                reward: reward,
                risk: Math.abs(planned.entry - planned.stop),
                buy: buy,
                curve: result.curve,
                trend: result.trend,
                opposing: (buy ? zoneMaps.supply : zoneMaps.demand).values(),
                source: barSource(barMap, now)
            }, p);
        }
        return oddsEnhancers.scoreEntryZone({
            measures: oddsEnhancers.measureZone(zone, barSource(barMap, now), p),
            touchCount: fresh.count,
            freshnessScore: fresh.score,
            reward: reward,
            risk: Math.abs(planned.entry - planned.stop)
        }, p);
    }

    /**
     * The entry filters for a bracket that passed every rule (TradingLogic.entryFilter): null when none is on, else
     * `{blocked, ...facts}` (combineFilters). The slow-trend gate (V02) reads the closed bars of the daily role; the
     * funding-decile filter (V04) reads `snapshot.fundingRows`; the cost-aware minimum risk (V13) the bracket's
     * planned entry, stop and entry order type.
     * @private
     */
    entryFilter(bo, barMaps, snapshot, p) {
        let results = [];
        if (slowTrend.isOn(p)) {
            let role = slowTrend.dailyRole(snapshot.timeframes);
            results.push(slowTrend.check(p, bo.direction,
                closedBars(barMaps[role], snapshot.timeframes[role], snapshot.now), snapshot.now));
        }
        if (fundingFilter.isOn(p)) {
            results.push(fundingFilter.check(bo.direction, snapshot.fundingRows, snapshot.now));
        }
        // V13 reads the tick size the stop buffer uses (`snapshot.tickSize`, else `minTickSize`)
        if (minRiskCost.isOn(p)) {
            results.push(minRiskCost.filterBracket(bo, snapshot.orderTypes, snapshot.tickSize > 0 ? snapshot.tickSize :
                p.minTickSize, p));
        }
        return combineFilters(results);
    }

    /** Entry zone to trade order (TradingLogic.getTradeOrder). @private */
    tradeOrder(zone, role, result, barMaps, snapshot, p) {
        let price = snapshot.prices[role];
        let entryAndStop = tradePlan.getEntryAndStop(zone, price);
        if (entryAndStop.risk === 0) {
            return false;
        }
        let zoneMaps = result.zones[role];
        let opposing = zones.isDemand(zone, price) ?
            zones.getOpposingZoneFrom(zoneMaps.supply, zone[0].time) :
            zones.getOpposingZoneFrom(zoneMaps.demand, zone[0].time);
        if (!opposing) {
            return false;
        }
        let barMap = barMaps[role];
        // What the spec entry and stop need from the market (T23), read once for the score and the plan
        let market = null;
        if (p.exitRules === 'spec') {
            let closed = closedBars(barMap, snapshot.timeframes[role], snapshot.now);
            let baseEnd = zone[zone.length - 1].time;
            market = {
                tick: snapshot.tickSize > 0 ? snapshot.tickSize : p.minTickSize,
                atr: candles.getAtr(closed, p.atrPeriod, p.atrSmoothing),
                barsAfterLegOut: closed.filter((bar) => bar.time > baseEnd).slice(1),
                orderTypes: snapshot.orderTypes
            };
        }
        let enhancers = this.scoreSetup(zone, opposing, entryAndStop, role, result, barMap, snapshot, p, market);
        let blank = tradePlan.getBracketOrderBlank(snapshot.orderTypes, p.contractMultiple);
        let order = tradePlan.buildTradeOrder(entryAndStop, opposing, price, enhancers, blank, 'pending');
        if (order && p.exitRules === 'spec') {
            // Entry mode, stop buffer and exit plan (T23), as TradingLogic.getTradeOrder applies them. The entry
            // mode of this setup is the global one, or the score's under `scoreMode: 'seiden'` (T21)
            let applied = exits.applySpecPlan(order.bracketOrder,
                oddsEnhancers.entryParams(p, oddsEnhancers.getTotalScore(enhancers)), market);
            order = applied ? order : false;
        }
        return order;
    }
}

StrategyEngine.ROLES = ROLES;
StrategyEngine.getBarsMapped = getBarsMapped;
StrategyEngine.getZoneTouchCount = getZoneTouchCount;
StrategyEngine.getBarsFrom = getBarsFrom;
StrategyEngine.getBarsTail = getBarsTail;
StrategyEngine.barSource = barSource;
StrategyEngine.assessFreshness = assessFreshness;
StrategyEngine.toBarMap = toBarMap;
StrategyEngine.combineFilters = combineFilters;

module.exports = StrategyEngine;
