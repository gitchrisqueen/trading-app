#!/usr/bin/env node
/*
 * The overfitting statistics per family of the trial ledger: deflated Sharpe ratio, probability of backtest
 * overfitting and Hansen's SPA test against random entry, each with its inputs and a pass or fail against the plan's
 * thresholds, or the named reason it cannot be computed. See docs/eval-stats.md.
 *
 *   npm run eval:stats                       # read eval/trials, print per family
 *   npm run eval:stats -- --runs runs        # also read runs/<run id>/baselines.json for the SPA benchmark
 *   npm run eval:stats -- --walkforward walkforward   # fold tables for PBO and test baselines for SPA
 *   npm run eval:stats -- --json             # the full result as JSON
 *
 * Exit code 0 whatever the statistics say; 1 only on an error (a ledger that does not verify, a bad argument).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const trials = require('../../src/backtest/trials');
const stats = require('../../src/backtest/overfitting');
const {buildFolds, configHash} = require('../../src/backtest/walkforward');
const {parsePurpose} = require('../../src/backtest/walkforward-trials');
const {compoundJudgedDaily} = require('../../src/backtest/weekly-equity');

function usage() {
    return 'Usage: npm run eval:stats -- [--dir <trials folder>] [--runs <runs folder>] ' +
        '[--walkforward <walk-forward output folder>] [--seed <n>] [--json]';
}

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dir') args.dir = argv[++i];
        else if (a === '--runs') args.runs = argv[++i];
        else if (a === '--walkforward') args.walkforward = argv[++i];
        else if (a === '--seed') args.seed = Number(argv[++i]);
        else if (a === '--json') args.json = true;
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unexpected argument: ${a}. ${usage()}`);
    }
    if (args.seed !== undefined && !(Number.isInteger(args.seed) && args.seed >= 0)) {
        throw new Error(`--seed must be a whole number. ${usage()}`);
    }
    for (const k of ['dir', 'runs', 'walkforward']) {
        if (k in args && typeof args[k] !== 'string') throw new Error(`--${k} needs a folder. ${usage()}`);
    }
    return args;
}

/**
 * A run id or walk-forward id read from the ledger names one folder: letters, digits, ".", "_" and "-", not starting
 * with "." (so never "." or ".."), and no separator. Ledger text is input, not trust (docs/eval-stats.md).
 */
function safeName(name) {
    return typeof name === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(name);
}

/** True when `file` lies inside the folder `dir` (a second check after safeName, in case the rule changes). */
function inside(dir, file) {
    const rel = path.relative(path.resolve(dir), path.resolve(file));
    return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readRunJson(row, runsDir, walkforwardDir, name) {
    if (!safeName(row.run_id)) return null;
    let dir = runsDir;
    if (row.walk_forward) {
        if (!walkforwardDir || !safeName(row.walk_forward.id)) return null;
        dir = path.join(walkforwardDir, row.walk_forward.id, 'runs');
    }
    if (!dir) return null;
    const file = path.resolve(dir, row.run_id, name);
    if (!inside(dir, file)) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        return null;
    }
}

/** The random-entry weekly benchmark, bound to the run and its trade-ledger hash. */
function benchmarkReader(runsDir, walkforwardDir) {
    return (row) => {
        const b = readRunJson(row, runsDir, walkforwardDir, 'baselines.json');
        if (!b || b.run_id !== row.run_id || b.ledger_sha256 !== row.ledger_sha256) return null;
        const w = b.random_entry && b.random_entry.weekly_mean_r;
        return w && Array.isArray(w.values) ? w : null;
    };
}

/** Carry's judged return file can arrive after its immutable finished record. */
function withJudgedCarry(row, runsDir, walkforwardDir) {
    if (row.status !== 'finished' || row.strategy !== 'carry' || row.weekly_equity_return) return row;
    const carry = {...row, walk_forward: parsePurpose(row.purpose)};
    const doc = readRunJson(carry, runsDir, walkforwardDir, 'judged-daily.json');
    return {...row, weekly_equity_return: compoundJudgedDaily(doc, row)};
}

/** Rebuild the planned fold table from the normalized config saved before the first training trial. */
function trainingFoldReader(walkforwardDir) {
    return (walkForward) => {
        if (!walkforwardDir || !safeName(walkForward.id)) return null;
        const file = path.resolve(walkforwardDir, walkForward.id, 'config.json');
        try {
            const config = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!config || config.family !== walkForward.family ||
                !configHash(config).startsWith(walkForward.config12) ||
                !Array.isArray(config.candidates) || config.candidates.length !== walkForward.candidates ||
                !Number.isSafeInteger(config.trainMonths) || config.trainMonths < 1 ||
                !Number.isSafeInteger(config.testMonths) || config.testMonths < 1 ||
                !Number.isSafeInteger(config.edge_offset_minutes) ||
                !Number.isFinite(Date.parse(config.from)) || !Number.isFinite(Date.parse(config.to))) return null;
            const folds = buildFolds(config);
            return folds.length === walkForward.folds ? folds : null;
        } catch (error) {
            return null;
        }
    };
}

const fix = (x, d = 3) => (typeof x === 'number' && Number.isFinite(x) ? x.toFixed(d) : 'n/a');

function verdict(r) {
    if (r.status !== 'ok') return `CANNOT COMPUTE (${r.reason}: ${r.detail})`;
    return r.passes ? 'pass' : 'FAIL';
}

function render(result, out) {
    const t = result.trials;
    const th = result.thresholds;
    out(`trials: N = ${t.n} (started ${t.started}, finished ${t.finished}, failed ${t.failed}, abandoned ` +
        `${t.abandoned}, amended ${t.amended}, repeats ${t.repeats}); finished with a weekly Sharpe ratio ` +
        `${t.with_sharpe}; walk-forwards ${t.walk_forwards}`);
    out('dispersion V: sample variance of weekly Sharpe ratios by basis');
    for (const [basis, v] of Object.entries(result.dispersion)) {
        out(`  ${basis}: ${v.used === 'one_per_set' ? 'one trial per parameter set' : 'every window'} (the larger): ` +
            `${fix(v.variance, 6)} over ${v.trials} trial(s)`);
    }
    const e = result.effective_trials;
    out(`effective trials (reported, not used): ${e.value === null ? `n/a (${e.reason})` :
        `${fix(e.value, 1)} from mean correlation ${fix(e.mean_correlation)} over ${e.pairs} pair(s)`}`);
    out(`thresholds: DSR >= ${th.dsr_min}, PBO <= ${th.pbo_max}, SPA p <= ${th.spa_p_max}`);
    for (const [family, f] of Object.entries(result.families)) {
        out(`family ${family}:`);
        if (f.candidate) {
            out(`  candidate ${f.candidate.trial_id} (run ${f.candidate.run_id}): weekly Sharpe ` +
                `${fix(f.candidate.weekly_sharpe, 4)} over ${f.candidate.weeks} weeks`);
        }
        renderStatistics(f, out, '  ');
        for (const w of f.walk_forwards) {
            out(`  walk-forward ${w.id} config ${w.config12}: ${w.status}; ${w.folds} folds x ${w.candidates} ` +
                `candidates; training trials ${w.train.seen} of ${w.train.expected} (finished ${w.train.finished}, ` +
                `failed ${w.train.failed}, abandoned ${w.train.abandoned}); test trials ${w.test.seen} of at most ` +
                `${w.test.expected_at_most} (finished ${w.test.finished}, failed ${w.test.failed}, abandoned ` +
                `${w.test.abandoned}); flat folds ${w.flat_folds.length ? w.flat_folds.join(', ') : 'none'}` +
                (w.duplicates.length ? `; windows run more than once ${w.duplicates.length}` : ''));
            if (w.candidate) {
                out(`    stitched out-of-sample series: weekly Sharpe ${fix(w.candidate.weekly_sharpe, 4)} over ` +
                    `${w.candidate.weeks} weeks from ${w.series.week_start}`);
            }
            renderStatistics(w, out, '    ');
        }
    }
}

function renderStatistics(f, out, indent) {
    const d = f.dsr;
    out(`${indent}deflated Sharpe ratio: ${fix(d.value)} ${verdict(d)}` + (d.status === 'ok' ?
        `; N ${d.trials}, finished used ${d.finished_trials}, weeks ${d.weeks}, ` +
        `SR0 ${fix(d.expected_max_sharpe, 4)}, V ${fix(d.variance, 6)}, skew ${fix(d.moments.skew)}, ` +
        `kurtosis ${fix(d.moments.kurtosis)}` +
        (d.note ? `, ${d.note}` : '') : ''));
    const p = f.pbo;
    const pboVerdict = p.status === 'not_applicable' ? `not applicable (${p.detail || 'one parameter set'})` :
        `${fix(p.value)} ${verdict(p)}`;
    out(`${indent}probability of backtest overfitting: ${pboVerdict}` + (p.status === 'ok' ?
        `; parameter sets ${p.parameter_sets}, weeks ${p.weeks} (used ${p.weeks_used}, dropped ` +
        `${p.weeks_dropped}), blocks S ${p.blocks} of ${p.block_weeks} weeks, combinations ${p.combinations}` +
        `${p.enumerated ? '' : ` sampled of ${p.combinations_possible}`}, median logit ` +
        `${fix(p.logit_summary.median)}` : '') +
        (p.training_folds ? `; training folds ${p.training_folds.join(', ')}` : ''));
    const s = f.spa;
    const benchmark = s.benchmark === 'zero' ? 'zero' : 'random entry';
    out(`${indent}SPA test against ${benchmark}: p ${fix(s.value)} ${verdict(s)}` + (s.status === 'ok' ?
        `; models ${s.models_used} of ${s.models}, weeks ${s.weeks}, block length ${s.block_length}, ` +
        `p lower ${fix(s.p_lower)}, consistent ${fix(s.p_consistent)}, upper ${fix(s.p_upper)}, resamples ` +
        `${s.reps}` : ''));
}

/**
 * @param {string[]} argv
 * @param {function} out  prints one line
 * @returns {number} the exit code
 */
function run(argv, out = console.log) {
    const args = parseArgs(argv);
    if (args.help) {
        out(usage());
        return 0;
    }
    const view = trials.loadLedgers(args.dir);
    if (!view.ok) throw new Error(`Trial ledger does not verify: ${view.errors[0]}`);
    const list = trials.buildTrials(view);
    const rows = trials.summaryTable(list).map(row => withJudgedCarry(row, args.runs, args.walkforward));
    const result = stats.ledgerStatistics(rows, trials.countTrials(list),
        {benchmarkFor: benchmarkReader(args.runs, args.walkforward),
            trainingFoldsFor: trainingFoldReader(args.walkforward), seed: args.seed});
    if (args.json) out(JSON.stringify(result, null, 2));
    else render(result, out);
    return 0;
}

if (require.main === module) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = {run, parseArgs, benchmarkReader, safeName, inside};
