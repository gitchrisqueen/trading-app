#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Score a finished backtest run and write score.json into its folder. See docs/eval-profit.md.
 *
 *   npm run eval:score -- <run folder> --oos FROM..TO [--oos FROM..TO ...] [--costs2x <run folder>]
 *
 * Exit code 0: eligible. 1: verified, but a floor failed (ineligible). 2: an input is missing or does not verify,
 * or the run folder cannot be read (the score is still written, marked ineligible, when it can be computed).
 * Backtest analysis only: no order is placed and nothing talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const score = require('../../src/backtest/score');

function usage() {
    return 'Usage: npm run eval:score -- <run folder> --oos FROM..TO [--oos FROM..TO ...] ' +
        '[--costs2x <run folder>]';
}

function parseArgs(argv) {
    const args = {outOfSample: []};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--costs2x') {
            args.costs2xDir = argv[++i];
            if (!args.costs2xDir) throw new Error(`--costs2x needs a run folder. ${usage()}`);
        } else if (a === '--oos') {
            if (argv[i + 1] === undefined) throw new Error(`--oos needs FROM..TO. ${usage()}`);
            args.outOfSample.push(score.parsePeriod(argv[++i]));
        } else if (a === '--help' || a === '-h') args.help = true;
        else if (a.startsWith('--')) throw new Error(`Unknown argument ${a}. ${usage()}`);
        else if (args.runDir === undefined) args.runDir = a;
        else throw new Error(`Only one run folder is accepted. ${usage()}`);
    }
    return args;
}

/** The run folder as parseArgs would take it: the first argument that is neither a flag nor a flag's value. */
function runFolderOf(argv) {
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--oos' || argv[i] === '--costs2x') {
            i++;
        } else if (!argv[i].startsWith('-')) {
            return argv[i];
        }
    }
    return undefined;
}

/** `overrides` (tests only) replaces the ledger, holdout and bar sources; the command has no flag for them. */
function main(argv, log = console.log, overrides = {}) {
    let args;
    try {
        args = parseArgs(argv);
    } catch (error) {
        // A bad argument must not leave an earlier verdict standing in the run folder named on the same line
        const named = runFolderOf(argv);
        if (named !== undefined && fs.existsSync(named) && fs.statSync(named).isDirectory()) {
            try {
                score.writeScore(named, score.failureResult(error.message));
            } catch (writeError) {
                // Not writable: the argument error below is the one to report
            }
        }
        throw error;
    }
    if (args.help) {
        log(usage());
        return 0;
    }
    if (!args.runDir) {
        throw new Error(usage());
    }
    let result;
    try {
        result = score.scoreRunFolder(args.runDir, Object.assign({outOfSample: args.outOfSample,
            costs2xDir: args.costs2xDir}, overrides));
    } catch (error) {
        try {
            score.writeScore(args.runDir, score.failureResult(error.message));
        } catch (writeError) {
            // No such folder: nothing to write into, and the original error is the one to report
        }
        throw error;
    }
    score.writeScore(args.runDir, result);
    log(`[score] ${result.summary}`);
    for (const f of result.floors) {
        log(`[score]   ${f.pass ? 'pass' : 'FAIL'} ${f.name}: ${f.detail}`);
    }
    for (const c of result.checks.filter(x => !x.ok)) {
        log(`[score]   INPUT ${c.name}: ${c.detail}`);
    }
    log(`[score] Wrote score.json in ${args.runDir}`);
    if (result.status === 'input_error') return 2;
    return result.eligible ? 0 : 1;
}

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (error) {
        console.error(`[score] ${error.name || 'Error'}: ${error.message}`);
        process.exitCode = 2;
    }
}

module.exports = {main, parseArgs};
