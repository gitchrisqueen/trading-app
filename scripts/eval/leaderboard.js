#!/usr/bin/env node
/*
 * Generate the git-ignored leaderboard from committed inputs (docs/eval-leaderboard.md).
 *
 *   npm run eval:leaderboard              # write eval/leaderboard/leaderboard.json and leaderboard.md
 *   npm run eval:leaderboard -- --check   # verify determinism and ledger counts without writing files
 *   npm run eval:leaderboard -- --out <dir> # write both files to another folder
 *
 * Inputs: eval/trials/ (the trial ledger), eval/cards/ (score cards) and eval/holdout.json (the holdout start date).
 * No clock, no run folder, no market data, no holdout data. Exit 0 on success, 1 on a failed check or an error.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const trials = require('../../src/backtest/trials');
const holdout = require('../../src/backtest/holdout');
const lb = require('../../src/backtest/leaderboard');

const REPO = path.resolve(__dirname, '..', '..');
const DEFAULTS = Object.freeze({
    trialsDir: path.join(REPO, 'eval', 'trials'),
    cardsDir: path.join(REPO, 'eval', 'cards'),
    evalDir: path.join(REPO, 'eval'),
    outDir: path.join(REPO, 'eval', 'leaderboard'),
});
const JSON_FILE = 'leaderboard.json';
const MD_FILE = 'leaderboard.md';
const COMMAND = 'npm run eval:leaderboard';

/** The card files of a folder, by name only (a name is never joined from content). */
function readCards(cardsDir) {
    let names;
    try {
        names = fs.readdirSync(cardsDir);
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
    return names.filter(n => n !== '.gitkeep').sort().map((file) => {
        const full = path.join(cardsDir, file);
        const st = fs.lstatSync(full);
        // A folder, a link or anything but a plain file is listed as a refused card, never followed
        return {file, text: st.isFile() ? fs.readFileSync(full, 'utf8') : ''};
    });
}

/**
 * Build both files in memory.
 * @param {Object} [dirs] {trialsDir, cardsDir, evalDir}
 * @returns {{board: Object, json: string, markdown: string}}
 */
function generate(dirs = {}) {
    const d = Object.assign({}, DEFAULTS, dirs);
    const view = trials.loadLedgers(d.trialsDir);
    const config = holdout.loadConfig(d.evalDir);
    const board = lb.buildLeaderboard({view, cards: readCards(d.cardsDir), holdoutStartMs: config.holdoutStartMs,
        holdoutStart: config.holdoutStart});
    // The ledger tally includes amend records in its started total. The file reports those separately.
    board.trials.started -= board.trials.amended;
    return {board, json: lb.stableStringify(board), markdown: lb.renderMarkdown(board)};
}

/**
 * Verify both generated files and ledger counts without writing to disk. Returns {ok, problems, message}.
 */
function check(dirs = {}) {
    const problems = [];
    try {
        const first = module.exports.generate(dirs);
        const second = module.exports.generate(dirs);
        if (first.json !== second.json) problems.push(`${JSON_FILE} differs between generations`);
        if (first.markdown !== second.markdown) problems.push(`${MD_FILE} differs between generations`);

        const {trialsDir} = Object.assign({}, DEFAULTS, dirs);
        const {records} = trials.loadLedgers(trialsDir);
        const started = records.filter(record => record.stage === 'started').length;
        const counted = first.board.inputs.ledger_files.reduce((total, file) => total + file.records, 0);
        if (first.board.trials.started !== started) {
            problems.push(`Expected ${started} started records, counted ${first.board.trials.started}`);
        }
        if (counted !== records.length) {
            problems.push(`Expected ${records.length} ledger records, counted ${counted}`);
        }
    } catch (error) {
        problems.push(error.message);
    }
    const ok = problems.length === 0;
    const message = ok ? 'The leaderboard generates deterministically and counts every ledger record.' :
        `Leaderboard check failed: ${problems.join('; ')}.`;
    return {ok, problems, message};
}

/** Write both files. Returns the board. */
function write(dirs = {}) {
    const d = Object.assign({}, DEFAULTS, dirs);
    const fresh = generate(d);
    fs.mkdirSync(d.outDir, {recursive: true});
    fs.writeFileSync(path.join(d.outDir, JSON_FILE), fresh.json);
    fs.writeFileSync(path.join(d.outDir, MD_FILE), fresh.markdown);
    return fresh.board;
}

function run(argv, out = console.log, dirs = {}) {
    if (argv.length === 1 && argv[0] === '--check') {
        const result = check(dirs);
        out(result.message);
        return result.ok ? 0 : 1;
    }
    let outDir = dirs.outDir || DEFAULTS.outDir;
    if (argv.length) {
        if (argv.length !== 2 || argv[0] !== '--out' || !argv[1] || argv[1].startsWith('--')) {
            throw new Error(`Unexpected argument: ${argv.join(' ')}. Usage: ${COMMAND} [-- --check | -- --out <dir>]`);
        }
        outDir = argv[1];
    }
    const absolute = path.resolve(outDir);
    const relative = path.relative(REPO, absolute);
    const folder = relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ?
        absolute : relative || '.';
    const board = write({...dirs, outDir: absolute});
    out(`Wrote ${folder}/${JSON_FILE} and ${MD_FILE}: ${board.summary.entries} entries, ` +
        `${board.summary.scored} scored, ${board.summary.promoted} promoted; N = ${board.trials.n} distinct ` +
        `configurations; ${board.trials.new_trials} raw records, ` +
        `${board.trials.duplicate_records} duplicate records; ` +
        `${board.summary.refused_cards} refused card(s).`);
    return 0;
}

module.exports = {generate, check, write, run, readCards, DEFAULTS, JSON_FILE, MD_FILE, COMMAND};

if (require.main === module) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}
