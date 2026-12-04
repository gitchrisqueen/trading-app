/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Position sizing. Pure functions. Moved from `src/tradinglogic.js` (task T17), rebuilt by T18.
//
// Two modes (params.sizingMode):
//   'spec'    (default) positionSize(): the size comes only from the stop distance, so the loss at the stop is
//             at most riskPct x equity (spec section 11.5). Round down always; below the minimum size, skip.
//   'legacy'  the old behaviour, kept for A/B comparison in backtests only: risk capped at one tick, size rounded
//             up, and a leverage multiplier with an inverted clamp. See legacyBracketSize(). validateSizingConfig()
//             refuses it unless the run is a backtest.
//
// Two contract forms, chosen by the instrument spec (`inverse`):
//   tick form     (linear, or tick-valued futures): units = floor(risk USD / loss per unit at the stop)
//   inverse form  (BTC-PERPETUAL, ETH-PERPETUAL: size in USD, P&L in the coin):
//                 USD = risk in coin / |1/entry - 1/stop|, rounded down to the contract step
// With params.includeCostsInRisk the loss at the stop also holds the taker fee on the stop fill and the slippage.

const {DEFAULT_PARAMS} = require('./params');

/** The most of the account one trade may lose (spec section 13). A larger riskPct is refused at start-up. */
const MAX_RISK_PCT = 0.02;
const SIZING_MODES = Object.freeze(['spec', 'legacy']);
const RUN_MODES = Object.freeze(['live', 'backtest']);

// Relative slack for float error in the final division, about 1e-9 of one step: 59,399.99999999999 must still
// give 59,400. It can lift a size by less than that relative amount and no more.
const STEP_EPS = 1e-9;

// ---------------------------------------------------------------------------------------------------------
// Configuration checks
// ---------------------------------------------------------------------------------------------------------

/**
 * Refuse a sizing mode that must not run in this run mode. Checked before every size, so a parameter changed
 * after start-up cannot switch a live run to legacy sizing.
 * @param {Object} p - parameters
 * @param {string} runMode - 'live' or 'backtest'
 * @throws {Error} naming the parameter
 */
function validateSizingMode(p, runMode) {
    if (!SIZING_MODES.includes(p.sizingMode)) {
        throw new Error(`sizingMode must be one of ${SIZING_MODES.join(', ')}, got ${JSON.stringify(p.sizingMode)}`);
    }
    if (!RUN_MODES.includes(runMode)) {
        throw new Error(`runMode must be one of ${RUN_MODES.join(', ')}, got ${JSON.stringify(runMode)}`);
    }
    if (p.sizingMode === 'legacy' && runMode !== 'backtest') {
        throw new Error('sizingMode "legacy" is for backtest comparison only: refused unless runMode is "backtest"');
    }
}

/**
 * Refuse a sizing configuration that must never run: the mode (validateSizingMode) and, in spec mode, a riskPct
 * above the hard cap or not above 0, or a maxLeverage not above 0. Called at construction and in init(). Before
 * each size a riskPct above the cap is clamped to it instead (positionSize), so an in-flight change cannot raise
 * the risk.
 * @param {Object} p - parameters
 * @param {string} runMode - 'live' or 'backtest'
 * @throws {Error} naming the parameter
 */
function validateSizingConfig(p, runMode) {
    validateSizingMode(p, runMode);
    if (p.sizingMode === 'spec') {
        if (!(typeof p.riskPct === 'number' && p.riskPct > 0)) {
            throw new Error(`riskPct must be a number above 0, got ${JSON.stringify(p.riskPct)}`);
        }
        if (p.riskPct > MAX_RISK_PCT) {
            throw new Error(`riskPct ${p.riskPct} is above the hard cap of ${MAX_RISK_PCT}`);
        }
        if (!(typeof p.maxLeverage === 'number' && p.maxLeverage > 0)) {
            throw new Error(`maxLeverage must be a number above 0, got ${JSON.stringify(p.maxLeverage)}`);
        }
    }
}

// ---------------------------------------------------------------------------------------------------------
// Instrument spec
// ---------------------------------------------------------------------------------------------------------

function isPositive(x) {
    return typeof x === 'number' && Number.isFinite(x) && x > 0;
}

/**
 * The sizing view of an instrument spec. Accepts the engine's own shape (it has `sizeStep`) or the backtest
 * spec of src/backtest/instruments.js (it has `contractSize`) and returns a frozen
 * {inverse, tickSize, tickValue, sizeStep, minSize, takerFee, settlementCurrency, quoteSettled, slippageTicks}.
 *   - inverse: size is in USD, P&L in the coin; sizeStep and minSize are USD (the contract size).
 *   - linear: size is in base units, P&L in the quote currency; tickValue is quote currency per tick per unit.
 *   - tickValue: for the tick form, the money one contract gains or loses per tick; pointValue = tickValue / tickSize.
 *   - quoteSettled: equity is already in USD-like money (linear contract settled in the quote currency).
 * There are no defaults for the instrument facts: a missing or malformed field is an error.
 * @param {Object} raw
 * @returns {Readonly<Object>}
 * @throws {Error}
 */
function normalizeSizingSpec(raw) {
    if (!raw || typeof raw !== 'object') {
        throw new Error('instrument spec must be an object');
    }
    const inverse = raw.inverse === true;
    const fromBacktest = raw.sizeStep === undefined;
    const sizeStep = fromBacktest ? raw.contractSize : raw.sizeStep;
    const out = {
        inverse: inverse,
        tickSize: raw.tickSize,
        // A backtest spec has no tick value: a linear contract is sized in base units, so a tick is worth tickSize.
        // An engine-shaped linear spec must give it: a default would size a futures contract 50x too large.
        tickValue: raw.tickValue !== undefined ? raw.tickValue : ((fromBacktest || inverse) ? raw.tickSize : undefined),
        sizeStep: sizeStep,
        minSize: raw.minSize !== undefined ? raw.minSize : sizeStep,
        takerFee: raw.takerFee !== undefined ? raw.takerFee : 0,
        settlementCurrency: raw.settlementCurrency || 'BTC',
        quoteSettled: raw.quoteSettled !== undefined ? raw.quoteSettled === true : (fromBacktest && !inverse),
        slippageTicks: raw.slippageTicks
    };
    for (const field of ['tickSize', 'tickValue', 'sizeStep', 'minSize']) {
        if (!isPositive(out[field])) {
            throw new Error(`instrument spec ${field} must be a finite number above 0, ` +
                `got ${JSON.stringify(out[field])}`);
        }
    }
    if (!(typeof out.takerFee === 'number' && out.takerFee >= 0 && out.takerFee < 1)) {
        throw new Error(`instrument spec takerFee must be in [0, 1), got ${JSON.stringify(out.takerFee)}`);
    }
    if (out.slippageTicks !== undefined && !(Number.isFinite(out.slippageTicks) && out.slippageTicks >= 0)) {
        throw new Error(`instrument spec slippageTicks must be 0 or more, got ${JSON.stringify(out.slippageTicks)}`);
    }
    return Object.freeze(out);
}

// ---------------------------------------------------------------------------------------------------------
// Spec sizing
// ---------------------------------------------------------------------------------------------------------

/**
 * Round down to a multiple of step. Never rounds up beyond float error (STEP_EPS).
 * @param {number} value
 * @param {number} step
 * @returns {number}
 */
function roundDownToStep(value, step) {
    return Math.floor(value / step + STEP_EPS) * step;
}

/**
 * Account balance in the settlement currency without the unrealised P&L of open trades: the connector's total
 * less the floating P&L of every open position in that currency (a portfolio run holds one per instrument).
 * A position in another currency is left out. A position in this currency that may be open (size not a known 0)
 * with a floating P&L that is not a number, as the exchange connector reports until it knows the position, gives
 * NaN for the whole balance: the unrealised part of the total is unknown, so never a partial sum.
 * @param {number} total - connector account total, settlement currency
 * @param {Object|Object[]} [positions] - the connector's position, or every open position it holds
 * @param {string} currency
 * @returns {number} NaN when the total, or the realised part of it, is not known
 */
function realisedBalance(total, positions, currency) {
    if (!Number.isFinite(total)) {
        return NaN;
    }
    const list = Array.isArray(positions) ? positions : [positions];
    let floating = 0;
    for (const position of list) {
        if (!position) {
            continue;
        }
        if (position.settlement_currency && position.settlement_currency !== currency) {
            continue;
        }
        if (Number.isFinite(position.floating_profit_loss)) {
            floating += position.floating_profit_loss;
        } else if (position.size !== 0) {
            return NaN;
        }
    }
    return total - floating;
}

/**
 * Size one trade from its stop. Returns the size and the numbers behind it. A size of 0 means skip the trade;
 * `reason` says why.
 *
 * @param {Object} i
 * @param {Object} i.spec - from normalizeSizingSpec
 * @param {number} i.entry - entry price
 * @param {number} i.stop - stop price (the stop buffer is already in it)
 * @param {number} i.equity - realised balance in the settlement currency (coin for the inverse form)
 * @param {number} i.equityUsd - the same balance in USD
 * @param {Object} [i.params] - riskPct, includeCostsInRisk, exitSlippageTicks, maxLeverage
 * @returns {{size: number, reason: (string|null), riskAmount: number, lossAtStop: number, notionalUsd: number,
 *            leverage: number, capped: boolean}} riskAmount and lossAtStop are in coin (inverse form) or USD
 */
function positionSize({spec, entry, stop, equity, equityUsd, params = DEFAULT_PARAMS}) {
    const skip = (reason, extra) => Object.assign(
        {size: 0, reason: reason, riskAmount: 0, lossAtStop: 0, notionalUsd: 0, leverage: 0, capped: false}, extra);

    if (!isPositive(entry) || !isPositive(stop)) {
        return skip(`entry ${entry} and stop ${stop} must be prices above 0`);
    }
    if (!isPositive(equity) || !isPositive(equityUsd)) {
        return skip(`equity is zero, unknown or stale (${equity}, ${equityUsd} USD): no trade`);
    }
    const riskPct = Math.min(params.riskPct, MAX_RISK_PCT);
    if (!isPositive(riskPct)) {
        return skip(`riskPct ${params.riskPct} must be above 0`);
    }
    if (!isPositive(params.maxLeverage)) {
        return skip(`maxLeverage ${params.maxLeverage} must be above 0`);
    }
    const distance = Math.abs(entry - stop);
    if (distance / spec.tickSize < 1 - 1e-9) {
        return skip(`stop is ${distance / spec.tickSize} ticks from the entry: less than one tick`);
    }

    // Where the stop really fills: slippage moves it against the trade
    const long = stop < entry;
    const slip = params.includeCostsInRisk ?
        (spec.slippageTicks !== undefined ? spec.slippageTicks : params.exitSlippageTicks) * spec.tickSize : 0;
    const fillStop = long ? stop - slip : stop + slip;
    if (!(fillStop > 0)) {
        return skip(`the stop fill (${fillStop}) is not above 0`);
    }
    const fee = params.includeCostsInRisk ? spec.takerFee : 0;

    // Loss at the stop for one unit of size, and the risk budget, in the same currency
    let perUnit;
    let riskAmount;
    let pointValue = spec.tickValue / spec.tickSize;
    if (spec.inverse) {
        // Long loses 1/stop - 1/entry coin per USD, short loses 1/entry - 1/stop: both |1/entry - 1/fillStop|.
        // The fee is a share of the coin value of the closed size: size / fillStop.
        perUnit = Math.abs(1 / entry - 1 / fillStop) + fee / fillStop;
        riskAmount = equity * riskPct;
    } else {
        perUnit = (Math.abs(entry - fillStop) / spec.tickSize) * spec.tickValue + fee * fillStop * pointValue;
        riskAmount = equityUsd * riskPct;
    }
    const raw = riskAmount / perUnit;
    if (!Number.isFinite(raw)) {
        return skip('the loss at the stop is not a finite number', {riskAmount: riskAmount});
    }

    // Separate hard check: notional over equity never above maxLeverage. Size does not come from this.
    const notionalPerUnit = spec.inverse ? 1 : entry * pointValue;
    const levCap = params.maxLeverage * equityUsd / notionalPerUnit;
    const capped = levCap < raw;
    const size = roundDownToStep(Math.min(raw, levCap), spec.sizeStep);
    if (size < spec.minSize) {
        return skip(`size ${Math.min(raw, levCap)} is below the minimum size ${spec.minSize}` +
            (capped ? ` after the ${params.maxLeverage}x leverage cap` : ''), {riskAmount: riskAmount, capped: capped});
    }
    const notionalUsd = size * notionalPerUnit;
    return {
        size: size, reason: null, riskAmount: riskAmount, lossAtStop: size * perUnit, notionalUsd: notionalUsd,
        leverage: notionalUsd / equityUsd, capped: capped
    };
}

// ---------------------------------------------------------------------------------------------------------
// Tick-form helpers (spec mode, cost-free, no leverage check): units = floor(risk / (risk ticks x tick value))
// ---------------------------------------------------------------------------------------------------------

/**
 * @param {number} distance - price distance from entry to stop
 * @param {number} tickSize
 * @returns {number} risk in ticks, not capped
 */
function getTickRisk(distance, tickSize) {
    return distance / tickSize;
}

/**
 * @param {number} riskTicks
 * @param {number} riskUSD
 * @param {number} tickValue
 * @param {number} sizeStep
 * @returns {number} rounded down to the step; 0 when the risk is not a positive number
 */
function getTickSize(riskTicks, riskUSD, tickValue, sizeStep) {
    const raw = riskUSD / (riskTicks * tickValue);
    return Number.isFinite(raw) && raw > 0 ? roundDownToStep(raw, sizeStep) : 0;
}

// ---------------------------------------------------------------------------------------------------------
// Legacy sizing (sizingMode 'legacy', backtest comparison only). Exactly the pre-T18 behaviour, defects included:
// risk is capped at the tick size, size rounds up, and the leverage clamp always gives 1x.
// ---------------------------------------------------------------------------------------------------------

/**
 * @param {number} risk - price distance from entry to stop
 * @param {number} minTickSize
 * @param {number} tickValue
 * @returns {number}
 */
function getRiskInTicks(risk, minTickSize, tickValue) {
    return Math.min(risk, minTickSize) / tickValue;
}

/**
 * Maximum account risk (USD) / (trade risk in ticks x tick value), rounded up to the contract multiple.
 * @param {number} riskInTicks
 * @param {number} maxAccountRiskUSD
 * @param {number} tickValue
 * @param {number} contractMultiple
 * @returns {number}
 */
function getTradeSize(riskInTicks, maxAccountRiskUSD, tickValue, contractMultiple) {
    let tradeSize = Math.floor(maxAccountRiskUSD / (riskInTicks * tickValue));
    let draftTS = isFinite(tradeSize) ? tradeSize : contractMultiple;
    return Math.ceil(draftTS / contractMultiple) * contractMultiple;
}

/**
 * @param {number} accountTotalUSD
 * @param {number} percent
 * @returns {number}
 */
function getMaxAccountRiskUSD(accountTotalUSD, percent) {
    return Math.max(accountTotalUSD * percent, 0);
}

/**
 * Account total in USD; a price that is not finite counts as 0.
 * @param {number} totalBTC
 * @param {number} price
 * @returns {number}
 */
function getAccountTotalUSD(totalBTC, price) {
    price = isFinite(price) ? price : 0;
    return totalBTC * price;
}

/**
 * Legacy leverage to use, from the position's leverage (inverted clamp: the result is 1 for any minDefault of 1 or
 * less).
 * @param {Object} position - the connector's position (reads `leverage`)
 * @param {number} minDefault
 * @param {number} max
 * @param {Object} [p] - parameters
 * @returns {number}
 */
function getLeverage(position, minDefault, max, p = DEFAULT_PARAMS) {
    let leverage = (position['leverage']) ? (position['leverage'] * p.leverageCapFraction) : p.fallbackLeverage;
    leverage = Math.max(p.leverageFloor, Math.min(minDefault, leverage));
    leverage = Math.min(max, leverage);
    return leverage;
}

/**
 * Legacy size multiplier from the odds-enhancer score and the leverage.
 * @param {number} oeScore
 * @param {number} leverage - from `getLeverage`
 * @param {Object} [p] - parameters
 * @returns {{riskMultiplier: number, oeScorePercentage: number, finalMaxLeverage: number}}
 */
function getRiskMultiplier(oeScore, leverage, p = DEFAULT_PARAMS) {
    let oeScorePercentage = oeScore / p.maxOddsEnhancerScore;
    let finalMaxLeverage = leverage * oeScorePercentage;
    let riskMultiplier = Math.max(p.minRiskMultiplier, Math.floor(finalMaxLeverage));
    return {riskMultiplier: riskMultiplier, oeScorePercentage: oeScorePercentage, finalMaxLeverage: finalMaxLeverage};
}

/**
 * The pre-T18 bracket size: size from the capped risk, times the leverage multiplier. Used only when
 * params.sizingMode is 'legacy'.
 * @param {Object} i
 * @param {number} i.risk - price distance from entry to stop
 * @param {number} i.maxAccountRiskUSD
 * @param {number} i.oeScore
 * @param {Object} i.position - the connector's position
 * @param {Object} i.params
 * @returns {number}
 */
function legacyBracketSize({risk, maxAccountRiskUSD, oeScore, position, params}) {
    const ticks = getRiskInTicks(risk, params.minTickSize, params.tickValue);
    const base = getTradeSize(ticks, maxAccountRiskUSD, params.tickValue, params.contractMultiple);
    const leverage = getLeverage(position, params.minLeverage, params.legacyMaxLeverage, params);
    return base * getRiskMultiplier(oeScore, leverage, params).riskMultiplier;
}

module.exports = {
    MAX_RISK_PCT, SIZING_MODES, RUN_MODES,
    validateSizingMode, validateSizingConfig, normalizeSizingSpec, positionSize, realisedBalance, roundDownToStep,
    getTickRisk, getTickSize,
    legacyBracketSize, getRiskInTicks, getTradeSize, getMaxAccountRiskUSD, getAccountTotalUSD, getLeverage,
    getRiskMultiplier
};
