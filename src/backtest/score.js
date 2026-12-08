/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The profit score (docs/eval-profit.md): the one number automated agents climb. It is the lower bound of the 95%
 * weekly block-bootstrap interval of expectancy in R, net of costs, over out-of-sample trades only. A run is
 * `eligible` for the leaderboard only if every floor passes and every input verifies. Anything missing or
 * unverifiable makes the run ineligible, never eligible by default.
 *
 * Backtest evaluation only: nothing here places an order or talks to an exchange. The bootstrap, the metrics and the
 * baselines are the ones in metrics.js and baselines.js; this file adds the floors, the verification and the
 * verdict, and no second copy of any of them.
 *
 * Rules this file keeps:
 *  - fail closed: a floor with no measured value fails, a missing input is a failed check;
 *  - the score never exceeds the point estimate of expectancy (it is capped by it);
 *  - the thresholds live in one frozen object, DEFAULT_CONFIG; a run scored with any other value is not eligible;
 *  - deterministic for a fixed seed: no wall clock, no hidden randomness.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const childProcess = require('child_process');

const metrics = require('./metrics');
const baselinesLib = require('./baselines');
const trialsLib = require('./trials');
const holdoutLib = require('./holdout');
const {buildTradeLog} = require('./tradelog');
const {resolveSpec, takerFeeRate, readJson} = require('./report');
const {hashJson} = require('./runner');

const MINUTE_MS = 60000;
const SCORE_VERSION = 1;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ZONE_PATTERN = /(Z|[+-]\d{2}:\d{2})$/;

/**
 * Every threshold in one place. The reason for each is in docs/eval-profit.md. Changing a value is a change to the
 * eval, reviewed on its own (eval code and strategy code never change in the same PR).
 */
const DEFAULT_CONFIG = Object.freeze({
    minTrades: 100,               // go/no-go criterion 3; shown beside the smallest edge that count can detect
    minWeeklyBlocks: 30,          // below this metrics.js calls the weekly bootstrap interval unreliable
    maxDrawdownPct: 20,           // go/no-go criterion 4, at riskFraction
    riskFraction: 0.01,           // 1% of equity risked per trade
    maxYearShare: 0.5,            // no calendar year may carry more than half of the total R
    costMultiplier: 2,            // the second run charges twice the fees, slippage and funding
    minCostedScore: 0,            // the score at doubled costs must stay at or above this
    baselineMinSeeds: 1000,       // random-entry seeds behind the baseline (baselines.js default)
    baselineMasterSeed: 1,        // the baseline's master seed: a different one is a chosen one (null: any)
    seed: 1,                      // bootstrap seed
    bootstrapReps: 10000,
});

class ScoreError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'ScoreError';
        this.code = code;
    }
}

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const iso = (ms) => new Date(ms).toISOString();

// ---------------------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------------------

/** DEFAULT_CONFIG with the overrides applied. Unknown keys and non-numeric values are refused. */
function resolveConfig(overrides) {
    const cfg = Object.assign({}, DEFAULT_CONFIG);
    for (const key of Object.keys(overrides || {})) {
        if (!(key in DEFAULT_CONFIG)) {
            throw new ScoreError(`Unknown score setting ${key}`, 'BAD_CONFIG');
        }
        const value = overrides[key];
        const okNull = key === 'baselineMasterSeed' && value === null;
        if (!okNull && !finite(value)) {
            throw new ScoreError(`Score setting ${key} must be a number`, 'BAD_CONFIG');
        }
        cfg[key] = value;
    }
    if (!(cfg.riskFraction > 0 && cfg.riskFraction <= 0.02)) {
        throw new ScoreError('riskFraction must be above 0 and at most 0.02 (the engine cap)', 'BAD_CONFIG');
    }
    if (!(cfg.bootstrapReps >= 1 && Number.isInteger(cfg.bootstrapReps))) {
        throw new ScoreError('bootstrapReps must be a whole number of at least 1', 'BAD_CONFIG');
    }
    return Object.freeze(cfg);
}

const isDefaultConfig = (cfg) => Object.keys(DEFAULT_CONFIG).every(k => cfg[k] === DEFAULT_CONFIG[k]);

// ---------------------------------------------------------------------------------------------------------
// Out-of-sample selection
// ---------------------------------------------------------------------------------------------------------

/** Check a list of out-of-sample periods [{from_ms, to_ms}], `from` inclusive and `to` exclusive. */
function checkPeriods(periods) {
    if (!Array.isArray(periods)) {
        return [];
    }
    for (const p of periods) {
        if (!p || !finite(p.from_ms) || !finite(p.to_ms) || !(p.from_ms < p.to_ms)) {
            throw new ScoreError('An out-of-sample period needs finite from_ms before to_ms', 'BAD_PERIOD');
        }
    }
    return periods;
}

/**
 * Split a trade log into the trades inside the out-of-sample periods and the rest. A trade is out of sample only if
 * both its entry and its exit lie inside one period. The rest are excluded and counted: `in_sample` (outside every
 * period), `straddling` (crosses a period edge) and `no_time` (no entry or exit time, so it cannot be placed).
 */
function splitOutOfSample(trades, periods) {
    const used = [];
    const counts = {trades_in_log: trades.length, out_of_sample: 0, in_sample: 0, straddling: 0, no_time: 0};
    for (const t of trades) {
        if (!finite(t.entry_ms) || !finite(t.exit_ms)) {
            counts.no_time++;
        } else if (periods.some(p => t.entry_ms >= p.from_ms && t.exit_ms < p.to_ms)) {
            used.push(t);
        } else if (periods.some(p => t.entry_ms < p.to_ms && t.exit_ms >= p.from_ms)) {
            counts.straddling++;
        } else {
            counts.in_sample++;
        }
    }
    counts.out_of_sample = used.length;
    return {used, counts};
}

// ---------------------------------------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------------------------------------

/**
 * The figures the score and the floors rest on, from one list of trades. They come from computeMetrics, so the
 * bootstrap, the drawdown and the year split are the ones in metrics.js.
 */
function measure(trades, cfg) {
    const m = metrics.computeMetrics(trades, {seed: cfg.seed, bootstrapReps: cfg.bootstrapReps,
        riskFractions: [cfg.riskFraction]});
    const n = m.sample.trades;
    const out = {n: n, expectancy_r: null, bootstrap: null, score: null, score_reason: null,
        min_detectable_edge_r: null, max_drawdown_pct: null, ruined: null, best_year_share: null, best_year: null,
        total_r: null};
    if (n === 0) {
        out.score_reason = 'no trades with an R multiple';
        return out;
    }
    const e = m.expectancy_r;
    out.expectancy_r = e.value;
    out.total_r = e.total_r;
    out.bootstrap = {low: e.bootstrap_ci95 ? e.bootstrap_ci95[0] : null, high: e.bootstrap_ci95 ?
        e.bootstrap_ci95[1] : null, blocks: e.bootstrap_blocks, reps: e.bootstrap_reps, seed: e.bootstrap_seed,
    reason: e.bootstrap_reason};
    if (out.bootstrap.low === null) {
        out.score_reason = e.bootstrap_reason;
    } else {
        // A percentile interval can in principle sit above the point estimate: the score never does
        out.score = Math.min(out.bootstrap.low, e.value);
    }
    out.min_detectable_edge_r = m.min_detectable_edge_r.value;
    const dd = m.max_drawdown_pct[0];                       // the one risk fraction asked for
    out.max_drawdown_pct = dd.max_drawdown_pct;
    out.ruined = dd.ruined;
    out.best_year_share = m.best_year_share_of_total_r.value;
    out.best_year = m.best_year_share_of_total_r.year === undefined ? null : m.best_year_share_of_total_r.year;
    out.excluded_without_r = m.exclusions.trades_excluded;
    return out;
}

const fix = (x, d = 3) => (finite(x) ? x.toFixed(d) : 'n/a');

function floor(name, pass, fields) {
    return Object.assign({name: name, pass: pass === true}, fields);
}

/** The random-entry floor: the point estimate must beat the baseline's 95th percentile, on the same trades. */
function baselineFloor(own, baselines, cfg) {
    const base = {value: own.expectancy_r, threshold: null, comparison: '> random-entry 95th percentile',
        guards_against: 'an entry rule that does no better than random entries with the same stops, targets and ' +
            'costs'};
    if (!baselines) {
        return floor('random_entry_baseline', false, Object.assign(base, {detail: 'no baselines supplied'}));
    }
    const random = baselines.random_entry;
    const dist = random && random.expectancy_r && random.expectancy_r.distribution;
    const p95 = dist ? dist.p95 : null;
    if (!finite(p95)) {
        return floor('random_entry_baseline', false, Object.assign(base,
            {detail: 'the baselines hold no random-entry 95th percentile'}));
    }
    base.threshold = p95;
    base.threshold_ci95 = dist.p95_ci95 || null;
    if (!finite(own.expectancy_r)) {
        return floor('random_entry_baseline', false, Object.assign(base, {detail: 'no expectancy to compare'}));
    }
    const strategy = baselines.strategy;
    if (!strategy) {
        return floor('random_entry_baseline', false, Object.assign(base,
            {detail: 'the baselines do not say which trades they were computed on'}));
    }
    if (strategy.trades !== own.n || !finite(strategy.expectancy_r) ||
        Math.abs(strategy.expectancy_r - own.expectancy_r) > 1e-9) {
        return floor('random_entry_baseline', false, Object.assign(base, {detail: `the baselines were computed on ` +
            `${strategy.trades} trades with expectancy ${fix(strategy.expectancy_r)} R; the scored sample is ` +
            `${own.n} trades with expectancy ${fix(own.expectancy_r)} R. Run the backtest over the out-of-sample ` +
            'window itself and make the baselines from that run'}));
    }
    const seedProblem = seedDetail(random, cfg, '');
    if (seedProblem) {
        return floor('random_entry_baseline', false, Object.assign(base, {detail: seedProblem}));
    }
    // A walk-forward's baselines also carry the entry-cost bound (pre-registration A7: both entry models must be
    // beaten). A single run's baselines do not carry it: its card never reaches promotion and checks the primary
    // model only.
    const bound = baselines.entry_cost_bound;
    if (bound === undefined) {
        return floor('random_entry_baseline', own.expectancy_r > p95, base);
    }
    const boundDist = bound && bound.expectancy_r && bound.expectancy_r.distribution;
    const boundP95 = boundDist ? boundDist.p95 : null;
    if (!finite(boundP95)) {
        return floor('random_entry_baseline', false, Object.assign(base,
            {detail: 'the baselines hold no entry-cost-bound 95th percentile'}));
    }
    base.threshold_entry_cost_bound = boundP95;
    base.threshold_entry_cost_bound_ci95 = boundDist.p95_ci95 || null;
    const boundProblem = seedDetail(bound, cfg, 'entry-cost bound: ');
    if (boundProblem) {
        return floor('random_entry_baseline', false, Object.assign(base, {detail: boundProblem}));
    }
    base.detail = `beats the primary market-entry model (${fix(p95)} R): ${own.expectancy_r > p95}; beats the ` +
        `entry-cost bound (${fix(boundP95)} R): ${own.expectancy_r > boundP95}`;
    return floor('random_entry_baseline', own.expectancy_r > p95 && own.expectancy_r > boundP95, base);
}

/** Why a random-entry model's seeds are not accepted (too few, or a chosen master seed), or null. */
function seedDetail(random, cfg, label) {
    if (!(random.seeds_count >= cfg.baselineMinSeeds)) {
        return `${label}the baselines use ${random.seeds_count} random seeds; at least ${cfg.baselineMinSeeds} are ` +
            'needed for a steady 95th percentile';
    }
    if (cfg.baselineMasterSeed !== null && random.master_seed !== cfg.baselineMasterSeed) {
        return `${label}the baselines use master seed ${random.master_seed}; the score accepts seed ` +
            `${cfg.baselineMasterSeed} only, so the seed cannot be picked to flatter the strategy`;
    }
    return null;
}

/** The six floors, each with its measured value and threshold. */
function buildFloors(own, costed, baselines, cfg, halts) {
    const mde = own.min_detectable_edge_r;
    const mdeText = finite(mde) ? ` (${fix(mde)} R is the smallest edge ${own.n} trades can reliably detect)` : '';
    const floors = [];
    floors.push(floor('min_trades', own.n >= cfg.minTrades, {value: own.n, threshold: cfg.minTrades,
        comparison: '>=', min_detectable_edge_r: mde, detail: `${own.n} out-of-sample trades${mdeText}`,
        guards_against: 'an edge that is luck: too few trades to tell it from zero'}));
    const blocks = own.bootstrap ? own.bootstrap.blocks : 0;
    floors.push(floor('min_weekly_blocks', blocks >= cfg.minWeeklyBlocks, {value: blocks,
        threshold: cfg.minWeeklyBlocks, comparison: '>=', detail: `${blocks} weekly blocks hold the trades`,
        guards_against: 'many trades bunched into a few weeks, which makes the bootstrap interval far too narrow'}));
    // A halt in a test window means the trades after it are missing (pre-registration section 1): the floor fails
    const halted = halts.length > 0;
    const ddPass = finite(own.max_drawdown_pct) && own.max_drawdown_pct <= cfg.maxDrawdownPct && own.ruined === false &&
        !halted;
    let ddDetail = `max drawdown at ${cfg.riskFraction * 100}% risk per trade`;
    if (halted) {
        ddDetail = `halted by ${halts.map(h => `${h.limit} (fold ${h.fold})`).join(', ')}`;
    } else if (own.ruined) {
        ddDetail = 'the account is ruined';
    }
    floors.push(floor('max_drawdown', ddPass, {value: own.max_drawdown_pct, threshold: cfg.maxDrawdownPct,
        comparison: '<= (percent)', risk_fraction: cfg.riskFraction, detail: ddDetail,
        guards_against: 'a profit that needs a drawdown no one would sit through'}));
    const share = own.best_year_share;
    let yearDetail = `year ${own.best_year} carries the largest share`;
    if (own.n > 0 && !finite(share)) {
        yearDetail = 'total R is not above 0: no year share is meaningful';
    }
    floors.push(floor('year_concentration', finite(share) && share <= cfg.maxYearShare, {value: share,
        threshold: cfg.maxYearShare, comparison: '<= (share of total R)', detail: yearDetail,
        guards_against: 'one lucky year carrying the result'}));
    const costScore = costed ? costed.score : null;
    let costDetail = `score at ${cfg.costMultiplier}x costs, on ${costed ? costed.n : 0} trades`;
    if (!costed) {
        costDetail = `no ${cfg.costMultiplier}x-cost run supplied`;
    } else if (costScore === null) {
        costDetail = `no score at ${cfg.costMultiplier}x costs (${costed.score_reason})`;
    }
    floors.push(floor('costs_doubled', finite(costScore) && costScore >= cfg.minCostedScore, {value: costScore,
        threshold: cfg.minCostedScore, comparison: '>=', detail: costDetail,
        guards_against: 'an edge smaller than the cost and slippage the broker model can be wrong by'}));
    floors.push(baselineFloor(own, baselines, cfg));
    return floors;
}

// ---------------------------------------------------------------------------------------------------------
// The verdict
// ---------------------------------------------------------------------------------------------------------

const check = (name, ok, detail) => ({name: name, ok: ok === true, detail: detail || null});

/**
 * Score one run.
 * @param {Object} input
 * @param {Array} input.trades        the run's trade log rows (src/backtest/tradelog.js): entry_ms, exit_ms, r_multiple
 * @param {Array} input.outOfSample   the periods [{from_ms, to_ms}] the caller declares out of sample
 * @param {Object} [input.metrics]    the run's metrics.json: if given, it must match the trade log
 * @param {Object} input.baselines    the run's baselines.json (docs/backtest-baselines.md)
 * @param {{trades: Array}} [input.costs2x]  the trade log of the same configuration at doubled costs
 * @param {Array<{fold, limit}>} [input.halts]  risk-limit halts in test windows (a walk-forward): any fails
 *        the max_drawdown floor
 * @param {{checks: Array}} [input.verification]  checks made on the run's inputs: [{name, ok, detail}]
 * @param {Object} [input.config]     overrides of DEFAULT_CONFIG (a run scored with any is not eligible)
 * @returns {Object} the verdict (score.json content)
 */
function scoreRun(input) {
    const cfg = resolveConfig(input.config);
    const trades = Array.isArray(input.trades) ? input.trades : [];
    const periods = checkPeriods(input.outOfSample);
    const checks = [];

    checks.push(check('default_thresholds', isDefaultConfig(cfg), isDefaultConfig(cfg) ? null :
        'the thresholds differ from DEFAULT_CONFIG: an exploration run, not eligible'));
    checks.push(check('out_of_sample_declared', periods.length > 0, periods.length > 0 ? null :
        'no out-of-sample period was declared: every trade is treated as in sample for eligibility'));
    const verification = input.verification;
    if (verification && Array.isArray(verification.checks)) {
        for (const c of verification.checks) {
            checks.push(check(c.name, c.ok, c.detail));
        }
    } else {
        checks.push(check('inputs_verified', false, 'no verification of the run inputs was supplied'));
    }

    // With no period declared the score is still shown, over every trade, but the run is not eligible
    const split = periods.length > 0 ? splitOutOfSample(trades, periods) : {used: trades.slice(),
        counts: {trades_in_log: trades.length, out_of_sample: trades.length, in_sample: 0, straddling: 0,
            no_time: 0}};
    const withoutR = split.used.filter(t => !finite(t.r_multiple)).length;
    checks.push(check('all_trades_have_r', withoutR === 0, withoutR === 0 ? null :
        `${withoutR} out-of-sample trade(s) have no R multiple and are in no figure: a run cannot drop its ` +
        'unmeasurable trades'));
    if (input.metrics) {
        const withR = trades.filter(t => finite(t.r_multiple) && finite(t.exit_ms));
        const given = input.metrics.expectancy_r || {};
        const same = input.metrics.sample && input.metrics.sample.trades === withR.length &&
            (withR.length === 0 || (finite(given.value) &&
                Math.abs(given.value - metrics.expectancyR(withR.map(t => t.r_multiple))) <= 1e-9));
        checks.push(check('metrics_match_trade_log', same, same ? null :
            'metrics.json does not describe this trade log (trade count or expectancy differ)'));
    }

    const own = measure(split.used, cfg);
    let costed = null;
    let costedSplit = null;
    if (input.costs2x && Array.isArray(input.costs2x.trades)) {
        costedSplit = periods.length > 0 ? splitOutOfSample(input.costs2x.trades, periods) :
            {used: input.costs2x.trades.slice(), counts: null};
        costed = measure(costedSplit.used, cfg);
    }
    const halts = Array.isArray(input.halts) ? input.halts : [];
    const floors = buildFloors(own, costed, input.baselines || null, cfg, halts);

    const failedFloors = floors.filter(f => !f.pass);
    const failedChecks = checks.filter(c => !c.ok);
    const eligible = failedFloors.length === 0 && failedChecks.length === 0 && own.score !== null;
    const status = failedChecks.length > 0 ? 'input_error' : (eligible ? 'eligible' : 'ineligible');
    const reasons = failedChecks.map(c => `${c.name}: ${c.detail || 'failed'}`)
        .concat(failedFloors.map(f => `${f.name}: ${f.detail} (value ${fix(f.value)}, needs ${f.comparison} ` +
            `${fix(f.threshold)})`));
    if (own.score === null && !eligible) {
        reasons.push(`score: not defined (${own.score_reason})`);
    }

    const warnings = [];
    if (split.counts.in_sample + split.counts.straddling + split.counts.no_time > 0) {
        warnings.push(`${split.counts.in_sample} in-sample, ${split.counts.straddling} straddling and ` +
            `${split.counts.no_time} untimed trade(s) were left out of the score.`);
    }
    if (finite(own.expectancy_r) && finite(own.min_detectable_edge_r) &&
        Math.abs(own.expectancy_r) <= own.min_detectable_edge_r) {
        warnings.push(`The expectancy (${fix(own.expectancy_r)} R) is no larger than the smallest edge this ` +
            `sample can reliably detect (${fix(own.min_detectable_edge_r)} R).`);
    }

    const sizeText = `${own.n} out-of-sample trade${own.n === 1 ? '' : 's'}` +
        (finite(own.min_detectable_edge_r) ? `, smallest detectable edge ${fix(own.min_detectable_edge_r)} R` : '');
    const head = own.score === null ? `score not defined (${own.score_reason})` :
        `score ${fix(own.score)} R (lower 95% bound of expectancy, ${sizeText})`;
    let tail;
    if (eligible) {
        tail = `all ${floors.length} floors passed.`;
    } else {
        const parts = [];
        if (failedChecks.length) {
            parts.push(`input problems: ${failedChecks.map(c => c.name).join(', ')}`);
        }
        if (failedFloors.length) {
            parts.push(`failed floors: ${failedFloors.map(f => f.name).join(', ')}`);
        }
        tail = parts.join('; ') + '.';
    }
    const summary = `${status === 'eligible' ? 'ELIGIBLE' : status === 'ineligible' ? 'INELIGIBLE' :
        'INELIGIBLE (input error)'}: ${head}; ${tail}`;

    return {
        version: SCORE_VERSION,
        status: status,
        eligible: eligible,
        score: own.score,
        score_definition: 'lower bound of the 95% weekly block-bootstrap interval of expectancy in R, net of ' +
            'costs, over out-of-sample trades, capped at the point estimate',
        summary: summary,
        sample: Object.assign({}, split.counts, {periods: periods.map(p => ({from: iso(p.from_ms),
            to: iso(p.to_ms)}))}),
        expectancy_r: own.expectancy_r,
        total_r: own.total_r,
        bootstrap: own.bootstrap,
        min_detectable_edge_r: own.min_detectable_edge_r,
        floors: floors,
        checks: checks,
        costs_doubled: costed ? {multiplier: cfg.costMultiplier, score: costed.score, n: costed.n,
            expectancy_r: costed.expectancy_r, score_reason: costed.score_reason,
            sample: costedSplit.counts} : null,
        reasons: reasons,
        warnings: warnings,
        config: cfg,
    };
}

// ---------------------------------------------------------------------------------------------------------
// Run folders
// ---------------------------------------------------------------------------------------------------------

/** "2024-01-01" or a date-time that names its zone, to epoch ms. */
function parseTime(value, label) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || (!DAY_PATTERN.test(value) && !ZONE_PATTERN.test(value))) {
        throw new ScoreError(`${label} must be a UTC date, or a date-time that names its time zone: ${value}`,
            'BAD_PERIOD');
    }
    return ms;
}

/** "FROM..TO" (to exclusive) to {from_ms, to_ms}. */
function parsePeriod(text) {
    const parts = String(text).split('..');
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
        throw new ScoreError(`An out-of-sample period is written FROM..TO, got "${text}"`, 'BAD_PERIOD');
    }
    const period = {from_ms: parseTime(parts[0], 'Period start'), to_ms: parseTime(parts[1], 'Period end')};
    if (!(period.from_ms < period.to_ms)) {
        throw new ScoreError(`Period "${text}" ends before it starts`, 'BAD_PERIOD');
    }
    return period;
}

function readRaw(runDir) {
    let manifest;
    let ledger;
    let requests;
    try {
        manifest = readJson(path.join(runDir, 'manifest.json'), 'the run manifest');
        ledger = readJson(path.join(runDir, 'ledger.json'), 'the ledger');
        requests = readJson(path.join(runDir, 'requests.json'), 'the order record');
    } catch (error) {
        throw new ScoreError(`Cannot read the run folder ${runDir}: ${error.message}`, 'NO_RUN');
    }
    if (!manifest.config || !manifest.summary || !manifest.data) {
        throw new ScoreError(`${runDir} is not a finished run: the manifest has no config, summary or data`,
            'NO_RUN');
    }
    const decisionsFile = path.join(runDir, 'decisions.json');
    const decisions = fs.existsSync(decisionsFile) ? readJson(decisionsFile, 'the decision record') : [];
    return {manifest, ledger, requests, decisions};
}

function overlapsHoldout(from, to, config) {
    const end = config.holdoutEndMs === null ? Infinity : config.holdoutEndMs;
    return from < end && to > config.holdoutStartMs;
}

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** The committed copy of the holdout access log (HEAD's), the only way to see lines cut off its end. Throws. */
function readHoldoutReference() {
    const spec = `HEAD:eval/${holdoutLib.LOG_FILE}`;
    return childProcess.execFileSync('git', ['show', spec], {cwd: REPO_ROOT, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']});
}

/** The replay window of a manifest as epoch ms, or null when it is missing, not a date or not in order. */
function runWindow(manifest) {
    const from = Date.parse(manifest.config.from);
    const to = Date.parse(manifest.config.to);
    return finite(from) && finite(to) && from < to ? {from_ms: from, to_ms: to} : null;
}

/** The run, and every out-of-sample period, must lie before the holdout; the holdout access log must verify. */
function holdoutChecks(manifest, periods, options) {
    let config;
    try {
        config = holdoutLib.loadConfig(options.evalDir);
    } catch (error) {
        return [check('holdout_untouched', false, `the holdout boundary cannot be read: ${error.message}`)];
    }
    const problems = [];
    const window = runWindow(manifest);
    if (window === null) {
        problems.push('the run window is not a valid pair of dates in order, so it cannot be held against the holdout');
    } else if (overlapsHoldout(window.from_ms, window.to_ms, config)) {
        problems.push(`the replay window ${manifest.config.from} to ${manifest.config.to} reaches into the holdout ` +
            `(from ${config.holdoutStart})`);
    }
    for (const p of periods) {
        if (overlapsHoldout(p.from_ms, p.to_ms, config)) {
            problems.push(`out-of-sample period ${iso(p.from_ms)} to ${iso(p.to_ms)} reaches into the ` +
                'holdout');
        }
    }
    let reference = options.holdoutReference;
    if (reference === undefined && options.evalDir !== undefined) {
        reference = null;
    } else if (reference === undefined) {
        try {
            reference = readHoldoutReference();
        } catch (error) {
            problems.push(`the committed copy of the holdout access log cannot be read (${error.message})`);
        }
    }
    const log = holdoutLib.checkLog({evalDir: options.evalDir, expectedPrefix: reference});
    if (!log.ok) {
        problems.push(`the holdout access log does not verify (${log.error})`);
    }
    return [check('holdout_untouched', problems.length === 0, problems.length ? problems.join('; ') : null)];
}

/** Periods must lie inside the replay window the run covers: a period outside it describes data the run never saw. */
function periodWindowCheck(manifest, periods) {
    const window = runWindow(manifest);
    if (window === null) {
        return check('out_of_sample_inside_run', false, 'the run window is not a valid pair of dates in order');
    }
    const outside = periods.filter(p => p.from_ms < window.from_ms || p.to_ms > window.to_ms);
    return check('out_of_sample_inside_run', outside.length === 0, outside.length === 0 ? null :
        `${outside.length} out-of-sample period(s) reach outside the run's replay window ${manifest.config.from} ` +
        `to ${manifest.config.to}`);
}

/** The trial must be in the ledger, finished, and agree with the run's manifest. */
function trialChecks(manifest, options) {
    const out = [];
    const id = manifest.trial && manifest.trial.trial_id;
    if (!id) {
        return [check('trial_finished', false, 'the run carries no trial id: it was not run through the ledger')];
    }
    const view = trialsLib.loadLedgers(options.trialsDir);
    if (!view.ok) {
        return [check('trial_finished', false, `the trial ledger does not verify: ${view.error}`)];
    }
    let reference = options.reference;
    let referenceProblem = null;
    if (reference === undefined) {
        if (options.trialsDir !== undefined) {
            reference = null;
        } else {
            try {
                reference = trialsLib.readRefFiles('HEAD');
            } catch (error) {
                reference = null;
                referenceProblem = `the committed copy of the ledger cannot be read (${error.message})`;
            }
        }
    }
    if (reference) {
        const against = trialsLib.checkAgainst(view.texts, reference);
        if (!against.ok) {
            referenceProblem = `the ledger does not extend its committed copy (${against.error})`;
        }
    }
    out.push(check('trial_ledger_intact', referenceProblem === null, referenceProblem));
    const trial = trialsLib.buildTrials(view).find(t => t.trial_id === id);
    let problem = null;
    if (!trial) {
        problem = `trial ${id} is not in the ledger`;
    } else if (trial.status !== 'finished') {
        problem = `trial ${id} is ${trial.status}, not finished`;
    } else if (trial.started.config_hash !== manifest.config_sha256 || trial.started.run_id !== manifest.run_id) {
        problem = `the ledger's record of trial ${id} is for a different configuration or run`;
    } else if (trial.ended.ledger_sha256 !== manifest.ledger_sha256) {
        problem = `the ledger's finished record of trial ${id} holds a different trade ledger hash`;
    }
    out.push(check('trial_finished', problem === null, problem));
    return out;
}

/** Trades of a run, built as baselines.js builds them (same bars, same mark-to-market), without writing anything. */
function loadTrades(raw, options) {
    const config = raw.manifest.config;
    const spec = resolveSpec(config);
    const window = {from_ms: Date.parse(config.from), to_ms: Date.parse(config.to)};
    let bars = null;
    let mark = null;
    let problem = null;
    try {
        // A futures run reads the held contract's own bars (baselines.loadRunBars); any other run its bar files
        bars = baselinesLib.loadRunBars({config, manifest: raw.manifest, window,
            loadHistory: options.loadHistory}).bars;
        if (bars && bars.length > 0) {
            const last = bars.length - 1;
            mark = {time: bars.time[last] + MINUTE_MS, price: bars.close[last], takerFeeRate: config.cmeFutures ?
                baselinesLib.markFeeRate(baselinesLib.costSettings(config), bars.close[last]) :
                takerFeeRate(config, spec)};
        } else {
            bars = null;
            problem = 'the replay window holds no 1-minute bars';
        }
    } catch (error) {
        bars = null;
        problem = `the 1-minute bars could not be read (${error.message})`;
    }
    const trades = buildTradeLog({ledger: raw.ledger, requests: raw.requests, decisions: raw.decisions, spec, bars,
        markToMarket: mark}).trades;
    // Without the bars a trade still open at the end has no exit and drops out of every figure: that is a failed
    // input, never a warning
    return {trades, check: check('bars_loaded', problem === null, problem === null ? null : `${problem}: a trade ` +
        'open at the end of the run could not be marked, so the trade list may be incomplete')};
}

/**
 * The trade log of a run folder, built exactly as the score builds it, without writing anything. Read-only helper
 * for the score card writer (docs/eval-leaderboard.md). Returns {trades, check} (check is `bars_loaded`).
 * @throws {ScoreError} when the run folder cannot be read
 */
function runTrades(runDir, options = {}) {
    return loadTrades(readRaw(runDir), options);
}

/** Every check on one run folder, and its trade log. `prefix` names the checks of the second run. */
function inspectRun(runDir, periods, options, prefix) {
    const raw = readRaw(runDir);
    const checks = [];
    const label = (name) => `${prefix}${name}`;
    try {
        baselinesLib.verifyRunHashes(runDir);
        checks.push(check(label('run_hashes'), true));
    } catch (error) {
        checks.push(check(label('run_hashes'), false, error.message));
    }
    for (const c of trialChecks(raw.manifest, options)) {
        checks.push(check(label(c.name), c.ok, c.detail));
    }
    for (const c of holdoutChecks(raw.manifest, periods, options)) {
        checks.push(check(label(c.name), c.ok, c.detail));
    }
    const win = periodWindowCheck(raw.manifest, periods);
    checks.push(check(label(win.name), win.ok, win.detail));
    const loaded = loadTrades(raw, options);
    checks.push(check(label(loaded.check.name), loaded.check.ok, loaded.check.detail));
    return {raw, checks, trades: loaded.trades};
}

const closeTo = (a, b) => finite(a) && finite(b) && Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * The second run must be the first with the fees, slippage and funding multiplied, and nothing else changed.
 * `fundingMultiplier` is the factor for the constant funding rate (default: the same as the costs). A walk-forward's
 * doubled-cost run passes 1: its funding comes from a history series that is not scaled (pre-registration, "The
 * doubled-cost run").
 */
function costsDoubledCheck(base, second, multiplier, fundingMultiplier = multiplier) {
    const strip = (c) => {
        const rest = Object.assign({}, c);
        delete rest.broker;
        if (rest.cmeFutures) {                      // a futures run's fee is a setting of its own (cmeFutures)
            rest.cmeFutures = Object.assign({}, rest.cmeFutures);
            delete rest.cmeFutures.feePerSideUsd;
        }
        return rest;
    };
    if (hashJson(strip(base)) !== hashJson(strip(second))) {
        return check('costs_doubled_config', false, 'the cost run differs from the base run in more than its costs ' +
            '(window, data, timeframes or engine settings)');
    }
    let a;
    let b;
    try {
        a = baselinesLib.costSettings(base);
        b = baselinesLib.costSettings(second);
    } catch (error) {
        return check('costs_doubled_config', false, `the cost settings cannot be resolved: ${error.message}`);
    }
    const problems = [];
    const costKeys = a.linear ? ['feePerSideUsd', 'slippageTicks', 'fundingRate8h'] :
        ['makerFee', 'takerFee', 'slippageTicks', 'fundingRate8h'];
    for (const key of costKeys) {
        const times = key === 'fundingRate8h' ? fundingMultiplier : multiplier;
        if (!closeTo(b[key], a[key] * times)) {
            problems.push(`${key} is ${b[key]}, expected ${a[key] * times} (${times} x ${a[key]})`);
        }
    }
    for (const key of ['fillRule', 'penetrateTicks', 'restingGapFill', 'sameBarMode']) {
        if (a[key] !== b[key]) {
            problems.push(`${key} differs (${a[key]} against ${b[key]})`);
        }
    }
    return check('costs_doubled_config', problems.length === 0, problems.length ? problems.join('; ') : null);
}

function sha256Text(text) {
    return crypto.createHash('sha256').update(text).digest('hex');
}

/** baselines.json from the run folder, or null with the failed check. */
function readBaselines(runDir, manifest) {
    const file = path.join(runDir, 'baselines.json');
    if (!fs.existsSync(file)) {
        return {baselines: null, sha256: null, checks: [check('baselines_present', false,
            'no baselines.json in the run folder: run npm run backtest:baselines on it first')]};
    }
    const text = fs.readFileSync(file, 'utf8');
    let baselines;
    try {
        baselines = JSON.parse(text);
    } catch (error) {
        return {baselines: null, sha256: null, checks: [check('baselines_present', false,
            'baselines.json is not valid JSON')]};
    }
    const same = baselines.run_id === manifest.run_id && baselines.config_sha256 === manifest.config_sha256 &&
        baselines.ledger_sha256 === manifest.ledger_sha256;
    return {baselines: same ? baselines : null, sha256: sha256Text(text), checks: [
        check('baselines_present', true), check('baselines_match_run', same, same ? null :
            'baselines.json was made from a different run (run id, config or ledger hash differ)')]};
}

/**
 * Score a run folder. Reads only; the caller writes score.json (writeScore).
 * @param {string} runDir
 * @param {Object} [options]
 * @param {Array} [options.outOfSample]    periods [{from_ms, to_ms}]
 * @param {string} [options.costs2xDir]    run folder of the same configuration at doubled costs
 * @param {Object} [options.config]        overrides of DEFAULT_CONFIG
 * @param {string} [options.trialsDir]     trial ledger folder (default: the repo's)
 * @param {Object|null} [options.reference] committed ledger files to hold the ledger to (default: HEAD's)
 * @param {string} [options.evalDir]       holdout config folder (default: the repo's)
 * @param {function(Object): Object} [options.loadHistory]  bar loader (default: the guarded loader)
 * @throws {ScoreError} when a run folder cannot be read at all
 */
function scoreRunFolder(runDir, options = {}) {
    const periods = checkPeriods(options.outOfSample || []);
    const base = inspectRun(runDir, periods, options, '');
    const checks = base.checks.slice();
    const manifest = base.raw.manifest;
    const found = readBaselines(runDir, manifest);
    checks.push(...found.checks);

    let metricsDoc;
    const metricsFile = path.join(runDir, 'metrics.json');
    if (fs.existsSync(metricsFile)) {
        try {
            metricsDoc = JSON.parse(fs.readFileSync(metricsFile, 'utf8'));
        } catch (error) {
            checks.push(check('metrics_readable', false, 'metrics.json is not valid JSON'));
        }
    }

    let costs2x;
    let second = null;
    if (options.costs2xDir) {
        second = inspectRun(options.costs2xDir, periods, options, 'costs2x_');
        checks.push(...second.checks);
        const multiplier = resolveConfig(options.config).costMultiplier;
        checks.push(costsDoubledCheck(manifest.config, second.raw.manifest.config, multiplier));
        costs2x = {trades: second.trades};
    } else {
        checks.push(check('costs2x_supplied', false, 'no doubled-cost run was given (--costs2x <run folder>)'));
    }

    const recorded = !!(manifest.trial && manifest.trial.family);
    checks.push(check('trial_family_recorded', recorded, recorded ? null : 'the run names no family, so the ' +
        'tries behind its score cannot be counted'));

    const result = scoreRun({trades: base.trades, outOfSample: periods, metrics: metricsDoc,
        baselines: found.baselines, costs2x: costs2x, verification: {checks: checks}, config: options.config});

    // The tries behind the score. The score is not adjusted for them (the deflated Sharpe ratio task), so every
    // verdict says how many there were
    let selection = null;
    const view = trialsLib.loadLedgers(options.trialsDir);
    const family = manifest.trial && manifest.trial.family;
    if (view.ok && family) {
        const counts = trialsLib.countTrials(trialsLib.buildTrials(view));
        const mine = counts.families[family];
        selection = {family: family, family_trials: mine || null, all_trials: counts.overall,
            note: 'The score is not adjusted for these tries: that is the deflated Sharpe ratio task.'};
        const notice = `Not adjusted for selection: family ${family} has ${mine ? mine.started : 0} trial(s) in ` +
            `the ledger, ${counts.overall.started} in all.`;
        result.warnings.push(notice);
        result.summary += ` ${notice}`;
    }
    result.inputs = {
        run_id: manifest.run_id, config_sha256: manifest.config_sha256, ledger_sha256: manifest.ledger_sha256,
        trial_id: manifest.trial ? manifest.trial.trial_id : null, baselines_sha256: found.sha256,
        costs2x_run_id: second ? second.raw.manifest.run_id : null,
        costs2x_ledger_sha256: second ? second.raw.manifest.ledger_sha256 : null,
    };
    result.trials = selection;
    return result;
}

/** Write score.json into the run folder. */
function writeScore(runDir, result) {
    fs.writeFileSync(path.join(runDir, 'score.json'), JSON.stringify(result, null, 2) + '\n');
}

/** What score.json holds when the run folder could not be read at all: never a stale verdict. */
function failureResult(message) {
    return {version: SCORE_VERSION, status: 'input_error', eligible: false, score: null,
        summary: `INELIGIBLE (input error): ${message}`, error: message};
}

module.exports = {scoreRun, scoreRunFolder, writeScore, failureResult, splitOutOfSample, measure, resolveConfig,
    parsePeriod, costsDoubledCheck, runTrades, inspectRun, ScoreError, DEFAULT_CONFIG, SCORE_VERSION};
