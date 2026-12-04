#!/usr/bin/env node
/*
 * The variant comparison report (issue #106, docs/variant-comparison.md):
 *
 *   npm run report:variants -- --date YYYY-MM-DD   # pin the committed ledger now; write docs/reports/<date>-...md
 *   npm run report:variants -- --check             # write nothing; exit 1 when a committed report is stale
 *
 * The report pins the ledger (record count and head hash of each file) and the score cards it was built from, so a
 * later trial does not change it: the check rebuilds each report from exactly those inputs. Only the part between
 * the two markers is generated; the rest of the file is hand-written and kept as it is.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFileSync} = require('child_process');
const trials = require('../../src/backtest/trials');
const vc = require('../../src/backtest/variantcompare');
const lbCli = require('../eval/leaderboard');

const REPO = path.resolve(__dirname, '..', '..');
const DEFAULTS = Object.freeze({
    trialsDir: path.join(REPO, 'eval', 'trials'), cardsDir: path.join(REPO, 'eval', 'cards'),
    reportsDir: path.join(REPO, 'docs', 'reports'),
    haltsFile: path.join(REPO, 'docs', 'reports', 'variant-comparison', 'halts.json'),
});
const SUFFIX = '-variant-comparison.md';
const BEGIN = '<!-- generated:begin (npm run report:variants; do not edit between these markers) -->';
const END = '<!-- generated:end -->';
const COMMAND = 'npm run report:variants';
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const GENESIS = '0'.repeat(64);

function lines(text) {
    const all = text.split('\n');
    if (all[all.length - 1] === '') all.pop();
    return all;
}

/** Pin the committed ledger and cards: {ledger: {file: {records, head}}, cards: {file: sha256}}. */
function snapshotOf(d) {
    const view = trials.loadLedgers(d.trialsDir);
    if (!view.ok) throw new Error(`The trial ledger does not verify: ${view.error}`);
    const ledger = {};
    for (const f of view.files) ledger[f.file] = {records: f.count, head: f.head};
    const cards = {};
    for (const c of lbCli.readCards(d.cardsDir)) cards[c.file] = sha256(c.text);
    return {ledger, cards};
}

/** Rebuild the rows and the leaderboard from the pinned prefix of each ledger file, in a temporary folder. */
function materialise(snapshot, d) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'variant-report-'));
    try {
        fs.mkdirSync(path.join(tmp, 'trials'));
        fs.mkdirSync(path.join(tmp, 'cards'));
        for (const [file, pin] of Object.entries(snapshot.ledger)) {
            const all = lines(fs.readFileSync(path.join(d.trialsDir, path.basename(file)), 'utf8'));
            const kept = all.slice(0, pin.records);
            const head = kept.length ? sha256(kept[kept.length - 1]) : GENESIS;
            if (kept.length !== pin.records || head !== pin.head) {
                throw new Error(`${file}: the committed ledger no longer starts with the pinned ${pin.records} ` +
                    'records');
            }
            fs.writeFileSync(path.join(tmp, 'trials', path.basename(file)), kept.map(l => `${l}\n`).join(''));
        }
        const committed = new Map(lbCli.readCards(d.cardsDir).map(c => [c.file, c.text]));
        for (const [file, hash] of Object.entries(snapshot.cards)) {
            const text = committed.get(file);
            if (text === undefined || sha256(text) !== hash) throw new Error(`card ${file} changed since the snapshot`);
            fs.writeFileSync(path.join(tmp, 'cards', path.basename(file)), text);
        }
        const view = trials.loadLedgers(path.join(tmp, 'trials'));
        const rows = trials.summaryTable(trials.buildTrials(view));
        const board = lbCli.generate({trialsDir: path.join(tmp, 'trials'), cardsDir: path.join(tmp, 'cards')}).board;
        return {rows, board};
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
}

/** Which epoch boundaries each commit contains, from git ancestry. Null when the history is not available. */
function epochsFromGit(commits, cwd = REPO) {
    try {
        if (execFileSync('git', ['rev-parse', '--is-shallow-repository'], {cwd}).toString().trim() !== 'false') {
            return null;
        }
        const out = {};
        for (const c of commits) {
            out[c] = {};
            for (const b of vc.BOUNDARIES) {
                try {
                    execFileSync('git', ['merge-base', '--is-ancestor', b.commit, c], {cwd, stdio: 'ignore'});
                    out[c][b.pr] = true;
                } catch (error) {
                    if (error.status !== 1) throw error;
                    out[c][b.pr] = false;
                }
            }
        }
        return out;
    } catch (error) {
        return null;
    }
}

function readHalts(d) {
    return JSON.parse(fs.readFileSync(d.haltsFile, 'utf8'));
}

function generateBlock(snapshot, d) {
    const {rows, board} = materialise(snapshot, d);
    const body = vc.renderReport({rows, board, halts: readHalts(d), epochs: snapshot.epochs, snapshot,
        date: snapshot.date});
    return `${BEGIN}\n${body}${END}`;
}

function splitReport(text) {
    const a = text.indexOf(BEGIN);
    const b = text.indexOf(END);
    if (a < 0 || b < a) throw new Error('the generated markers are missing');
    return {before: text.slice(0, a), block: text.slice(a, b + END.length), after: text.slice(b + END.length)};
}

function snapshotIn(block) {
    const m = /<!-- snapshot (\{.*\}) -->/.exec(block);
    if (!m) throw new Error('no snapshot line in the generated part');
    return JSON.parse(m[1]);
}

/** Check every committed report. Returns {ok, problems, message}. */
function check(dirs = {}) {
    const d = Object.assign({}, DEFAULTS, dirs);
    const problems = [];
    const allRows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(d.trialsDir)));
    problems.push(...vc.validateHalts(readHalts(d), allRows).map(p => `halts.json: ${p}`));
    for (const name of fs.readdirSync(d.reportsDir).filter(n => n.endsWith(SUFFIX)).sort()) {
        try {
            const parts = splitReport(fs.readFileSync(path.join(d.reportsDir, name), 'utf8'));
            const snapshot = snapshotIn(parts.block);
            if (generateBlock(snapshot, d) !== parts.block) problems.push(`${name}: differs from a regeneration`);
            const git = (d.epochsFor || epochsFromGit)(Object.keys(snapshot.epochs), d.cwd);
            if (git && JSON.stringify(git) !== JSON.stringify(snapshot.epochs)) {
                problems.push(`${name}: the pinned engine epochs disagree with git ancestry`);
            }
        } catch (error) {
            problems.push(`${name}: ${error.message}`);
        }
    }
    const message = problems.length ? `Stale or invalid variant report: ${problems.join('; ')}. Fix the input or ` +
        `run \`${COMMAND} -- --date <the report's date>\` and commit. Never edit the generated part by hand.` :
        'The variant reports are current.';
    return {ok: problems.length === 0, problems, message};
}

/** Write (or refresh) docs/reports/<date>-variant-comparison.md, keeping the hand-written parts. */
function write(date, dirs = {}) {
    const d = Object.assign({}, DEFAULTS, dirs);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error(`Usage: ${COMMAND} -- --date YYYY-MM-DD`);
    const snapshot = Object.assign({date}, snapshotOf(d));
    const commits = new Set();
    const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(d.trialsDir)));
    for (const r of rows) if (!r.amended && vc.rangeOf(r)) commits.add(r.commit);
    // `epochsFor` replaces git in tests (a CI checkout is shallow); the command always uses git
    snapshot.epochs = (d.epochsFor || epochsFromGit)([...commits].sort(), d.cwd);
    if (!snapshot.epochs) {
        throw new Error('Writing a report needs the full git history and every trial commit (git fetch --unshallow; ' +
            'a squash-merged branch commit comes from its PR head, git fetch origin pull/<n>/head)');
    }
    const problems = vc.validateHalts(readHalts(d), rows);
    if (problems.length) throw new Error(`halts.json: ${problems.join('; ')}`);
    const file = path.join(d.reportsDir, `${date}${SUFFIX}`);
    const old = fs.existsSync(file) ? splitReport(fs.readFileSync(file, 'utf8')) :
        {before: `# Variant comparison (${date})\n\n`, after: '\n\n## Commentary (hand-written)\n\n'};
    fs.writeFileSync(file, `${old.before}${generateBlock(snapshot, d)}${old.after}`);
    return file;
}

function run(argv, out = console.log, dirs = {}) {
    if (argv.length === 1 && argv[0] === '--check') {
        const result = check(dirs);
        out(result.message);
        return result.ok ? 0 : 1;
    }
    if (argv.length === 2 && argv[0] === '--date') {
        out(`Wrote ${path.relative(REPO, write(argv[1], dirs))}`);
        return 0;
    }
    throw new Error(`Usage: ${COMMAND} -- --date YYYY-MM-DD | --check`);
}

if (require.main === module) {
    try {
        process.exitCode = run(process.argv.slice(2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

module.exports = {run, check, write, snapshotOf, materialise, epochsFromGit, splitReport, snapshotIn, DEFAULTS,
    BEGIN, END, SUFFIX};
