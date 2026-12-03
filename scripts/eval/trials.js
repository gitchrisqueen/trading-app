#!/usr/bin/env node
/*
 * Reads the trial ledger (eval/trials/*.jsonl): verifies every chain, counts trials overall and per family,
 * lists the distinct parameter sets, and exports the per-trial table. Exit code 1 when a chain does not verify.
 * See docs/eval-trials.md.
 *
 *   npm run eval:trials                             # verify, counts overall and per family
 *   npm run eval:trials -- --sets                   # also the distinct parameter sets per family
 *   npm run eval:trials -- --table csv              # the per-trial table (csv or json), nothing else
 *   npm run eval:trials -- --against origin/master  # also require the files to extend that ref's copy
 *   npm run eval:trials -- --runs runs              # also require every run folder to name a ledger trial
 */
'use strict';

const trials = require('../../src/backtest/trials');

function usage() {
    return 'Usage: npm run eval:trials -- [--dir <folder>] [--sets] [--table csv|json] [--against <git ref>] ' +
        '[--runs <folder>]';
}

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--dir') args.dir = argv[++i];
        else if (a === '--sets') args.sets = true;
        else if (a === '--table') args.table = argv[++i];
        else if (a === '--against') args.against = argv[++i];
        else if (a === '--runs') args.runs = argv[++i];
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unexpected argument: ${a}. ${usage()}`);
    }
    if (args.table !== undefined && !['csv', 'json'].includes(args.table)) {
        throw new Error(`--table must be csv or json. ${usage()}`);
    }
    return args;
}

// Amended trials (runs made outside the ledger) are in `started` and in `new`; the count is shown when there is one
function line(label, c) {
    const amended = c.amended ? `, amended ${c.amended}` : '';
    return `${label} started ${c.started} (new ${c.new_trials}, repeats ${c.repeats}), finished ${c.finished}, ` +
        `failed ${c.failed}, abandoned ${c.abandoned}${amended}; parameter sets ${c.param_sets}, ` +
        `variants ${c.variants}`;
}

/**
 * @param {string[]} argv
 * @param {function} out  prints one line
 * @param {Object} [options]  {readReference(ref) -> {file: text}} for tests
 * @returns {number} the exit code
 */
function run(argv, out = console.log, options = {}) {
    const args = parseArgs(argv);
    if (args.help) {
        out(usage());
        return 0;
    }
    const view = trials.loadLedgers(args.dir);
    let ok = view.ok;
    const problems = view.errors.slice();
    if (args.against) {
        const reference = (options.readReference || trials.readRefFiles)(args.against);
        const against = trials.checkAgainst(view.texts, reference);
        if (!against.ok) {
            ok = false;
            problems.push(against.error);
        }
    }
    const list = view.ok ? trials.buildTrials(view) : [];
    if (args.table) {
        // Table only: nothing else on stdout, so it can be piped into a file
        if (!ok) throw new Error(`Trial ledger does not verify: ${problems[0]}`);
        const rows = trials.summaryTable(list);
        out(args.table === 'json' ? JSON.stringify(rows, null, 2) : trials.tableToCsv(rows).replace(/\n$/, ''));
        return 0;
    }
    out(`ledger files:        ${view.files.length} (${view.files.map(f => f.writer).join(', ') || 'none'})`);
    out(`records:             ${view.files.reduce((n, f) => n + f.count, 0)}`);
    out(`chains verify:       ${ok ? 'yes' : `NO (${problems.join('; ')})`}`);
    if (args.against) out(`compared against:    ${args.against}`);
    if (view.ok) {
        // A record with a local path cannot be committed to a public repo (docs/eval-trials.md, "Local paths")
        const withPaths = trials.findLocalPathRecords(view);
        if (withPaths.length) {
            ok = false;
            out(`local paths:         ${withPaths.length} record(s) hold a local absolute path and cannot be ` +
                'committed (docs/eval-trials.md, "Local paths")');
            for (const r of withPaths) {
                out(`  PROBLEM ${r.writer}.jsonl line ${r.seq}: ${r.fields.slice(0, 3).map(f => f.field).join(', ')}`);
            }
        }
        const counts = trials.countTrials(list);
        out(line('trials:             ', counts.overall));
        for (const family of Object.keys(counts.families)) {
            out(line(`family ${family}:`.padEnd(20) + ' ', counts.families[family]));
        }
        if (args.sets) {
            const sets = trials.parameterSets(list);
            for (const family of Object.keys(sets)) {
                out(`parameter sets of ${family}:`);
                for (const s of sets[family]) {
                    const amended = s.amended ? `, amended ${s.amended}` : '';
                    out(`  ${s.param_hash.slice(0, 12)}  trials ${s.trials} (finished ${s.finished}, ` +
                        `failed ${s.failed}, abandoned ${s.abandoned}${amended})  ` +
                        `${JSON.stringify(s.distinguishing)}`);
                }
            }
        }
    }
    if (args.runs) {
        const audit = trials.auditRuns(args.runs, view);
        out(`run folders checked: ${audit.checked}`);
        for (const p of audit.problems) out(`  PROBLEM ${p}`);
        if (audit.problems.length) ok = false;
    }
    return ok ? 0 : 1;
}

if (require.main === module) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = {run, parseArgs};
