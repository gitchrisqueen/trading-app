/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Odds enhancers (spec section 9; images 29, 24, 31, 17): freshness, strength, time and profit zone scores, their
// total, and the minimum-score decision. Pure functions.
//
// Two scorings, chosen by the parameter `scoringRules` (task T21):
// - `spec` (default): the four scores of the ENTRY zone. Strength (leg-out range over ATR) and time (base candles) are
//   measured once, when the zone is detected, and stored on the zone as `zone.measures` (`measureZone`), so scoring
//   later reads no old bars. The profit zone is scored per trade: reward to the nearest opposing fresh zone, in
//   units of the trade's own risk, from the planned entry to the planned stop (`scoreProfitZoneR`). The minimum
//   score is `decide`.
// - `legacy`: exactly the scoring before T21, in the functions named `legacy*` below: the opposing zone was scored, the
//   strength was an angle (price divided by milliseconds, so always about 0), the profit zone was the one HTF number,
//   and the minimum was a fixed 7. Backtest comparison only: the engine refuses it outside a backtest.

const candles = require('./candles');
const exits = require('./exits');
const {DEFAULT_PARAMS, otaParam} = require('./params');

// Floating-point slack for a ratio that is exactly on a threshold (0.3 / 0.1 is 2.9999999999999996 in floating point)
const RATIO_EPSILON = 1e-9;

/**
 * The first run of exciting bars after the zone.
 * @param {Array<Object>} barsFromZoneEnd - bars from the zone's last bar on, oldest first
 * @param {number} [excitingBodyFraction]
 * @returns {Array<Object>|false}
 */
function getLegsOut(barsFromZoneEnd, excitingBodyFraction = DEFAULT_PARAMS.excitingBodyFraction) {
    let legs = [];
    for (let bar of barsFromZoneEnd) {
        if (candles.isExcitingBar(bar, excitingBodyFraction)) {
            legs.push(bar);
        } else if (legs.length > 0) {
            break;
        }
    }
    return (legs.length > 0) ? legs : false;
}

/**
 * @param {number} touchCount
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function scoreFreshness(touchCount, p = DEFAULT_PARAMS) {
    return (touchCount <= p.freshnessFreshMaxTouches) ? p.freshnessScoreFresh :
        ((touchCount == p.freshnessRetestedTouches) ? p.freshnessScoreRetested : p.freshnessScoreStale);
}

/**
 * @param {number} zoneCandles - bars in the zone
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function scoreTime(zoneCandles, p = DEFAULT_PARAMS) {
    return (zoneCandles <= p.timeMaxBarsBest) ? p.timeScoreBest :
        ((zoneCandles <= p.timeMaxBarsGood) ? p.timeScoreGood : p.timeScoreSlow);
}

// ---- Spec scoring (T21) ----

/**
 * The measures of a zone, as `computeMeasures` gives them. A zone the engine detected carries them already, stored
 * when it was detected (`measureZones`). A zone with none (plain bars handed in by a caller) is measured now from the
 * bars the source holds, and the result is not stored, because such an array can be shared between engines.
 * @param {Array<Object>} zone
 * @param {Object} source - see `computeMeasures`
 * @param {Object} [p] - parameters
 * @returns {Object}
 */
function measureZone(zone, source, p = DEFAULT_PARAMS) {
    return zone.measures || computeMeasures(zone, source, p);
}

/**
 * The leading candles of a leg-out that close in the direction of the first one.
 * @param {Array<Object>} legs - exciting candles, oldest first
 * @returns {Array<Object>}
 */
function sameDirectionRun(legs) {
    if (legs.length === 0) {
        return legs;
    }
    let direction = Math.sign(legs[0].close - legs[0].open);
    let end = legs.findIndex((bar) => Math.sign(bar.close - bar.open) !== direction);
    return end === -1 ? legs : legs.slice(0, end);
}

/**
 * Measure a zone:
 *
 * - `baseCandles`: the zone's base bars, as zone detection defines them (`zone.length`).
 * - The span measured: the exciting candles from the zone's first leg-out candle on (spec zone: through
 *   `legOutEndTime`; plain base from legacy detection: the first run of exciting bars after it, `getLegsOut`), cut
 *   at the first candle that closes against the first one. Price returning toward the zone is not moving away
 *   from it. Zone detection ends a leg-out only at a boring candle, so without the cut a rally followed by an
 *   exciting drop would be measured as one wide move. The cut is a research default (image24 shows no reversal),
 *   untested. Only bars up to now are read.
 * - `legOutRange`: highest high minus lowest low of the measured bars. `legOutBars`: how many there are (0 when none).
 * - `atr`: ATR(`atrPeriod`, `atrSmoothing`) read at the zone's LAST BASE BAR, over that bar and the bars before it
 *   only. It is known before the leg-out starts, so the leg-out does not inflate its own yardstick and no bar after
 *   the base is read. `atrBarTime` is that bar's time. With fewer bars it averages the ones there are.
 * - `strengthAtr`: `legOutRange / atr`; Infinity when the ATR is 0 and the range is not; 0 for no leg-out.
 *
 * A zone still forming has a leg-out that can grow while its run of exciting bars continues; the engine detects such a
 * zone again on each bar (a new array), which measures it again. The ATR does not change (the base is final once a
 * leg-out exists), so a previous measure of the same zone supplies it: the bars before the zone may be evicted by then.
 * @param {Array<Object>} zone - a spec zone or a plain base
 * @param {{from: function(number): Array<Object>, tail: function(number, number): Array<Object>}} source - `from(t)`
 *        gives the bars at or after t, up to now, oldest first; `tail(t, n)` the last n bars at or before t
 * @param {Object} [p] - parameters
 * @param {Array<Object>} [previous] - the same zone as measured by an earlier call, whose ATR may be reused
 * @returns {{baseCandles: number, legOutBars: number, legOutRange: number, atr: number, atrBarTime: number,
 *          strengthAtr: number}}
 */
function computeMeasures(zone, source, p = DEFAULT_PARAMS, previous) {
    let lastBase = zone[zone.length - 1];
    let legs;
    if (Number.isFinite(zone.firstLegOutTime) && Number.isFinite(zone.legOutEndTime)) {
        legs = source.from(zone.firstLegOutTime).filter((bar) => bar.time <= zone.legOutEndTime);
    } else {
        legs = getLegsOut(source.from(lastBase.time), p.excitingBodyFraction) || [];
    }
    legs = sameDirectionRun(legs);
    let range = 0;
    if (legs.length > 0) {
        range = Math.max(...legs.map((bar) => bar.high)) - Math.min(...legs.map((bar) => bar.low));
    }
    let atr;
    if (previous && previous.measures && previous.measures.atrBarTime === lastBase.time) {
        atr = previous.measures.atr;
    } else {
        // One bar more than the period, so the oldest bar averaged has a previous close
        atr = candles.getAtr(source.tail(lastBase.time, p.atrPeriod + 1), p.atrPeriod, p.atrSmoothing);
    }
    let strengthAtr = range === 0 ? 0 : (atr > 0 ? range / atr : Infinity);
    return {baseCandles: zone.length, legOutBars: legs.length, legOutRange: range, atr: atr,
        atrBarTime: lastBase.time, strengthAtr: strengthAtr};
}

/**
 * Measure the zones of a zone map that have no measure yet, when they are detected. A zone found again (the newest
 * one, rebuilt on every scan) reuses the ATR of the same zone in `previousMap`.
 * @param {Map<number, Array<Object>>} zoneMap - zone first-bar time -> zone
 * @param {Map<number, Array<Object>>|undefined} previousMap - the zones before this scan
 * @param {Object} source - see `computeMeasures`
 * @param {Object} [p] - parameters. Under `scoringRules: 'legacy'` nothing is measured.
 */
function measureZones(zoneMap, previousMap, source, p = DEFAULT_PARAMS) {
    if (p.scoringRules === 'legacy') {
        return;
    }
    for (const [key, zone] of zoneMap) {
        if (!zone.measures) {
            zone.measures = computeMeasures(zone, source, p, previousMap ? previousMap.get(key) : undefined);
        }
    }
}

/**
 * Strength (image24, research default numbers): leg-out range over ATR. `strengthBestAtr` or more scores 2,
 * `strengthGoodAtr` or more scores 1, else 0.
 * @param {{strengthAtr: number}} measures - from `measureZone`
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function scoreStrengthAtr(measures, p = DEFAULT_PARAMS) {
    let ratio = measures.strengthAtr;
    return (ratio >= p.strengthBestAtr) ? p.strengthScoreStrong :
        ((ratio >= p.strengthGoodAtr) ? p.strengthScoreMedium : p.strengthScoreWeak);
}

/**
 * Profit zone (image17) of one trade: reward over risk. 3 or more scores 3, 2 or more scores 1.5 (exactly 2 is Good),
 * else 0. No opposing fresh zone in the trade's direction (`reward` null) scores 0: the spec does not say, and
 * unlimited room is not something the diagram shows (open spec question, conservative reading).
 * @param {number|null} reward - distance from the entry to the opposing zone's near line, or null when there is none
 * @param {number} risk - distance from the entry to the stop
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function scoreProfitZoneR(reward, risk, p = DEFAULT_PARAMS) {
    if (reward === null || !(reward > 0) || !(risk > 0)) {
        return p.profitZoneScoreNone;
    }
    let ratio = reward / risk;
    return (ratio >= p.profitZoneRatioBest - RATIO_EPSILON) ? p.profitZoneScoreBest :
        ((ratio >= p.profitZoneRatioGood - RATIO_EPSILON) ? p.profitZoneScoreGood : p.profitZoneScoreNone);
}

/**
 * Reward of a trade for the profit zone: distance from the entry to the near (proximal) line of the nearest fresh
 * zone of the opposite type in the trade's direction. A buy looks at fresh supply with its near line above the entry;
 * a sell at fresh demand with its near line below it.
 * @param {number} entry - the planned entry price
 * @param {boolean} buy - true for a buy (entry zone is demand)
 * @param {Iterable<Array<Object>>} freshOpposing - the fresh zones of the opposite type
 * @param {function(Array<Object>): number} proximalOf - the near line of a zone
 * @returns {number|null} the distance, or null when no such zone exists
 */
function nearestOpposingReward(entry, buy, freshOpposing, proximalOf) {
    let best = null;
    for (const zone of freshOpposing) {
        let distance = buy ? proximalOf(zone) - entry : entry - proximalOf(zone);
        if (distance > 0 && (best === null || distance < best)) {
            best = distance;
        }
    }
    return best;
}

/**
 * The entry and stop the trade plan will use, for the profit zone: under `exitRules: 'spec'` (T23) the limit entry
 * (the proximal line plus `entryOffsetTicks`) and the stop beyond the distal line by the buffer; under the legacy
 * exit rules the zone lines themselves. The limit entry stands in for a confirmation entry too: a confirmation entry
 * has no price until its confirming bar closes, and `scoreMode: 'seiden'` needs the score to choose the entry mode.
 * @param {{entry: number, stop: number}} entryAndStop - the zone lines (`tradePlan.getEntryAndStop`)
 * @param {boolean} buy - true for a buy (entry zone is demand)
 * @param {Object} p - parameters
 * @param {{tick: number, atr: number}|null} market - the tick size and ATR of the zone's timeframe (src/engine/
 *        exits.js `applySpecPlan` reads the same), or null for the zone lines
 * @returns {{entry: number, stop: number}}
 */
function plannedEntryAndStop(entryAndStop, buy, p, market) {
    if (p.exitRules !== 'spec' || !market) {
        return {entry: entryAndStop.entry, stop: entryAndStop.stop};
    }
    const direction = buy ? 'buy' : 'sell';
    return {
        entry: exits.limitEntry(direction, entryAndStop.entry, p, market.tick),
        stop: exits.bufferedStop(direction, entryAndStop.stop, p, market.tick, market.atr)
    };
}

/**
 * The four scores of a trade entering a zone, under the spec scoring.
 * @param {{measures: Object, touchCount: number, freshnessScore: (number|null|undefined), reward: (number|null),
 *          risk: number}} input - `measures` from `measureZone` of the ENTRY zone; `freshnessScore` is the score from
 *          the spec freshness rules (src/engine/freshness.js, T20), absent under the legacy freshness count, which
 *          `touchCount` then scores; `reward` from `nearestOpposingReward`; `risk` is |entry - stop| of the plan
 * @param {Object} [p] - parameters
 * @returns {{freshness: number, strength: number, time: number, profitZone: number}}
 */
function scoreEntryZone(input, p = DEFAULT_PARAMS) {
    return {
        freshness: Number.isFinite(input.freshnessScore) ? input.freshnessScore :
            scoreFreshness(input.touchCount, p),
        strength: scoreStrengthAtr(input.measures, p),
        time: scoreTime(input.measures.baseCandles, p),
        profitZone: scoreProfitZoneR(input.reward, input.risk, p)
    };
}

/**
 * Sum of every score in an odds-enhancer object.
 * @param {Object} oddsEnhancer
 * @returns {number}
 */
function getTotalScore(oddsEnhancer) {
    let score = 0;
    for (let index in oddsEnhancer) {
        let sc = oddsEnhancer[index];
        score += sc;
    }
    return score;
}

/**
 * The entry tiers of the minimum score, highest first: `[minimum score, entry mode]`. A score takes the first tier it
 * reaches; under no tier it is skipped.
 * @param {Object} p - parameters
 * @returns {Array<[number, string]>}
 */
function entryTiers(p) {
    if (p.scoringRules === 'legacy') {
        return [[p.legacyMinOddsEnhancerScore, 'limit']];
    }
    if (p.scoreMode === 'seiden') {
        return [[p.seidenLimitMinScore, 'limit'], [p.seidenConfirmMinScore, 'confirmation']];
    }
    if (p.scoreMode === 'ota') {
        return [[otaParam(p, 'otaLimitMinScore'), 'limit'], [otaParam(p, 'otaConfirmMinScore'), 'confirmation']];
    }
    return [[p.minOddsEnhancerScore, 'limit']];
}

/**
 * The minimum-score decision for a setup's total score.
 * `threshold`: `minOddsEnhancerScore` or more takes a limit entry. `seiden`: `seidenLimitMinScore` or more takes a
 * limit entry, `seidenConfirmMinScore` or more takes a confirmation entry, else skipped. A score between the seiden
 * steps (8.5 or 7.5) follows the thresholds: 8.5 is a confirmation entry and 7.5 is skipped (open spec question: the
 * source gives whole numbers only). Under `scoringRules: 'legacy'`: `legacyMinOddsEnhancerScore` or more takes a limit
 * entry, whatever `scoreMode` says.
 * @param {number} score
 * @param {Object} [p] - parameters
 * @returns {{accepted: boolean, entryMode: ('limit'|'confirmation'|null), reason: (string|null)}}
 */
function decide(score, p = DEFAULT_PARAMS) {
    const tier = entryTiers(p).find(([minScore]) => score >= minScore);
    return tier ? {accepted: true, entryMode: tier[1], reason: null} :
        {accepted: false, entryMode: null, reason: 'Score was too low'};
}

/**
 * The parameters the exits module (src/engine/exits.js `applySpecPlan`) reads for ONE setup. The entry mode is the
 * global `entryMode` (limit or confirmation, T23) except in `scoreMode: 'seiden'` or `'ota'` under the spec scoring,
 * where the score picks it: a limit entry at the limit score or more, a confirmation entry under it. A skipped setup
 * gets the limit entry (it is not traded).
 * @param {Object} p - parameters
 * @param {number} score - the setup's total score
 * @returns {Object} `p` itself, or a copy with `entryMode` set from the score
 */
function entryParams(p, score) {
    if (p.scoringRules === 'legacy' || (p.scoreMode !== 'seiden' && p.scoreMode !== 'ota')) {
        return p;
    }
    return Object.assign({}, p, {entryMode: decide(score, p).entryMode || 'limit'});
}

// ---- Legacy scoring (before T21). Backtest comparison only. ----

/**
 * LEGACY. Strength as an angle: `atan(height / milliseconds)`, which is always about 0 because a price difference is
 * divided by a time difference in milliseconds, with the height taken from `legEnd.low` where the high was meant.
 * @param {Array<Object>|false} legs
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function legacyScoreStrength(legs, p = DEFAULT_PARAMS) {
    let strength = p.strengthScoreWeak;
    if (legs) {
        let legStart = legs[0];
        let legEnd = legs[legs.length - 1];
        let strengthHeight = Math.max(legStart.high, legEnd.low) - Math.min(legStart.low, legEnd.low);
        let strengthAngle = Math.abs(Math.atan(strengthHeight / (legEnd.time - legStart.time)) * 180 / Math.PI);
        strength = !isNaN(strengthAngle) ? ((strengthAngle >= p.strengthAngleStrong) ? p.strengthScoreStrong :
            ((strengthAngle >= p.strengthAngleMedium) ? p.strengthScoreMedium : p.strengthScoreWeak)) :
            p.strengthScoreWeak;
    }
    return strength;
}

/**
 * LEGACY. Profit zone from the one reward and risk of the whole higher timeframe, not of this trade.
 * @param {number} htfReward
 * @param {number} htfRisk
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function legacyScoreProfitZone(htfReward, htfRisk, p = DEFAULT_PARAMS) {
    let htfRR = htfReward / htfRisk;
    return (htfRR >= p.profitZoneRatioBest) ? p.profitZoneScoreBest :
        ((htfRR >= p.profitZoneRatioGood) ? p.profitZoneScoreGood : p.profitZoneScoreNone);
}

/**
 * LEGACY. The four scores for one zone (the engine passed the OPPOSING zone).
 * @param {{touchCount: number, freshnessScore: (number|null|undefined), legs: (Array<Object>|false),
 *          zoneLength: number, htfReward: number, htfRisk: number}} input - `freshnessScore` is the score from the
 *          spec freshness rules (src/engine/freshness.js, T20); without it the legacy touch count is scored
 * @param {Object} [p] - parameters
 * @returns {{freshness: number, strength: number, time: number, profitZone: number}}
 */
function legacyGetOddEnhancers(input, p = DEFAULT_PARAMS) {
    return {
        freshness: Number.isFinite(input.freshnessScore) ? input.freshnessScore :
            scoreFreshness(input.touchCount, p),
        strength: legacyScoreStrength(input.legs, p),
        time: scoreTime(input.zoneLength, p),
        profitZone: legacyScoreProfitZone(input.htfReward, input.htfRisk, p)
    };
}

module.exports = {
    getLegsOut, scoreFreshness, scoreTime, computeMeasures, measureZone, measureZones, scoreStrengthAtr,
    scoreProfitZoneR, nearestOpposingReward, plannedEntryAndStop, scoreEntryZone, getTotalScore, decide,
    entryParams,
    legacyScoreStrength, legacyScoreProfitZone, legacyGetOddEnhancers
};
