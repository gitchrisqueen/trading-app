#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Run a walk-forward test from a config file and write walkforward/<id>/. See docs/backtest-walkforward.md.
 *
 *   npm run backtest:walkforward -- <config.json> [--out walkforward] [--id name] [--writer name] [--quiet]
 *       [--folds-only] [--allow-dirty] [--records-dir <records-dir>]
 *
 * A walk-forward of the futures test (an `fsd-` family or writer) is a data-derived record (rulings 292 and 293,
 * issue #572): its output folder and its trials go to the private records store (`--records-dir`, or
 * FUTURES_RECORDS_DIR), `<records-dir>/walkforward/` and `<records-dir>/eval/trials/`, never into the repository.
 *
 * The fold table is printed first. `--folds-only` stops there: nothing is read and no trial is written. Every window
 * (each candidate on each training window, and the selected one on each test window) is one run of the backtest
 * command's own code, so it is a trial in the trial ledger (docs/eval-trials.md). Backtest only: no order is placed
 * and nothing talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const run = require('./run');
const HistoricalDataConnector = require('../../src/backtest/historicalconnector');
const {warmupStart} = require('../../src/backtest/runner');
const wf = require('../../src/backtest/walkforward');
const futuresRun = require('../../src/backtest/futuresrun');
const records = require('../../src/backtest/recordsstore');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function usage() {
    return 'Usage: npm run backtest:walkforward -- <config.json> [--out <dir>] [--id <name>] [--writer <name>] ' +
        '[--quiet] [--folds-only] [--allow-dirty] [--records-dir <records-dir>]';
}

function parseArgs(argv) {
    const args = {quiet: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--out') args.out = argv[++i];
        else if (a === '--id') args.id = argv[++i];
        else if (a === '--writer') args.writer = argv[++i];
        else if (a === '--quiet') args.quiet = true;
        else if (a === '--folds-only') args.foldsOnly = true;
        else if (a === '--allow-dirty') args.allowDirty = true;
        else if (a === '--records-dir') args.recordsDir = argv[++i];
        else if (a === '--help' || a === '-h') args.help = true;
        else if (a.startsWith('--')) throw new Error(`Unknown argument ${a}. ${usage()}`);
        else if (args.config === undefined) args.config = a;
        else throw new Error(`Only one config file is accepted. ${usage()}`);
    }
    return args;
}

/** The run config of one window: the base, the candidate's overrides, then the window. Validated by the run command. */
function windowConfig(config, candidate, window) {
    const merged = Object.assign({}, config.base, candidate.overrides, {from: window.from, to: window.to});
    return run.normaliseConfig(merged);
}

/** The first 1-minute bar the data manifest lists, from the manifest alone (no CSV is read). */
function dataStartMs(manifestPath) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const starts = Object.values(manifest.files || {}).map(f => f.from_ms).filter(Number.isFinite);
    return starts.length ? Math.min(...starts) : null;
}

/**
 * Check, before any trial is written, that every window of every candidate is a valid run config and that the data
 * reaches back far enough for the first window's warm-up. A config that cannot run is refused here, so it does not
 * leave `failed` trials in the ledger.
 */
function preflight(config, folds) {
    for (const candidate of config.candidates) {
        for (const f of folds) {
            windowConfig(config, candidate, {from: f.train_from, to: f.train_to});
            windowConfig(config, candidate, {from: f.test_from, to: f.test_to});
        }
        // Every candidate may set its own timeframes, so each one's warm-up is checked, on the earliest window
        const first = windowConfig(config, candidate, {from: folds[0].train_from, to: folds[0].train_to});
        const venue = HistoricalDataConnector.VENUES[first.venue];
        const warmup = warmupStart(Date.parse(first.from), first.timeframes, venue);
        // A futures run loads, and checks the calendar, from four days before the warm-up start (futuresrun.js
        // WARMUP_MARGIN_MS), so its data must reach back to that load start
        const need = first.cmeFutures ? futuresRun.loadRange(warmup).loadFrom : warmup;
        const have = first.cmeFutures ? futuresRun.dataStartMs({dataset: first.cmeFutures.dataset,
            root: first.cmeFutures.root, before: need}) : dataStartMs(first.data.manifest);
        if (have === null || have > need) {
            throw new Error(`The data starts at ${have === null ? 'nowhere' : new Date(have).toISOString()}, but ` +
                `candidate ${candidate.id}'s first training window needs 1-minute bars from ` +
                `${new Date(need).toISOString()} (its warm-up). Move "from" later or fetch earlier data.`);
        }
    }
}

/**
 * The window runner the walk-forward calls: one backtest run through the run command's own code, so the trial
 * ledger records it, then the trade log of that run. A window sees only bars before its own end: the run loads
 * data up to `to` and no further, and the holdout guard checks that range.
 */
function makeWindowRunner(config, {runsDir, trial, log, runFromConfig, generateReport, onWindow = () => {}}) {
    return async (req) => {
        const where = `fold ${req.fold} ${req.role}, candidate ${req.candidate.id} (run folder ` +
            `${path.join(runsDir, req.run_id)})`;
        try {
            const runConfig = windowConfig(config, req.candidate, {from: req.from, to: req.to});
            const {dir} = await runFromConfig(runConfig, {out: runsDir, runId: req.run_id, log,
                trial: Object.assign({}, trial, {family: config.family, purpose: req.purpose})});
            const {trades, unfilled} = generateReport(dir);
            const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
            // A futures run has no funding to model (null: no funding warning), and names its dataset
            const futures = manifest.config.cmeFutures !== undefined;
            const result = {trades: trades, unfilled: unfilled.length, run_id: req.run_id,
                trial_id: manifest.trial ? manifest.trial.trial_id : null,
                funding_modelled: futures ? null : manifest.summary.account.funding_modelled,
                ...(futures ? {dataset_sha256: manifest.data.manifest_sha256} : {})};
            onWindow({status: 'done', fold: req.fold, role: req.role, candidate: req.candidate.id,
                run_id: req.run_id, trial_id: result.trial_id});
            return result;
        } catch (error) {
            onWindow({status: 'failed', fold: req.fold, role: req.role, candidate: req.candidate.id,
                run_id: req.run_id, error: `${error.name || 'Error'}: ${error.message}`});
            error.message = `${where}: ${error.message}`;
            throw error;
        }
    };
}

function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

/** `overrides` (tests only) replaces the trial settings, the run function and the report function. */
async function main(argv, overrides = {}) {
    const args = parseArgs(argv);
    const out = overrides.print || ((m) => console.log(m));
    if (args.help) {
        out(usage());
        return 0;
    }
    if (!args.config) throw new Error(usage());
    const raw = JSON.parse(fs.readFileSync(args.config, 'utf8'));
    const config = wf.normaliseConfig(raw, {evalDir: overrides.evalDir});
    const folds = wf.buildFolds(config);
    out(wf.formatFoldTable(config, folds));
    out(`Config sha256: ${wf.configHash(config)} (the first 12 characters are in the purpose of every run)`);
    if (args.foldsOnly) return 0;

    const id = args.id || `wf-${wf.configHash(config).slice(0, 12)}`;
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(id)) {
        throw new Error('Walk-forward id may hold only letters, digits, ".", "_" and "-", and may not start with "."');
    }
    // The store of the futures test's records (issue #572): checked before anything is written. A run on the CME
    // futures data is private whatever its family or writer is named
    const store = records.storeForRun({isPrivate: records.isPrivateName(config.family) ||
        records.isPrivateName(args.writer) || records.isFuturesConfig(raw), recordsDir: args.recordsDir,
    env: overrides.env || process.env, repoRoot: overrides.repoRoot || REPO_ROOT});
    const outDir = args.out !== undefined ? args.out : store ? store.paths.walkforward : 'walkforward';
    if (store) records.assertInStore(store.root, outDir, 'The output folder (--out)');
    preflight(config, folds);
    const dir = path.join(outDir, id);
    fs.mkdirSync(outDir, {recursive: true});
    try {
        fs.mkdirSync(dir);
    } catch (error) {
        if (error.code === 'EEXIST') throw new Error(`Output folder ${dir} already exists; pick another --id`);
        throw error;
    }
    const runsDir = path.join(dir, 'runs');
    fs.mkdirSync(runsDir);
    writeJson(path.join(dir, 'config.json'), config);

    const log = args.quiet ? () => {} : (m) => out(`[walkforward] ${m}`);
    const trial = Object.assign({writer: args.writer, allowDirty: args.allowDirty},
        store ? {trialsDir: store.paths.trialsDir} : {}, overrides.trial);
    // progress.json lists every window finished so far, so a run that stops partway says what is on disk
    const windows = [];
    const writeProgress = (status) => writeJson(path.join(dir, 'progress.json'), {id, status, windows});
    writeProgress('running');
    const runWindow = makeWindowRunner(config, {runsDir, trial, log: () => {},
        onWindow: (entry) => {
            windows.push(entry);
            writeProgress(entry.status === 'failed' ? 'failed' : 'running');
        },
        runFromConfig: overrides.runFromConfig || run.runFromConfig,
        generateReport: overrides.generateReport || require('../../src/backtest/report').generateReport});
    let result;
    let summary;
    try {
        result = await wf.runWalkForward(config, {runWindow, id, log});
        // Built before any result file is written, so a refusal here (two datasets) leaves none
        summary = wf.resultJson(config, result);
    } catch (error) {
        writeProgress('failed');
        throw error;
    }
    writeProgress('done');

    writeJson(path.join(dir, 'folds.json'), result.folds);
    fs.writeFileSync(path.join(dir, 'trades.csv'), wf.tradesToCsv(result.trades,
        {firstHour: config.base.cmeFutures !== undefined}));
    fs.writeFileSync(path.join(dir, 'equity.csv'), wf.equityToCsv(result.equity));
    writeJson(path.join(dir, 'metrics.json'), summary);
    fs.writeFileSync(path.join(dir, 'report.md'), wf.renderReport(config, result) + '\n');
    const m = result.metrics;
    out(`[walkforward] Wrote ${dir}: ${result.counts.folds} folds, ${result.counts.runs} runs (trials), ` +
        `${m.sample.trades} out-of-sample trades`);
    return 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error) => {
            console.error(`[walkforward] ${error.name || 'Error'}: ${error.message}`);
            process.exit(1);
        }
    );
}

module.exports = {main, parseArgs, windowConfig, makeWindowRunner, preflight, dataStartMs};
