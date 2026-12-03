#!/usr/bin/env node
/*
 * Adds runs that happened outside the trial ledger as `amend` records (docs/eval-trials.md, "Amending the ledger").
 * The entries come from a JSON file, an array with one object per run (the fields are in docs/eval-trials.md). The
 * records are written to `eval/trials/<writer>.jsonl` together or not at all, and never change an existing line.
 *
 *   npm run eval:amend -- --file eval/amendments/<name>.json --writer <name> [--dir <folder>]
 */
'use strict';

const fs = require('fs');
const trials = require('../../src/backtest/trials');

function usage() {
    return 'Usage: npm run eval:amend -- --file <entries.json> --writer <name> [--dir <folder>]';
}

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--file') args.file = argv[++i];
        else if (a === '--writer') args.writer = argv[++i];
        else if (a === '--dir') args.dir = argv[++i];
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unexpected argument: ${a}. ${usage()}`);
    }
    return args;
}

/**
 * @param {string[]} argv
 * @param {function} out  prints one line
 * @param {Object} [options]  {time, reference} for tests; the command reads the clock and HEAD itself
 * @returns {number} the exit code
 */
function run(argv, out = console.log, options = {}) {
    const args = parseArgs(argv);
    if (args.help) {
        out(usage());
        return 0;
    }
    if (!args.file || !args.writer) throw new Error(usage());
    let entries;
    try {
        entries = JSON.parse(fs.readFileSync(args.file, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read the amend entries from ${args.file}: ${error.message}`);
    }
    let reference = options.reference;
    if (reference === undefined) {
        // The real ledger is held to the committed copy, as a backtest run is; a folder given by --dir is not
        try {
            reference = args.dir ? null : trials.readRefFiles('HEAD');
        } catch (error) {
            reference = null;
            out('warning: could not read the committed ledger from git HEAD, so lines cut off the end of a file ' +
                'are not checked. Run `npm run eval:trials -- --against origin/master` before you push');
        }
    }
    const result = trials.amendTrials(entries, {trialsDir: args.dir, writer: args.writer,
        time: options.time === undefined ? new Date() : options.time, reference});
    for (const r of result.records) {
        out(`amended trial ${r.trial_id} (${result.writer}${trials.FILE_EXT} line ${r.seq}, family ${r.family}, ` +
            `source ${r.source})`);
    }
    out(`${result.records.length} amended trial(s) added. Check the counts with: npm run eval:trials`);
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

module.exports = {run, parseArgs};
