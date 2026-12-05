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
 * `decisionRecord` maps that record to the ledger's `decision` fields (section 5.3 of
 * docs/go-no-go/forward-test-carry-testnet.md). What a decision does to the paper account (the fill price, the fee,
 * funding, rounding) is the paper-account module's (section 1.5, #345), never the runner's.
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

/** The reasons a `decision` record may carry: the four of `rebalanceDecision` (tsmom.js:164-175) and `coverage`. */
const DECISION_REASONS = Object.freeze(['at target', 'direction change', 'outside band', 'inside band', 'coverage']);

/** The text the frozen `signal` gives for a skipped day (carry.js:130). */
const COVERAGE_TEXT = /^funding known for \d+ of the last \d+ hours, below minCoverage$/;

/**
 * The ledger's `decision` record (section 5.3) for a decision of `decide`. On a skipped day the frozen text is
 * stored as `coverage`, with the numbers in `rowsUsed` and `coverage`.
 * @param {Object} d  the record `decide` returned
 * @param {Object} live  what only the live runner knows
 * @param {number} live.barMs        the start of the 1-minute bar whose close is the price (07:59:00)
 * @param {number} live.balanceBtc   the paper account's balance at the decision
 * @param {number} live.retries      reads retried before the read that made the decision
 * @param {number} live.clockSkewMs  the exchange clock minus the host clock at that read
 * @param {number} live.atMs         the exchange's time when the record is written
 * @returns {Object}
 */
function decisionRecord(d, {barMs, balanceBtc, retries, clockSkewMs, atMs}) {
    const skip = d.action === 'skip';
    if (skip && !COVERAGE_TEXT.test(d.reason)) {
        throw new Error(`a skipped day must carry the frozen coverage text, got ${JSON.stringify(d.reason)}`);
    }
    const reason = skip ? 'coverage' : d.reason;
    if (!DECISION_REASONS.includes(reason)) {
        throw new Error(`${JSON.stringify(reason)} is not a decision reason`);
    }
    const fundingRows = d.funding_used.map(([t, r]) => ({time_ms: t, interest_1h: r}));
    return {pointMs: d.time, barMs, price: d.close, rowsUsed: d.funding_rows, coverage: d.coverage,
        annualisedFunding: d.annualised_funding, equityBtc: d.equity, positionBefore: d.current_position,
        direction: skip ? null : d.direction, target: d.target_position, action: d.action, reason,
        orderAmount: skip ? 0 : d.order_amount,
        side: d.action === 'trade' ? (d.target_position > d.current_position ? 'buy' : 'sell') : null,
        fundingRows, lastRowMs: fundingRows.length ? fundingRows[fundingRows.length - 1].time_ms : null, balanceBtc,
        retries, clockSkewMs, atMs};
}

module.exports = {decide, decisionRecord, DECISION_REASONS, FROZEN, PARAMS, SPEC};
