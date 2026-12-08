/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The `ota` score mode (issue #421, spec docs/plans/ota-core-alignment.md section 1): six odds enhancers worth 10
// points in all, and the score-to-action map. Pure functions; each enhancer is its own function. The four-enhancer
// scoring of `threshold` and `seiden` (src/engine/oddsenhancers.js) is not touched.
//
// Points (rule numbers are the spec's):
//   1.1 strength 0-2, 1.2 profit margin 0-2, 1.3 big picture 0-2, 1.4 retracements 0-2, 1.5 time at the level 0-1,
//   1.6 arrival 0-1. 1.7 the total is an integer from 0 to 10. 1.8 the map: 9 or 10 limit, 8 confirmation, 7 or
//   less no trade.
//
// What #422 reads: `otaDecide(score, p)` gives `{accepted, entryMode, reason}`; the engine puts the same `entryMode`
// on every intent (`'limit'`, `'confirmation'`, or null) and `oddsEnhancers.entryParams` hands it to the exit rules.
// The confirmation fill and the choice among stacked zones are #422's and are not here.
//
// The ota keys are NOT in DEFAULT_PARAMS: a key added there changes every parameter hash and so every recorded
// config. They are read through `otaParam`, which falls back to `OTA_DEFAULTS` (spec section 7, open parameters; both
// in src/engine/params.js). Set them by passing them as parameter overrides to the engine.

const freshness = require('./freshness');
const {OTA_DEFAULTS, otaParam} = require('./params');

// Floating-point slack for a ratio that is exactly on a threshold (0.3 / 0.1 is 2.9999999999999996)
const RATIO_EPSILON = 1e-9;

// The six keys of an `ota` bracket's `oddsEnhancer` object, in the order of the spec
const OTA_ENHANCERS = Object.freeze(['strength', 'profitMargin', 'bigPicture', 'retracements', 'time', 'arrival']);
const OTA_MAX_SCORE = 10;

/**
 * Rule 1.1, strength of the move, 0 to 2: leg-out range over ATR. `strengthBestAtr` or more scores 2,
 * `strengthGoodAtr` or more scores 1, else 0 (the engine's research defaults 1.5 and 1.0, spec rule 1.1).
 * @param {{strengthAtr: number}} measures - from `oddsEnhancers.measureZone`
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function strengthPoints(measures, p) {
    const best = p && p.strengthBestAtr !== undefined ? p.strengthBestAtr : 1.5;
    const good = p && p.strengthGoodAtr !== undefined ? p.strengthGoodAtr : 1.0;
    const ratio = measures.strengthAtr;
    return ratio >= best ? 2 : (ratio >= good ? 1 : 0);
}

/**
 * Rule 1.2, profit margin (reward to risk), 0 to 2: `otaProfitFullR` or more (3) scores 2, `otaProfitPartR` or more
 * (2, open parameter P4) scores 1, less scores 0. No opposing fresh zone ahead (`reward` null) scores 0.
 * @param {number|null} reward - entry to the nearest opposing fresh zone's proximal line, or null
 * @param {number} risk - entry to the buffered stop
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function profitMarginPoints(reward, risk, p) {
    if (reward === null || reward === undefined || !(reward > 0) || !(risk > 0)) {
        return 0;
    }
    const ratio = reward / risk;
    if (ratio >= otaParam(p, 'otaProfitFullR') - RATIO_EPSILON) {
        return 2;
    }
    return ratio >= otaParam(p, 'otaProfitPartR') - RATIO_EPSILON ? 1 : 0;
}

/**
 * Rule 1.3, big picture, 0 to 2: one point for the curve (a buy scores it on a Low curve, a sell on a High one;
 * Equilibrium and Unknown score 0) and one for the trend (a buy on Up, a sell on Down; Sideways and Unknown score 0).
 * A strong trend counts as its direction. The 1 + 1 split is the spec's assumption.
 * @param {{buy: boolean, curve: string, trend: string}} input - `curve` is a `curve.CURVE` value, `trend` a
 *        `trend.TREND` value
 * @returns {number}
 */
function bigPicturePoints(input) {
    const curvePoint = input.buy ? input.curve === 'LOW' : input.curve === 'HIGH';
    const trendPoint = input.buy ? (input.trend === 'UP' || input.trend === 'STRONGUP') :
        (input.trend === 'DOWN' || input.trend === 'STRONGDOWN');
    return (curvePoint ? 1 : 0) + (trendPoint ? 1 : 0);
}

/**
 * Rule 1.4, retracements, 0 to 2: no earlier visit to the zone scores 2, one scores 1, two or more score 0. The visit
 * being traded is not counted (see `completedVisits`).
 * @param {number} completedVisits
 * @returns {number}
 */
function retracementPoints(completedVisits) {
    return completedVisits <= 0 ? 2 : (completedVisits === 1 ? 1 : 0);
}

/**
 * Visits before the one being traded (rule 1.4). A visit in progress at the decision bar is the traded one (the visit
 * that holds a confirming bar), so it is left out; with no visit in progress the count is of completed visits.
 * @param {{visits: number, inVisit: boolean}|undefined} tracker - the zone's visit counter (src/engine/freshness.js)
 * @param {number} visits - the visit count the freshness assessment gave
 * @returns {number}
 */
function completedVisits(tracker, visits) {
    return Math.max(0, visits - (tracker && tracker.inVisit ? 1 : 0));
}

/**
 * Rule 1.5, time at the level, 0 to 1: a base of `otaTimeMaxBars` (6, open parameter P3) candles or fewer scores 1.
 * @param {number} baseCandles
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function timePoints(baseCandles, p) {
    return baseCandles <= otaParam(p, 'otaTimeMaxBars') ? 1 : 0;
}

/**
 * When the visit in progress at the newest bar began: the time of the first bar of the run of bars, ending at the
 * newest, that overlap the zone. Null when no visit is in progress.
 * @param {Array<Object>} zone
 * @param {Array<Object>} bars - bars at or after the zone's leg-out, oldest first, up to now
 * @param {Object} p - parameters (`freshnessTouch`)
 * @returns {number|null}
 */
function visitStartTime(zone, bars, p) {
    const bounds = freshness.zoneBounds(zone);
    let start = null;
    for (let i = bars.length - 1; i >= 0; i--) {
        if (!freshness.overlapsZone(bars[i], bounds, p.freshnessTouch)) {
            break;
        }
        start = bars[i].time;
    }
    return start;
}

/**
 * Rule 1.6, arrival, 0 to 1 (spec assumption, open parameter P6): a sharp return scores 1, a stair-step return scores
 * 0. The return is a stair-step when an opposing zone's base starts after the entry zone's last leg-out candle and
 * before the bar that reaches the entry zone (the traded visit's first bar when one is in progress, else now). The
 * zones read are the opposing zones the engine holds: a zone that was formed and then invalidated is gone from them.
 * @param {{zone: Array<Object>, opposing: Iterable<Array<Object>>, arrivalTime: (number|null)}} input - `arrivalTime`
 *        is the start of the traded visit, or null when price has not reached the zone
 * @returns {number}
 */
function arrivalPoints(input) {
    const legOutEnd = Number.isFinite(input.zone.legOutEndTime) ? input.zone.legOutEndTime :
        input.zone[input.zone.length - 1].time;
    for (const other of input.opposing) {
        const formed = other[0].time;
        if (formed > legOutEnd && (input.arrivalTime === null || formed < input.arrivalTime)) {
            return 0;
        }
    }
    return 1;
}

/**
 * The six scores of a setup under `scoreMode: 'ota'`.
 * @param {{measures: Object, completed: number, reward: (number|null), risk: number, buy: boolean, curve: string,
 *          trend: string, zone: Array<Object>, opposing: Iterable<Array<Object>>, arrivalTime: (number|null)}} input
 * @param {Object} [p] - parameters
 * @returns {{strength: number, profitMargin: number, bigPicture: number, retracements: number, time: number,
 *          arrival: number}}
 */
function scoreOta(input, p) {
    return {
        strength: strengthPoints(input.measures, p),
        profitMargin: profitMarginPoints(input.reward, input.risk, p),
        bigPicture: bigPicturePoints(input),
        retracements: retracementPoints(input.completed),
        time: timePoints(input.measures.baseCandles, p),
        arrival: arrivalPoints(input)
    };
}

/**
 * The six scores of one setup from what both engines hold when they score it (`StrategyEngine.scoreSetup`,
 * `TradingLogic.getOddEnhancers`): reads the zone's visit counter for rule 1.4 and, when a visit is in progress, the
 * bars for rule 1.6.
 * @param {{zone: Array<Object>, measures: Object, visits: number, tracker: (Object|undefined), reward: (number|null),
 *          risk: number, buy: boolean, curve: string, trend: string, opposing: Iterable<Array<Object>>,
 *          source: {from: function(number): Array<Object>}}} input - `visits` and `tracker` from the spec freshness
 *        (`freshness.assess`, the zone's counter); `source` the bars of the zone's timeframe (`barSource`)
 * @param {Object} p - parameters
 * @returns {Object} see `scoreOta`
 */
function scoreSetup(input, p) {
    const inVisit = !!(input.tracker && input.tracker.inVisit);
    let arrivalTime = null;
    if (inVisit) {
        const legOutEnd = Number.isFinite(input.zone.legOutEndTime) ? input.zone.legOutEndTime :
            input.zone[input.zone.length - 1].time;
        arrivalTime = visitStartTime(input.zone, input.source.from(legOutEnd), p);
    }
    return scoreOta(Object.assign({}, input, {completed: completedVisits(input.tracker, input.visits),
        arrivalTime: arrivalTime}), p);
}

/**
 * Rule 1.7, the total of the six scores: an integer from 0 to 10.
 * @param {Object} enhancers - from `scoreOta`
 * @returns {number}
 */
function totalPoints(enhancers) {
    return OTA_ENHANCERS.reduce((sum, name) => sum + enhancers[name], 0);
}

/**
 * The entry tiers of the `ota` map, highest first: `[minimum score, entry mode]`.
 * @param {Object} [p] - parameters
 * @returns {Array<[number, string]>}
 */
function otaTiers(p) {
    return [[otaParam(p, 'otaLimitMinScore'), 'limit'], [otaParam(p, 'otaConfirmMinScore'), 'confirmation']];
}

/**
 * Rule 1.8, score to action: 9 or 10 limit entry, 8 confirmation entry, 7 or less no trade.
 * @param {number} score
 * @param {Object} [p] - parameters
 * @returns {{accepted: boolean, entryMode: ('limit'|'confirmation'|null), reason: (string|null)}}
 */
function otaDecide(score, p) {
    const tier = otaTiers(p).find(([minScore]) => score >= minScore);
    return tier ? {accepted: true, entryMode: tier[1], reason: null} :
        {accepted: false, entryMode: null, reason: 'Score was too low'};
}

module.exports = {
    OTA_DEFAULTS, OTA_ENHANCERS, OTA_MAX_SCORE, otaParam, strengthPoints, profitMarginPoints, bigPicturePoints,
    retracementPoints, completedVisits, timePoints, visitStartTime, arrivalPoints, scoreOta, scoreSetup,
    totalPoints, otaTiers, otaDecide
};
