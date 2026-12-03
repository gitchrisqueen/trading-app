/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Backtest metrics from a trade log (src/backtest/tradelog.js). Exact definitions, what each figure can hide and the
 * reporting rule are in docs/backtest-metrics.md.
 *
 * Rules this file keeps:
 *  - every figure carries the sample size it rests on (`n`);
 *  - no trade is dropped silently: trades without an R multiple are counted in `exclusions`;
 *  - a figure that is not defined (no losing trade, fewer than two trades, ...) is `null` with a reason, never
 *    0 or Infinity;
 *  - the output is deterministic for a given seed: the bootstrap uses its own seeded generator, no wall clock.
 */

const WEEK_MS = 7 * 24 * 3600 * 1000;
const MONDAY_EPOCH_MS = Date.UTC(1970, 0, 5);               // a Monday: weekly blocks run Monday to Sunday, UTC
const MONTH_MS = 365.25 / 12 * 24 * 3600 * 1000;
const MINUTE_MS = 60000;
const Z_975 = 1.959963984540054;
const Z_80_POWER = 0.8416212335729143;
const DEFAULTS = Object.freeze({seed: 1, bootstrapReps: 10000, riskFractions: [0.005, 0.01]});
const SMALL_SAMPLE = 30;
const GO_NO_GO_MIN_TRADES = 100;
const MIN_BLOCKS = 30;

/** Monday 00:00 UTC on or before a timestamp. */
function weekStartMs(ms) {
    return MONDAY_EPOCH_MS + Math.floor((ms - MONDAY_EPOCH_MS) / WEEK_MS) * WEEK_MS;
}

/** Number of calendar weeks touched by a run, including any partial endpoints. */
function weekCount(fromMs, toMs) {
    return Math.max(1, Math.ceil((toMs - weekStartMs(fromMs)) / WEEK_MS));
}

// Two-sided 95% t critical values, df 1 to 30
const T_975 = [12.7062047, 4.30265273, 3.18244631, 2.77644511, 2.57058184, 2.44691185, 2.36462425, 2.30600414,
    2.26215716, 2.22813885, 2.20098516, 2.17881283, 2.16036866, 2.14478669, 2.13144955, 2.1199053, 2.11047152,
    2.10092204, 2.09302405, 2.08596345, 2.07961384, 2.07387307, 2.06865761, 2.0639016, 2.05953855, 2.05552944,
    2.05183052, 2.04840714, 2.04522964, 2.04227246];

/** Two-sided 95% critical value of Student's t with `df` degrees of freedom. */
function tCritical(df) {
    if (df <= T_975.length) {
        return T_975[df - 1];
    }
    // Cornish-Fisher expansion about the normal value, accurate to about 1e-4 from df 31
    const z = Z_975;
    return z + (z ** 3 + z) / (4 * df) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * df * df);
}

/** Deterministic 32-bit generator (mulberry32): a float in [0, 1) per call. */
function seededRandom(seed) {
    let a = seed >>> 0;
    return function next() {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => sum(xs) / xs.length;

/** Sample standard deviation (n - 1), or null for fewer than two values. */
function stdev(xs) {
    if (xs.length < 2) {
        return null;
    }
    const m = mean(xs);
    return Math.sqrt(sum(xs.map(x => (x - m) ** 2)) / (xs.length - 1));
}

function median(sorted) {
    const n = sorted.length;
    return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

/** Quantile of a sorted array, linear interpolation between order statistics. */
function quantile(sorted, p) {
    const pos = p * (sorted.length - 1);
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Wilson 95% interval for a share. */
function wilson(wins, n) {
    const p = wins / n;
    const z2 = Z_975 * Z_975;
    const centre = (p + z2 / (2 * n)) / (1 + z2 / n);
    const half = Z_975 * Math.sqrt(p * (1 - p) / n + z2 / (4 * n * n)) / (1 + z2 / n);
    return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

const undef = (reason, extra) => Object.assign({value: null, reason: reason}, extra);

/** Expectancy: the mean R of a list of R multiples. */
function expectancyR(rs) {
    return mean(rs);
}

/**
 * Profit factor of a list of R multiples: gross profit in R (R > 0) over gross loss in R (R < 0). `value` is null
 * when there is no losing trade (the ratio is not defined).
 */
function profitFactorOf(rs) {
    const grossWin = sum(rs.filter(r => r > 0));
    const grossLoss = -sum(rs.filter(r => r < 0));
    return {value: grossLoss > 0 ? grossWin / grossLoss : null, gross_profit_r: grossWin, gross_loss_r: grossLoss};
}

/**
 * Block bootstrap of the mean R by calendar week of exit (UTC, Monday to Sunday). Whole weeks are drawn with
 * replacement from the weeks that have a trade; each replicate is total R over total trades of the drawn weeks.
 * Percentile interval.
 */
function blockBootstrap(trades, reps, seed) {
    const blocks = new Map();
    for (const t of trades) {
        const key = Math.floor((t.exit_ms - MONDAY_EPOCH_MS) / WEEK_MS);
        const b = blocks.get(key) || {sum: 0, n: 0};
        b.sum += t.r_multiple;
        b.n += 1;
        blocks.set(key, b);
    }
    const list = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(e => e[1]);
    const out = {blocks: list.length, reps: reps, seed: seed};
    if (list.length < 2) {
        return Object.assign(out, {low: null, high: null,
            reason: 'fewer than 2 weekly blocks: nothing to resample'});
    }
    const random = seededRandom(seed);
    const means = new Float64Array(reps);
    for (let r = 0; r < reps; r++) {
        let total = 0;
        let count = 0;
        for (let k = 0; k < list.length; k++) {
            const b = list[Math.floor(random() * list.length)];
            total += b.sum;
            count += b.n;
        }
        means[r] = total / count;
    }
    const sorted = Array.from(means).sort((a, b) => a - b);
    return Object.assign(out, {low: quantile(sorted, 0.025), high: quantile(sorted, 0.975), reason: null});
}

/** Max drawdown of cumulative R, from a start of 0 R (the opening level counts as a peak). */
function drawdownR(rs) {
    let cum = 0;
    let peak = 0;
    let worst = 0;
    for (const r of rs) {
        cum += r;
        peak = Math.max(peak, cum);
        worst = Math.max(worst, peak - cum);
    }
    return worst;
}

/** Max drawdown fraction of an equity curve that risks `fraction` of equity per trade (R trades compound). */
function drawdownPct(rs, fraction) {
    let equity = 1;
    let peak = 1;
    let worst = 0;
    for (const r of rs) {
        equity = Math.max(0, equity * (1 + fraction * r));
        peak = Math.max(peak, equity);
        worst = Math.max(worst, (peak - equity) / peak);
    }
    return {risk_fraction: fraction, max_drawdown_pct: worst * 100, final_equity_multiple: equity, n: rs.length,
        ruined: equity === 0};
}

function longestLosingStreak(rs) {
    let longest = 0;
    let run = 0;
    for (const r of rs) {
        run = r <= 0 ? run + 1 : 0;
        longest = Math.max(longest, run);
    }
    return longest;
}

/** Share of the replay window spent in a position: the union of the trades' bars, inclusive of entry and exit bar. */
function exposure(trades, window) {
    if (!window || !(window.to_ms > window.from_ms)) {
        return undef('no replay window given');
    }
    const spans = trades.filter(t => Number.isFinite(t.entry_ms) && Number.isFinite(t.exit_ms))
        .map(t => [Math.max(t.entry_ms, window.from_ms), Math.min(t.exit_ms + MINUTE_MS, window.to_ms)])
        .filter(s => s[1] > s[0]).sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let end = -Infinity;
    for (const [from, to] of spans) {
        const start = Math.max(from, end);
        if (to > start) {
            covered += to - start;
            end = to;
        }
    }
    return {value: covered / (window.to_ms - window.from_ms), n: spans.length, in_position_minutes: covered / MINUTE_MS,
        window_minutes: (window.to_ms - window.from_ms) / MINUTE_MS};
}

function byYear(trades, window) {
    const years = new Map();
    const touch = (y) => {
        if (!years.has(y)) {
            years.set(y, []);
        }
        return years.get(y);
    };
    if (window && window.to_ms > window.from_ms) {
        for (let y = new Date(window.from_ms).getUTCFullYear(); y <= new Date(window.to_ms - 1).getUTCFullYear(); y++) {
            touch(y);
        }
    }
    for (const t of trades) {
        touch(new Date(t.exit_ms).getUTCFullYear()).push(t.r_multiple);
    }
    return [...years.entries()].sort((a, b) => a[0] - b[0]).map(([year, rs]) => ({
        year: year,
        n: rs.length,
        total_r: rs.length ? sum(rs) : null,
        mean_r: rs.length ? mean(rs) : null,
        win_rate: rs.length ? rs.filter(r => r > 0).length / rs.length : null,
        small_sample: rs.length < SMALL_SAMPLE,
    }));
}

/**
 * Compute the metrics.
 * @param {Array} trades   rows from buildTradeLog
 * @param {Object} [options]
 * @param {number} [options.seed=1]             bootstrap seed
 * @param {number} [options.bootstrapReps=10000]
 * @param {number[]} [options.riskFractions]    fixed fractions of equity risked per trade for the equity curve
 * @param {{from_ms: number, to_ms: number}} [options.window]  the replay window, for exposure and trades per month
 * @param {number} [options.unfilledBrackets=0] entries that never filled (reported, not in any metric)
 * @param {boolean} [options.fundingModelled]   whether the run charged funding (echoed into the output)
 * @returns {Object} metrics.json content
 */
function computeMetrics(trades, options = {}) {
    const opts = Object.assign({}, DEFAULTS);
    for (const key of Object.keys(DEFAULTS)) {
        if (options[key] !== undefined) {
            opts[key] = options[key];
        }
    }
    opts.window = options.window;
    opts.unfilledBrackets = options.unfilledBrackets;
    opts.fundingModelled = options.fundingModelled;
    const withR = trades.filter(t => Number.isFinite(t.r_multiple) && Number.isFinite(t.exit_ms));
    const ordered = withR.slice().sort((a, b) => a.exit_ms - b.exit_ms || a.entry_ms - b.entry_ms ||
        a.trade_id - b.trade_id);
    const rs = ordered.map(t => t.r_multiple);
    const n = rs.length;

    const excludedByReason = {};
    for (const t of trades) {
        if (!withR.includes(t)) {
            const reason = t.r_null_reason || 'no R multiple';
            excludedByReason[reason] = (excludedByReason[reason] || 0) + 1;
        }
    }
    const exclusions = {
        trades_in_log: trades.length,
        trades_in_metrics: n,
        trades_excluded: trades.length - n,
        excluded_by_reason: excludedByReason,
        never_filled_brackets: opts.unfilledBrackets || 0,
        open_at_end_of_run: trades.filter(t => t.open_at_end).length,
    };

    const out = {
        sample: {trades: n, seed: opts.seed, bootstrap_reps: opts.bootstrapReps, funding_modelled:
            opts.fundingModelled === undefined ? null : opts.fundingModelled},
        exclusions: exclusions,
        warnings: [],
    };
    const warn = (text) => out.warnings.push(text);
    if (exclusions.trades_excluded > 0) {
        warn(`${exclusions.trades_excluded} of ${trades.length} trades have no R multiple and are in no R metric ` +
            `(see exclusions).`);
    }
    if (exclusions.open_at_end_of_run > 0) {
        warn(`${exclusions.open_at_end_of_run} trade(s) were still open at the end of the run.`);
    }
    if (n === 0) {
        warn('No trades with an R multiple: no metric is defined.');
        for (const key of ['win_rate', 'expectancy_r', 'median_r', 'profit_factor', 'average_win_r', 'average_loss_r',
            'max_drawdown_r', 'longest_losing_streak', 'exposure', 'trades_per_month', 'best_year_share_of_total_r',
            'best_5pct_trades_share_of_total_r', 'fees_r', 'funding_r', 'min_detectable_edge_r']) {
            out[key] = undef('no trades', {n: 0});
        }
        out.max_drawdown_pct = [];
        out.by_year = byYear([], opts.window);
        out.exposure = exposure([], opts.window);
        return out;
    }

    const sorted = rs.slice().sort((a, b) => a - b);
    const wins = rs.filter(r => r > 0);
    const losses = rs.filter(r => r < 0);
    const breakeven = n - wins.length - losses.length;
    const totalR = sum(rs);

    const [wLow, wHigh] = wilson(wins.length, n);
    out.win_rate = {value: wins.length / n, wins: wins.length, losses: losses.length, breakeven: breakeven, n: n,
        ci95_wilson: [wLow, wHigh], definition: 'wins (R > 0) / trades; a breakeven trade is not a win'};

    const sd = stdev(rs);
    const se = sd === null ? null : sd / Math.sqrt(n);
    const boot = blockBootstrap(ordered, opts.bootstrapReps, opts.seed);
    out.expectancy_r = {
        value: expectancyR(rs), n: n, total_r: totalR,
        standard_error: se, standard_error_reason: se === null ? 'fewer than 2 trades' : null,
        stdev_r: sd,
        bootstrap_ci95: boot.low === null ? null : [boot.low, boot.high],
        bootstrap_reason: boot.reason, bootstrap_blocks: boot.blocks, bootstrap_reps: boot.reps,
        bootstrap_seed: boot.seed,
        ci_excludes_zero: null,
        ci_reliable: false,
        ci_reliable_reason: null,
    };
    // A percentile interval on few weeks or few trades has poor coverage: no verdict on zero is offered for it
    const ci = out.expectancy_r;
    if (boot.low === null) {
        ci.ci_reliable_reason = boot.reason;
    } else if (n < SMALL_SAMPLE || boot.blocks < MIN_BLOCKS) {
        ci.ci_reliable_reason = `fewer than ${SMALL_SAMPLE} trades or ${MIN_BLOCKS} weekly blocks (${n} trades, ` +
            `${boot.blocks} blocks): the interval is too rough to say whether it excludes zero`;
    } else {
        ci.ci_reliable = true;
        ci.ci_excludes_zero = boot.low > 0 || boot.high < 0;
    }
    out.median_r = {value: median(sorted), n: n};

    const pf = profitFactorOf(rs);
    out.profit_factor = pf.value !== null ?
        {value: pf.value, gross_profit_r: pf.gross_profit_r, gross_loss_r: pf.gross_loss_r, n: n} :
        undef('no losing trade: the ratio is not defined', {gross_profit_r: pf.gross_profit_r, gross_loss_r: 0, n: n});
    out.average_win_r = wins.length ? {value: mean(wins), n: wins.length} :
        undef('no winning trade', {n: 0});
    out.average_loss_r = losses.length ? {value: mean(losses), n: losses.length} :
        undef('no losing trade', {n: 0});

    out.max_drawdown_r = {value: drawdownR(rs), n: n};
    out.max_drawdown_pct = opts.riskFractions.map(f => drawdownPct(rs, f));
    out.longest_losing_streak = {value: longestLosingStreak(rs), n: n,
        definition: 'consecutive trades with R <= 0, in exit order'};

    out.exposure = exposure(trades, opts.window);
    if (opts.window && opts.window.to_ms - opts.window.from_ms >= MONTH_MS) {
        const months = (opts.window.to_ms - opts.window.from_ms) / MONTH_MS;
        out.trades_per_month = {value: trades.length / months, n: trades.length, months: months};
    } else if (opts.window && opts.window.to_ms > opts.window.from_ms) {
        out.trades_per_month = undef('the replay window is shorter than one month: a monthly rate would be ' +
            'an extrapolation', {n: trades.length});
    } else {
        out.trades_per_month = undef('no replay window given', {n: trades.length});
    }

    out.by_year = byYear(ordered, opts.window);
    if (totalR > 0) {
        const best = out.by_year.filter(y => y.n > 0).reduce((a, b) => (b.total_r > a.total_r ? b : a));
        out.best_year_share_of_total_r = {value: best.total_r / totalR, year: best.year, year_total_r: best.total_r,
            year_trades: best.n, total_r: totalR, n: n};
        const k = Math.ceil(0.05 * n);
        const top = sum(sorted.slice(n - k));
        out.best_5pct_trades_share_of_total_r = {value: top / totalR, top_trades: k, top_total_r: top,
            total_r: totalR, n: n, definition: 'the best ceil(5% of n) trades'};
    } else {
        const why = 'total R is not above 0: a share of it is not meaningful';
        out.best_year_share_of_total_r = undef(why, {total_r: totalR, n: n});
        out.best_5pct_trades_share_of_total_r = undef(why, {total_r: totalR, n: n});
    }

    out.fees_r = {value: sum(ordered.map(t => t.fees_r)), n: n, definition: 'total fees paid, in R (a cost)'};
    out.funding_r = {value: sum(ordered.map(t => t.funding_r)), n: n,
        funding_modelled: opts.fundingModelled === undefined ? null : opts.fundingModelled,
        definition: 'total funding received, in R (negative is paid); 0 when the run did not model funding'};

    if (se === null || se === 0) {
        out.min_detectable_edge_r = undef(se === 0 ? 'zero variance in R: the sample cannot support an interval' :
            'fewer than 2 trades', {n: n});
    } else {
        const t = tCritical(n - 1);
        const bootHalf = boot.low === null ? null : (boot.high - boot.low) / 2;
        // The wider of the two standard errors: the plain one and the one the weekly bootstrap implies
        const seUsed = bootHalf === null ? se : Math.max(se, bootHalf / Z_975);
        out.min_detectable_edge_r = {
            value: (t + Z_80_POWER) * seUsed, n: n, power: 0.8, critical_value: t,
            standard_error_used: seUsed,
            ci_half_width_95: t * seUsed,
            standard_error_plain: se, bootstrap_half_width: bootHalf,
            definition: 'the smallest true average edge this sample would reliably (80% power) tell from zero at ' +
                '95%: (t + 0.8416) x se, with se the larger of the plain and the bootstrap standard error. ' +
                'ci_half_width_95 (t x se) is the smaller 50%-power figure: an edge that size is missed half the time',
        };
    }

    // The words a reader should see next to the numbers
    if (n < SMALL_SAMPLE) {
        warn(`Very small sample: ${n} trade${n === 1 ? '' : 's'}. ` +
            `Every figure here is a rough indication, not an estimate.`);
    }
    if (n < GO_NO_GO_MIN_TRADES) {
        warn(`${n} trade${n === 1 ? ' is' : 's is'} below the 100-trade floor of the go/no-go criteria.`);
    }
    if (boot.blocks >= 2 && boot.blocks < MIN_BLOCKS) {
        warn(`The bootstrap interval rests on ${boot.blocks} weekly blocks (fewer than ${MIN_BLOCKS}); ` +
            `it is probably too narrow.`);
    }
    const mde = out.min_detectable_edge_r.value;
    if (mde !== null && Math.abs(out.expectancy_r.value) <= mde) {
        warn(`The measured expectancy (${out.expectancy_r.value.toFixed(3)} R) is no larger than the smallest ` +
            `edge this sample can tell from zero (${mde.toFixed(3)} R).`);
    }
    return out;
}

module.exports = {computeMetrics, blockBootstrap, seededRandom, tCritical, drawdownR, drawdownPct, wilson,
    expectancyR, profitFactorOf, quantile, stdev, DEFAULTS, WEEK_MS, MONDAY_EPOCH_MS, weekStartMs, weekCount};
