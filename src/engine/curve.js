/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Curve (HTF): where the price sits between the nearest fresh supply above it and the nearest fresh demand below
// it, plus the HTF reward and risk. Pure functions.
//
// Two rule sets, chosen by the `contextRules` parameter:
//   'spec'   (default, task T22; spec section 6, image14): the nearest FRESH supply and demand, the range between
//            their proximal lines split into thirds. Price at or above the supply proximal line is High; at or
//            below the demand proximal line is Low; exactly on a third line is Equilibrium. With no fresh supply
//            or no fresh demand the curve is Unknown, and the decision table maps Unknown to Wait.
//   'legacy' (before T22, backtest comparison only): the latest zones (fresh, else any), and price outside the
//            range or a missing zone is Equal. Kept as the functions placeOnCurveLegacy and pickZonesLegacy.
//
// Which parts come from a diagram and which are research defaults (untested):
//   image14: nearest fresh supply and demand; proximal lines; three equal sections.
//   research default: a zone is supply when price left it downward and demand when price left it upward (read from
//   the first exciting bar after its base), because the engine types zones by their position to price and a zone
//   price gapped past would flip; price above the supply proximal is High and below the demand proximal is Low
//   (reasoned from image14); price exactly on a third line is Equilibrium; price exactly on a proximal line is
//   High (supply) or Low (demand); price inside a zone is that zone's side; no fresh zone on a side is
//   Unknown; a range that is not positive (the zones overlap) is Unknown.

const zones = require('./zones');
const candles = require('./candles');
const {DEFAULT_PARAMS} = require('./params');

/** Curve placement keys, as in `TradingLogic.curvePlacements`. UNKNOWN keeps its historical spelling. */
const CURVE = Object.freeze({HIGH: 'HIGH', EQUAL: 'EQUAL', LOW: 'LOW', UNKNOWN: 'UNKOWN'});

/**
 * Proximal line of a supply zone: its lowest body edge (the line nearest price from below).
 * @param {Array<Object>} zone
 * @returns {number}
 */
function supplyProximal(zone) {
    return candles.getMinBaseBody(zone);
}

/**
 * Proximal line of a demand zone: its highest body edge (the line nearest price from above).
 * @param {Array<Object>} zone
 * @returns {number}
 */
function demandProximal(zone) {
    return candles.getMaxBaseBody(zone);
}

/**
 * Which way price left the zone: the first exciting bar after the zone's last base bar, 'up' when it closed above
 * its open, 'down' when below, or null when there is no such bar (the base is still forming).
 * @param {Array<Object>} zone
 * @param {Array<Object>|function(number, function(Object): boolean): ?Object} bars - bars of the zone's timeframe,
 *        any order; or a reader that gives the bar of least time after the time given that the test accepts, or null
 *        (issue #514: TradingLogic searches its sorted bar series instead of copying every bar)
 * @param {number} [fraction] - exciting body fraction
 * @returns {string|null}
 */
function legOutDirection(zone, bars, fraction = DEFAULT_PARAMS.excitingBodyFraction) {
    let lastTime = zone[zone.length - 1].time;
    let first = null;
    if (typeof bars === 'function') {
        first = bars(lastTime, (bar) => candles.isExcitingBar(bar, fraction));
    } else {
        for (const bar of bars || []) {
            if (bar.time > lastTime && (first === null || bar.time < first.time) &&
                candles.isExcitingBar(bar, fraction)) {
                first = bar;
            }
        }
    }
    if (first === null || first.close === first.open) {
        return null;
    }
    return first.close > first.open ? 'up' : 'down';
}

/**
 * Fresh zones as supply or demand for the curve. A zone is demand when price left it upward and supply when price
 * left it downward (research default: the engine types zones by their position to price until a later task fixes
 * the type at detection, and a zone that price gapped past would flip). A zone with no leg-out yet keeps the type
 * the engine gave it.
 * @private
 */
function typedFreshZones(zoneMaps, bars, fraction) {
    let supplies = [];
    let demands = [];
    for (const [map, engineType] of [[zoneMaps.freshsupply, 'supply'], [zoneMaps.freshdemand, 'demand']]) {
        if (!map) {
            continue;
        }
        for (const zone of map.values()) {
            let direction = legOutDirection(zone, bars, fraction);
            let type = direction === null ? engineType : (direction === 'up' ? 'demand' : 'supply');
            (type === 'supply' ? supplies : demands).push(zone);
        }
    }
    return {supplies, demands};
}

/**
 * Nearest zone by [tier, distance]; ties go to the newer zone.
 * @private
 */
function nearest(list, rank) {
    let best = false;
    let bestRank = null;
    let bestTime = -Infinity;
    for (const zone of list) {
        let r = rank(zone);
        let time = candles.getZoneTimeStampMilli(zone);
        if (bestRank === null || r[0] < bestRank[0] || (r[0] === bestRank[0] && (r[1] < bestRank[1] ||
            (r[1] === bestRank[1] && time > bestTime)))) {
            best = zone;
            bestRank = r;
            bestTime = time;
        }
    }
    return best;
}

/**
 * The nearest supply zone to price. Supply at or above price (or holding the price) comes first, nearest proximal
 * (lower) line first; only when there is none, a supply that price has moved above (it stayed fresh because price
 * gapped past it), the nearest first.
 * @param {Array<Array<Object>>} supplies - fresh supply zones
 * @param {number} price
 * @returns {Array<Object>|false}
 */
function nearestSupply(supplies, price) {
    return nearest(supplies, (zone) => candles.getMaxBaseBody(zone) >= price ?
        [0, Math.max(0, supplyProximal(zone) - price)] : [1, price - candles.getMaxBaseBody(zone)]);
}

/**
 * The nearest demand zone to price. Demand at or below price (or holding the price) comes first, nearest proximal
 * (upper) line first; only when there is none, a demand that price has moved below, the nearest first.
 * @param {Array<Array<Object>>} demands - fresh demand zones
 * @param {number} price
 * @returns {Array<Object>|false}
 */
function nearestDemand(demands, price) {
    return nearest(demands, (zone) => candles.getMinBaseBody(zone) <= price ?
        [0, Math.max(0, price - demandProximal(zone))] : [1, candles.getMinBaseBody(zone) - price]);
}

/**
 * The nearest fresh supply and demand for the curve, from the engine's HTF zone maps.
 * @param {{freshsupply: Map, freshdemand: Map}} zoneMaps
 * @param {number} price
 * @param {Array<Object>} [bars] - HTF bars, to read each zone's leg-out; without them the engine's types stand
 * @param {number} [fraction] - exciting body fraction
 * @returns {{supply: (Array<Object>|false), demand: (Array<Object>|false)}}
 */
function nearestFreshZones(zoneMaps, price, bars, fraction) {
    let typed = typedFreshZones(zoneMaps, bars, fraction);
    return {supply: nearestSupply(typed.supplies, price), demand: nearestDemand(typed.demands, price)};
}

/** HTF risk: the body height of whichever zone is older. @private */
function olderZoneHeight(supply, demand) {
    let zone = candles.getZoneTimeStampMilli(supply) < candles.getZoneTimeStampMilli(demand) ? supply : demand;
    return candles.getMaxBaseBody(zone) - candles.getMinBaseBody(zone);
}

/**
 * Place the price on the curve with the spec rules.
 * @param {Array<Object>|false} supply - the nearest fresh supply zone, or false
 * @param {Array<Object>|false} demand - the nearest fresh demand zone, or false
 * @param {number} price
 * @param {number} [divisions] - parts the range is split into (3)
 * @returns {{placement: string, htfReward: (number|undefined), htfRisk: (number|undefined)}} `htfReward` and
 *          `htfRisk` are undefined when the curve is Unknown: the caller keeps its previous values. Never throws.
 */
function placeOnCurve(supply, demand, price, divisions = DEFAULT_PARAMS.curveDivisions) {
    const unknown = {placement: CURVE.UNKNOWN, htfReward: undefined, htfRisk: undefined};
    if (!supply || !demand || !Number.isFinite(price) || !(divisions >= 1)) {
        return unknown;
    }
    let supplyLine = supplyProximal(supply);
    let demandLine = demandProximal(demand);
    let range = supplyLine - demandLine;
    if (!Number.isFinite(range) || !(range > 0)) {
        return unknown;
    }
    let delta = range / divisions;
    let upperThird = supplyLine - delta;
    let lowerThird = demandLine + delta;

    let placement;
    if (price > upperThird) {
        placement = CURVE.HIGH;
    } else if (price < lowerThird) {
        placement = CURVE.LOW;
    } else {
        placement = CURVE.EQUAL;
    }
    return {placement: placement, htfReward: range, htfRisk: olderZoneHeight(supply, demand)};
}

/**
 * The curve from the engine's HTF zone maps, by the `contextRules` parameter.
 * @param {{supply: Map, demand: Map, freshsupply: Map, freshdemand: Map}} zoneMaps - HTF zone maps
 * @param {number} price
 * @param {Object} [params] - `contextRules`, `curveDivisions` and `excitingBodyFraction`
 * @param {Array<Object>|function} [bars] - HTF bars, used by 'spec' to read each zone's leg-out, or a reader of the
 *        first matching bar after a time (`legOutDirection`)
 * @returns {{placement: string, htfReward: (number|undefined), htfRisk: (number|undefined)}}
 */
function determine(zoneMaps, price, params = DEFAULT_PARAMS, bars) {
    if (!zoneMaps) {
        return {placement: params.contextRules === 'legacy' ? CURVE.EQUAL : CURVE.UNKNOWN,
            htfReward: undefined, htfRisk: undefined};
    }
    if (params.contextRules === 'legacy') {
        let picked = pickZonesLegacy(zoneMaps);
        return placeOnCurveLegacy(picked.supply, picked.demand, price, params.curveDivisions);
    }
    let picked = nearestFreshZones(zoneMaps, price, bars, params.excitingBodyFraction);
    return placeOnCurve(picked.supply, picked.demand, price, params.curveDivisions);
}

// ---- Legacy (before T22). Backtest comparison only. ----

/**
 * The zones the old curve used: the latest fresh zone of each type, else the latest zone of that type.
 * @param {{supply: Map, demand: Map, freshsupply: Map, freshdemand: Map}} zoneMaps
 * @returns {{supply: (Array<Object>|false), demand: (Array<Object>|false)}}
 */
function pickZonesLegacy(zoneMaps) {
    return {
        supply: zones.getLatestZone(zoneMaps.freshsupply) || zones.getLatestZone(zoneMaps.supply),
        demand: zones.getLatestZone(zoneMaps.freshdemand) || zones.getLatestZone(zoneMaps.demand)
    };
}

/**
 * The curve as it was before T22, known defects included: a missing zone, and price outside the range, give Equal.
 * @param {Array<Object>|false} supply
 * @param {Array<Object>|false} demand
 * @param {number} currentPrice
 * @param {number} [divisions]
 * @returns {{placement: string, htfReward: (number|undefined), htfRisk: (number|undefined)}}
 */
function placeOnCurveLegacy(supply, demand, currentPrice, divisions = DEFAULT_PARAMS.curveDivisions) {
    if (supply === false || demand === false) {
        return {placement: CURVE.EQUAL, htfReward: undefined, htfRisk: undefined};
    }
    let supplyProperties = zones.getZoneProperties(supply, currentPrice);
    let supplyProximalLine = supplyProperties['proximal'];
    let supplyDistal = supplyProperties['distal'];
    let demandProperties = zones.getZoneProperties(demand, currentPrice);
    let demandProximalLine = demandProperties['proximal'];
    let demandDistal = demandProperties['distal'];
    let htfReward = Math.abs(supplyProximalLine - demandProximalLine);
    let htfDelta = htfReward / divisions;
    let equHigh = supplyProximalLine - htfDelta;
    let equLow = demandProximalLine + htfDelta;

    // Risk: proximal-to-distal of whichever zone is older
    let htfRisk;
    if (candles.getZoneTimeStampMilli(supply) < candles.getZoneTimeStampMilli(demand)) {
        htfRisk = Math.abs(supplyDistal - supplyProximalLine);
    } else {
        htfRisk = Math.abs(demandDistal - demandProximalLine);
    }

    let priceArray = [
        {type: 'currentPrice', price: currentPrice},
        {type: 'supplyProx', price: supplyProximalLine},
        {type: 'equLow', price: equLow},
        {type: 'equHigh', price: equHigh},
        {type: 'demandProx', price: demandProximalLine}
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

module.exports = {
    CURVE,
    legOutDirection,
    nearestFreshZones,
    placeOnCurve,
    determine,
    pickZonesLegacy,
    placeOnCurveLegacy
};
