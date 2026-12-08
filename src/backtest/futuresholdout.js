/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The futures holdout command (docs/go-no-go/preregistration-futures.md section 7, prerequisite F7; issue #441;
 * docs/futures-holdout.md).
 *
 * One invocation reads the futures holdout (2025-12-01 00:00 UTC to 2026-12-07 00:00 UTC) once, for every cell that
 * has a holdout parameter set, with the approval id of section 7. It makes one logged guard call for the whole range
 * (futuresguard.js `withFuturesHoldoutRead`): every bar is then read through `loadFuturesBars` with that id, inside
 * the grant the call opens. Only trades entered at or after the boundary count. It computes H1 to H5 pooled, as
 * section 7 item 3 defines them, and writes a record of the read (committed with the report).
 *
 * The re-run rule (the coordinator's ruling of 2026-12-08 on #441) is enforced here, from the access log and the
 * record, never from a flag:
 *   - at most one re-run, attempt id `fsd-holdout-a2`, and never a third read;
 *   - only when the first attempt exited before its result file was written and before any trade, R or metric was
 *     printed or saved anywhere;
 *   - the same frozen commit, dataset manifest sha256, config hashes and holdout sets;
 *   - the cause is logged in the hash-chained access log first (`logRerunCause`), and the cause line carries the
 *     sha256 of the first attempt's record as it stands then: the re-run refuses unless the record still has it.
 *
 * How "emitted" is detected. While the cells replay, the trades stay in memory and every console line (the engine's
 * risk-limit lines among them) is held in a buffer, so nothing about a result is printed or saved. When the replays
 * end, the record is written (status `replayed`), then the chained `emission-begin` line goes into the access log
 * (issue #541; it carries the attempt and the record's sha256), then the emission marker `<attempt>.emitted`
 * (created with O_EXCL), then the record again (`emitting`). Only after that are run folders, figures, the result
 * file and the printout written. An attempt with a marker, a result file, run folders or a record past `replayed`
 * is final. An exception in a cell's replay (a data gap, an engine error) is a result too: it is written as "not
 * run" and is final. Only an exit with nothing emitted (a signal, a kill, a failure to write the record) leaves a
 * re-run possible.
 * A chain that holds `emission-begin` for an attempt's read makes that attempt final, whatever the marker, record,
 * result file and run folders say: those files can be edited or deleted, the chain cannot be, unnoticed. Threat
 * model: the host operator is trusted. This catches accidents, stale state and silent edits; a deliberate forger who
 * can rewrite the whole log is caught only by comparing it with the values posted outside the repo (--expect-lines,
 * --expect-head of `npm run eval:futures-log`).
 *
 * The out-of-sample gate (section 7 item 1; the coordinator's ruling of 2026-12-08 on #525): the read is refused
 * unless the committed score record of the `fsd-score` run shows the pooled result and A8 passed, and names the
 * freeze block's frozen commit, dataset manifest sha256 and config sha256s (`checkScore`). The gate then scores the
 * recorded inputs again with the score command's code and the ledger at HEAD, and refuses on any difference from the
 * committed record (`recomputeScore`; the coordinator's ruling of 2026-12-08, issue #529).
 *
 * Where the records live (rulings 292 and 293, issue #572): every record of the read (the access log, the attempt
 * records, markers, results and run folders), the score record, its inputs and the holdout sets live in the private
 * records store (recordsstore.js), named by `--records-dir` or FUTURES_RECORDS_DIR, at the paths they had in the
 * repository. Before the lock, the command checks the store: its shape (mode 0700, a git repository with no remote,
 * outside the public tree), a clean tree, and every record's sha256 and the store HEAD against the public
 * `eval/futures-records.sha256` committed at HEAD (`requireRecords`). Nothing it writes goes inside the public tree.
 *
 * Everything that can be refused is refused before the guard call, so a refusal never spends the read. Backtest
 * only: nothing here places an order or talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

const guard = require('./futuresguard');
const futuresRun = require('./futuresrun');
const futuresScore = require('./futuresscore');
const trialsLib = require('./trials');
const HistoricalDataConnector = require('./historicalconnector');
const RB = require('./riskbar');
const wf = require('./walkforward');
const {warmupStart, hashJson} = require('./runner');
const records = require('./recordsstore');
const {loadCalendarOverlay, CalendarOverlayError} = require('./cmecalendar');

/** Section 7 item 2: the one approval id, named by the pre-registration and repeated in the freeze block. */
const APPROVAL_ID = 't28-futures-sd-holdout-2026-12-08';
/** The first attempt and the one re-run the ruling allows. There is no third. */
const ATTEMPTS = Object.freeze(['fsd-holdout-a1', 'fsd-holdout-a2']);
const WRITER = 'fsd-holdout';
/** The access-log event that says an attempt's output is about to begin (issue #541). */
const EMISSION_BEGIN = 'emission-begin';
/** Section 1 and section 7 item 2: the holdout, `to` exclusive. */
const HOLDOUT_WINDOW = Object.freeze({from: guard.FUTURES_BOUNDARY_MS, to: Date.UTC(2026, 11, 7)});
const DOC_PATH = 'docs/go-no-go/preregistration-futures.md';
const CONFIG_DIR = 'backtests/futures-sd';
const RECORD_DIR = 'eval/futures-holdout';
/** Section 7 item 3: fewer pooled trades than this is "too few trades to tell", checked first. */
const MIN_TRADES = 30;
const MAX_DRAWDOWN = 0.20;
const DAYS_PER_YEAR = futuresScore.DAYS_PER_YEAR;
const CAUSE_MAX_LENGTH = 500;
const NO_TRIAL = 'no trial: the read is in the futures access log';
/**
 * Paths that may differ between the frozen commit and the commit of the read: the freeze block, the results, the
 * ledger, the access log and the holdout records. Code, configs and data are never in this list.
 */
const ALLOWED_CHANGES = Object.freeze([DOC_PATH, 'docs/go-no-go/', 'docs/reports/', 'eval/trials/',
    `eval/${guard.LOG_FILE}`, `${RECORD_DIR}/`, records.HASH_FILE]);
/**
 * The command's own outputs, relative to where the records live: a score record or sets file may not be one of them.
 * In the test-only layout with no store (`seams`), they may also be uncommitted in the tree when an attempt starts.
 */
const OWN_OUTPUTS = Object.freeze([`eval/${guard.LOG_FILE}`, `${RECORD_DIR}/`]);
/** Record statuses that show nothing was emitted: the only ones a re-run may follow. */
const RERUNNABLE = Object.freeze(['reading', 'replayed', 'interrupted', 'failed']);
const FREEZE_START = '<!-- futures-freeze:start -->';
const FREEZE_END = '<!-- futures-freeze:end -->';
const CONFIG_LINE = /^- Config `([^`\n]+)` sha256 `([0-9a-f]{64})`$/;
const MANIFEST_LINE = /^- Dataset manifest\.json sha256 `([0-9a-f]{64})`$/;
const COMMIT_LINE = /^- Futures frozen commit: `?([0-9a-f]{40})`?$/;
const CANDIDATE_RE = /^c\d{2}$/;
const SEAMS = ['repoRoot', 'docPath', 'evalDir', 'recordDir', 'configDir', 'out', 'window', 'git', 'now', 'deps',
    'seeds', 'trialsDir', 'scoreOptions', 'env'];

class FuturesHoldoutError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'FuturesHoldoutError';
        this.code = code;
    }
}

const fail = (code, message) => {
    throw new FuturesHoldoutError(message, code);
};
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const iso = (ms) => new Date(ms).toISOString();
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const messageOf = (error) => (error instanceof Error ? `${error.name}: ${error.message}` :
    `non-Error thrown: ${String(error)}`);
const configFile = (key) => `${CONFIG_DIR}/fsd-${key}.walkforward.json`;

/** The options only a Jest run may set (as futuresguard.js testOptions): anywhere else they are ignored. */
function seams(options) {
    if (!(process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined)) return {};
    return Object.fromEntries(SEAMS.filter((k) => options[k] !== undefined).map((k) => [k, options[k]]));
}

// ---------------------------------------------------------------------------------------------------------
// The freeze block and the tree (section 10)
// ---------------------------------------------------------------------------------------------------------

/**
 * What the holdout needs from the freeze block, which futuresguard.js must also accept: the approval id of section
 * 7, the frozen commit, one `- Config `<path>` sha256 `<hex>`` line for each of the six configs and one
 * `- Dataset manifest.json sha256 `<hex>`` line.
 */
function parseHoldoutFreeze(docText) {
    const checked = guard.parseFuturesFreeze(docText);
    if (checked.status !== 'ok') fail('FREEZE_UNREADY', `The futures freeze block is not ready: ${checked.message}`);
    if (!checked.ids.includes(APPROVAL_ID)) {
        fail('APPROVAL_NOT_IN_FREEZE', `The freeze block does not list the approval id ${APPROVAL_ID} (section 7)`);
    }
    const lines = docText.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
    const a = lines.indexOf(FREEZE_START);
    const b = lines.indexOf(FREEZE_END);
    const configs = new Map();
    let manifest = null;
    let frozenCommit = null;
    for (const line of lines.slice(a + 1, b)) {
        const c = CONFIG_LINE.exec(line);
        const m = MANIFEST_LINE.exec(line);
        const k = COMMIT_LINE.exec(line);
        if (c && configs.has(c[1])) fail('FREEZE_INVALID', `The freeze block lists ${c[1]} twice`);
        if (m && manifest !== null) fail('FREEZE_INVALID', 'The freeze block lists the dataset manifest twice');
        if (c) configs.set(c[1], c[2]);
        if (m) manifest = m[1];
        if (k) frozenCommit = k[1];
    }
    if (manifest === null) fail('FREEZE_INCOMPLETE', 'The freeze block names no "- Dataset manifest.json sha256" line');
    const missing = futuresScore.CELLS.map((c) => configFile(c.key)).filter((f) => !configs.has(f));
    if (missing.length) fail('FREEZE_INCOMPLETE', `The freeze block lists no sha256 for ${missing.join(', ')}`);
    return {frozenCommit, configs, manifestSha256: manifest};
}

const isAllowed = (list, p) => list.some((a) => (a.endsWith('/') ? p.startsWith(a) : p === a));

/** Paths changed between two commits that are not in ALLOWED_CHANGES. */
function codeChanges(git, from, to) {
    return git(['diff', '--name-only', from, to]).split('\n').filter(Boolean)
        .filter((p) => !isAllowed(ALLOWED_CHANGES, p));
}

/**
 * Refuse unless the freeze block is ready, the tree is clean (the command's own outputs aside), the frozen commit is
 * an ancestor of HEAD, and only ALLOWED_CHANGES differ between them. Reads no bar. The pre-registration itself is not
 * compared with the frozen commit's copy: the freeze block (and the re-run ruling text, if the freeze PR adds it, per
 * the coordinator's note on #441) differ by design. Its sha256 is recorded instead, and a re-run must match it.
 * @returns {{freeze: Object, head: string}}
 */
function assertFrozen({docText, git, ownOutputs = OWN_OUTPUTS}) {
    const freeze = parseHoldoutFreeze(docText);
    const dirty = git(['status', '--porcelain']).split('\n').filter(Boolean).map((l) => l.slice(3))
        .filter((p) => !isAllowed(ownOutputs, p));
    if (dirty.length) {
        fail('TREE_DIRTY', `The tree is not clean (${dirty.slice(0, 5).join(', ')}): the holdout is read at the run ` +
            'commit only');
    }
    const head = git(['rev-parse', 'HEAD']).trim();
    try {
        git(['merge-base', '--is-ancestor', freeze.frozenCommit, head]);
    } catch (error) {
        fail('NOT_AT_FREEZE', `The frozen commit ${freeze.frozenCommit} is not an ancestor of HEAD ${head}`);
    }
    const code = codeChanges(git, freeze.frozenCommit, head);
    if (code.length) {
        fail('CODE_CHANGED', `Code, configs or data changed since the frozen commit (${code.length} paths): ` +
            code.slice(0, 10).join(', '));
    }
    return {freeze, head};
}

// ---------------------------------------------------------------------------------------------------------
// The out-of-sample gate (section 7 item 1; the coordinator's ruling of 2026-12-08, issue #525)
// ---------------------------------------------------------------------------------------------------------

const HEX40 = /^[0-9a-f]{40}$/;

/** Refuse unless `commit` is an ancestor of HEAD and only ALLOWED_CHANGES differ between them (the same code). */
function sameCodeAsHead(git, commit, head, what) {
    try {
        git(['merge-base', '--is-ancestor', commit, head]);
    } catch (error) {
        fail('SCORE_COMMIT_MISMATCH', `${what} ${commit} is not an ancestor of HEAD ${head}`);
    }
    const code = codeChanges(git, commit, head);
    if (code.length) {
        fail('SCORE_COMMIT_MISMATCH', `Code, configs or data changed since ${what} ${commit} (${code.length} ` +
            `paths): ${code.slice(0, 10).join(', ')}`);
    }
}

/**
 * Refuse unless the committed futures-score.json of the `fsd-score` run shows the pooled out-of-sample result and A8
 * passed, and names the freeze block's frozen commit, dataset manifest sha256 and config sha256s. Reads no bar and
 * writes nothing; it runs before the guard call. Checks, in order:
 *   SCORE_MISSING        no file named, or it cannot be read;
 *   SCORE_NOT_COMMITTED  outside the records store (`recordsRoot`, issue #572), a symbolic link, under the command's
 *                        own outputs, or not tracked by the store's git (`recordsGit`); the store's clean and hash
 *                        checks (requireRecords) make a tracked file the committed one;
 *   SCORE_INVALID        not a futures score, or written before the score command recorded verdicts and provenance;
 *   SCORE_INVALID        also a record that names no Node version (`provenance.node_version`, issue #537);
 *   SCORE_NODE_MISMATCH  the score ran on another Node version than this run (`process.version`); both are named;
 *   SCORE_FAILED         a pooled criterion other than A8 failed, or the inputs did not verify;
 *   SCORE_A8_FAILED      A8 failed for an instrument;
 *   SCORE_FAILED         the record's overall status is not `pass` (a record that contradicts itself);
 *   SCORE_COMMIT_MISMATCH  another frozen commit, a dirty tree at the score, or a score commit whose code differs from
 *                        HEAD's (not an ancestor, or a path outside ALLOWED_CHANGES differs); the same for every
 *                        commit the ledger records for the trials the score read, each of which must be clean;
 *   SCORE_MANIFEST_MISMATCH  another dataset manifest sha256 (or none: the test runs named more than one);
 *   SCORE_CONFIG_MISMATCH  another config sha256 for a cell, or a cell's walk-forward not run from its config;
 *   SCORE_LEDGER_CHANGED  the trial ledger at HEAD does not verify, or is not the ledger the score read (its N and V
 *                        could differ).
 * @returns {{file: string, sha256: string, id: ?string}}
 */
function checkScore({file, repoRoot, freeze, head, git, trialsDir, recordsRoot = repoRoot, recordsGit = git}) {
    if (file === undefined) {
        fail('SCORE_MISSING', 'Name the committed futures-score.json of the fsd-score run: --score <file> ' +
            '(section 7 item 1: the holdout is read only if the pooled out-of-sample result passed)');
    }
    const rel = path.relative(recordsRoot, file).split(path.sep).join('/');
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        fail('SCORE_MISSING', `Cannot read the score record ${rel} (${error.code || error.message})`);
    }
    if (rel === '' || rel.startsWith('../') || path.isAbsolute(rel) || isAllowed(OWN_OUTPUTS, rel) ||
        fs.lstatSync(file).isSymbolicLink()) {
        fail('SCORE_NOT_COMMITTED', `The score record ${rel} must be a committed file of the records store (not ` +
            `a symbolic link), outside ${OWN_OUTPUTS.join(' and ')}`);
    }
    try {
        recordsGit(['ls-files', '--error-unmatch', '--', rel]);
    } catch (error) {
        fail('SCORE_NOT_COMMITTED', `The score record ${rel} is not committed (the records store's git does not ` +
            'track it); commit it in the store and publish the hashes');
    }
    let r;
    try {
        r = JSON.parse(text);
    } catch (error) {
        fail('SCORE_INVALID', `The score record ${rel} is not JSON`);
    }
    const shaped = r !== null && typeof r === 'object' && r.kind === 'futures_score' && Array.isArray(r.failed) &&
        Array.isArray(r.a8) && r.pooled && Array.isArray(r.pooled.failed) && r.verdicts && r.provenance;
    if (!shaped) {
        fail('SCORE_INVALID', `The score record ${rel} is not a futures score with verdicts and provenance ` +
            '(scripts/eval/futures-score.js, issue #525)');
    }
    const nodeVersion = r.provenance.node_version;
    if (typeof nodeVersion !== 'string' || nodeVersion === '') {
        fail('SCORE_INVALID', `The score record ${rel} records no Node version (provenance.node_version, ` +
            'issue #537): score again');
    }
    if (nodeVersion !== process.version) {
        fail('SCORE_NODE_MISMATCH', `The score ran on Node ${nodeVersion}, this run is on Node ` +
            `${process.version}: the score and the holdout read run on the same Node (issue #537)`);
    }
    const pooledFailed = r.pooled.failed.filter((id) => id !== 'A8');
    if (r.status === 'input_error' || r.verdicts.pooled !== 'pass' || pooledFailed.length) {
        fail('SCORE_FAILED', `The pooled out-of-sample result did not pass (status ${r.status}, failed: ` +
            `${pooledFailed.join(', ') || 'none listed'}): the holdout stays unread (section 7 item 1)`);
    }
    const a8Failed = r.a8.filter((x) => !x || x.pass !== true).map((x) => (x && x.instrument) || '?');
    if (r.verdicts.a8 !== 'pass' || r.a8.length !== futuresScore.ROOTS.length || a8Failed.length) {
        fail('SCORE_A8_FAILED', `A8 did not pass for every instrument (failed: ${a8Failed.join(', ') || 'none ' +
            `listed, ${r.a8.length} of ${futuresScore.ROOTS.length} instruments`}): the holdout stays unread`);
    }
    if (r.status !== 'pass' || r.passes !== true || r.failed.length || r.verdicts.decides !== 'pass') {
        fail('SCORE_FAILED', `The score record ${rel} does not say pass overall (status ${r.status}, failed: ` +
            `${r.failed.join(', ') || 'none'})`);
    }
    const p = r.provenance;
    if (p.frozen_commit !== freeze.frozenCommit) {
        fail('SCORE_COMMIT_MISMATCH', `The score names frozen commit ${p.frozen_commit}, the freeze block ` +
            `${freeze.frozenCommit}` + (p.frozen_commit === null ? ` (${p.freeze_error || 'no freeze block'}): ` +
            'run the score after the freeze PR merges' : ''));
    }
    if (typeof p.commit !== 'string' || !HEX40.test(p.commit) || p.tree_clean !== true) {
        fail('SCORE_COMMIT_MISMATCH', 'The score was not computed at one commit with a clean tree (commit ' +
            `${p.commit}, tree_clean ${p.tree_clean})`);
    }
    sameCodeAsHead(git, p.commit, head, 'the score commit');
    if (!Array.isArray(p.trial_code) || p.trial_code.length === 0) {
        fail('SCORE_COMMIT_MISMATCH', 'The score does not name the commits its trials ran on (trial_code)');
    }
    for (const t of p.trial_code) {
        if (!t || t.dirty !== false || typeof t.commit !== 'string' || !HEX40.test(t.commit)) {
            fail('SCORE_COMMIT_MISMATCH', `The score's trial_code entry ${JSON.stringify(t)} is not a clean ` +
                'commit: every trial the score read must run on a clean tree');
        }
        sameCodeAsHead(git, t.commit, head, `the trial commit (${t.trials} trials)`);
    }
    if (p.dataset_manifest_sha256 !== freeze.manifestSha256) {
        fail('SCORE_MANIFEST_MISMATCH', `The score names dataset manifest sha256 ${p.dataset_manifest_sha256}, the ` +
            `freeze block ${freeze.manifestSha256}`);
    }
    const ledger = trialsLib.loadLedgers(trialsDir);
    if (!ledger.ok) fail('SCORE_LEDGER_CHANGED', `The trial ledger does not verify: ${ledger.error}`);
    const now = futuresScore.ledgerFingerprint(ledger);
    if (p.ledger_sha256 !== now) {
        fail('SCORE_LEDGER_CHANGED', `The score read the ledger ${p.ledger_sha256} (N ${p.ledger_n}); the ledger at ` +
            `HEAD is ${now}: N and V may differ, so score again`);
    }
    for (const cell of futuresScore.CELLS) {
        const listed = freeze.configs.get(configFile(cell.key));
        const scored = p.config_sha256 ? p.config_sha256[cell.key] : undefined;
        if (scored !== listed) {
            fail('SCORE_CONFIG_MISMATCH', `The score names sha256 ${scored} for ${configFile(cell.key)}, the freeze ` +
                `block ${listed}`);
        }
        if (!p.config_matches_walk_forward || p.config_matches_walk_forward[cell.key] !== true) {
            fail('SCORE_CONFIG_MISMATCH', `The score does not show that the ${cell.key} walk-forward was run from ` +
                `${configFile(cell.key)}`);
        }
    }
    return {file: rel, sha256: sha256(text), id: typeof r.id === 'string' ? r.id : null};
}

/**
 * What the recompute compares with the committed record (issue #529): every figure the gate relies on, the inputs each
 * cell read (ids and sha256s of its walk-forward, doubled-cost output, log, trials and dataset), and the provenance
 * that the inputs alone decide. `commit`, `tree_clean` and `dirty_count` describe the score's own run and are checked
 * against HEAD by `checkScore` instead.
 */
const RECOMPUTED = Object.freeze([
    ['status', (r) => r.status], ['passes', (r) => r.passes], ['failed', (r) => r.failed],
    ['verdicts', (r) => r.verdicts], ['a8', (r) => r.a8.map((x) => ({instrument: x.instrument, pass: x.pass,
        value: x.value, detail: x.detail}))],
    ['pooled.failed', (r) => r.pooled.failed], ['pooled.trades', (r) => r.pooled.trades],
    ['pooled.total_r', (r) => r.pooled.total_r],
    ['pooled.criteria', (r) => r.pooled.criteria.map((c) => ({id: c.id, pass: c.pass, value: c.value}))],
    ['instruments', (r) => r.instruments.map((g) => ({label: g.label, trades: g.trades, total_r: g.total_r,
        failed: g.failed}))],
    ['inputs', (r) => r.inputs],
    ...['trial_code', 'ledger_sha256', 'ledger_n', 'dataset_manifest_sha256', 'config_sha256',
        'config_matches_walk_forward', 'frozen_commit'].map((k) => [`provenance.${k}`, (r) => r.provenance[k]]),
]);

/** A field of a record, or why it cannot be read (a record edited out of shape then differs, never throws). */
function pickField(pick, r) {
    try {
        return pick(r);
    } catch (error) {
        return {unreadable: messageOf(error)};
    }
}

/** JSON with sorted keys, after a JSON round trip (so a parsed record and a computed one compare alike). */
function canonical(value) {
    const sort = (x) => (Array.isArray(x) ? x.map(sort) : x !== null && typeof x === 'object' ?
        Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort(x[k])])) : x);
    const text = JSON.stringify(value);
    return text === undefined ? 'undefined' : JSON.stringify(sort(JSON.parse(text)));
}

const RELATIVE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0\\]+$/;

/** The cells the committed record names (`provenance.cells`), as scoreFuturesCells takes them, inside the store. */
function recordedCells(r, rel, recordsRoot) {
    const cells = r.provenance.cells;
    const keys = futuresScore.CELLS.map((c) => c.key);
    // The six cells, each once, in the order the score command was given them (it takes any order)
    const ok = Array.isArray(cells) && cells.length === keys.length && keys.every((k) => cells.filter((c) => c &&
        c.cell === k).length === 1) && cells.every((c) => ['walk_forward', 'costs2x', 'log'].every((k) =>
        typeof c[k] === 'string' && RELATIVE_PATH.test(c[k])) &&
        (c.config12 === null || /^[0-9a-f]{12}$/.test(String(c.config12))));
    if (!ok) {
        fail('SCORE_INVALID', `The score record ${rel} does not name the six cells' inputs inside the records ` +
            'store (provenance.cells, issue #529): score again with this code, with the walk-forward folders, ' +
            'doubled-cost outputs and logs under the store');
    }
    return cells.map((c) => Object.assign({cell: c.cell, walkForward: path.join(recordsRoot, c.walk_forward),
        costs2x: path.join(recordsRoot, c.costs2x), log: path.join(recordsRoot, c.log)},
    c.config12 === null ? {} : {config12: c.config12}));
}

/**
 * Score the recorded cells again, with the score command's own code path (futuresscore.js `scoreWithRecord`) and the
 * trial ledger at HEAD, and refuse on any difference from the committed record (the coordinator's ruling of
 * 2026-12-08, issue #529). It runs after `checkScore` and before the guard call. It reads the research-window artifacts
 * the score read (each cell's walk-forward folder, doubled-cost output and log, the ledger) and the 1-minute bars of
 * the test windows through the research guard, which refuses any bar at or after the boundary; no holdout bar.
 *   SCORE_INVALID            the record names no cell inputs, or one outside the repository;
 *   SCORE_RECOMPUTE_FAILED   the inputs cannot be scored again (a folder, log or trial missing or changed);
 *   SCORE_RECOMPUTE_MISMATCH a compared field differs; the message names each one.
 * @param {{file: string, sha256: string}} score  as checkScore returned it
 * @returns {{fields: number}} how many fields matched
 */
function recomputeScore({score, repoRoot, docText, git, trialsDir, rescore, scoreOptions, recordsRoot = repoRoot}) {
    const text = fs.readFileSync(path.join(recordsRoot, score.file), 'utf8');
    if (sha256(text) !== score.sha256) {
        fail('SCORE_RECOMPUTE_MISMATCH', `The score record ${score.file} changed after it was checked`);
    }
    const r = JSON.parse(text);
    const specs = recordedCells(r, score.file, recordsRoot);
    let again;
    try {
        again = rescore(specs, Object.assign({trialsDir}, scoreOptions),
            {git, repoRoot, docText, parseFreeze: parseHoldoutFreeze, recordsRoot});
    } catch (error) {
        fail('SCORE_RECOMPUTE_FAILED', `The recorded inputs cannot be scored again (${messageOf(error)}): the ` +
            'holdout stays unread');
    }
    const pairs = RECOMPUTED.map(([name, pick]) => [name, canonical(pickField(pick, r)),
        canonical(pickField(pick, again))]);
    const differ = pairs.filter(([, committed, recomputed]) => committed !== recomputed);
    if (differ.length) {
        const brief = (t) => (t.length > 160 ? `${t.slice(0, 157)}...` : t);
        fail('SCORE_RECOMPUTE_MISMATCH', `The committed score record ${score.file} is not what the score command ` +
            `computes from its inputs and the ledger at HEAD; differs: ` + differ.map(([name, committed, recomputed]) =>
            `${name} (committed ${brief(committed)}, recomputed ${brief(recomputed)})`).join('; '));
    }
    return {fields: RECOMPUTED.length};
}

// ---------------------------------------------------------------------------------------------------------
// The holdout sets and the cells
// ---------------------------------------------------------------------------------------------------------

/**
 * The holdout parameter set of each cell, from the file the results PR commits: a JSON object with exactly the six
 * cell keys, each a candidate id (`c01` ...) or null (the cell has no holdout set, section 4).
 */
function readSets(file) {
    let text;
    try {
        text = fs.readFileSync(file, 'utf8');
    } catch (error) {
        fail('BAD_SETS', `Cannot read the holdout sets file ${file} (${error.code || error.message})`);
    }
    let raw;
    try {
        raw = JSON.parse(text);
    } catch (error) {
        fail('BAD_SETS', 'The holdout sets file is not JSON');
    }
    const keys = futuresScore.CELLS.map((c) => c.key);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw) ||
        Object.keys(raw).sort().join() !== keys.slice().sort().join()) {
        fail('BAD_SETS', `The holdout sets file must name exactly the six cells: ${keys.join(', ')}`);
    }
    for (const key of keys) {
        if (raw[key] !== null && !(typeof raw[key] === 'string' && CANDIDATE_RE.test(raw[key]))) {
            fail('BAD_SETS', `The holdout set of ${key} must be a candidate id such as c01, or null`);
        }
    }
    return {sets: raw, sha256: sha256(text)};
}

/**
 * Each cell: its config's sha256 (checked against the freeze block), and for a cell with a set the run config over
 * the window (the walk-forward base, the candidate's overrides, the window's times).
 */
function resolveCells({freeze, sets, configDir, window, run}) {
    return futuresScore.CELLS.map((cell) => {
        const file = path.join(configDir, `fsd-${cell.key}.walkforward.json`);
        let bytes;
        try {
            bytes = fs.readFileSync(file);
        } catch (error) {
            fail('CONFIG_NOT_FROZEN', `Cannot read ${configFile(cell.key)} (${error.code || error.message})`);
        }
        const hash = sha256(bytes);
        if (freeze.configs.get(configFile(cell.key)) !== hash) {
            fail('CONFIG_NOT_FROZEN', `${configFile(cell.key)} has sha256 ${hash}, not the one the freeze block lists`);
        }
        const candidate = sets[cell.key];
        if (candidate === null) return {key: cell.key, root: cell.root, sha256: hash, candidate: null};
        const wfConfig = wf.normaliseConfig(JSON.parse(bytes.toString('utf8')));
        const set = wfConfig.candidates.find((c) => c.id === candidate);
        if (!set) fail('BAD_SETS', `${configFile(cell.key)} has no parameter set ${candidate}`);
        const config = run.normaliseConfig(Object.assign({}, wfConfig.base, set.overrides,
            {from: iso(window.from), to: iso(window.to)}));
        return {key: cell.key, root: cell.root, sha256: hash, candidate, config};
    });
}

/**
 * The load range of a cell (the engine's warm-up, as a futures run takes it) and a check of the data's start. The
 * dataset's calendar overlay is checked against `overlayRecords` (`{recordsDir, hashFile}`: the store the read is
 * logged to and the public hash file it was checked against; issue #571).
 */
function checkData(cell, manifestSha256, deps, overlayRecords = {}) {
    const {dataset, root} = cell.config.cmeFutures;
    let text;
    try {
        text = fs.readFileSync(path.join(dataset, 'manifest.json'));
    } catch (error) {
        fail('MANIFEST_NOT_FROZEN', `${cell.key}: cannot read the dataset manifest.json (${error.code})`);
    }
    if (sha256(text) !== manifestSha256) {
        fail('MANIFEST_NOT_FROZEN', `${cell.key}: the dataset manifest.json is not the one the freeze block names`);
    }
    // The dataset's private calendar overlay, checked against its salted digest before the read opens (issue #571)
    try {
        loadCalendarOverlay(dataset, overlayRecords);
    } catch (error) {
        if (error instanceof CalendarOverlayError) fail(error.code, `${cell.key}: ${error.message}`);
        throw error;
    }
    const range = futuresRun.loadRange(warmupStart(Date.parse(cell.config.from), cell.config.timeframes,
        HistoricalDataConnector.VENUES.cme));
    const first = deps.dataStartMs({dataset, root, before: range.loadFrom});
    if (!finite(first) || first > range.need) {
        fail('DATA_TOO_SHORT', `${cell.key}: warm-up data too short: the run needs 1-minute data from ` +
            `${iso(range.need)}, the data starts at ${finite(first) ? iso(first) : 'nowhere'}`);
    }
    return range;
}

// ---------------------------------------------------------------------------------------------------------
// Attempts: what the access log and the records allow (the ruling), pure
// ---------------------------------------------------------------------------------------------------------

const filesOf = (recordDir, out, attempt) => ({
    record: path.join(recordDir, `${attempt}.record.json`), emitted: path.join(recordDir, `${attempt}.emitted`),
    result: path.join(recordDir, `${attempt}.result.json`), runs: path.join(out, attempt)});

/** What exists of an attempt: its record (parsed, or the text when it is not JSON), marker, result and run folders. */
function attemptFiles(recordDir, out, attempt) {
    const f = filesOf(recordDir, out, attempt);
    let record = null;
    let recordSha256 = null;
    if (fs.existsSync(f.record)) {
        const bytes = fs.readFileSync(f.record);
        recordSha256 = sha256(bytes);
        const text = bytes.toString('utf8');
        try {
            record = JSON.parse(text);
        } catch (error) {
            record = {status: 'unreadable'};
        }
    }
    return {record, recordSha256, emitted: fs.existsSync(f.emitted), result: fs.existsSync(f.result),
        runs: fs.existsSync(f.runs)};
}

/**
 * The access log's lines under the approval id, with their hashes: reads (allowed guard calls), re-run causes and
 * emission-begin lines (issue #541: the attempt is about to create its marker, so its output has begun).
 */
function logState(evalDir) {
    const file = path.join(evalDir, guard.LOG_FILE);
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const check = guard.checkFuturesLogText(text);
    if (!check.ok) fail('LOG_BROKEN', `The futures access log does not verify: ${check.error}`);
    const lines = text === '' ? [] : text.slice(0, -1).split('\n');
    const entries = lines.map((line) => Object.assign(JSON.parse(line), {sha256: sha256(line)}))
        .filter((e) => e.approvalId === APPROVAL_ID);
    return {reads: entries.filter((e) => e.event === undefined),
        causes: entries.filter((e) => e.event !== undefined && e.event !== EMISSION_BEGIN),
        begins: entries.filter((e) => e.event === EMISSION_BEGIN), head: check.head, count: check.count};
}

/** What exists of both attempts. */
const bothAttempts = (o) => ({a1: attemptFiles(o.recordDir, o.out, ATTEMPTS[0]),
    a2: attemptFiles(o.recordDir, o.out, ATTEMPTS[1])});

/**
 * Refuse a chain whose emission-begin lines make no sense: one for an attempt that is not ours, one whose attempt has
 * no read line, or one that comes before its attempt's read line.
 */
function assertBeginsConsistent(log) {
    for (const begin of log.begins || []) {
        const read = log.reads[ATTEMPTS.indexOf(begin.attempt)];
        if (read === undefined || begin.seq < read.seq) {
            fail('LOG_INCONSISTENT', `The access log holds an emission-begin line (log line ${begin.seq}) for ` +
                `${begin.attempt}, which has no read line before it`);
        }
    }
}

/** True when an attempt left anything beyond a `pending` record (written before its guard call). */
const started = (f) => (f.record !== null && f.record.status !== 'pending') || f.emitted || f.result || f.runs;

/**
 * Whether the first attempt may be followed by the one re-run: it read (its record names the log's read line) and
 * emitted nothing (no emission-begin line in the access log, no marker, no result file, no run folder, and its record
 * stopped before emission). The chain is checked first: a line there stands whatever the files say.
 * @param {Object} a1      the first attempt's files (attemptFiles)
 * @param {Object} read    the access log's read line of the first attempt
 * @param {Object} [begin] the access log's emission-begin line for the first attempt, when it holds one
 * @returns {?string} null when it may, else why not
 */
function rerunBlocker(a1, read, begin) {
    if (begin) {
        return `the access log holds the emission-begin line of fsd-holdout-a1 (log line ${begin.seq}): its output ` +
            'began, whatever its record, marker, result file and run folders say';
    }
    if (a1.record === null) {
        return 'the access log holds a read under the approval id, but the record of fsd-holdout-a1 is missing, so ' +
            'nothing shows it emitted nothing';
    }
    if (!a1.record.access_log || a1.record.access_log.read_line_sha256 !== read.sha256) {
        return 'the record of fsd-holdout-a1 does not name the read line of the access log';
    }
    if (a1.emitted) return 'fsd-holdout-a1 wrote its emission marker: a trade, R or metric may have been seen';
    if (a1.result) return 'fsd-holdout-a1 wrote its result file';
    if (a1.runs) return 'fsd-holdout-a1 saved its run folders';
    if (a1.record.emitted !== false || !RERUNNABLE.includes(a1.record.status)) {
        return `the record of fsd-holdout-a1 has status ${a1.record.status}: it emitted, so it is final`;
    }
    return null;
}

/**
 * Which attempt may read now, or a refusal, from the access log and the attempts' files (the ruling, item by item).
 * @param {{reads: Array, causes: Array}} log  as logState
 * @param {{a1: Object, a2: Object}} files     as attemptFiles
 * @returns {{attempt: string, previous?: Object, cause?: Object}}
 */
function decideAttempt(log, files) {
    const [a1, a2] = ATTEMPTS;
    if (log.reads.length >= 2 || started(files.a2) || log.causes.length >= 2) {
        fail('THIRD_READ', 'The holdout was read and re-read (or a re-run started): a third read is always refused');
    }
    if (log.reads.length === 0) {
        assertBeginsConsistent(log);
        if (log.causes.length) fail('LOG_INCONSISTENT', 'The access log holds a re-run cause but no read');
        if (started(files.a1)) {
            fail('RECORD_MISMATCH', `Files of ${a1} exist but the access log holds no read under the approval id`);
        }
        return {attempt: a1};
    }
    assertBeginsConsistent(log);
    const read = log.reads[0];
    const begin = (log.begins || []).find((b) => b.attempt === a1);
    const blocker = rerunBlocker(files.a1, read, begin);
    // The chain outranks every file: once emission began, nothing else decides, and no cause or pin matters
    if (begin) fail('READ_SPENT', `The holdout was read (log line ${read.seq}) and is final: ${blocker}`);
    if (log.causes.length === 0) {
        if (blocker) fail('READ_SPENT', `The holdout was read (log line ${read.seq}) and is final: ${blocker}`);
        fail('CAUSE_NOT_LOGGED', `The holdout was read once (log line ${read.seq}) and emitted nothing. A re-run ` +
            `(${a2}) is allowed only after its cause is logged: --log-rerun-cause "<cause>"`);
    }
    const cause = log.causes[0];
    if (cause.event !== 'rerun-cause' || cause.attempt !== a2 || cause.seq < read.seq) {
        fail('LOG_INCONSISTENT', `The re-run cause (log line ${cause.seq}) does not follow the read for ${a2}`);
    }
    // The cause line pinned the first attempt's record as it stood when the cause was logged. Any edit of it since
    // (or a deleted marker that only an edited record explains) no longer matches, whatever the record now says.
    if (typeof cause.record_sha256 !== 'string') {
        fail('RECORD_CHANGED', `The re-run cause (log line ${cause.seq}) does not pin the record of ${a1}: no re-run`);
    }
    if (files.a1.recordSha256 !== cause.record_sha256) {
        fail('RECORD_CHANGED', `The record of ${a1} is not the one the re-run cause pinned (log line ${cause.seq}, ` +
            `sha256 ${cause.record_sha256}; now ${files.a1.recordSha256}): it changed after the cause was logged`);
    }
    if (blocker) fail('READ_SPENT', `The holdout was read (log line ${read.seq}) and is final: ${blocker}`);
    return {attempt: a2, previous: files.a1.record, cause};
}

/** A re-run uses what the first attempt used: frozen commit, code, dataset manifest, configs, sets and score record. */
function assertSameInputs(previous, now, git) {
    const differ = (what) => fail('INPUTS_CHANGED', `The re-run must use the first attempt's ${what}`);
    if (previous.frozen_commit !== now.frozenCommit) differ('frozen commit');
    try {
        git(['merge-base', '--is-ancestor', previous.commit, now.head]);
    } catch (error) {
        differ(`commit (${previous.commit} is not an ancestor of HEAD)`);
    }
    if (codeChanges(git, previous.commit, now.head).length) differ(`code (commit ${previous.commit})`);
    if (previous.dataset_manifest_sha256 !== now.manifestSha256) differ('dataset manifest sha256');
    if (JSON.stringify(previous.config_sha256) !== JSON.stringify(now.configSha256)) differ('config hashes');
    if (previous.preregistration_sha256 !== now.docSha256) differ('pre-registration (sha256)');
    if (previous.sets_sha256 !== now.setsSha256) differ('holdout sets');
    if (previous.score_sha256 !== now.scoreSha256) differ('score record');
}

// ---------------------------------------------------------------------------------------------------------
// The holdout checks (section 7 item 3), pure
// ---------------------------------------------------------------------------------------------------------

/** The trades that count: entered at or after the window start (the boundary) and before its end, with an R. */
function countedTrades(trades, window) {
    return trades.filter((t) => finite(t.entry_ms) && t.entry_ms >= window.from && t.entry_ms < window.to &&
        finite(t.exit_ms) && finite(t.r_multiple));
}

/**
 * H1 to H5 of the pooled figures. A check that cannot be computed does not hold, with the reason.
 * @param {Object} f  {meanR, sharpe, maxDrawdown, randomMedian, halts, errors}
 */
function evaluateChecks(f) {
    const errors = f.errors || {};
    const check = (id, threshold, value, pass, why) => ({id, threshold, value: finite(value) ? value : null,
        pass: pass === true, reason: pass === true ? null : why});
    return [
        check('H1', 'pooled mean R above 0', f.meanR, finite(f.meanR) && f.meanR > 0,
            finite(f.meanR) ? `mean R ${f.meanR} is not above 0` : `not computable: ${errors.trades || 'no trade'}`),
        check('H2', "the combined account's Sharpe ratio above 0", f.sharpe, finite(f.sharpe) && f.sharpe > 0,
            finite(f.sharpe) ? `Sharpe ratio ${f.sharpe} is not above 0` :
                `not computable: ${errors.risk || 'the Sharpe ratio is not defined'}`),
        check('H3', `the combined account's maximum drawdown at most ${MAX_DRAWDOWN * 100}%`, f.maxDrawdown,
            finite(f.maxDrawdown) && f.maxDrawdown <= MAX_DRAWDOWN,
            finite(f.maxDrawdown) ? `maximum drawdown ${f.maxDrawdown} is above ${MAX_DRAWDOWN}` :
                `not computable: ${errors.risk || 'no daily equity'}`),
        check('H4', 'pooled mean R above the random-entry median (primary model)', f.meanR,
            finite(f.meanR) && finite(f.randomMedian) && f.meanR > f.randomMedian,
            finite(f.meanR) && finite(f.randomMedian) ? `mean R ${f.meanR} is not above the random-entry median ` +
                `${f.randomMedian}` : `not computable: ${errors.baselines || errors.trades || 'no baseline'}`),
        check('H5', 'no halt in any cell', Array.isArray(f.halts) ? f.halts.length : null,
            Array.isArray(f.halts) && f.halts.length === 0,
            Array.isArray(f.halts) ? `halted: ${f.halts.map((h) => `${h.cell} ${h.limit}`).join(', ')}` :
                'not computable: the halt record could not be read'),
    ];
}

/**
 * The pooled holdout result, in the order of section 7 item 3: not run (no cell has a set, or a cell did not
 * finish); too few trades to tell (fewer than 30 pooled trades, checked first); consistent when H1 to H5 all hold;
 * inconsistent otherwise.
 */
function classify(f) {
    if (f.status === 'not_run') return {result: 'not run', failed: [], trades: null, reason: f.reason, checks: []};
    const checks = evaluateChecks(f);
    const failed = checks.filter((c) => !c.pass).map((c) => c.id);
    if (!(f.trades >= MIN_TRADES)) {
        return {result: 'too few trades to tell', failed, trades: f.trades,
            reason: `${f.trades} pooled holdout trades, fewer than ${MIN_TRADES}`, checks};
    }
    return {result: failed.length ? 'inconsistent' : 'consistent', failed, trades: f.trades, reason: null, checks};
}

// ---------------------------------------------------------------------------------------------------------
// The figures (after the emission marker, inside the read)
// ---------------------------------------------------------------------------------------------------------

/** Trades, R and halts per instrument (its two cells together): printed, they decide nothing (section 7 item 3). */
function perInstrument(cells) {
    return futuresScore.ROOTS.map((root) => {
        const own = cells.filter((c) => c.root === root);
        const rs = own.flatMap((c) => c.counted.map((t) => t.r_multiple));
        return {root, cells: own.map((c) => c.key), trades: rs.length, total_r: sum(rs),
            mean_r: rs.length ? sum(rs) / rs.length : null, halts: own.flatMap((c) => c.halts).length};
    });
}

/**
 * H1 to H5 pooled from the finished cells' run folders. Never throws: a figure that cannot be computed is an error,
 * and its check does not hold. Every bar is read through the guard, inside the open read.
 */
function gatherFigures(finished, window, deps, seeds) {
    const f = {status: 'finished', errors: {}, trades: 0, total_r: null, meanR: null, randomMedian: null,
        randomP95: null, sharpe: null, maxDrawdown: null, halts: [], cells: [], instruments: []};
    const cells = [];
    for (const c of finished) {
        const halts = c.halt ? [{cell: c.key, limit: c.halt.limit, at: c.halt.at || null}] : [];
        f.halts.push(...halts);
        const cell = {key: c.key, root: c.root, candidate: c.candidate, dir: c.dir, halts, counted: [],
            entered_before: 0};
        try {
            const read = deps.runTrades(c.dir);
            if (!read.check.ok) throw new Error(read.check.detail);
            cell.counted = countedTrades(read.trades, window);
            cell.entered_before = read.trades.filter((t) => finite(t.entry_ms) && t.entry_ms < window.from).length;
        } catch (error) {
            f.errors.trades = `${c.key}: ${messageOf(error)}`;
        }
        cells.push(cell);
    }
    const rs = cells.flatMap((c) => c.counted.map((t) => t.r_multiple));
    f.trades = rs.length;
    if (!f.errors.trades && rs.length) {
        f.total_r = sum(rs);
        f.meanR = f.total_r / rs.length;
    }
    if (!f.errors.trades && rs.length) {
        try {
            const inputs = cells.filter((c) => c.counted.length).map((c, i) => {
                const manifest = JSON.parse(fs.readFileSync(path.join(c.dir, 'manifest.json'), 'utf8'));
                const {bars, rolls} = deps.loadRunBars({config: manifest.config, manifest,
                    window: {from_ms: Date.parse(manifest.config.from), to_ms: Date.parse(manifest.config.to)}});
                return {fold: i + 1, bars, rolls, settings: deps.costSettings(manifest.config), trades: c.counted};
            });
            const random = deps.stitchRuns(deps.randomEntryPerRun(inputs, seeds), seeds).random_entry;
            f.randomMedian = random.expectancy_r.distribution.p50;
            f.randomP95 = random.expectancy_r.distribution.p95;
        } catch (error) {
            f.errors.baselines = messageOf(error);
        }
    }
    try {
        const series = finished.map((c) => {
            const seg = deps.readRun(c.dir, {}).segment;
            return {segments: [{from_ms: seg.from_ms, to_ms: seg.to_ms}], returns: seg.returns};
        });
        const m = RB.metricsOf(futuresScore.combineAccounts(series), DAYS_PER_YEAR);
        f.sharpe = m.sharpe.value;
        f.maxDrawdown = m.max_drawdown.value;
    } catch (error) {
        f.errors.risk = messageOf(error);
    }
    f.cells = cells.map((c) => ({key: c.key, candidate: c.candidate, trades: c.counted.length,
        total_r: sum(c.counted.map((t) => t.r_multiple)), entered_before_boundary_not_counted: c.entered_before,
        halts: c.halts}));
    f.instruments = perInstrument(cells);
    return f;
}

const num = (x, d = 4) => (finite(x) ? x.toFixed(d) : 'n/a');

/** The readable result: the pooled checks, then the per-instrument and per-cell figures (information only). */
function renderResult(doc) {
    const c = doc.classification;
    const failed = c.failed.length && c.result !== 'consistent' ? ` (failed: ${c.failed.join(', ')})` : '';
    const lines = [`# Futures holdout read ${doc.attempt_id}`, '',
        `Approval id \`${doc.approval_id}\`, commit \`${doc.commit}\`, window ${doc.window.from} to ${doc.window.to}.`,
        '', `## Pooled: ${c.result}${failed}`, ''];
    if (c.result === 'not run') {
        lines.push(`Not run: ${c.reason}. The holdout is spent and is not read again.`, '');
        return lines.join('\n');
    }
    if (c.result === 'too few trades to tell') lines.push(`${c.reason}: the checks below are information only.`, '');
    lines.push('| Check | Value | Threshold | Result | Reason |', '|---|---|---|---|---|');
    for (const k of c.checks) {
        const verdict = k.pass ? 'holds' : 'FAILS';
        lines.push(`| ${k.id} | ${num(k.value)} | ${k.threshold} | ${verdict} | ${k.reason || ''} |`);
    }
    const f = doc.figures;
    lines.push('', `Pooled trades entered at or after the boundary: ${f.trades}. Random entry p50 ` +
        `${num(f.randomMedian)}, p95 ${num(f.randomP95)}.`, '', 'Per instrument (information only):', '',
    '| Instrument | Trades | Total R | Mean R | Halts |', '|---|---|---|---|---|');
    for (const i of f.instruments) {
        lines.push(`| ${i.root} | ${i.trades} | ${num(i.total_r)} | ${num(i.mean_r)} | ${i.halts} |`);
    }
    lines.push('', 'The holdout is now spent: it is not read again under this or any other approval id, and nothing ' +
        'here changes a parameter, a criterion or a sentence of the pre-registration (section 7 item 4).', '');
    return lines.join('\n');
}

// ---------------------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------------------

/**
 * The options of a guard call: the store (`recordsDir`, so the access log goes to `<records-dir>/eval/`), and the test
 * seams the guard honours only inside a Jest run.
 */
const guardOptions = (o, head) => Object.assign({docPath: o.docPath, evalDir: o.evalDir, now: o.now().toISOString(),
    commitSha: head}, o.records.store ? {recordsDir: o.records.root} : {});

/** Write a JSON file in one step (write a temporary file, then rename it). */
function writeJsonAtomic(file, doc) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    fs.renameSync(tmp, file);
}

/**
 * Take `<recordDir>/.holdout.lock` (O_EXCL), so two invocations (a read, a re-run cause) cannot run at once. Returns
 * the release, which may be called more than once: the signal handler calls it before it exits.
 */
function takeCommandLock(recordDir) {
    fs.mkdirSync(recordDir, {recursive: true});
    const lock = path.join(recordDir, '.holdout.lock');
    let fd;
    try {
        fd = fs.openSync(lock, 'wx');
    } catch (error) {
        if (error.code === 'EEXIST') {
            fail('LOCKED', `${lock} exists: another holdout command is running, or one was killed. Confirm none ` +
                'runs, then trash the lock by hand and never commit it (docs/futures-holdout.md)');
        }
        throw error;
    }
    let held = true;
    return () => {
        if (!held) return;
        held = false;
        fs.closeSync(fd);
        fs.unlinkSync(lock);
    };
}

/** Route every console line into `buffer` until the returned function restores the console. */
function holdConsole(buffer) {
    const names = ['log', 'info', 'warn', 'error', 'debug'];
    const saved = names.map((n) => console[n]);
    names.forEach((n) => {
        console[n] = (...args) => buffer.push(`[${n}] ${args.map(String).join(' ')}`);
    });
    return () => names.forEach((n, i) => {
        console[n] = saved[i];
    });
}

/** Everything the command checks before it may read: the freeze, the tree, the sets, the configs, the data. */
function prepare(o, deps) {
    const docText = fs.readFileSync(o.docPath, 'utf8');
    const docSha256 = sha256(docText);
    const {freeze, head} = assertFrozen({docText, git: deps.git, ownOutputs: o.records.store ? [] : OWN_OUTPUTS});
    const score = checkScore({file: o.score, repoRoot: o.repoRoot, freeze, head, git: deps.git,
        trialsDir: o.trialsDir, recordsRoot: o.records.root, recordsGit: o.records.git});
    if (o.records.store) assertSetsCommitted(o.sets, o.records);
    const sets = readSets(o.sets);
    const cells = resolveCells({freeze, sets: sets.sets, configDir: o.configDir, window: o.window, run: deps.run});
    const ready = cells.filter((c) => c.candidate !== null);
    const overlayRecords = o.records.store ? {recordsDir: o.records.root,
        hashFile: path.join(o.repoRoot, records.HASH_FILE)} : {};
    const ranges = ready.map((c) => checkData(c, freeze.manifestSha256, deps, overlayRecords));
    const configSha256 = Object.fromEntries(cells.map((c) => [c.key, c.sha256]));
    // Last, as it is the slow one: the score again from its inputs and the ledger at HEAD (issue #529)
    recomputeScore({score, repoRoot: o.repoRoot, docText, git: deps.git, trialsDir: o.trialsDir,
        rescore: deps.rescore, scoreOptions: Object.assign({seeds: o.seeds}, o.scoreOptions),
        recordsRoot: o.records.root});
    return {freeze, head, docSha256, score, sets, cells, ready, ranges, configSha256};
}

/**
 * The holdout sets file must be a file the records store's git tracks (issue #572: the cells' selected parameter sets
 * come from the walk-forwards, so they are private), not a symbolic link and not under the command's own outputs.
 * SETS_NOT_COMMITTED otherwise.
 */
function assertSetsCommitted(file, rec) {
    const rel = path.relative(rec.root, file).split(path.sep).join('/');
    let tracked = rel !== '' && !rel.startsWith('../') && !path.isAbsolute(rel) && !isAllowed(OWN_OUTPUTS, rel);
    try {
        if (tracked) {
            tracked = !fs.lstatSync(file).isSymbolicLink();
            rec.git(['ls-files', '--error-unmatch', '--', rel]);
        }
    } catch (error) {
        tracked = false;
    }
    if (!tracked) {
        fail('SETS_NOT_COMMITTED', 'The holdout sets file must be a committed file of the records store (not a ' +
            `symbolic link), outside ${OWN_OUTPUTS.join(' and ')}`);
    }
}

/**
 * Where the records live. With a store (`--records-dir`, or FUTURES_RECORDS_DIR outside a Jest run): the store's
 * folders. Without one, inside a Jest run only, the scratch layout of the test seams (`evalDir`, `recordDir`, `out`,
 * with the repository root as the records root); otherwise `missing` holds the refusal `requireRecords` throws.
 */
function resolveRecords(options, s, repoRoot, git) {
    const inJest = Object.keys(seams({env: {}})).length > 0;
    const env = s.env || (inJest ? {} : process.env);
    let dir;
    try {
        dir = records.resolveRecordsDir(options.recordsDir, env);
    } catch (error) {
        if (s.evalDir !== undefined && s.recordDir !== undefined) {
            return {store: false, root: repoRoot, git, evalDir: s.evalDir, recordDir: s.recordDir,
                out: s.out || path.join(repoRoot, 'runs'),
                trialsDir: s.trialsDir || path.join(repoRoot, 'eval', 'trials')};
        }
        return {store: false, missing: error, root: null, git: null, evalDir: null, recordDir: null, out: null,
            trialsDir: null};
    }
    const p = records.storePaths(dir);
    return {store: true, dir, root: dir, git: records.storeGit(dir), evalDir: p.evalDir, recordDir: p.recordDir,
        out: p.runs, trialsDir: [s.trialsDir || path.join(repoRoot, 'eval', 'trials'), p.trialsDir]};
}

/**
 * The store's checks, before the lock and before anything is read or written (issue #572): the shape, a clean tree,
 * every record's sha256 and the store HEAD against the public hash file committed at HEAD
 * (recordsstore.verifyStore), and no record path tracked by the public repository. Each refuses with its own code.
 */
function requireRecords(o) {
    if (o.records.missing) throw o.records.missing;
    if (!o.records.store) return;
    const store = records.verifyStore(o.records.dir, {repoRoot: o.repoRoot, git: o.deps.git,
        storeGit: o.records.git});
    records.assertNoPublicRecords(o.deps.git);
    o.records.root = store.root;
    const p = records.storePaths(store.root);
    Object.assign(o, {evalDir: p.evalDir, recordDir: p.recordDir, out: p.runs});
    o.trialsDir = [o.trialsDir[0], p.trialsDir];
    // The named files as seen from the store's real path (its folder through symbolic links, the file itself not)
    const real = (f) => {
        try {
            return path.join(fs.realpathSync(path.dirname(f)), path.basename(f));
        } catch (error) {
            return f;
        }
    };
    if (o.score !== undefined) o.score = real(o.score);
    if (o.sets !== undefined) o.sets = real(o.sets);
}

function resolveOptions(options) {
    const s = seams(options);
    const repoRoot = s.repoRoot || path.resolve(__dirname, '..', '..');
    const window = s.window || HOLDOUT_WINDOW;
    if (!(window.from >= guard.FUTURES_BOUNDARY_MS && window.to > window.from)) {
        fail('BAD_WINDOW', 'The holdout window must start at or after the boundary and end after it starts');
    }
    const git = s.git || ((args) => execFileSync('git', args, {cwd: repoRoot, encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']}));
    const run = require('../../scripts/backtest/run');
    const stitched = require('./stitchedscore');
    const deps = Object.assign({git, run, replayInMemory: run.replayInMemory, writeReplay: run.writeReplay,
        dataStartMs: futuresRun.dataStartMs, runTrades: require('./score').runTrades,
        loadRunBars: require('./baselines').loadRunBars, costSettings: require('./baselines').costSettings,
        randomEntryPerRun: stitched.randomEntryPerRun, stitchRuns: stitched.stitchRuns,
        rescore: futuresScore.scoreWithRecord,
        readRun: require('./riskbar-read').readRun, process, exit: (code) => process.exit(code)}, s.deps);
    const rec = resolveRecords(options, s, repoRoot, git);
    return {repoRoot, window, deps, records: rec,
        sets: options.sets === undefined ? undefined : path.resolve(options.sets),
        score: options.score === undefined ? undefined : path.resolve(options.score),
        docPath: s.docPath || path.join(repoRoot, DOC_PATH), evalDir: rec.evalDir, recordDir: rec.recordDir,
        configDir: s.configDir || path.join(repoRoot, CONFIG_DIR), out: rec.out, now: s.now || (() => new Date()),
        seeds: s.seeds, trialsDir: rec.trialsDir, scoreOptions: s.scoreOptions,
        print: options.print || ((m) => process.stdout.write(`${m}\n`))};
}

/**
 * Log the cause of the one re-run in the access log, before the re-run (the ruling). Refused unless the first
 * attempt read and emitted nothing, and no cause is logged yet.
 * @param {{cause: string}} options  plus the test seams
 * @returns {Object} the log line
 */
function logRerunCause(options = {}) {
    const o = resolveOptions(options);
    const cause = options.cause;
    if (typeof cause !== 'string' || cause.trim() === '' || cause.length > CAUSE_MAX_LENGTH || /[\r\n]/.test(cause)) {
        fail('BAD_CAUSE', `The cause must be one line of 1 to ${CAUSE_MAX_LENGTH} characters`);
    }
    // The store first (issue #572), before the lock: a refusal leaves no lock, no line and no record
    requireRecords(o);
    // Under the command lock: a cause cannot be logged while an attempt still runs
    const release = takeCommandLock(o.recordDir);
    try {
        return logCause(o, cause);
    } finally {
        release();
    }
}

function logCause(o, cause) {
    const docText = fs.readFileSync(o.docPath, 'utf8');
    parseHoldoutFreeze(docText);
    const head = o.deps.git(['rev-parse', 'HEAD']).trim();
    const log = logState(o.evalDir);
    const files = bothAttempts(o);
    if (log.causes.length) fail('CAUSE_LOGGED', 'A re-run cause is already logged: there is one re-run at most');
    if (log.reads.length !== 1 || started(files.a2)) {
        fail(log.reads.length === 0 ? 'NO_READ' : 'THIRD_READ', `A re-run cause needs exactly one earlier read ` +
            `(the access log holds ${log.reads.length}) and no started re-run`);
    }
    assertBeginsConsistent(log);
    const blocker = rerunBlocker(files.a1, log.reads[0], log.begins.find((b) => b.attempt === ATTEMPTS[0]));
    if (blocker) fail('READ_SPENT', `No re-run is allowed: ${blocker}`);
    return guard.logRerunCause({approvalId: APPROVAL_ID, attempt: ATTEMPTS[1], cause,
        recordSha256: files.a1.recordSha256}, guardOptions(o, head));
}

/**
 * Run the futures holdout read (section 7): the first attempt, or the one re-run the ruling allows.
 * @param {Object} options
 * @param {string} options.sets   the holdout sets file the results PR committed (see readSets)
 * @param {string} options.score  the futures-score.json the results PR committed (see checkScore)
 * @param {function(string): void} [options.print]
 * The other options (`repoRoot`, `docPath`, `evalDir`, `recordDir`, `configDir`, `out`, `window`, `git`, `now`,
 * `deps`, `seeds`, `trialsDir`, `scoreOptions`) are test seams, honoured only inside a Jest run.
 * @returns {Promise<{doc: Object, text: string}>}
 */
async function runFuturesHoldout(options = {}) {
    const o = resolveOptions(options);
    if (o.sets === undefined) fail('BAD_SETS', 'Name the holdout sets file: --sets <file>');
    // The store first (issue #572), before the lock: a refusal leaves no lock, no line and no record
    requireRecords(o);
    const release = takeCommandLock(o.recordDir);
    try {
        return await readOnce(o, release);
    } finally {
        release();
    }
}

/**
 * Check the freeze block the way the read will, without reading anything (for the freeze PR before it merges): the
 * guard's rules plus the dataset manifest and config lines. Returns {frozenCommit, manifestSha256, configs}.
 */
function checkFreeze(options = {}) {
    const o = resolveOptions(options);
    const freeze = parseHoldoutFreeze(fs.readFileSync(o.docPath, 'utf8'));
    return {frozenCommit: freeze.frozenCommit, manifestSha256: freeze.manifestSha256,
        configs: Object.fromEntries(freeze.configs)};
}

async function readOnce(o, release) {
    const deps = o.deps;
    const log = (m) => o.print(`[futures-holdout] ${m}`);
    // Up to the guard call nothing is read and only a `pending` record is written: a refusal never spends the read.
    const p = prepare(o, deps);
    const files = bothAttempts(o);
    const before = logState(o.evalDir);
    const decision = decideAttempt(before, files);
    if (decision.previous) {
        assertSameInputs(decision.previous, {frozenCommit: p.freeze.frozenCommit, head: p.head,
            manifestSha256: p.freeze.manifestSha256, configSha256: p.configSha256, setsSha256: p.sets.sha256,
            docSha256: p.docSha256, scoreSha256: p.score.sha256},
        deps.git);
    }
    const attempt = decision.attempt;
    const paths = filesOf(o.recordDir, o.out, attempt);
    const range = p.ready.length ? {from: Math.min(...p.ranges.map((r) => r.loadFrom)), to: o.window.to} : null;
    const record = {kind: 'futures-holdout-record', version: 1, attempt_id: attempt, writer: WRITER,
        approval_id: APPROVAL_ID, commit: p.head, frozen_commit: p.freeze.frozenCommit,
        preregistration_sha256: p.docSha256,
        dataset_manifest_sha256: p.freeze.manifestSha256, config_sha256: p.configSha256,
        sets: {file: path.relative(o.records.root, o.sets).split(path.sep).join('/'), sha256: p.sets.sha256,
            cells: p.sets.sets},
        sets_sha256: p.sets.sha256, score: p.score, score_sha256: p.score.sha256,
        window: {from: iso(o.window.from), to: iso(o.window.to)},
        range: range ? {from: iso(range.from), to: iso(range.to)} : null,
        rerun_of: decision.cause ? {attempt: ATTEMPTS[0], cause: decision.cause.cause, cause_seq: decision.cause.seq,
            cause_line_sha256: decision.cause.sha256,
            first_record_sha256: decision.cause.record_sha256} : null,
        status: 'pending', emitted: false, started_at: o.now().toISOString(), reads_ended_at: null, ended_at: null,
        access_log: null, result_sha256: null, error: null};
    const saveRecord = (change) => writeJsonAtomic(paths.record, Object.assign(record, change));
    saveRecord({});

    const emit = (read) => {
        // The chain first (issue #541): the begin line pins the record as it stands, before the marker exists. A
        // failure here leaves no marker; a failure after it leaves the line, and the attempt is spent. With no
        // read (no cell has a set) there is nothing to spend, so no line.
        if (read) {
            const recordSha256 = sha256(fs.readFileSync(paths.record));
            guard.logEmissionBegin({approvalId: APPROVAL_ID, attempt, recordSha256}, guardOptions(o, p.head));
        }
        // Then the marker, then the record: from here on the attempt is final
        fs.writeFileSync(paths.emitted, `${JSON.stringify({attempt, time: o.now().toISOString()})}\n`, {flag: 'wx'});
        saveRecord({status: 'emitting', emitted: true});
    };
    const finish = (figures, cellError) => {
        const classification = classify(cellError ? {status: 'not_run', reason: cellError} :
            p.ready.length === 0 ? {status: 'not_run', reason: 'no cell has a holdout set: nothing was read'} :
                figures);
        const doc = {kind: 'futures-holdout-result', version: 1, attempt_id: attempt, approval_id: APPROVAL_ID,
            commit: p.head, window: record.window, created_at: o.now().toISOString(), classification,
            figures: figures || null};
        const text = JSON.stringify(doc, null, 2) + '\n';
        fs.writeFileSync(paths.result, text, {flag: 'wx'});
        saveRecord({status: 'finished', ended_at: o.now().toISOString(), result_sha256: sha256(text)});
        const rendered = renderResult(doc);
        o.print(rendered);
        log(`Wrote ${paths.result} and ${paths.record}`);
        return {doc, text: rendered};
    };

    if (!range) {
        log('No cell has a holdout set: nothing is read and the guard is not called');
        saveRecord({status: 'no-read'});
        emit(false);
        return finish(null, null);
    }

    const held = [];
    let restore = null;
    let emitted = false;
    let stopped = null;
    const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
    // A signal ends the attempt where it is. Before emission nothing about a result exists outside this process, so
    // the record says `interrupted` (a re-run may follow, once its cause is logged); after it, the attempt is final.
    const onSignal = (signal) => {
        stopped = signal;
        if (restore) restore();
        try {
            saveRecord(emitted ? {status: 'interrupted-after-emission', error: `interrupted by ${signal}`} :
                {status: 'interrupted', error: `interrupted by ${signal}`, reads_ended_at: o.now().toISOString()});
        } finally {
            log(emitted ? 'READ SPENT: interrupted after output began; this attempt is final.' :
                'Interrupted before any trade, R or metric was printed or saved. Log the cause before any re-run.');
            release();
            deps.exit(2);
        }
    };
    try {
        return await guard.withFuturesHoldoutRead({from: range.from, to: range.to, approvalId: APPROVAL_ID},
            guardOptions(o, p.head),
            async (logged) => {
                const after = logState(o.evalDir);
                const mine = after.reads[after.reads.length - 1];
                saveRecord({status: 'reading', access_log: {read_line_seq: logged.seq, read_line_sha256: mine.sha256,
                    head_before: logged.prev, cause_line_sha256: decision.cause ? decision.cause.sha256 : null}});
                if (after.reads.length !== ATTEMPTS.indexOf(attempt) + 1 || mine.seq !== logged.seq) {
                    fail('CONCURRENT_READ', 'Another read under the approval id reached the access log: stopping ' +
                        'before any bar is read');
                }
                log(`Guard call made once: log line ${logged.seq}, ${record.range.from} to ${record.range.to}`);
                signals.forEach((sig) => deps.process.on(sig, onSignal));
                const replayed = [];
                let cellError = null;
                restore = holdConsole(held);
                try {
                    for (const cell of p.ready) {
                        log(`Replaying ${cell.key} (parameter set ${cell.candidate}) once`);
                        const state = {connector: null, replayed: 0};
                        try {
                            const r = await deps.replayInMemory(cell.config, hashJson(cell.config),
                                `${attempt}-${cell.key}`, state, {log: () => {}, trialInfo: {trial_id: null,
                                    writer: WRITER, family: null, note: NO_TRIAL},
                                git: {commit: p.head, dirty: false}});
                            replayed.push({cell, r});
                        } catch (error) {
                            if (stopped === null) cellError = `${cell.key} did not finish: ${messageOf(error)}`;
                            break;
                        }
                        if (stopped !== null) break;
                    }
                } finally {
                    if (restore) restore();
                    restore = null;
                }
                if (stopped !== null) fail('INTERRUPTED', `Interrupted by ${stopped} before any output`);
                saveRecord({status: 'replayed', reads_ended_at: o.now().toISOString()});
                emit(true);
                emitted = true;
                fs.mkdirSync(paths.runs, {recursive: true});
                fs.writeFileSync(path.join(paths.runs, 'replay-output.log'), held.map((l) => `${l}\n`).join(''));
                const finished = replayed.map(({cell, r}) => {
                    const dir = path.join(paths.runs, cell.key);
                    fs.mkdirSync(dir);
                    deps.writeReplay(dir, r);
                    return {key: cell.key, root: cell.root, candidate: cell.candidate, dir, halt: r.result.halt};
                });
                const figures = cellError ? null : gatherFigures(finished, o.window, deps, o.seeds);
                const done = finish(figures, cellError);
                signals.forEach((sig) => deps.process.removeListener(sig, onSignal));
                return done;
            });
    } catch (error) {
        signals.forEach((sig) => deps.process.removeListener(sig, onSignal));
        if (!['pending', 'finished', 'interrupted', 'interrupted-after-emission'].includes(record.status)) {
            try {
                saveRecord(emitted ? {status: 'failed-after-emission', error: messageOf(error)} :
                    {status: 'failed', error: messageOf(error)});
            } catch (writeError) {
                log(`Could not update the record (${messageOf(writeError)})`);
            }
        }
        // A read line written before the record could say so (a failure in between) still spends the read
        error.readSpent = record.status !== 'pending' || readLinesNow(o.evalDir) > before.reads.length;
        throw error;
    }
}

/** How many read lines under the approval id the access log holds now (an unreadable log counts as changed). */
function readLinesNow(evalDir) {
    try {
        return logState(evalDir).reads.length;
    } catch (error) {
        return Infinity;
    }
}

/** Exit codes: 1 when refused before the read, 2 when the read was made (or the record shows it). */
const exitCodeOf = (error) => (error && error.readSpent ? 2 : 1);

module.exports = {
    runFuturesHoldout, logRerunCause, parseHoldoutFreeze, assertFrozen, checkScore, recomputeScore, readSets,
    resolveCells,
    EMISSION_BEGIN,
    decideAttempt, rerunBlocker, assertSameInputs, logState, requireRecords, resolveOptions, attemptFiles,
    countedTrades, evaluateChecks, classify,
    gatherFigures, perInstrument, renderResult, holdConsole, exitCodeOf, seams, checkData, checkFreeze, readLinesNow,
    FuturesHoldoutError,
    APPROVAL_ID,
    ATTEMPTS, WRITER,
    HOLDOUT_WINDOW, DOC_PATH, CONFIG_DIR, RECORD_DIR, MIN_TRADES, MAX_DRAWDOWN, ALLOWED_CHANGES, CAUSE_MAX_LENGTH,
};
