/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Scoring of a stitched walk-forward (pre-registration section 4A, A1 to A7; docs/eval-leaderboard.md): the profit
 * score floors on the stitched out-of-sample trades, the doubled-cost re-run (src/backtest/costs2x.js) and the
 * random-entry baseline stitched across the test runs, for both entry models.
 *
 * The stitched random entry (A7): each test run gets its own baselines, drawn from the same master seed. Seed s of
 * the stitched baseline is the total R over the total trades of seed s in every test run, and the 95th percentile is
 * taken over the stitched seeds. The profile of a test run (trade count, side mix, stop distances, targets, time
 * limit) is that of the trades the profit score counts in it (entry and exit inside the window); a random trade still
 * open at the end of the window is not counted, as the score does not count the strategy's. The formulas are the
 * ones in baselines.js; this file only stitches them.
 *
 * This file reads run folders and writes nothing; the command (scripts/eval/stitched-score.js) writes the files.
 * Backtest evaluation only: nothing here places an order or talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const baselines = require('./baselines');
const score = require('./score');
const trials = require('./trials');
const wft = require('./walkforward-trials');
const costs2x = require('./costs2x');
const {findCosts2x, readWalkForwardFolder} = require('./riskbar-read');
const lb = require('./leaderboard');

const SCORE_FILE = 'score.json';
const BASELINES_FILE = 'stitched-baselines.json';
const BASELINES_VERSION = 1;
/** The seeds and the master seed are fixed by the pre-registration: the commands have no option for them. */
const SEEDS = baselines.DEFAULT_SEEDS;
const MASTER_SEED = baselines.DEFAULT_MASTER_SEED;
const MODELS = Object.freeze([
    {key: 'random_entry', entryFill: 'market'},
    {key: 'entry_cost_bound', entryFill: 'maker_open'},
]);
const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const FOLD_LINE_RE = /^\[walkforward\] fold (\d+)\/(\d+) (train|test|no)\b/;
const HALT_LINE_RE = /RISK LIMIT \| ([^|]+?) \| .*\| action: halt\b/;

/** The checks a stitched score.json must hold for a card to count them (the leaderboard names them too). */
const CRITERIA = Object.freeze([
    {id: 'A2', floor: 'min_trades'}, {id: 'A3', floor: 'min_weekly_blocks'}, {id: 'A4', floor: 'max_drawdown'},
    {id: 'A5', floor: 'year_concentration'}, {id: 'A6', floor: 'costs_doubled'},
    {id: 'A7', floor: 'random_entry_baseline'},
]);

class StitchedScoreError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'StitchedScoreError';
        this.code = code;
    }
}

const finite = Number.isFinite;
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------------------------------------------------
// The stitched random entry
// ---------------------------------------------------------------------------------------------------------

/**
 * One test run's random entry for one entry model: for each seed, the net R and the count of the random trades that
 * closed inside the window. `trades` are the trade rows the profit score counts in this window.
 * @returns {?Array<{sumR: number, n: number}>}  null when the run has no trade with an R multiple to match
 */
function randomEntryOfRun({bars, settings, trades, entryFill, seeds, rolls}) {
    const profile = baselines.strategyProfile(trades);
    if (profile.n === 0) return null;
    const ctx = baselines.buildContext({bars, settings, maxHoldMinutes: profile.maxHoldMinutes, entryFill, rolls});
    return seeds.map((seed) => {
        const closed = baselines.generateSeedTrades(ctx, profile, seed).trades.filter(t => !t.openAtEnd);
        return {sumR: sum(closed.map(t => t.r)), n: closed.length};
    });
}

/**
 * Stitch per-run, per-seed results: seed s is the total R over the total trades of seed s in every run. A seed with
 * no closed random trade in any run has no value and is dropped (and counted).
 * @param {Array<Array<{sumR, n}>>} perRun  one array per test run, one entry per seed, the same seeds in each
 * @returns {{values: number[], seeds_without_value: number}}
 */
function stitchSeeds(perRun) {
    const count = perRun.length ? perRun[0].length : 0;
    const values = [];
    for (let s = 0; s < count; s++) {
        const n = sum(perRun.map(run => run[s].n));
        if (n > 0) values.push(sum(perRun.map(run => run[s].sumR)) / n);
    }
    return {values, seeds_without_value: count - values.length};
}

/** The distribution block of one entry model, in the form the baselines file and the profit score read. */
function modelBlock(model, seedsList, perRun) {
    const stitched = stitchSeeds(perRun);
    return {entry_fill: model.entryFill, master_seed: MASTER_SEED, seeds_count: seedsList.length,
        seeds_with_value: stitched.values.length, seeds_without_value: stitched.seeds_without_value,
        expectancy_r: {distribution: baselines.summariseDistribution(stitched.values)}};
}

/**
 * Each test run's random entry, both entry models: per model, one `randomEntryOfRun` result per fold that has a trade
 * to match, in fold order. Kept apart from the stitching so that the futures scoring, which pools six walk-forwards,
 * can stitch the runs of every cell at once.
 * @param {Array<{fold, bars, rolls?, settings, trades}>} folds  the test runs that traded, in order (`trades` are the
 *        scored trades of the fold's window)
 * @param {number} [seedCount=1000]  tests only: the commands never change it
 * @returns {{random_entry: Array, entry_cost_bound: Array}}
 */
function randomEntryPerRun(folds, seedCount = SEEDS) {
    const seeds = baselines.deriveSeeds(MASTER_SEED, seedCount);
    const out = {};
    for (const model of MODELS) {
        const perRun = [];
        for (const f of folds) {
            const run = randomEntryOfRun({bars: f.bars, settings: f.settings, trades: f.trades,
                entryFill: model.entryFill, seeds, rolls: f.rolls});
            if (run !== null) perRun.push(run);
        }
        out[model.key] = perRun;
    }
    return out;
}

/**
 * Stitch the per-run results of both entry models (seed s: the total R over the total trades of seed s in every run).
 * @param {{random_entry: Array, entry_cost_bound: Array}} perRunByModel  as `randomEntryPerRun` gives them
 * @param {number} [seedCount=1000]
 * @returns {{random_entry: Object, entry_cost_bound: Object}}
 */
function stitchRuns(perRunByModel, seedCount = SEEDS) {
    const seeds = baselines.deriveSeeds(MASTER_SEED, seedCount);
    const out = {};
    for (const model of MODELS) out[model.key] = modelBlock(model, seeds, perRunByModel[model.key]);
    return out;
}

/**
 * The stitched random entry of a walk-forward, both entry models.
 * @param {Array<{fold, bars, settings, trades}>} folds  as for `randomEntryPerRun`
 * @param {number} [seedCount=1000]  tests only: the commands never change it
 * @returns {{random_entry: Object, entry_cost_bound: Object}}
 */
function stitchedRandomEntry(folds, seedCount = SEEDS) {
    return stitchRuns(randomEntryPerRun(folds, seedCount), seedCount);
}

// ---------------------------------------------------------------------------------------------------------
// The walk-forward's log: halts in test windows (pre-registration section 1)
// ---------------------------------------------------------------------------------------------------------

/**
 * The risk-limit halts in a walk-forward's log. A halt belongs to the window named by the nearest
 * `[walkforward] fold k/F ...` line before it. Pauses and refused entries are not halts.
 * @returns {Array<{fold: ?number, role: ?string, limit: string}>}  role `train`, `test` or `flat`
 */
function parseHalts(text) {
    const halts = [];
    let at = {fold: null, role: null};
    for (const line of String(text).split(/\r?\n/)) {
        const fold = FOLD_LINE_RE.exec(line);
        if (fold) {
            at = {fold: Number(fold[1]), role: fold[3] === 'no' ? 'flat' : fold[3]};
            continue;
        }
        const halt = HALT_LINE_RE.exec(line);
        if (halt) halts.push({fold: at.fold, role: at.role, limit: halt[1].trim()});
    }
    return halts;
}

/**
 * The log must be this walk-forward's own, from a run without `--quiet`: it names every fold of the walk-forward
 * (the same fold count F in every line), each with its training line, and a test line for a fold that traded or the
 * flat line for one that did not. An empty log, a `--quiet` log, a truncated one or another walk-forward's would
 * otherwise read as "no halt" and pass A4.
 * @param {string} text
 * @param {{folds: number}} wf
 * @param {Array<{fold: number, trial: ?Object}>} windows  `testWindows` of the walk-forward
 */
function checkLog(text, wf, windows) {
    const seen = new Set();
    for (const line of String(text).split(/\r?\n/)) {
        const m = FOLD_LINE_RE.exec(line);
        if (m) {
            if (Number(m[2]) !== wf.folds) {
                throw new StitchedScoreError(`The log names ${m[2]} folds; walk-forward ${wf.id} has ` +
                    `${wf.folds}: it is not this walk-forward's log`, 'BAD_LOG');
            }
            seen.add(`${m[1]}:${m[3]}`);
        }
    }
    for (const w of windows) {
        const need = [`${w.fold}:train`, w.trial ? `${w.fold}:test` : `${w.fold}:no`];
        const missing = need.filter(k => !seen.has(k));
        if (missing.length) {
            throw new StitchedScoreError(`The log has no ${missing.map(k => k.split(':')[1]).join(' or ')} line for ` +
                `fold ${w.fold}: it is empty, truncated, from a --quiet run or another walk-forward's, so its ` +
                '`RISK LIMIT` lines cannot be trusted to show every halt', 'BAD_LOG');
        }
    }
}

/**
 * What the log says about test windows. A `stuck-handler` halt anywhere is an infrastructure stop (a wall-clock
 * limit): the run is stopped and re-run under the pre-registration's re-run rule, so it is not scored. A halt that
 * cannot be placed in a window is refused too.
 * @returns {Array<{fold: number, limit: string}>}  the halts in test windows, in log order
 */
function testHalts(text) {
    const halts = parseHalts(text);
    const stuck = halts.find(h => h.limit === 'stuck-handler');
    if (stuck) {
        throw new StitchedScoreError(`The log holds a stuck-handler halt (fold ${stuck.fold}): that is an ` +
            'infrastructure stop, handled by the re-run rule, not a result to score', 'STUCK_HANDLER');
    }
    const lost = halts.find(h => h.fold === null);
    if (lost) {
        throw new StitchedScoreError(`The log holds a ${lost.limit} halt before any fold line: it cannot be placed ` +
            'in a window, so the log is not the walk-forward\'s own', 'BAD_LOG');
    }
    return halts.filter(h => h.role === 'test').map(h => ({fold: h.fold, limit: h.limit}));
}

// ---------------------------------------------------------------------------------------------------------
// Reading the folders
// ---------------------------------------------------------------------------------------------------------

/** A check that held: the two the command makes itself (anything else it would have thrown on). */
const passed = (name) => ({name, ok: true, detail: null});

/** Several folds' checks of one name as one check: ok when every fold's is, with the first failure's detail. */
function mergeChecks(lists) {
    const byName = new Map();
    for (const c of [].concat(...lists)) {
        const prev = byName.get(c.name);
        if (!prev) byName.set(c.name, {name: c.name, ok: c.ok, detail: c.ok ? null : c.detail});
        else if (prev.ok && !c.ok) Object.assign(prev, {ok: false, detail: c.detail});
    }
    return Array.from(byName.values());
}

function folderOf(parent, name, label) {
    if (typeof name !== 'string' || !NAME_RE.test(name)) {
        throw new StitchedScoreError(`${label} ${JSON.stringify(name)} is not a folder name`, 'BAD_NAME');
    }
    return path.join(parent, name);
}

function readFileText(file, label) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        throw new StitchedScoreError(`${label} is missing`, 'NO_FILE');
    }
}

/** The one complete walk-forward of the ledger that a folder is. */
function findWalkForward(view, id, config12) {
    const list = trials.buildTrials(view);
    const rows = trials.summaryTable(list);
    const found = wft.groupWalkForwards(rows).filter(w => w.id === id && (!config12 || w.config12 === config12));
    if (found.length !== 1) {
        throw new StitchedScoreError(found.length ? `${found.length} walk-forwards in the ledger have the id ${id}: ` +
            'pass --config <12 hex of its config hash>' : `walk-forward ${id} is not in the ledger`, 'NO_TRIAL');
    }
    if (found[0].status !== 'complete') {
        throw new StitchedScoreError(`walk-forward ${id} is ${found[0].status}: only a complete walk-forward is ` +
            'scored', 'INCOMPLETE');
    }
    // The dataset manifest sha256 each trial recorded when it started (an amended trial records none)
    const manifests = new Map(list.filter(t => !t.amended && t.started.data)
        .map(t => [t.trial_id, t.started.data.manifest_sha256]));
    return {wf: found[0], rows, manifests};
}

/**
 * The doubled-cost output file against the ledger and the walk-forward: it names the walk-forward, lists exactly
 * its folds, names each fold's test trial, and each doubled trial is one finished trial of the doubled-cost family,
 * recorded for that walk-forward, fold and candidate, with the ledger hash the file states.
 * @returns {Object} the file
 */
function bindCosts2xFile(file, wf, windows, rows, source) {
    const w = file.walkforward;
    if (w.id !== source.id || w.config_sha256 !== source.config_sha256 || w.folds_sha256 !== source.folds_sha256) {
        throw new StitchedScoreError('costs2x.json is bound to another walk-forward (id, config or folds hash)',
            'MISMATCH');
    }
    if (file.folds.length !== windows.length) {
        throw new StitchedScoreError("costs2x.json does not list the walk-forward's folds", 'MISMATCH');
    }
    const family = costs2x.costs2xFamily(wf.family);
    for (const win of windows) {
        const f = file.folds[win.fold - 1];
        const test = win.trial;
        const flat = test === null;
        if (f.flat !== flat || f.test_from !== new Date(win.from_ms).toISOString() ||
            f.test_to !== new Date(win.to_ms).toISOString()) {
            throw new StitchedScoreError(`costs2x.json fold ${win.fold} does not match the walk-forward's window ` +
                'or flat fold', 'MISMATCH');
        }
        if (flat) continue;
        if (f.source_run_id !== test.run_id || f.selected !== test.walk_forward.candidate) {
            throw new StitchedScoreError(`costs2x.json fold ${win.fold} names another test run or candidate than ` +
                'the ledger\'s', 'MISMATCH');
        }
        const row2 = rows.find(r => r.trial_id === f.trial_id);
        const p = row2 ? costs2x.parseCosts2xPurpose(row2.purpose) : null;
        if (!row2 || row2.status !== 'finished' || row2.run_id !== f.run_id ||
            row2.family !== family || row2.ledger_sha256 !== f.ledger_sha256 || !p ||
            p.id !== wf.id || p.config12 !== wf.config12 || p.fold !== win.fold || p.folds !== wf.folds ||
            p.candidate !== test.walk_forward.candidate) {
            throw new StitchedScoreError(`the doubled-cost trial of fold ${win.fold} is not one finished trial of ` +
                `family ${family} recorded for this walk-forward, fold and candidate, with this ledger hash`,
            'MISMATCH');
        }
    }
    return file;
}

/**
 * Read a stitched walk-forward's folders and everything that is scored from them: the checks on the log, the
 * doubled-cost file and every test and doubled-cost run, the trades of both, the halts and, for each fold that
 * traded, the bars, settings and scored trades its random entry is drawn from. Reads only. The futures scoring
 * (src/backtest/futuresscore.js) reads each of its six cells this way and pools the pieces.
 * @param {string} wfDir       walkforward/<id>/ (runs/ holds the test runs)
 * @param {string} costs2xDir  the doubled-cost file or its folder
 * @param {Object} options     as scoreWalkForwardFolders
 */
function readWalkForwardCell(wfDir, costs2xDir, options) {
    const id = path.basename(path.resolve(wfDir));
    if (!NAME_RE.test(id)) {
        throw new StitchedScoreError(`walk-forward id ${JSON.stringify(id)} is not a folder name`, 'BAD_NAME');
    }
    const view = trials.loadLedgers(options.trialsDir);
    if (!view.ok) {
        throw new StitchedScoreError(`The trial ledger does not verify: ${view.error}`, 'LEDGER');
    }
    const {wf, rows, manifests} = findWalkForward(view, id, options.config12);
    const tw = wft.testWindows(wf);
    if (tw.status !== 'ok') {
        throw new StitchedScoreError(`the test windows of walk-forward ${id} cannot be read (${tw.reason})`,
            'NO_WINDOWS');
    }
    checkLog(options.logText, wf, tw.windows);
    const halts = testHalts(options.logText);
    const where = findCosts2x(wfDir, costs2xDir);
    if (where.missing) throw new StitchedScoreError(where.missing, 'MISSING');
    const c2Text = readFileText(where.file, 'costs2x.json');
    const c2 = bindCosts2xFile(costs2x.parseFile(c2Text), wf, tw.windows, rows, readWalkForwardFolder(wfDir));

    const periods = tw.windows.map(w => ({from_ms: w.from_ms, to_ms: w.to_ms}));
    const testRuns = path.join(path.resolve(wfDir), 'runs');
    const doubledRuns = path.join(path.dirname(where.file), 'runs');
    const inspectOptions = {trialsDir: options.trialsDir, reference: options.reference, evalDir: options.evalDir,
        holdoutReference: options.holdoutReference, loadHistory: options.loadHistory};
    const trades = [];
    const trades2 = [];
    const foldInputs = [];
    const checkLists = [];
    const configChecks = [];
    for (const win of tw.windows.filter(w => w.trial)) {
        const test = win.trial;
        const f = c2.folds[win.fold - 1];
        const own = score.inspectRun(folderOf(testRuns, test.run_id, 'a test run id'), [win], inspectOptions, 'test_');
        const dbl = score.inspectRun(folderOf(doubledRuns, f.run_id, 'a doubled-cost run id'), [win],
            inspectOptions, 'costs2x_');
        checkLists.push(own.checks, dbl.checks);
        configChecks.push(costs2x.doubledCostsCheck(own.raw.manifest.config, dbl.raw.manifest.config));
        trades.push(...own.trades);
        trades2.push(...dbl.trades);
        const scored = score.splitOutOfSample(own.trades, [win]).used;
        const config = own.raw.manifest.config;
        const {bars, rolls} = baselines.loadRunBars({config, manifest: own.raw.manifest,
            window: {from_ms: win.from_ms, to_ms: win.to_ms}, loadHistory: options.loadHistory});
        foldInputs.push({fold: win.fold, bars, rolls, settings: baselines.costSettings(config), trades: scored,
            trial_id: test.trial_id, run_id: test.run_id, ledger_sha256: test.ledger_sha256,
            starting_equity: config.startingEquity});
    }
    return {id, wf, rows, manifests, tw, halts, c2, c2Text, periods, trades, trades2, foldInputs, checkLists,
        configChecks};
}

/**
 * Score a stitched walk-forward from its folders. Reads only; the command writes the files.
 * @param {string} wfDir       walkforward/<id>/ (runs/ holds the test runs)
 * @param {string} costs2xDir  the doubled-cost file or its folder
 * @param {Object} options
 * @param {string} options.logText  the walk-forward command's log (the `RISK LIMIT` lines, for A4)
 * @param {string} options.id       this command's --id, recorded
 * @param {string} options.writer   this command's --writer, recorded
 * @param {string} [options.config12]  which walk-forward, when two share an id
 * @param {string} [options.trialsDir]  the ledger folder (default: the repo's)
 * @param {Object} [options.reference]  {evalDir, holdoutReference, loadHistory} follow: they are the score's own
 *        options (src/backtest/score.js, scoreRunFolder)
 * @param {number} [options.seeds]  tests only: the commands never change the seed count
 * @returns {{score: Object, baselines: Object}}  the contents of score.json and stitched-baselines.json
 */
function scoreWalkForwardFolders(wfDir, costs2xDir, options) {
    const {wf, tw, halts, c2, c2Text, periods, trades, trades2, foldInputs, checkLists, configChecks} =
        readWalkForwardCell(wfDir, costs2xDir, options);
    const random = stitchedRandomEntry(foldInputs, options.seeds === undefined ? SEEDS : options.seeds);

    const cfg = score.resolveConfig();
    const scoredAll = score.splitOutOfSample(trades, periods).used;
    const own = score.measure(scoredAll, cfg);
    const baselineInput = {
        random_entry: random.random_entry, entry_cost_bound: random.entry_cost_bound,
        strategy: {trades: own.n, expectancy_r: own.expectancy_r},
    };
    const checks = mergeChecks(checkLists);
    const merged = mergeChecks([configChecks.map(c => Object.assign({}, c, {name: 'costs2x_walkforward_config'}))]);
    checks.push(...merged);
    // Reached only when both models were computed and the log was read (anything else throws); a seed count
    // without values is not a failed input: the random-entry floor fails on its own percentile
    checks.push(passed('stitched_baselines_computed'));
    checks.push(passed('halt_log_read'));
    const result = score.scoreRun({trades, outOfSample: periods, baselines: baselineInput, costs2x: {trades: trades2},
        halts, verification: {checks}});

    const baselinesFile = {
        version: BASELINES_VERSION, kind: 'stitched_random_entry', id: options.id, writer: options.writer,
        walk_forward: {id: wf.id, family: wf.family, config12: wf.config12, folds: wf.folds},
        seeds_count: random.random_entry.seeds_count, master_seed: MASTER_SEED,
        strategy: baselineInput.strategy,
        folds: foldInputs.map(f => ({fold: f.fold, trial_id: f.trial_id, run_id: f.run_id,
            ledger_sha256: f.ledger_sha256, trades: f.trades.filter(t => finite(t.r_multiple)).length})),
        random_entry: random.random_entry, entry_cost_bound: random.entry_cost_bound,
    };
    const baselinesText = JSON.stringify(baselinesFile, null, 2) + '\n';
    result.kind = 'walk_forward_stitched';
    result.criteria = criteria(result);
    result.inputs = {
        id: options.id, writer: options.writer, walk_forward_id: wf.id, walk_forward_family: wf.family,
        walk_forward_config12: wf.config12, costs2x_id: c2.id, costs2x_writer: c2.writer,
        costs2x_sha256: sha256(c2Text), baselines_sha256: sha256(baselinesText),
        log_sha256: sha256(String(options.logText)), test_halts: halts,
        test_trials: foldInputs.map(f => f.trial_id), costs2x_trials: tw.windows.filter(w => w.trial)
            .map(w => c2.folds[w.fold - 1].trial_id),
    };
    return {score: result, baselines: baselinesFile, baselinesText};
}

/** A1 to A7 of section 4A, each with its value and threshold, from a scoreRun verdict. */
function criteria(result) {
    const above = result.score !== null && result.score > lb.SCORE_MIN_EXCLUSIVE;
    const list = [{id: 'A1', name: 'profit_score', pass: above, value: result.score,
        threshold: lb.SCORE_MIN_EXCLUSIVE, comparison: '>'}];
    for (const c of CRITERIA) {
        const f = result.floors.find(x => x.name === c.floor);
        list.push({id: c.id, name: c.floor, pass: f.pass, value: f.value, threshold: f.threshold,
            comparison: f.comparison, detail: f.detail || null});
    }
    return list;
}

module.exports = {
    scoreWalkForwardFolders, readWalkForwardCell, stitchedRandomEntry, randomEntryPerRun, stitchRuns, stitchSeeds,
    randomEntryOfRun,
    parseHalts, testHalts, checkLog, criteria, bindCosts2xFile, mergeChecks, folderOf, StitchedScoreError,
    SCORE_FILE, BASELINES_FILE, BASELINES_VERSION, SEEDS, MASTER_SEED, MODELS, sha256,
};
