#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Write baselines.json into a finished run folder and add a baselines section to its report.md. See
 * docs/backtest-baselines.md.
 *
 *   npm run backtest:baselines -- <run folder> [--seeds 1000] [--seed 1] [--risk-fraction 0.01]
 *
 * A run with R trades gets the random-entry baseline and buy-and-hold. A run with none (a trend benchmark, which has
 * no stop and so no R) gets holding on the risk-based metrics, and the output says that random entry does not apply.
 * The ledger is read in pieces, so a multi-year run is read too.
 *
 * Refuses a run folder whose manifest hashes do not verify. Backtest analysis only: no order is placed and nothing
 * talks to an exchange.
 */
'use strict';

const {computeBaselines, writeBaselines, summarise} = require('../../src/backtest/baselines');

function usage() {
    return 'Usage: npm run backtest:baselines -- <run folder> [--seeds <int>] [--seed <int>] ' +
        '[--risk-fraction <above 0, at most 0.02>]';
}

function parseArgs(argv) {
    const args = {};
    const integer = (name, value, min) => {
        const n = Number(value);
        if (value === undefined || !Number.isInteger(n) || n < min) {
            throw new Error(`${name} must be an integer of at least ${min}. ${usage()}`);
        }
        return n;
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--seeds') args.seeds = integer('--seeds', argv[++i], 1);
        else if (a === '--seed') args.seed = integer('--seed', argv[++i], 0);
        else if (a === '--risk-fraction') {
            const f = Number(argv[++i]);
            if (!(f > 0 && f <= 0.02)) {
                throw new Error(`--risk-fraction must be above 0 and at most 0.02 (the engine's cap). ${usage()}`);
            }
            args.riskFraction = f;
        } else if (a === '--help' || a === '-h') args.help = true;
        else if (a.startsWith('--')) throw new Error(`Unknown argument ${a}. ${usage()}`);
        else if (args.runDir === undefined) args.runDir = a;
        else throw new Error(`Only one run folder is accepted. ${usage()}`);
    }
    return args;
}

function main(argv, log = console.log) {
    const args = parseArgs(argv);
    if (args.help) {
        log(usage());
        return 0;
    }
    if (!args.runDir) {
        throw new Error(usage());
    }
    const baselines = computeBaselines(args.runDir, {seeds: args.seeds, seed: args.seed,
        riskFraction: args.riskFraction});
    writeBaselines(args.runDir, baselines);
    log(summarise(baselines));
    log(`[baselines] Wrote baselines.json and the baselines section of report.md in ${args.runDir}`);
    return 0;
}

if (require.main === module) {
    try {
        process.exit(main(process.argv.slice(2)));
    } catch (error) {
        console.error(`[baselines] ${error.name || 'Error'}: ${error.message}`);
        process.exit(1);
    }
}

module.exports = {main, parseArgs};
