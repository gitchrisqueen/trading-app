/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Time-series momentum (trend-following) benchmark: one instrument, one decision per day at the venue's daily bar
 * close. Backtest only. The exact rule, every parameter's source and the limits are in docs/benchmark-tsmom.md.
 *
 * Per closed daily bar (close at time t):
 *   1. signal: the sign of the past return over each lookback, ending at the close of t; blend = their mean.
 *      Direction = sign(blend); `longOnly` turns a short into flat.
 *   2. size: target volatility / realised volatility of the last `volWindowDays` daily log returns (annualised),
 *      capped at `maxLeverage` times equity. In the instrument's units, rounded down to whole contracts.
 *   3. trade only when the direction changes or the target differs from the position by more than
 *      `rebalanceBand` times equity, with one market order, which the broker fills at the next 1-minute bar's
 *      open (never on the bar that produced the signal).
 *   4. hard risk guard (off by default): equity below `stopBelowEquityFraction` of its start flattens and stops.
 *
 * Only closed daily bars are read (the connector refuses anything later), so no decision can see a later price.
 * Deterministic: no wall clock, no randomness.
 */

const HistoricalDataConnector = require('../backtest/historicalconnector');

const MINUTE_MS = 60000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const TIMEFRAME = '1D';
const LABEL = 'tsmom|rebalance';

/**
 * Every parameter with its default. Fixed before any result was seen; docs/benchmark-tsmom.md lists the same
 * values (a test compares them) and the source of each.
 */
const DEFAULTS = Object.freeze({
    lookbackDays: Object.freeze([28, 56, 84]),
    volWindowDays: 60,
    annualisationDays: 365,
    targetVol: 0.20,
    maxLeverage: 1,
    rebalanceBand: 0.10,
    longOnly: false,
    stopBelowEquityFraction: null,
});

/** Merge overrides into the defaults; unknown keys and bad values are refused. */
function resolveParams(overrides = {}) {
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
        throw new Error('tsmom parameters must be an object');
    }
    for (const key of Object.keys(overrides)) {
        if (!Object.prototype.hasOwnProperty.call(DEFAULTS, key)) {
            throw new Error(`Unknown tsmom parameter ${key}`);
        }
    }
    const p = Object.assign({}, DEFAULTS, overrides);
    const posInt = (v) => Number.isInteger(v) && v > 0;
    if (!Array.isArray(p.lookbackDays) || p.lookbackDays.length === 0 || !p.lookbackDays.every(posInt)) {
        throw new Error('tsmom lookbackDays must be a non-empty array of whole days above 0');
    }
    if (!posInt(p.volWindowDays) || p.volWindowDays < 2) {
        throw new Error('tsmom volWindowDays must be a whole number of at least 2');
    }
    if (!posInt(p.annualisationDays)) {
        throw new Error('tsmom annualisationDays must be a whole number above 0');
    }
    for (const key of ['targetVol', 'maxLeverage']) {
        if (!(typeof p[key] === 'number' && p[key] > 0 && Number.isFinite(p[key]))) {
            throw new Error(`tsmom ${key} must be a number above 0`);
        }
    }
    if (!(typeof p.rebalanceBand === 'number' && p.rebalanceBand >= 0 && p.rebalanceBand < 1)) {
        throw new Error('tsmom rebalanceBand must be a number from 0 up to, not including, 1');
    }
    if (typeof p.longOnly !== 'boolean') {
        throw new Error('tsmom longOnly must be true or false');
    }
    const stop = p.stopBelowEquityFraction;
    if (stop !== null && !(typeof stop === 'number' && stop > 0 && stop < 1)) {
        throw new Error('tsmom stopBelowEquityFraction must be null (off) or a number between 0 and 1');
    }
    return Object.freeze(Object.assign({}, p, {lookbackDays: Object.freeze(p.lookbackDays.slice())}));
}

/** Daily closes the rule needs before its first decision: the longest lookback or the volatility window, plus 1. */
function historyDays(params) {
    return Math.max(Math.max(...params.lookbackDays), params.volWindowDays) + 1;
}

/**
 * First epoch ms the 1-minute data must cover: `historyDays + 1` daily bars before the replay start, moved back to
 * the venue's daily boundary (Deribit 08:00 UTC). The extra day covers a replay that starts inside a daily bar.
 */
function warmupStart(replayFrom, params, venue = HistoricalDataConnector.VENUES.deribit) {
    const offsetMs = ((venue.barOffsetsMinutes && venue.barOffsetsMinutes[1440]) || 0) * MINUTE_MS;
    const from = replayFrom - (historyDays(params) + 1) * DAY_MS;
    return Math.floor((from - offsetMs) / DAY_MS) * DAY_MS + offsetMs;
}

const sign = (x) => (x > 0 ? 1 : (x < 0 ? -1 : 0));

/**
 * The rule on a map of daily closes (bar open time -> close), for the bar opened at `tick`. Pure: it reads only
 * closes at or before `tick`. Returns null fields with a reason when a needed close is missing.
 * @returns {{returns: Object, signs: Object, blend: (number|null), direction: (number|null),
 *            realisedVol: (number|null), weight: (number|null), reason: (string|null)}}
 */
function signal(closes, tick, params) {
    const close = closes.get(tick);
    const returns = {};
    const signs = {};
    for (const days of params.lookbackDays) {
        const past = closes.get(tick - days * DAY_MS);
        if (close === undefined || past === undefined) {
            return {returns, signs, blend: null, direction: null, realisedVol: null, weight: null,
                reason: `no daily close ${days} days back`};
        }
        returns[days] = close / past - 1;
        signs[days] = sign(returns[days]);
    }
    const blend = params.lookbackDays.reduce((a, d) => a + signs[d], 0) / params.lookbackDays.length;
    let direction = sign(blend);
    if (params.longOnly && direction < 0) {
        direction = 0;
    }
    const logs = [];
    for (let i = 0; i < params.volWindowDays; i++) {
        const a = closes.get(tick - i * DAY_MS);
        const b = closes.get(tick - (i + 1) * DAY_MS);
        if (a === undefined || b === undefined) {
            return {returns, signs, blend, direction, realisedVol: null, weight: null,
                reason: `no daily close for the volatility window (${i + 1} days back)`};
        }
        logs.push(Math.log(a / b));
    }
    const mean = logs.reduce((x, y) => x + y, 0) / logs.length;
    const variance = logs.reduce((x, y) => x + (y - mean) ** 2, 0) / (logs.length - 1);
    const realisedVol = Math.sqrt(variance * params.annualisationDays);
    const weight = realisedVol > 0 ? Math.min(params.targetVol / realisedVol, params.maxLeverage) : params.maxLeverage;
    return {returns, signs, blend, direction, realisedVol, weight, reason: null};
}

/**
 * Signed target position in the instrument's order units (USD for an inverse contract, base units for a linear
 * one), rounded down to whole contracts.
 */
function targetPosition({direction, weight, equity, price, spec}) {
    if (!direction || !(weight > 0) || !(equity > 0) || !(price > 0)) {
        return 0;
    }
    const units = spec.inverse ? equity * price * weight : equity * weight / price;
    const contracts = Math.floor(units / spec.contractSize + 1e-9);
    return direction * Number((contracts * spec.contractSize).toFixed(10));
}

/** One equity's worth of position in order units: the scale of the rebalance band. */
function oneTimesEquity({equity, price, spec}) {
    return spec.inverse ? equity * price : equity / price;
}

/**
 * Whether to trade from `current` to `target`, and why.
 * @returns {{trade: boolean, reason: string}}
 */
function rebalanceDecision({current, target, equityUnits, band}) {
    if (target === current) {
        return {trade: false, reason: 'at target'};
    }
    if (sign(target) !== sign(current)) {
        return {trade: true, reason: 'direction change'};
    }
    if (Math.abs(target - current) > band * equityUnits) {
        return {trade: true, reason: 'outside band'};
    }
    return {trade: false, reason: 'inside band'};
}

class TsmomStrategy {

    /**
     * @param {HistoricalDataConnector} connector  Must be the historical connector: the benchmark has no live path
     * @param {Object} [options]
     * @param {Object} [options.params]      Overrides of DEFAULTS
     * @param {function(Object): void} [options.onDecision]  Receives one record per daily decision
     */
    constructor(connector, {params, onDecision} = {}) {
        if (!(connector instanceof HistoricalDataConnector)) {
            throw new Error('TsmomStrategy is a backtest benchmark: it runs only on the HistoricalDataConnector');
        }
        this.connector = connector;
        this.params = resolveParams(params);
        this.onDecision = onDecision || (() => {});
        this.instrument = connector.instrument;
        this.spec = connector.getInstrumentSpec(this.instrument);
        this.closes = new Map();
        this.stopped = false;
        this.startEquity = null;
    }

    _equity() {
        return this.connector.getAccountTotal(this.spec.settlementCurrency);
    }

    async init() {
        const now = this.connector.clock.now();
        const start = warmupStart(now, this.params, this.connector.venue);
        const bars = await this.connector.getBars(this.instrument, start, now - 1, TIMEFRAME);
        for (const b of bars) {
            this.closes.set(b.time, b.close);
        }
        this.startEquity = this._equity();
        await this.connector.subscribeBars(this.instrument, TIMEFRAME, (bar) => this.onDailyBar(bar));
    }

    /** The runner awaits this after every step; all work is done inside the awaited bar callback. */
    drain() {
        return Promise.resolve();
    }

    async onDailyBar(bar) {
        this.closes.set(bar.tick, bar.close);
        const now = this.connector.clock.now();
        const record = {strategy: 'tsmom', time: now, bar_time: bar.tick, close: bar.close};
        if (this.stopped) {
            this.onDecision(Object.assign(record, {action: 'stopped', reason: 'risk guard stopped the run'}));
            return;
        }
        const price = this.connector.getCurrentPriceStored(this.instrument);
        const equity = this._equity();
        const current = this.connector.getPosition().size;
        const guard = this.params.stopBelowEquityFraction;
        if (guard !== null && equity < guard * this.startEquity) {
            this.stopped = true;
            await this._order(current, 0);
            this.onDecision(Object.assign(record, {equity, current_position: current, target_position: 0,
                action: 'stopped', reason: 'risk guard: equity below the floor, flatten and stop',
                order_amount: Math.abs(current)}));
            return;
        }
        const s = signal(this.closes, bar.tick, this.params);
        Object.assign(record, {returns: s.returns, signs: s.signs, blend: s.blend, direction: s.direction,
            realised_vol: s.realisedVol, weight: s.weight, equity, current_position: current});
        if (s.reason) {
            this.onDecision(Object.assign(record, {action: 'skip', reason: s.reason, target_position: current}));
            return;
        }
        const target = targetPosition({direction: s.direction, weight: s.weight, equity, price, spec: this.spec});
        const d = rebalanceDecision({current, target, equityUnits: oneTimesEquity({equity, price, spec: this.spec}),
            band: this.params.rebalanceBand});
        record.target_position = target;
        if (d.trade) {
            await this._order(current, target);
        }
        this.onDecision(Object.assign(record, {action: d.trade ? 'trade' : 'hold', reason: d.reason,
            order_amount: d.trade ? Math.abs(target - current) : 0}));
    }

    async _order(current, target) {
        const diff = Number((target - current).toFixed(10));
        if (diff === 0) {
            return;
        }
        const types = this.connector.getOrderTypes();
        await this.connector.placeOrder(this.instrument, diff > 0 ? types.buymarket : types.sellmarket,
            Math.abs(diff), undefined, LABEL);
    }
}

module.exports = {TsmomStrategy, DEFAULTS, resolveParams, historyDays, warmupStart, signal, targetPosition,
    rebalanceDecision, oneTimesEquity, TIMEFRAME, LABEL, DAY_MS};
