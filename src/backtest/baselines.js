/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Baselines for a finished backtest run (docs/backtest-baselines.md): a random-entry null model and buy-and-hold.
 * Backtest analysis only: nothing here places an order or talks to an exchange.
 *
 * Random entry answers "is the entry rule worth anything, given the same stops, targets, costs and trade count?".
 * For each of N seeds it places as many trades as the strategy took (same long and short counts) at random times in
 * the run's date range, each with a stop distance and a target in R resampled from the strategy's own trades, and
 * exits them under the simulated broker's rules (docs/backtest-simbroker.md). The seeds give a distribution of
 * expectancy, profit factor and maximum drawdown in R, and the strategy is placed inside it.
 *
 * The exits are simulated by a direct bar scan (`simulateTrade`) that implements the SimBroker rules for a market
 * entry with a protective stop and a take-profit; the test file proves it equals the broker on random trades.
 * R is independent of position size (the planned risk scales with the amount entered), so trades are simulated per
 * unit of size and no sizing is applied, except for a futures run, whose draws are sized in whole contracts (the
 * run's rounding) so that one the run could not size is skipped (`contractsOf`).
 *
 * Buy-and-hold is measured over the same range, net of the same fees and funding setting.
 *
 * A run with no R-multiple trades (a trend position has no stop, so it has no R: every benchmark run) has no stop
 * distance to resample and no R to compare, so the random-entry baseline does not apply to it. It gets buy-and-hold
 * on the risk-based metrics instead (`riskBasedComparison`): daily returns, annualised volatility, the Sharpe ratio
 * with its standard error and the maximum drawdown, over the run's own daily points, with the metric code of
 * riskmetrics.js. The ledger is read in pieces (`readLedger`), so a multi-year run with funding history is read too.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HistoricalDataConnector = require('./historicalconnector');
const {buildTradeLog} = require('./tradelog');
const metrics = require('./metrics');
const {resolveSpec, takerFeeRate, readJson} = require('./report');
const futuresRun = require('./futuresrun');
const {rawStore} = require('./datedrun');
const {hashJson} = require('./runner');
const {summariseReturns} = require('./trials');
const {jsonArrayElements, JsonArrayHasher} = require('./jsonarray');
const {loadFundingSeries, HOUR_MS} = require('./fundinghistory');
const {computeRiskMetrics, equityPoints, seriesMetrics, lastClosedBar} = require('./riskmetrics');
const {DEFAULT_PARAMS} = require('../engine/params');
const {positionSize, normalizeSizingSpec} = require('../engine/sizing');

const {seededRandom, drawdownR, drawdownPct, expectancyR, profitFactorOf, quantile, stdev, wilson} = metrics;

const MINUTE_MS = 60000;
const EIGHT_HOURS_MS = 8 * 60 * 60 * 1000;
const EPS = 1e-9;                           // SimBroker's tolerance on a price level
const Z_975 = 1.959963984540054;
const DEFAULT_SEEDS = 1000;
const DEFAULT_MASTER_SEED = 1;
const MAX_DRAWS_PER_TRADE = 1000;
const DEFAULT_MAKER_FEE = 0.00015;          // SimBroker DEFAULT_MAKER_FEE (a legacy BTC-PERPETUAL config)
const FILL_RULES = ['trade_through', 'penetrate_n', 'touch'];
const RESTING_GAP_FILLS = ['limit', 'open'];
const ENTRY_FILLS = ['market', 'maker_open'];
const SECTION_START = '<!-- baselines:start -->';
const SECTION_END = '<!-- baselines:end -->';
const BASELINES_VERSION = 1;
// The risk-based metrics of fewer daily returns than this are a warning of their own
const FEW_DAILY_RETURNS = 30;
// What the metrics read from a funding row of the ledger; the rest of the row is dropped as it is read
const FUNDING_ROW_FIELDS = ['type', 'time', 'amount', 'equity', 'currency', 'instrument'];
const FUTURES_HOLD_REASON = 'The buy-and-hold rows are those of a coin-margined perpetual: a futures run has none ' +
    '(the futures pre-registration asks for random-entry baselines only).';
const RANDOM_ENTRY_REASONS = {
    no_trades: 'The run took no trade, so there is no trade count, stop distance or target to match.',
    no_r_trades: 'No trade of the run has an R multiple (a position placed without a stop has no planned risk, ' +
        'so no R), so there is no stop distance or target to resample and no R to compare.',
};
// The random runs' mean exposure may differ from the strategy's by this factor before a warning is raised
const EXPOSURE_RATIO = 1.5;

class BaselineError extends Error {
    constructor(message) {
        super(message);
        this.name = 'BaselineError';
    }
}

// ---------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------

/** First index in sorted `times` (array or typed array) whose value is >= t. */
function lowerBound(times, t) {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (times[mid] < t) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/** First index in sorted `values` whose value is > x. */
function upperBound(values, x) {
    let lo = 0;
    let hi = values.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (values[mid] <= x) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/** Index in `rolls` (sorted by `index`) of the first roll on a bar after bar `bar`. */
function firstRollAfter(rolls, bar) {
    let lo = 0;
    let hi = rolls.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (rolls[mid].index <= bar) {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    return lo;
}

/** A price that is `ticks` ticks from zero, without float noise (0.05 ticks give 2000.05, not 2000.0500000000002). */
function onTick(ticks, tick) {
    return Number((ticks * tick).toPrecision(12));
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);

// ---------------------------------------------------------------------------------------------------------
// Settings: the run's cost and fill rules
// ---------------------------------------------------------------------------------------------------------

/**
 * The cost settings of a CME futures run (docs/futures-run.md): a linear contract settled in USD, `contractSize` the
 * USD per point of one contract, a fee in USD per contract per side (`cmeFutures.feePerSideUsd`, the same for a market
 * and a resting fill) and the slippage in ticks (`broker.slippageTicks`). Both are stated by the config, never
 * defaulted (a futures run refuses a config without them). There is no funding and no rate fee: `makerFee`,
 * `takerFee` and `fundingRate8h` are not in these settings.
 */
function futuresCostSettings(config) {
    const spec = futuresRun.runSpec(config.cmeFutures.root);
    const b = config.broker || {};
    const fee = config.cmeFutures.feePerSideUsd;
    if (!(typeof fee === 'number' && Number.isFinite(fee) && fee >= 0)) {
        throw new BaselineError('A futures run states cmeFutures.feePerSideUsd, USD 0 or more');
    }
    if (!(typeof b.slippageTicks === 'number' && Number.isFinite(b.slippageTicks) && b.slippageTicks >= 0)) {
        throw new BaselineError('A futures run states broker.slippageTicks, 0 or more');
    }
    const settings = {
        instrument: spec.name,
        linear: true,
        settlementCurrency: 'USD',
        tickSize: spec.tickSize,
        contractSize: spec.contractSize,
        feePerSideUsd: fee,
        slippageTicks: b.slippageTicks,
        fillRule: b.fillRule || 'trade_through',
        penetrateTicks: b.penetrateTicks !== undefined ? b.penetrateTicks : 2,
        restingGapFill: b.restingGapFill || 'limit',
        sameBarMode: b.sameBarMode || 'pessimistic',
        fundingRate8h: 0,
    };
    checkFillSettings(settings);
    return settings;
}

/** The fill rule, the resting gap fill, the same-bar mode and the tick size must be ones the bar scan implements. */
function checkFillSettings(settings) {
    if (!FILL_RULES.includes(settings.fillRule)) {
        throw new BaselineError(`Unknown fillRule ${settings.fillRule}`);
    }
    if (!RESTING_GAP_FILLS.includes(settings.restingGapFill)) {
        throw new BaselineError(`Unknown restingGapFill ${settings.restingGapFill}`);
    }
    if (settings.sameBarMode !== 'pessimistic') {
        throw new BaselineError(`sameBarMode ${settings.sameBarMode} is not supported: the baselines implement the ` +
            'pessimistic same-bar rules only (docs/backtest-baselines.md)');
    }
    if (!(Number.isFinite(settings.tickSize) && settings.tickSize > 0)) {
        throw new BaselineError('The instrument has no usable tick size');
    }
}

/**
 * The fill and cost settings of a run, from its config, in the form the bar scan needs. Only what the scan
 * implements is accepted: an inverse contract (or a CME futures root, see `futuresCostSettings`) and SimBroker's
 * `pessimistic` same-bar mode.
 * @param {Object} config  the run manifest's normalised config
 * @param {Object} [venues]
 * @returns {Object}
 */
function costSettings(config, venues = HistoricalDataConnector.VENUES) {
    if (config.cmeFutures) {
        return futuresCostSettings(config);
    }
    const spec = resolveSpec(config, venues);
    if (!spec.inverse) {
        throw new BaselineError(`Instrument ${spec.name} is a linear contract: the baselines support inverse ` +
            'contracts only (the linear broker task is V01b)');
    }
    const inst = venues[config.venue].instruments.find(i => i.name === config.instrument);
    const b = config.broker || {};
    const pick = (opt, fallback) => {
        if (typeof opt === 'number') {
            return opt;
        }
        return opt && typeof opt === 'object' && typeof opt[spec.name] === 'number' ? opt[spec.name] : fallback;
    };
    const settings = {
        instrument: spec.name,
        settlementCurrency: spec.settlementCurrency,
        tickSize: inst.tickSize,
        contractSize: inst.contractSize,
        makerFee: pick(b.makerFee, typeof inst.makerFee === 'number' ? inst.makerFee : DEFAULT_MAKER_FEE),
        takerFee: takerFeeRate(config, spec),
        slippageTicks: b.slippageTicks !== undefined ? b.slippageTicks : 2,
        fillRule: b.fillRule || 'trade_through',
        penetrateTicks: b.penetrateTicks !== undefined ? b.penetrateTicks : 2,
        restingGapFill: b.restingGapFill || 'limit',
        sameBarMode: b.sameBarMode || 'pessimistic',
        fundingRate8h: pick(b.fundingRate8h, 0),
    };
    checkFillSettings(settings);
    return settings;
}

// ---------------------------------------------------------------------------------------------------------
// The strategy's trades: counts, the resampling pools and the time limit
// ---------------------------------------------------------------------------------------------------------

/**
 * What the random baseline takes from the strategy's trades: the number of trades per side, a pool of
 * {stopFrac, targetR} per side, and the time limit.
 *   stopFrac: |planned entry - planned stop| / planned entry (a share of the price, so a stop distance carries over
 *             to a random time at another price level);
 *   targetR:  |planned target - planned entry| / |planned entry - planned stop| (reward in price-R).
 * Only trades with an R multiple are counted (the trades in the metrics).
 * @returns {{n: number, longs: number, shorts: number, pools: Object, poolSize: number, maxHoldMinutes: ?number,
 *            warnings: Array<string>}}
 */
function strategyProfile(trades, options = {}) {
    const rows = trades.filter(t => Number.isFinite(t.r_multiple));
    const longs = rows.filter(t => t.side === 'long');
    const shorts = rows.filter(t => t.side === 'short');
    const warnings = [];
    const poolOf = (list) => list.filter(t => t.planned_entry > 0 && t.planned_stop > 0 && t.planned_target > 0 &&
        t.planned_entry !== t.planned_stop).map(t => {
        const risk = Math.abs(t.planned_entry - t.planned_stop);
        return {stopFrac: risk / t.planned_entry, targetR: Math.abs(t.planned_target - t.planned_entry) / risk};
    });
    const pools = {long: poolOf(longs), short: poolOf(shorts)};
    const all = pools.long.concat(pools.short);
    if (rows.length > 0 && all.length === 0) {
        throw new BaselineError('None of the strategy\'s trades has a planned entry, stop and target: there is ' +
            'nothing to resample a stop distance and a target from');
    }
    for (const [side, list] of [['long', longs], ['short', shorts]]) {
        if (list.length > 0 && pools[side].length === 0) {
            pools[side] = all;
            warnings.push(`None of the ${list.length} ${side} trades has a planned stop and target: their stop ` +
                'distances and targets are resampled from the other side.');
        }
    }
    const unplanned = rows.length - all.length;
    if (unplanned > 0) {
        warnings.push(`${unplanned} of ${rows.length} trades have no planned entry, stop and target and add nothing ` +
            'to the resampling pools (they still count toward the trade count).');
    }
    if (all.length > 0 && all.length < 10) {
        warnings.push(`Only ${all.length} trade${all.length === 1 ? '' : 's'} to resample stop distances and targets ` +
            'from: the baseline draws from very few distinct values.');
    }
    let maxHold = null;
    if (options.maxHoldMinutes !== undefined) {
        maxHold = options.maxHoldMinutes;          // null: no limit; a number: that many minutes
    } else {
        const held = rows.filter(t => !t.open_at_end && Number.isFinite(t.holding_minutes))
            .map(t => t.holding_minutes);
        maxHold = held.length ? Math.max(...held) : null;
    }
    if (maxHold !== null) {
        maxHold = Math.max(1, maxHold);
    }
    return {n: rows.length, longs: longs.length, shorts: shorts.length, pools: pools, poolSize: all.length,
        maxHoldMinutes: maxHold, warnings: warnings};
}

// ---------------------------------------------------------------------------------------------------------
// One trade: the bar scan
// ---------------------------------------------------------------------------------------------------------

/**
 * The context a scan needs: the bars, the settings, the decision bars a random trade may start from, the time limit
 * and the entry model.
 * @param {Object} input
 * @param {{time, open, high, low, close, length}} input.bars   columns, as the bar store returns them
 * @param {Object} input.settings                              from costSettings
 * @param {?number} [input.maxHoldMinutes]                     null or absent: no time limit
 * @param {string} [input.entryFill='market']                  'market' or 'maker_open' (see simulateTrade)
 * @param {Array<{index, shift, oldPrice, newPrice}>} [input.rolls]  a futures run's rolls, by the index of the first
 *        bar of the new contract (see `loadFuturesBars`); only a linear contract has any
 * @param {{equityUsd: number, riskPct: number}} [input.sizing]  a futures run's account and risk share: a draw is sized
 *        in whole contracts as the run sizes a trade and one that sizes to zero is skipped (see `contractsOf`).
 *        Absent: no sizing, every draw stands (R does not depend on the size)
 */
function buildContext({bars, settings, maxHoldMinutes = null, entryFill = 'market', rolls = [], sizing = null}) {
    if (!ENTRY_FILLS.includes(entryFill)) {
        throw new BaselineError(`entryFill must be one of ${ENTRY_FILLS.join(', ')}`);
    }
    if (rolls.length > 0 && !settings.linear) {
        throw new BaselineError('Rolls belong to a futures run: an inverse contract has none');
    }
    if (sizing && !settings.linear) {
        throw new BaselineError('Whole-contract sizing belongs to a futures run: an inverse contract has none');
    }
    if (sizing && !(Number.isFinite(sizing.equityUsd) && sizing.equityUsd > 0 && Number.isFinite(sizing.riskPct) &&
        sizing.riskPct > 0)) {
        throw new BaselineError('Whole-contract sizing needs the run\'s startingEquity (USD, above 0) and a risk ' +
            'share above 0: the draws are sized on them');
    }
    const rollIndexes = new Set(rolls.map(r => r.index));
    const eligible = [];
    // A decision on the close of bar d is filled on bar d + 1, which must follow it with no gap in the data and
    // trade the same contract: a decision on one contract's close is not filled on the next one's open
    for (let d = 0; d + 1 < bars.length; d++) {
        if (bars.time[d + 1] - bars.time[d] === MINUTE_MS && !rollIndexes.has(d + 1)) {
            eligible.push(d);
        }
    }
    return {
        time: bars.time, open: bars.open, high: bars.high, low: bars.low, close: bars.close, length: bars.length,
        settings: settings, eligible: Int32Array.from(eligible), entryFill: entryFill,
        capMs: maxHoldMinutes === null || maxHoldMinutes === undefined ? null : maxHoldMinutes * MINUTE_MS,
        rolls: rolls.slice().sort((a, b) => a.index - b.index),
        sizing: sizing ? Object.freeze({equityUsd: sizing.equityUsd, riskPct: sizing.riskPct}) : null,
    };
}

/**
 * The whole contracts the run would trade for a planned entry and stop: the engine's own `positionSize` (spec mode,
 * USD account) with the run's per-contract fee as a share of the notional at the decision close, the stop slippage,
 * the leverage cap and the risk share, on a fixed account (`ctx.sizing.equityUsd`, the run's deposit). It rounds down
 * to whole contracts and gives 0 when that is below one, the draw the run would not take.
 * The run sizes from its account as it stands at the entry; a fixed deposit is exact while the account is near its
 * deposit and the size is far above one contract (USD 1,000,000 and ES: tens of contracts), and says so otherwise.
 */
function contractsOf(ctx, entry, stop, mark) {
    const st = ctx.settings;
    const spec = normalizeSizingSpec({inverse: false, tickSize: st.tickSize, contractSize: st.contractSize,
        takerFee: st.feePerSideUsd / (st.contractSize * mark), slippageTicks: st.slippageTicks,
        settlementCurrency: 'USD'});
    const params = Object.assign({}, DEFAULT_PARAMS, {riskPct: ctx.sizing.riskPct});
    const r = positionSize({spec, entry, stop, equity: ctx.sizing.equityUsd, equityUsd: ctx.sizing.equityUsd, params});
    return Math.round(r.size / st.contractSize);
}

/**
 * Simulate one random trade on the bars, with the SimBroker rules (docs/backtest-simbroker.md). Per unit of size.
 *
 * The decision is taken at the close of bar `d`; that close is the planned entry price E. Stop and target are fixed
 * from E: stop = E -/+ stopFrac x E (to the tick, at least one tick), target = E +/- targetR x the stop distance.
 *   - Entry (`market`): a market order, eligible on bar d + 1; it fills at that bar's open plus (buy) or minus (sell)
 *     `slippageTicks` ticks, at the taker rate. `maker_open` (a bound, not a broker rule): the open itself at the
 *     maker rate, no slippage; it gives the random trade a better entry than any broker fill.
 *   - The stop and target are placed once the entry fills. On the entry bar only the stop can fill: when the bar traded
 *     at or through it, at the stop price less (long) or plus (short) the slippage; when the bar opened at or through
 *     it, at the open less or plus the slippage (issue #197). A target never fills on the entry bar.
 *   - On a later bar the stop comes before the target. A stop fills at the worse of the stop and the open (when the
 *     bar opens through it), then the slippage, at the taker rate. The target is a resting limit and fills when the
 *     bar trades through it by the fill rule's depth, at its own price, at the maker rate; when the bar opens
 *     through it, a limit that was marketable on arrival (the entry bar closed at or beyond the target) takes
 *     liquidity at the open less the slippage, never worse than its price, at the taker rate; any other fills at the
 *     limit (or the open, restingGapFill 'open').
 *   - Time limit: when `capMs` is set and the position is still open, a market order sent after the bar before
 *     entry time + capMs fills at that bar's open less or plus the slippage, ahead of the stop and the target.
 *   - Data end: a trade still open after the last bar is marked at the last close with a pretend taker exit fee
 *     (the trade log's rule) and flagged `openAtEnd`.
 *   - Funding is charged on every bar after the entry bar through the exit bar, on the position held at the bar's open
 *     valued at the open, at the constant `fundingRate8h` (zero when not modelled).
 * R = (gross P&L - fees + funding) / planned risk, with the planned risk the distance from E to the stop in coin.
 *
 * A linear contract (a CME futures root, `settings.linear`) is priced in USD per contract, on the held contract's raw
 * prices: gross = points x `contractSize` (USD per point), a fee of `feePerSideUsd` on every fill (the same for a
 * market and a resting fill), no funding, and the planned risk is |E - stop| x `contractSize`. A roll
 * (`ctx.rolls`, docs/futures-run.md) is two more fills (the run's roll rule): on the first bar of the new contract
 * the position closes at the old contract's price and reopens at the new one's, each moved `slippageTicks` against
 * the trader and charged the fee, and the stop and the target move by the roll's `shift` (the run's resting orders
 * keep their distance). The roll is handled before that bar's own stop and target checks, as the run does. The
 * linear scan is checked by hand-worked trades and rolls and, like the inverse scan, by a differential test against
 * the run's own broker (`FuturesBroker`, its roll booking and its resting-order shift) on random trades with rolls.
 * With `ctx.sizing` a draw whose size is under one whole contract is not simulated: `{contracts: 0}` is returned.
 *
 * @returns {?Object}  null when the levels are not valid prices (a stop or target at or below zero); `{contracts: 0}`
 *          when `ctx.sizing` is set and the draw sizes to zero contracts; else the trade (with `contracts` under
 *          `ctx.sizing`)
 */
function simulateTrade(ctx, d, long, stopFrac, targetR) {
    const {time, open, high, low, close, length, settings: st} = ctx;
    const tick = st.tickSize;
    const slip = st.slippageTicks * tick;
    const e = d + 1;
    const E = onTick(Math.round(close[d] / tick), tick);
    const stopTicks = Math.max(1, Math.round(stopFrac * E / tick));
    const targetTicks = Math.max(1, Math.round(targetR * stopTicks));
    const entryTicks = Math.round(E / tick);
    const S0 = onTick(long ? entryTicks - stopTicks : entryTicks + stopTicks, tick);
    const T0 = onTick(long ? entryTicks + targetTicks : entryTicks - targetTicks, tick);
    if (!(E > 0) || !(S0 > 0) || !(T0 > 0)) {
        return null;
    }
    let contracts;
    if (ctx.sizing) {
        contracts = contractsOf(ctx, E, S0, close[d]);
        if (contracts < 1) {
            return {contracts: 0};
        }
    }
    let S = S0;                               // a roll moves the stop and the target (a futures run only)
    let T = T0;
    const sign = long ? 1 : -1;
    const maker = ctx.entryFill === 'maker_open';
    const inPrice = maker ? open[e] : (long ? open[e] + slip : open[e] - slip);
    const depth = st.fillRule === 'touch' ? 0 : (st.fillRule === 'penetrate_n' ? st.penetrateTicks : 1);
    let level = long ? T + depth * tick : T - depth * tick;
    const capBar = ctx.capMs === null ? Infinity : Math.max(e + 1, lowerBound(time, time[e] + ctx.capMs));
    const fundingOn = st.fundingRate8h !== 0;

    let exitBar = -1;
    let exitPrice = 0;
    let exitMaker = false;
    let reason = null;
    const leave = (bar, price, makerFill, why) => {
        exitBar = bar;
        exitPrice = price;
        exitMaker = makerFill;
        reason = why;
    };
    // The protective stop is placed after the entry fills and is checked against the entry bar itself. When the entry
    // bar opened at or through the stop (a gap), the stop triggers at once at the open, never at its own price beyond
    // the market, which would book the gap as profit (issue #197)
    if (long ? open[e] <= S : open[e] >= S) {
        leave(e, long ? open[e] - slip : open[e] + slip, false, 'stop');
    } else if (long ? low[e] <= S + EPS : high[e] >= S - EPS) {
        leave(e, long ? S - slip : S + slip, false, 'stop');
    }
    let fundingBase = 0;                     // sum of 1 / open over the bars the position was held at the open
    // A linear contract: the price the open leg was entered at, the points already made on closed legs, and the
    // number of fills (an entry, an exit and two for every roll crossed)
    let basis = inPrice;
    let legPoints = 0;
    let fills = 2;
    let nextRoll = ctx.rolls.length > 0 ? firstRollAfter(ctx.rolls, e) : ctx.rolls.length;
    for (let k = e + 1; exitBar < 0 && k < length; k++) {
        if (fundingOn) {
            fundingBase += 1 / open[k];
        }
        if (nextRoll < ctx.rolls.length && ctx.rolls[nextRoll].index === k) {
            const roll = ctx.rolls[nextRoll++];
            legPoints += sign * ((long ? roll.oldPrice - slip : roll.oldPrice + slip) - basis);
            basis = long ? roll.newPrice + slip : roll.newPrice - slip;
            fills += 2;
            S += roll.shift;
            T += roll.shift;
            level += roll.shift;
        }
        if (k === capBar) {
            leave(k, long ? open[k] - slip : open[k] + slip, false, 'time_limit');
        } else if (long ? open[k] <= S : open[k] >= S) {
            leave(k, long ? open[k] - slip : open[k] + slip, false, 'stop');
        } else if (long ? low[k] <= S + EPS : high[k] >= S - EPS) {
            leave(k, long ? S - slip : S + slip, false, 'stop');
        } else if (long ? open[k] >= level : open[k] <= level) {
            // The bar opens through the target
            if (k === e + 1 && (long ? close[e] >= T : close[e] <= T)) {
                leave(k, long ? Math.max(T, open[k] - slip) : Math.min(T, open[k] + slip), false, 'target');
            } else {
                leave(k, st.restingGapFill === 'open' ? open[k] : T, true, 'target');
            }
        } else if (long ? high[k] >= level - EPS : low[k] <= level + EPS) {
            leave(k, T, true, 'target');
        }
    }
    let openAtEnd = false;
    if (exitBar < 0) {
        openAtEnd = true;
        leave(length - 1, close[length - 1], false, 'end_of_run');
    }
    let gross;
    let fees;
    let risk;
    if (st.linear) {
        gross = (legPoints + sign * (exitPrice - basis)) * st.contractSize;
        fees = fills * st.feePerSideUsd;
        risk = Math.abs(E - S0) * st.contractSize;
    } else {
        const entryRate = maker ? st.makerFee : st.takerFee;
        const exitRate = exitMaker ? st.makerFee : st.takerFee;
        gross = sign * (1 / inPrice - 1 / exitPrice);
        fees = entryRate / inPrice + exitRate / exitPrice;
        risk = Math.abs(1 / E - 1 / S);
    }
    const funding = fundingOn ? -sign * st.fundingRate8h * fundingBase * (MINUTE_MS / EIGHT_HOURS_MS) : 0;
    return {
        e: e, x: exitBar, long: long, reason: reason, openAtEnd: openAtEnd,
        entryMs: time[e], exitMs: openAtEnd ? time[exitBar] + MINUTE_MS : time[exitBar],
        plannedEntry: E, plannedStop: S0, plannedTarget: T0, entryPrice: inPrice, exitPrice: exitPrice,
        r: (gross - fees + funding) / risk, feesR: fees / risk, fundingR: funding / risk,
        ...(ctx.sizing ? {contracts: contracts} : {}),
    };
}

// ---------------------------------------------------------------------------------------------------------
// One seed: place the trades without overlap
// ---------------------------------------------------------------------------------------------------------

/**
 * The trades of one seed. The long and short counts are the strategy's; each trade takes a {stopFrac, targetR} drawn
 * from its side's pool with replacement; the trades are shuffled, and each is given a decision bar drawn uniformly
 * from the eligible bars, redrawn while its entry bar lies inside a trade already placed or the trade would run into
 * the entry of one (one position at a time, as the strategy's trade log has by construction).
 * A draw that sizes to zero contracts (`ctx.sizing`) is skipped and redrawn, as the run skips a signal it cannot size
 * (the stop and target are resampled again too, as the size follows the stop distance); `skipped` counts them.
 * @returns {{trades: Array<Object>, draws: number, skipped: number}} trades in time order
 */
function generateSeedTrades(ctx, profile, seed) {
    const random = seededRandom(seed);
    const specs = [];
    for (const [side, count] of [['long', profile.longs], ['short', profile.shorts]]) {
        const pool = profile.pools[side];
        for (let i = 0; i < count; i++) {
            const p = pool[Math.floor(random() * pool.length)];
            specs.push({long: side === 'long', stopFrac: p.stopFrac, targetR: p.targetR});
        }
    }
    for (let i = specs.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        const swap = specs[i];
        specs[i] = specs[j];
        specs[j] = swap;
    }
    if (specs.length > 0 && ctx.eligible.length === 0) {
        throw new BaselineError('The run window has no two consecutive bars: no random entry is possible');
    }
    const starts = [];                         // entry bars of the trades placed, sorted
    const ends = [];                           // their exit bars, in the same order
    const trades = [];
    let draws = 0;
    let skipped = 0;
    specs.forEach((first, index) => {
        let spec = first;
        for (let attempt = 0; ; attempt++) {
            if (attempt >= MAX_DRAWS_PER_TRADE) {
                throw new BaselineError(`Could not place trade ${index + 1} of ${specs.length} without overlap ` +
                    `after ${MAX_DRAWS_PER_TRADE} draws: the trades take too much of the window to place ` +
                    `${specs.length} non-overlapping random trades` +
                    (skipped > 0 ? ` (${skipped} draws in this seed sized to zero contracts)` : ''));
            }
            draws++;
            const d = ctx.eligible[Math.floor(random() * ctx.eligible.length)];
            const e = d + 1;
            const before = upperBound(starts, e) - 1;
            if (before >= 0 && ends[before] >= e) {
                continue;                       // the entry bar is inside a trade already placed
            }
            const trade = simulateTrade(ctx, d, spec.long, spec.stopFrac, spec.targetR);
            if (trade === null) {
                continue;
            }
            if (trade.contracts === 0) {
                // Under one whole contract: the run would not take it. The size follows the stop distance far more than
                // the time, so the stop and target are drawn again too, from the same side's pool
                skipped++;
                const pool = profile.pools[spec.long ? 'long' : 'short'];
                const p = pool[Math.floor(random() * pool.length)];
                spec = {long: spec.long, stopFrac: p.stopFrac, targetR: p.targetR};
                continue;
            }
            const at = upperBound(starts, e);
            if (at < starts.length && starts[at] <= trade.x) {
                continue;                       // it would still be open when the next placed trade enters
            }
            starts.splice(at, 0, e);
            ends.splice(at, 0, trade.x);
            trades.splice(at, 0, trade);
            break;
        }
    });
    return {trades: trades, draws: draws, skipped: skipped};
}

/** Per-seed figures from its trades, using the metric functions of metrics.js. */
function seedFigures(trades, seed, windowBars) {
    const rs = trades.map(t => t.r);
    const pf = profitFactorOf(rs);
    const exits = {};
    for (const t of trades) {
        exits[t.reason] = (exits[t.reason] || 0) + 1;
    }
    return {
        seed: seed, n: trades.length,
        expectancy_r: expectancyR(rs),
        profit_factor: pf.value,
        max_drawdown_r: drawdownR(rs),
        exposure: sum(trades.map(t => t.x - t.e + 1)) / windowBars,
        fees_r: sum(trades.map(t => t.feesR)),
        exits: exits,
    };
}

// ---------------------------------------------------------------------------------------------------------
// The distribution and the strategy's place in it
// ---------------------------------------------------------------------------------------------------------

/** `count` seeds derived from the master seed, deterministically. */
function deriveSeeds(masterSeed, count) {
    const random = seededRandom(masterSeed);
    return Array.from({length: count}, () => Math.floor(random() * 4294967296));
}

/** Order-statistic interval for the q-quantile of N draws: the values at the ranks N q -/+ 1.96 sqrt(N q (1 - q)). */
function quantileInterval(sorted, q) {
    const n = sorted.length;
    const half = Z_975 * Math.sqrt(n * q * (1 - q));
    const lo = Math.max(0, Math.floor(n * q - half));
    const hi = Math.min(n - 1, Math.ceil(n * q + half));
    return [sorted[lo], sorted[hi]];
}

/**
 * Mean, standard deviation and percentiles of the values, with an order-statistic 95% interval on the 95th and 99th
 * percentile (their Monte Carlo error).
 */
function summariseDistribution(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const n = sorted.length;
    if (n === 0) {
        return {n: 0, mean: null, sd: null, p5: null, p50: null, p95: null, p99: null, p95_ci95: null,
            p99_ci95: null};
    }
    return {
        n: n, mean: sum(sorted) / n, sd: stdev(sorted),
        p5: quantile(sorted, 0.05), p50: quantile(sorted, 0.5), p95: quantile(sorted, 0.95),
        p99: quantile(sorted, 0.99),
        p95_ci95: quantileInterval(sorted, 0.95), p99_ci95: quantileInterval(sorted, 0.99),
    };
}

/**
 * Where the strategy's value sits among the random runs' values.
 *   beaten_fraction: the share of random runs the strategy beats, a tie counting half. `higher_is_better` metrics beat
 *     a run with a lower value, `lower_is_better` ones a run with a higher value. `percentile` is the same in percent.
 *   mc_se, ci95: the Monte Carlo error of that share with N runs: the binomial standard error and the Wilson 95%
 *     interval. They describe the finite number of seeds, not the strategy's own sampling error.
 *   p_value: the one-sided Monte Carlo p-value (1 + runs at least as good as the strategy) / (N + 1)
 *     (Phipson and Smyth, 2010): the chance a random run does at least as well, never 0.
 * @returns {?Object}  null when the strategy's value or every random value is missing
 */
function placement(strategyValue, values, orientation) {
    const higher = orientation === 'higher_is_better';
    if (strategyValue === null || strategyValue === undefined || !Number.isFinite(strategyValue) || !values.length) {
        return null;
    }
    const n = values.length;
    let worse = 0;
    let tied = 0;
    let atLeastAsGood = 0;
    for (const v of values) {
        if (v === strategyValue) {
            tied++;
        } else if (higher ? v < strategyValue : v > strategyValue) {
            worse++;
        }
        if (higher ? v >= strategyValue : v <= strategyValue) {
            atLeastAsGood++;
        }
    }
    const beaten = worse + tied / 2;
    const p = beaten / n;
    return {
        orientation: orientation, beaten_fraction: p, percentile: p * 100, n: n, tied: tied,
        mc_se: Math.sqrt(p * (1 - p) / n), ci95: wilson(beaten, n),
        p_value: (1 + atLeastAsGood) / (n + 1),
    };
}

/** The distribution of one per-seed figure, and the strategy's placement in it (runs without the figure dropped). */
function figureBlock(strategyValue, rows, key, orientation) {
    const values = rows.map(r => r[key]).filter(v => v !== null && Number.isFinite(v));
    return {
        strategy: strategyValue === undefined ? null : strategyValue,
        orientation: orientation,
        runs_with_value: values.length,
        runs_without_value: rows.length - values.length,
        distribution: summariseDistribution(values),
        placement: placement(strategyValue, values, orientation),
    };
}

/**
 * The random-entry baseline over many seeds.
 * @param {Object} input
 * @param {{time, open, high, low, close, length}} input.bars  the run's bars over [from, to)
 * @param {Object} input.settings                              from costSettings
 * @param {Array<Object>} input.trades                         the strategy's trade rows (buildTradeLog)
 * @param {Object} [input.strategy]                            {expectancy_r, profit_factor, max_drawdown_r}; computed
 *        from `trades` when absent
 * @param {Object} [options]
 * @param {number} [options.seeds=1000]
 * @param {number} [options.masterSeed=1]
 * @param {?number} [options.maxHoldMinutes]  the time limit; absent: the longest completed holding time among the
 *        strategy's trades; null: none
 * @param {string} [options.entryFill='market']
 * @param {Array<Object>} [options.rolls]  a futures run's rolls (`loadRunBars`)
 * @param {{equityUsd: number, riskPct: number}} [options.sizing]  a futures run's deposit and risk share (see
 *        `buildContext`): draws that size to zero contracts are skipped and counted in the diagnostics
 * @returns {Object}
 */
function runRandomEntry(input, options = {}) {
    const count = options.seeds === undefined ? DEFAULT_SEEDS : options.seeds;
    const masterSeed = options.masterSeed === undefined ? DEFAULT_MASTER_SEED : options.masterSeed;
    if (!Number.isInteger(count) || count < 1) {
        throw new BaselineError('seeds must be a whole number of at least 1');
    }
    const profile = strategyProfile(input.trades, options);
    if (profile.n === 0) {
        throw new BaselineError('The strategy has no trades with an R multiple: there is nothing to match');
    }
    const ctx = buildContext({bars: input.bars, settings: input.settings, maxHoldMinutes: profile.maxHoldMinutes,
        entryFill: options.entryFill, rolls: options.rolls, sizing: options.sizing});
    const seeds = deriveSeeds(masterSeed, count);
    const rows = [];
    let draws = 0;
    let skipped = 0;
    let weekly = null;
    for (const seed of seeds) {
        const made = generateSeedTrades(ctx, profile, seed);
        draws += made.draws;
        skipped += made.skipped;
        rows.push(seedFigures(made.trades, seed, input.bars.length));
        if (options.window) {
            // The seed's net R by exit week, bucketed exactly as the trial ledger buckets the strategy's (a trade
            // still open at the end is left out, as there); summed here and divided by the seed count below
            const closed = made.trades.filter(t => !t.openAtEnd).map(t => ({r_multiple: t.r, exit_ms: t.exitMs}));
            const w = summariseReturns(closed, options.window).weekly_r;
            if (weekly === null) weekly = {week_start: w.week_start, values: w.values.slice()};
            else w.values.forEach((v, i) => { weekly.values[i] += v; });
        }
    }
    const rs = input.trades.filter(t => Number.isFinite(t.r_multiple)).sort((a, b) => a.exit_ms - b.exit_ms ||
        a.entry_ms - b.entry_ms || a.trade_id - b.trade_id).map(t => t.r_multiple);
    const own = input.strategy || {expectancy_r: expectancyR(rs), profit_factor: profitFactorOf(rs).value,
        max_drawdown_r: drawdownR(rs)};
    const exits = {};
    for (const r of rows) {
        for (const [k, v] of Object.entries(r.exits)) {
            exits[k] = (exits[k] || 0) + v;
        }
    }
    const totalTrades = sum(rows.map(r => r.n));
    const expectancy = figureBlock(own.expectancy_r, rows, 'expectancy_r', 'higher_is_better');
    const out = {
        entry_fill: ctx.entryFill,
        trades_per_seed: profile.n, long_per_seed: profile.longs, short_per_seed: profile.shorts,
        resampling_pool_size: profile.poolSize,
        max_hold_minutes: profile.maxHoldMinutes,
        master_seed: masterSeed, seeds_count: count, seeds: seeds,
        expectancy_r: expectancy,
        profit_factor: figureBlock(own.profit_factor, rows, 'profit_factor', 'higher_is_better'),
        max_drawdown_r: figureBlock(own.max_drawdown_r, rows, 'max_drawdown_r', 'lower_is_better'),
        passes_p95: expectancy.placement === null ? null : own.expectancy_r > expectancy.distribution.p95,
        passes_p95_upper_ci: expectancy.placement === null ? null :
            own.expectancy_r > expectancy.distribution.p95_ci95[1],
        diagnostics: {
            mean_exposure: sum(rows.map(r => r.exposure)) / count,
            mean_fees_r_per_trade: sum(rows.map(r => r.fees_r)) / totalTrades,
            exit_mix: Object.fromEntries(Object.entries(exits).sort().map(([k, v]) => [k, v / totalTrades])),
            draws_per_trade: draws / totalTrades,
        },
        warnings: profile.warnings,
    };
    if (ctx.sizing) {
        // Whole contracts: the draws the run would not have taken, so the reader can see how often the rounding bit
        out.diagnostics.zero_contract_draws = skipped;
        out.diagnostics.zero_contract_draws_share = draws > 0 ? skipped / draws : 0;
        if (skipped > 0) {
            out.warnings = out.warnings.concat(`${skipped} of ${draws} random draws (` +
                `${(100 * skipped / draws).toFixed(1)}%) sized to zero whole contracts on a fixed account of ` +
                `USD ${ctx.sizing.equityUsd} at ${ctx.sizing.riskPct * 100}% risk, and were skipped and redrawn as ` +
                'the run skips a trade it cannot size.');
        }
    }
    if (weekly !== null) {
        // The random-entry benchmark for the SPA test (docs/eval-stats.md): mean net R per week over the seeds
        out.weekly_mean_r = {week_start: weekly.week_start,
            values: weekly.values.map(v => Math.round(v / count * 1e6) / 1e6)};
    }
    return out;
}

// ---------------------------------------------------------------------------------------------------------
// Buy and hold, and the strategy beside it
// ---------------------------------------------------------------------------------------------------------

/** Largest fall from the running peak of a series that starts at `start` (above 0), as a fraction; 0 for no fall. */
function maxDrawdownOf(start, values) {
    let peak = start;
    let worst = 0;
    for (const v of values) {
        if (v > peak) {
            peak = v;
        } else {
            worst = Math.max(worst, (peak - v) / peak);
        }
    }
    return worst;
}

const ratio = (a, b) => (b > 0 ? a / b : null);

/**
 * Buy-and-hold over the bars, for an inverse perpetual, net of the run's fees and funding setting. Two readings of
 * "holding", both reported:
 *   hold_coin: own `equity` coins from the first open to the last close. No contract, no fee, no funding. In USD the
 *     value follows the price; in coin terms the return and the drawdown are zero by definition.
 *   perpetual_long: a constant coin-margined long of fixed USD size N = equity x the first open (rounded down to the
 *     contract size), bought at the first bar's open plus the slippage at the taker rate, held, and closed at the last
 *     close with a taker fee (no slippage; the trade log's end-of-run mark). Collateral is `equity` coins. Coin
 *     equity = equity + N (1/entry - 1/close) - fees + funding. Funding is charged on every bar after the first, at
 *     the run's constant rate (zero when not modelled). Because the collateral is the coin itself, the account's USD
 *     delta is about twice that of hold_coin.
 * Drawdowns use the 1-minute closes (an intrabar low is not used) and count the opening value as a peak.
 */
function buyAndHold({bars, settings, equity}) {
    const n = bars.length;
    if (n < 1) {
        throw new BaselineError('The run window holds no bars: buy-and-hold is not defined');
    }
    const first = bars.open[0];
    const last = bars.close[n - 1];
    const usdHold = [];
    for (let k = 0; k < n; k++) {
        usdHold.push(equity * bars.close[k]);
    }
    const holdUsdReturn = last / first - 1;
    const holdUsdDd = maxDrawdownOf(equity * first, usdHold);

    const tick = settings.tickSize;
    const notional = Math.floor(equity * first / settings.contractSize) * settings.contractSize;
    const entry = first + settings.slippageTicks * tick;
    const feeIn = settings.takerFee * notional / entry;
    const fundingOn = settings.fundingRate8h !== 0;
    let funding = 0;
    const coinSeries = [];
    const usdSeries = [];
    for (let k = 0; k < n; k++) {
        if (fundingOn && k > 0) {
            funding += -settings.fundingRate8h * (notional / bars.open[k]) * (MINUTE_MS / EIGHT_HOURS_MS);
        }
        const coin = equity + notional * (1 / entry - 1 / bars.close[k]) - feeIn + funding;
        coinSeries.push(coin);
        usdSeries.push(coin * bars.close[k]);
    }
    const feeOut = settings.takerFee * notional / last;
    const finalCoin = coinSeries[n - 1] - feeOut;
    const coinReturn = finalCoin / equity - 1;
    const coinDd = maxDrawdownOf(equity, coinSeries);
    const usdReturn = finalCoin * last / (equity * first) - 1;
    const usdDd = maxDrawdownOf(equity * first, usdSeries);
    return {
        bars: n, first_open: first, last_close: last, starting_equity_coin: equity,
        hold_coin: {
            definition: 'own the coin from the first open to the last close: no contract, no fee, no funding',
            total_return_usd: holdUsdReturn, max_drawdown_usd: holdUsdDd,
            return_to_drawdown_usd: ratio(holdUsdReturn, holdUsdDd),
            total_return_coin: 0, max_drawdown_coin: 0, return_to_drawdown_coin: null,
            return_to_drawdown_coin_reason: 'holding the coin has no drawdown in coin terms',
        },
        perpetual_long: {
            definition: 'a constant coin-margined long of fixed USD size (the starting equity at the first open), ' +
                'collateral the starting coin, taker fees on entry (with slippage) and on the end-of-run mark, ' +
                'funding at the run\'s setting',
            notional_usd: notional, entry_price: entry, fees_coin: feeIn + feeOut, funding_coin: funding,
            funding_modelled: fundingOn,
            final_equity_coin: finalCoin,
            total_return_coin: coinReturn, max_drawdown_coin: coinDd,
            return_to_drawdown_coin: ratio(coinReturn, coinDd),
            total_return_usd: usdReturn, max_drawdown_usd: usdDd, return_to_drawdown_usd: ratio(usdReturn, usdDd),
        },
    };
}

/**
 * The strategy's own return and drawdown, to sit beside buy-and-hold.
 *   fixed_fraction: the equity of an account that risks `riskFraction` of its equity per trade (equity x (1 + f R)
 *     per trade, drawdownPct of metrics.js), in coin; in USD the same coin equity valued at the close of each trade's
 *     exit bar (closed-trade points and the end only), the collateral being the coin.
 *   actual_account: the run's own account (the manifest summary): coin and USD return from the deposit to the
 *     account total at the end (open trades marked), valued at the first open and the last close.
 */
function strategyBeside({trades, riskFraction, bars, account, currency}) {
    const rows = trades.filter(t => Number.isFinite(t.r_multiple) && Number.isFinite(t.exit_ms))
        .sort((a, b) => a.exit_ms - b.exit_ms || a.entry_ms - b.entry_ms || a.trade_id - b.trade_id);
    const rs = rows.map(t => t.r_multiple);
    const coin = drawdownPct(rs, riskFraction);
    const first = bars.open[0];
    const lastIdx = bars.length - 1;
    let equity = 1;
    const usd = [];
    for (const t of rows) {
        equity = Math.max(0, equity * (1 + riskFraction * t.r_multiple));
        const idx = Math.min(lastIdx, lowerBound(bars.time, t.exit_ms));
        usd.push(equity * bars.close[idx]);
    }
    usd.push(equity * bars.close[lastIdx]);
    const coinReturn = coin.final_equity_multiple - 1;
    const coinDd = coin.max_drawdown_pct / 100;
    const usdReturn = equity * bars.close[lastIdx] / first - 1;
    const usdDd = maxDrawdownOf(first, usd);
    const acct = account && account.accounts && account.accounts[currency];
    return {
        risk_fraction: riskFraction, trades: rs.length,
        fixed_fraction: {
            drawdown_basis: 'closed trades only: equity is not marked inside a trade, so the drawdown is understated',
            definition: `risk ${riskFraction * 100}% of equity per trade, compounding; coin equity ` +
                '(drawdown on closed trades), and the same equity valued in USD at the close of each exit bar',
            total_return_coin: coinReturn, max_drawdown_coin: coinDd,
            return_to_drawdown_coin: ratio(coinReturn, coinDd),
            total_return_usd: usdReturn, max_drawdown_usd: usdDd, return_to_drawdown_usd: ratio(usdReturn, usdDd),
            ruined: coin.ruined,
        },
        actual_account: acct && acct.deposits > 0 ? {
            definition: 'the run\'s account: deposit to total at the end of the run, open trades marked',
            deposit_coin: acct.deposits, final_coin: acct.total,
            total_return_coin: acct.total / acct.deposits - 1,
            total_return_usd: acct.total * bars.close[lastIdx] / (acct.deposits * first) - 1,
        } : null,
    };
}

// ---------------------------------------------------------------------------------------------------------
// The run folder
// ---------------------------------------------------------------------------------------------------------

/**
 * Read the ledger a piece at a time (src/backtest/jsonarray.js) and hash it as it comes: the file is never one string
 * or one parsed array, so a multi-year ledger with a funding row on every minute (hundreds of MB) is read. The hash is
 * that of `JSON.stringify(ledger)`, the one the run wrote to the manifest. Every row is kept as it is except the
 * funding rows, which are cut to the fields the trade log and the risk metrics read (`FUNDING_ROW_FIELDS`): they are
 * nearly all of such a ledger, and nothing else of them is used.
 * @param {string} file
 * @param {number} [chunkBytes]  bytes read at a time (tests only)
 * @returns {{ledger: Array, sha256: string, rows: number, funding_rows: number}}
 */
function readLedger(file, chunkBytes) {
    const hasher = new JsonArrayHasher();
    const ledger = [];
    let funding = 0;
    try {
        for (const row of jsonArrayElements(file, chunkBytes)) {
            hasher.add(row);
            if (row.type === 'funding') {
                funding++;
                ledger.push(Object.fromEntries(FUNDING_ROW_FIELDS.map(k => [k, row[k]])));
            } else {
                ledger.push(row);
            }
        }
    } catch (error) {
        throw new BaselineError(`Cannot read the ledger (${path.basename(file)}): ${error.message}`);
    }
    return {ledger, sha256: hasher.digest(), rows: ledger.length, funding_rows: funding};
}

/**
 * Read a run folder and check every hash the manifest holds: the config, the ledger, the order record, the decision
 * record and the data manifest. A hash the manifest does not hold cannot be checked and is refused too.
 * @param {string} runDir
 * @param {Object} [options]
 * @param {number} [options.ledgerChunkBytes]  bytes of the ledger read at a time (tests only)
 * @returns {{manifest: Object, ledger: Array, requests: Array, decisions: Array}}
 */
function verifyRunHashes(runDir, options = {}) {
    const manifest = readJson(path.join(runDir, 'manifest.json'), 'the run manifest');
    if (!manifest.config || !manifest.summary || !manifest.data) {
        throw new BaselineError(`${runDir} is not a finished run: the manifest has no config, summary or data`);
    }
    const {ledger, sha256: ledgerHash} = readLedger(path.join(runDir, 'ledger.json'), options.ledgerChunkBytes);
    const requests = readJson(path.join(runDir, 'requests.json'), 'the order record');
    const decisionsFile = path.join(runDir, 'decisions.json');
    const hasDecisions = fs.existsSync(decisionsFile);
    const decisions = hasDecisions ? readJson(decisionsFile, 'the decision record') : [];
    const checks = [['config', () => hashJson(manifest.config), manifest.config_sha256, 'config_sha256'],
        ['ledger.json', () => ledgerHash, manifest.ledger_sha256, 'ledger_sha256'],
        ['requests.json', () => hashJson(requests), manifest.requests_sha256, 'requests_sha256']];
    if (hasDecisions || manifest.decisions_sha256 !== undefined) {
        checks.push(['decisions.json', () => hashJson(decisions), manifest.decisions_sha256, 'decisions_sha256']);
    }
    for (const [name, hashOf, expected, key] of checks) {
        if (typeof expected !== 'string') {
            throw new BaselineError(`The manifest has no ${key}: ${name} cannot be verified, so no baseline is made`);
        }
        const actual = hashOf();
        if (actual !== expected) {
            throw new BaselineError(`${name} does not match the manifest: sha256 ${actual}, manifest ${expected}. ` +
                'No baseline is made from an edited run.');
        }
    }
    let dataHash;
    try {
        // A futures run's data is a dataset folder: its top-level manifest.json is what the run hashed
        const dataFile = manifest.config.cmeFutures ? path.join(manifest.config.cmeFutures.dataset, 'manifest.json') :
            manifest.config.data.manifest;
        dataHash = crypto.createHash('sha256').update(fs.readFileSync(dataFile)).digest('hex');
    } catch (error) {
        throw new BaselineError(`Cannot read the data manifest to verify it (${error.message})`);
    }
    if (dataHash !== manifest.data.manifest_sha256) {
        throw new BaselineError(`The data manifest does not match the run: sha256 ${dataHash}, run ` +
            `${manifest.data.manifest_sha256}. No baseline is made on different data.`);
    }
    return {manifest, ledger, requests, decisions};
}

const fmt = (x, d = 3) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const pct = (x, d = 1) => (x === null || x === undefined || !Number.isFinite(x) ? 'n/a' : (x * 100).toFixed(d) + '%');

/** What a reader must know about this run before trusting the comparison. */
function runWarnings({exitMix, trades, config, fundingModelled, strategyExposure, randomExposure, withoutR = 0,
    futures = false, rolls = 0}) {
    const warnings = [];
    if (withoutR > 0) {
        warnings.push(`${withoutR} of the run's ${trades + withoutR} trades have no R multiple (placed without a ` +
            `stop, or without a usable plan) and are left out of these baselines: the random-entry baseline ` +
            `matches the ${trades} that have one. The risk-based metrics, which cover every trade, are in ` +
            'metrics.json (npm run backtest:report).');
    }
    if (Number.isFinite(strategyExposure) && Number.isFinite(randomExposure) && strategyExposure > 0 &&
        (randomExposure > strategyExposure * EXPOSURE_RATIO || randomExposure < strategyExposure / EXPOSURE_RATIO)) {
        warnings.push(`Exposure is not matched: the strategy was in a position ${pct(strategyExposure)} of the ` +
            `window and the random runs ${pct(randomExposure)} on average (more than a factor of ${EXPOSURE_RATIO} ` +
            'apart). The time limit and the resampled stops shape how long random trades stay open.');
    }
    const moved = (exitMix.breakeven_stop || 0) + (exitMix.trail_stop || 0);
    if (moved > 0) {
        warnings.push(`${moved} of the strategy's ${trades} trades exited on a stop the engine moved (breakeven ` +
            'or trail). The baseline has no such rule, so the comparison is the strategy with its stop management ' +
            'against random entries without it.');
    }
    if ((exitMix.end_of_run || 0) > 0) {
        warnings.push(`${exitMix.end_of_run} strategy trade(s) were open at the end of the run and are marked to ` +
            'market; baseline trades open at the end are marked the same way.');
    }
    if (config.sizingMode === 'legacy') {
        warnings.push('The run used legacy sizing. R does not depend on position size, so the comparison in R holds, ' +
            'but the account figures in the buy-and-hold comparison follow the run\'s own sizing only in ' +
            '"actual_account".');
    }
    if (futures) {
        warnings.push('A futures run: the random trades are priced in USD per contract on the held contract\'s raw ' +
            'prices, with the run\'s fee per contract per side and slippage in ticks. A random trade that crosses ' +
            `a roll (${rolls} in the window) pays the two roll fills like the run, and a decision on the last bar ` +
            'before a roll is not drawn. R does not depend on the number of contracts; the baseline rounds each ' +
            'draw\'s size down to whole contracts as the run does, on the run\'s deposit, and skips a draw that ' +
            'sizes to zero (counted in diagnostics.zero_contract_draws).');
        if (config.riskSizing !== undefined) {
            warnings.push('The run sized with riskSizing (a changing risk share); the baseline sizes every draw at ' +
                'the fixed risk share, so its zero-contract skips are only approximate.');
        }
    } else if (!fundingModelled) {
        warnings.push('Funding was not modelled in the run, so it is not in the baselines either: a perpetual long ' +
            'is flattered the same way as the strategy\'s longs.');
    }
    if (config.fundingHistory) {
        warnings.push('The run took its funding from a history file. The random trades and the buy-and-hold rows ' +
            'of this comparison apply the constant fundingRate8h only, not that history, so their funding is not ' +
            'the strategy\'s (docs/backtest-baselines.md, Limits).');
    }
    return warnings;
}

/**
 * The taker fee rate that marks a trade still open at the end of a run. A futures fee is USD per contract: as a rate
 * at the mark it charges exactly that per contract (the report's rule).
 */
function markFeeRate(settings, closePrice) {
    return settings.linear ? settings.feePerSideUsd / (settings.contractSize * closePrice) : settings.takerFee;
}

/**
 * The bars a run's baselines are made on, and for a futures run its rolls. A futures run's baselines read the held
 * contract's own (raw) bars, as the report does and as the broker fills on, through the futures read guard; each roll
 * is the first bar of a new contract with the two prices it is booked at and `shift`, the amount a resting stop or
 * target moves (the run's tick offset before the roll minus the one after it). The series is rebuilt over the run's
 * own load range, so its roll schedule is the run's. Any other run reads its bar files.
 * @param {Object} input
 * @param {Object} input.config      the run manifest's config
 * @param {Object} input.manifest    the run manifest (its `data.loaded_from`)
 * @param {{from_ms, to_ms}} input.window
 * @param {function(Object): Object} [input.loadHistory]  bar loader (default: the guarded loader)
 * @returns {{bars: Object, rolls: Array<{index, shift, oldPrice, newPrice}>}}
 */
function loadRunBars({config, manifest, window, loadHistory}) {
    if (!config.cmeFutures) {
        const load = loadHistory || HistoricalDataConnector.loadHistory;
        return {bars: load({manifestPath: config.data.manifest, from: window.from_ms, to: window.to_ms,
            holdout: {purpose: 'research'}}), rolls: []};
    }
    const f = config.cmeFutures;
    const loadFrom = Date.parse(manifest.data.loaded_from);
    if (!Number.isFinite(loadFrom)) {
        throw new BaselineError('The run manifest has no data.loaded_from: the futures series cannot be rebuilt');
    }
    const series = futuresRun.loadSeries({dataset: f.dataset, root: f.root, from: loadFrom, to: window.to_ms});
    const full = rawStore(series);
    let a = 0;
    while (a < full.length && full.time[a] < window.from_ms) {
        a++;
    }
    const cut = (col) => col.slice(a);
    const bars = {length: full.length - a, time: cut(full.time), open: cut(full.open), high: cut(full.high),
        low: cut(full.low), close: cut(full.close), volume: cut(full.volume)};
    const rolls = [];
    for (let i = Math.max(a, 1); i < full.length; i++) {
        if (series.contract[i] === series.contract[i - 1]) {
            continue;
        }
        const key = `${series.contracts[series.contract[i - 1]]}>${series.contracts[series.contract[i]]}`;
        const at = series.rollOpens[key];             // every contract change of a series is a roll of its list
        rolls.push({index: i - a, shift: series.tickOffset[i - 1] - series.tickOffset[i], oldPrice: at.oldPrice,
            newPrice: at.newPrice});
    }
    return {bars, rolls};
}

/**
 * Everything the baselines.json file holds, for a run folder.
 * @param {string} runDir
 * @param {Object} [options]
 * @param {number} [options.seeds=1000]
 * @param {number} [options.seed=1]                master seed
 * @param {number} [options.riskFraction]          the run's fixed risk fraction (default: the engine's riskPct)
 * @param {function(Object): Object} [options.loadHistory]  bar loader (default: the guarded loader)
 * @param {string} [options.evalDir]               holdout config folder for the funding read (tests, go/no-go)
 * @param {number} [options.ledgerChunkBytes]      bytes of the ledger read at a time (tests only)
 * @returns {Object}
 */
function computeBaselines(runDir, options = {}) {
    const {manifest, ledger, requests, decisions} = verifyRunHashes(runDir, options);
    const config = manifest.config;
    const spec = resolveSpec(config);
    const settings = costSettings(config);
    const window = {from_ms: Date.parse(config.from), to_ms: Date.parse(config.to)};
    const {bars, rolls} = loadRunBars({config, manifest, window, loadHistory: options.loadHistory});
    if (!bars || bars.length < 2) {
        throw new BaselineError('The replay window holds fewer than 2 bars: no baseline can be made');
    }
    const last = bars.length - 1;
    const log = buildTradeLog({ledger, requests, decisions, spec,
        markToMarket: {time: bars.time[last] + MINUTE_MS, price: bars.close[last],
            takerFeeRate: markFeeRate(settings, bars.close[last])}});
    const own = metrics.computeMetrics(log.trades, {seed: 1, bootstrapReps: 100, window});
    const fundingModelled = !!(manifest.summary.account && manifest.summary.account.funding_modelled);
    if (own.sample.trades === 0 && settings.linear) {
        return computeFuturesNoR({manifest, log, bars, settings});
    }
    if (own.sample.trades === 0) {
        // No R, so no random-entry baseline: buy-and-hold on the risk-based metrics instead (see the file header)
        return computeHoldOnly({manifest, ledger, log, bars, spec, settings, window, fundingModelled,
            evalDir: options.evalDir});
    }
    const strategy = {
        expectancy_r: own.expectancy_r.value, profit_factor: own.profit_factor.value,
        max_drawdown_r: own.max_drawdown_r.value,
    };
    const rows = log.trades.filter(t => Number.isFinite(t.r_multiple));
    const exitMix = {};
    for (const t of rows) {
        exitMix[t.exit_reason] = (exitMix[t.exit_reason] || 0) + 1;
    }
    const input = {bars, settings, trades: log.trades, strategy};
    const riskFraction = options.riskFraction !== undefined ? options.riskFraction : DEFAULT_PARAMS.riskPct;
    // A futures run trades whole contracts: the random draws are sized on the run's deposit, and one under a contract
    // is skipped as the run skips it (a BTC run has no sizing here: R does not depend on the size)
    const sizing = settings.linear ? {equityUsd: config.startingEquity, riskPct: riskFraction} : undefined;
    const random = runRandomEntry(input, {seeds: options.seeds, masterSeed: options.seed, window, rolls, sizing});
    const bound = runRandomEntry(input, {seeds: options.seeds, masterSeed: options.seed, entryFill: 'maker_open',
        rolls, sizing});
    delete bound.seeds;
    // The buy-and-hold rows are those of a coin-margined perpetual. A futures run has none: it says so
    const hold = settings.linear ? null : buyAndHold({bars, settings, equity: config.startingEquityBTC});
    const beside = settings.linear ? null : strategyBeside({trades: log.trades, riskFraction, bars,
        account: manifest.summary.account, currency: settings.settlementCurrency});

    const warnings = [].concat(own.warnings, random.warnings,
        runWarnings({exitMix, trades: rows.length, config, fundingModelled,
            strategyExposure: own.exposure.value, randomExposure: random.diagnostics.mean_exposure,
            withoutR: log.trades.length - rows.length, futures: !!settings.linear, rolls: rolls.length}));

    const doc = {
        version: BASELINES_VERSION,
        run_id: manifest.run_id,
        config_sha256: manifest.config_sha256,
        ledger_sha256: manifest.ledger_sha256,
        window: {from: config.from, to: config.to, bars: bars.length},
        settings: settings,
        strategy: Object.assign({trades: own.sample.trades, longs: random.long_per_seed, shorts: random.short_per_seed,
            exposure: own.exposure.value, fees_r_per_trade: own.fees_r.value / own.sample.trades, exit_mix: exitMix},
        strategy),
        random_entry_applies: true,
        random_entry_reason_code: null,
        random_entry_reason: null,
        random_entry: random,
        random_entry_entry_cost_bound: bound,
        buy_and_hold: hold,
        strategy_beside: beside,
        warnings: warnings,
    };
    if (settings.linear) {
        doc.buy_and_hold_reason = FUTURES_HOLD_REASON;
    }
    return doc;
}

/**
 * A futures run with no trade that has an R multiple: random entry does not apply (nothing to match), and the holds
 * of a coin-margined perpetual do not apply to a futures run, so the document carries the reason and nothing else.
 */
function computeFuturesNoR({manifest, log, bars, settings}) {
    const config = manifest.config;
    const code = log.trades.length === 0 ? 'no_trades' : 'no_r_trades';
    return {
        version: BASELINES_VERSION,
        run_id: manifest.run_id,
        config_sha256: manifest.config_sha256,
        ledger_sha256: manifest.ledger_sha256,
        window: {from: config.from, to: config.to, bars: bars.length},
        settings: settings,
        strategy: {trades: log.trades.length, trades_with_r: 0, exposure: null},
        random_entry_applies: false,
        random_entry_reason_code: code,
        random_entry_reason: RANDOM_ENTRY_REASONS[code],
        random_entry: null,
        random_entry_entry_cost_bound: null,
        risk_based: null,
        buy_and_hold_reason: FUTURES_HOLD_REASON,
        warnings: [FUTURES_HOLD_REASON],
    };
}

// ---------------------------------------------------------------------------------------------------------
// A run with no R trades: buy-and-hold on the risk-based metrics
// ---------------------------------------------------------------------------------------------------------

/** Offset of the venue's daily bar from midnight UTC (Deribit: 08:00), as the report takes it. */
function dayOffsetMs(config, venues = HistoricalDataConnector.VENUES) {
    const venue = venues[config.venue];
    return ((venue.barOffsetsMinutes && venue.barOffsetsMinutes[1440]) || 0) * MINUTE_MS;
}

/**
 * The funding the holds pay: the run's own history file, when it used one, or nothing (the constant rate is applied
 * wherever no history entry applies, as the broker does). The file is checked against the sha256 the run recorded and
 * read through the holdout guard for the replay range only. Entries are hourly; a missing hour is a gap, over which
 * the previous rate carries on (the broker's rule: an entry applies until the next one).
 */
function loadHoldFunding(config, manifest, window, evalDir) {
    const empty = {series: [], file_sha256: null, rows_used: 0, first_ms: null, end_ms: null, gaps: 0,
        largest_gap_hours: 0};
    if (!config.fundingHistory) {
        return empty;
    }
    const recorded = manifest.data.funding && manifest.data.funding.sha256;
    if (typeof recorded !== 'string') {
        throw new BaselineError('The manifest holds no sha256 for the funding file: it cannot be verified, so no ' +
            'baseline is made');
    }
    let actual;
    try {
        actual = crypto.createHash('sha256').update(fs.readFileSync(config.fundingHistory)).digest('hex');
    } catch (error) {
        throw new BaselineError(`Cannot read the funding file to verify it (${error.message})`);
    }
    if (actual !== recorded) {
        throw new BaselineError(`The funding file does not match the run: sha256 ${actual}, run ${recorded}. No ` +
            'baseline is made on different funding.');
    }
    const loaded = loadFundingSeries({file: config.fundingHistory, from: window.from_ms, to: window.to_ms, evalDir});
    let gaps = 0;
    let largest = 0;
    for (let i = 1; i < loaded.series.length; i++) {
        const missing = (loaded.series[i].time_ms - loaded.series[i - 1].time_ms) / HOUR_MS - 1;
        if (missing > 0) {
            gaps++;
            largest = Math.max(largest, missing);
        }
    }
    return {series: loaded.series, file_sha256: actual, rows_used: loaded.rows, first_ms: loaded.first_ms,
        end_ms: loaded.last_ms, gaps: gaps, largest_gap_hours: largest};
}

/**
 * A constant coin-margined long of fixed USD size, valued at each daily point as the strategy's own equity is
 * (riskmetrics.js `equityPoints`): the last closed bar's close marks it, and a point before the first bar has closed
 * holds the starting equity. Bought at the first bar's open plus the slippage, at the taker fee; never sold (the run's
 * own open position is not sold at the end either, so no exit fee). Funding is charged on every bar after the first,
 * on the position held at the bar's open valued at the open, at the history entry in force (else the constant rate).
 *   coin equity = equity + N (1 / entry - 1 / mark) - entry fee + funding received (negative is paid)
 * N is `leverage` x the starting equity at the first open, rounded down to the contract size.
 * @returns {{leverage: number, notional_usd: number, entry_price: number, fees_coin: number, funding_coin: number,
 *            points: Array<{time: number, equity: number, mark: ?number}>}}
 */
function constantLong({bars, settings, equity, leverage, times, funding}) {
    const first = bars.open[0];
    const notional = Math.floor(leverage * equity * first / settings.contractSize) * settings.contractSize;
    const entry = first + settings.slippageTicks * settings.tickSize;
    const feeIn = settings.takerFee * notional / entry;
    const series = funding.series;
    const points = [];
    let received = 0;
    let bar = 1;                                  // the next bar whose funding is not counted yet
    let at = 0;                                   // series entries at or before the bar's time
    for (const time of times) {
        const upto = lastClosedBar(bars.time, time);
        for (; bar <= upto; bar++) {
            while (at < series.length && series[at].time_ms <= bars.time[bar]) {
                at++;
            }
            const rate = at > 0 ? series[at - 1].rate : settings.fundingRate8h;
            received += -rate * (notional / bars.open[bar]) * (MINUTE_MS / EIGHT_HOURS_MS);
        }
        const mark = upto >= 0 ? bars.close[upto] : null;
        points.push({time: time, mark: mark,
            equity: mark === null ? equity : equity + notional * (1 / entry - 1 / mark) - feeIn + received});
    }
    return {leverage: leverage, notional_usd: notional, entry_price: entry, fees_coin: feeIn,
        funding_coin: received, points: points};
}

/**
 * The strategy and its holds on the risk-based metrics, over the run's own daily points (`dailyPoints` at the
 * venue's daily boundary, in the same bars), each in two currencies that are never mixed:
 *   settlement: coin equity. Rows: the strategy (exactly the report's `risk_based`), a constant long at 1x equity,
 *     and a constant long at the strategy's own average gross leverage (the like-for-like exposure).
 *   usd: the same accounts valued at the daily close (the point before the first bar closes uses the first open),
 *     plus holding the starting coin. Holding the coin has no coin-denominated row: its coin return is 0 by definition.
 * Metric code is riskmetrics.js `seriesMetrics`; nothing is recomputed here.
 */
function riskBasedComparison({ledger, bars, spec, settings, config, window, funding}) {
    const offset = dayOffsetMs(config);
    const equity = config.startingEquityBTC;
    const open0 = bars.open[0];
    const strategy = computeRiskMetrics({ledger, bars, spec, window, dayOffsetMs: offset});
    const own = equityPoints({ledger, bars, spec, window, dayOffsetMs: offset});
    const times = own.map(p => p.time);
    const inUsd = (points) => points.map(p => ({time: p.time, equity: p.equity * (p.mark === null ? open0 : p.mark)}));
    const long = (leverage) => constantLong({bars, settings, equity, leverage, times, funding});
    const one = long(1);
    const leverage = strategy.average_gross_leverage.value;
    let matched = null;
    let matchedReason = null;
    if (!(leverage > 0)) {
        matchedReason = 'the strategy held no position at any daily point (or had no equity), so there is no ' +
            'leverage to match';
    } else {
        matched = long(leverage);
        if (matched.notional_usd === 0) {
            matchedReason = `the strategy's average gross leverage, ${fmt(leverage, 4)}x, is less than one contract ` +
                `(${settings.contractSize} USD) at the starting equity`;
            matched = null;
        }
    }
    const holdCoin = own.map(p => ({time: p.time, equity: equity, mark: p.mark}));
    const longHold = (h) => ({leverage: h.leverage, notional_usd: h.notional_usd, entry_price: h.entry_price,
        fees_coin: h.fees_coin, funding_coin: h.funding_coin});
    return {
        definition: 'docs/backtest-baselines.md, "A run with no R trades"; the metrics are those of ' +
            'docs/backtest-metrics.md, "Risk-based metrics"',
        settlement_currency: spec.settlementCurrency,
        daily_points: {n: times.length, first: new Date(times[0]).toISOString(),
            last: new Date(times[times.length - 1]).toISOString(), day_offset_minutes: offset / MINUTE_MS},
        funding: {
            source: config.fundingHistory ? 'history' : (settings.fundingRate8h !== 0 ? 'constant_rate' : 'none'),
            constant_rate_8h: settings.fundingRate8h, file_sha256: funding.file_sha256, rows_used: funding.rows_used,
            first: funding.first_ms === null ? null : new Date(funding.first_ms).toISOString(),
            end: funding.end_ms === null ? null : new Date(funding.end_ms).toISOString(),
            gaps: funding.gaps, largest_gap_hours: funding.largest_gap_hours,
        },
        holds: {
            hold_coin: {definition: 'own the starting equity in coin throughout: no contract, no fee, no funding; ' +
                'in USD only (in coin its return and volatility are 0 by definition)'},
            constant_long_1x: Object.assign({definition: 'a constant coin-margined long of fixed USD size, 1x the ' +
                'starting equity at the first open (rounded down to the contract size), collateral the starting ' +
                'coin; bought at the first open plus the slippage at the taker fee, never sold'}, longHold(one)),
            constant_long_matched: matched === null ? {not_shown: matchedReason} :
                Object.assign({definition: 'the same long sized to the strategy\'s own average gross leverage over ' +
                    'its daily points, so it carries the same exposure on average'}, longHold(matched)),
        },
        views: {
            settlement: {currency: spec.settlementCurrency, rows: {
                strategy: strategy,
                constant_long_1x: seriesMetrics(one.points),
                constant_long_matched: matched === null ? null : seriesMetrics(matched.points),
            }},
            usd: {currency: 'USD', rows: {
                strategy: seriesMetrics(inUsd(own)),
                hold_coin: seriesMetrics(inUsd(holdCoin)),
                constant_long_1x: seriesMetrics(inUsd(one.points)),
                constant_long_matched: matched === null ? null : seriesMetrics(inUsd(matched.points)),
            }},
        },
    };
}

/** The warnings a reader of a hold-only comparison needs first. */
function holdOnlyWarnings({code, config, funding, window, fundingModelled, openAtEnd, dailyReturns}) {
    const warnings = [`${RANDOM_ENTRY_REASONS[code]} The random-entry baseline does not apply; the run is compared ` +
        'with holding on the risk-based metrics.'];
    if (!fundingModelled) {
        warnings.push('Funding was not modelled in the run, so the constant longs carry none either: like the ' +
            'strategy, they are flattered while funding is positive.');
    }
    if (config.fundingHistory && funding.rows_used === 0) {
        warnings.push('The funding history holds no row inside the replay window: the constant rate applies to ' +
            'the whole run.');
    } else if (config.fundingHistory) {
        if (funding.first_ms - window.from_ms > HOUR_MS) {
            warnings.push(`The funding history starts ${new Date(funding.first_ms).toISOString()}, after the ` +
                'window opens: until then the constant rate applies to the holds.');
        }
        if (window.to_ms - funding.end_ms > HOUR_MS) {
            warnings.push(`The funding history ends ${new Date(funding.end_ms).toISOString()}, before the window ` +
                'does: its last rate carries on to the end.');
        }
        if (funding.gaps > 0) {
            warnings.push(`The funding history has ${funding.gaps} gap(s), the longest ${funding.largest_gap_hours} ` +
                'missing hour(s): the previous rate carries across each, as the simulated broker does.');
        }
    }
    if (openAtEnd > 0) {
        warnings.push(`${openAtEnd} trade(s) were open at the end of the run: the daily equity marks the position ` +
            'at the last close with no exit fee, and so does each constant long.');
    }
    if (dailyReturns < FEW_DAILY_RETURNS) {
        warnings.push(`Only ${dailyReturns} daily return(s): the volatility, Sharpe ratio and drawdown rest on very ` +
            'few points.');
    }
    return warnings;
}

/** baselines.json for a run with no R trades (or no trades at all): the holds, and no random entry. */
function computeHoldOnly({manifest, ledger, log, bars, spec, settings, window, fundingModelled, evalDir}) {
    const config = manifest.config;
    const code = log.trades.length === 0 ? 'no_trades' : 'no_r_trades';
    const funding = loadHoldFunding(config, manifest, window, evalDir);
    const risk = riskBasedComparison({ledger, bars, spec, settings, config, window, funding});
    const openAtEnd = log.trades.filter(t => t.open_at_end).length;
    return {
        version: BASELINES_VERSION,
        run_id: manifest.run_id,
        config_sha256: manifest.config_sha256,
        ledger_sha256: manifest.ledger_sha256,
        window: {from: config.from, to: config.to, bars: bars.length},
        settings: settings,
        strategy: {trades: log.trades.length, trades_with_r: 0, open_at_end: openAtEnd,
            exposure: risk.views.settlement.rows.strategy.exposure.value},
        random_entry_applies: false,
        random_entry_reason_code: code,
        random_entry_reason: RANDOM_ENTRY_REASONS[code],
        random_entry: null,
        random_entry_entry_cost_bound: null,
        risk_based: risk,
        warnings: holdOnlyWarnings({code, config, funding, window, fundingModelled, openAtEnd,
            dailyReturns: risk.daily_points.n - 1}),
    };
}

// ---------------------------------------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------------------------------------

function distributionRow(label, block, digits) {
    const d = block.distribution;
    const p = block.placement;
    const place = p === null ? 'n/a' : `${fmt(p.percentile, 1)}% (+/- ${fmt(p.mc_se * 100, 1)} s.e.; 95% ` +
        `${fmt(p.ci95[0] * 100, 1)} to ${fmt(p.ci95[1] * 100, 1)}), p = ${fmt(p.p_value, 4)}`;
    return `| ${label} | ${fmt(block.strategy, digits)} | ${fmt(d.mean, digits)} | ${fmt(d.sd, digits)} | ` +
        `${fmt(d.p5, digits)} | ${fmt(d.p50, digits)} | ${fmt(d.p95, digits)} | ${fmt(d.p99, digits)} | ` +
        `${block.runs_with_value} | ${place} |`;
}

function randomSection(title, r, strategyExposure) {
    const e = r.expectancy_r;
    const m = r.max_hold_minutes;
    const limit = m === null ? 'none' : `${m} minute${m === 1 ? '' : 's'}`;
    return [
        `### ${title}`, '',
        `${r.seeds_count} seeds (master seed ${r.master_seed}); each seed places ${r.trades_per_seed} trades ` +
        `(${r.long_per_seed} long, ${r.short_per_seed} short) at random times, no two overlapping. Stop distances ` +
        `and targets are resampled from ${r.resampling_pool_size} of the strategy's trades. Time limit: ${limit}. ` +
        `Entry fill: ${r.entry_fill === 'market' ? 'next open plus slippage, taker fee (the broker\'s market ' +
            'order)' : 'next open, maker fee, no slippage (a bound: better than any broker fill)'}.`, '',
        '| Figure | Strategy | Mean | Std dev | 5th | 50th | 95th | 99th | Runs | Share of random runs beaten |',
        '|---|---|---|---|---|---|---|---|---|---|',
        distributionRow('Expectancy (R)', e, 3),
        distributionRow('Profit factor', r.profit_factor, 2),
        distributionRow('Max drawdown (R, lower is better)', r.max_drawdown_r, 2), '',
        e.placement === null ? 'No verdict: the strategy\'s expectancy is not defined.' :
            `Expectancy 95th percentile of the random runs: ${fmt(e.distribution.p95, 3)} R (95% interval ` +
            `${fmt(e.distribution.p95_ci95[0], 3)} to ${fmt(e.distribution.p95_ci95[1], 3)}). The strategy's ` +
            `${fmt(e.strategy, 3)} R is ${r.passes_p95 ? 'ABOVE' : 'NOT above'} it` +
            `${r.passes_p95 && !r.passes_p95_upper_ci ? ', but not above the top of that interval' : ''}.`, '',
        `Exposure (share of the window in a position): strategy ${pct(strategyExposure)}, random runs ` +
        `${pct(r.diagnostics.mean_exposure)} on average. Exposure is reported, not matched.`, '',
        `Random runs: mean fees ` +
        `${fmt(r.diagnostics.mean_fees_r_per_trade, 3)} R per trade, exits ` +
        `${Object.entries(r.diagnostics.exit_mix).map(([k, v]) => `${k} ${pct(v)}`).join(', ')}.`, '']
        .concat(r.diagnostics.zero_contract_draws === undefined ? [] : [`Draws skipped for sizing to zero whole ` +
            `contracts: ${r.diagnostics.zero_contract_draws} (${pct(r.diagnostics.zero_contract_draws_share)} of ` +
            'the draws).', '']);
}

/** One row of a risk-based table: the figures of `seriesMetrics` for one account. */
function riskRow(label, m) {
    return `| ${label} | ${m.sample.daily_returns} | ${pct(m.total_return.value)} | ` +
        `${pct(m.annualised_return.value)} | ${pct(m.annualised_volatility.value)} | ${sharpeText(m)} | ` +
        `${pct(m.max_drawdown.value)} | ${fmt(m.return_over_max_drawdown.value, 2)} |`;
}

const RISK_TABLE_HEAD = ['| Row | Daily returns | Total return | Annualised return | Annualised volatility | ' +
    'Sharpe (standard error) | Max drawdown | Annualised return / max drawdown |', '|---|---|---|---|---|---|---|---|'];

/** The markdown section for a run with no R trades: random entry does not apply, the holds do. */
function renderHoldOnlySection(b) {
    if (b.risk_based === null) {                    // a futures run with no R trade: no hold to show either
        return [SECTION_START, '## Baselines', '',
            'Backtest analysis only: no order was placed anywhere.', '',
            `Strategy: ${b.strategy.trades} trade${b.strategy.trades === 1 ? '' : 's'}, none with an R multiple. ` +
            `Window ${b.window.from} to ${b.window.to} (${b.window.bars} bars).`, '',
            '### Read this first', '', ...b.warnings.map(w => `- ${w}`), '',
            '## Random entry', '', `**Does not apply.** ${b.random_entry_reason} Nothing was computed for it and ` +
            'there is no random-entry verdict.', '', SECTION_END].join('\n');
    }
    const r = b.risk_based;
    const {settlement, usd} = r.views;
    const h = r.holds;
    const longLabel = (x, suffix) => `Constant long, ${fmt(x.leverage, 2)}x equity (${x.notional_usd} USD)${suffix}`;
    const rows = (view, withHold) => [
        riskRow('Strategy', view.rows.strategy),
        ...(withHold ? [riskRow('Hold the coin (no contract, fee or funding)', view.rows.hold_coin)] : []),
        riskRow(longLabel(h.constant_long_1x, ''), view.rows.constant_long_1x),
        ...(view.rows.constant_long_matched === null ? [] :
            [riskRow(longLabel(h.constant_long_matched, ', the strategy\'s average leverage'),
                view.rows.constant_long_matched)])];
    const f = r.funding;
    const fundingText = f.source === 'history' ? `from the run's funding history (${f.rows_used} hourly entries, ` +
        `${f.gaps} gap${f.gaps === 1 ? '' : 's'})` : (f.source === 'constant_rate' ?
        `at the constant rate ${f.constant_rate_8h} per 8 hours` : 'none (funding was not modelled)');
    return [SECTION_START, '## Baselines', '',
        'Backtest analysis only: no order was placed anywhere. What the baselines control for, and what they do not, ' +
        'is in docs/backtest-baselines.md.', '',
        `Strategy: ${b.strategy.trades} trade${b.strategy.trades === 1 ? '' : 's'}, none with an R multiple. ` +
        `Window ${b.window.from} to ${b.window.to} (${b.window.bars} bars).`, '',
        '### Read this first', '', ...b.warnings.map(w => `- ${w}`), '',
        '## Random entry', '',
        `**Does not apply.** ${b.random_entry_reason} Nothing was computed for it and there is no random-entry ` +
        'verdict.', '',
        '## Buy and hold, on the risk-based metrics', '',
        `Over the run's ${r.daily_points.n} daily points (${r.daily_points.first} to ${r.daily_points.last}), the ` +
        'same bars, with the metrics of docs/backtest-metrics.md. The Sharpe ratio has a risk-free rate of 0 and its ' +
        'standard error in brackets; the error ignores autocorrelation, so a gap of less than about two standard ' +
        'errors between two rows cannot be told from noise. **Each table is in one currency. The two are not ' +
        'comparable with each other.**', '',
        `### In ${settlement.currency} (the account's settlement currency)`, '',
        ...RISK_TABLE_HEAD, ...rows(settlement, false), '',
        `Holding the coin has no row here: its ${settlement.currency} return and volatility are 0 by definition.`, '',
        '### In USD (the same accounts valued at the daily close)', '',
        ...RISK_TABLE_HEAD, ...rows(usd, true), '',
        `- Constant long: ${h.constant_long_1x.definition}. Entry price ${h.constant_long_1x.entry_price}. ` +
        `Funding: ${fundingText}.`,
        h.constant_long_matched.not_shown === undefined ? `- At the strategy's leverage: ` +
            `${h.constant_long_matched.definition}.` :
            `- No constant long at the strategy's leverage: ${h.constant_long_matched.not_shown}.`,
        `- Hold the coin: ${h.hold_coin.definition}.`,
        '', SECTION_END].join('\n');
}

/** The markdown section appended to report.md. */
function renderBaselinesSection(b) {
    if (b.random_entry_applies === false) {
        return renderHoldOnlySection(b);
    }
    const bh = b.buy_and_hold;
    const s = b.strategy_beside;
    const row = (label, x) => `| ${label} | ${pct(x.total_return_usd)} | ${pct(x.max_drawdown_usd)} | ` +
        `${fmt(x.return_to_drawdown_usd, 2)} | ${pct(x.total_return_coin)} | ${pct(x.max_drawdown_coin)} | ` +
        `${fmt(x.return_to_drawdown_coin, 2)} |`;
    const lines = [SECTION_START, '## Baselines', '',
        'Backtest analysis only: no order was placed anywhere. What the baselines control for, and what they do not, ' +
        'is in docs/backtest-baselines.md.', '',
        `Strategy: ${b.strategy.trades} trades with an R multiple, expectancy ${fmt(b.strategy.expectancy_r)} R. ` +
        `Window ${b.window.from} to ${b.window.to} (${b.window.bars} bars).`, ''];
    if (b.warnings.length) {
        lines.push('### Read this first', '', ...b.warnings.map(w => `- ${w}`), '');
    }
    lines.push('## Random entry', '');
    lines.push(...randomSection('Random entry, broker fills', b.random_entry, b.strategy.exposure));
    lines.push(...randomSection('Same, with the entry cost bound (maker fee, no slippage on entry)',
        b.random_entry_entry_cost_bound, b.strategy.exposure));
    if (bh === null) {
        lines.push('## Buy and hold', '', b.buy_and_hold_reason, '', SECTION_END);
        return lines.join('\n');
    }
    lines.push('## Buy and hold', '',
        `Same bars (${bh.first_open} first open, ${bh.last_close} last close), starting equity ` +
        `${bh.starting_equity_coin} coin. Drawdowns use 1-minute closes. Return to drawdown is the total return ` +
        'divided by the maximum drawdown.', '',
        '| Row | Return (USD) | Max drawdown (USD) | Return / drawdown (USD) | Return (coin) | Max drawdown (coin) | ' +
        'Return / drawdown (coin) |',
        '|---|---|---|---|---|---|---|',
        row('Hold the coin', bh.hold_coin),
        row('Constant coin-margined long, fixed USD size', bh.perpetual_long),
        row(`Strategy at a fixed ${pct(s.risk_fraction, 2)} risk per trade (drawdown on closed trades only: ` +
            'understated, so the ratio is an upper bound)', s.fixed_fraction));
    if (s.actual_account) {
        lines.push(`| Strategy, the run's own account (open trades marked) | ` +
            `${pct(s.actual_account.total_return_usd)} | n/a | n/a | ` +
            `${pct(s.actual_account.total_return_coin)} | n/a | n/a |`);
    }
    lines.push('', `- Hold the coin: ${bh.hold_coin.definition}. In coin terms its return and drawdown are zero.`,
        `- Constant long: ${bh.perpetual_long.definition}. Funding modelled: ` +
        `${bh.perpetual_long.funding_modelled ? 'yes' : 'NO'}. Its USD delta is about twice the coin's, because the ` +
        'collateral is the coin too.',
        `- Strategy rows: ${s.fixed_fraction.definition}. The risk fraction is the engine's riskPct at this commit ` +
        '(the run manifest does not record it); the USD columns value the coin equity at the close of each exit bar.',
        '', SECTION_END);
    return lines.join('\n');
}

/**
 * Write baselines.json and put the baselines section into report.md (replacing an earlier one).
 * @returns {{file: string, reportFile: string}}
 */
function writeBaselines(runDir, baselines) {
    const file = path.join(runDir, 'baselines.json');
    fs.writeFileSync(file, JSON.stringify(baselines, null, 2) + '\n');
    const reportFile = path.join(runDir, 'report.md');
    const section = renderBaselinesSection(baselines);
    let text = fs.existsSync(reportFile) ? fs.readFileSync(reportFile, 'utf8') : '';
    const from = text.indexOf(SECTION_START);
    const to = text.indexOf(SECTION_END);
    if (from >= 0 && to > from) {
        text = text.slice(0, from) + section + text.slice(to + SECTION_END.length);
    } else {
        text = (text === '' ? `# Backtest report: ${baselines.run_id}\n\n` : text.trimEnd() + '\n\n') + section + '\n';
    }
    fs.writeFileSync(reportFile, text);
    return {file, reportFile};
}

/** The Sharpe ratio of one `seriesMetrics` result, with its standard error, as the console prints it. */
function sharpeText(m) {
    return m.sharpe.value === null ? 'n/a' : `${fmt(m.sharpe.value, 2)} (${fmt(m.sharpe.standard_error, 2)})`;
}

/** The console text for a run with no R trades: why random entry does not apply, then the rows of each currency. */
function summariseHoldOnly(b) {
    if (b.risk_based === null) {
        return `[baselines] ${b.run_id}: the random-entry baseline does not apply. ${b.random_entry_reason}`;
    }
    const {settlement, usd} = b.risk_based.views;
    const line = (name, m) => `${name} Sharpe ${sharpeText(m)}, return ${pct(m.annualised_return.value)} a year, ` +
        `max drawdown ${pct(m.max_drawdown.value)}`;
    const part = (view, withHold) => [line('strategy', view.rows.strategy), ...(withHold ?
        [line('hold the coin', view.rows.hold_coin)] : []), line('constant long 1x', view.rows.constant_long_1x),
    ...(view.rows.constant_long_matched === null ? [] :
        [line('constant long at the strategy\'s leverage', view.rows.constant_long_matched)])].join('; ');
    return `[baselines] ${b.run_id}: the random-entry baseline does not apply. ${b.random_entry_reason}\n` +
        `[baselines] ${b.risk_based.daily_points.n - 1} daily returns. In ${settlement.currency}: ` +
        `${part(settlement, false)}.\n[baselines] In USD (not comparable with the ${settlement.currency} figures): ` +
        `${part(usd, true)}.`;
}

/** The summary the command prints. */
function summarise(b) {
    if (b.random_entry_applies === false) {
        return summariseHoldOnly(b);
    }
    const r = b.random_entry;
    const e = r.expectancy_r;
    return e.placement === null ? `[baselines] ${b.run_id}: strategy expectancy not defined` :
        `[baselines] ${b.run_id}: expectancy ${fmt(e.strategy)} R against random-entry 95th percentile ` +
        `${fmt(e.distribution.p95)} R over ${r.seeds_count} seeds (${r.passes_p95 ? 'above' : 'not above'}); ` +
        `percentile ${fmt(e.placement.percentile, 1)} +/- ${fmt(e.placement.mc_se * 100, 1)}`;
}

module.exports = {
    computeBaselines, writeBaselines, renderBaselinesSection, summarise, verifyRunHashes, runRandomEntry,
    strategyProfile, runWarnings, buildContext, simulateTrade, generateSeedTrades, costSettings, deriveSeeds,
    loadRunBars, markFeeRate,
    summariseDistribution, placement, quantileInterval, buyAndHold, strategyBeside, BaselineError,
    readLedger, riskBasedComparison, constantLong, loadHoldFunding, holdOnlyWarnings, dayOffsetMs,
    RANDOM_ENTRY_REASONS,
    DEFAULT_SEEDS, DEFAULT_MASTER_SEED, SECTION_START, SECTION_END,
};
