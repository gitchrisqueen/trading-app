#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The dashboard exporter (issue #531, docs/dashboard.md). Reads the carry paper ledger, the watcher's status file, the
 * carry testnet order log and the issue #418 body, each read-only, and writes one public-safe `dashboard.json`.
 *
 *   node scripts/dashboard/export.js --paper-ledger <ledger.jsonl or its folder> --watch-status <file>
 *       --testnet-log <file> --issue418-json <file> --denylist <file> --out <file> [--now <ISO time>]
 *
 * An input that is absent or cannot be read becomes an explained empty state. The output is checked with
 * `assertPublicSafe` (src/dashboard/leak.js) and the schema check before it is written; on any hit nothing is written.
 * `--denylist` (sha256 of each denied term, one per line, at least one) is required: account user names and the
 * internal system name are caught only through it. The command makes no network call and writes nothing but `--out`
 * (through a temporary file in the same folder, then a rename).
 *
 * The T28 verdict word comes only from the reviewed constant in src/dashboard/t28verdict.js; a word other than null,
 * `passed` or `failed` refuses the export.
 *
 * Exit code: 0 written, 1 refused (a leak, a schema problem, a T28 verdict word that is not allowed or a failed
 * write), 2 a usage error.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {openLedger} = require('../../src/forward/ledger');
const {readOrderLog} = require('../../src/orderlog');
const {assertStatusSchema} = require('../forward/carry-watch');
const {buildDashboard} = require('../../src/dashboard/build');
const {assertPublicSafe, parseDenylist} = require('../../src/dashboard/leak');
const {validateDashboard} = require('../../src/dashboard/schema');
const {PENDING_LABEL} = require('../../src/dashboard/t28titles');
const {T28_VERDICT, verdictWord} = require('../../src/dashboard/t28verdict');

const FLAGS = ['paper-ledger', 'watch-status', 'testnet-log', 'issue418-json', 'denylist', 'out', 'now'];
const REQUIRED = FLAGS.filter((f) => f !== 'now');
const MAX_INPUT_BYTES = 64 * 1024 * 1024;

function parseArgs(argv) {
    const opts = {};
    for (let i = 0; i < argv.length; i += 2) {
        const flag = /^--(.+)$/.exec(argv[i]);
        if (!flag || !FLAGS.includes(flag[1]) || argv[i + 1] === undefined) {
            throw new Error(`unknown flag or missing value: ${argv[i]}`);
        }
        opts[flag[1]] = argv[i + 1];
    }
    REQUIRED.filter((f) => !opts[f]).forEach((f) => {
        throw new Error(`--${f} is required`);
    });
    const nowMs = opts.now === undefined ? Date.now() : Date.parse(opts.now);
    if (!Number.isFinite(nowMs)) {
        throw new Error('--now must be an ISO time');
    }
    return Object.assign(opts, {nowMs});
}

/** `{value}` from `read`, `{missing: true}` when the file is absent, else `{error: <code>}` (a code, never a path). */
function readInput(file, read) {
    try {
        const st = fs.statSync(file);
        if (st.isFile() && st.size > MAX_INPUT_BYTES) {
            return {error: 'TOO_LARGE'};
        }
        return {value: read(file, st)};
    } catch (err) {
        if (err.code === 'ENOENT' || err.code === 'EMPTY') {
            return {missing: true};
        }
        const code = err instanceof SyntaxError ? 'NOT_JSON' : err.code;
        return {error: /^[A-Z_]{2,24}$/.test(code || '') ? code : 'UNREADABLE'};
    }
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/** The ledger through the merged module (chain verified), as `{point0, lines}`. */
function readLedger(file, st) {
    const ledger = openLedger({dir: st.isDirectory() ? file : path.dirname(file)});
    const lines = ['decision', 'paperFill', 'snapshot', 'alert', 'stopped']
        .reduce((all, kind) => all.concat(ledger.records(kind)), []).sort((a, b) => a.seq - b.seq);
    return {point0: ledger.firstLine(), lines};
}

function readWatch(file) {
    const status = readJson(file);
    try {
        assertStatusSchema(status);
    } catch (err) {
        throw Object.assign(new Error('schema'), {code: 'BAD_SCHEMA'});
    }
    return status;
}

function readIssue(file) {
    const issue = readJson(file);
    if (!issue || typeof issue.body !== 'string') {
        throw Object.assign(new Error('no body'), {code: 'NO_BODY'});
    }
    return issue;
}

/**
 * Build, check and write. Returns the exit code; `log` gets one line per outcome (no input path, no content).
 * `verdict` is the T28 verdict constant; the tests pass others.
 */
function run(argv, {log = console.error, verdict = T28_VERDICT} = {}) {
    let opts;
    let denyHashes;
    try {
        opts = parseArgs(argv);
        denyHashes = parseDenylist(fs.readFileSync(opts.denylist, 'utf8'));
        if (denyHashes.length === 0) {
            throw new Error('the denylist has no terms');
        }
    } catch (err) {
        // A file system error names the file in its message: only its code is logged.
        const why = err.code === 'ENOENT' ? 'the denylist file does not exist' :
            err.code ? `the denylist could not be read (${err.code})` : err.message;
        log(`dashboard export: ${why}`);
        return 2;
    }
    try {
        verdictWord(verdict);
    } catch (err) {
        log(`dashboard export: refused, nothing written: ${err.message}`);
        return 1;
    }
    let doc;
    try {
        doc = buildDashboard({nowMs: opts.nowMs, t28Verdict: verdict,
            paperLedger: readInput(opts['paper-ledger'], readLedger),
            watchStatus: readInput(opts['watch-status'], readWatch),
            testnetLog: readInput(opts['testnet-log'], (file) => readOrderLog(file, {alert: () => {}})),
            issue418: readInput(opts['issue418-json'], readIssue), denyHashes});
    } catch (err) {
        // No message and no stack: either could quote an input or a path into a public log.
        log('dashboard export: build failed, nothing written');
        return 1;
    }
    const problems = validateDashboard(doc);
    try {
        if (problems.length) {
            throw new Error(`schema: ${problems.join('; ')}`);
        }
        assertPublicSafe(doc, {denyHashes});
    } catch (err) {
        log(`dashboard export: refused, nothing written: ${err.message}`);
        return 1;
    }
    // A #418 step with no curated label shows as pending: the count (never the text) goes to the journal.
    const unlabelled = doc.futures_t28.checklist.filter((c) => c.item === PENDING_LABEL).length;
    if (unlabelled) {
        log(`dashboard export: ${unlabelled} of the #418 steps have no label; add them to src/dashboard/t28titles.js`);
    }
    const tmp = path.join(path.dirname(opts.out), `.${path.basename(opts.out)}.${process.pid}.tmp`);
    try {
        // `wx`: created new, never through a file or link already at that name.
        fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, {mode: 0o644, flag: 'wx'});
        fs.renameSync(tmp, opts.out);
    } catch (err) {
        fs.rmSync(tmp, {force: true});
        log(`dashboard export: write failed (${err.code || 'error'})`);
        return 1;
    }
    log(`dashboard export: written, ${doc.tests.map((t) => `${t.id} ${t.status}`).join(', ')}`);
    return 0;
}

module.exports = {run, parseArgs, readInput};

/* istanbul ignore next: the command line entry */
if (require.main === module) {
    process.exitCode = run(process.argv.slice(2));
}
