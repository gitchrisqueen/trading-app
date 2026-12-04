#!/usr/bin/env node
/*
 * Regenerate the leaderboard from committed inputs (docs/eval-leaderboard.md):
 *
 *   npm run eval:leaderboard              # write eval/leaderboard/leaderboard.json and leaderboard.md
 *   npm run eval:leaderboard -- --check   # write nothing; exit 1 when the committed files differ from a regeneration
 *
 * Inputs: eval/trials/ (the trial ledger), eval/cards/ (score cards) and eval/holdout.json (the holdout start date).
 * No clock, no run folder, no market data, no holdout data. Exit 0 on success, 1 on a stale file or an error.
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
    return {board, json: lb.stableStringify(board), markdown: lb.renderMarkdown(board)};
}

/**
 * Compare the committed files with a regeneration. Returns {ok, stale: [file names], message}.
 */
function check(dirs = {}) {
    const d = Object.assign({}, DEFAULTS, dirs);
    const fresh = generate(d);
    const stale = [];
    for (const [file, text] of [[JSON_FILE, fresh.json], [MD_FILE, fresh.markdown]]) {
        let current = null;
        try {
            current = fs.readFileSync(path.join(d.outDir, file), 'utf8');
        } catch (error) {
            current = null;
        }
        if (current !== text) stale.push(file);
    }
    const message = stale.length === 0 ? 'The leaderboard is current.' :
        `The leaderboard is stale (${stale.map(f => `eval/leaderboard/${f}`).join(', ')} differ from a ` +
        `regeneration of the committed inputs). Run \`${COMMAND}\` and commit the result. Never edit or hand-merge ` +
        'these files: after a merge, regenerate.';
    return {ok: stale.length === 0, stale, message};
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
    const args = argv.filter(a => a !== '--check');
    if (args.length) throw new Error(`Unexpected argument: ${args[0]}. Usage: ${COMMAND} [-- --check]`);
    if (argv.includes('--check')) {
        const result = check(dirs);
        out(result.message);
        return result.ok ? 0 : 1;
    }
    const board = write(dirs);
    out(`Wrote eval/leaderboard/${JSON_FILE} and ${MD_FILE}: ${board.summary.entries} entries, ` +
        `${board.summary.scored} scored, ${board.summary.promoted} promoted; N = ${board.trials.n} distinct ` +
        `configurations; ${board.trials.new_trials} raw records, ` +
        `${board.trials.duplicate_records} duplicate records; ` +
        `${board.summary.refused_cards} refused card(s).`);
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

module.exports = {generate, check, write, run, readCards, DEFAULTS, JSON_FILE, MD_FILE, COMMAND};
