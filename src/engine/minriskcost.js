/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Cost-aware minimum risk (variant V13, issue #180, docs/variant-min-risk-cost.md). Off by default.
//
// A trade plan with entry price E and the stop S the bracket will place (after the stop buffer) is skipped when
//
//     risk fraction = |E - S| / E   <   N x cost fraction
//
// where N is `minRiskCostMultiple` and the cost fraction is the cost of the stop-out path, the worst case:
//
//     cost fraction = entry fee + taker fee + slippageTicks x tick / E
//     entry fee     = the maker fee for a limit entry;
//                     the taker fee + slippageTicks x tick / E for a market or stop-market entry
//
// The fee and slippage figures are plain parameters (`minRiskMakerFee`, `minRiskTakerFee`, `minRiskSlippageTicks`)
// that the backtest run command takes from the same resolved cost settings the simulated broker uses. With the
// setting on and any of them missing, the engine refuses to start. The filter only blocks an entry when a trade is
// queued: it never changes a price, a size, a stop or a target, and never cancels a resting order.

/** Entry kinds the cost of the entry depends on. */
const ENTRY_KINDS = Object.freeze(['limit', 'market', 'stop_market']);
// The entry kind of each order type that is not a limit, by the connector's order-type key
const TAKER_ENTRY_KINDS = Object.freeze({buymarket: 'market', sellmarket: 'market', buystopmarket: 'stop_market',
    sellstopmarket: 'stop_market'});
// A risk fraction this close to N x cost counts as equal, so the exact boundary passes despite float rounding.
// 1e-12 of the price is far below one tick at any price the engine trades.
const EPS = 1e-12;

/** True when the filter is on: `minRiskCostMultiple` is set (not null or missing). */
function isOn(p) {
    // `!= null` is false for both null and a missing key
    return p.minRiskCostMultiple != null;
}

const isFee = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x < 1;

/**
 * Throws unless the setting may run: off, or N a finite number above 0 with every cost figure given (fees as
 * fractions in [0, 1), slippage as a finite number of ticks of 0 or more).
 * @param {Object} p - engine parameters
 */
function assertMinRiskCost(p) {
    if (!isOn(p)) {
        return;
    }
    const n = p.minRiskCostMultiple;
    if (!(typeof n === 'number' && Number.isFinite(n) && n > 0)) {
        throw new Error(`minRiskCostMultiple must be null (off) or a number above 0; got ${JSON.stringify(n)}`);
    }
    const s = p.minRiskSlippageTicks;
    if (!isFee(p.minRiskMakerFee) || !isFee(p.minRiskTakerFee) ||
        !(typeof s === 'number' && Number.isFinite(s) && s >= 0)) {
        throw new Error('minRiskCostMultiple is on but the cost figures are missing or invalid (minRiskMakerFee, ' +
            'minRiskTakerFee as fractions in [0, 1), minRiskSlippageTicks of 0 or more): refused to start');
    }
}

/**
 * The cost of the stop-out path as a fraction of the entry price.
 * @param {Object} c
 * @param {string} c.entryKind - 'limit', 'market' or 'stop_market'
 * @param {number} c.entry - planned entry price, above 0
 * @param {number} c.tickSize - tick size of the order instrument
 * @param {number} c.makerFee
 * @param {number} c.takerFee
 * @param {number} c.slippageTicks
 * @returns {number}
 */
function costFraction({entryKind, entry, tickSize, makerFee, takerFee, slippageTicks}) {
    if (!ENTRY_KINDS.includes(entryKind)) {
        throw new Error(`entryKind must be one of ${ENTRY_KINDS.join(', ')}; got ${entryKind}`);
    }
    const slip = slippageTicks * tickSize / entry;
    const entryCost = entryKind === 'limit' ? makerFee : takerFee + slip;
    return entryCost + takerFee + slip;
}

/**
 * Apply the rule to one trade plan.
 * @param {Object} plan
 * @param {number} plan.entry - planned entry price
 * @param {number} plan.stop - the stop the bracket will place
 * @param {string} plan.entryKind - 'limit', 'market' or 'stop_market'
 * @param {number} plan.tickSize
 * @param {Object} p - engine parameters with the filter on (assertMinRiskCost passed)
 * @returns {{blocked: (string|null), minRiskCost: {multiple: number, entryKind: string, riskFraction: number,
 *          costFraction: number, requiredFraction: number}}}
 */
function check({entry, stop, entryKind, tickSize}, p) {
    if (!(entry > 0) || !Number.isFinite(stop) || !(tickSize > 0)) {
        throw new Error('minRiskCost.check needs an entry above 0, a finite stop and a tick size above 0');
    }
    const risk = Math.abs(entry - stop) / entry;
    const cost = costFraction({entryKind: entryKind, entry: entry, tickSize: tickSize, makerFee: p.minRiskMakerFee,
        takerFee: p.minRiskTakerFee, slippageTicks: p.minRiskSlippageTicks});
    const required = p.minRiskCostMultiple * cost;
    const blocked = risk < required - EPS ? `Risk ${(risk * 100).toFixed(4)}% of price is under ` +
        `${p.minRiskCostMultiple} x the round-trip cost ${(cost * 100).toFixed(4)}% (needs ` +
        `${(required * 100).toFixed(4)}%)` : null;
    return {blocked: blocked, minRiskCost: {multiple: p.minRiskCostMultiple, entryKind: entryKind,
        riskFraction: risk, costFraction: cost, requiredFraction: required}};
}

/**
 * The entry kind of a bracket's entry order: 'market' or 'stop_market' when its order type is one of those in
 * `orderTypes`, else 'limit'.
 * @param {Object} bracketOrder
 * @param {Object} orderTypes - the connector's order types (buylimit, buymarket, buystopmarket, ...), required
 * @returns {string}
 */
function entryKindOf(bracketOrder, orderTypes) {
    const type = bracketOrder.entry.orderType;
    // Every connector defines all four keys, so a missing entry type matches none of them and is a limit
    const key = Object.keys(TAKER_ENTRY_KINDS).find((k) => orderTypes[k] === type);
    return key === undefined ? 'limit' : TAKER_ENTRY_KINDS[key];
}

/**
 * The filter on a bracket that passed every rule: null when off, else check() on the bracket's entry and stop.
 * TradingLogic.entryFilter and StrategyEngine.entryFilter both call this, so the two paths cannot differ.
 * @param {Object} bracketOrder
 * @param {Object} orderTypes
 * @param {number} tickSize
 * @param {Object} p
 * @returns {Object|null}
 */
function filterBracket(bracketOrder, orderTypes, tickSize, p) {
    if (!isOn(p)) {
        return null;
    }
    assertMinRiskCost(p);
    return check({entry: bracketOrder.entry.price, stop: bracketOrder.stop.price,
        entryKind: entryKindOf(bracketOrder, orderTypes), tickSize: tickSize}, p);
}

/**
 * The engine parameters the run command adds when the setting is on: N and the cost figures the simulated broker
 * will charge. `costs` is the run's resolved broker settings (`resolveCosts(config).broker`); `spec` the
 * instrument's own commissions; `defaults` the broker's fallback fees for an instrument that carries none. Called
 * only when the setting is on (scripts/backtest/run.js writes nothing when it is off).
 * @returns {Object}
 */
function runParams(multiple, costs, spec, defaults) {
    // The broker's order: an explicit fee setting, else the instrument's own commission, else its default
    const pick = (key) => {
        if (costs[key] !== null && costs[key] !== undefined) {
            return costs[key];
        }
        return spec && spec[key] !== undefined ? spec[key] : defaults[key];
    };
    return {
        minRiskCostMultiple: multiple,
        minRiskMakerFee: pick('makerFee'),
        minRiskTakerFee: pick('takerFee'),
        minRiskSlippageTicks: costs.slippageTicks,
    };
}

module.exports = {ENTRY_KINDS, isOn, assertMinRiskCost, costFraction, check, entryKindOf, filterBracket, runParams};
