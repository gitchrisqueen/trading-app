/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Trial ledger for backtests. See docs/eval-trials.md.
 *
 * Automated agents run many strategy variants and parameter sets against the same history and keep the
 * best. The best of many tries looks good by luck alone, and the standard corrections (deflated Sharpe ratio,
 * probability of backtest overfitting) need an honest count and description of every try, including the ones
 * that were thrown away. This module is that record. The rule: a backtest cannot return a result unless its
 * trial was written to the ledger first.
 *
 * Layout: one hash-chained file per writer, `eval/trials/<writer>.jsonl`, one JSON object per line, each with
 * `prev` = sha256 of the previous line of that file (64 zeros for the first). Two agents on two branches write
 * two different files, so a git merge never conflicts, and the merged view is a pure function of the set of
 * files (sorted by time, writer, seq), so it does not depend on merge order.
 *
 * This is a guard for honest automation inside this repo. It is not a security boundary: anyone can run the
 * engine without the command, or rewrite a file and its git history.
 *
 * The trials of an `fsd-` writer or family (the futures test) carry metrics from the futures data, so they live in
 * the private records store's `eval/trials/` (issue #572, recordsstore.js), never in this repository's: a write into
 * a ledger folder inside the repository is refused (PRIVATE_LEDGER). `loadLedgers` reads several folders as one
 * ledger (the public one and the store's), so N and V still count every trial.
 *
 * The clock is never read here: the time is passed in. File access is confined to a few helpers, and the git
 * lookups to readGitState and readRefFiles.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');
const {GENESIS_PREV} = require('./holdout');
const {findLocalPaths, redactLocalPaths} = require('./localpaths');
const {parsePurpose} = require('./walkforward-trials');
const {csvCell} = require('./csvcell');
const records = require('./recordsstore');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TRIALS_REL = 'eval/trials';
const DEFAULT_TRIALS_DIR = path.join(REPO_ROOT, 'eval', 'trials');
const FILE_EXT = '.jsonl';
const IGNORED_FILES = ['.gitkeep', 'README.md'];
const LOCK_EXT = '.lock';
const VERSION = 1;
const STAGES = ['started', 'finished', 'failed'];
// An `amend` record (version 2) adds a run that happened outside the ledger. Version 1 lines are unchanged.
const AMEND_VERSION = 2;
const AMEND_STAGE = 'amend';
const AMEND_KEYS = ['v', 'seq', 'writer', 'trial_id', 'stage', 'time', 'family', 'config_hash', 'commit', 'param_hash',
    'ledger_sha256', 'run_id', 'run_label', 'unknown', 'reason', 'added_by', 'source', 'entry_sha256', 'prev'];
// The facts an amend record may mark unknown (each needs a reason), with the shape of a known value
const AMEND_UNKNOWABLE = {config_hash: /^[0-9a-f]{64}$/, commit: /^[0-9a-f]{40}$/, param_hash: /^[0-9a-f]{64}$/};
const AMEND_INPUT_KEYS = ['family', 'config_hash', 'config_hash_unknown', 'commit', 'commit_unknown', 'param_hash',
    'param_hash_unknown', 'ledger_sha256', 'run_id', 'run_label', 'reason', 'added_by', 'source'];
const MAX_REASON = 500;
const MAX_ADDED_BY = 100;
const MAX_SOURCE = 300;
const MAX_LABEL = 100;
const MAX_UNKNOWN_WHY = 300;
const RUN_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

const WRITER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FAMILY_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_RE = /^tr_[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_PURPOSE = 500;
const MAX_DIRTY_PATHS = 50;
const WEEK_MS = 7 * 24 * 3600 * 1000;
const EQUITY_BASIS = 'equity_return';
const LOCK_STALE_MS = 30000;

class TrialError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'TrialError';
        this.code = code || 'TRIAL';
    }
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// ------------------------------------------------------------------ file access

function readTextOrNull(filePath) {
    try {
        return fs.readFileSync(filePath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

function listDir(dir) {
    try {
        return fs.readdirSync(dir).sort();
    } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
}

function sleepMs(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run `fn` while holding `<file>.lock`, so two runs of one writer in one checkout never fork the chain. */
function withLock(file, fn) {
    const lock = file + LOCK_EXT;
    fs.mkdirSync(path.dirname(file), {recursive: true});
    let fd = null;
    for (let attempt = 0; attempt < 100 && fd === null; attempt++) {
        try {
            fd = fs.openSync(lock, 'wx');
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
            let age = 0;
            try {
                age = Date.now() - fs.statSync(lock).mtimeMs;
            } catch (statError) {
                continue;
            }
            if (age > LOCK_STALE_MS) {
                try {
                    fs.unlinkSync(lock);
                } catch (unlinkError) { /* another process removed it first */ }
            } else {
                sleepMs(20);
            }
        }
    }
    if (fd === null) {
        throw new TrialError(`Trial ledger is locked (${path.basename(lock)}). If no run is active, a crash left ` +
            `it: trash that file (a lock older than ${LOCK_STALE_MS / 1000} seconds is replaced on its own)`, 'LOCKED');
    }
    try {
        return fn();
    } finally {
        fs.closeSync(fd);
        fs.unlinkSync(lock);
    }
}

// ------------------------------------------------------------------ git

function git(args, cwd) {
    return execFileSync('git', args, {cwd: cwd || REPO_ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore']});
}

/**
 * The code identity of this checkout: the commit and whether anything outside the ledger folder differs from it
 * (tracked changes, and untracked files that are not git-ignored). `dirty_sha256` pins what the difference was.
 * Returns {commit, dirty, dirty_count, dirty_paths, dirty_sha256}; commit and dirty are null when git fails.
 */
function readGitState(cwd) {
    const root = cwd || REPO_ROOT;
    const exclude = `:(exclude)${TRIALS_REL}`;
    try {
        const commit = git(['rev-parse', 'HEAD'], root).trim();
        const porcelain = git(['status', '--porcelain', '--untracked-files=all', '--', '.', exclude], root);
        const lines = porcelain.split('\n').filter(l => l !== '').sort();
        if (lines.length === 0) {
            return {commit, dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
        }
        const diff = git(['diff', 'HEAD', '--', '.', exclude], root);
        const untracked = git(['ls-files', '--others', '--exclude-standard', '--', '.', exclude], root)
            .split('\n').filter(l => l !== '').sort();
        const contents = untracked.map((f) => {
            try {
                return `${f}:${sha256(fs.readFileSync(path.join(root, f)))}`;
            } catch (error) {
                return `${f}:unreadable`;
            }
        });
        const paths = lines.map(l => l.slice(3));
        return {commit, dirty: true, dirty_count: lines.length, dirty_paths: paths.slice(0, MAX_DIRTY_PATHS),
            dirty_sha256: sha256([lines.join('\n'), diff, contents.join('\n')].join('\n--\n'))};
    } catch (error) {
        return {commit: null, dirty: null, dirty_count: null, dirty_paths: [], dirty_sha256: null};
    }
}

/** A writer name from the current branch: characters outside [A-Za-z0-9._-] become "-". Null when detached. */
function branchWriter(cwd) {
    try {
        const name = git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).trim();
        if (name === '' || name === 'HEAD') return null;
        return name.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64) || null;
    } catch (error) {
        return null;
    }
}

const REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/;

/** The ledger files as committed on a git ref: {fileName: text}. Throws when the ref cannot be read. */
function readRefFiles(ref, cwd) {
    if (!REF_PATTERN.test(ref)) throw new TrialError(`Invalid git ref: ${ref}`, 'BAD_REF');
    let names;
    try {
        names = git(['ls-tree', '--name-only', ref, `${TRIALS_REL}/`], cwd).split('\n').filter(l => l !== '');
    } catch (error) {
        throw new TrialError(`Cannot read ${TRIALS_REL}/ from git ref ${ref}`, 'BAD_REF');
    }
    const files = {};
    for (const name of names) {
        const base = path.posix.basename(name);
        if (!base.endsWith(FILE_EXT)) continue;
        files[base] = git(['show', `${ref}:${name}`], cwd);
    }
    return files;
}

// ------------------------------------------------------------------ time

function toIso(value, label) {
    if (value === undefined || value === null) {
        throw new TrialError(`A trial record needs the time passed in (${label || 'time'})`, 'NO_TIME');
    }
    const ms = value instanceof Date ? value.getTime() : (typeof value === 'number' ? value : Date.parse(value));
    if (!Number.isFinite(ms)) throw new TrialError(`${label || 'time'} is not a valid time: ${value}`, 'BAD_TIME');
    return new Date(ms).toISOString();
}

// ------------------------------------------------------------------ ids and keys

/** Deterministic: the same writer, position, config, commit and time give the same id. */
function trialIdFor({writer, seq, configHash, commit, time}) {
    return `tr_${sha256(JSON.stringify([writer, seq, configHash, commit, time])).slice(0, 16)}`;
}

/** What makes a trial a repeat: the same config on the same code (and uncommitted difference) and the same data. */
function repeatKey(started) {
    return [started.config_hash, started.git.commit, started.git.dirty_sha256 || '', started.data.manifest_sha256]
        .join('|');
}

// ------------------------------------------------------------------ record validation

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function validateStarted(rec) {
    if (typeof rec.family !== 'string' || !FAMILY_RE.test(rec.family)) return 'family is missing or malformed';
    if (typeof rec.purpose !== 'string' || rec.purpose.length > MAX_PURPOSE) return 'purpose is malformed';
    const g = rec.git;
    if (!isObject(g) || !HEX40.test(g.commit) || typeof g.dirty !== 'boolean' || typeof g.allow_dirty !== 'boolean') {
        return 'git is malformed';
    }
    if (g.dirty && !g.allow_dirty) return 'a dirty tree was recorded without allow_dirty';
    if (!HEX64.test(rec.param_hash)) return 'param_hash is malformed';
    if (rec.repeat_of !== null && !ID_RE.test(rec.repeat_of)) return 'repeat_of is malformed';
    if (!isObject(rec.config) || !isObject(rec.params) || !isObject(rec.costs)) {
        return 'config, params or costs missing';
    }
    if (typeof rec.instrument !== 'string' || typeof rec.venue !== 'string') return 'instrument or venue missing';
    if (!ISO_RE.test(rec.from) || !ISO_RE.test(rec.to)) return 'from or to is not an ISO time';
    if (!isObject(rec.timeframes) || typeof rec.timeframe_preset !== 'string') return 'timeframes missing';
    if (!isObject(rec.data) || !HEX64.test(rec.data.manifest_sha256) || !isObject(rec.data.files)) {
        return 'data hashes missing';
    }
    if (typeof rec.run_id !== 'string') return 'run_id missing';
    if (trialIdFor({writer: rec.writer, seq: rec.seq, configHash: rec.config_hash, commit: g.commit,
        time: rec.time}) !== rec.trial_id) {
        return 'trial_id does not match its inputs';
    }
    return null;
}

/** The hash that ties an amend record to what it says (so a changed field is seen), and stops a double entry. */
function amendEntryHash(rec) {
    const unknown = Object.keys(rec.unknown).sort().map(k => [k, rec.unknown[k]]);
    return sha256(JSON.stringify([rec.family, rec.config_hash, rec.commit, rec.param_hash, rec.ledger_sha256,
        rec.run_id, rec.run_label, unknown, rec.reason, rec.added_by, rec.source]));
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
/** The shape of `metrics.weekly_return` in a finished record (summariseEquityReturns). */
const isWeeklyReturn = (v) => isObject(v) && v.basis === EQUITY_BASIS && typeof v.currency === 'string' &&
    /^[A-Z]{2,10}$/.test(v.currency) && /^\d{4}-\d{2}-\d{2}$/.test(v.week_start) && Array.isArray(v.values) &&
    v.values.length > 0 && v.values.every(x => Number.isFinite(x) && x >= -1) && Number.isInteger(v.daily_returns) &&
    v.daily_returns >= 0;
const HALT_KINDS = ['drawdown', 'daily-loss', 'clock-check', 'other'];
const isFiniteOrNull = (v) => v === null || (typeof v === 'number' && Number.isFinite(v));
const isTextOrNull = (v) => v === null || typeof v === 'string';
/** The shape of `halt` in a finished record (issue #245, docs/eval-trials.md): an object, never a bare string. */
const isHalt = (v) => isObject(v) && HALT_KINDS.includes(v.kind) && typeof v.limit === 'string' &&
    isMatch(ISO_RE)(v.at) && (v.last_fill_at === null || isMatch(ISO_RE)(v.last_fill_at)) &&
    ['equity', 'high_water', 'drawdown_pct'].every(k => isFiniteOrNull(v[k])) &&
    ['currency', 'measured', 'threshold', 'reason'].every(k => isTextOrNull(v[k]));
const isText = (v, max) => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const isMatch = (re) => (v) => typeof v === 'string' && re.test(v);
const orNull = (ok) => (v) => v === null || ok(v);
const textOf = (max) => (v) => isText(v, max);

// What each field of an amend record must be, and what is said when it is not. The order is the order of the checks.
const AMEND_CHECKS = [
    ['family', isMatch(FAMILY_RE), 'family is missing or malformed'],
    ['config_hash', orNull(isMatch(HEX64)), 'config_hash is malformed'],
    ['commit', orNull(isMatch(HEX40)), 'commit is malformed'],
    ['param_hash', orNull(isMatch(HEX64)), 'param_hash is malformed'],
    ['ledger_sha256', orNull(isMatch(HEX64)), 'ledger_sha256 is malformed'],
    ['run_id', orNull(isMatch(RUN_ID_RE)), 'run_id is malformed'],
    ['run_label', orNull(textOf(MAX_LABEL)), 'run_label is malformed'],
    ['unknown', isObject, 'unknown is malformed'],
    ['reason', textOf(MAX_REASON), 'reason is missing or too long'],
    ['added_by', textOf(MAX_ADDED_BY), 'added_by is missing or too long'],
    ['source', textOf(MAX_SOURCE), 'source is missing or too long'],
];
const UNKNOWABLE = Object.keys(AMEND_UNKNOWABLE);

/** Thrown by `need` and caught by the validator that called it, which returns the message. */
class Problem extends Error {}

/** Say what is wrong when `ok` is false. The one branch is here, so each check below is one plain line. */
const need = (ok, message) => {
    if (!ok) {
        throw new Problem(message);
    }
};

/** A validator that returns the first problem its checks name (null when there is none) instead of throwing it. */
const validating = (checks) => (...args) => {
    try {
        checks(...args);
        return null;
    } catch (error) {
        return error instanceof Problem ? error.message : rethrow(error);
    }
};
const rethrow = (error) => {
    throw error;
};

/**
 * An amend record names a run that happened outside the ledger. It holds only the fields in AMEND_KEYS: there is no
 * field that names another trial, so it cannot replace, end or contradict one, and its id is derived from its own
 * writer and line like every other id. A null config hash, commit or parameter hash must say why in `unknown`.
 * Returns the first problem, or null.
 */
const validateAmend = validating((rec) => {
    const stray = Object.keys(rec).find(k => !AMEND_KEYS.includes(k));
    need(stray === undefined, `an amend record may not carry the field ${stray}`);
    const lacking = AMEND_KEYS.find(k => !has(rec, k));
    need(lacking === undefined, `an amend record needs the field ${lacking}`);
    const wrong = AMEND_CHECKS.filter(([key, ok]) => !ok(rec[key])).map(check => check[2]);
    need(wrong.length === 0, wrong[0]);
    const cannot = Object.keys(rec.unknown).find(k => !has(AMEND_UNKNOWABLE, k));
    need(cannot === undefined, `unknown names a field that cannot be unknown: ${cannot}`);
    const noReason = UNKNOWABLE.find(k => rec[k] === null && !isText(rec.unknown[k], MAX_UNKNOWN_WHY));
    need(noReason === undefined, `${noReason} is null without a reason`);
    const both = UNKNOWABLE.find(k => rec[k] !== null && rec.unknown[k] !== undefined);
    need(both === undefined, `${both} is known but also marked unknown`);
    need(rec.entry_sha256 === amendEntryHash(rec), 'entry_sha256 does not match the record');
    need(amendIdFor(rec) === rec.trial_id, 'trial_id does not match its inputs');
});

/** An amend record has no run of its own, so its id uses its writer, line, time and whatever hashes it knows. */
function amendIdFor(rec) {
    return trialIdFor({writer: rec.writer, seq: rec.seq, configHash: rec.config_hash || 'unknown',
        commit: rec.commit || 'unknown', time: rec.time});
}

const isId = isMatch(ID_RE);
const isIso = isMatch(ISO_RE);
const isHex64 = isMatch(HEX64);
const isSeconds = (v) => typeof v === 'number' && v >= 0;
const isErrorInfo = (v) => isObject(v) && typeof v.message === 'string';

// The stages a record version may hold: version 1 is a trial's own lines, version 2 an amend record
const STAGES_OF = {[VERSION]: STAGES, [AMEND_VERSION]: [AMEND_STAGE]};

/** What every line that belongs to a trial (not an amend) must hold, whatever its stage. */
function needTrialLine(rec) {
    need(isHex64(rec.config_hash), 'config_hash is malformed');
}

const checkStarted = validating((rec) => {
    needTrialLine(rec);
    const problem = validateStarted(rec);
    need(problem === null, problem);
});

const checkFinished = validating((rec) => {
    needTrialLine(rec);
    need(typeof rec.run_id === 'string', 'run_id missing');
    need(isHex64(rec.ledger_sha256), 'ledger_sha256 is malformed');
    need(isSeconds(rec.wall_seconds), 'wall_seconds is malformed');
    need(orNull(isObject)(rec.metrics), 'metrics is malformed');
    // Optional (issue #163): older finished records do not have it, so the record version stays 1
    need(!rec.metrics || !has(rec.metrics, 'weekly_return') || orNull(isWeeklyReturn)(rec.metrics.weekly_return),
        'metrics.weekly_return is malformed');
    // Optional (issue #245): older finished records do not have it, so the record version stays 1
    need(!has(rec, 'halt') || orNull(isHalt)(rec.halt), 'halt is malformed');
});

const checkFailed = validating((rec) => {
    needTrialLine(rec);
    need(typeof rec.run_id === 'string', 'run_id missing');
    need(isErrorInfo(rec.error), 'error is malformed');
});

const STAGE_CHECKS = {started: checkStarted, finished: checkFinished, failed: checkFailed, amend: validateAmend};

const validateRecord = validating((rec, index, writer) => {
    need(isObject(rec), 'not an object');
    need(has(STAGES_OF, rec.v), 'unknown record version');
    need(rec.seq === index + 1, 'out of sequence');
    need(rec.writer === writer, 'writer does not match the file name');
    need(STAGES_OF[rec.v].includes(rec.stage), rec.v === AMEND_VERSION ? 'unknown record version' : 'unknown stage');
    need(isId(rec.trial_id), 'trial_id is malformed');
    need(isIso(rec.time), 'time is not an ISO time');
    need(isHex64(rec.prev), 'prev is malformed');
    const problem = STAGE_CHECKS[rec.stage](rec);
    need(problem === null, problem);
});

function splitLines(text) {
    if (text === null || text === '') return [];
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
}

/**
 * Check one writer's file text. Each line must be well formed and in sequence, `prev` must be the sha256 of the
 * line before, and a `finished` or `failed` must follow its own `started` and appear once.
 * Returns {ok, count, head, error, records}. Pure.
 */
function checkChainText(text, writer) {
    const fail = (count, head, error, records) => ({ok: false, count, head, error, records});
    if (text !== null && text !== '' && !text.endsWith('\n')) {
        return fail(0, GENESIS_PREV, 'last line is not newline-terminated', []);
    }
    const lines = splitLines(text);
    const records = [];
    const open = new Map();
    let prev = GENESIS_PREV;
    for (let i = 0; i < lines.length; i++) {
        let rec;
        try {
            rec = JSON.parse(lines[i]);
        } catch (error) {
            return fail(i, prev, `line ${i + 1} is not valid JSON`, records);
        }
        const problem = validateRecord(rec, i, writer);
        if (problem) return fail(i, prev, `line ${i + 1}: ${problem}`, records);
        if (rec.prev !== prev) return fail(i, prev, `line ${i + 1} does not chain to the line before it`, records);
        if (rec.stage === 'started') {
            // The id is tied to the writer and the line number (validateStarted), so it cannot repeat
            open.set(rec.trial_id, rec.config_hash);
        } else if (rec.stage === AMEND_STAGE) {
            // An amend record stands alone: it opens nothing and ends nothing
        } else {
            if (!open.has(rec.trial_id)) {
                return fail(i, prev, `line ${i + 1} ends trial ${rec.trial_id}, which is not open`, records);
            }
            if (open.get(rec.trial_id) !== rec.config_hash) {
                return fail(i, prev, `line ${i + 1} has a different config hash from its started record`, records);
            }
            open.delete(rec.trial_id);
        }
        records.push(rec);
        prev = sha256(lines[i]);
    }
    return {ok: true, count: lines.length, head: prev, error: null, records};
}

// ------------------------------------------------------------------ loading and merging

/**
 * An amend record is for a run the ledger does not hold. One that names a run id the ledger already holds claims
 * the same run twice (it would shadow or contradict that trial), so the view does not verify. Run folders are never
 * reused, so a real run id is unique. Returns a list of messages.
 */
function checkAmendsAgainstRuns(byFile) {
    const held = new Map();
    for (const f of byFile) {
        for (const rec of f.records) {
            if (rec.stage === 'started') {
                held.set(rec.run_id, rec.trial_id);
            }
        }
    }
    const problems = [];
    for (const f of byFile) {
        for (const rec of f.records) {
            if (rec.stage === AMEND_STAGE && rec.run_id !== null && held.has(rec.run_id)) {
                problems.push(`${f.writer}${FILE_EXT}: line ${rec.seq}: amend record names run ${rec.run_id}, which ` +
                    `the ledger already holds as trial ${held.get(rec.run_id)}`);
            }
        }
    }
    return problems;
}

/**
 * Read and verify every ledger file in `trialsDir`. Each file is its own chain; the merged view orders all
 * records by (time, writer, seq), so it is the same whatever order the files were merged in.
 * Returns {ok, error, files, records, texts, trialsDir}; `files` has one entry per file (writer, count, head,
 * ok, error). A missing folder is an empty ledger. A file that is not `<writer>.jsonl` is an error, so a renamed
 * copy cannot hide trials. `trialsDir` may be an array of folders (the public ledger and the records store's, issue
 * #572): their files are read as one ledger, and a file name in two of them is an error.
 */
function loadLedgers(trialsDir) {
    const dirs = Array.isArray(trialsDir) ? trialsDir : [trialsDir || DEFAULT_TRIALS_DIR];
    const files = [];
    const texts = {};
    const byFile = [];
    const errors = [];
    const entries = dirs.flatMap(dir => listDir(dir).map(name => ({dir, name})));
    for (const {dir, name} of entries) {
        if (IGNORED_FILES.includes(name) || name.endsWith(LOCK_EXT)) continue;
        if (!name.endsWith(FILE_EXT) || !WRITER_RE.test(name.slice(0, -FILE_EXT.length))) {
            errors.push(`${TRIALS_REL}/${name}: not a ledger file name (expected <writer>${FILE_EXT})`);
            continue;
        }
        if (Object.prototype.hasOwnProperty.call(texts, name)) {
            errors.push(`${TRIALS_REL}/${name}: in two ledger folders (the public one and the records store's)`);
            continue;
        }
        const writer = name.slice(0, -FILE_EXT.length);
        const text = readTextOrNull(path.join(dir, name));
        texts[name] = text;
        const check = checkChainText(text, writer);
        files.push({writer, file: name, count: check.count, head: check.head, ok: check.ok, error: check.error});
        if (!check.ok) {
            errors.push(`${name}: ${check.error}`);
            continue;
        }
        byFile.push({writer, records: check.records});
    }
    errors.push(...checkAmendsAgainstRuns(byFile));
    const records = [];
    for (const f of byFile) records.push(...f.records);
    records.sort((a, b) => Date.parse(a.time) - Date.parse(b.time) || compareText(a.writer, b.writer) || a.seq - b.seq);
    return {ok: errors.length === 0, error: errors.length ? errors[0] : null, errors, files, records, texts, byFile,
        trialsDir: Array.isArray(trialsDir) ? dirs : dirs[0]};
}

/**
 * Check the current files against an earlier copy (a git ref, or the committed HEAD): every reference file must
 * still exist and the current file must start with exactly its lines. This is the only way to see a line cut off
 * the end of a chain, or a whole file removed. `reference` is {fileName: text}. Returns {ok, error}. Pure.
 */
function checkAgainst(texts, reference) {
    for (const name of Object.keys(reference).sort()) {
        const current = texts[name];
        if (current === undefined || current === null) {
            return {ok: false, error: `${name} exists in the reference but not here`};
        }
        const expected = splitLines(reference[name]);
        const lines = splitLines(current);
        if (expected.length > lines.length) {
            return {ok: false, error: `${name} has fewer lines than the reference copy`};
        }
        for (let i = 0; i < expected.length; i++) {
            if (expected[i] !== lines[i]) {
                return {ok: false, error: `${name} line ${i + 1} differs from the reference copy`};
            }
        }
    }
    return {ok: true, error: null};
}

// ------------------------------------------------------------------ trials built from the view

/**
 * One entry per trial, in start order: {trial_id, writer, family, purpose, status, started, ended, repeat_of,
 * repeat_of_recorded}. `status` is finished, failed or abandoned (a started with nothing after it, which still
 * counts). `repeat_of` is recomputed over the merged view (the earliest earlier finished trial with the same
 * config hash and code), because a writer cannot see the other writers' files when it writes; `repeat_of_recorded`
 * is what the writer saw.
 */
function buildTrials(view) {
    const trials = [];
    for (const file of view.byFile) {
        const open = new Map();
        for (const rec of file.records) {
            if (rec.stage === AMEND_STAGE) {
                // A run that happened outside the ledger. `started` holds the amend record (it has no `git` or
                // `data`). The raw tally counts every amend. Configuration counting resolves its hash separately.
                trials.push({trial_id: rec.trial_id, writer: rec.writer, family: rec.family, purpose: rec.reason,
                    status: 'amended', amended: true, started: rec, ended: null, repeat_of: null,
                    repeat_of_recorded: null, amend_duplicate_of: null});
            } else if (rec.stage === 'started') {
                const t = {trial_id: rec.trial_id, writer: rec.writer, family: rec.family, purpose: rec.purpose,
                    status: 'abandoned', amended: false, started: rec, ended: null, repeat_of: null,
                    repeat_of_recorded: rec.repeat_of};
                open.set(rec.trial_id, t);
                trials.push(t);
            } else {
                const t = open.get(rec.trial_id);
                t.status = rec.stage;
                t.ended = rec;
            }
        }
    }
    trials.sort((a, b) => Date.parse(a.started.time) - Date.parse(b.started.time) ||
        compareText(a.writer, b.writer) || a.started.seq - b.started.seq);
    const firstFinished = new Map();
    const firstAmend = new Map();
    for (const t of trials) {
        if (t.amended) {
            // Two amend records with the same facts are likely the same run written twice (two writers each
            // amended it). Both enter the raw tally. The marker is informational.
            const key = amendDuplicateKey(t.started);
            if (firstAmend.has(key)) t.amend_duplicate_of = firstAmend.get(key);
            else firstAmend.set(key, t.trial_id);
            continue;
        }
        const key = repeatKey(t.started);
        if (firstFinished.has(key)) t.repeat_of = firstFinished.get(key);
        else if (t.status === 'finished') firstFinished.set(key, t.trial_id);
    }
    return trials;
}

/** What makes two amend records the same run: every fact they hold except who wrote them and why. */
function amendDuplicateKey(rec) {
    return JSON.stringify([rec.family, rec.config_hash, rec.commit, rec.param_hash, rec.ledger_sha256, rec.run_id,
        rec.run_label]);
}

const strategyOf = config => config && typeof config.strategy === 'string' ? config.strategy : 'zones';
const EMPTY_R_SHA256 = sha256('[]');

/**
 * Two finished runs have the same result only on proof. Trade R proves it when both hold some. A run without R (no-R
 * strategies) is proved by an identical ledger hash, but only when both ledgers hold fills: the hash of an empty
 * ledger is the same on every commit and proves nothing (issue #265).
 */
function sameResult(a, b) {
    if (a.status !== 'finished' || b.status !== 'finished') return false;
    const hasR = r => r.r_sha256 && r.r_sha256 !== EMPTY_R_SHA256;
    if (hasR(a) && hasR(b)) return a.r_sha256 === b.r_sha256;
    const hasFills = r => Number.isFinite(r.fills) && r.fills > 0;
    return Boolean(hasFills(a) && hasFills(b) && a.ledger_sha256 && a.ledger_sha256 === b.ledger_sha256);
}

/** Assign configurations in merged start order, before filtering for usable results. */
function configurationKeys(rows) {
    const first = new Map();
    const windows = new Map();
    const byId = new Map();
    return rows.map((row, index) => {
        if (row.amended) return null;
        const walkForward = parsePurpose(row.purpose);
        // A walk-forward window has no window of its own in the key; its fold layout (the run's config hash and fold
        // count) takes its place, so two layouts of one parameter set count twice (issue #265).
        const window = walkForward ? ['walk-forward', walkForward.config12, walkForward.folds] : [row.from, row.to];
        const base = JSON.stringify([row.family, row.strategy ?? 'zones', row.param_hash, window]);
        const revision = JSON.stringify([row.commit, row.dirty_sha256]);
        const windowKey = JSON.stringify([base, revision]);
        const earliest = first.get(base);
        const repeat = byId.get(row.repeat_of);
        let key = index;
        // The ledger's same-code repeats match config, commit SHA, dirty diff and data manifest.
        // A repeat marker can cross family or window boundaries, so also require the same base key.
        // Only a finished run collapses. A failed or abandoned one has no result to match, so it counts on its own
        // (issue #265).
        const finished = row.status === 'finished';
        if (finished && repeat && repeat.base === base && repeat.revision === revision &&
            (earliest.revision === revision || repeat.key !== earliest.key)) {
            key = repeat.key;
        } else if (finished && walkForward && windows.has(windowKey)) {
            key = windows.get(windowKey);
        } else if (earliest && sameResult(earliest.row, row)) {
            key = earliest.key;
        }
        const entry = {row, key, base, revision};
        if (!earliest) first.set(base, entry);
        // A matching result proves equivalence for this window alone, not for a newer revision's other windows.
        if (finished && walkForward && (!earliest || earliest.revision === revision || key !== earliest.key)) {
            windows.set(windowKey, key);
        }
        if (row.trial_id) byId.set(row.trial_id, entry);
        return key;
    });
}

function configurationRow(t) {
    const s = t.started;
    return {trial_id: t.trial_id, family: t.family, purpose: t.purpose, status: t.status, amended: t.amended,
        strategy: strategyOf(s.config), param_hash: s.param_hash, from: s.from, to: s.to, commit: s.git?.commit,
        dirty_sha256: s.git?.dirty_sha256, repeat_of: t.repeat_of, r_sha256: t.ended?.metrics?.r_sha256,
        ledger_sha256: t.ended?.ledger_sha256, fills: t.ended?.summary?.fills};
}

function distinctConfigurations(trials) {
    const recorded = trials.filter(t => !t.amended);
    // A config hash match collapses an amend only on the same code commit; on another commit the amend is a run of
    // the configuration on other code, which is its own configuration. Only a run id match collapses across commits
    // (issue #272).
    const hashes = new Set(recorded.map(t => JSON.stringify([t.family, t.started.config_hash, t.started.git?.commit])));
    const runs = new Set(recorded.map(t => JSON.stringify([t.family, t.started.run_id])));
    const configurations = new Set(configurationKeys(recorded.map(configurationRow)));
    const unmatched = trials.filter(({family, started: s, amended}) => amended &&
        !(s.config_hash && s.commit && hashes.has(JSON.stringify([family, s.config_hash, s.commit]))) &&
        !(s.run_id && runs.has(JSON.stringify([family, s.run_id]))));
    return configurations.size + unmatched.length;
}

function tally(trials) {
    const out = {started: trials.length, finished: 0, failed: 0, abandoned: 0, amended: 0, repeats: 0, new_trials: 0,
        param_sets: 0, variants: 0};
    const params = new Set();
    const variants = new Set();
    for (const t of trials) {
        out[t.status]++;
        // Preserve the raw tally. Amend records always enter it.
        if (t.repeat_of) out.repeats++;
        else out.new_trials++;
        const s = t.started;
        if (s.param_hash) {
            params.add(s.param_hash);
            variants.add(t.amended ? `${s.param_hash}|${s.commit || 'unknown'}|` :
                `${s.param_hash}|${s.git.commit}|${s.git.dirty_sha256 || ''}`);
        }
    }
    out.param_sets = params.size;
    out.variants = variants.size;
    out.distinct_configurations = distinctConfigurations(trials);
    out.duplicate_records = out.new_trials - out.distinct_configurations;
    return out;
}

/**
 * Counts overall and per family: started, finished, failed, abandoned (a started with no end), repeats (same config
 * and code as an earlier finished trial), new_trials (the raw tally after repeats), param_sets (distinct parameter
 * sets) and variants (distinct parameter sets on distinct code). B1 uses distinct_configurations, including failed,
 * abandoned and amended configurations. duplicate_records is new_trials minus distinct_configurations.
 */
function countTrials(trials) {
    const families = {};
    for (const family of Array.from(new Set(trials.map(t => t.family))).sort()) {
        families[family] = tally(trials.filter(t => t.family === family));
    }
    return {overall: tally(trials), families};
}

function flatten(prefix, value, out) {
    if (isObject(value)) {
        for (const k of Object.keys(value).sort()) flatten(prefix ? `${prefix}.${k}` : k, value[k], out);
    } else {
        out[prefix] = JSON.stringify(value);
    }
}

/**
 * The distinct parameter sets tried per family: {family: [{param_hash, trials, finished, failed, abandoned,
 * commits, first_started, distinguishing}]}. `distinguishing` lists only the settings that are not the same in every
 * set of that family (everything is in the ledger record), so a reader sees what the family varied.
 */
function parameterSets(trials) {
    const result = {};
    for (const family of Array.from(new Set(trials.map(t => t.family))).sort()) {
        const sets = new Map();
        for (const t of trials.filter(x => x.family === family && !x.amended)) {
            const s = t.started;
            if (!sets.has(s.param_hash)) {
                const flat = {};
                flatten('', {params: s.params, costs: s.costs, instrument: s.instrument, venue: s.venue,
                    timeframes: s.timeframes}, flat);
                sets.set(s.param_hash, {param_hash: s.param_hash, trials: 0, finished: 0, failed: 0, abandoned: 0,
                    amended: 0, commits: new Set(), first_started: s.time, flat});
            }
            const e = sets.get(s.param_hash);
            e.trials++;
            e[t.status]++;
            e.commits.add(s.git.commit);
        }
        // An amended run counts toward the set it names. One whose parameter set is not described by a real record
        // has nothing to show here (an amend record carries no parameters) and is counted only in the totals.
        for (const t of trials.filter(x => x.family === family && x.amended)) {
            const e = sets.get(t.started.param_hash);
            if (!e) {
                continue;
            }
            e.trials++;
            e.amended++;
            if (t.started.commit) {
                e.commits.add(t.started.commit);
            }
        }
        const list = Array.from(sets.values());
        const keys = new Set();
        for (const e of list) for (const k of Object.keys(e.flat)) keys.add(k);
        const varying = Array.from(keys).filter(k => new Set(list.map(e => e.flat[k])).size > 1).sort();
        result[family] = list.map((e) => {
            const distinguishing = {};
            for (const k of varying) distinguishing[k] = e.flat[k] === undefined ? undefined : JSON.parse(e.flat[k]);
            return {param_hash: e.param_hash, trials: e.trials, finished: e.finished, failed: e.failed,
                abandoned: e.abandoned, amended: e.amended, commits: Array.from(e.commits).sort(),
                first_started: e.first_started, distinguishing};
        });
    }
    return result;
}

const TABLE_COLUMNS = ['trial_id', 'writer', 'family', 'purpose', 'status', 'amended', 'repeat_of',
    'repeat_of_recorded', 'started_at', 'ended_at', 'wall_seconds', 'commit', 'dirty', 'allow_dirty', 'config_hash',
    'param_hash', 'instrument', 'timeframe_preset', 'from', 'to', 'run_id', 'ledger_sha256', 'n_trades', 'mean_r',
    'sd_r', 'skew', 'kurtosis', 'sharpe_per_trade', 'r_sha256', 'metrics_error', 'error', 'added_by', 'amend_source',
    'amend_unknown', 'amend_duplicate_of'];

/**
 * The per-trial summary table for the later statistics task (deflated Sharpe ratio, probability of backtest
 * overfitting): one row per trial, abandoned and failed trials included, with `n_trades`, `mean_r`, `sd_r`,
 * `skew`, `kurtosis` (not excess), `sharpe_per_trade`, `r_sha256` and the weekly R series (`weekly_r`) when the
 * run's report was produced, and null otherwise. `weekly_return` is the weekly return on equity in the settlement
 * currency (null for a record written before it existed, issue #163, or when the bars could not be read),
 * `strategy` the config's strategy (`zones` when the config has none) and `fills` the run's fill count from its
 * finished record's summary (null when none is recorded; the configuration count needs it, issue #265). None of the
 * three is a CSV column. An amended trial (a
 * run made outside the ledger) has `status` `amended` and `amended` true, no metrics (so it is left out of the
 * dispersion, as a failed trial is), who added it (`added_by`), where the facts came from (`amend_source`) and the
 * fields it marks unknown (`amend_unknown`). Its `purpose` is the reason and its `started_at` the time the record
 * was written, not the time of the run. An amended trial whose facts equal those of an earlier amend record has that
 * record's trial id in `amend_duplicate_of`: it is a likely duplicate, still counted (the count errs high), and null
 * otherwise.
 */
function summaryTable(trials) {
    return trials.map((t) => {
        const s = t.started;
        if (t.amended) {
            return {
                trial_id: t.trial_id, writer: t.writer, family: t.family, purpose: s.reason, status: t.status,
                amended: true, repeat_of: null, repeat_of_recorded: null, started_at: s.time, ended_at: null,
                wall_seconds: null, commit: s.commit, dirty: null, allow_dirty: null, config_hash: s.config_hash,
                param_hash: s.param_hash, instrument: null, timeframe_preset: null, from: null, to: null,
                run_id: s.run_id, ledger_sha256: s.ledger_sha256, n_trades: null, mean_r: null, sd_r: null,
                skew: null, kurtosis: null, sharpe_per_trade: null, r_sha256: null, weekly_r: null,
                weekly_return: null, fills: null, halt: null, strategy: null, metrics_error: null, error: null,
                added_by: s.added_by, amend_source: s.source,
                amend_unknown: Object.keys(s.unknown).sort().join(' ') || null,
                amend_duplicate_of: t.amend_duplicate_of,
            };
        }
        const e = t.ended;
        const m = e && e.stage === 'finished' && e.metrics ? e.metrics : null;
        const pick = (k) => (m && m[k] !== undefined ? m[k] : null);
        return {
            trial_id: t.trial_id, writer: t.writer, family: t.family, purpose: t.purpose, status: t.status,
            amended: false, added_by: null, amend_source: null, amend_unknown: null, amend_duplicate_of: null,
            repeat_of: t.repeat_of, repeat_of_recorded: t.repeat_of_recorded, started_at: s.time,
            ended_at: e ? e.time : null, wall_seconds: e && e.stage === 'finished' ? e.wall_seconds : null,
            commit: s.git.commit, dirty: s.git.dirty, dirty_sha256: s.git.dirty_sha256,
            allow_dirty: s.git.allow_dirty, config_hash: s.config_hash,
            param_hash: s.param_hash, instrument: s.instrument, timeframe_preset: s.timeframe_preset, from: s.from,
            to: s.to, run_id: s.run_id, ledger_sha256: e && e.stage === 'finished' ? e.ledger_sha256 : null,
            n_trades: pick('n_trades'), mean_r: pick('mean_r'), sd_r: pick('sd_r'), skew: pick('skew'),
            kurtosis: pick('kurtosis'), sharpe_per_trade: pick('sharpe_per_trade'), r_sha256: pick('r_sha256'),
            weekly_r: pick('weekly_r'), weekly_return: pick('weekly_return'),
            fills: e && e.stage === 'finished' && e.summary && e.summary.fills !== undefined ? e.summary.fills : null,
            halt: e && e.stage === 'finished' && e.halt ? e.halt : null,
            strategy: strategyOf(s.config),
            metrics_error: e && e.stage === 'finished' && e.metrics_error ? e.metrics_error : null,
            error: e && e.stage === 'failed' ? `${e.error.name || 'Error'}: ${e.error.message}` : null,
        };
    });
}

/**
 * The summary table as CSV text (the weekly series is left out: it is in the JSON form). A text cell that starts
 * with `=`, `+`, `-`, `@`, a tab or a carriage return gets a leading `'` so a spreadsheet shows it and does not run
 * it; a program that reads the file back strips that one `'`.
 */
function tableToCsv(rows) {
    const lines = [TABLE_COLUMNS.join(',')];
    for (const row of rows) lines.push(TABLE_COLUMNS.map(c => csvCell(row[c])).join(','));
    return lines.join('\n') + '\n';
}

// ------------------------------------------------------------------ return statistics

/**
 * Summary of a run's per-trade R multiples, the inputs of a deflated Sharpe ratio, and the weekly net R series
 * (by exit time, weeks starting Monday 00:00 UTC on or before `from_ms`) that a correlation of trials and a
 * probability of backtest overfitting need. `trades` need `r_multiple` and `exit_ms`; trades without both are
 * left out, as in the run's metrics. Pure.
 */
function summariseReturns(trades, window) {
    const used = trades.filter(t => Number.isFinite(t.r_multiple) && Number.isFinite(t.exit_ms))
        .sort((a, b) => a.exit_ms - b.exit_ms || (a.entry_ms || 0) - (b.entry_ms || 0));
    const rs = used.map(t => t.r_multiple);
    const n = rs.length;
    const mean = n ? rs.reduce((a, b) => a + b, 0) / n : null;
    const sd = n > 1 ? Math.sqrt(rs.reduce((a, r) => a + (r - mean) * (r - mean), 0) / (n - 1)) : null;
    let skew = null;
    let kurtosis = null;
    if (n > 2 && sd > 0) {
        const m2 = rs.reduce((a, r) => a + Math.pow(r - mean, 2), 0) / n;
        const m3 = rs.reduce((a, r) => a + Math.pow(r - mean, 3), 0) / n;
        const m4 = rs.reduce((a, r) => a + Math.pow(r - mean, 4), 0) / n;
        skew = m3 / Math.pow(m2, 1.5);
        kurtosis = m4 / (m2 * m2);
    }
    const grid = weekGrid(window);
    const values = new Array(grid.weeks).fill(0);
    for (const t of used) values[grid.index(t.exit_ms)] += t.r_multiple;
    return {
        n_trades: n, mean_r: mean, sd_r: sd, skew, kurtosis,
        sharpe_per_trade: sd > 0 ? mean / sd : null,
        r_sha256: sha256(JSON.stringify(rs)),
        weekly_r: {week_start: grid.week_start, values: values.map(v => Math.round(v * 1e6) / 1e6)},
    };
}

/**
 * The calendar weeks of a run window, as `weekly_r` uses them: weeks start Monday 00:00 UTC, the first on or before
 * `from_ms`, and run to the week that holds `to_ms`. `index(t)` is the week a time falls in, clamped to the first
 * and the last week (an event exactly at `to_ms` on a Monday 00:00 is in the last week).
 */
function weekGrid(window) {
    const day = 24 * 3600 * 1000;
    const dow = (new Date(window.from_ms).getUTCDay() + 6) % 7;                 // Monday = 0
    const weekStart = Math.floor(window.from_ms / day) * day - dow * day;
    const weeks = Math.max(1, Math.ceil((window.to_ms - weekStart) / WEEK_MS));
    return {weeks, week_start: new Date(weekStart).toISOString().slice(0, 10),
        index: (t) => Math.min(weeks - 1, Math.max(0, Math.floor((t - weekStart) / WEEK_MS)))};
}

/**
 * The weekly return on equity (docs/eval-trials.md, "The weekly return series"): the daily returns of the run's
 * equity (riskmetrics.dailyReturns, the series every risk-based metric uses) compounded into the weeks of `weekly_r`
 * (weekGrid). A daily return belongs to the week that holds the daily point that ends it, as a trade belongs to the
 * week of its exit. A week's return is the product of its daily gross returns minus 1, (1 + r1)(1 + r2)... - 1; a
 * week with no daily return in it is 0, and a partial first or last week holds only the days inside the window, not
 * scaled up. Rounded to 12 decimals. Pure.
 * @param {Array<{time: number, r: number}>} daily  oldest first; each r a finite number at or above -1
 * @param {{from_ms: number, to_ms: number}} window  the run's window, as for summariseReturns
 * @param {string} currency  the unit of the equity (`BTC` for BTC-PERPETUAL, the settlement currency)
 * @returns {{basis: string, currency: string, week_start: string, values: number[], daily_returns: number}}
 */
function summariseEquityReturns(daily, window, currency) {
    if (!Array.isArray(daily) || daily.some(d => !isObject(d) || !Number.isFinite(d.time) || !Number.isFinite(d.r) ||
        d.r < -1)) {
        throw new TrialError('daily returns must be {time, r} with a finite time and r at or above -1', 'BAD_SERIES');
    }
    const grid = weekGrid(window);
    const gross = new Array(grid.weeks).fill(1);
    for (const d of daily) gross[grid.index(d.time)] *= 1 + d.r;
    return {basis: EQUITY_BASIS, currency: currency, week_start: grid.week_start,
        values: gross.map(g => Math.round((g - 1) * 1e12) / 1e12 + 0), daily_returns: daily.length};
}

// ------------------------------------------------------------------ writing

function resolveWriter(options) {
    const writer = options.writer || branchWriter(options.cwd);
    if (!writer) {
        throw new TrialError('Cannot name the ledger writer: the checkout has no branch. Pass a writer name',
            'NO_WRITER');
    }
    if (!WRITER_RE.test(writer)) {
        throw new TrialError(`Writer name must match ${WRITER_RE}: ${writer}`, 'BAD_WRITER');
    }
    return writer;
}

/**
 * Everything that must hold before a trial may start, without writing anything: the family, the writer, the code
 * identity (clean tree unless `allowDirty`), and the ledger (every file verifies, and the working files extend
 * `options.reference`, the committed copy, when one is given). Returns the context startTrial uses.
 * options: {trialsDir, writer, git, allowDirty, reference, cwd}.
 */
function preflight(input, options = {}) {
    if (!input || typeof input.family !== 'string' || input.family === '') {
        throw new TrialError('A trial needs a family: name the strategy variant in the config (family)', 'NO_FAMILY');
    }
    if (!FAMILY_RE.test(input.family)) {
        throw new TrialError(`Family must match ${FAMILY_RE} (lower case letters, digits, ".", "_", "-"): ` +
            `${input.family}`, 'BAD_FAMILY');
    }
    if (input.purpose !== undefined && input.purpose !== null &&
        (typeof input.purpose !== 'string' || input.purpose.length > MAX_PURPOSE)) {
        throw new TrialError(`Purpose must be text of at most ${MAX_PURPOSE} characters`, 'BAD_PURPOSE');
    }
    const writer = resolveWriter(options);
    const gitState = options.git || readGitState(options.cwd);
    if (!HEX40.test(gitState.commit || '') || typeof gitState.dirty !== 'boolean') {
        throw new TrialError('Cannot read the git commit and tree state of the code; a trial must name its code',
            'NO_GIT');
    }
    // Before the run folder exists and before anything is replayed: a refusal here can never leave a result with
    // no trial, because no result has been made yet
    assertNoLocalPaths({input, git_dirty_paths: gitState.dirty_paths || []});
    if (gitState.dirty && !options.allowDirty) {
        const count = gitState.dirty_count === null ? 'uncommitted' : gitState.dirty_count;
        throw new TrialError(`The working tree has ${count} ` +
            `change(s) outside ${TRIALS_REL}/ (${gitState.dirty_paths.slice(0, 5).join(', ')}): commit them, or ` +
            `pass --allow-dirty, which is recorded in the trial`, 'DIRTY_TREE');
    }
    const trialsDir = options.trialsDir || DEFAULT_TRIALS_DIR;
    // The futures test's trials carry metrics from the futures data: never into a ledger inside the repository. A run
    // on the CME futures data (`cmeFutures` in its config) counts whatever its family or writer is named
    const futuresRun = records.isPrivateName(input.family) || records.isPrivateName(writer) ||
        records.isFuturesConfig(input.config);
    if (futuresRun && records.isInside(REPO_ROOT, trialsDir)) {
        throw new TrialError(`A trial of a CME futures run, or of an ${records.PRIVATE_PREFIX} writer or family, ` +
            'carries results from the futures data and lives in the private records store: pass --records-dir ' +
            '<records-dir> (issue #572; docs/futures-holdout.md, "Where the T28 records live")', 'PRIVATE_LEDGER');
    }
    const view = loadLedgers(trialsDir);
    if (!view.ok) throw new TrialError(`Trial ledger does not verify: ${view.error}`, 'LEDGER_BROKEN');
    // A run id an amend record already names would make the merged ledger stop verifying (checkAmendsAgainstRuns)
    if (input.runId !== undefined && view.records.some(r => r.stage === AMEND_STAGE && r.run_id === input.runId)) {
        throw new TrialError(`Run id ${input.runId} is already named by an amend record in the ledger: pick another ` +
            'run id', 'RUN_ID_AMENDED');
    }
    if (options.reference) {
        const against = checkAgainst(view.texts, options.reference);
        if (!against.ok) throw new TrialError(`Trial ledger does not extend the committed copy: ${against.error}`,
            'LEDGER_BROKEN');
    }
    return {writer, git: gitState, allowDirty: Boolean(options.allowDirty), trialsDir, view};
}

/**
 * Refuse a value that holds a local absolute path (a home directory, `/tmp/...`, `~/...`, a Windows drive path).
 * The error names each field and the kind of path, never the path. Used on every record before it is written.
 */
function assertNoLocalPaths(value) {
    const found = findLocalPaths(value);
    if (found.length === 0) {
        return;
    }
    const list = found.slice(0, 5).map(f => `${f.field} (${f.kind})`).join(', ');
    const more = found.length > 5 ? ` and ${found.length - 5} more` : '';
    throw new TrialError(`A trial record may not hold a local absolute path: ${list}${more}. Store paths ` +
        'relative to the repo or the data root (docs/eval-trials.md, "Local paths")', 'LOCAL_PATH');
}

function appendLine(file, record) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
}

/**
 * Write the `started` record. Call it before the replay begins. It checks the ledger again under a lock, marks a
 * repeat of an earlier finished trial (`repeat_of`), and appends one line to `<trialsDir>/<writer>.jsonl`.
 * `input` has: family, purpose, runId, config, configHash, paramHash, params, instrument, venue, from, to,
 * timeframes, timeframePreset, costs, data. `options.time` is the record time (passed in).
 * Returns {trialId, writer, trialsDir, configHash, runId, record}.
 */
function startTrial(input, options = {}) {
    const time = toIso(options.time, 'time');
    const ctx = preflight(input, options);
    const file = path.join(ctx.trialsDir, `${ctx.writer}${FILE_EXT}`);
    return withLock(file, () => {
        const view = loadLedgers(ctx.trialsDir);
        if (!view.ok) throw new TrialError(`Trial ledger does not verify: ${view.error}`, 'LEDGER_BROKEN');
        const own = view.files.find(f => f.writer === ctx.writer);
        const seq = (own ? own.count : 0) + 1;
        const prev = own ? own.head : GENESIS_PREV;
        const commit = ctx.git.commit;
        const trialId = trialIdFor({writer: ctx.writer, seq, configHash: input.configHash, commit, time});
        const probe = {config_hash: input.configHash, git: {commit, dirty_sha256: ctx.git.dirty_sha256},
            data: {manifest_sha256: input.data.manifest_sha256}};
        const key = repeatKey(probe);
        const repeat = buildTrials(view).find(t => t.status === 'finished' && repeatKey(t.started) === key);
        const record = {
            v: VERSION, seq, writer: ctx.writer, trial_id: trialId, stage: 'started', time,
            family: input.family, purpose: input.purpose || '',
            git: {commit: ctx.git.commit, dirty: ctx.git.dirty, allow_dirty: ctx.allowDirty,
                dirty_count: ctx.git.dirty_count, dirty_paths: ctx.git.dirty_paths, dirty_sha256: ctx.git.dirty_sha256},
            config_hash: input.configHash, param_hash: input.paramHash,
            repeat_of: repeat ? repeat.trial_id : null,
            run_id: input.runId, config: input.config, params: input.params,
            instrument: input.instrument, venue: input.venue, from: toIso(input.from, 'from'),
            to: toIso(input.to, 'to'), timeframes: input.timeframes, timeframe_preset: input.timeframePreset,
            costs: input.costs, data: input.data, prev,
        };
        const problem = validateStarted(record);
        if (problem) throw new TrialError(`Trial record is not valid: ${problem}`, 'BAD_RECORD');
        assertNoLocalPaths(record);
        appendLine(file, record);
        return {trialId, writer: ctx.writer, trialsDir: ctx.trialsDir, configHash: input.configHash,
            runId: input.runId, record};
    });
}

function endTrial(handle, stage, fields, options) {
    const time = toIso(options.time, 'time');
    const file = path.join(handle.trialsDir, `${handle.writer}${FILE_EXT}`);
    return withLock(file, () => {
        const check = checkChainText(readTextOrNull(file), handle.writer);
        if (!check.ok) throw new TrialError(`Trial ledger does not verify: ${check.error}`, 'LEDGER_BROKEN');
        const record = Object.assign({
            v: VERSION, seq: check.count + 1, writer: handle.writer, trial_id: handle.trialId, stage, time,
            config_hash: handle.configHash, run_id: handle.runId,
        }, fields, {prev: check.head});
        const problem = validateRecord(record, check.count, handle.writer);
        if (problem) throw new TrialError(`Trial record is not valid: ${problem}`, 'BAD_RECORD');
        const open = check.records.some(r => r.trial_id === handle.trialId && r.stage === 'started') &&
            !check.records.some(r => r.trial_id === handle.trialId && r.stage !== 'started');
        if (!open) throw new TrialError(`Trial ${handle.trialId} is not open in the ledger`, 'NOT_OPEN');
        assertNoLocalPaths(record);
        appendLine(file, record);
        return record;
    });
}

/** A halt record with local paths removed from its engine-written text fields (`measured`, `threshold`, `reason`). */
function redactHaltText(halt) {
    const out = Object.assign({}, halt);
    for (const key of ['measured', 'threshold', 'reason']) {
        if (typeof out[key] === 'string') {
            out[key] = redactLocalPaths(out[key], REPO_ROOT);
        }
    }
    return out;
}

/**
 * Write the `finished` record: {ledgerSha256, wallSeconds, metrics (an object from summariseReturns, or null),
 * metricsError (text, optional), summary (optional counts)}.
 */
function finishTrial(handle, fields, options = {}) {
    const extra = {ledger_sha256: fields.ledgerSha256, wall_seconds: fields.wallSeconds,
        summary: fields.summary || null, metrics: fields.metrics || null};
    // `halt`: the risk-limit halt record, or null for a run that was not halted. Left out when the caller gives none.
    // Its free text comes from the engine (a state-file error message can name a file), so local paths are redacted
    // as for `error`, rather than letting assertNoLocalPaths refuse the whole record.
    if (fields.halt !== undefined) {
        extra.halt = fields.halt === null ? null : redactHaltText(fields.halt);
    }
    if (fields.metricsError) {
        extra.metrics_error = redactLocalPaths(String(fields.metricsError), REPO_ROOT);
    }
    return endTrial(handle, 'finished', extra, options);
}

/**
 * Write the `failed` record: {error: {name, message}, barsReplayed}. The message is free text that the run made, so
 * a local path in it is replaced (a path under the repo becomes relative, any other becomes `<local-path>`) rather
 * than refused: refusing would lose the record of what happened.
 */
function failTrial(handle, fields, options = {}) {
    const error = fields.error || {};
    return endTrial(handle, 'failed', {
        error: {name: redactLocalPaths(String(error.name || 'Error'), REPO_ROOT),
            message: redactLocalPaths(String(error.message || ''), REPO_ROOT)},
        bars_replayed: fields.barsReplayed === undefined ? null : fields.barsReplayed,
    }, options);
}

/**
 * Records in the view that hold a local absolute path: [{writer, seq, trial_id, fields: [{field, kind}]}]. The
 * writer refuses to make such a record, so this finds the ones made by older code, or by hand. They cannot be
 * committed to a public repo (docs/eval-trials.md, "Local paths").
 */
function findLocalPathRecords(view) {
    const out = [];
    for (const f of view.byFile) {
        for (const rec of f.records) {
            const fields = findLocalPaths(rec);
            if (fields.length) {
                out.push({writer: rec.writer, seq: rec.seq, trial_id: rec.trial_id, fields});
            }
        }
    }
    return out;
}

// ------------------------------------------------------------------ run folders

/**
 * Check run folders against the ledger: every folder with a manifest.json or error.json must carry a trial id that
 * the ledger holds, with the same config hash. Returns {checked, problems: [text]}. Run folders are git-ignored
 * and local, so this only covers the checkout it runs in.
 */
function auditRuns(runsDir, view) {
    const started = new Map();
    for (const rec of view.records) if (rec.stage === 'started') started.set(rec.trial_id, rec);
    const problems = [];
    let checked = 0;
    for (const name of listDir(runsDir)) {
        const dir = path.join(runsDir, name);
        let doc = null;
        for (const file of ['manifest.json', 'error.json']) {
            const text = readTextOrNull(path.join(dir, file));
            if (text !== null) {
                try {
                    doc = JSON.parse(text);
                } catch (error) {
                    problems.push(`${name}/${file}: not valid JSON`);
                }
                break;
            }
        }
        if (doc === null) continue;
        checked++;
        const id = doc.trial && doc.trial.trial_id;
        if (!id) {
            problems.push(`${name}: result without a trial id (it was not run through the ledger)`);
        } else if (!started.has(id)) {
            problems.push(`${name}: trial ${id} is not in the ledger`);
        } else if (started.get(id).config_hash !== doc.config_sha256) {
            problems.push(`${name}: config hash differs from the ledger's record of trial ${id}`);
        }
    }
    return {checked, problems};
}

module.exports = {
    TrialError, startTrial, finishTrial, failTrial, preflight, assertNoLocalPaths, findLocalPathRecords,
    amendEntryHash, AMEND_STAGE, AMEND_VERSION, AMEND_KEYS, HALT_KINDS,
    // Primitives for the amend command (scripts/eval/amend.js), which writes the records
    internals: {withLock, resolveWriter, toIso, isObject, isText, sha256, validateAmend, amendIdFor,
        AMEND_UNKNOWABLE, AMEND_INPUT_KEYS, MAX_UNKNOWN_WHY},
    loadLedgers, checkChainText, checkAgainst, buildTrials, countTrials, configurationKeys, parameterSets,
    summaryTable, tableToCsv,
    summariseReturns, summariseEquityReturns, weekGrid, auditRuns, readGitState, readRefFiles, branchWriter, trialIdFor,
    DEFAULT_TRIALS_DIR, TRIALS_REL, FILE_EXT, TABLE_COLUMNS, STAGES, FAMILY_RE, WRITER_RE,
};
