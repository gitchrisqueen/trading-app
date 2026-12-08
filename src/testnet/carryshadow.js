/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry shadow's decision core (issue #405, part of #401). The shadow runs the frozen carry rule on the main
 * market's public funding and, from part 2 (#406), places its orders on a Deribit test-network sub-account. It is
 * unjudged: the carry paper test (#72) stays the only verdict for carry.
 *
 * `decide` calls the frozen functions as imported, never copied: `signal` and `direction` from
 * src/strategies/carry.js, `targetPosition`, `oneTimesEquity` and `rebalanceDecision` from src/strategies/tsmom.js,
 * with the parameters of backtests/go-no-go/g2-carry.run.json (`"carry": {}`, every default). Its record is
 * CarryStrategy.onDailyBar's record, field for field. The equity, price and position are the test-network account's.
 *
 * `decisionLine` and `statusLine` build the order log's `decision` and `status` lines (src/orderlog.js). Pure: no
 * clock, no I/O.
 */

const carry = require('../strategies/carry');
const tsmom = require('../strategies/tsmom');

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
const INSTRUMENT = 'BTC-PERPETUAL';
/** BTC-PERPETUAL: inverse, sized in USD, 10 USD contracts, settled in BTC. */
const SPEC = Object.freeze({inverse: true, contractSize: 10, settlementCurrency: 'BTC'});
const SOURCE = 'carry-shadow';
const DECISION_OFFSET_MS = 8 * carry.HOUR_MS;

/** The latest daily decision point (08:00:00 UTC) at or before `ms`. */
function decisionPoint(ms) {
    return Math.floor((ms - DECISION_OFFSET_MS) / carry.DAY_MS) * carry.DAY_MS + DECISION_OFFSET_MS;
}

function finite(value, name, positive) {
    if (typeof value !== 'number' || !Number.isFinite(value) || (positive && !(value > 0))) {
        throw new Error(`${name} must be a finite number${positive ? ' above 0' : ''}, got ${JSON.stringify(value)}`);
    }
}

/**
 * The decision at daily point `now`. Pure: reads only funding rows with `time_ms <= now` and changes no input.
 * @param {Object} input
 * @param {number} input.now       the daily point, epoch ms at 08:00:00 UTC
 * @param {Array<{time_ms: number, interest_1h: number}>} input.fundingRows  main-market hourly rows, oldest first
 * @param {number} input.equity    the test-network account's BTC equity
 * @param {number} input.price     the BTC-PERPETUAL price for the decision (the 07:59 bar's close)
 * @param {number} input.position  the test-network position in USD
 * @returns {Object} CarryStrategy's decision record
 */
function decide({now, fundingRows, equity, price, position}) {
    if (!Number.isInteger(now) || decisionPoint(now) !== now) {
        throw new Error(`a decision is made at a daily point, 08:00:00 UTC; got ${now}`);
    }
    if (!Array.isArray(fundingRows)) {
        throw new Error('decide needs the funding rows (an array)');
    }
    finite(equity, 'equity', true);
    finite(price, 'price', true);
    finite(position, 'position', false);
    const s = FROZEN.signal(fundingRows, now, PARAMS);
    // The same fields, in the same order, as CarryStrategy.onDailyBar's record
    const record = {strategy: 'carry', time: now, bar_time: now - carry.DAY_MS, close: price, funding_rows: s.rows,
        coverage: s.coverage, annualised_funding: s.annualised, equity, current_position: position};
    if (s.reason) {
        return Object.assign(record, {action: 'skip', reason: s.reason, target_position: position});
    }
    const dir = FROZEN.direction(s.annualised, position < 0, PARAMS);
    const target = FROZEN.targetPosition({direction: dir, weight: PARAMS.weight, equity, price, spec: SPEC});
    const d = FROZEN.rebalanceDecision({current: position, target,
        equityUnits: FROZEN.oneTimesEquity({equity, price, spec: SPEC}), band: PARAMS.rebalanceBand});
    return Object.assign(record, {direction: dir, target_position: target, action: d.trade ? 'trade' : 'hold',
        reason: d.reason, order_amount: d.trade ? Math.abs(target - position) : 0});
}

/**
 * The fields of the order log's `decision` line (src/orderlog.js adds the kind and the time) for a record of `decide`.
 * @param {Object} d  the record `decide` returned
 * @param {{mode: string, lastRowMs: ?number}} live  the mode and the newest funding row read
 */
function decisionLine(d, {mode, lastRowMs}) {
    const side = d.action === 'trade' ? (d.target_position > d.current_position ? 'buy' : 'sell') : null;
    return Object.assign({source: SOURCE, mode, point_ms: d.time, last_row_ms: lastRowMs}, d, {side});
}

/**
 * The daily STATUS line: the day's outcome, or `missed` with the reason when no decision was made. The order mode
 * (issue #406) passes the order's outcome, the confirmed position and its detail.
 */
function statusLine({mode, pointMs, decision, error, outcome, position, detail}) {
    return {source: SOURCE, mode, point_ms: pointMs,
        outcome: outcome || (decision ? decision.action : 'missed'),
        position: position !== undefined ? position : (decision ? decision.current_position : null),
        target: decision ? decision.target_position : null, equity_btc: decision ? decision.equity : null,
        detail: detail || (decision ? decision.reason : error)};
}

/** The STATUS line as one human-readable text line (for the journal). */
function statusText(s) {
    const head = `STATUS ${SOURCE} ${new Date(s.point_ms).toISOString()} mode=${s.mode} outcome=${s.outcome}`;
    return s.outcome === 'missed' ? `${head} detail=${JSON.stringify(s.detail)}` :
        `${head} position=${s.position} target=${s.target} equity_btc=${s.equity_btc}`;
}

module.exports = {decide, decisionPoint, decisionLine, statusLine, statusText, FROZEN, PARAMS, SPEC, INSTRUMENT,
    SOURCE, DECISION_OFFSET_MS};
