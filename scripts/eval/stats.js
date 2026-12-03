#!/usr/bin/env node
/*
 * The overfitting statistics per family of the trial ledger: deflated Sharpe ratio, probability of backtest
 * overfitting and Hansen's SPA test against random entry, each with its inputs and a pass or fail against the plan's
 * thresholds, or the named reason it cannot be computed. See docs/eval-stats.md.
 *
 *   npm run eval:stats                       # read eval/trials, print per family
 *   npm run eval:stats -- --runs runs        # also read runs/<run id>/baselines.json for the SPA benchmark
 *   npm run eval:stats -- --json             # the full result as JSON
 *
 * Exit code 0 whatever the statistics say; 1 only on an error (a ledger that does not verify, a bad argument).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const trials = require('../../src/backtest/trials');
const stats = require('../../src/backtest/overfitting');

function usage() {
    return 'Usage: npm run eval:stats -- [--dir <trials folder>] [--runs <runs folder>] [--seed <n>] [--json]';
}

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dir') args.dir = argv[++i];
        else if (a === '--runs') args.runs = argv[++i];
        else if (a === '--seed') args.seed = Number(argv[++i]);
        else if (a === '--json') args.json = true;
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unexpected argument: ${a}. ${usage()}`);
    }
    if (args.seed !== undefined && !(Number.isInteger(args.seed) && args.seed >= 0)) {
        throw new Error(`--seed must be a whole number. ${usage()}`);
    }
    for (const k of ['dir', 'runs']) {
        if (k in args && typeof args[k] !== 'string') throw new Error(`--${k} needs a folder. ${usage()}`);
    }
    return args;
}

/**
 * The random-entry weekly benchmark of a ledger row, from `<runs>/<run id>/baselines.json`, or null when the file is
 * missing, unreadable, made from another run (run id or trade-ledger hash differ) or older than the weekly series.
 */
function benchmarkReader(runsDir) {
    return (row) => {
        if (!runsDir || !row.run_id) return null;
        let b;
        try {
            b = JSON.parse(fs.readFileSync(path.join(runsDir, row.run_id, 'baselines.json'), 'utf8'));
        } catch (error) {
            return null;
        }
        if (b.run_id !== row.run_id || b.ledger_sha256 !== row.ledger_sha256) return null;
        const w = b.random_entry && b.random_entry.weekly_mean_r;
        return w && Array.isArray(w.values) ? w : null;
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
        `${t.abandoned}, repeats ${t.repeats}); finished with a weekly Sharpe ratio ${t.with_sharpe}`);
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
        const d = f.dsr;
        out(`  deflated Sharpe ratio: ${fix(d.value)} ${verdict(d)}` + (d.status === 'ok' ?
            `; N ${d.trials}, finished used ${d.finished_trials}, weeks ${d.weeks}, ` +
            `SR0 ${fix(d.expected_max_sharpe, 4)}, V ${fix(d.variance, 6)}, skew ${fix(d.moments.skew)}, ` +
            `kurtosis ${fix(d.moments.kurtosis)}` +
            (d.note ? `, ${d.note}` : '') : ''));
        const p = f.pbo;
        out(`  probability of backtest overfitting: ${fix(p.value)} ${verdict(p)}` + (p.status === 'ok' ?
            `; parameter sets ${p.parameter_sets}, weeks ${p.weeks} (used ${p.weeks_used}, dropped ` +
            `${p.weeks_dropped}), blocks S ${p.blocks} of ${p.block_weeks} weeks, combinations ${p.combinations}` +
            `${p.enumerated ? '' : ` sampled of ${p.combinations_possible}`}, median logit ` +
            `${fix(p.logit_summary.median)}` : ''));
        const s = f.spa;
        out(`  SPA test against random entry: p ${fix(s.value)} ${verdict(s)}` + (s.status === 'ok' ?
            `; models ${s.models_used} of ${s.models}, weeks ${s.weeks}, block length ${s.block_length}, ` +
            `p lower ${fix(s.p_lower)}, consistent ${fix(s.p_consistent)}, upper ${fix(s.p_upper)}, resamples ` +
            `${s.reps}` : ''));
    }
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
    const result = stats.ledgerStatistics(trials.summaryTable(list), trials.countTrials(list),
        {benchmarkFor: benchmarkReader(args.runs), seed: args.seed});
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

module.exports = {run, parseArgs, benchmarkReader};
