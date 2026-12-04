/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Variant V09 (issue #104, docs/sizing.md): the share of equity one trade risks, set from two optional parts.
// Pure functions; the engine supplies the closed bars and the closed trades.
//
//   volTarget  scale = longVol / shortVol, capped at maxScale: risk less when the instrument's recent volatility
//              is above its own longer-run volatility, more when it is below. Both volatilities are the sample
//              standard deviation of close-to-close log returns of CLOSED bars of the engine's HTF. The target is
//              the longer-run volatility, so the average scale stays near 1 and the average risk near riskPct.
//   kelly      a fraction of the Kelly bet estimated from the R multiples of the last `lookbackTrades` CLOSED
//              trades, kept between minRiskPct and maxRiskPct.
//
// The key `riskSizing` is not in DEFAULT_PARAMS: a missing key is fixed-fraction sizing (riskPct), exactly as before,
// so recorded parameters and their hashes do not change for runs without it. Backtest only.

const {MAX_RISK_PCT} = require('./sizing');

const DEFAULTS = Object.freeze({
    volTarget: Object.freeze({shortBars: 30, longBars: 90, maxScale: 2}),
    kelly: Object.freeze({fraction: 0.5, lookbackTrades: 50, minTrades: 30, minRiskPct: 0.0025, maxRiskPct: 0.02})
});

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
const isInt = (x) => Number.isInteger(x);

function refuse(message) {
    throw new Error(`riskSizing ${message}`);
}

function plainObject(raw, name) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        refuse(`${name} must be an object (an empty object takes the defaults)`);
    }
}

function resolvePart(raw, name) {
    if (raw === undefined || raw === null) {
        return null;
    }
    plainObject(raw, name);
    const defaults = DEFAULTS[name];
    for (const key of Object.keys(raw)) {
        if (!(key in defaults)) {
            refuse(`${name}: unknown key ${key}`);
        }
    }
    return Object.assign({}, defaults, raw);
}

/**
 * Fill in the defaults and check every value. A part that is missing or null is off; at least one part must be on
 * (leave the key out for fixed-fraction sizing).
 * @param {Object} raw - {volTarget?: Object|null, kelly?: Object|null}
 * @returns {{volTarget: (Object|null), kelly: (Object|null)}} plain objects, every key written out
 * @throws {Error} naming the setting
 */
function resolveRiskSizing(raw) {
    plainObject(raw, 'riskSizing');
    for (const key of Object.keys(raw)) {
        if (!(key in DEFAULTS)) {
            refuse(`unknown key ${key}: use volTarget and/or kelly`);
        }
    }
    const out = {volTarget: resolvePart(raw.volTarget, 'volTarget'), kelly: resolvePart(raw.kelly, 'kelly')};
    if (!out.volTarget && !out.kelly) {
        refuse('needs volTarget, kelly or both; leave the key out for fixed-fraction sizing');
    }
    const v = out.volTarget;
    if (v) {
        if (!(isInt(v.shortBars) && v.shortBars >= 2)) refuse(`volTarget.shortBars must be an integer, 2 or more`);
        if (!(isInt(v.longBars) && v.longBars > v.shortBars)) {
            refuse('volTarget.longBars must be an integer above shortBars');
        }
        if (!(isNum(v.maxScale) && v.maxScale > 0)) refuse('volTarget.maxScale must be a number above 0');
    }
    const k = out.kelly;
    if (k) {
        if (!(isNum(k.fraction) && k.fraction > 0 && k.fraction <= 1)) refuse('kelly.fraction must be in (0, 1]');
        if (!(isInt(k.lookbackTrades) && k.lookbackTrades >= 2)) {
            refuse('kelly.lookbackTrades must be an integer, 2 or more');
        }
        if (!(isInt(k.minTrades) && k.minTrades >= 2 && k.minTrades <= k.lookbackTrades)) {
            refuse('kelly.minTrades must be an integer from 2 to lookbackTrades');
        }
        if (!(isNum(k.maxRiskPct) && k.maxRiskPct > 0 && k.maxRiskPct <= MAX_RISK_PCT)) {
            refuse(`kelly.maxRiskPct must be above 0 and at most ${MAX_RISK_PCT} (the hard cap)`);
        }
        if (!(isNum(k.minRiskPct) && k.minRiskPct > 0 && k.minRiskPct <= k.maxRiskPct)) {
            refuse('kelly.minRiskPct must be above 0 and at most maxRiskPct');
        }
    }
    return out;
}

/**
 * Throws unless `params.riskSizing` may run here: a missing key always; otherwise a valid setting, spec sizing, and
 * a backtest (V09 is a research variant: a live start-up refuses it).
 * @param {Object} params
 * @param {boolean} isBacktest
 */
function assertRiskSizing(params, isBacktest) {
    if (params.riskSizing === undefined) {
        return;
    }
    resolveRiskSizing(params.riskSizing);
    if (params.sizingMode !== 'spec') {
        refuse("needs sizingMode 'spec'");
    }
    if (!isBacktest) {
        refuse('is for backtests only (variant V09): refused outside a backtest');
    }
}

/**
 * Sample standard deviation of the last `n` close-to-close log returns (the last n + 1 closes). Not annualised:
 * the vol target uses a ratio of two of these on the same bars, so the annualisation cancels.
 * @param {number[]} closes - oldest first
 * @param {number} n
 * @returns {number} NaN when there are fewer than n + 1 closes or a close is not above 0
 */
function logReturnVol(closes, n) {
    if (closes.length < n + 1) {
        return NaN;
    }
    const tail = closes.slice(closes.length - n - 1);
    const r = [];
    for (let i = 1; i < tail.length; i++) {
        if (!(tail[i] > 0 && tail[i - 1] > 0)) {
            return NaN;
        }
        r.push(Math.log(tail[i] / tail[i - 1]));
    }
    const mean = r.reduce((a, b) => a + b, 0) / r.length;
    return Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1));
}

/**
 * The volatility scale from closed bars. Warm-up: fewer than longBars + 1 closes gives scale 1 (fixed sizing).
 * @param {Array<{close: number}>} closedBars - closed bars only, oldest first (the caller drops the forming bar)
 * @param {Object} cfg - resolved volTarget
 * @returns {{scale: number, shortVol: number, longVol: number, ready: boolean}}
 */
function volScale(closedBars, cfg) {
    const closes = closedBars.map((b) => b.close);
    const shortVol = logReturnVol(closes, cfg.shortBars);
    const longVol = logReturnVol(closes, cfg.longBars);
    if (!(isNum(shortVol) && isNum(longVol))) {
        return {scale: 1, shortVol: shortVol, longVol: longVol, ready: false};
    }
    const scale = shortVol > 0 ? Math.min(longVol / shortVol, cfg.maxScale) : cfg.maxScale;
    return {scale: scale, shortVol: shortVol, longVol: longVol, ready: true};
}

/**
 * The full Kelly share of equity to lose at the stop, for a two-outcome model fitted to R multiples: a win pays W
 * (the mean R of the winners), a loss costs L (the mean |R| of the losers), with frequencies p and q (a trade at
 * exactly 0R is neither and only dilutes p and q). Maximising p log(1 + fW) + q log(1 - fL) gives
 * f* = (pW - qL) / (W L (p + q)), which is p / L - q / W when there is no 0R trade.
 * @param {number[]} rs
 * @returns {number} Infinity with no loss, -Infinity with no win, NaN with neither
 */
function kellyFraction(rs) {
    const wins = rs.filter((r) => r > 0);
    const losses = rs.filter((r) => r < 0);
    if (losses.length === 0) {
        return wins.length > 0 ? Infinity : NaN;
    }
    if (wins.length === 0) {
        return -Infinity;
    }
    const p = wins.length / rs.length;
    const q = losses.length / rs.length;
    const W = wins.reduce((a, b) => a + b, 0) / wins.length;
    const L = -losses.reduce((a, b) => a + b, 0) / losses.length;
    return (p * W - q * L) / (W * L * (p + q));
}

/**
 * The capped fractional Kelly risk from the closed trades. Warm-up: fewer than minTrades closed trades gives null.
 * @param {number[]} rs - R multiples of closed trades, oldest first
 * @param {Object} cfg - resolved kelly
 * @returns {{riskPct: (number|null), full: number, trades: number}}
 */
function kellyRisk(rs, cfg) {
    const window = rs.slice(Math.max(0, rs.length - cfg.lookbackTrades));
    if (window.length < cfg.minTrades) {
        return {riskPct: null, full: NaN, trades: window.length};
    }
    const full = kellyFraction(window);
    const f = cfg.fraction * full;
    const riskPct = isNaN(f) ? cfg.minRiskPct : Math.min(cfg.maxRiskPct, Math.max(cfg.minRiskPct, f));
    return {riskPct: riskPct, full: full, trades: window.length};
}

/**
 * The share of equity this trade may lose at its stop: base (Kelly when warmed up, else riskPct) times the volatility
 * scale (1 until warmed up), never above MAX_RISK_PCT.
 * @param {Object} i
 * @param {number} i.baseRiskPct - riskPct, already capped at MAX_RISK_PCT
 * @param {Object} i.config - resolved riskSizing
 * @param {Array<Object>} i.closedBars - closed HTF bars, oldest first
 * @param {number[]} i.tradeRs - R multiples of closed trades, oldest first
 * @returns {{riskPct: number, base: number, kelly: (Object|null), vol: (Object|null)}}
 */
function riskFraction({baseRiskPct, config, closedBars, tradeRs}) {
    const kelly = config.kelly ? kellyRisk(tradeRs, config.kelly) : null;
    const vol = config.volTarget ? volScale(closedBars, config.volTarget) : null;
    const base = kelly && kelly.riskPct !== null ? kelly.riskPct : baseRiskPct;
    const riskPct = Math.min(MAX_RISK_PCT, base * (vol ? vol.scale : 1));
    return {riskPct: riskPct, base: base, kelly: kelly, vol: vol};
}

/**
 * The R multiple of a closed trade: its equity change over the equity at its start, over the share of equity it
 * risked at its stop. NaN when a figure is missing.
 */
function tradeR({pnl, startEquity, riskFraction: fraction}) {
    if (!(isNum(pnl) && isNum(startEquity) && startEquity > 0 && isNum(fraction) && fraction > 0)) {
        return NaN;
    }
    return pnl / startEquity / fraction;
}

module.exports = {DEFAULTS, resolveRiskSizing, assertRiskSizing, logReturnVol, volScale, kellyFraction, kellyRisk,
    riskFraction, tradeR};
