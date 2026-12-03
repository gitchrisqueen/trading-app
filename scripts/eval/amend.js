#!/usr/bin/env node
/*
 * Adds runs that happened outside the trial ledger as `amend` records (docs/eval-trials.md, "Amending the ledger").
 * The entries come from a JSON file, an array with one object per run (the fields are in docs/eval-trials.md). The
 * records are written to `eval/trials/<writer>.jsonl` together or not at all, and never change an existing line.
 *
 *   npm run eval:amend -- --file eval/amendments/<name>.json --writer <name> [--dir <folder>]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const trials = require('../../src/backtest/trials');
const {GENESIS_PREV} = require('../../src/backtest/holdout');

const {TrialError, assertNoLocalPaths, amendEntryHash, loadLedgers, checkAgainst, AMEND_STAGE, AMEND_VERSION,
    FILE_EXT, DEFAULT_TRIALS_DIR} = trials;
const {withLock, resolveWriter, toIso, isObject, isText, sha256, validateAmend, amendIdFor, AMEND_UNKNOWABLE,
    AMEND_INPUT_KEYS, MAX_UNKNOWN_WHY} = trials.internals;

function badAmend(index, message) {
    return new TrialError(`Amend entry ${index + 1}: ${message}`, 'BAD_AMEND');
}

/**
 * One amend entry as the record fields it makes, before the line position and the time are known. An entry has
 * `family`, `reason`, `added_by` and `source` (where its facts come from, such as an issue or PR), and for each of
 * `config_hash`, `commit` and `param_hash` either the value or `<name>_unknown` saying why it is not known. It may
 * also have `ledger_sha256`, `run_id` (the run folder name, when known) and `run_label` (to tell two otherwise
 * identical runs apart).
 */
function amendFields(entry, index) {
    if (!isObject(entry)) {
        throw badAmend(index, 'is not an object');
    }
    for (const key of Object.keys(entry)) {
        if (!AMEND_INPUT_KEYS.includes(key)) {
            throw badAmend(index, `unknown field ${key}`);
        }
    }
    const unknown = {};
    const known = {};
    for (const key of Object.keys(AMEND_UNKNOWABLE)) {
        const value = entry[key] === undefined ? null : entry[key];
        const why = entry[`${key}_unknown`];
        if (value !== null && why !== undefined) {
            throw badAmend(index, `${key} is given and also marked unknown`);
        }
        if (value === null) {
            if (typeof why !== 'string' || why.trim() === '') {
                throw badAmend(index, `give ${key}, or say why it is unknown in ${key}_unknown`);
            }
            unknown[key] = why.trim();
        }
        known[key] = value;
    }
    const text = (v) => (typeof v === 'string' ? v.trim() : v);
    const orNull = (v) => (v === undefined ? null : text(v));
    return Object.assign({family: entry.family}, known, {
        ledger_sha256: orNull(entry.ledger_sha256), run_id: orNull(entry.run_id), run_label: orNull(entry.run_label),
        unknown, reason: text(entry.reason), added_by: text(entry.added_by), source: text(entry.source),
    });
}

/**
 * Add runs that happened outside the ledger, as `amend` records on the writer's own chain. Every entry is an
 * amended trial: it raises the trial count (as a new trial, never a repeat, so the count errs high), has no metrics,
 * and cannot remove, change or end any other record, because an amend record holds no field that names one and the
 * chain is append-only. The records are written together or not at all. `entries` is an array (see amendFields);
 * `options` are {trialsDir, writer, time, reference}. An entry already in the merged ledger (same hash over its
 * fields) is refused, so running the same command twice cannot count a run twice; give two identical runs distinct
 * `run_label` values. Returns {writer, trialsDir, records}.
 */
function amendTrials(entries, options = {}) {
    if (!Array.isArray(entries) || entries.length === 0) {
        throw new TrialError('Give at least one amend entry', 'BAD_AMEND');
    }
    const time = toIso(options.time, 'time');
    const writer = resolveWriter(options);
    const trialsDir = options.trialsDir || DEFAULT_TRIALS_DIR;
    const file = path.join(trialsDir, `${writer}${FILE_EXT}`);
    const fields = entries.map(amendFields);
    return withLock(file, () => {
        const view = loadLedgers(trialsDir);
        if (!view.ok) {
            throw new TrialError(`Trial ledger does not verify: ${view.error}`, 'LEDGER_BROKEN');
        }
        if (options.reference) {
            const against = checkAgainst(view.texts, options.reference);
            if (!against.ok) throw new TrialError(`Trial ledger does not extend the committed copy: ${against.error}`,
                'LEDGER_BROKEN');
        }
        const own = view.files.find(f => f.writer === writer);
        const held = new Map();
        for (const rec of view.records) {
            if (rec.stage === AMEND_STAGE) {
                held.set(rec.entry_sha256, rec.trial_id);
            }
        }
        const runs = new Set(view.records.filter(r => r.stage === 'started').map(r => r.run_id));
        let seq = own ? own.count : 0;
        let prev = own ? own.head : GENESIS_PREV;
        const records = [];
        const lines = [];
        fields.forEach((f, index) => {
            seq++;
            const record = Object.assign({v: AMEND_VERSION, seq, writer, trial_id: null, stage: AMEND_STAGE, time}, f,
                {entry_sha256: null, prev});
            record.entry_sha256 = amendEntryHash(record);
            record.trial_id = amendIdFor(record);
            const problem = validateAmend(record);
            if (problem) {
                throw badAmend(index, problem);
            }
            assertNoLocalPaths(record);
            if (held.has(record.entry_sha256)) {
                throw new TrialError(`Amend entry ${index + 1} is already in the ledger as ` +
                    `${held.get(record.entry_sha256)}: an amended run is added once. If this is a second identical ` +
                    'run, give it its own run_label', 'ALREADY_AMENDED');
            }
            if (record.run_id !== null && runs.has(record.run_id)) {
                throw badAmend(index, `run_id ${record.run_id} is already a trial in the ledger: that run is counted`);
            }
            held.set(record.entry_sha256, record.trial_id);
            const line = JSON.stringify(record);
            records.push(record);
            lines.push(line);
            prev = sha256(line);
        });
        fs.mkdirSync(path.dirname(file), {recursive: true});
        fs.appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
        return {writer, trialsDir, records};
    });
}

function usage() {
    return 'Usage: npm run eval:amend -- --file <entries.json> --writer <name> [--dir <folder>]';
}

function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--file') args.file = argv[++i];
        else if (a === '--writer') args.writer = argv[++i];
        else if (a === '--dir') args.dir = argv[++i];
        else if (a === '--help' || a === '-h') args.help = true;
        else throw new Error(`Unexpected argument: ${a}. ${usage()}`);
    }
    return args;
}

/**
 * @param {string[]} argv
 * @param {function} out  prints one line
 * @param {Object} [options]  {time, reference} for tests; the command reads the clock and HEAD itself
 * @returns {number} the exit code
 */
function run(argv, out = console.log, options = {}) {
    const args = parseArgs(argv);
    if (args.help) {
        out(usage());
        return 0;
    }
    if (!args.file || !args.writer) throw new Error(usage());
    let entries;
    try {
        entries = JSON.parse(fs.readFileSync(args.file, 'utf8'));
    } catch (error) {
        throw new Error(`Cannot read the amend entries from ${args.file}: ${error.message}`);
    }
    let reference = options.reference;
    if (reference === undefined) {
        // The real ledger is held to the committed copy, as a backtest run is; a folder given by --dir is not
        try {
            reference = args.dir ? null : trials.readRefFiles('HEAD');
        } catch (error) {
            reference = null;
            out('warning: could not read the committed ledger from git HEAD, so lines cut off the end of a file ' +
                'are not checked. Run `npm run eval:trials -- --against origin/master` before you push');
        }
    }
    const result = module.exports.amendTrials(entries, {trialsDir: args.dir, writer: args.writer,
        time: options.time === undefined ? new Date() : options.time, reference});
    for (const r of result.records) {
        out(`amended trial ${r.trial_id} (${result.writer}${FILE_EXT} line ${r.seq}, family ${r.family}, ` +
            `source ${r.source})`);
    }
    out(`${result.records.length} amended trial(s) added. Check the counts with: npm run eval:trials`);
    return 0;
}

if (require.main === module) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = {run, parseArgs, amendTrials, amendFields};
