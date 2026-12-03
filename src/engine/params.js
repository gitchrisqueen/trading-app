/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// One parameters object for the strategy and the order side. Every number or switch the rules used to hard-code
// is named here. Each default is the value the code used before the engine was split into modules (task T17),
// not the value the spec asks for: later tasks change defaults, this file only names them.
//
// TradingLogic keeps one mutable copy (`tl.params`). Its old public fields (`tl.minRewardRiskRatio`,
// `tl.tickValue`, ...) read and write that copy, so there is one source of truth.

const DEFAULT_PARAMS = Object.freeze({
    // --- Candles and zones ---
    // A bar is exciting when its body is more than this fraction of its range; otherwise it is boring
    excitingBodyFraction: 0.5,
    // Fewest boring bars that make a base
    baseMinSize: 2,

    // --- Freshness ---
    // A zone stays fresh while price has crossed its edges at most this many times
    freshMaxTouches: 1,

    // --- Curve (HTF) ---
    // The range between supply and demand proximal lines is split into this many parts
    curveDivisions: 3,
    // HTF reward and risk before the first curve is determined
    initialHtfReward: 1,
    initialHtfRisk: 11,

    // --- Trend (ITF) ---
    // Pivot highs and pivot lows needed to name a trend
    pivotCount: 2,

    // --- Odds enhancers ---
    freshnessScoreFresh: 3, // touch count at or below freshnessFreshMaxTouches
    freshnessFreshMaxTouches: 1,
    freshnessScoreRetested: 1.5, // touch count equal to freshnessRetestedTouches
    freshnessRetestedTouches: 2,
    freshnessScoreStale: 0,
    strengthAngleStrong: 60, // degrees
    strengthScoreStrong: 2,
    strengthAngleMedium: 45, // degrees
    strengthScoreMedium: 1,
    strengthScoreWeak: 0,
    timeMaxBarsBest: 3,
    timeScoreBest: 2,
    timeMaxBarsGood: 6,
    timeScoreGood: 1,
    timeScoreSlow: 0,
    profitZoneRatioBest: 3,
    profitZoneScoreBest: 3,
    profitZoneRatioGood: 2,
    profitZoneScoreGood: 1.5,
    profitZoneScoreNone: 0,
    maxOddsEnhancerScore: 10,

    // --- Trade filter ---
    minRewardRiskRatio: 3,
    minOddsEnhancerScore: 7,

    // --- Sizing (T18) ---
    // 'spec': size from the stop distance, rounded down (src/engine/sizing.js positionSize).
    // 'legacy': the pre-T18 sizing, for A/B comparison in backtests only; refused unless runMode is 'backtest'.
    sizingMode: 'spec',
    // Share of the realised balance the loss at the stop may use. Above 0.02 (the hard cap) it is refused at start-up
    riskPct: 0.01,
    // Add the taker fee on the stop fill and the stop slippage to the risk
    includeCostsInRisk: true,
    // Stop slippage in ticks for the risk, used when the instrument spec carries none (the simulated broker's default)
    exitSlippageTicks: 2,
    // Notional over equity never above this; a larger size is cut to it
    maxLeverage: 3,
    // Legacy sizing and the tick-form helpers (getRiskInTicks, getTradeSize). Spec sizing reads the instrument spec.
    tickValue: 10, // USD
    minTickSize: 0.5, // USD
    contractMultiple: 10,
    minRiskMultiplier: 1,
    minLeverage: 0,
    legacyMaxLeverage: 100, // the old maxLeverage, used only by the legacy size multiplier
    maxAccountRiskPercent: 0.02, // legacy only
    leverageCapFraction: 0.75, // share of the exchange leverage the bot uses
    fallbackLeverage: 1, // when the position reports no leverage
    leverageFloor: 1,
    leverageDefaultMin: 1, // getLeverage() called without arguments
    leverageDefaultMax: 100,
    riskMultiplierDefaultOeScore: 5, // getRiskMultiplier() called without a score

    // --- Order management ---
    // A queued limit entry is placed once price is within this share of the reward from the entry
    queuedEntryReadyFraction: 1 / 3,
    // An open entry is cancelled once price has moved this share of the reward toward the target
    missedEntryCancelFraction: 2 / 3,
    // Trail stop step, in multiples of the bracket's risk
    trailStepR: 1,
    bracketReleaseGraceMs: 15000,
    finishedUidsLimit: 200,
    uidMaxLength: 64,
    uidSuffixReserve: 7, // '|' plus the order role appended to the uid

    // --- Data and instruments ---
    maxAPIBarInterval: 5000,
    historyMinutes: Object.freeze({
        HTF: 60 * 24 * 31 * 3, // 3 months
        ITF: 60 * 24 * 31, // 31 days
        LTF: 60 * 24 * 3, // 3 days
        other: 1
    }),
    // Zones (HTF and ITF) are read from this instrument; it is also the fallback for an unmapped timeframe
    zoneInstrument: 'BTC-PERPETUAL',
    // Timeframe presets per income level (minutes, or Deribit resolution strings)
    timeframePresets: Object.freeze({
        intraday: Object.freeze({HTF: 30, ITF: 5, LTF: 1}),
        hourly: Object.freeze({HTF: 60, ITF: 15, LTF: 5}),
        daily: Object.freeze({HTF: '1D', ITF: 180, LTF: 60})
    }),

    // --- Event queue ---
    maxEventQueueLength: 100,
    maxEventDurationMs: 60000
});

/**
 * A fresh, mutable parameters object: the defaults with the given overrides on top.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function createParams(overrides) {
    return Object.assign({}, DEFAULT_PARAMS, overrides || {});
}

module.exports = {DEFAULT_PARAMS, createParams};
