#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Write the deterministic synthetic CME futures set of src/backtest/syntheticfutures.js (issue #570). Synthetic only;
 * the output is for timing runs and is never committed. See docs/futures-run.md, "Timing the score and the holdout
 * on a synthetic set".
 *
 *   node scripts/backtest/synthetic-futures.js <out dir> --root <ES|NQ|GC[,...]> [--from YYYY-MM-DD] [--to YYYY-MM-DD]
 *       [--seed <int>] [--vol-multiplier <number>]
 *
 * `--root ES,NQ,GC` writes the three roots into one dataset, as the pre-registered `data/cme` holds them.
 * `--from` and `--to` (exclusive, both UTC) default to the pre-registered layout, 2018-12-01 to 2026-12-07. The same
 * arguments always write the same bytes. The output folder must not exist or be empty. A full set holds about
 * 31 million bar rows for the three roots and needs `NODE_OPTIONS=--max-old-space-size=12000` (about 14 GB of free
 * memory); one root needs less.
 */
'use strict';

const synthetic = require('../../src/backtest/syntheticfutures');

function usage() {
    return 'Usage: node scripts/backtest/synthetic-futures.js <out dir> --root <ES|NQ|GC[,...]> [--from YYYY-MM-DD] ' +
        '[--to YYYY-MM-DD] [--seed <int>] [--vol-multiplier <number>]';
}

function day(value, flag) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) throw new Error(`${flag} needs a date as YYYY-MM-DD. ${usage()}`);
    return Date.parse(`${value}T00:00:00Z`);
}

function parseArgs(argv) {
    const options = {};
    let outDir;
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            if (argv[i + 1] === undefined) throw new Error(`${a} needs a value. ${usage()}`);
            return argv[++i];
        };
        if (a === '--root') options.roots = value().split(',');
        else if (a === '--from') options.start = day(value(), a);
        else if (a === '--to') options.end = day(value(), a);
        else if (a === '--seed') options.seed = Number(value());
        else if (a === '--vol-multiplier') options.volMultiplier = Number(value());
        else if (a === '--help' || a === '-h') return {help: true};
        else if (a.startsWith('--')) throw new Error(`Unknown argument ${a}. ${usage()}`);
        else if (outDir === undefined) outDir = a;
        else throw new Error(`Only one output folder is accepted. ${usage()}`);
    }
    if (outDir === undefined) throw new Error(usage());
    if (options.seed !== undefined && !Number.isInteger(options.seed)) throw new Error(`--seed must be an integer`);
    if (options.volMultiplier !== undefined && !(options.volMultiplier > 0 && Number.isFinite(options.volMultiplier))) {
        throw new Error('--vol-multiplier must be above 0 and finite');
    }
    return {outDir, options};
}

function main(argv, print = (m) => process.stdout.write(`${m}\n`)) {
    let parsed;
    try {
        parsed = parseArgs(argv);
    } catch (error) {
        print(error.message);
        return 1;
    }
    if (parsed.help) {
        print(usage());
        return 0;
    }
    try {
        const r = synthetic.writeSyntheticSet(parsed.outDir, parsed.options);
        print(`[synthetic-futures] wrote ${r.root}: ${r.contracts} contracts, ${r.barRows} bar rows, ` +
            `${r.sessionMinutes} session minutes to ${r.outDir}`);
        return 0;
    } catch (error) {
        print(`[synthetic-futures] ${error.message}`);
        return 1;
    }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {main, parseArgs};
