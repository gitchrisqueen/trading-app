/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry paper runner's decision core (issue #338): the frozen carry rule as a pure function.
 *
 * Given the main market's hourly funding rows, the paper account's BTC equity, the price and the paper position at
 * a daily point (08:00:00 UTC), `decide` returns the decision record. It calls the frozen functions as imported,
 * never copied: `signal` and `direction` from src/strategies/carry.js, `targetPosition`, `oneTimesEquity` and
 * `rebalanceDecision` from src/strategies/tsmom.js, with the parameters of backtests/go-no-go/g2-carry.run.json
 * (`"carry": {}`, every default). Its record has the fields of CarryStrategy's decision record, plus
 * `funding_used`: the rows it read, as [time_ms, interest_1h].
 *
 * What a decision does to the paper account (the fill price and moment, the fee, funding accrual, rounding) is
 * fixed by the paper-mode amendment of the pre-registration (#336), not here: `paperFill` throws until then.
 */

const carry = require('../../src/strategies/carry');
const tsmom = require('../../src/strategies/tsmom');

/** The frozen functions, exactly as the strategy files export them. */
const FROZEN = Object.freeze({
    signal: carry.signal,
    direction: carry.direction,
    targetPosition: tsmom.targetPosition,
    oneTimesEquity: tsmom.oneTimesEquity,
    rebalanceDecision: tsmom.rebalanceDecision,
});

/** g2-carry.run.json sets `"carry": {}`: every parameter at its default. */
const PARAMS = carry.resolveParams({});

/** BTC-PERPETUAL: inverse, sized in USD, 10 USD contracts, settled in BTC (section 1.1 of the pre-registration). */
const SPEC = Object.freeze({inverse: true, contractSize: 10, settlementCurrency: 'BTC'});

const DECISION_OFFSET_MS = 8 * carry.HOUR_MS;

function positiveNumber(value, name) {
    if (typeof value !== 'number' || !Number.isFinite(value) || !(value > 0)) {
        throw new Error(`${name} must be a finite number above 0, got ${JSON.stringify(value)}`);
    }
}

function checkInputs({now, fundingRows, equity, price, position}) {
    if (!Number.isInteger(now) || (now - DECISION_OFFSET_MS) % carry.DAY_MS !== 0) {
        throw new Error(`a decision is made at a daily point, 08:00:00 UTC; got ${now}`);
    }
    if (!Array.isArray(fundingRows)) {
        throw new Error('decide needs the funding rows (an array)');
    }
    for (let i = 1; i < fundingRows.length; i++) {
        if (!(fundingRows[i].time_ms > fundingRows[i - 1].time_ms)) {
            throw new Error('the funding rows must be oldest first, one per hour');
        }
    }
    positiveNumber(equity, 'equity');
    positiveNumber(price, 'price');
    if (typeof position !== 'number' || !Number.isFinite(position) || position % SPEC.contractSize !== 0) {
        throw new Error(`the position must be whole ${SPEC.contractSize} USD contracts, got ${position}`);
    }
    if (position > 0) {
        throw new Error(`the position ${position} is long: carry is never long`);
    }
}

/**
 * The decision at daily point `now`. Pure: it reads only rows with `now - lookback < time_ms <= now`, changes no
 * input and has no clock.
 * @param {Object} input
 * @param {number} input.now       the daily point, epoch ms at 08:00:00 UTC
 * @param {Array<{time_ms: number, interest_1h: number}>} input.fundingRows  main-market hourly rows, oldest first
 * @param {number} input.equity    the paper account's equity in BTC, the open position marked at `price`
 * @param {number} input.price     the BTC-PERPETUAL price for the decision (the daily close)
 * @param {number} input.position  the paper position in USD (0 or negative)
 * @returns {Object} the decision record
 */
function decide({now, fundingRows, equity, price, position}) {
    checkInputs({now, fundingRows, equity, price, position});
    const s = FROZEN.signal(fundingRows, now, PARAMS);
    const from = now - PARAMS.lookbackDays * carry.DAY_MS;
    const used = [];
    for (const r of fundingRows) {
        if (r.time_ms > from && r.time_ms <= now) {
            used.push([r.time_ms, r.interest_1h]);
        }
    }
    // The same fields, in the same order, as CarryStrategy.onDailyBar's record
    const record = {strategy: 'carry', time: now, bar_time: now - carry.DAY_MS, close: price, funding_rows: s.rows,
        coverage: s.coverage, annualised_funding: s.annualised, equity, current_position: position};
    if (s.reason) {
        return Object.assign(record, {action: 'skip', reason: s.reason, target_position: position,
            funding_used: used});
    }
    const dir = FROZEN.direction(s.annualised, position < 0, PARAMS);
    const target = FROZEN.targetPosition({direction: dir, weight: PARAMS.weight, equity, price, spec: SPEC});
    const d = FROZEN.rebalanceDecision({current: position, target,
        equityUnits: FROZEN.oneTimesEquity({equity, price, spec: SPEC}), band: PARAMS.rebalanceBand});
    return Object.assign(record, {direction: dir, target_position: target, action: d.trade ? 'trade' : 'hold',
        reason: d.reason, order_amount: d.trade ? Math.abs(target - position) : 0, funding_used: used});
}

/**
 * Apply a decision to the paper account: the fill price and its moment, the fee per side, funding accrual and
 * rounding. Phase 2 fills this in from the paper-mode amendment of the pre-registration.
 */
function paperFill() {
    throw new Error('paperFill: the paper fill, fee, funding and rounding rules are set by the #336 amendment');
}

module.exports = {decide, paperFill, FROZEN, PARAMS, SPEC};
