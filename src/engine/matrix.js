/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The trade decision table: for each curve placement and trend, which zones to trade, in order.
// Data, not branching. It gives the same answers the branching code in `determineTrades` gave before task T17,
// including where that differs from the spec: the spec trades the LTF zone in every cell, but the High-and-Up
// cell uses the ITF supply and the Low-and-Down cell uses the ITF demand (fixed by T22).
//
// A cell is a list of `{zone, timeframe}`: `zone` is 'supply' or 'demand', `timeframe` is 'ITF' or 'LTF'. The
// engine takes the latest zone of that type on that timeframe. An empty list means no trade.

const SUPPLY_ITF = Object.freeze({zone: 'supply', timeframe: 'ITF'});
const SUPPLY_LTF = Object.freeze({zone: 'supply', timeframe: 'LTF'});
const DEMAND_ITF = Object.freeze({zone: 'demand', timeframe: 'ITF'});
const DEMAND_LTF = Object.freeze({zone: 'demand', timeframe: 'LTF'});

const TRADE_MATRIX = Object.freeze({
    // High on the curve: sell in big-picture supply, or wait for a pullback to smaller-timeframe supply
    HIGH: Object.freeze({
        UP: Object.freeze([SUPPLY_ITF]),
        STRONGUP: Object.freeze([SUPPLY_ITF]),
        SIDEWAYS: Object.freeze([SUPPLY_LTF]),
        DOWN: Object.freeze([SUPPLY_LTF]),
        STRONGDOWN: Object.freeze([SUPPLY_LTF])
    }),
    // Equilibrium: wait for a pullback to smaller-timeframe demand to buy or supply to sell
    EQUAL: Object.freeze({
        UP: Object.freeze([DEMAND_LTF]),
        STRONGUP: Object.freeze([DEMAND_LTF]),
        SIDEWAYS: Object.freeze([DEMAND_LTF, SUPPLY_LTF]),
        DOWN: Object.freeze([SUPPLY_LTF]),
        STRONGDOWN: Object.freeze([SUPPLY_LTF])
    }),
    // Low on the curve: buy in big-picture demand, or wait for a pullback to smaller-timeframe demand
    LOW: Object.freeze({
        UP: Object.freeze([DEMAND_LTF]),
        STRONGUP: Object.freeze([DEMAND_LTF]),
        SIDEWAYS: Object.freeze([DEMAND_LTF]),
        DOWN: Object.freeze([DEMAND_ITF]),
        STRONGDOWN: Object.freeze([DEMAND_ITF])
    })
});

const NO_TRADE = Object.freeze([]);

/**
 * The zones to trade for a curve placement and a trend.
 * @param {string} curveKey - 'HIGH', 'EQUAL' or 'LOW' (anything else trades nothing)
 * @param {string} trendKey - 'UP', 'STRONGUP', 'SIDEWAYS', 'DOWN' or 'STRONGDOWN' (anything else trades nothing)
 * @returns {ReadonlyArray<{zone: string, timeframe: string}>}
 */
function lookup(curveKey, trendKey) {
    let row = Object.prototype.hasOwnProperty.call(TRADE_MATRIX, curveKey) ? TRADE_MATRIX[curveKey] : null;
    if (!row || !Object.prototype.hasOwnProperty.call(row, trendKey)) {
        return NO_TRADE;
    }
    return row[trendKey];
}

module.exports = {TRADE_MATRIX, lookup};
