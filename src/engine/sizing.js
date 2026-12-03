/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Position sizing: risk in ticks, trade size, account risk, leverage and the risk multiplier.
// Pure functions. Moved from `src/tradinglogic.js` (task T17) with the same results, known defects included:
// risk is capped at the tick size, size rounds up, and the leverage clamp always gives 1x (fixed by T18).

const {DEFAULT_PARAMS} = require('./params');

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
 * Leverage to use, from the position's leverage.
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
 * Size multiplier from the odds-enhancer score and the leverage.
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

module.exports = {
    getRiskInTicks, getTradeSize, getMaxAccountRiskUSD, getAccountTotalUSD, getLeverage, getRiskMultiplier
};
