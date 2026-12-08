/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Zone choice under `scoreMode: 'ota'` (T28d, docs/plans/ota-core-alignment.md section 3). Every other mode takes the
// newest zone of a cell (`zones.getLatestZone`). Under `ota` the zone is the one nearest price and, when same-type
// zones stack or overlap, the outermost zone of the stack: the order rests at its proximal line and the stop goes
// beyond its distal line, so the stop never sits between two stacked zones.
//
// Pure: it reads the zone map, the price and the parameters, and nothing else.

const zones = require('./zones');

// Parameter P7 (rule 3.3): a farther zone stacks when its proximal line is within this fraction of the stack's
// current outer zone's height of that zone's distal line. Research default, untested. Not in DEFAULT_PARAMS: a new
// default there would change every recorded parameter hash. A run overrides it as `otaStackGapFraction`.
const DEFAULT_STACK_GAP_FRACTION = 0.5;

/** The stack gap fraction of a run (P7): its override, else the default; throws on a negative or unusable value. */
function stackGapFraction(p) {
    const value = p.otaStackGapFraction !== undefined ? p.otaStackGapFraction : DEFAULT_STACK_GAP_FRACTION;
    if (!(Number.isFinite(value) && value >= 0)) {
        throw new Error(`otaStackGapFraction must be 0 or more; got ${value}`);
    }
    return value;
}

// A gap this close to the limit counts as inside it (float noise in a price difference)
const EPS = 1e-9;

/** True when the zone choice of `ota` applies (`scoreMode: 'ota'`). */
function isOn(p) {
    return !!p && p.scoreMode === 'ota';
}

/**
 * The zones of a map that can be entered now (rule 3.1): the proximal line is below price for a buy (demand), above
 * price for a sell (supply). A zone whose proximal line is at or through price is not a candidate. Nearest first; a
 * tie goes to the newer zone (rule 3.2).
 * @param {Map<number, Array<Object>>} zoneMap - the zones of one type of one timeframe
 * @param {boolean} buy - true for demand zones
 * @param {number} price
 * @returns {Array<{zone: Array<Object>, proximal: number, distal: number, time: number, distance: number}>}
 */
function candidates(zoneMap, buy, price) {
    const found = [];
    for (const zone of zoneMap.values()) {
        const props = zones.getZoneProperties(zone, price);
        const distance = buy ? price - props.proximal : props.proximal - price;
        if (!(buy ? props.isDemand : props.isSupply) || !(distance > 0)) {
            continue;
        }
        found.push({zone: zone, proximal: props.proximal, distal: props.distal, time: zone[0].time,
            distance: distance});
    }
    return found.sort((a, b) => (a.distance - b.distance) || (b.time - a.time));
}

/**
 * How far past the outer zone's distal line (away from price) the proximal line of a farther zone lies. 0 or less
 * is an overlap (rule 3.3).
 * @private
 */
function gapBetween(buy, outer, farther) {
    return buy ? outer.distal - farther.proximal : farther.proximal - outer.distal;
}

/**
 * The stack of the nearest candidate (rule 3.3): a farther zone of the same type joins when it overlaps the stack's
 * outer zone or its proximal line is within `otaStackGapFraction` x the outer zone's height of that zone's distal line.
 * Repeats outward until no zone joins. The outer zone is the member whose distal line is farthest from price.
 * @param {Array<Object>} found - candidates, nearest first
 * @param {boolean} buy
 * @param {Object} p - parameters
 * @returns {{outer: Object, stack: Array<Object>}}
 */
function buildStack(found, buy, p) {
    let outer = found[0];
    const stack = [outer];
    const rest = found.slice(1);
    let joined = true;
    while (joined) {
        joined = false;
        const maxGap = stackGapFraction(p) * Math.abs(outer.proximal - outer.distal);
        for (let i = 0; i < rest.length; i++) {
            if (gapBetween(buy, outer, rest[i]) <= maxGap + EPS) {
                const member = rest.splice(i, 1)[0];
                stack.push(member);
                // The farthest distal line sets the stop (rule 3.4)
                if (buy ? member.distal < outer.distal : member.distal > outer.distal) {
                    outer = member;
                }
                joined = true;
                break;
            }
        }
    }
    return {outer: outer, stack: stack};
}

/**
 * The zone to trade for a cell under `ota` (rules 3.1 to 3.6) and the zones of its stack, nearest first. The zone is
 * the outermost zone of the stack around the zone nearest price; the entry, the stop and the odds enhancers all read
 * it (rules 3.4 and 3.5).
 * @param {Map<number, Array<Object>>} zoneMap - the zones of one type ('supply' or 'demand') of one timeframe
 * @param {'supply'|'demand'} type
 * @param {number} price - current price of the cell's timeframe
 * @param {Object} p - parameters (`otaStackGapFraction`)
 * @returns {{zone: (Array<Object>|false), stack: Array<Array<Object>>}} zone is false when there is no candidate
 *          (no trade for the cell, rule 3.6)
 */
function chooseStack(zoneMap, type, price, p) {
    if (!zoneMap || zoneMap.size === 0 || !(price > 0)) {
        return {zone: false, stack: []};
    }
    const found = candidates(zoneMap, type === 'demand', price);
    if (found.length === 0) {
        return {zone: false, stack: []};
    }
    const built = buildStack(found, type === 'demand', p);
    return {zone: built.outer.zone, stack: built.stack.map((c) => c.zone)};
}

/**
 * The zone to trade for a cell under `ota`, or false when there is none.
 * @param {Map<number, Array<Object>>} zoneMap
 * @param {'supply'|'demand'} type
 * @param {number} price
 * @param {Object} p
 * @returns {Array<Object>|false}
 */
function chooseZone(zoneMap, type, price, p) {
    return chooseStack(zoneMap, type, price, p).zone;
}

/**
 * The zone of a cell for the mode in force: `ota` chooses by rules 3.1 to 3.6, every other mode takes the newest zone
 * (`zones.getLatestZone`, unchanged).
 * @param {Map<number, Array<Object>>} zoneMap
 * @param {'supply'|'demand'} type
 * @param {number} price
 * @param {Object} p
 * @returns {Array<Object>|false}
 */
function zoneForCell(zoneMap, type, price, p) {
    return isOn(p) ? chooseZone(zoneMap, type, price, p) : zones.getLatestZone(zoneMap);
}

module.exports = {DEFAULT_STACK_GAP_FRACTION, stackGapFraction, isOn, candidates, chooseZone, chooseStack, zoneForCell};
