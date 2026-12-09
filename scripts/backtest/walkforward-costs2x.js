#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Re-run the selected parameter set of every fold of a finished walk-forward on that fold's test window at doubled
 * fees and slippage, and write the doubled-cost output file. See docs/backtest-walkforward.md, "The doubled-cost
 * run", and the go/no-go pre-registration (section 4A).
 *
 *   node scripts/backtest/walkforward-costs2x.js <walk-forward folder> --id <name> --writer <name>
 *       [--config <12 hex>] [--quiet] [--allow-dirty] [--records-dir <records-dir>]
 *
 * For the futures test (an `fsd-` writer, or a walk-forward folder of an `fsd-` family) the folder, the ledger and the
 * output are in the private records store (`--records-dir`, or FUTURES_RECORDS_DIR; issue #572).
 *
 * Reads the finished walk-forward folder, the trial ledger and each test run's manifest. Writes to
 * `<walk-forward folder>/costs2x/<id>/`: one ledger trial of family `<walk-forward family>-costs2x` per traded fold
 * under `runs/`, then `costs2x.json` after all folds finish. `progress.json` tracks each run.
 * Fees (maker, taker) and slippage are doubled; funding is not (it comes from the funding history series, which the
 * run config cannot scale). The parameter set of each fold is the one its test run used: there is no training run
 * and no new selection. A flat fold has no test run and stays flat. A walk-forward whose every fold was flat gets a
 * `costs2x.json` with every fold flat and `all_flat: true`, and no run. At most one run per fold. A run that fails
 * stops the command with no `costs2x.json`. No seed, threshold or cost option exists: the multiplier is the profit
 * score's (2). Backtest only: no order is placed and nothing talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const run = require('./run');
const trials = require('../../src/backtest/trials');
const wft = require('../../src/backtest/walkforward-trials');
const costs2x = require('../../src/backtest/costs2x');
const {readWalkForwardFolder, COSTS2X_FOLDER} = require('../../src/backtest/riskbar-read');
const {hashJson} = require('../../src/backtest/runner');
const records = require('../../src/backtest/recordsstore');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

function usage() {
    return 'Usage: node scripts/backtest/walkforward-costs2x.js <walk-forward folder> --id <name> --writer <name> ' +
        '[--config <12 hex>] [--quiet] [--allow-dirty] [--records-dir <records-dir>]\nWrites to ' +
        '<walk-forward folder>/costs2x/<id>/';
}

function parseArgs(argv) {
    const args = {quiet: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--id') args.id = argv[++i];
        else if (a === '--writer') args.writer = argv[++i];
        else if (a === '--config') args.config12 = argv[++i];
        else if (a === '--quiet') args.quiet = true;
        else if (a === '--allow-dirty') args.allowDirty = true;
        else if (a === '--records-dir') args.recordsDir = argv[++i];
        else if (a === '--help' || a === '-h') args.help = true;
        else if (a.startsWith('--')) throw new Error(`Unknown argument ${a}. ${usage()}`);
        else if (args.walkForward === undefined) args.walkForward = a;
        else throw new Error(`Only one walk-forward folder is accepted. ${usage()}`);
    }
    return args;
}

function writeJson(file, value) {
    fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

/** A walk-forward folder's config.json, or null when it cannot be read. */
function folderConfig(folder) {
    try {
        return JSON.parse(fs.readFileSync(path.join(folder, 'config.json'), 'utf8'));
    } catch (error) {
        return null;
    }
}

/** The complete walk-forward of the ledger that the folder is, and its test windows. */
function findWalkForward(trialsDir, folder, config12) {
    const id = path.basename(path.resolve(folder));
    if (!NAME_RE.test(id)) throw new Error(`Walk-forward id ${JSON.stringify(id)} is not a folder name`);
    const view = trials.loadLedgers(trialsDir);
    if (!view.ok) throw new Error(`The trial ledger does not verify: ${view.error}`);
    const rows = trials.summaryTable(trials.buildTrials(view));
    const found = wft.groupWalkForwards(rows)
        .filter(w => w.id === id && (!config12 || w.config12 === config12));
    if (found.length !== 1) {
        throw new Error(found.length ? `${found.length} walk-forwards in the ledger have the id ${id}: pass ` +
            '--config <12 hex of its config hash>' : `Walk-forward ${id} is not in the ledger`);
    }
    const wf = found[0];
    if (wf.status !== 'complete') {
        throw new Error(`Walk-forward ${id} is ${wf.status}: only a complete walk-forward is re-run at doubled costs`);
    }
    const tw = wft.testWindows(wf);
    if (tw.status !== 'ok') throw new Error(`The test windows of walk-forward ${id} cannot be read (${tw.reason})`);
    return {wf, windows: tw.windows, rows};
}

/** The test run of a fold as the ledger and its folder record it: its config is the selected parameter set's. */
function readTestRun(folder, test) {
    if (!NAME_RE.test(test.run_id)) throw new Error(`Test run id ${JSON.stringify(test.run_id)} is not a folder name`);
    const file = path.join(folder, 'runs', test.run_id, 'manifest.json');
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read the manifest of test run ${test.run_id} (${error.message})`);
    }
    if (manifest.run_id !== test.run_id || manifest.config_sha256 !== test.config_hash || !manifest.config ||
        hashJson(manifest.config) !== manifest.config_sha256) {
        throw new Error(`The manifest of test run ${test.run_id} is not the ledger's record of the trial ` +
            '(run id, config or config hash differ)');
    }
    return manifest;
}

/** `overrides` (tests only) replaces the trial settings, the run function, the check function and the output. */
async function main(argv, overrides = {}) {
    const args = parseArgs(argv);
    const out = overrides.print || ((m) => console.log(m));
    if (args.help) {
        out(usage());
        return 0;
    }
    if (!args.walkForward || !args.id || !args.writer) throw new Error(usage());
    if (!NAME_RE.test(args.id)) {
        throw new Error('--id may hold only letters, digits, ".", "_" and "-", and may not start with "."');
    }
    if (args.config12 !== undefined && !/^[0-9a-f]{12}$/.test(String(args.config12))) {
        throw new Error(`--config takes the first 12 hex digits of the config hash. ${usage()}`);
    }
    // The store of the futures test's records (issue #572): named by --records-dir, or by the variable for a private
    // writer or a folder whose config names a private family. The ledger's family decides once it is read
    const repoRoot = overrides.repoRoot || REPO_ROOT;
    const folder = folderConfig(args.walkForward);
    const hinted = args.recordsDir !== undefined || records.isPrivateName(args.writer) ||
        records.isPrivateName(folder && folder.family) || records.isFuturesConfig(folder);
    const store = records.storeForRun({isPrivate: hinted, recordsDir: args.recordsDir,
        env: overrides.env || process.env, repoRoot});
    if (store) records.assertInStore(store.root, args.walkForward, 'The walk-forward folder');
    const trialSettings = Object.assign({writer: args.writer, allowDirty: args.allowDirty},
        store ? {trialsDir: store.paths.trialsDir} : {}, overrides.trial);
    const {wf, windows, rows} = findWalkForward(trialSettings.trialsDir, args.walkForward, args.config12);
    const isPrivate = records.isPrivateName(wf.family) || records.isPrivateName(args.writer) ||
        records.isFuturesConfig(folder);
    // A private walk-forward with no store, or a store named for one that is not private: refused before any write
    if (Boolean(store) !== isPrivate) records.storeForRun({isPrivate, recordsDir: args.recordsDir, env: {}, repoRoot});
    const family = costs2x.costs2xFamily(wf.family);
    // At most one finished doubled-cost run per fold: a second finished run would be a second look at the same fold.
    // A failed or abandoned one does not count, so the re-run the pre-registration allows (`-a2`) is not blocked.
    const done = rows.filter((r) => {
        const p = r.family === family && r.status === 'finished' ? costs2x.parseCosts2xPurpose(r.purpose) : null;
        return p !== null && p.id === wf.id && p.config12 === wf.config12;
    });
    // The one re-run the pre-registration allows takes the id `...-a2` (its issue #71 comment is the gate)
    if (done.length && !/-a2$/.test(args.id)) {
        throw new Error(`Walk-forward ${wf.id} already has ${done.length} finished doubled-cost trial(s) in the ` +
            `ledger (${done.map(r => r.run_id).join(', ')}): at most one run per fold, so it is not run again ` +
            'except as the one permitted re-run, whose --id ends in -a2');
    }
    const root = path.join(args.walkForward, COSTS2X_FOLDER);
    const dir = path.join(root, args.id);
    const runsDir = path.join(dir, 'runs');

    // Every check that can be made before a trial is written, for every fold: a bad later fold must not leave the
    // earlier ones run and the rest missing
    const plan = windows.map((w) => {
        if (w.trial === null) return {window: w, flat: true};
        const base = readTestRun(args.walkForward, w.trial);
        const doubled = costs2x.doubledConfig(base.config);
        const check = costs2x.doubledCostsCheck(base.config, doubled.config);
        if (!check.ok) throw new Error(`Fold ${w.fold}: the doubled config is not the test config at doubled costs ` +
            `(${check.detail})`);
        const runId = `${w.trial.run_id}-costs2x`;
        const trial = Object.assign({}, trialSettings, {family, purpose: costs2x.costs2xPurpose({id: wf.id,
            config12: wf.config12, folds: wf.folds, fold: w.fold, candidate: w.trial.walk_forward.candidate})});
        (overrides.checkRun || run.checkRun)(doubled.config, {out: runsDir, runId, trial, evalDir: overrides.evalDir,
            allowFutures: true});
        return {window: w, flat: false, doubled, runId, trial};
    });
    out(`Doubled-cost re-run of walk-forward ${wf.id} (config ${wf.config12}): ` +
        `${plan.filter(p => !p.flat).length} of ${wf.folds} folds traded, ${plan.filter(p => p.flat).length} flat`);
    // Every fold flat: no run is made, and the file records every fold flat (a flat fold stays flat, never skipped)
    const first = plan.find(p => !p.flat);
    const source = readWalkForwardFolder(args.walkForward);
    const testFolds = windows.map(w => ({
        fold: w.fold,
        test_from: new Date(w.from_ms).toISOString(),
        test_to: new Date(w.to_ms).toISOString(),
        flat: w.trial === null,
        selected: w.trial?.walk_forward.candidate ?? null,
        source_run_id: w.trial?.run_id ?? null,
    }));
    const savedFolds = source.folds.map(f => ({fold: f.fold, test_from: f.test_from, test_to: f.test_to,
        flat: f.flat, selected: f.selected, source_run_id: f.flat ? null : f.test.run_id}));
    if (!costs2x.sameJson(testFolds, savedFolds)) {
        throw new Error(`Walk-forward ${wf.id}: folds.json does not match the ledger's test windows and selections`);
    }
    const c = first ? first.doubled.costs : null;
    if (!c) {
        out('Every fold was flat: no test run, so no doubled-cost run; the file records every fold flat with zero ' +
            'trades and zero return (go/no-go section 4: a flat fold stays flat).');
    } else {
        out(c.feePerSideUsd === undefined ?
            `Fees and slippage doubled: maker ${c.makerFee}, taker ${c.takerFee}, ${c.slippageTicks} ticks. Funding ` +
            'is not doubled.' :
            `Fee and slippage doubled: ${c.feePerSideUsd} USD per contract per side, ${c.slippageTicks} ticks. A ` +
            'futures run has no funding.');
    }

    fs.mkdirSync(root, {recursive: true});
    try {
        fs.mkdirSync(dir);
    } catch (error) {
        if (error.code === 'EEXIST') throw new Error(`Output folder ${dir} already exists; pick another --id`);
        throw error;
    }
    fs.mkdirSync(runsDir);
    const log = args.quiet ? () => {} : (m) => out(`[costs2x] ${m}`);
    const progress = [];
    const writeProgress = (status) => writeJson(path.join(dir, 'progress.json'), {id: args.id, status,
        windows: progress});
    writeProgress('running');
    const runFromConfig = overrides.runFromConfig || run.runFromConfig;
    const folds = [];
    for (const p of plan) {
        const w = p.window;
        const f = testFolds[w.fold - 1];
        const base = {fold: f.fold, testFrom: f.test_from, testTo: f.test_to, selected: f.selected,
            sourceRunId: f.source_run_id};
        if (p.flat) {
            log(`fold ${w.fold}/${wf.folds} flat: no test run, no doubled-cost run`);
            folds.push(costs2x.foldEntry({...base, doubled: null}));
            continue;
        }
        log(`fold ${w.fold}/${wf.folds} doubled costs with ${w.trial.walk_forward.candidate} (test run ` +
            `${w.trial.run_id})`);
        try {
            const result = await runFromConfig(p.doubled.config, {out: runsDir, runId: p.runId, log: () => {},
                trial: p.trial, evalDir: overrides.evalDir});
            const manifest = JSON.parse(fs.readFileSync(path.join(result.dir, 'manifest.json'), 'utf8'));
            progress.push({status: 'done', fold: w.fold, run_id: p.runId, trial_id: manifest.trial.trial_id});
            writeProgress('running');
            folds.push(costs2x.foldEntry({...base, doubled: {run_id: p.runId, trial_id: manifest.trial.trial_id,
                ledger_sha256: manifest.ledger_sha256}}));
        } catch (error) {
            progress.push({status: 'failed', fold: w.fold, run_id: p.runId,
                error: `${error.name || 'Error'}: ${error.message}`});
            writeProgress('failed');
            error.message = `fold ${w.fold} doubled-cost run ${p.runId}: ${error.message}`;
            throw error;
        }
    }
    writeProgress('done');
    const file = path.join(dir, costs2x.FILE_NAME);
    const pending = `${file}.tmp`;
    writeJson(pending, costs2x.buildFile({id: args.id, writer: args.writer, walkForward: source, costs: c, folds}));
    fs.renameSync(pending, file);
    out(`[costs2x] Wrote ${dir}: ${progress.length} doubled-cost runs (trials of family ${family})` +
        `${c ? '' : ', every fold flat'}; next: npm run eval:stitched-score`);
    return 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error) => {
            console.error(`[costs2x] ${error.name || 'Error'}: ${error.message}`);
            process.exit(1);
        }
    );
}

module.exports = {main, parseArgs, usage};
