/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Curve (HTF): where the price sits between the HTF supply and demand zones, plus the HTF reward and risk.
// Pure function. Moved from `src/tradinglogic.js` (task T17) with the same results, known defects included:
// the latest zones are used rather than the nearest, and price outside the range is Equal (fixed by T22).

const zones = require('./zones');
const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');

/** Curve placement keys, as in `TradingLogic.curvePlacements`. */
const CURVE = Object.freeze({HIGH: 'HIGH', EQUAL: 'EQUAL', LOW: 'LOW', UNKNOWN: 'UNKOWN'});

/**
 * Place the price on the curve.
 * @param {Array<Object>|false} supply - the HTF supply zone the curve uses (fresh, else latest), or false
 * @param {Array<Object>|false} demand - the HTF demand zone the curve uses (fresh, else latest), or false
 * @param {number} currentPrice
 * @param {number} [divisions] - parts the supply-to-demand range is split into
 * @returns {{placement: string, htfReward: (number|undefined), htfRisk: (number|undefined)}} `htfReward` and
 *          `htfRisk` are undefined when a zone is missing: the caller keeps its previous values.
 */
function placeOnCurve(supply, demand, currentPrice, divisions = DEFAULT_PARAMS.curveDivisions) {
    if (supply === false || demand === false) {
        return {placement: CURVE.EQUAL, htfReward: undefined, htfRisk: undefined};
    }
    let supplyProperties = zones.getZoneProperties(supply, currentPrice);
    let supplyProximal = supplyProperties['proximal'];
    let supplyDistal = supplyProperties['distal'];
    let demandProperties = zones.getZoneProperties(demand, currentPrice);
    let demandProximal = demandProperties['proximal'];
    let demandDistal = demandProperties['distal'];
    let htfReward = Math.abs(supplyProximal - demandProximal);
    let htfDelta = htfReward / divisions;
    let equHigh = supplyProximal - htfDelta;
    let equLow = demandProximal + htfDelta;

    // Risk: proximal-to-distal of whichever zone is older
    let htfRisk;
    if (candles.getZoneTimeStampMilli(supply) < candles.getZoneTimeStampMilli(demand)) {
        htfRisk = Math.abs(supplyDistal - supplyProximal);
    } else {
        htfRisk = Math.abs(demandDistal - demandProximal);
    }

    let priceArray = [
        {type: 'currentPrice', price: currentPrice},
        {type: 'supplyProx', price: supplyProximal},
        {type: 'equLow', price: equLow},
        {type: 'equHigh', price: equHigh},
        {type: 'demandProx', price: demandProximal}
    ];
    let priceArraySorted = priceArray.sort((a, b) => (a.price < b.price) ? 1 : -1);
    let curvePlacementIndex = priceArraySorted.findIndex(item => item.type == "currentPrice");

    let placement;
    switch (curvePlacementIndex) {
        case 1:
            placement = CURVE.HIGH;
            break;
        default:
        // Equilibrium is the default if we cant determine a curve
        case 2:
            placement = CURVE.EQUAL;
            break;
        case 3:
            placement = CURVE.LOW;
            break;
    }
    return {placement: placement, htfReward: htfReward, htfRisk: htfRisk};
}

module.exports = {CURVE, placeOnCurve};
