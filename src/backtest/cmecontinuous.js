/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * CME continuous series for ES, NQ and GC, fills on the held contract, and roll costs (issue #424 part 424b). It joins
 * the pieces already merged: the roll schedule of cmerolls.js, the generic back-adjuster of backadjust.js (reused, not
 * rewritten) and the contract facts and fees of cmecontracts.js. Pure code: no data is read here and no network.
 * See docs/cme-continuous.md.
 *
 *   - Zones are detected on the ADJUSTED series (`open`..`close`). An adjusted price is a difference-shifted level
 *     that can be off the tick grid; it is never rounded to the grid or compared with it (the rule of #432).
 *   - Fills and costs use the RAW prices of the contract held at that bar (`rawOpen`..`rawClose`, `contract`).
 *   - A roll is two fills on raw prices, close old and open new, each with a fee and slippage (`rollFills`).
 *   - Nothing at or after 2025-12-01 00:00 UTC is accepted (the futures holdout), except inside the holdout
 *     command's one open read (futuresguard.js `withFuturesHoldoutRead`, issue #441), up to the end of its range.
 */
'use strict';

const {backAdjust} = require('./backadjust');
const {sessionBounds} = require('./cmesessions');
const {FUTURES_BOUNDARY_MS, activeFuturesGrant} = require('./futuresguard');
const {PRODUCTS, parseSymbol, assertFacts, checkFacts, perSideFee, FEES} = require('./cmecontracts');
const {PUBLISHED_AT_CT, finalSettlements, settlementRolls} = require('./cmesettleref');

/** First instant of the futures holdout (2025-12-01 00:00 UTC), the boundary of futuresguard.js. */
const FUTURES_HOLDOUT_MS = FUTURES_BOUNDARY_MS;
/**
 * The reference minute of a roll is the last minute both contracts have a bar before the new session opens. Across a
 * weekend that is about 49 hours back and across a holiday weekend about 73, so backadjust's 60-minute default is far
 * too short for CME. 7200 minutes is 5 days. The reference is always before the roll, never after.
 */
const CME_MAX_LOOKBACK_BARS = 7200;

/** Unit the definition record must carry for `pointValue` to mean dollars per point (real definitions, #435). */
const UNIT_OF_MEASURE = Object.freeze({ES: 'IPNT', NQ: 'IPNT', GC: 'TRYOZ'});

class ContinuousError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ContinuousError';
        this.code = code;
    }
}

const DECIMAL = /^\d+(\.\d+)?$/;

function decimal(def, key) {
    const v = def[key];
    const n = typeof v === 'string' && DECIMAL.test(v) ? Number(v) : v;
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
        throw new ContinuousError('BAD_DEFINITION',
            `definition ${def.symbol}: ${key} must be a positive decimal, got ${JSON.stringify(v)}`);
    }
    return n;
}

/**
 * Map one row of #423's `definitions.csv` (as `futuresdata.loadDefinitions` returns it: `symbol`, `tickSize`,
 * `pointValue`, `unitOfMeasure`, `currency`; numbers as exact decimal strings) onto the contract shape of
 * cmecontracts.js (`{symbol, tickSize, tickValue}`). `pointValue` is Databento's `unit_of_measure_qty`: dollars per
 * index point for ES and NQ, troy ounces for GC (so dollars per 1.00 of price). The mapping is only right when
 * `unitOfMeasure` says so, so a row with any other unit, an empty one, or a currency other than USD refuses. The
 * result also passes `assertFacts`: a tick or point value that disagrees with the specification refuses.
 * @returns {{symbol: string, tickSize: number, tickValue: number}}
 * @throws {ContinuousError} BAD_DEFINITION, UNIT_REFUSED, CURRENCY_REFUSED (or FactsError from assertFacts)
 */
function definitionToContract(def) {
    if (!def || typeof def !== 'object') throw new ContinuousError('BAD_DEFINITION', 'definition must be an object');
    const {root} = parseSymbol(def.symbol);
    if (def.unitOfMeasure !== UNIT_OF_MEASURE[root]) {
        throw new ContinuousError('UNIT_REFUSED', `definition ${def.symbol}: unit_of_measure ` +
            `${JSON.stringify(def.unitOfMeasure)} does not support reading point_value as dollars per point; ` +
            `${root} needs ${UNIT_OF_MEASURE[root]}`);
    }
    if (def.currency !== 'USD') {
        throw new ContinuousError('CURRENCY_REFUSED', `definition ${def.symbol}: currency must be USD, ` +
            `got ${JSON.stringify(def.currency)}`);
    }
    const tickSize = decimal(def, 'tickSize');
    const pointValue = decimal(def, 'pointValue');
    const contract = {symbol: def.symbol, tickSize, tickValue: Math.round(tickSize * pointValue * 1e9) / 1e9};
    assertFacts(contract);
    return contract;
}

/** Column store (the shape `backadjust.js` reads) from an array of `{time, open, high, low, close, volume}`. */
function toStore(rows) {
    const col = (key) => Float64Array.from(rows, (r) => r[key]);
    return {length: rows.length, time: col('time'), open: col('open'), high: col('high'), low: col('low'),
        close: col('close'), volume: col('volume')};
}

/** The back-adjuster's roll list from a `frontMonthSchedule` result: a roll lands at the effective session's open. */
function scheduleToRolls(schedule) {
    return schedule.rolls.map((r) => ({atMs: sessionBounds(r.effectiveDate).openMs, from: r.from, to: r.to}));
}

/**
 * The continuous back-adjusted series of one root over a research range.
 * @param {Object} p
 * @param {Object<string, Array<{time, open, high, low, close, volume}>>} p.minuteBars  1-minute bars per contract
 * @param {{held: Array<{tradeDate, contract}>, rolls: Array}} p.schedule  `frontMonthSchedule` result
 * @param {number} [p.fromMs]  first bar time kept (inclusive)
 * @param {number} [p.toMs]    bar time limit (exclusive); default and ceiling: the futures holdout
 * @param {number} [p.maxLookbackBars]  default CME_MAX_LOOKBACK_BARS
 * @param {Array<Object>} [p.settlements]  settlement rows (futuresguard.js `loadFuturesSettlements`). Given, each
 *   roll's gap is the final settlement spread of its decision date (cmesettleref.js, issue #555), or the minute
 *   rule when a leg has no final settlement; absent, every roll keeps the minute rule (the generic behaviour)
 * @param {string} [p.root]  ES, NQ or GC; required with `settlements`
 * @param {Object} [p.publishedAtCt]  assumed publication times (cmesettleref.js PUBLISHED_AT_CT, the default)
 * @returns {Object} `backAdjust`'s result: adjusted `open`..`close` for zones, `rawOpen`..`rawClose` and `contract`
 *   (an index into `contracts`) for fills, `rolls` with each reference minute and prices, `stoppedBefore`, and
 *   `rollReference` (cmesettleref.js `reference`: the rule and its fallback count, or null without settlements)
 * @throws {ContinuousError} HOLDOUT when `toMs` or any bar passes the boundary; BAD_SCHEDULE; BackAdjustError;
 *   SettleRefError (HOLDOUT for a settlement dated on or after the ceiling's day, SETTLEMENT_AFTER_FILL)
 */
function continuousSeries({minuteBars, schedule, fromMs = -Infinity, toMs = FUTURES_HOLDOUT_MS,
    maxLookbackBars = CME_MAX_LOOKBACK_BARS, settlements, root, publishedAtCt = PUBLISHED_AT_CT}) {
    if (!schedule || !Array.isArray(schedule.held) || schedule.held.length === 0 || !Array.isArray(schedule.rolls)) {
        throw new ContinuousError('BAD_SCHEDULE', 'schedule must be a frontMonthSchedule result');
    }
    // The ceiling is the boundary, or inside the holdout read the end of its range
    const grant = activeFuturesGrant();
    const ceiling = grant !== null && toMs > FUTURES_HOLDOUT_MS && toMs <= grant.toMs ? grant.toMs : FUTURES_HOLDOUT_MS;
    if (!(toMs <= ceiling)) {
        throw new ContinuousError('HOLDOUT', 'toMs is after 2025-12-01T00:00:00Z, the futures holdout');
    }
    const bars = {};
    for (const [symbol, rows] of Object.entries(minuteBars || {})) {
        if (!Array.isArray(rows)) throw new ContinuousError('BAD_SCHEDULE', `minuteBars.${symbol} must be an array`);
        for (const r of rows) {
            if (!r || !Number.isFinite(r.time)) {
                throw new ContinuousError('BAD_BARS', `${symbol} has a bar whose time is not a finite number`);
            }
            if (r.time >= ceiling) {
                throw new ContinuousError('HOLDOUT', `${symbol} has a bar at ${new Date(r.time).toISOString()}, ` +
                    'at or after the futures holdout 2025-12-01T00:00:00Z (or the end of the open holdout read); ' +
                    'it is never read');
            }
        }
        bars[symbol] = toStore(rows);
    }
    let rolls = scheduleToRolls(schedule);
    let reference = null;
    if (settlements !== undefined) {
        if (!PRODUCTS[root]) throw new ContinuousError('BAD_SCHEDULE', 'a settlement reference needs ES, NQ or GC');
        const lastDay = new Date(ceiling).toISOString().slice(0, 10);
        ({rolls, reference} = settlementRolls({root, schedule,
            settlements: finalSettlements(settlements, lastDay), publishedAtCt}));
    }
    const series = backAdjust({bars, rolls, initial: schedule.held[0].contract, fromMs, toMs, maxLookbackBars});
    series.rollReference = reference;
    return series;
}

/** Bar `i` of a continuous series: the held contract, its raw prices for fills and the adjusted ones for zones. */
function heldBar(series, i) {
    if (!Number.isInteger(i) || i < 0 || i >= series.length) throw new RangeError(`no bar ${i} in the series`);
    return {time: series.time[i], contract: series.contracts[series.contract[i]], offset: series.offset[i],
        raw: {open: series.rawOpen[i], high: series.rawHigh[i], low: series.rawLow[i], close: series.rawClose[i]},
        adjusted: {open: series.open[i], high: series.high[i], low: series.low[i], close: series.close[i]}};
}

/**
 * The two fills that roll an open position across one applied roll (`series.rolls[k]`), and what they cost. The
 * position is closed on the old contract and reopened, same side and size, on the new one, each at that contract's
 * RAW price at the roll's reference minute, moved against the trader by `slippageTicks` and charged `perSideFee`.
 * The fee and slippage are the roll cost. The gap between the two raw prices is not a cost: the close realises the
 * old contract's profit or loss and the reopen starts the new one at its own price, and the adjusted series (which
 * shifts by that gap) stays continuous.
 * @param {Object} p
 * @param {{from: string, to: string, fromPrice: number, toPrice: number}} p.roll  an entry of `series.rolls`
 * @param {'long'|'short'} p.side  the position being rolled
 * @param {number} p.qty  whole contracts
 * @param {{symbol?: string, tickSize: number, tickValue: number}} p.facts  from `definitionToContract`; refused
 *   when its symbol is another root's or its tick or tick value is not the root's specification
 * @param {number} p.slippageTicks  per leg, adverse, 0 or more; no default, the caller states it
 * @param {Object} [p.feeTable]  default `FEES`
 * @returns {{legs: Array<Object>, feesUsd: number, slippageUsd: number, costUsd: number}}
 */
function rollFills({roll, side, qty, facts, slippageTicks, feeTable = FEES}) {
    if (side !== 'long' && side !== 'short') throw new RangeError(`side must be long or short, got ${side}`);
    if (!Number.isInteger(qty) || qty <= 0) throw new RangeError('qty must be a whole number of contracts above 0');
    if (!Number.isFinite(slippageTicks) || slippageTicks < 0) {
        throw new RangeError('slippageTicks must be a number of ticks, 0 or more');
    }
    if (!roll || !Number.isFinite(roll.fromPrice) || !Number.isFinite(roll.toPrice)) {
        throw new RangeError('roll must be an entry of series.rolls');
    }
    const root = parseSymbol(roll.from).root;
    if (!PRODUCTS[root] || parseSymbol(roll.to).root !== root) throw new RangeError('a roll stays within one root');
    if (!facts || (facts.symbol !== undefined && parseSymbol(facts.symbol).root !== root)) {
        throw new RangeError(`facts do not belong to the ${root} roll`);
    }
    // wrong tick or tick value for the root (for example ES facts on a gold roll) must not price a roll
    const check = checkFacts({symbol: roll.from, tickSize: facts.tickSize, tickValue: facts.tickValue});
    if (!check.ok) {
        throw new RangeError(`facts do not match ${root}: ${check.mismatches.map((m) => m.field).join(', ')}`);
    }
    const fee = perSideFee(root, feeTable);
    const slip = slippageTicks * facts.tickSize;
    const closeSide = side === 'long' ? 'sell' : 'buy';
    const openSide = side === 'long' ? 'buy' : 'sell';
    const adverse = (action) => (action === 'buy' ? slip : -slip);
    const leg = (action, contract, side2, refPrice) => ({action, contract, side: side2, qty, refPrice,
        price: refPrice + adverse(side2), feeUsd: qty * fee, slippageUsd: qty * slippageTicks * facts.tickValue});
    const legs = [leg('close', roll.from, closeSide, roll.fromPrice), leg('open', roll.to, openSide, roll.toPrice)];
    const feesUsd = legs.reduce((a, l) => a + l.feeUsd, 0);
    const slippageUsd = legs.reduce((a, l) => a + l.slippageUsd, 0);
    return {legs, feesUsd, slippageUsd, costUsd: feesUsd + slippageUsd};
}

module.exports = {FUTURES_HOLDOUT_MS, CME_MAX_LOOKBACK_BARS, UNIT_OF_MEASURE, ContinuousError, definitionToContract,
    scheduleToRolls, continuousSeries, heldBar, rollFills};
