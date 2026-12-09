/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Scoring of the futures supply/demand test (docs/go-no-go/preregistration-futures.md, section 6; issue #440): the
 * criteria of go/no-go section 4 (A1 to A7, B1 to B3, C1 to C4) plus A8, computed for each of the six cells (ES, NQ
 * and GC, each with the `daily` and `hourly` presets), for each instrument (its two cells together) and pooled over
 * the six cells. The pooled result decides, together with A8; every other figure is information.
 *
 * Nothing here is a second copy of a formula. A1 to A7 are `score.scoreRun` on the pooled trades, with the stitched
 * random entry of every test run of every cell (stitchedscore.js); B1 to B3 are `overfitting.js` on the pooled weekly
 * series, the pooled training matrix and the pooled random-entry weekly series; C1 to C4 are `riskbar.js` on the
 * combined USD account, annualised with sqrt(252). What this file adds is the pooling (section 6, "Changes to go/no-go
 * section 4"), A8 and the combined account.
 *
 * Pooling, as the pre-registration fixes it:
 *  - A1 to A6: the stitched trades of all the group's cells, in exit-time order. A halt in any cell's test window fails
 *    A4 and C2.
 *  - A7: seed s is the total R over the total trades of seed s in every test run of every cell, both entry models.
 *  - A8: each instrument's out-of-sample total R, its two cells together, is above 0; no trade fails it.
 *  - B1: the weekly net R summed over the cells, with N and V from the ledger (N is never below the number of
 *    parameter sets run by the group's cells).
 *  - B2: one matrix, a column per parameter set, each column the weekly sum over the cells of that set's training R on
 *    the non-overlapping training windows (folds 1, 5, 9, ...); S = 16.
 *  - B3: the pooled weekly R against the pooled random-entry weekly series (primary model); 10,000 resamples, seed 1.
 *  - C1 to C4: the combined account's daily return is the cells' summed USD P&L over their summed equity at the
 *    previous daily point; every cell starts every test window with the same USD 1,000,000, so a window edge makes no
 *    return and a flat fold adds zeros. The Sharpe ratio is annualised with sqrt(252). C3 is by calendar year.
 *
 * Reads run folders and the ledger and writes nothing; the command (scripts/eval/futures-score.js) writes the file.
 * Backtest evaluation only: nothing here places an order or talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const stats = require('./overfitting');
const score = require('./score');
const stitched = require('./stitchedscore');
const trialsLib = require('./trials');
const wft = require('./walkforward-trials');
const RB = require('./riskbar');
const R = require('./riskbar-read');
const HistoricalDataConnector = require('./historicalconnector');
const {seededRandom} = require('./metrics');
const {buildFolds, configHash, normaliseConfig} = require('./walkforward');
const {trainingMatrix, B2_BLOCKS, MAX_B2_FOLDS} = require('./walkforward-pbo');

const FUTURES_SCORE_VERSION = 1;
/** Trade dates in a year: the annualisation of C1 and C4 (section 6, row "C1 to C4"). */
const DAYS_PER_YEAR = 252;
/** Every cell starts every window with the same equity (section 1, "Starting equity"); the returns are ratios. */
const START_EQUITY_USD = 1000000;
const PREREGISTRATION = 'docs/go-no-go/preregistration-futures.md, section 6';
const ROOTS = Object.freeze(['ES', 'NQ', 'GC']);
const PRESETS = Object.freeze(['daily', 'hourly']);
/** The six cells, in the order the pooled trades and series are built (it fixes only the order of exact ties). */
const CELLS = Object.freeze(ROOTS.flatMap(root => PRESETS.map(preset => Object.freeze({root, preset,
    key: `${root.toLowerCase()}-${preset}`}))));
const SEED = stats.DEFAULTS.seed;

class FuturesScoreError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'FuturesScoreError';
        this.code = code;
    }
}

const finite = Number.isFinite;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** One criterion in the form the stitched score prints: a criterion that cannot be computed has a null value. */
function criterion(id, name, pass, value, threshold, comparison, detail) {
    return {id, name, pass: pass === true, value: finite(value) ? value : null, threshold, comparison,
        detail: detail || null};
}

const notComputable = (id, name, threshold, comparison, why) =>
    criterion(id, name, false, null, threshold, comparison, `not computable: ${why}`);

// ---------------------------------------------------------------------------------------------------------
// Series of a group of cells
// ---------------------------------------------------------------------------------------------------------

/**
 * Add the weekly series of several cells, week by week. Every series must cover the same weeks.
 * @param {Array<{status: string, week_start?: string, values?: number[], reason?: string, detail?: string}>} list
 *        `wft.stitchedSeries` results
 * @returns {{status: 'ok', week_start: string, values: number[], weeks: number} | {status: 'cannot_compute', ...}}
 */
function sumWeekly(list) {
    const bad = list.find(s => s.status !== 'ok');
    if (bad) return {status: 'cannot_compute', reason: bad.reason, detail: bad.detail};
    const first = list[0];
    if (list.some(s => s.week_start !== first.week_start || s.values.length !== first.values.length)) {
        return {status: 'cannot_compute', reason: 'misaligned_weeks',
            detail: 'the cells do not cover the same weeks'};
    }
    const values = first.values.map((_, i) => Math.round(sum(list.map(s => s.values[i])) * 1e6) / 1e6);
    return {status: 'ok', week_start: first.week_start, values, weeks: values.length};
}

/**
 * The combined account's daily returns (section 6, row "C1 to C4"). Inside each test window every cell starts with
 * START_EQUITY_USD and keeps its own equity from its own daily returns; on each daily point of any cell, the return is
 * the cells' summed USD P&L over their summed equity at the previous point (a cell with no point that day has no P&L).
 * The windows are joined in fold order, so the equity reset at a window edge makes no return.
 * @param {Array<{segments: Array, returns: Array<{time, r}>}>} seriesList  the cells' joined test series
 *        (riskbar-read.readWalkForward), flat folds already filled with zeros
 * @returns {{from_ms, to_ms, returns, segments}}  as riskbar.joinSegments
 * @throws {RiskBarError} when the cells' windows differ or a window has no daily return
 */
function combineAccounts(seriesList) {
    const windows = seriesList[0].segments.map(s => ({from_ms: s.from_ms, to_ms: s.to_ms}));
    for (const s of seriesList) {
        if (s.segments.length !== windows.length || s.segments.some((g, k) => g.from_ms !== windows[k].from_ms ||
            g.to_ms !== windows[k].to_ms)) {
            throw new RB.RiskBarError('the cells do not share their test windows', 'NOT_ALIGNED');
        }
    }
    const segments = windows.map((w, k) => {
        const byTime = seriesList.map(s => new Map(s.returns.filter(x => x.time > w.from_ms && x.time <= w.to_ms)
            .map(x => [x.time, x.r])));
        const times = Array.from(new Set(byTime.flatMap(m => Array.from(m.keys())))).sort((a, b) => a - b);
        const equity = seriesList.map(() => START_EQUITY_USD);
        const returns = times.map(time => {
            let before = 0;
            let pnl = 0;
            byTime.forEach((m, i) => {
                const r = m.has(time) ? m.get(time) : 0;
                before += equity[i];
                pnl += equity[i] * r;
                equity[i] *= 1 + r;
            });
            return {time, r: before > 0 ? Math.max(pnl / before, -1) : -1};
        });
        // A window edge that is not a trade-date close (futuresdaily.js) ends the window's last return before the edge
        return {fold: k + 1, from_ms: w.from_ms, to_ms: w.to_ms, returns,
            last_ms: returns.length ? returns[returns.length - 1].time : undefined};
    });
    return RB.joinSegments(segments);
}

// ---------------------------------------------------------------------------------------------------------
// B1 to B3
// ---------------------------------------------------------------------------------------------------------

/** B1: the deflated Sharpe ratio of the group's weekly net R, N and V from the ledger. */
function criterionB1(weekly, cells, ledger) {
    const name = 'deflated_sharpe_ratio';
    const threshold = stats.THRESHOLDS.dsr_min;
    if (weekly.status !== 'ok') return {criterion: notComputable('B1', name, threshold, '>=', weekly.reason)};
    const trials = Math.max(ledger.n, sum(cells.map(c => c.candidates)));
    let d;
    try {
        d = stats.deflatedSharpe({weekly: weekly.values, trials, trialSharpes: ledger.trialSharpes});
    } catch (error) {
        if (!(error instanceof stats.StatsError)) throw error;
        return {criterion: notComputable('B1', name, threshold, '>=', error.message)};
    }
    const detail = d.status === 'ok' ? `N ${d.trials}, V ${d.variance}, ${d.weeks} weeks, SR0 ` +
        `${d.expected_max_sharpe}` : `not computable: ${d.reason}: ${d.detail}`;
    return {criterion: criterion('B1', name, d.status === 'ok' && d.passes, d.value, threshold, '>=', detail),
        statistic: d};
}

/** The cells' training matrices added column by column: the pooled B2 matrix (section 6, row B2). */
function pooledTraining(cells) {
    const bad = cells.find(c => c.training.reason);
    if (bad) return {reason: bad.training.reason, detail: `${bad.key}: ${bad.training.detail}`};
    const first = cells[0].training;
    const same = cells.every(c => c.candidates === cells[0].candidates &&
        JSON.stringify(c.training.layout.training_folds) === JSON.stringify(first.layout.training_folds) &&
        c.training.values.every(col => col.length === first.values[0].length));
    if (!same) {
        return {reason: 'misaligned_weeks', detail: 'the cells do not have the same parameter sets and training ' +
            'windows'};
    }
    const values = first.values.map((col, j) => col.map((_, i) =>
        Math.round(sum(cells.map(c => c.training.values[j][i])) * 1e6) / 1e6));
    return {values, layout: first.layout};
}

/** B2: the probability of backtest overfitting of the group's training matrix, S = 16. */
function criterionB2(cells) {
    const name = 'probability_of_backtest_overfitting';
    const threshold = stats.THRESHOLDS.pbo_max;
    const matrix = pooledTraining(cells);
    if (matrix.reason) return {criterion: notComputable('B2', name, threshold, '<=', matrix.reason)};
    const out = stats.backtestOverfitting(matrix.values, {blocks: B2_BLOCKS, random: seededRandom(SEED + 1)});
    if (out.status !== 'ok') {
        return {criterion: notComputable('B2', name, threshold, '<=', `${out.reason}: ${out.detail}`),
            statistic: out};
    }
    out.logit_summary = stats.summariseLogits(out.logits);
    delete out.logits;
    Object.assign(out, matrix.layout);
    const detail = `${out.parameter_sets} parameter sets, ${out.weeks} weeks (used ${out.weeks_used}), S ` +
        `${out.blocks}, ${out.combinations} combinations, training folds ${out.training_folds.join(', ')}`;
    return {criterion: criterion('B2', name, out.passes, out.value, threshold, '<=', detail), statistic: out};
}

/** B3: Hansen's SPA test of the group's weekly R against its random-entry weekly series; one model. */
function criterionB3(weekly, bench) {
    const name = 'spa_against_random_entry';
    const threshold = stats.THRESHOLDS.spa_p_max;
    if (weekly.status !== 'ok') return {criterion: notComputable('B3', name, threshold, '<=', weekly.reason)};
    if (bench.status !== 'ok') {
        return {criterion: notComputable('B3', name, threshold, '<=', `random-entry series: ${bench.reason}`)};
    }
    if (bench.week_start !== weekly.week_start || bench.values.length !== weekly.values.length) {
        return {criterion: notComputable('B3', name, threshold, '<=', 'the random-entry weeks differ from the ' +
            'strategy\'s')};
    }
    const out = stats.superiorPredictiveAbility({differentials: [weekly.values.map((v, i) => v - bench.values[i])],
        random: seededRandom(SEED)});
    if (out.status !== 'ok') {
        return {criterion: notComputable('B3', name, threshold, '<=', `${out.reason}: ${out.detail}`),
            statistic: out};
    }
    const detail = `${out.weeks} weeks, block length ${out.block_length}, ${out.reps} resamples, lower ` +
        `${out.p_lower}, upper ${out.p_upper}`;
    return {criterion: criterion('B3', name, out.passes, out.value, threshold, '<=', detail), statistic: out};
}

// ---------------------------------------------------------------------------------------------------------
// C1 to C4
// ---------------------------------------------------------------------------------------------------------

/** C1 to C4 on the combined account of a group of cells, annualised with sqrt(252). */
function criteriaC(cells) {
    const fails = (why) => ['C1', 'C2', 'C3', 'C4'].map(id => notComputable(id, 'combined_account', null, null,
        why));
    let series;
    try {
        series = combineAccounts(cells.map(c => c.series));
    } catch (error) {
        if (!(error instanceof RB.RiskBarError)) throw error;
        return {criteria: fails(error.message)};
    }
    const m = RB.metricsOf(series, DAYS_PER_YEAR);
    const halts = {halts: cells.flatMap(c => c.halts.map(h => Object.assign({cell: c.key}, h))), reason: null};
    const c1 = RB.criterionC1(series, m, DAYS_PER_YEAR);
    const c2 = RB.criterionC2(series, halts, m);
    const c3 = RB.criterionC3(series);
    let c4;
    const missing = cells.find(c => !c.doubled.series);
    if (missing) {
        c4 = RB.criterionC4(null, `${missing.key}: ${missing.doubled.missing}`, DAYS_PER_YEAR);
    } else {
        try {
            c4 = RB.criterionC4(combineAccounts(cells.map(c => c.doubled.series)), null, DAYS_PER_YEAR);
        } catch (error) {
            if (!(error instanceof RB.RiskBarError)) throw error;
            c4 = RB.criterionC4(null, error.message, DAYS_PER_YEAR);
        }
    }
    const sharpe = 'Sharpe ratio minus 1.96 standard errors';
    const rows = [
        criterion('C1', sharpe, c1.pass, c1.value, 0, '>', c1.reason || `sqrt(${DAYS_PER_YEAR}), ` +
            `${c1.inputs.daily_returns} daily returns`),
        criterion('C2', 'max_drawdown_and_no_halt', c2.pass, c2.value, RB.C2_MAX_DRAWDOWN, '<=', c2.reason),
        criterion('C3', 'year_share_of_log_return', c3.pass, c3.value, RB.C3_MAX_YEAR_SHARE, '<=', c3.reason),
        criterion('C4', 'sharpe_at_doubled_costs', c4.pass, c4.value, 0, '>=', c4.reason),
    ];
    return {criteria: rows, metrics: m};
}

// ---------------------------------------------------------------------------------------------------------
// One group of cells
// ---------------------------------------------------------------------------------------------------------

const exitOrder = (a, b) => a.t.exit_ms - b.t.exit_ms || a.t.entry_ms - b.t.entry_ms || a.ci - b.ci ||
    a.t.trade_id - b.t.trade_id;

/** Trades of several cells in exit-time order (ties: entry time, then the cell's place in CELLS, then trade id). */
const pooledTrades = (cells, pick) => cells.flatMap((c, ci) => pick(c).map(t => ({t, ci}))).sort(exitOrder)
    .map(x => x.t);

/**
 * Everything of section 6 for one group of cells: A1 to A7 from the stitched score of the pooled trades, B1 to B3 and
 * C1 to C4. A8 is added by `scoreFuturesCells`, which knows the instruments.
 * @param {string} label
 * @param {string} kind  `pooled`, `instrument` or `cell`
 * @param {Array<Object>} cells  prepared cells (see `readCell`)
 * @param {{n: number, trialSharpes: number[]}} ledger
 * @returns {Object} {label, kind, cells, trades, total_r, expectancy_r, status, criteria, passes, statistics, checks}
 */
function scoreGroup(label, kind, cells, ledger) {
    const periods = cells[0].periods;
    const cfg = score.resolveConfig();
    const trades = pooledTrades(cells, c => c.trades);
    const random = stitched.stitchRuns({
        random_entry: cells.flatMap(c => c.random.random_entry),
        entry_cost_bound: cells.flatMap(c => c.random.entry_cost_bound),
    }, cells[0].seedCount);
    const own = score.measure(score.splitOutOfSample(trades, periods).used, cfg);
    const checks = stitched.mergeChecks(cells.flatMap(c => c.checkLists));
    checks.push(...stitched.mergeChecks([cells.flatMap(c => c.configChecks).map(c =>
        Object.assign({}, c, {name: 'costs2x_walkforward_config'}))]));
    checks.push({name: 'stitched_baselines_computed', ok: true, detail: null},
        {name: 'halt_log_read', ok: true, detail: null});
    const halts = cells.flatMap(c => c.halts.map(h => Object.assign({cell: c.key}, h)));
    const verdict = score.scoreRun({trades, outOfSample: periods, halts, verification: {checks},
        baselines: {random_entry: random.random_entry, entry_cost_bound: random.entry_cost_bound,
            strategy: {trades: own.n, expectancy_r: own.expectancy_r}},
        costs2x: {trades: pooledTrades(cells, c => c.trades2)}});
    const a = stitched.criteria(verdict);

    const weekly = sumWeekly(cells.map(c => c.weekly));
    const bench = sumWeekly(cells.map(c => c.bench));
    const b1 = criterionB1(weekly, cells, ledger);
    const b2 = criterionB2(cells);
    const b3 = criterionB3(weekly, bench);
    const c = criteriaC(cells);
    const all = a.concat([b1.criterion, b2.criterion, b3.criterion], c.criteria);
    const failed = all.filter(x => !x.pass).map(x => x.id);
    return {
        label, kind, cells: cells.map(x => x.key), trades: own.n, total_r: own.total_r,
        expectancy_r: own.expectancy_r, status: verdict.status, summary: verdict.summary,
        sample: verdict.sample, criteria: all, failed, passes: failed.length === 0 && verdict.status !== 'input_error',
        checks: verdict.checks.filter(x => !x.ok),
        statistics: {dsr: b1.statistic || null, pbo: b2.statistic || null, spa: b3.statistic || null,
            costs_doubled: verdict.costs_doubled, bootstrap: own.bootstrap, risk: c.metrics || null,
            random_entry: {random_entry: random.random_entry, entry_cost_bound: random.entry_cost_bound}},
    };
}

/** A8: the instrument's OOS total R, its cells together, above 0; no trade fails. */
function criterionA8(group) {
    const ok = group.trades > 0 && finite(group.total_r) && group.total_r > 0;
    return criterion('A8', 'instrument_total_r', ok, group.total_r, 0, '>', `${group.trades} trades`);
}

// ---------------------------------------------------------------------------------------------------------
// Reading the cells
// ---------------------------------------------------------------------------------------------------------

/** The random-entry weekly series of a test run (its baselines.json), or null when it is missing or not its own. */
function benchmarkReader(wfDir) {
    const runs = path.join(path.resolve(wfDir), 'runs');
    return (row) => {
        let b;
        try {
            const dir = stitched.folderOf(runs, row.run_id, 'a test run id');
            b = JSON.parse(fs.readFileSync(path.join(dir, 'baselines.json'), 'utf8'));
        } catch (error) {
            return null;
        }
        if (b.run_id !== row.run_id || b.ledger_sha256 !== row.ledger_sha256) return null;
        const w = b.random_entry && b.random_entry.weekly_mean_r;
        return w && Array.isArray(w.values) ? w : null;
    };
}

/**
 * A cell's weekly series (its net R, or its random-entry series), as `series()` gives it, except for a complete
 * walk-forward whose every fold was flat: that cell has no test trial, and every flat fold adds zero (go/no-go section
 * 3: "zero trades and zero return", "never skipped"), so its series is zero in every week of its test windows. The
 * pooled B1 and B3 then add it as zeros instead of finding no series.
 * @param {Object} wf  the cell's walk-forward (groupWalkForwards)
 * @param {{windows: Array<{from_ms, to_ms}>}} tw  its test windows (testWindows)
 * @param {function(): Object} series  the series of a walk-forward that traded (wft.stitchedSeries)
 */
function cellWeekly(wf, tw, series) {
    if (wf.status !== 'complete' || wf.test.seen !== 0) return series();
    const from = tw.windows[0].from_ms;
    const weeks = wft.weekCount(from, tw.windows[tw.windows.length - 1].to_ms);
    return {status: 'ok', week_start: new Date(wft.weekStartMs(from)).toISOString().slice(0, 10),
        values: new Array(weeks).fill(0), weeks, test_trials: [], flat_folds: wf.flat_folds.slice()};
}

/** The cell's B2 columns: its parameter sets' training weeks on the non-overlapping training windows. */
function trainingOf(wf, config) {
    const cannot = (detail) => ({reason: 'training_fold_table_missing', detail});
    if (!configHash(config).startsWith(wf.config12)) {
        return cannot('config.json does not belong to this walk-forward (its hash does not start with the ledger\'s)');
    }
    if (wf.folds > MAX_B2_FOLDS) return {reason: 'too_many_folds', detail: `${wf.folds} folds`};
    const folds = buildFolds(config);
    if (folds.length !== wf.folds) return cannot('config.json gives another number of folds than the ledger');
    const m = trainingMatrix(wf, folds, B2_BLOCKS * stats.DEFAULTS.minBlockWeeks);
    return m.reason ? {reason: m.reason, detail: m.detail, layout: m.layout} : {layout: m.layout, values: m.values};
}

/**
 * Refuse a cell whose starting equity is not the pre-registered USD 1,000,000 (issue #467). The combined account adds
 * the cells' USD P&L over their summed equity and weights the cells equally, which is only fair when every cell starts
 * every window with the same equity. Two reads: the walk-forward's own config (the one the run hashes and the
 * freeze records) must state it, and each test run's config must state it too (a futures run always does; the
 * fixtures of the BTC format state none, and only a stated value that differs is refused there).
 * @param {{key}} cell
 * @param {Object} wfConfig  the walk-forward's config.json
 * @param {Array<{fold, starting_equity}>} foldInputs  one per test run
 */
function checkStartingEquity(cell, wfConfig, foldInputs) {
    const refuse = (what, value) => {
        throw new FuturesScoreError(`${cell.key} starts with ${what} ${JSON.stringify(value)}, not USD ` +
            `${START_EQUITY_USD}: the combined account needs the same starting equity in every cell ` +
            `(pre-registration section 1)`, 'EQUITY');
    };
    const base = wfConfig && wfConfig.base ? wfConfig.base.startingEquity : undefined;
    if (base !== START_EQUITY_USD) refuse('a walk-forward startingEquity of', base === undefined ? null : base);
    for (const f of foldInputs) {
        if (f.starting_equity !== undefined && f.starting_equity !== START_EQUITY_USD) {
            refuse(`a test run (fold ${f.fold}) startingEquity of`, f.starting_equity);
        }
    }
}

/** The distinct dataset manifest sha256s a cell's test runs name (`data.manifest_sha256`; null for one naming none). */
const datasetHashes = (runs) => Array.from(new Set(runs.map(r => (r.manifest.data &&
    typeof r.manifest.data.manifest_sha256 === 'string' ? r.manifest.data.manifest_sha256 : null))));

/**
 * The one dataset manifest sha256 of a cell with no test run (an all-flat walk-forward), from the
 * `data.manifest_sha256` its training trials recorded in the ledger (issue #600). Every training trial must name one,
 * and all must name the same: the cell then proves the dataset it read from its own ledger records, as a cell that
 * traded does from its test runs. A traded cell keeps `datasetHashes`, its test runs' manifests.
 * @param {Object} wf  the cell's walk-forward (groupWalkForwards)
 * @param {Map<string, string>} manifests  trial id to the manifest sha256 its start record names
 * @param {string} key  the cell, for the message
 * @returns {string[]} the one hash
 * @throws {FuturesScoreError} FLAT_MANIFEST_MISSING (a training trial records none, or there is none),
 *         FLAT_MANIFEST_MISMATCH (the training trials name more than one)
 */
function flatCellDatasetHashes(wf, manifests, key) {
    const train = wf.rows.filter(r => r.walk_forward.role === 'train');
    const named = train.map(r => manifests.get(r.trial_id));
    if (!train.length || named.some(h => typeof h !== 'string')) {
        throw new FuturesScoreError(`${key} has no test run, and ${train.length ? 'a training trial of it records' +
            ' no' : 'it has no training trial that records a'} dataset manifest sha256 in the ledger: its dataset ` +
            'cannot be named', 'FLAT_MANIFEST_MISSING');
    }
    const distinct = Array.from(new Set(named));
    if (distinct.length !== 1) {
        throw new FuturesScoreError(`${key} has no test run, and its ${train.length} training trials name ` +
            `${distinct.length} dataset manifest sha256 values, not one`, 'FLAT_MANIFEST_MISMATCH');
    }
    return distinct;
}

/**
 * The code each trial of a cell ran on: the distinct (commit, dirty) pairs the ledger records for the walk-forward's
 * train and test trials and its doubled-cost trials, with how many trials each covers.
 */
function trialCode(read) {
    const ids = new Set(read.c2.folds.map(f => f.trial_id).filter(Boolean));
    const rows = read.wf.rows.concat(read.rows.filter(r => ids.has(r.trial_id)));
    // summaryTable gives every row a commit and a dirty flag (null for an amended trial, which the gate refuses)
    return mergeCode(rows.map(r => ({commit: r.commit, dirty: r.dirty, trials: 1})));
}

/** Add up (commit, dirty) entries that are the same, in a fixed order. */
function mergeCode(entries) {
    const byKey = new Map();
    for (const e of entries) {
        const key = `${e.commit}|${e.dirty}`;
        if (byKey.has(key)) byKey.get(key).trials += e.trials;
        else byKey.set(key, {commit: e.commit, dirty: e.dirty, trials: e.trials});
    }
    return Array.from(byKey.keys()).sort().map(k => byKey.get(k));
}

/**
 * Read one cell: its walk-forward folder, doubled-cost output and log, as `readWalkForwardCell` does for one
 * walk-forward, and what the pooled criteria need besides: the random entry of each test run, the weekly series, the
 * training columns, the joined USD daily series and the same for the doubled-cost runs. Reads only.
 * @param {{key, root, preset}} cell
 * @param {{walkForward: string, costs2x: string, log: string, config12?: string}} spec
 * @param {Object} options  as `scoreFuturesCells`
 */
function readCell(cell, spec, options) {
    let logText;
    try {
        logText = fs.readFileSync(spec.log, 'utf8');
    } catch (error) {
        throw new FuturesScoreError(`The log of ${cell.key} (${spec.log}) cannot be read (${error.message})`, 'NO_LOG');
    }
    const read = stitched.readWalkForwardCell(spec.walkForward, spec.costs2x,
        Object.assign({}, options, {logText, config12: spec.config12}));
    const loadHistory = options.loadHistory || HistoricalDataConnector.loadHistory;
    const source = R.readWalkForward(spec.walkForward, {loadHistory});
    const doubled = R.readWalkForwardCosts2x(source, spec.costs2x, {loadHistory});
    const seedCount = options.seeds === undefined ? stitched.SEEDS : options.seeds;
    const wf = read.wf;
    checkStartingEquity(cell, source.config, read.foldInputs);
    return {
        key: cell.key, root: cell.root, preset: cell.preset, id: wf.id, config12: wf.config12,
        folds: wf.folds, candidates: wf.candidates, periods: read.periods, halts: read.halts,
        checkLists: read.checkLists, configChecks: read.configChecks, trades: read.trades,
        trades2: read.trades2, seedCount,
        random: stitched.randomEntryPerRun(read.foldInputs, seedCount),
        weekly: cellWeekly(wf, read.tw, () => wft.stitchedSeries(wf)),
        bench: cellWeekly(wf, read.tw, () => wft.stitchedSeries(wf, benchmarkReader(spec.walkForward))),
        training: trainingOf(wf, source.config),
        series: source.series, doubled: {series: doubled.btc, missing: doubled.missing},
        inputs: {walk_forward_id: wf.id, walk_forward_config12: wf.config12, costs2x_id: read.c2.id,
            costs2x_writer: read.c2.writer, costs2x_sha256: stitched.sha256(read.c2Text),
            log_sha256: stitched.sha256(logText), test_halts: read.halts,
            test_trials: read.foldInputs.map(f => f.trial_id), walk_forward_config_sha256: source.config_sha256,
            dataset_manifest_sha256: wf.test.seen === 0 ? flatCellDatasetHashes(wf, read.manifests, cell.key) :
                datasetHashes(source.runs), trial_code: trialCode(read)},
    };
}

/**
 * What identifies a ledger as a whole: the sha256 of each file's name, line count and chain head, in file order. Two
 * ledgers with the same fingerprint hold the same trials, so the same N and V.
 */
function ledgerFingerprint(view) {
    const files = view.files.map(f => [f.file, f.count, f.head]).sort((a, b) => (a[0] < b[0] ? -1 : 1));
    return stitched.sha256(JSON.stringify(files));
}

/** N, and the Sharpe ratios behind V, from the ledger: the same pool every walk-forward's B1 reads. */
function ledgerContext(trialsDir) {
    const view = trialsLib.loadLedgers(trialsDir);
    if (!view.ok) throw new FuturesScoreError(`The trial ledger does not verify: ${view.error}`, 'LEDGER');
    const list = trialsLib.buildTrials(view);
    const counts = trialsLib.countTrials(list);
    const table = trialsLib.summaryTable(list);
    const keys = trialsLib.configurationKeys(table);
    const rows = table.map((row, i) => Object.assign({}, row, {configurationKey: keys[i]}));
    const pool = stats.dispersionPool(rows, wft.groupWalkForwards(rows));
    return {n: counts.overall.distinct_configurations, trialSharpes: pool.sharpes, dispersion: {used: pool.used,
        all_windows: pool.all_windows, one_per_set: pool.one_per_set}, sha256: ledgerFingerprint(view)};
}

// ---------------------------------------------------------------------------------------------------------
// The whole score
// ---------------------------------------------------------------------------------------------------------

/** The six cells must share their test windows, folds and parameter sets: one test, one fold layout. */
function checkSameShape(cells) {
    const shape = (c) => JSON.stringify([c.periods, c.folds, c.candidates]);
    const odd = cells.find(c => shape(c) !== shape(cells[0]));
    if (odd) {
        throw new FuturesScoreError(`${odd.key} does not have the test windows, folds and parameter sets of ` +
            `${cells[0].key}: the six cells are one test with one fold layout`, 'SHAPE');
    }
}

/**
 * Score prepared cells (the six of `CELLS`, in that order).
 * @returns {Object} the contents of futures-score.json, without the id and writer
 */
function scoreCells(cells, ledger) {
    checkSameShape(cells);
    const pooled = scoreGroup('pooled (six cells)', 'pooled', cells, ledger);
    const instruments = ROOTS.map(root => {
        const group = scoreGroup(root, 'instrument', cells.filter(c => c.root === root), ledger);
        const a8 = criterionA8(group);
        group.criteria.splice(7, 0, a8);
        group.passes = group.passes && a8.pass;
        if (!a8.pass) group.failed.push('A8');
        return group;
    });
    const a8 = instruments.map(g => Object.assign({instrument: g.label}, g.criteria.find(x => x.id === 'A8')));
    const a8all = criterion('A8', 'instrument_total_r', a8.every(x => x.pass), null, 0, '>',
        a8.map(x => `${x.instrument} ${x.pass ? 'pass' : 'FAIL'} (${x.detail}, total R ${x.value})`).join('; '));
    pooled.criteria.splice(7, 0, a8all);
    if (!a8all.pass) pooled.failed.push('A8');
    pooled.passes = pooled.passes && a8all.pass;
    const perCell = cells.map(c => scoreGroup(c.key, 'cell', [c], ledger));
    const inputError = pooled.status === 'input_error';
    return {
        version: FUTURES_SCORE_VERSION, kind: 'futures_score', preregistration: PREREGISTRATION,
        decides: 'the pooled result of the six cells, with A8 (each instrument); every other figure is information',
        status: inputError ? 'input_error' : (pooled.passes ? 'pass' : 'fail'), passes: pooled.passes,
        failed: pooled.failed, a8, pooled, instruments, cells: perCell, days_per_year: DAYS_PER_YEAR,
        ledger: {n: ledger.n, dispersion: ledger.dispersion,
            sha256: ledger.sha256 === undefined ? null : ledger.sha256},
        inputs: Object.fromEntries(cells.map(c => [c.key, c.inputs])),
    };
}

/**
 * Score the futures test from the six cells' folders.
 * @param {Array<{cell: string, walkForward: string, costs2x: string, log: string, config12?: string}>} specs
 *        one per cell of `CELLS` (`cell` is its key, such as `es-daily`)
 * @param {Object} options
 * @param {string} [options.trialsDir]  the ledger folder (default: the repo's)
 * @param {function} [options.loadHistory]  bar loader (tests only; default: the guarded one)
 * @param {number} [options.seeds]  tests only: the command never changes the seed count
 * @param {Object} [options.reference], [options.evalDir], [options.holdoutReference]  as scoreWalkForwardFolders
 * @returns {Object} the contents of futures-score.json, without the id and writer
 */
function scoreFuturesCells(specs, options = {}) {
    const keys = CELLS.map(c => c.key);
    const given = specs.map(s => s.cell);
    const missing = keys.filter(k => !given.includes(k));
    const extra = given.filter((k, i) => !keys.includes(k) || given.indexOf(k) !== i);
    if (missing.length || extra.length) {
        throw new FuturesScoreError(`The test has exactly six cells (${keys.join(', ')}), each once. Missing: ` +
            `${missing.join(', ') || 'none'}; unknown or repeated: ${extra.join(', ') || 'none'}`, 'CELLS');
    }
    const cells = CELLS.map(cell => readCell(cell, specs.find(s => s.cell === cell.key), options));
    return scoreCells(cells, ledgerContext(options.trialsDir));
}

const fix = (x) => (finite(x) ? x.toFixed(3) : 'n/a');

/** The lines the command prints for a result: the verdict, then every criterion of every group. */
function renderLines(result) {
    const lines = [];
    const word = result.status === 'input_error' ? 'INPUT ERROR' : (result.passes ? 'PASS' : 'FAIL');
    lines.push(`POOLED OUT-OF-SAMPLE RESULT (decides, with A8): ${word}` +
        (result.failed.length ? `; failed: ${result.failed.join(', ')}` : ''));
    const block = (g, title) => {
        lines.push(`${title}: ${g.trades} trades, total R ${fix(g.total_r)}, mean R ${fix(g.expectancy_r)}`);
        for (const c of g.criteria) {
            lines.push(`  ${c.pass ? 'pass' : 'FAIL'} ${c.id} ${c.name}: value ${fix(c.value)}, needs ` +
                `${c.comparison} ${fix(c.threshold)}${c.detail ? ` (${c.detail})` : ''}`);
        }
        for (const c of g.checks) lines.push(`  INPUT ${c.name}: ${c.detail}`);
    };
    block(result.pooled, 'POOLED');
    for (const g of result.instruments) block(g, `INSTRUMENT ${g.label} (information; decides only through A8)`);
    for (const g of result.cells) block(g, `CELL ${g.label} (information)`);
    return lines;
}

// ---------------------------------------------------------------------------------------------------------
// What the holdout gate reads (issue #525)
// ---------------------------------------------------------------------------------------------------------

/** The six configs the freeze block lists, relative to the repository root. */
const CONFIG_DIR = 'backtests/futures-sd';
/** The trial ledger folder, which the walk-forwards append to before the score (trials.js). */
const TRIALS_REL = 'eval/trials';
const configPath = (key) => `${CONFIG_DIR}/fsd-${key}.walkforward.json`;

/**
 * The commit and the state of the tree. `clean` is true only when `git status` lists nothing outside the trial ledger
 * (eval/trials, which the walk-forwards append to; the ledger's own check leaves it out the same way) and ignored
 * files; both are null when git fails.
 * @param {function(string[]): string} git  runs git at the repository root
 */
function gitState(git) {
    try {
        const commit = git(['rev-parse', 'HEAD']).trim();
        const dirty = git(['status', '--porcelain', '--untracked-files=all', '--', '.', `:(exclude)${TRIALS_REL}`])
            .split('\n').filter(Boolean).length;
        return {commit, clean: dirty === 0, dirty_count: dirty};
    } catch (error) {
        return {commit: null, clean: null, dirty_count: null};
    }
}

/**
 * The two verdicts that decide (section 6) and what the score was computed from, for the holdout gate
 * (futuresholdout.js `checkScore`; pre-registration section 7 item 1). Adds fields only: no figure of `result` changes.
 *
 *  - `verdicts.pooled`: every pooled criterion except A8 passed and the inputs verified; `verdicts.a8`: A8 passed for
 *    each of the three instruments; `verdicts.decides`: the result's status (both together).
 *  - `provenance.commit`: HEAD when the score began, if HEAD was the same when it ended; `tree_clean`: the tree was
 *    clean at both moments. `frozen_commit`: the freeze block's, or null (and `freeze_error`) when it cannot be read.
 *  - `node_version`: the Node version the score ran on (`process.version`); the holdout gate refuses a run on another.
 *  - `dataset_manifest_sha256`: the one dataset manifest sha256 every cell names, else null. A cell that traded
 *    names its test runs' manifests; an all-flat cell, its training trials' ledger records (issue #600).
 *  - `config_sha256`: the sha256 of each cell's config file under `backtests/futures-sd/` at that commit;
 *    `config_matches_walk_forward`: that config, normalised as the walk-forward command does, hashes to the cell's
 *    walk-forward config (so the walk-forward was run from it).
 *  - `trial_code`: the distinct (commit, dirty) pairs the ledger records for every train, test and doubled-cost trial
 *    the six cells read, so the gate can check that the out-of-sample runs ran on the frozen code.
 *  - `ledger_sha256`, `ledger_n`: the fingerprint of the ledger the score read (ledgerFingerprint) and its N, so the
 *    gate can check that N and V have not changed since.
 *  - `cells`: the six cells' input paths (walk-forward folder, doubled-cost output, log) relative to the records
 *    root (`env.recordsRoot`: the private records store, issue #572; the repository root when none is given), and
 *    `config12`, so the gate can score the same inputs again with this code (issue #529).
 * @param {Object} result  as scoreCells, with `inputs` from readCell
 * @param {Object} env
 * @param {Array<{commit, clean, dirty_count}>} env.git  `gitState` before and after the score
 * @param {string} env.repoRoot
 * @param {string} [env.recordsRoot]  where the cells' paths are relative to (default: `repoRoot`)
 * @param {?string} env.docText  the pre-registration's text (null when it cannot be read)
 * @param {function(string): {frozenCommit: string}} env.parseFreeze  throws when the block cannot be read
 * @param {Array<{cell, walkForward, costs2x, log, config12?}>} [env.specs]  the cells as the command was given them
 * @returns {{verdicts: Object, provenance: Object}}
 */
function recordFields(result, {git, repoRoot, docText, parseFreeze, specs = [], recordsRoot = repoRoot}) {
    const [before, after] = git;
    let frozen = null;
    let freezeError = null;
    try {
        frozen = parseFreeze(docText).frozenCommit;
    } catch (error) {
        freezeError = error.message;
    }
    const configs = {};
    const matches = {};
    for (const cell of CELLS) {
        let bytes = null;
        try {
            bytes = fs.readFileSync(path.join(repoRoot, configPath(cell.key)));
        } catch (error) {
            bytes = null;
        }
        configs[cell.key] = bytes === null ? null : stitched.sha256(bytes);
        const own = (result.inputs || {})[cell.key] || {};
        let match = false;
        try {
            match = bytes !== null && configHash(normaliseConfig(JSON.parse(bytes.toString('utf8')))) ===
                own.walk_forward_config_sha256;
        } catch (error) {
            match = false;
        }
        matches[cell.key] = match;
    }
    const hashes = Array.from(new Set(CELLS.flatMap(c => {
        const list = ((result.inputs || {})[c.key] || {}).dataset_manifest_sha256;
        return Array.isArray(list) && list.length ? list : [null];
    })));
    const oneDataset = hashes.length === 1 && hashes[0] !== null;
    const sameCommit = before.commit !== null && before.commit === after.commit;
    const pooled = result.status !== 'input_error' && Array.isArray(result.pooled.failed) &&
        result.pooled.failed.every(id => id === 'A8');
    const a8 = Array.isArray(result.a8) && result.a8.length === ROOTS.length && result.a8.every(x => x.pass === true);
    const provenance = {
        commit: sameCommit ? before.commit : null,
        tree_clean: sameCommit && before.clean === true && after.clean === true,
        dirty_count: before.dirty_count,
        frozen_commit: frozen,
        freeze_error: freezeError,
        node_version: process.version,
        dataset_manifest_sha256: oneDataset ? hashes[0] : null,
        dataset_manifest_note: oneDataset ? null : `the test runs name ${hashes.length} dataset manifest sha256 ` +
            `values (${hashes.map(h => h || 'none').join(', ')}), not one`,
        config_sha256: configs,
        config_matches_walk_forward: matches,
        trial_code: mergeCode(CELLS.flatMap(c => ((result.inputs || {})[c.key] || {}).trial_code || [])),
        ledger_sha256: result.ledger && typeof result.ledger.sha256 === 'string' ? result.ledger.sha256 : null,
        ledger_n: result.ledger && Number.isInteger(result.ledger.n) ? result.ledger.n : null,
        cells: specs.map(s => ({cell: s.cell, walk_forward: repoPath(recordsRoot, s.walkForward),
            costs2x: repoPath(recordsRoot, s.costs2x), log: repoPath(recordsRoot, s.log),
            config12: s.config12 === undefined ? null : s.config12})),
    };
    return {verdicts: {pooled: pooled ? 'pass' : 'fail', a8: a8 ? 'pass' : 'fail', decides: result.status},
        provenance};
}

/** A path as the command was given it, relative to `root` (the records root), with `/` separators. */
const repoPath = (repoRoot, p) => path.relative(repoRoot, path.resolve(p)).split(path.sep).join('/');

/**
 * Score the six cells and add the record fields: the one code path of `npm run eval:futures-score` and of the holdout
 * gate's recompute (futuresholdout.js `recomputeScore`, issue #529). The tree is read before the score and after it.
 * @param {Array<Object>} specs  as scoreFuturesCells
 * @param {Object} options       as scoreFuturesCells
 * @param {{git: function, repoRoot: string, docText: ?string, parseFreeze: function, recordsRoot?: string}} env
 *        as recordFields
 * @returns {Object} the contents of futures-score.json, without the id and writer
 */
function scoreWithRecord(specs, options, {git, repoRoot, docText, parseFreeze, recordsRoot}) {
    const before = gitState(git);
    const result = scoreFuturesCells(specs, options);
    return Object.assign(result, recordFields(result, {git: [before, gitState(git)], repoRoot, docText, parseFreeze,
        specs, recordsRoot: recordsRoot || repoRoot}));
}

module.exports = {
    scoreFuturesCells, scoreCells, scoreGroup, readCell, ledgerContext, combineAccounts, sumWeekly, pooledTrades,
    criterionA8, checkStartingEquity, criterionB1, criterionB2, criterionB3, criteriaC, renderLines, benchmarkReader,
    trainingOf, cellWeekly, flatCellDatasetHashes, gitState, recordFields, scoreWithRecord, ledgerFingerprint,
    FuturesScoreError, CELLS,
    ROOTS, PRESETS,
    DAYS_PER_YEAR, START_EQUITY_USD,
    FUTURES_SCORE_VERSION, PREREGISTRATION, CONFIG_DIR,
};
