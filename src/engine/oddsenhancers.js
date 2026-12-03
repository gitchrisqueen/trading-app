/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Odds enhancers: freshness, strength, time and profit zone scores, and their total.
// Pure functions. Moved from `src/tradinglogic.js` (task T17) with the same results, known defects included:
// the strength angle divides price by milliseconds and reads `legEnd.low` for the high (fixed by T21).

const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');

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
 * @param {Array<Object>|false} legs
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function scoreStrength(legs, p = DEFAULT_PARAMS) {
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
 * @param {number} zoneCandles - bars in the zone
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function scoreTime(zoneCandles, p = DEFAULT_PARAMS) {
    return (zoneCandles <= p.timeMaxBarsBest) ? p.timeScoreBest :
        ((zoneCandles <= p.timeMaxBarsGood) ? p.timeScoreGood : p.timeScoreSlow);
}

/**
 * @param {number} htfReward
 * @param {number} htfRisk
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function scoreProfitZone(htfReward, htfRisk, p = DEFAULT_PARAMS) {
    let htfRR = htfReward / htfRisk;
    return (htfRR >= p.profitZoneRatioBest) ? p.profitZoneScoreBest :
        ((htfRR >= p.profitZoneRatioGood) ? p.profitZoneScoreGood : p.profitZoneScoreNone);
}

/**
 * The four scores for one zone.
 * @param {{touchCount: number, freshnessScore: (number|null|undefined), legs: (Array<Object>|false),
 *          zoneLength: number, htfReward: number, htfRisk: number}} input - `freshnessScore` is the score from the
 *          spec freshness rules (src/engine/freshness.js, T20); without it the legacy touch count is scored
 * @param {Object} [p] - parameters
 * @returns {{freshness: number, strength: number, time: number, profitZone: number}}
 */
function getOddEnhancers(input, p = DEFAULT_PARAMS) {
    return {
        freshness: Number.isFinite(input.freshnessScore) ? input.freshnessScore :
            scoreFreshness(input.touchCount, p),
        strength: scoreStrength(input.legs, p),
        time: scoreTime(input.zoneLength, p),
        profitZone: scoreProfitZone(input.htfReward, input.htfRisk, p)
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

module.exports = {
    getLegsOut, scoreFreshness, scoreStrength, scoreTime, scoreProfitZone, getOddEnhancers, getTotalScore
};
