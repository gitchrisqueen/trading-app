#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Score the futures supply/demand test (docs/go-no-go/preregistration-futures.md, section 6): A1 to A8, B1 to B3 and
 * C1 to C4 for each of the six cells, each instrument and pooled over the six cells, and which result decides. See
 * docs/eval-futures-score.md.
 *
 *   node scripts/eval/futures-score.js --records-dir <records-dir> --id <name> --writer <name> [--out <dir>]
 *       --cell es:daily --walkforward <folder> --costs2x <file or folder> --log <walk-forward log> [--config <12 hex>]
 *       --cell es:hourly ...  (then nq:daily, nq:hourly, gc:daily, gc:hourly: exactly these six, each once)
 *
 * The score is a data-derived record (rulings 292 and 293, issue #572): it is written only inside the private records
 * store (`--records-dir`, or FUTURES_RECORDS_DIR), by default to `<records-dir>/fsd-scores/<id>/`. The store must pass
 * the shape check (recordsstore.js checkShape), and every cell's inputs must be inside it.
 *
 * Each `--cell` opens one cell; the `--walkforward`, `--costs2x`, `--log` and `--config` that follow belong to it.
 * Reads: the trial ledger (the repository's and the store's `eval/trials/`, as one); each cell's walk-forward folder
 * (its test runs, and the random-entry `baselines.json` of each test run for B3), its doubled-cost output and its log;
 * the 1-minute bars of each test window, through the holdout guard (purpose research). Writes
 * `<out>/<id>/futures-score.json` (in the store). It writes no trial. The seeds (1,000), the master seed (1), the
 * bootstrap, S = 16, the annualisation (sqrt(252)) and every threshold are fixed: there is no option for them.
 * Backtest analysis only: no order is placed and nothing talks to an exchange.
 *
 * The file also holds `verdicts` (pooled, A8) and `provenance` (the commit and tree state, the freeze block's frozen
 * commit, the dataset manifest sha256 the test runs name, the six config sha256s): the record the holdout command's
 * gate reads once it is committed in the store (issue #525, docs/futures-holdout.md). No figure depends on them.
 * `provenance.cells` names each cell's inputs relative to the store: the gate scores them again through the same
 * function (`scoreWithRecord`) and refuses on any difference (issue #529).
 *
 * Exit code 0: the pooled result and A8 all pass and every input verified. 1: verified, but a criterion failed.
 * 2: an input did not verify, or a cell cannot be scored at all (nothing is written then, as for the single score).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {execFileSync} = require('child_process');

const futures = require('../../src/backtest/futuresscore');
const holdout = require('../../src/backtest/futuresholdout');
const records = require('../../src/backtest/recordsstore');

const NAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const OUT_FILE = 'futures-score.json';

function usage() {
    return 'Usage: node scripts/eval/futures-score.js --records-dir <records-dir> --id <name> --writer <name> ' +
        '[--out <dir inside the store>] ' +
        '(--cell <es|nq|gc>:<daily|hourly> --walkforward <folder> --costs2x <file or folder> --log <file> ' +
        '[--config <12 hex>]) x6';
}

function parseArgs(argv) {
    const args = {cells: []};
    const cell = () => {
        if (!args.cells.length) {
            throw new Error(`--walkforward, --costs2x, --log and --config follow a --cell. ${usage()}`);
        }
        return args.cells[args.cells.length - 1];
    };
    const value = (i) => {
        if (typeof argv[i] !== 'string' || argv[i].startsWith('--')) {
            throw new Error(`${argv[i - 1]} needs a value. ${usage()}`);
        }
        return argv[i];
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') args.help = true;
        else if (a === '--id') args.id = value(++i);
        else if (a === '--writer') args.writer = value(++i);
        else if (a === '--out') args.out = value(++i);
        else if (a === '--records-dir') args.recordsDir = value(++i);
        else if (a === '--cell') args.cells.push({cell: value(++i).toLowerCase().replace(':', '-')});
        else if (a === '--walkforward') cell().walkForward = value(++i);
        else if (a === '--costs2x') cell().costs2x = value(++i);
        else if (a === '--log') cell().log = value(++i);
        else if (a === '--config') cell().config12 = value(++i);
        else throw new Error(`Unknown argument ${a}. ${usage()}`);
    }
    return args;
}

const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** The pre-registration's text, or null when it cannot be read. */
function readDoc(file) {
    try {
        return fs.readFileSync(file, 'utf8');
    } catch (error) {
        return null;
    }
}

/**
 * `overrides` (tests only) replaces the ledger, holdout and bar sources and the seed count, (`repoRoot`, `docPath`,
 * `git`) where the provenance is read from, and (`env`) the environment the store's variable is read from.
 */
function main(argv, log = console.log, overrides = {}) {
    const args = parseArgs(argv);
    if (args.help) {
        log(usage());
        return 0;
    }
    for (const key of ['id', 'writer']) if (!args[key]) throw new Error(usage());
    if (!NAME_RE.test(args.id)) {
        throw new Error('--id may hold only letters, digits, ".", "_" and "-", and may not start with "."');
    }
    for (const c of args.cells) {
        for (const key of ['walkForward', 'costs2x', 'log']) {
            if (!c[key]) throw new Error(`Cell ${c.cell} needs --walkforward, --costs2x and --log. ${usage()}`);
        }
        if (c.config12 !== undefined && !/^[0-9a-f]{12}$/.test(String(c.config12))) {
            throw new Error(`--config takes the first 12 hex digits of the config hash. ${usage()}`);
        }
    }
    const repoRoot = overrides.repoRoot || REPO_ROOT;
    // The store (issue #572): its shape first, then every path the score reads or writes must be inside it
    const store = records.checkShape(records.resolveRecordsDir(args.recordsDir, overrides.env || process.env),
        {repoRoot});
    const out = args.out === undefined ? records.storePaths(store.root).scores : path.resolve(args.out);
    records.assertInStore(store.root, out, 'The output folder (--out)');
    for (const c of args.cells) {
        for (const key of ['walkForward', 'costs2x', 'log']) {
            records.assertInStore(store.root, c[key], `The ${key === 'walkForward' ? 'walk-forward folder' :
                key === 'costs2x' ? 'doubled-cost output' : 'log'} of cell ${c.cell}`);
            // Through symbolic links, as the store's root is, so provenance.cells names paths inside the store
            c[key] = records.realPath(c[key]);
        }
    }
    const dir = path.join(out, args.id);
    if (fs.existsSync(dir)) throw new Error(`Output folder ${dir} already exists; pick another --id`);
    const trialsDir = overrides.trialsDir || [path.join(repoRoot, 'eval', 'trials'),
        records.storePaths(store.root).trialsDir];
    const git = overrides.git || ((a) => execFileSync('git', a, {cwd: repoRoot, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']}));
    // The tree is read before the score and again after it, before the output folder exists. The holdout gate scores
    // the recorded cells again through the same function (issue #529)
    const result = Object.assign({id: args.id, writer: args.writer}, futures.scoreWithRecord(args.cells,
        Object.assign({}, overrides, {trialsDir}), {git, repoRoot, recordsRoot: store.root,
            docText: readDoc(overrides.docPath || path.join(repoRoot, holdout.DOC_PATH)),
            parseFreeze: holdout.parseHoldoutFreeze}));
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, OUT_FILE), JSON.stringify(result, null, 2) + '\n');
    for (const line of futures.renderLines(result)) log(`[futures-score] ${line}`);
    const p = result.provenance;
    const bound = Object.values(p.config_matches_walk_forward).filter(Boolean).length;
    log(`[futures-score] For the holdout gate: pooled ${result.verdicts.pooled}, A8 ${result.verdicts.a8}; commit ` +
        `${p.commit || 'unknown'} (${p.tree_clean ? 'clean tree' : 'NOT a clean tree'}), frozen commit ` +
        `${p.frozen_commit || `none (${p.freeze_error})`}, dataset manifest ` +
        `${p.dataset_manifest_sha256 || 'not one'}, ` +
        `${bound} of 6 configs match their walk-forward`);
    log(`[futures-score] Wrote ${OUT_FILE} in ${dir} (the records store: commit it there)`);
    if (result.status === 'input_error') return 2;
    return result.passes ? 0 : 1;
}

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (error) {
        console.error(`[futures-score] ${error.name || 'Error'}${error.code ? ` ${error.code}` : ''}: ` +
            error.message);
        process.exitCode = 2;
    }
}

module.exports = {main, parseArgs, usage, OUT_FILE};
