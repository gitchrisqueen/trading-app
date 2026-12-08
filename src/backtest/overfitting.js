/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The overfitting statistics (docs/eval-stats.md): the corrections for picking the best of many tries.
 *
 *  - Deflated Sharpe ratio (Bailey and Lopez de Prado, 2014): the probabilistic Sharpe ratio of the candidate against
 *    the Sharpe ratio the best of N trials would reach by luck alone.
 *  - Probability of backtest overfitting (Bailey, Borwein, Lopez de Prado and Zhu, 2017): combinatorially symmetric
 *    cross-validation over the parameter sets of one family.
 *  - Hansen's test for superior predictive ability (Hansen, 2005): do any of the family's parameter sets beat random
 *    entry, allowing for having searched over all of them.
 *
 * Every statistic works on a weekly basis, never per trade, so trials that trade at different rates are comparable:
 * net R per calendar week (`weekly_r` in the trial ledger) for a strategy with R multiples, and the weekly return on
 * equity in BTC (`weekly_return`; for carry, its judged series compounded by week) for a strategy without them. The
 * two bases are never mixed in one statistic. Nothing is annualised inside the formulas.
 *
 * Rules this file keeps:
 *  - pure and deterministic: no clock, no Math.random(); anything resampled takes an injected random source;
 *  - a case the formula cannot support returns {status: 'cannot_compute', reason} with a named reason, never NaN;
 *  - where two readings are defensible, the one less likely to pass a lucky strategy (docs/eval-stats.md, Decisions);
 *  - the thresholds live in one frozen object, THRESHOLDS.
 *
 * Backtest evaluation only: nothing here places an order or talks to an exchange.
 */

'use strict';

const {seededRandom} = require('./metrics');
const wft = require('./walkforward-trials');
const {trainingMatrix, B2_BLOCKS, MAX_B2_FOLDS} = require('./walkforward-pbo');
const {configurationKeys, summariseEquityReturns} = require('./trials');

const EULER_GAMMA = 0.5772156649015329;
const THRESHOLDS = Object.freeze({dsr_min: 0.95, pbo_max: 0.25, spa_p_max: 0.05});
const DEFAULTS = Object.freeze({
    minWeeks: 30,              // fewest weeks for a Sharpe ratio, its moments or a bootstrap (as metrics.js MIN_BLOCKS)
    blocks: 16,                // S, the number of blocks the weeks are cut into for the cross-validation
    minBlockWeeks: 4,          // fewest weeks in one block
    maxCombinations: 100000,   // above this many combinations, a seeded random sample of this size is drawn
    spaReps: 10000,            // bootstrap resamples for the SPA test
    spaMinWeeks: 104,          // fewest weeks for the SPA test: below about two years its size runs above nominal
    seed: 1,
});
const WEEKS_PER_YEAR = 52;     // used only to show an annualised Sharpe ratio beside the weekly one
// Strategies with no R multiple (benchmarks that place no stop): judged on a weekly return series, not on weekly R
// (docs/eval-stats.md, "Benchmarks: two bases"). Carry is judged on its judged daily series (go/no-go
// pre-registration 4C).
const NO_R_STRATEGIES = Object.freeze(['tsmom', 'carry']);
const BASES = Object.freeze({r: 'weekly_r', equity: 'weekly_return_btc', carry: 'carry_judged_weekly_usd'});
const MAX_BLOCKS = 30;

class StatsError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'StatsError';
        this.code = code;
    }
}

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const cannot = (reason, detail, extra) =>
    Object.assign({status: 'cannot_compute', reason: reason, detail: detail, value: null}, extra || {});

// ---------------------------------------------------------------------------------------------------------
// The normal distribution
// ---------------------------------------------------------------------------------------------------------

/**
 * Standard normal distribution function, Phi(x). Hart's double-precision algorithm 5666 as given by West (2005),
 * "Better approximations to cumulative normal functions": absolute error about 1e-14 or less.
 */
function normCdf(x) {
    if (Number.isNaN(x)) throw new StatsError('BAD_INPUT', 'normCdf of NaN');
    const a = Math.abs(x);
    let c;
    if (a > 37) {
        c = 0;
    } else {
        const e = Math.exp(-a * a / 2);
        if (a < 7.07106781186547) {
            let n = 3.52624965998911e-02 * a + 0.700383064443688;
            n = n * a + 6.37396220353165;
            n = n * a + 33.912866078383;
            n = n * a + 112.079291497871;
            n = n * a + 221.213596169931;
            n = n * a + 220.206867912376;
            let d = 8.83883476483184e-02 * a + 1.75566716318264;
            d = d * a + 16.064177579207;
            d = d * a + 86.7807322029461;
            d = d * a + 296.564248779674;
            d = d * a + 637.333633378831;
            d = d * a + 793.826512519948;
            d = d * a + 440.413735824752;
            c = e * n / d;
        } else {
            let b = a + 0.65;
            b = a + 4 / b;
            b = a + 3 / b;
            b = a + 2 / b;
            b = a + 1 / b;
            c = e / b / 2.506628274631;
        }
    }
    return x > 0 ? 1 - c : c;
}

const ACKLAM_A = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02,
    -3.066479806614716e+01, 2.506628277459239e+00];
const ACKLAM_B = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01,
    -1.328068155288572e+01];
const ACKLAM_C = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00,
    4.374664141464968e+00, 2.938163982698783e+00];
const ACKLAM_D = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];

/**
 * Inverse of the standard normal distribution function, Phi^-1(p) for 0 < p < 1: Acklam's rational approximation
 * (relative error 1.15e-9) refined by one Halley step on normCdf, which brings it to about 1e-15.
 */
function normInv(p) {
    if (!(p > 0 && p < 1)) throw new StatsError('BAD_INPUT', `normInv needs 0 < p < 1, got ${p}`);
    const low = 0.02425;
    let x;
    if (p < low) {
        const q = Math.sqrt(-2 * Math.log(p));
        x = (((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q + ACKLAM_C[4]) * q +
            ACKLAM_C[5]) / ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1);
    } else if (p <= 1 - low) {
        const q = p - 0.5;
        const r = q * q;
        x = (((((ACKLAM_A[0] * r + ACKLAM_A[1]) * r + ACKLAM_A[2]) * r + ACKLAM_A[3]) * r + ACKLAM_A[4]) * r +
            ACKLAM_A[5]) * q / (((((ACKLAM_B[0] * r + ACKLAM_B[1]) * r + ACKLAM_B[2]) * r + ACKLAM_B[3]) * r +
            ACKLAM_B[4]) * r + 1);
    } else {
        const q = Math.sqrt(-2 * Math.log(1 - p));
        x = -(((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q + ACKLAM_C[4]) * q +
            ACKLAM_C[5]) / ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1);
    }
    const e = normCdf(x) - p;
    const u = e * Math.sqrt(2 * Math.PI) * Math.exp(x * x / 2);
    return x - u / (1 + x * u / 2);
}

// ---------------------------------------------------------------------------------------------------------
// Weekly moments
// ---------------------------------------------------------------------------------------------------------

/**
 * The moments of a weekly R series: `weeks`, `mean`, `sd` (sample, n - 1), `sharpe` (mean / sd, per week; null when
 * sd is 0 or there are fewer than 2 weeks), `skew` and `kurtosis` (population moments, kurtosis NOT excess: 3 for a
 * normal series; null below 3 weeks or at zero variance), as the trial ledger computes them per trade.
 * A week with no trade is a week of zero R, and stays in the series (docs/eval-stats.md, "Empty weeks").
 */
function weeklyMoments(values) {
    if (!Array.isArray(values) || values.some(v => !finite(v))) {
        throw new StatsError('BAD_INPUT', 'weekly values must be an array of finite numbers');
    }
    const n = values.length;
    const mean = n ? values.reduce((a, b) => a + b, 0) / n : null;
    let m2 = 0;
    let m3 = 0;
    let m4 = 0;
    for (const v of values) {
        const d = v - mean;
        m2 += d * d;
        m3 += d * d * d;
        m4 += d * d * d * d;
    }
    const sd = n > 1 ? Math.sqrt(m2 / (n - 1)) : null;
    const positive = sd !== null && sd > 1e-12 * Math.max(1, Math.abs(mean));
    const pop2 = m2 / n;
    return {
        weeks: n, mean: mean, sd: sd,
        sharpe: positive ? mean / sd : null,
        sharpe_annualised: positive ? mean / sd * Math.sqrt(WEEKS_PER_YEAR) : null,
        skew: positive && n > 2 ? (m3 / n) / Math.pow(pop2, 1.5) : null,
        kurtosis: positive && n > 2 ? (m4 / n) / (pop2 * pop2) : null,
    };
}

/** Sample variance (n - 1) of a list of numbers; null below 2. */
function sampleVariance(xs) {
    if (xs.length < 2) return null;
    const m = xs.reduce((a, b) => a + b, 0) / xs.length;
    return xs.reduce((a, x) => a + (x - m) * (x - m), 0) / (xs.length - 1);
}

// ---------------------------------------------------------------------------------------------------------
// Deflated Sharpe ratio
// ---------------------------------------------------------------------------------------------------------

/**
 * The expected maximum of N Sharpe ratios drawn with mean 0 and variance `variance` (Bailey and Lopez de Prado 2014,
 * after the false strategy theorem): sqrt(V) ((1 - g) Phi^-1(1 - 1/N) + g Phi^-1(1 - 1/(N e))), g the Euler-Mascheroni
 * constant. One trial: 0 (nothing was selected).
 */
function expectedMaxSharpe(trials, variance) {
    if (!Number.isInteger(trials) || trials < 1) {
        throw new StatsError('BAD_INPUT', 'trials must be a whole number >= 1');
    }
    if (!finite(variance) || variance < 0) throw new StatsError('BAD_INPUT', 'variance must be finite and >= 0');
    if (trials === 1) return 0;
    return Math.sqrt(variance) * ((1 - EULER_GAMMA) * normInv(1 - 1 / trials) +
        EULER_GAMMA * normInv(1 - 1 / (trials * Math.E)));
}

/**
 * The probabilistic Sharpe ratio (Bailey and Lopez de Prado 2012): the probability that the true Sharpe ratio is above
 * `benchmark`, given an observed per-period Sharpe ratio over `weeks` periods with the given skewness and kurtosis:
 *   Phi( (SR - SR*) sqrt(T - 1) / sqrt(1 - skew SR + (kurtosis - 1) / 4 SR^2) ).
 * `kurtosis` is raw, not excess (3 for a normal series). Raw kurtosis is never below 1 + skew^2, so a smaller value is
 * refused as almost certainly an excess kurtosis passed by mistake. One-sided: a Sharpe ratio below the benchmark
 * gives a value below one half.
 */
function probabilisticSharpe({sharpe, benchmark, weeks, skew, kurtosis}) {
    for (const [k, v] of Object.entries({sharpe, benchmark, weeks, skew, kurtosis})) {
        if (!finite(v)) throw new StatsError('BAD_INPUT', `${k} must be a finite number`);
    }
    if (kurtosis < 1 + skew * skew - 1e-9) {
        throw new StatsError('KURTOSIS_NOT_RAW', `kurtosis ${kurtosis} is below 1 + skew^2 = ${1 + skew * skew}: ` +
            'pass the raw kurtosis (normal = 3), not the excess kurtosis (normal = 0)');
    }
    if (weeks < 2) return cannot('too_few_weeks', `${weeks} weeks: the formula needs T - 1 > 0`);
    const q = 1 - skew * sharpe + (kurtosis - 1) / 4 * sharpe * sharpe;
    if (!(q > 1e-12)) {
        return cannot('degenerate_moments', 'the variance of the Sharpe ratio estimate is 0 for these moments');
    }
    const z = (sharpe - benchmark) * Math.sqrt(weeks - 1) / Math.sqrt(q);
    return {status: 'ok', reason: null, value: normCdf(z), z: z, sharpe_sd: Math.sqrt(q / (weeks - 1))};
}

/**
 * Deflated Sharpe ratio from moments already per week. All of `sharpe`, `variance` and `weeks` must be on the same
 * time basis (per week here); mixing an annualised variance with a weekly Sharpe ratio is the classic error.
 * @param {Object} input
 * @param {number} input.sharpe     the candidate's Sharpe ratio per period
 * @param {number} input.weeks      T, the number of periods behind it
 * @param {number} input.skew
 * @param {number} input.kurtosis   raw, not excess
 * @param {number} input.trials     N, the number of distinct configurations, with the candidate's floor
 * @param {number} input.variance   the variance of the trial Sharpe ratios, per period
 */
function deflatedSharpeFromMoments({sharpe, weeks, skew, kurtosis, trials, variance}) {
    const sr0 = expectedMaxSharpe(trials, variance);
    const psr = probabilisticSharpe({sharpe, benchmark: sr0, weeks, skew, kurtosis});
    return Object.assign(psr, {expected_max_sharpe: sr0, trials: trials, variance: variance});
}

/**
 * Deflated Sharpe ratio of a candidate's weekly R series.
 * @param {Object} input
 * @param {number[]} input.weekly        the candidate's net R per week (`weekly_r.values`)
 * @param {number} input.trials          N, including failed, abandoned and metric-less configurations
 * @param {number[]} input.trialSharpes  one weekly Sharpe ratio per usable configuration, whose sample variance is V
 * @param {Object} [options]  {minWeeks}
 * @returns {Object} {status, reason, value, z, expected_max_sharpe, trials, variance, finished_trials, moments, ...}
 */
function deflatedSharpe({weekly, trials, trialSharpes}, options = {}) {
    const minWeeks = options.minWeeks === undefined ? DEFAULTS.minWeeks : options.minWeeks;
    if (!Number.isInteger(trials) || trials < 1) {
        throw new StatsError('BAD_INPUT', 'trials must be a whole number >= 1');
    }
    if (!Array.isArray(trialSharpes) || trialSharpes.some(v => !finite(v))) {
        throw new StatsError('BAD_INPUT', 'trialSharpes must be an array of finite numbers');
    }
    requirePoolCount(trials, trialSharpes.length);
    const m = weeklyMoments(weekly);
    const base = {trials: trials, finished_trials: trialSharpes.length, weeks: m.weeks, moments: m};
    if (m.weeks < minWeeks) {
        return cannot('too_few_weeks', `${m.weeks} weeks, fewer than ${minWeeks}`, base);
    }
    if (m.sharpe === null) {
        return cannot('zero_return_variance', 'the candidate\'s weekly R does not vary: no Sharpe ratio', base);
    }
    const variance = sampleVariance(trialSharpes) ?? 0;
    let note = null;
    if (trials === 1) {
        note = 'single_trial';                 // nothing was selected: the deflated ratio is PSR against 0
    } else {
        if (trialSharpes.length < 2) {
            return cannot('too_few_finished_trials', `${trialSharpes.length} finished trial(s) with a Sharpe ratio: ` +
                'the variance across trials needs at least 2', base);
        }
        if (!(variance > 1e-15)) {
            return cannot('zero_trial_variance', 'every finished trial has the same Sharpe ratio', base);
        }
    }
    const out = deflatedSharpeFromMoments({sharpe: m.sharpe, weeks: m.weeks, skew: m.skew, kurtosis: m.kurtosis,
        trials, variance});
    return Object.assign(out, base, {note: note,
        passes: out.status === 'ok' ? out.value >= THRESHOLDS.dsr_min : null});
}

function requirePoolCount(trials, size) {
    if (size > trials) {
        throw new StatsError('TRIALS_UNDERCOUNTED', `N = ${trials} is below the ${size} distinct configurations ` +
            'with a Sharpe ratio');
    }
}

/**
 * The effective number of independent trials from the average pairwise correlation rho of their weekly series:
 * rho + (1 - rho) N (an approximation that treats the trials as equicorrelated: 1 when they are identical, N when
 * they are uncorrelated). Reported beside N, never used in its place: the count errs toward more trials.
 * @param {number[][]} series  aligned weekly series (same weeks)
 * @param {number} trials      N
 */
function effectiveTrials(series, trials) {
    const usable = series.filter(s => weeklyMoments(s).sharpe !== null);
    if (usable.length < 2) return {value: null, mean_correlation: null, pairs: 0, reason: 'fewer than 2 series'};
    let total = 0;
    let pairs = 0;
    for (let i = 0; i < usable.length; i++) {
        for (let j = i + 1; j < usable.length; j++) {
            total += correlation(usable[i], usable[j]);
            pairs++;
        }
    }
    const rho = total / pairs;
    const value = Math.min(trials, Math.max(1, rho + (1 - rho) * trials));
    return {value: value, mean_correlation: rho, pairs: pairs, reason: null};
}

function correlation(a, b) {
    const n = a.length;
    const ma = a.reduce((s, x) => s + x, 0) / n;
    const mb = b.reduce((s, x) => s + x, 0) / n;
    let sab = 0;
    let saa = 0;
    let sbb = 0;
    for (let i = 0; i < n; i++) {
        sab += (a[i] - ma) * (b[i] - mb);
        saa += (a[i] - ma) * (a[i] - ma);
        sbb += (b[i] - mb) * (b[i] - mb);
    }
    return sab / Math.sqrt(saa * sbb);
}

// ---------------------------------------------------------------------------------------------------------
// Probability of backtest overfitting (CSCV)
// ---------------------------------------------------------------------------------------------------------

/** Sharpe ratio from a mean and a variance; at zero variance +Infinity, -Infinity or 0 by the sign of the mean. */
function sharpeOf(mean, variance) {
    if (variance > 0) return mean / Math.sqrt(variance);
    return mean > 0 ? Infinity : mean < 0 ? -Infinity : 0;
}

/** Every subset of size k of 0..s-1 as a sorted index array, in lexicographic order. */
function combinations(s, k) {
    const out = [];
    const pick = [];
    (function walk(start) {
        if (pick.length === k) {
            out.push(pick.slice());
            return;
        }
        for (let i = start; i <= s - (k - pick.length); i++) {
            pick.push(i);
            walk(i + 1);
            pick.pop();
        }
    })(0);
    return out;
}

function binomial(n, k) {
    let r = 1;
    for (let i = 1; i <= k; i++) r = r * (n - k + i) / i;
    return Math.round(r);
}

function sampleCombinations(s, k, count, random) {
    const seen = new Set();
    const out = [];
    while (out.length < count) {
        const idx = Array.from({length: s}, (_, i) => i);
        for (let i = s - 1; i > 0; i--) {
            const j = Math.floor(random() * (i + 1));
            const t = idx[i];
            idx[i] = idx[j];
            idx[j] = t;
        }
        const pick = idx.slice(0, k).sort((a, b) => a - b);
        const key = pick.join(',');
        if (!seen.has(key)) {
            seen.add(key);
            out.push(pick);
        }
    }
    return out;
}

/**
 * Probability of backtest overfitting by combinatorially symmetric cross-validation (Bailey, Borwein, Lopez de Prado
 * and Zhu 2017, section 2):
 *  1. M is the T x N matrix of weekly R, one column per parameter set.
 *  2. The weeks are cut into S contiguous blocks of equal length. When S does not divide T, the T mod S oldest weeks
 *     are dropped (reported as `weeks_dropped`).
 *  3. For every combination c of S/2 blocks: in-sample J = the blocks in c, out-of-sample = the other S/2, each kept in
 *     time order. The performance of a column is its weekly Sharpe ratio (mean / sample sd) on those weeks.
 *  4. n* = the column with the best in-sample Sharpe ratio. Ties: the one of the tied columns with the worst
 *     out-of-sample Sharpe ratio (the conservative reading).
 *  5. Its relative out-of-sample rank w = r / (N + 1), r = 1 + the number of columns strictly worse out-of-sample (a
 *     tie counts against the selected column), and the logit lambda = ln(w / (1 - w)).
 *  6. PBO = the share of combinations with lambda <= 0: the selected set did no better than the median out-of-sample.
 * All C(S, S/2) combinations are used when there are at most `maxCombinations`; otherwise a sample of that many
 * distinct combinations is drawn with `random` (required then).
 * @param {number[][]} columns  N arrays of weekly R, all of the same length (the same weeks)
 * @param {Object} [options]  {blocks, minBlockWeeks, maxCombinations, random, detail}
 * @returns {Object} {status, reason, value, logits, combinations, enumerated, blocks, block_weeks, weeks_used,
 *          weeks_dropped, parameter_sets, detail?}
 */
function backtestOverfitting(columns, options = {}) {
    const s = options.blocks === undefined ? DEFAULTS.blocks : options.blocks;
    const minBlock = options.minBlockWeeks === undefined ? DEFAULTS.minBlockWeeks : options.minBlockWeeks;
    const maxComb = options.maxCombinations === undefined ? DEFAULTS.maxCombinations : options.maxCombinations;
    if (!Number.isInteger(s) || s < 2 || s % 2 !== 0 || s > MAX_BLOCKS) {
        throw new StatsError('BAD_INPUT', `blocks must be an even whole number from 2 to ${MAX_BLOCKS}`);
    }
    if (!Array.isArray(columns) || columns.some(c => !Array.isArray(c) || c.some(v => !finite(v)))) {
        throw new StatsError('BAD_INPUT', 'columns must be arrays of finite numbers');
    }
    const n = columns.length;
    const base = {parameter_sets: n, blocks: s};
    if (n < 2) return cannot('too_few_parameter_sets', `${n} parameter set(s): ranking needs at least 2`, base);
    const t = columns[0].length;
    if (columns.some(c => c.length !== t)) {
        return cannot('misaligned_weeks', 'the parameter sets do not cover the same weeks', base);
    }
    const blockLen = Math.floor(t / s);
    if (blockLen < minBlock) {
        return cannot('too_few_weeks', `${t} weeks give ${blockLen} per block with S = ${s}; at least ${minBlock} ` +
            'needed', Object.assign(base, {weeks: t}));
    }
    const dropped = t - blockLen * s;
    // Per block and column: sum and sum of squares of the values, centred on the column mean for precision
    const sums = [];
    for (let j = 0; j < n; j++) {
        const col = columns[j].slice(dropped);
        const centre = col.reduce((a, b) => a + b, 0) / col.length;
        const bs = new Float64Array(s);
        const bq = new Float64Array(s);
        for (let i = 0; i < col.length; i++) {
            const b = Math.floor(i / blockLen);
            const v = col[i] - centre;
            bs[b] += v;
            bq[b] += v * v;
        }
        sums.push({bs, bq, centre});
    }
    const half = s / 2;
    const total = binomial(s, half);
    let combos;
    let enumerated = true;
    if (total <= maxComb) {
        combos = combinations(s, half);
    } else {
        if (typeof options.random !== 'function') {
            throw new StatsError('NO_RANDOM', `${total} combinations exceed ${maxComb}: a random source is needed`);
        }
        combos = sampleCombinations(s, half, maxComb, options.random);
        enumerated = false;
    }
    const m = half * blockLen;
    const perf = (j, blocks) => {
        let sum = 0;
        let sq = 0;
        for (const b of blocks) {
            sum += sums[j].bs[b];
            sq += sums[j].bq[b];
        }
        const mean = sum / m;
        let variance = (sq - m * mean * mean) / (m - 1);
        if (variance <= 1e-12 * Math.max(1, sq / m)) variance = 0;
        return sharpeOf(mean + sums[j].centre, variance);
    };
    const logits = [];
    const detail = [];
    let overfit = 0;
    for (const inSample of combos) {
        const set = new Set(inSample);
        const outSample = [];
        for (let b = 0; b < s; b++) if (!set.has(b)) outSample.push(b);
        const isPerf = [];
        const oosPerf = [];
        for (let j = 0; j < n; j++) {
            isPerf.push(perf(j, inSample));
            oosPerf.push(perf(j, outSample));
        }
        let best = 0;
        for (let j = 1; j < n; j++) {
            if (isPerf[j] > isPerf[best] || (isPerf[j] === isPerf[best] && oosPerf[j] < oosPerf[best])) best = j;
        }
        let rank = 1;
        for (let j = 0; j < n; j++) if (oosPerf[j] < oosPerf[best]) rank++;
        const w = rank / (n + 1);
        const lambda = Math.log(w / (1 - w));
        logits.push(lambda);
        if (lambda <= 0) overfit++;
        if (options.detail) {
            detail.push({in_sample: inSample, out_of_sample: outSample, selected: best, rank: rank, logit: lambda});
        }
    }
    const value = overfit / combos.length;
    const out = Object.assign(base, {
        status: 'ok', reason: null, value: value, logits: logits, combinations: combos.length,
        combinations_possible: total, enumerated: enumerated, block_weeks: blockLen, weeks: t,
        weeks_used: blockLen * s, weeks_dropped: dropped, passes: value <= THRESHOLDS.pbo_max,
    });
    if (options.detail) out.detail = detail;
    return out;
}

// ---------------------------------------------------------------------------------------------------------
// Hansen's SPA test
// ---------------------------------------------------------------------------------------------------------

/**
 * Stationary bootstrap indices (Politis and Romano 1994): start at a uniform index; each next index is a new uniform
 * draw with probability q = 1 / blockLength, else the next index, wrapping round. Consumes the random source in
 * that order: one draw for the start, then per step one draw for the coin and, on a new block, one for the index.
 */
function stationaryIndices(n, q, random) {
    const idx = new Int32Array(n);
    idx[0] = Math.floor(random() * n);
    for (let t = 1; t < n; t++) {
        idx[t] = random() < q ? Math.floor(random() * n) : (idx[t - 1] + 1) % n;
    }
    return idx;
}

/**
 * The variance of sqrt(n) times the mean of a series under the stationary bootstrap (Hansen 2005, section 2.2,
 * after Politis and Romano 1994): gamma_0 + 2 sum_{i=1}^{n-1} k(n, i) gamma_i with
 * k(n, i) = ((n - i) / n) (1 - q)^i + (i / n) (1 - q)^(n - i), gamma_i the sample autocovariance (divisor n).
 */
function bootstrapVariance(series, q) {
    const n = series.length;
    const mean = series.reduce((a, b) => a + b, 0) / n;
    const d = series.map(v => v - mean);
    let total = 0;
    for (let i = 0; i < n; i++) {
        let g = 0;
        for (let t = 0; t + i < n; t++) g += d[t] * d[t + i];
        g /= n;
        if (i === 0) total += g;
        else total += 2 * (((n - i) / n) * Math.pow(1 - q, i) + (i / n) * Math.pow(1 - q, n - i)) * g;
    }
    return total;
}

/**
 * Hansen's test for superior predictive ability (Hansen 2005, "A test for superior predictive ability", JBES 23(4)).
 * Losses are negative returns, so the relative performance of model k in week t is d_k,t = R_k,t - B_k,t: its net
 * R minus its benchmark's. Null hypothesis: no model's expected weekly R is above its benchmark's
 * (max_k E[d_k] <= 0). A small p-value says at least one model beats the benchmark, allowing for the search over all K.
 *
 *  - Statistic: T = max(0, max_k sqrt(n) mean(d_k) / w_k), w_k^2 from bootstrapVariance.
 *  - Resamples: one stationary-bootstrap index series per resample, shared by every model (keeps the dependence
 *    between models). T*_b = max(0, max_k sqrt(n) (mean(d*_k) - g(mean(d_k))) / w_k) with three recentrings:
 *    lower g = max(mean, 0); consistent g = mean when mean >= -sqrt(w^2 / n * 2 ln ln n), else 0; upper g = mean.
 *  - p = (1 + #{T*_b >= T}) / (B + 1): ties count against the model, and the p-value is never 0 (Hansen uses
 *    #{T*_b > T} / B; this is the conservative reading). p_lower <= p_consistent <= p_upper.
 *  - Mean block length: ceil(n^(1/3)) weeks unless given (8 for 344 weeks). Below `minWeeks` (104 by default) the
 *    test is not run: in this file's own simulations its size was about 8% at 120 weeks and 6% at 340 weeks.
 * Models whose differential does not vary (w_k^2 <= 0) are left out and listed in `dropped`.
 * @param {Object} input
 * @param {number[][]} input.differentials  K arrays d_k of the same length n (aligned weeks)
 * @param {function} input.random           a seeded random source, e.g. metrics.seededRandom(seed)
 * @param {Object} [options]  {reps, blockLength, minWeeks}
 */
function superiorPredictiveAbility({differentials, random}, options = {}) {
    const reps = options.reps === undefined ? DEFAULTS.spaReps : options.reps;
    const minWeeks = options.minWeeks === undefined ? DEFAULTS.spaMinWeeks : options.minWeeks;
    if (!Array.isArray(differentials) || differentials.length < 1 ||
        differentials.some(c => !Array.isArray(c) || c.some(v => !finite(v)))) {
        throw new StatsError('BAD_INPUT', 'differentials must be at least one array of finite numbers');
    }
    if (typeof random !== 'function') throw new StatsError('NO_RANDOM', 'a seeded random source is required');
    if (!Number.isInteger(reps) || reps < 1) throw new StatsError('BAD_INPUT', 'reps must be a whole number >= 1');
    const k = differentials.length;
    const n = differentials[0].length;
    const base = {models: k, weeks: n};
    if (differentials.some(c => c.length !== n)) {
        return cannot('misaligned_weeks', 'the differential series do not cover the same weeks', base);
    }
    if (n < minWeeks) return cannot('too_few_weeks', `${n} weeks, fewer than ${minWeeks}`, base);
    const blockLength = options.blockLength === undefined ? Math.ceil(Math.cbrt(n)) : options.blockLength;
    if (!finite(blockLength) || blockLength < 1) throw new StatsError('BAD_INPUT', 'blockLength must be >= 1');
    const q = 1 / blockLength;
    const means = [];
    const omegas = [];
    const used = [];
    const dropped = [];
    for (let j = 0; j < k; j++) {
        const mean = differentials[j].reduce((a, b) => a + b, 0) / n;
        const w2 = bootstrapVariance(differentials[j], q);
        if (!(w2 > 1e-12 * Math.max(1, mean * mean))) {
            dropped.push(j);
            continue;
        }
        used.push(j);
        means.push(mean);
        omegas.push(Math.sqrt(w2));
    }
    Object.assign(base, {block_length: blockLength, reps: reps, dropped: dropped});
    if (!used.length) return cannot('zero_differential_variance', 'no model\'s differential varies', base);
    const root = Math.sqrt(n);
    let stat = 0;
    let bestModel = used[0];
    let bestT = -Infinity;
    used.forEach((j, u) => {
        const tk = root * means[u] / omegas[u];
        if (tk > bestT) {
            bestT = tk;
            bestModel = j;
        }
        stat = Math.max(stat, tk);
    });
    const threshold = Math.sqrt(2 * Math.log(Math.log(n)));
    const centres = {
        lower: means.map(m => Math.max(m, 0)),
        consistent: means.map((m, u) => (m >= -omegas[u] / root * threshold ? m : 0)),
        upper: means.slice(),
    };
    const count = {lower: 0, consistent: 0, upper: 0};
    for (let b = 0; b < reps; b++) {
        const idx = stationaryIndices(n, q, random);
        const tb = {lower: 0, consistent: 0, upper: 0};
        used.forEach((j, u) => {
            const col = differentials[j];
            let s = 0;
            for (let t = 0; t < n; t++) s += col[idx[t]];
            const mb = s / n;
            for (const key of ['lower', 'consistent', 'upper']) {
                tb[key] = Math.max(tb[key], root * (mb - centres[key][u]) / omegas[u]);
            }
        });
        for (const key of ['lower', 'consistent', 'upper']) if (tb[key] >= stat) count[key]++;
    }
    const p = (key) => (1 + count[key]) / (reps + 1);
    return Object.assign(base, {
        status: 'ok', reason: null, value: p('consistent'),
        p_consistent: p('consistent'), p_lower: p('lower'), p_upper: p('upper'),
        statistic: stat, best_model: bestModel, models_used: used.length,
        mean_differential: Object.fromEntries(used.map((j, u) => [j, means[u]])),
        passes: p('consistent') <= THRESHOLDS.spa_p_max,
    });
}

// ---------------------------------------------------------------------------------------------------------
// From the trial ledger table to the three statistics per family
// ---------------------------------------------------------------------------------------------------------

const hasSeries = (row) => row.weekly_r && Array.isArray(row.weekly_r.values) && row.weekly_r.values.length > 0;
const sameWeeks = (a, b) => a.week_start === b.week_start && a.values.length === b.values.length;
const isUsable = (r) => r.status === 'finished' && !r.repeat_of && hasSeries(r);
/** The weekly return on equity of a row (docs/eval-trials.md), or null for a record without it. */
const equitySeries = (row) => (row.weekly_return && Array.isArray(row.weekly_return.values) &&
    row.weekly_return.values.length > 0 ? row.weekly_return : null);
const SERIES = {r: (row) => (hasSeries(row) ? row.weekly_r : null), equity: equitySeries};
const keyOf = row => row.configurationKey;

/** The ledger supplies start order. Count extra usable series even when the ledger marks them as repeats. */
function firstConfigurations(usable) {
    const first = new Map();
    for (const entry of usable) {
        const key = keyOf(entry.row);
        if (!first.has(key)) first.set(key, entry);
    }
    return {sets: Array.from(first.values()), duplicateRecords: usable.length - first.size};
}

function reportCandidates(out, sets, duplicateRecords) {
    Object.assign(out.pbo, {duplicate_records: duplicateRecords, columns: sets.map(x => x.row.trial_id)});
    Object.assign(out.spa, {duplicate_records: duplicateRecords, model_runs: sets.map(x => x.row.run_id)});
    return out;
}

/**
 * Both dispersion pools take the earliest usable record per configuration in start order. All windows are
 * eligible in the first pool. The second keeps the plain runs and each walk-forward candidate's widest
 * usable training window. Use the greater variance, on the basis selected by `seriesOf`.
 */
function dispersionPool(rows, walkForwards, seriesOf = SERIES.r) {
    const inWalkForward = new Set();
    for (const w of walkForwards) for (const r of w.rows) inWalkForward.add(r.trial_id);
    const moments = new Map();
    for (const row of rows) {
        const series = seriesOf(row);
        if (row.status !== 'finished' || series === null) continue;
        const m = weeklyMoments(series.values);
        if (m.sharpe !== null) moments.set(row.trial_id, m);
    }
    const usable = rows.filter(row => moments.has(row.trial_id));
    const training = new Set(walkForwards.flatMap(w => wft.widestTraining({
        rows: w.rows.filter(row => moments.has(row.trial_id)),
    }, keyOf).map(row => row.trial_id)));
    const sharpesOf = eligible => firstConfigurations(eligible.map(row => ({row, m: moments.get(row.trial_id)})))
        .sets.map(({m}) => m.sharpe);
    const all = sharpesOf(usable);
    const onePerSet = sharpesOf(usable.filter(row => !inWalkForward.has(row.trial_id) || training.has(row.trial_id)));
    const describe = (xs) => ({trials: xs.length, variance: sampleVariance(xs)});
    const pools = {all_windows: describe(all), one_per_set: describe(onePerSet)};
    const larger = (pools.one_per_set.variance || 0) > (pools.all_windows.variance || 0) ? 'one_per_set' :
        'all_windows';
    return {sharpes: larger === 'one_per_set' ? onePerSet : all, all_windows: pools.all_windows,
        one_per_set: pools.one_per_set, used: larger};
}

/**
 * The three statistics for every family of the trial ledger, and for every walk-forward found in it.
 * @param {Object[]} rows   `trials.summaryTable(...)` rows (what `npm run eval:trials -- --table json` prints)
 * @param {Object} counts   `trials.countTrials(...)`; N starts at `counts.overall.distinct_configurations`
 * @param {Object} [options]
 * @param {function(Object): ?{week_start, values}} [options.benchmarkFor]  the random-entry weekly mean R of a row's
 *        run (from its baselines.json), or null when there is none
 * @param {function(Object): ?Array} [options.trainingFoldsFor]  the walk-forward's fold table for B2
 * @param {function(Object): ?{points: Array<{time: number, r: number}>}} [options.judgedFor]  the judged daily series
 *        of a carry row's run (from its judged-daily.json, issue #194), or null when there is none
 * @param {number} [options.seed=1]  seeds the SPA bootstrap and any sampled combinations
 * @param {number} [options.reps], [options.blocks], [options.minWeeks], [options.spaMinWeeks],
 *        [options.blockLength]
 * @returns {{trials: Object, dispersion: Object, effective_trials: Object, thresholds: Object, families: Object}}
 *          each family has `dsr`, `pbo`, `spa` over its plain trials and `walk_forwards`, one entry per walk-forward
 */
function ledgerStatistics(rows, counts, options = {}) {
    const seed = options.seed === undefined ? DEFAULTS.seed : options.seed;
    const benchmarkFor = options.benchmarkFor || (() => null);
    const judgedFor = options.judgedFor || (() => null);
    const {distinct_configurations: n, new_trials, duplicate_records} = counts.overall;
    const keys = configurationKeys(rows);
    rows = rows.map((row, i) => ({...row, configurationKey: keys[i]}));
    const walkForwards = wft.groupWalkForwards(rows);
    const pool = dispersionPool(rows, walkForwards);
    const trialSharpes = pool.sharpes;
    const equityPool = dispersionPool(rows, walkForwards, SERIES.equity);
    requirePoolCount(n, Math.max(pool.all_windows.trials, equityPool.all_windows.trials));
    const withSharpe = rows.filter(isUsable).filter(r => weeklyMoments(r.weekly_r.values).sharpe !== null);
    const aligned = withSharpe.filter(r => sameWeeks(r.weekly_r, withSharpe[0].weekly_r));
    const eff = withSharpe.length && aligned.length === withSharpe.length && n > 0 ?
        effectiveTrials(aligned.map(r => r.weekly_r.values), n) :
        {value: null, mean_correlation: null, pairs: 0, reason: 'the series do not cover the same weeks'};
    const families = {};
    for (const family of Array.from(new Set(rows.map(r => r.family))).sort()) {
        families[family] = familyStatistics(rows.filter(r => r.family === family), {n, trialSharpes, benchmarkFor,
            seed, options, counts: counts.families[family], equitySharpes: equityPool.sharpes, judgedFor,
            walkForwards: walkForwards.filter(w => w.family === family)});
    }
    return {
        trials: {n, distinct_configurations: n, new_trials, duplicate_records,
            started: counts.overall.started, finished: counts.overall.finished,
            failed: counts.overall.failed, abandoned: counts.overall.abandoned,
            amended: counts.overall.amended || 0, repeats: counts.overall.repeats,
            with_sharpe: withSharpe.length, walk_forwards: walkForwards.length},
        dispersion: {used: pool.used, all_windows: pool.all_windows, one_per_set: pool.one_per_set},
        dispersion_weekly_return: {used: equityPool.used, all_windows: equityPool.all_windows,
            one_per_set: equityPool.one_per_set},
        effective_trials: eff, thresholds: THRESHOLDS, families: families,
    };
}

/**
 * The trial-adjusted result of one walk-forward: the entry of `ledgerStatistics(...).families[f].walk_forwards`
 * whose `id` is `id` (and whose config hash starts with `config12`, when given), or null when there is none.
 */
function walkForwardStatistics(rows, counts, id, options = {}) {
    const all = ledgerStatistics(rows, counts, options);
    for (const f of Object.values(all.families)) {
        const hit = f.walk_forwards.find(w => w.id === id && (!options.config12 || w.config12 === options.config12));
        if (hit) return Object.assign({trials: all.trials, dispersion: all.dispersion}, hit);
    }
    return null;
}

function familyStatistics(rows, {n, trialSharpes, benchmarkFor, seed, options, counts, walkForwards, equitySharpes,
    judgedFor}) {
    const inWalkForward = new Set();
    for (const w of walkForwards) for (const r of w.rows) inWalkForward.add(r.trial_id);
    const plain = rows.filter(r => !inWalkForward.has(r.trial_id));
    const out = Object.assign({counts: counts, candidate: null, basis: BASES.r},
        walkForwards.length && !plain.length ? namedForAll('walk_forward_trials_only', 'every trial of this family ' +
            'is a walk-forward window: the statistics are per walk-forward, under walk_forwards') :
            plainStatistics(plain, {n, trialSharpes, benchmarkFor, seed, options, equitySharpes, judgedFor}));
    out.walk_forwards = walkForwardsStatistics(walkForwards, {n, trialSharpes, benchmarkFor, seed, options});
    return out;
}

const namedForAll = (reason, detail) => ({dsr: cannot(reason, detail), pbo: cannot(reason, detail),
    spa: cannot(reason, detail)});

function plainStatistics(rows, {n, trialSharpes, benchmarkFor, seed, options, equitySharpes, judgedFor}) {
    const finished = rows.filter(r => r.status === 'finished');
    if (!finished.length) {
        return reportCandidates(namedForAll('no_finished_trials', 'the family has no finished trial'), [], 0);
    }
    const noR = finished.filter(r => NO_R_STRATEGIES.includes(r.strategy));
    if (noR.length) {
        const kinds = Array.from(new Set(finished.map(r => r.strategy || 'zones'))).sort();
        if (kinds.length > 1) {
            return namedForAll('mixed_bases', `the family holds finished trials of strategies ${kinds.join(', ')}, ` +
                'which are judged on different weekly series: one family must be one basis');
        }
        return returnStatistics(finished, kinds[0], {n, equitySharpes, judgedFor, seed, options});
    }
    const usable = finished.filter(hasSeries).map(row => ({row, m: weeklyMoments(row.weekly_r.values)}));
    const {sets, duplicateRecords} = firstConfigurations(usable);
    if (finished.every(r => r.n_trades === 0)) {
        return reportCandidates(namedForAll('no_r_trades', 'no finished trial has a trade with an R multiple, so its ' +
            'weekly R is all zero (a benchmark that does not trade in R): see docs/eval-stats.md, "Benchmarks"'),
        sets, duplicateRecords);
    }
    const best = bestSharpe(sets);
    if (!best) return reportCandidates(namedForAll('no_weekly_series',
        'no finished trial has a weekly R series that varies'), sets, duplicateRecords);
    const out = {};
    out.candidate = {trial_id: best.row.trial_id, run_id: best.row.run_id, param_hash: best.row.param_hash,
        weekly_sharpe: best.m.sharpe, weeks: best.m.weeks};
    out.dsr = deflatedSharpe({weekly: best.row.weekly_r.values, trials: Math.max(n, 1), trialSharpes},
        {minWeeks: options.minWeeks});

    const alignedSets = sets.every(({row}) => sameWeeks(row.weekly_r, sets[0].row.weekly_r));
    out.pbo = alignedSets ? pbo(sets.map(({row}) => row.weekly_r.values), seed, options) :
        cannot('misaligned_weeks', 'the parameter sets were run over different weeks', {parameter_sets: sets.length});

    const missing = [];
    const differentials = [];
    let misaligned = !alignedSets;
    for (const {row: r} of sets) {
        const bench = benchmarkFor(r);
        if (!bench) {
            missing.push(r.run_id);
            continue;
        }
        if (!sameWeeks(r.weekly_r, bench)) {
            misaligned = true;
            continue;
        }
        differentials.push(r.weekly_r.values.map((v, i) => v - bench.values[i]));
    }
    if (missing.length) {
        out.spa = cannot('random_entry_series_missing',
            `no random-entry weekly series for run(s) ${missing.join(', ')} (make baselines.json with ` +
            'npm run backtest:baselines and pass --runs)', {models: sets.length});
    } else if (misaligned) {
        out.spa = cannot('misaligned_weeks', 'a model and its random-entry series cover different weeks',
            {models: sets.length});
    } else {
        out.spa = spa(differentials, seed, options);
    }
    out.spa.benchmark = 'random_entry';
    return reportCandidates(out, sets, duplicateRecords);
}

function bestSharpe(usable) {
    const scored = usable.filter(x => x.m.sharpe !== null);
    const nonRepeats = scored.filter(x => !x.row.repeat_of);
    return (nonRepeats.length ? nonRepeats : scored).reduce((a, b) => !a || b.m.sharpe > a.m.sharpe ? b : a, null);
}

/**
 * The three statistics of a family of strategies without R multiples (docs/eval-stats.md, "Benchmarks: two
 * bases"; go/no-go pre-registration 4B and 4C): each trial's weekly return on equity in BTC from the ledger
 * (`weekly_return`), or for carry the weekly compounding of its judged daily series. DSR against N and the pool of
 * weekly return Sharpe ratios; PBO over its configurations; SPA against zero (holding the BTC collateral), so the
 * differential is the series.
 */
function returnStatistics(finished, strategy, {n, equitySharpes, judgedFor, seed, options}) {
    const carry = strategy === 'carry';
    const basis = carry ? BASES.carry : BASES.equity;
    const named = (reason, detail) => {
        const o = Object.assign({basis}, namedForAll(reason, detail));
        o.spa.benchmark = 'zero';
        return o;
    };
    let series;
    if (carry) {
        series = new Map();
        for (const r of finished) {
            const judged = judgedFor(r);
            if (!judged) continue;
            const window = {from_ms: Date.parse(r.from), to_ms: Date.parse(r.to)};
            series.set(r.trial_id, summariseEquityReturns(judged.points, window, 'USD'));
        }
    } else {
        series = new Map(finished.filter(r => equitySeries(r)).map(r => [r.trial_id, r.weekly_return]));
        if (!series.size) {
            const result = named('no_weekly_return_series',
                `finished trial(s) ${finished.map(r => r.trial_id).join(', ')} ` +
                'were recorded before the ledger held a weekly return series (issue #163): they count in N and ' +
                'are left out of V; run the trial again to score it');
            return reportCandidates(result, [], 0);
        }
    }
    const usable = finished.filter(r => series.has(r.trial_id))
        .map(r => ({row: r, w: series.get(r.trial_id), m: weeklyMoments(series.get(r.trial_id).values)}));
    const {sets, duplicateRecords} = firstConfigurations(usable);
    if (carry) {
        const represented = new Set(sets.map(x => keyOf(x.row)));
        const missing = finished.filter(r => !represented.has(keyOf(r)));
        if (missing.length) {
            return reportCandidates(named('judged_series_missing', 'no judged daily series for run(s) ' +
                `${missing.map(r => r.run_id).join(', ')} (write judged-daily.json and pass --runs)`),
            sets, duplicateRecords);
        }
        if (usable.every(x => x.w.values.every(v => v === 0))) {
            return reportCandidates(named('judged_series_all_zero', 'the judged series is 0 on every day ' +
                '(the run was never short at two consecutive daily points): its Sharpe ratio is not defined, ' +
                'which is not a pass'),
            sets, duplicateRecords);
        }
    }
    const best = bestSharpe(sets);
    if (!best) return reportCandidates(named('no_weekly_series',
        'no finished trial has a weekly return series that varies'), sets, duplicateRecords);
    const out = {basis};
    out.candidate = {trial_id: best.row.trial_id, run_id: best.row.run_id, param_hash: best.row.param_hash,
        weekly_sharpe: best.m.sharpe, weeks: best.m.weeks};
    out.dsr = deflatedSharpe({weekly: best.w.values, trials: Math.max(n, 1), trialSharpes: equitySharpes},
        {minWeeks: options.minWeeks});
    if (carry) {
        out.dsr.basis_note = 'cross-basis: SR, skew, kurtosis and T are the judged USD series; V is the pool of ' +
            'weekly BTC return Sharpe ratios. A screen for selection bias, not a like-for-like deflation: never rank ' +
            'it against another family\'s DSR';
    }
    const aligned = sets.every(x => sameWeeks(x.w, sets[0].w));
    if (!aligned) {
        out.pbo = cannot('misaligned_weeks', 'the parameter sets were run over different weeks',
            {parameter_sets: sets.length});
        out.spa = cannot('misaligned_weeks', 'the parameter sets were run over different weeks', {models: sets.length});
    } else {
        out.pbo = pbo(sets.map(x => x.w.values), seed, options);
        out.spa = spa(sets.map(x => x.w.values.slice()), seed, options);
    }
    out.spa.benchmark = 'zero';
    return reportCandidates(out, sets, duplicateRecords);
}

function pbo(columns, seed, options) {
    const out = backtestOverfitting(columns, {blocks: options.blocks, random: seededRandom(seed + 1)});
    if (out.status === 'ok') {
        out.logit_summary = summariseLogits(out.logits);
        delete out.logits;                           // summarised, not printed whole
    }
    return out;
}

function spa(differentials, seed, options) {
    return superiorPredictiveAbility({differentials, random: seededRandom(seed)},
        {reps: options.reps, minWeeks: options.spaMinWeeks, blockLength: options.blockLength});
}

/**
 * The statistics of each walk-forward of one family (docs/eval-stats.md, "Walk-forward trials"):
 *  - DSR of the stitched out-of-sample series, N = max(distinct ledger configurations, C), V as for every candidate;
 *  - PBO over the C candidates' non-overlapping training windows when given the fold table for B2;
 *  - SPA of the stitched series against the stitched random-entry series of the same test runs, with every complete
 *    walk-forward of the family over the same weeks as a model.
 */
function walkForwardsStatistics(walkForwards, {n, trialSharpes, benchmarkFor, seed, options}) {
    const stitched = walkForwards.map(w => wft.stitchedSeries(w));
    return walkForwards.map((w, i) => {
        const out = {id: w.id, config12: w.config12, family: w.family, folds: w.folds, candidates: w.candidates,
            status: w.status, train: w.train, test: w.test, flat_folds: w.flat_folds, not_finished: w.not_finished,
            duplicates: w.duplicates, trial_ids: w.rows.map(r => r.trial_id)};
        const series = stitched[i];
        const trials = Math.max(n, w.candidates);
        if (series.status !== 'ok') {
            Object.assign(out, namedForAll(series.reason, series.detail));
        } else {
            out.series = {week_start: series.week_start, weeks: series.weeks, test_trials: series.test_trials,
                flat_folds: series.flat_folds};
            const m = weeklyMoments(series.values);
            out.candidate = {weekly_sharpe: m.sharpe, weeks: m.weeks};
            out.dsr = deflatedSharpe({weekly: series.values, trials, trialSharpes},
                {minWeeks: options.minWeeks});
            out.spa = walkForwardSpa(walkForwards, stitched, series, {benchmarkFor, seed, options});
        }
        out.pbo = walkForwardPbo(w, seed, options);
        return out;
    });
}

function walkForwardPbo(w, seed, options) {
    if (options.trainingFoldsFor) return walkForwardB2(w, seed, options.trainingFoldsFor);
    // Preserve the ledger-only result for callers that have not requested B2.
    if (w.status !== 'complete') {
        return cannot(`walk_forward_${w.status}`, `walk-forward ${w.id} did not run every candidate on every ` +
            'training window');
    }
    const columns = wft.lastFoldTraining(w).filter(hasSeries);
    if (columns.length < w.candidates) {
        return cannot('training_series_missing', `${columns.length} of ${w.candidates} candidates have a weekly ` +
            `series on fold ${w.folds}'s training window`);
    }
    const out = pbo(columns.map(r => r.weekly_r.values), seed, options);
    out.fold = w.folds;
    out.columns = columns.map(r => r.trial_id);
    return out;
}

function walkForwardB2(w, seed, foldsFor) {
    if (w.candidates === 1) {
        return {status: 'not_applicable', value: null, parameter_sets: 1};
    }
    const remedy = `Use a longer testMonths or a shorter research period, or raise MAX_B2_FOLDS in ` +
        'src/backtest/walkforward-pbo.js in a reviewed change (the cap does not enter any B2 figure).';
    const tooMany = (count) => cannot('too_many_folds', `walk-forward ${w.id} has ${count} folds; B2 reads at most ` +
        `${MAX_B2_FOLDS}. ${remedy}`, {folds: count, max_folds: MAX_B2_FOLDS});
    if (w.folds > MAX_B2_FOLDS) return tooMany(w.folds);
    let folds;
    try {
        folds = foldsFor(w);
    } catch (error) {
        if (error instanceof StatsError && error.code === 'TOO_MANY_FOLDS') {
            const out = tooMany(error.folds);
            out.detail = `saved config.json gives ${error.folds} folds but the ledger purpose records ${w.folds}: ` +
                `config.json does not belong to this walk-forward. ${out.detail}`;
            return out;
        }
        throw error;
    }
    if (!folds) {
        return cannot('training_fold_table_missing',
            `provide the matching config.json for walk-forward ${w.id} under --walkforward`);
    }
    const blocks = B2_BLOCKS;
    const matrix = trainingMatrix(w, folds, blocks * DEFAULTS.minBlockWeeks);
    if (matrix.reason) return cannot(matrix.reason, matrix.detail, {blocks, ...matrix.layout});
    if (w.status !== 'complete') {
        return cannot(`walk_forward_${w.status}`, `walk-forward ${w.id} must be complete to score B2`, matrix.layout);
    }
    return Object.assign(pbo(matrix.values, seed, {blocks}), matrix.layout, {columns: matrix.columns});
}

function walkForwardSpa(walkForwards, stitched, series, {benchmarkFor, seed, options}) {
    const models = [];
    for (let j = 0; j < walkForwards.length; j++) {
        if (stitched[j].status === 'ok' && sameWeeks(stitched[j], series)) models.push(j);
    }
    const differentials = [];
    const missing = [];
    for (const j of models) {
        const bench = wft.stitchedSeries(walkForwards[j], benchmarkFor);
        if (bench.status !== 'ok') {
            if (bench.reason !== 'test_series_missing') {
                return cannot(bench.reason, `random-entry series of walk-forward ${walkForwards[j].id}: ` +
                    bench.detail);
            }
            missing.push(...bench.runs);
            continue;
        }
        differentials.push(stitched[j].values.map((v, t) => v - bench.values[t]));
    }
    const ids = models.map(j => walkForwards[j].id);
    if (missing.length) {
        return cannot('random_entry_series_missing', `no random-entry weekly series for test run(s) ` +
            `${missing.join(', ')} (make baselines.json in each test run folder with npm run backtest:baselines and ` +
            'pass --walkforward)', {models: ids.length});
    }
    const out = spa(differentials, seed, options);
    out.model_walk_forwards = ids;
    out.not_aligned = walkForwards.filter((w, j) => stitched[j].status === 'ok' && !models.includes(j))
        .map(w => w.id);
    return out;
}

/** Quantiles of the logit distribution, and the share at or below 0 (the PBO). */
function summariseLogits(logits) {
    const sorted = logits.slice().sort((a, b) => a - b);
    const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
    return {count: sorted.length, min: sorted[0], p25: at(0.25), median: at(0.5), p75: at(0.75),
        max: sorted[sorted.length - 1], at_or_below_zero: sorted.filter(x => x <= 0).length};
}

module.exports = {
    normCdf, normInv, weeklyMoments, sampleVariance, expectedMaxSharpe, probabilisticSharpe, deflatedSharpeFromMoments,
    deflatedSharpe, effectiveTrials, backtestOverfitting, combinations, stationaryIndices, bootstrapVariance,
    superiorPredictiveAbility, ledgerStatistics, walkForwardStatistics, summariseLogits, sharpeOf, StatsError,
    dispersionPool,
    THRESHOLDS, DEFAULTS, EULER_GAMMA, WEEKS_PER_YEAR, NO_R_STRATEGIES, BASES,
};
