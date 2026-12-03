#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Score the stitched out-of-sample trades of a walk-forward: criteria A1 to A7 of the go/no-go pre-registration
 * (section 4A), including the doubled-cost run and the stitched random entry for both entry models. See
 * docs/eval-leaderboard.md ("The stitched score") and docs/eval-profit.md.
 *
 *   node scripts/eval/stitched-score.js <walk-forward folder> --costs2x <costs2x folder> --log <walk-forward log>
 *       --id <name> --writer <name> [--out stitched-score] [--config <12 hex>]
 *
 * Reads: the trial ledger; the walk-forward's test runs (`<walk-forward folder>/runs/`); the doubled-cost command's
 * folder (`costs2x.json`, `runs/`); the walk-forward command's log (only its `RISK LIMIT` and fold lines, for the
 * "no halt" part of A4); the 1-minute bars of each test window, through the holdout guard (purpose research).
 * Writes: `<out>/<id>/score.json` (the verdict, A1 to A7 in `criteria`, the checks, `inputs`) and
 * `<out>/<id>/stitched-baselines.json` (the stitched random entry). It writes no trial: --writer is recorded in both
 * files. The seeds (1,000), the master seed (1), the bootstrap and every threshold are fixed: there is no option for
 * them. Backtest analysis only: no order is placed and nothing talks to an exchange.
 *
 * Exit code 0: A1 to A7 all pass and every input verified. 1: verified, but a criterion failed. 2: an input did not
 * verify (the files are still written, marked as an input error), or the walk-forward cannot be scored at all (a
 * `stuck-handler` halt in the log, an incomplete walk-forward, a doubled-cost file that does not match): nothing is
 * written then.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const stitched = require('../../src/backtest/stitchedscore');

const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

function usage() {
    return 'Usage: node scripts/eval/stitched-score.js <walk-forward folder> --costs2x <costs2x folder> ' +
        '--log <walk-forward log file> --id <name> --writer <name> [--out <dir>] [--config <12 hex>]';
}

function parseArgs(argv) {
    const args = {out: 'stitched-score'};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--costs2x') args.costs2xDir = argv[++i];
        else if (a === '--log') args.log = argv[++i];
        else if (a === '--id') args.id = argv[++i];
        else if (a === '--writer') args.writer = argv[++i];
        else if (a === '--out') args.out = argv[++i];
        else if (a === '--config') args.config12 = argv[++i];
        else if (a === '--help' || a === '-h') args.help = true;
        else if (a.startsWith('--')) throw new Error(`Unknown argument ${a}. ${usage()}`);
        else if (args.walkForward === undefined) args.walkForward = a;
        else throw new Error(`Only one walk-forward folder is accepted. ${usage()}`);
    }
    return args;
}

const fix = (x) => (Number.isFinite(x) ? x.toFixed(3) : 'n/a');

/** `overrides` (tests only) replaces the ledger, holdout and bar sources and the seed count. */
function main(argv, log = console.log, overrides = {}) {
    const args = parseArgs(argv);
    if (args.help) {
        log(usage());
        return 0;
    }
    for (const key of ['walkForward', 'costs2xDir', 'log', 'id', 'writer']) {
        if (!args[key]) throw new Error(usage());
    }
    if (!NAME_RE.test(args.id)) {
        throw new Error('--id may hold only letters, digits, ".", "_" and "-", and may not start with "."');
    }
    if (args.config12 !== undefined && !/^[0-9a-f]{12}$/.test(String(args.config12))) {
        throw new Error(`--config takes the first 12 hex digits of the config hash. ${usage()}`);
    }
    const dir = path.join(args.out, args.id);
    if (fs.existsSync(dir)) throw new Error(`Output folder ${dir} already exists; pick another --id`);
    let logText;
    try {
        logText = fs.readFileSync(args.log, 'utf8');
    } catch (error) {
        throw new Error(`The walk-forward log ${args.log} cannot be read (${error.message})`);
    }
    const made = stitched.scoreWalkForwardFolders(args.walkForward, args.costs2xDir, Object.assign({logText,
        id: args.id, writer: args.writer, config12: args.config12}, overrides));
    const result = made.score;
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, stitched.SCORE_FILE), JSON.stringify(result, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, stitched.BASELINES_FILE), made.baselinesText);
    log(`[stitched-score] ${result.summary}`);
    for (const c of result.criteria) {
        log(`[stitched-score]   ${c.pass ? 'pass' : 'FAIL'} ${c.id} ${c.name}: value ${fix(c.value)}, needs ` +
            `${c.comparison} ${fix(c.threshold)}${c.detail ? ` (${c.detail})` : ''}`);
    }
    for (const c of result.checks.filter(x => !x.ok)) {
        log(`[stitched-score]   INPUT ${c.name}: ${c.detail}`);
    }
    log(`[stitched-score] Wrote score.json and stitched-baselines.json in ${dir}; next: npm run eval:card -- ` +
        '--walkforward <folder> --score <this folder> --costs2x <costs2x folder>');
    if (result.status === 'input_error') return 2;
    return result.criteria.every(c => c.pass) ? 0 : 1;
}

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (error) {
        console.error(`[stitched-score] ${error.name || 'Error'}: ${error.message}`);
        process.exitCode = 2;
    }
}

module.exports = {main, parseArgs, usage};
