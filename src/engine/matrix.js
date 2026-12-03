/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The trade decision table (spec section 8, image5): for each curve placement, zone type and trend, Sell, Buy or
// Wait. Data, not branching: DECISION_TABLE lists all 18 cells as the diagram gives them.
//
// What `lookup` returns is the list of zones to trade, in order: `{zone, timeframe}` where `zone` is 'supply' or
// 'demand' and `timeframe` is the role whose latest zone the engine takes. An empty list means Wait.
//
// Two rule sets, chosen by the `contextRules` parameter:
//   'spec'   (default, task T22): every cell reads the LTF zone. Image5 gives no timeframe, so this is a research
//            default (spec section 12 item 13), untested. An undetermined curve or trend is Wait, never an error.
//   'legacy' (before T22, backtest comparison only): the High-and-Up cell read the ITF supply and the Low-and-Down
//            cell read the ITF demand. The flowcharts (images 27, 16) say "Look to SELL in Big Picture Supply Zone"
//            for High and Uptrend and "Look to BUY in Big Picture Demand Zone" for Low and Downtrend, and "Wait for
//            Pullback to smaller timeframe" in the other cells. They do not say which timeframe "Big Picture" is, and
//            image5 gives no timeframe per cell, so the spec's default (LTF for every cell) is a research default,
//            untested.
//
// The image5 cells are from the diagram. The zone timeframe, and Wait for an unknown curve or trend, are not.

/** Actions in the table. */
const ACTION = Object.freeze({SELL: 'Sell', BUY: 'Buy', WAIT: 'Wait'});
const {SELL, BUY, WAIT} = ACTION;

/**
 * Image5, row by row. Curve keys are the engine's (HIGH, EQUAL, LOW); trend keys are DOWN, SIDEWAYS, UP.
 * Within a curve the order is Supply Down, Supply Sideways, Supply Up, Demand Down, Demand Sideways, Demand Up.
 */
const DECISION_TABLE = Object.freeze([
    // High in the Curve
    {curve: 'HIGH', zone: 'supply', trend: 'DOWN', action: SELL},
    {curve: 'HIGH', zone: 'supply', trend: 'SIDEWAYS', action: SELL},
    {curve: 'HIGH', zone: 'supply', trend: 'UP', action: SELL},
    {curve: 'HIGH', zone: 'demand', trend: 'DOWN', action: WAIT},
    {curve: 'HIGH', zone: 'demand', trend: 'SIDEWAYS', action: WAIT},
    {curve: 'HIGH', zone: 'demand', trend: 'UP', action: WAIT},
    // Equilibrium
    {curve: 'EQUAL', zone: 'supply', trend: 'DOWN', action: SELL},
    {curve: 'EQUAL', zone: 'supply', trend: 'SIDEWAYS', action: SELL},
    {curve: 'EQUAL', zone: 'supply', trend: 'UP', action: WAIT},
    {curve: 'EQUAL', zone: 'demand', trend: 'DOWN', action: WAIT},
    {curve: 'EQUAL', zone: 'demand', trend: 'SIDEWAYS', action: BUY},
    {curve: 'EQUAL', zone: 'demand', trend: 'UP', action: BUY},
    // Low in the Curve
    {curve: 'LOW', zone: 'supply', trend: 'DOWN', action: WAIT},
    {curve: 'LOW', zone: 'supply', trend: 'SIDEWAYS', action: WAIT},
    {curve: 'LOW', zone: 'supply', trend: 'UP', action: WAIT},
    {curve: 'LOW', zone: 'demand', trend: 'DOWN', action: BUY},
    {curve: 'LOW', zone: 'demand', trend: 'SIDEWAYS', action: BUY},
    {curve: 'LOW', zone: 'demand', trend: 'UP', action: BUY}
].map((cell) => Object.freeze(cell)));

/** The timeframe whose zone every cell reads under the spec rules (spec section 12 item 13). */
const ZONE_TIMEFRAME = 'LTF';

const NO_TRADE = Object.freeze([]);

/** Table trend for an engine trend key: the strong variants are not in the diagram and read as plain up or down. */
const TREND_COLUMN = Object.freeze({
    UP: 'UP', STRONGUP: 'UP', SIDEWAYS: 'SIDEWAYS', DOWN: 'DOWN', STRONGDOWN: 'DOWN'
});

/**
 * Zones to trade for a curve and trend under the spec rules, built from DECISION_TABLE: the cells that say Buy
 * or Sell, demand before supply, on the LTF.
 * @private
 */
function buildSpecMatrix() {
    const matrix = {};
    for (const curveKey of ['HIGH', 'EQUAL', 'LOW']) {
        matrix[curveKey] = {};
        for (const trendKey of ['UP', 'SIDEWAYS', 'DOWN']) {
            const cells = [];
            for (const zone of ['demand', 'supply']) {
                const cell = DECISION_TABLE.find((c) => c.curve === curveKey && c.zone === zone &&
                    c.trend === trendKey);
                if (cell.action !== WAIT) {
                    cells.push(Object.freeze({zone: zone, timeframe: ZONE_TIMEFRAME}));
                }
            }
            matrix[curveKey][trendKey] = Object.freeze(cells);
        }
        Object.freeze(matrix[curveKey]);
    }
    return Object.freeze(matrix);
}

/** Spec rules: curve -> trend -> zones to trade. */
const TRADE_MATRIX = buildSpecMatrix();

const SUPPLY_ITF = Object.freeze({zone: 'supply', timeframe: 'ITF'});
const SUPPLY_LTF = Object.freeze({zone: 'supply', timeframe: 'LTF'});
const DEMAND_ITF = Object.freeze({zone: 'demand', timeframe: 'ITF'});
const DEMAND_LTF = Object.freeze({zone: 'demand', timeframe: 'LTF'});

/**
 * Before T22 (backtest comparison only). The High-and-Up cell uses the ITF supply and the Low-and-Down cell uses
 * the ITF demand.
 */
const TRADE_MATRIX_LEGACY = Object.freeze({
    HIGH: Object.freeze({
        UP: Object.freeze([SUPPLY_ITF]),
        STRONGUP: Object.freeze([SUPPLY_ITF]),
        SIDEWAYS: Object.freeze([SUPPLY_LTF]),
        DOWN: Object.freeze([SUPPLY_LTF]),
        STRONGDOWN: Object.freeze([SUPPLY_LTF])
    }),
    EQUAL: Object.freeze({
        UP: Object.freeze([DEMAND_LTF]),
        STRONGUP: Object.freeze([DEMAND_LTF]),
        SIDEWAYS: Object.freeze([DEMAND_LTF, SUPPLY_LTF]),
        DOWN: Object.freeze([SUPPLY_LTF]),
        STRONGDOWN: Object.freeze([SUPPLY_LTF])
    }),
    LOW: Object.freeze({
        UP: Object.freeze([DEMAND_LTF]),
        STRONGUP: Object.freeze([DEMAND_LTF]),
        SIDEWAYS: Object.freeze([DEMAND_LTF]),
        DOWN: Object.freeze([DEMAND_ITF]),
        STRONGDOWN: Object.freeze([DEMAND_ITF])
    })
});

function own(object, key) {
    return object !== null && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key);
}

/**
 * The zones to trade for a curve placement and a trend, under the spec rules.
 * @param {string} curveKey - 'HIGH', 'EQUAL' or 'LOW'; anything else (Unknown included) is Wait
 * @param {string} trendKey - 'UP', 'STRONGUP', 'SIDEWAYS', 'DOWN' or 'STRONGDOWN'; anything else (Unknown
 *        included) is Wait
 * @returns {ReadonlyArray<{zone: string, timeframe: string}>} empty for Wait. Never throws.
 */
function lookup(curveKey, trendKey) {
    return lookupIn(TRADE_MATRIX, curveKey, TREND_COLUMN[trendKey]);
}

/**
 * The zones to trade under the pre-T22 table (backtest comparison only).
 * @param {string} curveKey
 * @param {string} trendKey
 * @returns {ReadonlyArray<{zone: string, timeframe: string}>}
 */
function lookupLegacy(curveKey, trendKey) {
    return lookupIn(TRADE_MATRIX_LEGACY, curveKey, trendKey);
}

function lookupIn(table, curveKey, trendKey) {
    if (typeof curveKey !== 'string' || typeof trendKey !== 'string' || !own(table, curveKey) ||
        !own(table[curveKey], trendKey)) {
        return NO_TRADE;
    }
    return table[curveKey][trendKey];
}

/**
 * The zones to trade, by the `contextRules` parameter.
 * @param {string} curveKey
 * @param {string} trendKey
 * @param {string} [contextRules] - 'spec' (default) or 'legacy'
 * @returns {ReadonlyArray<{zone: string, timeframe: string}>}
 */
function lookupFor(curveKey, trendKey, contextRules = 'spec') {
    return contextRules === 'legacy' ? lookupLegacy(curveKey, trendKey) : lookup(curveKey, trendKey);
}

module.exports = {
    ACTION,
    DECISION_TABLE,
    ZONE_TIMEFRAME,
    TRADE_MATRIX,
    TRADE_MATRIX_LEGACY,
    lookup,
    lookupLegacy,
    lookupFor
};
