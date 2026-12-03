/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Funding-carry benchmark: one inverse (coin-margined) perpetual, one decision per day at the venue's daily bar
 * close. Backtest only. The exact rule, every parameter's source and the limits are in docs/benchmark-carry.md.
 *
 * The account's BTC collateral is the spot leg. A short of USD notional equal to the account's USD value hedges it,
 * so the account is (about) USD-neutral and collects the funding that longs pay shorts. A long on this contract is not
 * carry (it doubles the BTC exposure), so the rule never goes long.
 *
 * Per closed daily bar (close at time t):
 *   1. signal: realised funding over the last `lookbackDays`, from the hourly rows already known at t (a row's
 *      `time_ms` is the END of the hour it covers, so only rows with time_ms <= t are read), annualised:
 *      mean(interest_1h) x 24 x `annualisationDays`. Fewer than `minCoverage` of the window's hours: skip the day.
 *   2. state: flat goes short when the signal is above `entryThresholdAnnualised`; short stays short while it is
 *      above `exitThresholdAnnualised`, else goes flat.
 *   3. size: short `weight` x equity x price USD (equity in BTC, price the daily close), rounded down to whole
 *      contracts. For an inverse contract this hedge stays exact as the price moves, so it drifts only with funding
 *      and fees.
 *   4. trade only on a change of state, or when the target differs from the position by more than `rebalanceBand`
 *      times one equity's worth, with one market order that the broker fills at the next 1-minute bar's open.
 *
 * Deterministic: no wall clock, no randomness.
 */

const HistoricalDataConnector = require('../backtest/historicalconnector');
const {targetPosition, rebalanceDecision, oneTimesEquity} = require('./tsmom');

const MINUTE_MS = 60000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const TIMEFRAME = '1D';
const LABEL = 'carry|rebalance';

/**
 * Every parameter with its default. Fixed before any result was seen; docs/benchmark-carry.md lists the same values
 * (a test compares them) and the source of each.
 */
const DEFAULTS = Object.freeze({
    lookbackDays: 7,
    annualisationDays: 365,
    entryThresholdAnnualised: 0.05,
    exitThresholdAnnualised: 0,
    minCoverage: 0.9,
    weight: 1,
    rebalanceBand: 0.10,
});

/** Merge overrides into the defaults; unknown keys and bad values are refused. */
function resolveParams(overrides = {}) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        throw new Error('carry parameters must be an object');
    }
    for (const key of Object.keys(overrides)) {
        if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
            throw new Error(`Unknown carry parameter ${key}`);
        }
    }
    const p = Object.assign({}, DEFAULTS, overrides);
    const posInt = (v) => Number.isInteger(v) && v > 0;
    for (const key of ['lookbackDays', 'annualisationDays']) {
        if (!posInt(p[key])) {
            throw new Error(`carry ${key} must be a whole number above 0`);
        }
    }
    for (const key of ['entryThresholdAnnualised', 'exitThresholdAnnualised']) {
        if (!(typeof p[key] === 'number' && Number.isFinite(p[key]))) {
            throw new Error(`carry ${key} must be a finite number`);
        }
    }
    if (p.exitThresholdAnnualised > p.entryThresholdAnnualised) {
        throw new Error('carry exitThresholdAnnualised must not be above entryThresholdAnnualised');
    }
    if (!(typeof p.minCoverage === 'number' && p.minCoverage > 0 && p.minCoverage <= 1)) {
        throw new Error('carry minCoverage must be a number above 0, up to 1');
    }
    if (!(typeof p.weight === 'number' && p.weight > 0 && p.weight <= 1)) {
        throw new Error('carry weight must be a number above 0, up to 1 (a hedge, never leverage)');
    }
    if (!(typeof p.rebalanceBand === 'number' && p.rebalanceBand >= 0 && p.rebalanceBand < 1)) {
        throw new Error('carry rebalanceBand must be a number from 0 up to, not including, 1');
    }
    return Object.freeze(p);
}

/**
 * First epoch ms the 1-minute data must cover: the start of the daily bar before the one holding the replay start
 * (Deribit 08:00 UTC). The rule reads no price history; the extra day covers a replay that starts inside a daily bar.
 */
function warmupStart(replayFrom, params, venue = HistoricalDataConnector.VENUES.deribit) {
    const offsetMs = ((venue.barOffsetsMinutes && venue.barOffsetsMinutes[1440]) || 0) * MINUTE_MS;
    return Math.floor((replayFrom - DAY_MS - offsetMs) / DAY_MS) * DAY_MS + offsetMs;
}

/** First epoch ms of funding the signal needs: the look-back before the replay start. */
function fundingFrom(replayFrom, params) {
    return replayFrom - params.lookbackDays * DAY_MS;
}

/** Index of the first row with time_ms > t (rows oldest first). */
function upperBound(rows, t) {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (rows[mid].time_ms <= t) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/**
 * Realised funding known at `now`: the rows with `now - lookbackDays < time_ms <= now`. Pure; reads no row after
 * `now`.
 * @returns {{rows: number, coverage: number, annualised: (number|null), reason: (string|null)}}
 */
function signal(fundingRows, now, params) {
    const end = upperBound(fundingRows, now);
    const start = upperBound(fundingRows, now - params.lookbackDays * DAY_MS);
    const n = end - start;
    const hours = params.lookbackDays * 24;
    const coverage = n / hours;
    if (coverage < params.minCoverage) {
        return {rows: n, coverage, annualised: null,
            reason: `funding known for ${n} of the last ${hours} hours, below minCoverage`};
    }
    let total = 0;
    for (let i = start; i < end; i++) {
        total += fundingRows[i].interest_1h;
    }
    return {rows: n, coverage, annualised: total / n * 24 * params.annualisationDays, reason: null};
}

/** -1 (short) or 0 (flat), from the signal and whether the account is short now. Never +1. */
function direction(annualised, isShort, params) {
    const threshold = isShort ? params.exitThresholdAnnualised : params.entryThresholdAnnualised;
    return annualised > threshold ? -1 : 0;
}

class CarryStrategy {

    /**
     * @param {HistoricalDataConnector} connector  Must be the historical connector: the benchmark has no live path
     * @param {Object} options
     * @param {Array<{time_ms: number, interest_1h: number}>} options.fundingRows  Hourly rows, oldest first
     *        (src/backtest/fundinghistory.js, loadFundingRows); only rows with time_ms <= now are read
     * @param {Object} [options.params]      Overrides of DEFAULTS
     * @param {function(Object): void} [options.onDecision]  Receives one record per daily decision
     */
    constructor(connector, {params, onDecision, fundingRows} = {}) {
        if (!(connector instanceof HistoricalDataConnector)) {
            throw new Error('CarryStrategy is a backtest benchmark: it runs only on the HistoricalDataConnector');
        }
        if (!Array.isArray(fundingRows)) {
            throw new Error('CarryStrategy needs the hourly funding rows (fundingHistory)');
        }
        this.connector = connector;
        this.params = resolveParams(params);
        this.onDecision = onDecision || (() => {});
        this.instrument = connector.instrument;
        this.spec = connector.getInstrumentSpec(this.instrument);
        if (!this.spec.inverse || !/-PERPETUAL$/.test(this.instrument)) {
            throw new Error('CarryStrategy needs an inverse (coin-margined) perpetual: its collateral is the spot leg');
        }
        this.fundingRows = fundingRows;
    }

    async init() {
        await this.connector.subscribeBars(this.instrument, TIMEFRAME, (bar) => this.onDailyBar(bar));
    }

    /** The runner awaits this after every step; all work is done inside the awaited bar callback. */
    drain() {
        return Promise.resolve();
    }

    async onDailyBar(bar) {
        const now = this.connector.clock.now();
        const s = signal(this.fundingRows, now, this.params);
        const current = this.connector.getPosition().size;
        const equity = this.connector.getAccountTotal(this.spec.settlementCurrency);
        const record = {strategy: 'carry', time: now, bar_time: bar.tick, close: bar.close, funding_rows: s.rows,
            coverage: s.coverage, annualised_funding: s.annualised, equity, current_position: current};
        if (s.reason) {
            this.onDecision(Object.assign(record, {action: 'skip', reason: s.reason, target_position: current}));
            return;
        }
        const price = this.connector.getCurrentPriceStored(this.instrument);
        const dir = direction(s.annualised, current < 0, this.params);
        const target = targetPosition({direction: dir, weight: this.params.weight, equity, price, spec: this.spec});
        const d = rebalanceDecision({current, target, equityUnits: oneTimesEquity({equity, price, spec: this.spec}),
            band: this.params.rebalanceBand});
        if (d.trade) {
            await this._order(current, target);
        }
        this.onDecision(Object.assign(record, {direction: dir, target_position: target,
            action: d.trade ? 'trade' : 'hold', reason: d.reason,
            order_amount: d.trade ? Math.abs(target - current) : 0}));
    }

    async _order(current, target) {
        const diff = Number((target - current).toFixed(10));
        const types = this.connector.getOrderTypes();
        await this.connector.placeOrder(this.instrument, diff > 0 ? types.buymarket : types.sellmarket,
            Math.abs(diff), undefined, LABEL);
    }
}

module.exports = {CarryStrategy, DEFAULTS, resolveParams, warmupStart, fundingFrom, signal, direction, upperBound,
    TIMEFRAME, LABEL, DAY_MS, HOUR_MS};
