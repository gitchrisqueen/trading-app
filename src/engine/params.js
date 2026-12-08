/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// One parameters object for the strategy and the order side. Every number or switch the rules used to hard-code
// is named here. T17 named each with the value the code used before the engine was split into modules; the rule
// tasks since (T18, T19, T22, ...) changed or added the defaults they own, each labelled where it comes from (a
// diagram, the md, or a research default, untested). docs/architecture.md lists them.
//
// TradingLogic keeps one mutable copy (`tl.params`). Its old public fields (`tl.minRewardRiskRatio`,
// `tl.tickValue`, ...) read and write that copy, so there is one source of truth.

const DEFAULT_PARAMS = Object.freeze({
    // --- Candles and zones ---
    // A bar is exciting when its body is more than this fraction of its range; otherwise it is boring
    excitingBodyFraction: 0.5,
    // Fewest boring bars that make a base (legacy zone detection only)
    baseMinSize: 2,
    // Zone detection (T19, spec sections 4, 4.3 and 5.1). 'spec' (default) or 'legacy' (the pre-T19 detection,
    // for backtest comparison only: TradingLogic.init refuses it outside a backtest)
    zoneDetection: 'spec',
    // Rally-Base-Rally and Drop-Base-Drop zones (research default: no image shows them)
    allowContinuation: false,
    // Fewest exciting candles in a leg-in and in a leg-out (research default, spec section 12 item 2)
    minLegInCandles: 1,
    minLegOutCandles: 1,
    // 'base_plus_first_legout' (research default) or 'entire_structure' (image1 wording), spec section 4.3
    distalSpan: 'base_plus_first_legout',
    // The only proximal rule image1 gives: the highest base body (demand), the lowest base body (supply)
    proximalMode: 'base_body',
    // A close more than this share of the zone height into the zone invalidates it (research default, 5.1)
    invalidateDepth: 0.5,
    // Invalidated zones kept per timeframe for logging (not traded)
    invalidatedZoneHistory: 50,
    // Variant V03 (src/engine/zonebreak.js, docs/variant-zone-break.md): `zoneTradeMode: 'break_retest'` trades the
    // retest of a fresh zone that broke instead of the reversal at it. Deliberately not a default here: absent means
    // 'reversal', so every parameter set and parameter hash without it is unchanged.

    // --- Freshness (T20, spec section 5) ---
    // 'spec' (default): count visits to the zone after its leg-out (src/engine/freshness.js). 'legacy': the count
    // before T20 (crossings of the zone's wick range, a wick-only touch missed), kept for backtest comparison
    // only: TradingLogic.init refuses it outside a backtest.
    freshnessRules: 'spec',
    // What makes a bar part of a visit: 'wick' (the whole bar, high to low, overlaps the zone; research default,
    // image29 draws the retracements at the proximal line and gives no wick or body rule) or 'body' (only the
    // open-to-close body overlaps it)
    freshnessTouch: 'wick',
    // A zone is fresh for the curve while its visits are at most this many. 0: only a zone price has not come back
    // to is fresh (spec section 12 item 9, research default); a zone scored 1.5 is not fresh. Spec rules only
    freshMaxVisits: 0,
    // Legacy rules only: a zone stays fresh while price has crossed its edges at most this many times
    freshMaxTouches: 1,

    // --- Context rules (curve, trend and the decision table; task T22) ---
    // 'spec': nearest fresh zones, price outside the range is High or Low, tolerance for equal pivots, an unknown
    // curve or trend means Wait, and the table reads the LTF zone in every cell (research default for the zone
    // timeframe, untested). 'legacy': the behaviour before T22, kept for backtest comparison only. A live
    // start-up refuses it (assertContextRules).
    contextRules: 'spec',

    // --- Slow-trend gate (variant V02, src/engine/slowtrend.js, docs/variant-slow-trend.md) ---
    // `slowTrendGate: 'on'` blocks a zone trade against the slow trend. It is deliberately not a default here: absent
    // means off, so every parameter set and parameter hash without it is unchanged.

    // --- Curve (HTF) ---
    // The range between supply and demand proximal lines is split into this many parts
    curveDivisions: 3,
    // HTF reward and risk before the first curve is determined
    initialHtfReward: 1,
    initialHtfRisk: 11,

    // --- Trend (ITF) ---
    // Pivot highs and pivot lows needed to name a trend
    pivotCount: 2,
    // Bars on each side of a pivot in 'spec' mode, whatever the timeframe preset (image7; the count is a research
    // default, untested). 'legacy' mode uses the HTF-to-ITF ratio minus one.
    pivotLen: 2,
    // Two pivots are "relatively equal" (image35) when they differ by at most this many ATRs (research default,
    // untested)
    equalToleranceAtr: 0.25,
    // ATR period and smoothing (research default 14, simple average of true range; untested)
    atrPeriod: 14,
    atrSmoothing: 'simple',

    // --- Odds enhancers (T21, spec section 9) ---
    // 'spec' (default): the four enhancers score the ENTRY zone (strength and time are measured once, when the zone
    // is detected), strength is the leg-out range in ATRs, the profit zone is the reward of this trade in units of its
    // risk, and the minimum score is `minOddsEnhancerScore`. 'legacy': exactly the scoring before T21 (the opposing
    // zone is scored, strength is an angle, the profit zone is the one HTF number, the minimum is
    // `legacyMinOddsEnhancerScore`), kept for backtest comparison only: the constructor and `init` refuse it outside a
    // backtest.
    scoringRules: 'spec',
    // Freshness scores (image29). Under the legacy freshness rules the touch count is scored with the counts below
    freshnessScoreFresh: 3, // touch count at or below freshnessFreshMaxTouches
    freshnessFreshMaxTouches: 1,
    freshnessScoreRetested: 1.5, // touch count equal to freshnessRetestedTouches
    freshnessRetestedTouches: 2,
    freshnessScoreStale: 0,
    // Strength, spec scoring: leg-out range over ATR(atrPeriod) read at the last base bar. Image24 has no numbers, so
    // both thresholds are research defaults (spec section 13: strength_best_atr, strength_good_atr), untested
    strengthBestAtr: 1.5, // at or above: strengthScoreStrong
    strengthGoodAtr: 1.0, // at or above: strengthScoreMedium
    strengthScoreStrong: 2,
    strengthScoreMedium: 1,
    strengthScoreWeak: 0,
    // Strength, legacy scoring only: an angle in degrees (the md gives 60 and 45; the engine could not compute it)
    strengthAngleStrong: 60,
    strengthAngleMedium: 45,
    // Time in base (md, image31): base candles at or below timeMaxBarsBest score timeScoreBest, and so on
    timeMaxBarsBest: 3,
    timeScoreBest: 2,
    timeMaxBarsGood: 6,
    timeScoreGood: 1,
    timeScoreSlow: 0,
    // Profit zone (image17): reward over risk at or above profitZoneRatioBest scores 3, at or above
    // profitZoneRatioGood scores 1.5 (exactly 2 is Good, spec section 12 item 16), else 0
    profitZoneRatioBest: 3,
    profitZoneScoreBest: 3,
    profitZoneRatioGood: 2,
    profitZoneScoreGood: 1.5,
    profitZoneScoreNone: 0,
    maxOddsEnhancerScore: 10,

    // --- Trade filter ---
    minRewardRiskRatio: 3,
    // Minimum odds-enhancer score (spec `min_score`). The md gives no number: 8 is a research default, untested.
    // Spec scoring only; legacy scoring uses legacyMinOddsEnhancerScore.
    minOddsEnhancerScore: 8,
    // 'threshold' (default): a score of minOddsEnhancerScore or more takes a limit entry. 'seiden': a score of
    // seidenLimitMinScore or more takes a limit entry, one of seidenConfirmMinScore or more (and under the limit
    // score) takes a confirmation entry, anything lower is skipped. The seiden numbers come from a six-factor sheet,
    // not from the four-factor maximum of 10: research defaults, untested.
    scoreMode: 'threshold',
    seidenLimitMinScore: 9,
    seidenConfirmMinScore: 8,
    // The fixed minimum before T21 (no stated basis). Legacy scoring only.
    legacyMinOddsEnhancerScore: 7,

    // --- Sizing (T18) ---
    // 'spec': size from the stop distance, rounded down (src/engine/sizing.js positionSize).
    // 'legacy': the pre-T18 sizing, for A/B comparison in backtests only; refused unless the engine's
    // backtest option is true.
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

    // --- Entries and exits (T23, src/engine/exits.js; spec sections 10, 11.2 to 11.4) ---
    // 'spec': the rules below. 'legacy': the behaviour before T23 (stop on the distal line, target at the opposing
    // zone, stop stepped by trailStepR, entry cancelled at missedEntryCancelFraction), kept for backtest comparison
    // only. A live start-up refuses it (assertExitRules in src/engine/exits.js).
    exitRules: 'spec',
    // 'plan1' (breakeven at 2R, target 3R), 'plan2' (breakeven at 1R, target 2R) or 'zone_target' (the spec's
    // `opposing_zone`: target at the opposing zone's proximal line, no breakeven). Plan #1 is the provisional default
    // (decision D2); the choice is untested.
    exitPlan: 'plan1',
    // Overrides of the plan's breakeven and take-profit levels in R; null keeps the plan's values
    breakevenAtR: null,
    takeProfitAtR: null,
    // 'off' or 'technical' (image20). Off by default (spec section 11.4)
    // 'structure' (variant V08a, docs/exit-engineering.md) trails the newest confirmed LTF swing pivot. The V08a time
    // stop, `timeStopBars`, is deliberately not a key here: missing means 0 (off), so recorded parameters stay as
    // they were for runs without it
    trailMode: 'off',
    // 'limit' (a resting limit at the proximal line) or 'confirmation' (a market order on the close of the first LTF
    // bar that closes back across the proximal line). Limit is a research default, untested
    entryMode: 'limit',
    // A confirmation (market) entry is not sent when price is more than this many R worse than the confirming
    // close: the size, stop and target were set from that close (research default, untested)
    confirmationMaxSlipR: 0.25,
    // The limit sits this many ticks before the proximal line, toward price (research default 0, untested)
    entryOffsetTicks: 0,
    // Stop beyond the distal line by max(stopBufferTicks x tick, stopBufferAtr x ATR) (research default, untested)
    stopBufferTicks: 2,
    stopBufferAtr: 0.1,
    // A stop is only moved to a price at least this many ticks from the current price (research default, untested)
    minStopDistanceTicks: 2,
    // An unfilled entry is cancelled once price has moved this share of the reward toward the target (spec item 25,
    // research default, untested)
    missedEntryFraction: 1 / 3,

    // --- Order management ---
    // A queued limit entry is placed once price is within this share of the reward from the entry
    queuedEntryReadyFraction: 1 / 3,
    // Legacy exit rules only: an open entry is cancelled once price has moved this share of the reward either way
    missedEntryCancelFraction: 2 / 3,
    // Legacy exit rules only: trail stop step, in multiples of the bracket's risk
    trailStepR: 1,
    bracketReleaseGraceMs: 15000,
    finishedUidsLimit: 200,
    uidMaxLength: 64,
    uidSuffixReserve: 7, // '|' plus the order role appended to the uid

    // --- Data and instruments ---
    maxAPIBarInterval: 5000,
    // History loaded at start for a custom timeframe triple, and under marketSetup 'legacy'. A named preset brings its
    // own windows (src/engine/market.js, historyDaysFor).
    historyMinutes: Object.freeze({
        HTF: 60 * 24 * 31 * 3, // 3 months
        ITF: 60 * 24 * 31, // 31 days
        LTF: 60 * 24 * 3, // 3 days
        other: 1
    }),

    // --- Market setup (T25; src/engine/market.js) ---
    // 'spec': one instrument for market data on every timeframe, for zones and for every order (decision D1), and the
    // timeframe preset below. 'legacy': zones from `instrument`, orders to the most liquid dated future, and the
    // Daily / 180 / 60 set, for backtest comparison only. A live start-up refuses it (assertMarketSetup).
    marketSetup: 'spec',
    // The instrument, which the connector must list
    instrument: 'BTC-PERPETUAL',
    // 'daily' (Daily, 60, 15), 'hourly' (60, 15, 5), 'weekly' (Weekly, Daily, weeklyLtfMinutes), 'monthly' (Monthly,
    // Weekly, Daily), or a custom {HTF, ITF, LTF}. Weekly and monthly are refused at start-up until bars that large
    // can be supplied.
    timeframePreset: 'daily',
    // The weekly preset's LTF in minutes: 240 or 60 (spec parameter weekly_ltf_minutes)
    weeklyLtfMinutes: 240,

    // --- Event queue ---
    maxEventQueueLength: 100,
    maxEventDurationMs: 60000,

    // --- Risk limits (T24; src/engine/risklimits.js, docs/risk-limits.md). Research defaults, untested ---
    maxDailyLossPct: 0.03, // realised + unrealised loss since the day's start, share of start-of-day equity: pause
    dayStartHourUtc: 8, // the trading day starts at this hour UTC (Deribit's daily candle opens at 08:00 UTC)
    maxDrawdownPct: 0.15, // equity this share below its high-water mark: halt
    maxOpenPositions: 1, // positions and active brackets
    maxOpenRiskPct: 0.02, // sum of the open trades' loss at the stop, share of equity
    lossStreakLimit: 5, // losing trades in a row that pause entries
    lossStreakPauseMs: 24 * 60 * 60 * 1000,
    maxHandlerErrors: 5, // failed event handlers within handlerErrorWindowMs: halt
    handlerErrorWindowMs: 10 * 60 * 1000,
    maxHandlerStuckMs: 3 * 60 * 1000, // one event handler running this long (real time): halt
    maxFailedCloses: 5, // close or cancel attempts failing in a row: halt
    closeRetryBaseMs: 1000, // backoff after a failed close or cancel, doubling per failure
    closeRetryMaxMs: 60000,
    maxEquityAgeMs: 60000, // an exchange equity older than this is unknown: entries are refused
    flattenOnHalt: false // also close open positions at market on a halt
});

// The `ota` score mode's parameters (issue #421, docs/plans/ota-core-alignment.md section 7). Deliberately NOT in
// DEFAULT_PARAMS: a key added there changes every parameter hash and so every recorded config. Absent means these
// values, read through `otaParam`; pass an override to change one.
const OTA_DEFAULTS = Object.freeze({
    // P1: a score of this or more takes a limit entry
    otaLimitMinScore: 9,
    // P2: a score of this or more (and under the limit score) takes a confirmation entry; 7 is no trade
    otaConfirmMinScore: 8,
    // P3: most base candles that still score the time point (rule 1.5)
    otaTimeMaxBars: 6,
    // Rule 1.2: reward over risk that scores 2 points (the source's 3:1)
    otaProfitFullR: 3,
    // P4: reward over risk that scores 1 point
    otaProfitPartR: 2
});

/**
 * One ota parameter: the one in `p` when it is set, else its default.
 * @param {Object} p - parameters
 * @param {string} name - a key of OTA_DEFAULTS
 * @returns {number}
 */
function otaParam(p, name) {
    return p && p[name] !== undefined ? p[name] : OTA_DEFAULTS[name];
}

const CONTEXT_RULES = Object.freeze(['spec', 'legacy']);

/**
 * Refuse a context-rules mode that is unknown, or 'legacy' outside a backtest. Called at construction and at the
 * live start-up (`init`), so a bot cannot trade live on the pre-T22 rules.
 * @param {Object} params
 * @param {boolean} isBacktest
 * @throws {Error}
 */
function assertContextRules(params, isBacktest) {
    if (!CONTEXT_RULES.includes(params.contextRules)) {
        throw new Error(`contextRules must be one of ${CONTEXT_RULES.join(', ')}; got ${params.contextRules}`);
    }
    if (params.contextRules === 'legacy' && !isBacktest) {
        throw new Error("contextRules 'legacy' is for backtest comparison only: refused outside a backtest");
    }
}

/**
 * A fresh, mutable parameters object: the defaults with the given overrides on top.
 * @param {Object} [overrides]
 * @returns {Object}
 */
function createParams(overrides) {
    return Object.assign({}, DEFAULT_PARAMS, overrides || {});
}

/** Zone detections (`zoneDetection`, task T19). 'legacy' is the pre-T19 detection, kept for backtests only. */
const ZONE_DETECTIONS = Object.freeze(['spec', 'legacy']);

/**
 * Throws unless the zone detection may run here: 'spec' always; 'legacy' only in a backtest (the same rule as
 * `assertContextRules`).
 * @param {Object} params
 * @param {boolean} isBacktest
 */
function assertZoneDetection(params, isBacktest) {
    if (!ZONE_DETECTIONS.includes(params.zoneDetection)) {
        throw new Error(`zoneDetection must be one of ${ZONE_DETECTIONS.join(', ')}; got ${params.zoneDetection}`);
    }
    if (params.zoneDetection === 'legacy' && !isBacktest) {
        throw new Error("zoneDetection 'legacy' is for backtest comparison only: refused outside a backtest");
    }
}

/** Freshness rules (`freshnessRules`, task T20). 'legacy' is the pre-T20 count, kept for backtests only. */
const FRESHNESS_RULES = Object.freeze(['spec', 'legacy']);
/** What counts as touching a zone (`freshnessTouch`, task T20). */
const FRESHNESS_TOUCHES = Object.freeze(['wick', 'body']);

/**
 * Throws unless the freshness setting may run here: a known `freshnessRules` and `freshnessTouch`, and 'spec'
 * always; 'legacy' only in a backtest (the same rule as `assertZoneDetection`).
 * @param {Object} params
 * @param {boolean} isBacktest
 */
function assertFreshnessRules(params, isBacktest) {
    if (!FRESHNESS_RULES.includes(params.freshnessRules)) {
        throw new Error(`freshnessRules must be one of ${FRESHNESS_RULES.join(', ')}; got ${params.freshnessRules}`);
    }
    if (!FRESHNESS_TOUCHES.includes(params.freshnessTouch)) {
        throw new Error(`freshnessTouch must be one of ${FRESHNESS_TOUCHES.join(', ')}; got ${params.freshnessTouch}`);
    }
    if (!(Number.isInteger(params.freshMaxVisits) && params.freshMaxVisits >= 0)) {
        throw new Error('freshMaxVisits must be an integer of 0 or more');
    }
    if (params.freshnessRules === 'legacy' && !isBacktest) {
        throw new Error("freshnessRules 'legacy' is for backtest comparison only: refused outside a backtest");
    }
}

/** Scoring rules (`scoringRules`, task T21). 'legacy' is the pre-T21 scoring, kept for backtests only. */
const SCORING_RULES = Object.freeze(['spec', 'legacy']);
/** How the minimum score decides the entry (`scoreMode`, task T21). */
const SCORE_MODES = Object.freeze(['threshold', 'seiden', 'ota']);

/**
 * The start-up checks of `scoreMode: 'ota'` (spec rule 1.9 and open parameter P21), as `[holds, message]` pairs; none
 * for the other modes. The mode needs the spec scoring, freshness and exit rules, refuses Plan #2 (it is exempt from
 * the 3:1 minimum, which every ota trade must meet) and needs usable ota parameters.
 * @param {Object} params
 * @returns {Array<[boolean, string]>}
 */
function otaChecks(params) {
    if (params.scoreMode !== 'ota') {
        return [];
    }
    const limit = otaParam(params, 'otaLimitMinScore');
    const confirm = otaParam(params, 'otaConfirmMinScore');
    const full = otaParam(params, 'otaProfitFullR');
    const part = otaParam(params, 'otaProfitPartR');
    const bars = otaParam(params, 'otaTimeMaxBars');
    // P7 is not in OTA_DEFAULTS (its default lives in src/engine/otazones.js); absent is valid, a set value is checked
    const gap = params.otaStackGapFraction;
    return [
        [params.scoringRules === 'spec', "scoreMode 'ota' needs scoringRules 'spec'"],
        [params.freshnessRules === 'spec', "scoreMode 'ota' needs freshnessRules 'spec' (it counts visits)"],
        [params.exitRules === 'spec', "scoreMode 'ota' needs exitRules 'spec' (the confirmation entry and the 3:1 " +
            'minimum are part of them)'],
        [params.exitPlan !== 'plan2', "scoreMode 'ota' refuses exitPlan 'plan2': Plan #2 is exempt from the 3:1 " +
            'minimum that every ota trade must meet'],
        [Number.isFinite(limit) && Number.isFinite(confirm) && limit <= 10 && confirm >= 0 && limit > confirm,
            'otaLimitMinScore must be above otaConfirmMinScore, both from 0 to 10'],
        [Number.isInteger(bars) && bars >= 1, 'otaTimeMaxBars must be a whole number of 1 or more'],
        [Number.isFinite(full) && Number.isFinite(part) && part > 0 && full > part,
            'otaProfitFullR must be above otaProfitPartR, which must be above 0'],
        [gap === undefined || (Number.isFinite(gap) && gap >= 0),
            `otaStackGapFraction must be 0 or more; got ${gap}`]
    ];
}

/**
 * Throws unless the scoring setting may run here: a known `scoringRules` and `scoreMode`, a minimum score of 0 to 10,
 * thresholds in order, and 'spec' always; 'legacy' only in a backtest (the same rule as `assertFreshnessRules`).
 * @param {Object} params
 * @param {boolean} isBacktest
 */
function assertScoringRules(params, isBacktest) {
    // Each check is [holds, message]; the first that does not hold is thrown
    const checks = [
        [SCORING_RULES.includes(params.scoringRules),
            `scoringRules must be one of ${SCORING_RULES.join(', ')}; got ${params.scoringRules}`],
        [SCORE_MODES.includes(params.scoreMode),
            `scoreMode must be one of ${SCORE_MODES.join(', ')}; got ${params.scoreMode}`],
        [params.minOddsEnhancerScore >= 0 && params.minOddsEnhancerScore <= params.maxOddsEnhancerScore,
            `minOddsEnhancerScore must be between 0 and ${params.maxOddsEnhancerScore}`],
        [params.strengthGoodAtr > 0 && params.strengthBestAtr > params.strengthGoodAtr,
            'strengthBestAtr must be above strengthGoodAtr, which must be above 0'],
        [params.seidenLimitMinScore > params.seidenConfirmMinScore,
            'seidenLimitMinScore must be above seidenConfirmMinScore'],
        [params.scoringRules !== 'legacy' || isBacktest,
            "scoringRules 'legacy' is for backtest comparison only: refused outside a backtest"],
        ...otaChecks(params)
    ];
    const failed = checks.find(([holds]) => !holds);
    if (failed) {
        throw new Error(failed[1]);
    }
}

module.exports = {DEFAULT_PARAMS, OTA_DEFAULTS, otaParam, CONTEXT_RULES, ZONE_DETECTIONS, FRESHNESS_RULES,
    FRESHNESS_TOUCHES, SCORING_RULES, SCORE_MODES, createParams, assertContextRules, assertZoneDetection,
    assertFreshnessRules, assertScoringRules};
