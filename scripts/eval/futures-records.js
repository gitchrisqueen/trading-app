#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The public hashes of the private records store (rulings 292 and 293; issue #572; docs/futures-holdout.md, "Where the
 * T28 records live").
 *
 *   npm run eval:futures-records -- --records-dir <records-dir> --init    # once: write the store's secret salt
 *   npm run eval:futures-records -- --records-dir <records-dir> --write   # (re)write eval/futures-records.sha256
 *   npm run eval:futures-records -- --records-dir <records-dir> --check   # the store against the committed hashes
 *
 * `--write` checks the store (mode 0700, a git repository with no remote, outside this repository, a clean tree with a
 * commit) and writes `eval/futures-records.sha256` in this repository: the store's HEAD commit and the salted sha256
 * of every record it tracks (bulk folders as one digest each); it changes no other file. Commit that file in a PR to
 * publish the hashes. `--init` writes the store's 256-bit salt, `records.salt` (mode 0600), once; commit it in the
 * store before the first `--write`. `--check` runs the holdout gate's store check (recordsstore.verifyStore) and
 * prints the result. `FUTURES_RECORDS_DIR` names the store when `--records-dir` is not given. Exit 0 on success, 1
 * on a refusal (its code is printed). Reads no market data; only `--init` writes in the store.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');

const records = require('../../src/backtest/recordsstore');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const USAGE = 'usage: [--records-dir <records-dir>] (--init | --write | --check)';

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--write' || argv[i] === '--check' || argv[i] === '--init') {
            if (args.mode !== undefined) throw new Error(USAGE);
            args.mode = argv[i].slice(2);
        } else if (argv[i] === '--records-dir' && argv[i + 1] !== undefined) {
            args.recordsDir = argv[++i];
        } else {
            throw new Error(`Unexpected argument: ${argv[i]} (${USAGE})`);
        }
    }
    if (args.mode === undefined) throw new Error(USAGE);
    return args;
}

/**
 * @param {string[]} argv
 * @param {function(string): void} [out]
 * @param {{repoRoot?: string, env?: Object, git?: function(string[]): string}} [options]  tests only
 * @returns {number} the exit code
 */
function run(argv, out = console.log, options = {}) {
    let args;
    try {
        args = parseArgs(argv);
    } catch (error) {
        out(error.message);
        return 1;
    }
    const repoRoot = options.repoRoot || REPO_ROOT;
    const git = options.git || ((a) => execFileSync('git', a, {cwd: repoRoot, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']}));
    try {
        const dir = records.resolveRecordsDir(args.recordsDir, options.env || process.env);
        if (args.mode === 'init') {
            records.initSalt(dir, {repoRoot});
            out(`Wrote ${records.SALT_FILE} in the records store: commit it there, and never share or replace it.`);
            return 0;
        }
        if (args.mode === 'write') {
            const hashes = records.computeHashes(records.checkClean(dir, {repoRoot}));
            fs.mkdirSync(path.dirname(path.join(repoRoot, records.HASH_FILE)), {recursive: true});
            fs.writeFileSync(path.join(repoRoot, records.HASH_FILE), records.renderHashFile(hashes));
            out(`Wrote ${records.HASH_FILE}: store head ${hashes.head}, ${hashes.entries.size} entries. Commit it in ` +
                'a PR to publish the hashes.');
            return 0;
        }
        const store = records.verifyStore(dir, {repoRoot, git});
        records.assertNoPublicRecords(git);
        out(`The records store matches ${records.HASH_FILE}: store head ${store.head}, ${store.entries.size} ` +
            'entries, clean tree.');
        return 0;
    } catch (error) {
        if (!(error instanceof records.RecordsStoreError)) throw error;
        out(`[futures-records] ${error.code}: ${error.message}`);
        return 1;
    }
}

if (require.main === module) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(`[futures-records] ${error.name || 'Error'}: ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = {run, parseArgs};
