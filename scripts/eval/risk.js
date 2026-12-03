#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The risk-based bar of the go/no-go pre-registration (prerequisite P2): C1 to C4, the carry judged series and D1, for
 * one walk-forward or one run that already exists. See docs/eval-risk.md.
 *
 *   npm run eval:risk -- --walkforward walkforward/<id> --run-log <log> --id <id> --writer <name> [--costs2x <file>]
 *   npm run eval:risk -- --run runs/<run id> [--costs2x runs/<twin run id>] [--run-log <log>] --id <id> --writer <name>
 *
 * Writes `<target>/risk/<id>.json` and `<target>/risk/<id>.md`, and prints the readable form. Reads only existing runs:
 * nothing is replayed, no trial is written, and bars and funding are read through the holdout guard (purpose
 * `research`). For a carry run it also writes `<run>/judged-daily.json`, the judged series bound to its run.
 * Exit code 0 whatever the criteria say; 1 on a bad argument, an existing output, or a `judged-daily.json` that
 * differs or cannot be written.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');
const {evaluate, writeJudgedDaily, JUDGED_DAILY_FILE} = require('../../src/backtest/riskbar-read');
const {renderRiskBar} = require('../../src/backtest/riskbar');

const ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

function usage() {
    return 'Usage: npm run eval:risk -- (--walkforward <folder> | --run <folder>) --id <id> --writer <name> ' +
        '[--costs2x <file or folder>] [--run-log <file>]';
}

function parseArgs(argv) {
    const args = {};
    const keys = {'--walkforward': 'walkforward', '--run': 'run', '--costs2x': 'costs2x', '--run-log': 'runLog',
        '--id': 'id', '--writer': 'writer'};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') {
            args.help = true;
        } else if (keys[a]) {
            const v = argv[++i];
            if (typeof v !== 'string' || v.startsWith('--')) throw new Error(`${a} needs a value. ${usage()}`);
            args[keys[a]] = v;
        } else {
            throw new Error(`Unexpected argument: ${a}. ${usage()}`);
        }
    }
    if (args.help) return args;
    if (!!args.walkforward === !!args.run) throw new Error(`Give exactly one of --walkforward and --run. ${usage()}`);
    for (const k of ['id', 'writer']) {
        if (!args[k]) throw new Error(`--${k} is required (docs/go-no-go/preregistration.md, section 9). ${usage()}`);
        if (!ID_RE.test(args[k])) {
            throw new Error(`--${k} may hold only letters, digits, ".", "_" and "-", and may not start with "."`);
        }
    }
    return args;
}

function gitState() {
    const opts = {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']};
    try {
        return {commit: execFileSync('git', ['rev-parse', 'HEAD'], opts).trim(),
            dirty: execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], opts).trim() !== ''};
    } catch (e) {
        return {commit: null, dirty: null};
    }
}

/** `overrides` (tests only): loadHistory, print, git, now. */
function main(argv, overrides = {}) {
    const args = parseArgs(argv);
    const print = overrides.print || ((m) => console.log(m));
    if (args.help) {
        print(usage());
        return 0;
    }
    const outDir = path.join(args.walkforward || args.run, 'risk');
    const jsonFile = path.join(outDir, `${args.id}.json`);
    if (fs.existsSync(jsonFile)) throw new Error(`${jsonFile} already exists; pick another --id`);
    const result = evaluate({walkforward: args.walkforward, run: args.run, costs2x: args.costs2x,
        runLog: args.runLog, loadHistory: overrides.loadHistory});
    // A carry run only: the judged series, for the one reader that needs it (docs/eval-risk.md). A different file
    // already there stops the command before it writes anything else.
    const judged = result.judgedDaily ? writeJudgedDaily(args.run, result.judgedDaily) : null;
    const doc = Object.assign({kind: 'risk-bar', version: 1, id: args.id, writer: args.writer,
        created_at: (overrides.now || (() => new Date()))().toISOString(),
        git: overrides.git || gitState(), writes_trial: false}, result);
    fs.mkdirSync(outDir, {recursive: true});
    fs.writeFileSync(jsonFile, JSON.stringify(doc, null, 2) + '\n');
    const text = renderRiskBar(doc, {id: args.id, writer: args.writer});
    fs.writeFileSync(path.join(outDir, `${args.id}.md`), text + '\n');
    print(text);
    print(`[risk] Wrote ${jsonFile}`);
    if (judged) print(`[risk] ${judged === 'written' ? 'Wrote' : 'Kept'} ${path.join(args.run, JUDGED_DAILY_FILE)}`);
    return 0;
}

if (require.main === module) {
    try {
        process.exit(main(process.argv.slice(2)));
    } catch (error) {
        console.error(`[risk] ${error.message}`);
        process.exit(1);
    }
}

module.exports = {main, parseArgs, usage};
