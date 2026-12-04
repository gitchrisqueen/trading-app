#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The go/no-go holdout command (prerequisite P5, docs/go-no-go/preregistration.md section 5). See docs/eval-gonogo.md.
 *
 *   node scripts/eval/gonogo.js --g1 <config|none> [--g1-candidate <id>] --g2 <config|none> [--g2-candidate <id>]
 *       --approval-id <id> --id gng-holdout-a1 --writer gng-holdout [--out runs]
 *
 * Reads the locked holdout ONCE, for both finalists: one guard call (purpose `gonogo`), then each finalist is run once
 * over 2025-12-01 08:00 UTC to 2026-12-01 08:00 UTC inside that read. Never retries. Refuses, before it reads
 * anything, unless the freeze block is filled and the tree is the frozen commit's, and when the approval id (or any
 * read) is already in `eval/holdout-access.jsonl`. Exit code 0 whatever the result says; 1 when it refused before the
 * read (nothing was spent: fix and run again); 2 when it failed after the guard call (the read is spent: do not rerun).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const gonogo = require('../../src/backtest/gonogo');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function usage() {
    return 'Usage: node scripts/eval/gonogo.js --g1 <config file|none> [--g1-candidate <id>] --g2 <config file|none> ' +
        '[--g2-candidate <id>] --approval-id <id> --id gng-holdout-a1 --writer gng-holdout [--out <dir>]';
}

function parseArgs(argv) {
    const args = {out: 'runs'};
    const keys = {'--g1': 'g1', '--g1-candidate': 'g1Candidate', '--g2': 'g2', '--g2-candidate': 'g2Candidate',
        '--approval-id': 'approvalId', '--id': 'id', '--writer': 'writer', '--out': 'out'};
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
    for (const goal of ['g1', 'g2']) {
        if (args[goal] === undefined) {
            throw new Error(`--${goal} is required: a config file, or "none" for no finalist. ${usage()}`);
        }
        if (args[goal] === 'none' && args[`${goal}Candidate`] !== undefined) {
            throw new Error(`--${goal}-candidate is given with --${goal} none. ${usage()}`);
        }
    }
    if (!args.approvalId) throw new Error(`--approval-id is required (the owner's approval id). ${usage()}`);
    if (args.id !== gonogo.RUN_ID) {
        throw new Error(`--id must be ${gonogo.RUN_ID}: the holdout has one attempt and no second id (section 9)`);
    }
    if (args.writer !== gonogo.WRITER) throw new Error(`--writer must be ${gonogo.WRITER} (section 9)`);
    return args;
}

const finalistOf = (config, candidate) => (config === 'none' ? null : {config, candidate});

/** `overrides` (tests only): repoRoot, evalDir, window, deps, print, now, docText. */
async function main(argv, overrides = {}) {
    const args = parseArgs(argv);
    const print = overrides.print || ((m) => console.log(m));
    if (args.help) {
        print(usage());
        return 0;
    }
    const repoRoot = overrides.repoRoot || REPO_ROOT;
    const docText = overrides.docText !== undefined ? overrides.docText :
        fs.readFileSync(path.join(repoRoot, gonogo.DOC_PATH), 'utf8');
    await gonogo.runGoNoGo(Object.assign({
        g1: finalistOf(args.g1, args.g1Candidate), g2: finalistOf(args.g2, args.g2Candidate),
        approvalId: args.approvalId, runId: args.id, writer: args.writer, out: args.out, docText, repoRoot, print,
    }, overrides.options));
    return 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error) => {
            console.error(`[gonogo] ${error.name || 'Error'}${error.code ? ` (${error.code})` : ''}: ${error.message}`);
            if (error.readSpent) console.error(gonogo.SPENT_MESSAGE);
            process.exit(gonogo.exitCodeOf(error));
        }
    );
}

module.exports = {main, parseArgs, usage};
