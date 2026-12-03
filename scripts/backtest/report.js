#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Write tradelog.csv, metrics.json and report.md into a finished run folder. See docs/backtest-metrics.md.
 *
 *   npm run backtest:report -- <run folder> [--seed 1] [--reps 10000]
 *
 * Backtest reporting only: no order is placed and nothing talks to an exchange.
 */
'use strict';

const {generateReport} = require('../../src/backtest/report');

function usage() {
    return 'Usage: npm run backtest:report -- <run folder> [--seed <int>] [--reps <int>]';
}

function parseArgs(argv) {
    const args = {};
    const integer = (name, value, min) => {
        const n = Number(value);
        if (!Number.isInteger(n) || n < min) {
            throw new Error(`${name} must be an integer of at least ${min}. ${usage()}`);
        }
        return n;
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--seed') args.seed = integer('--seed', argv[++i], 0);
        else if (a === '--reps') args.reps = integer('--reps', argv[++i], 100);
        else if (a === '--help' || a === '-h') args.help = true;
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
    const {summary} = generateReport(args.runDir, {seed: args.seed, bootstrapReps: args.reps});
    log(summary);
    log(`[report] Wrote tradelog.csv, metrics.json and report.md in ${args.runDir}`);
    return 0;
}

if (require.main === module) {
    try {
        process.exit(main(process.argv.slice(2)));
    } catch (error) {
        console.error(`[report] ${error.name || 'Error'}: ${error.message}`);
        process.exit(1);
    }
}

module.exports = {main, parseArgs};
