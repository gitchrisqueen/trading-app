/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The private records store of the futures test (rulings 292 and 293; issue #572; docs/futures-holdout.md, "Where the
 * T28 records live").
 *
 * Every record derived from the futures data lives outside the public repository, in a private records folder
 * (`<records-dir>`): its own local git repository with no remote, mode 0700, outside the public working tree. Inside
 * it the records keep the paths they had in the repository (`eval/futures-access.jsonl`, `eval/futures-holdout/`,
 * `eval/trials/fsd-*.jsonl`, `walkforward/`, `fsd-logs/`, `fsd-scores/`, `runs/`). Commits there give the
 * immutability that "committed at HEAD" gave in the public repository.
 *
 * The public repository commits only `eval/futures-records.sha256`: the store's HEAD commit and a salted sha256 of
 * each record. The bulk output folders (BULK) are one digest each, so the public file names no run folder or window.
 * A plain sha256 of a record with few possible contents could be inverted by trying them all (a holdout sets file has
 * 5^6 = 15,625), so every digest is salted: `sha256(<salt> "\n" <file bytes>)`, with the 256-bit random salt of
 * `records.salt` (SALT_FILE), a file the store tracks and the public file never lists. Without the salt the public
 * file discloses no value; given the store (salt included), an auditor can recompute every line. Format, one entry per
 * line, sorted by name:
 *
 *   # <the header line, HASH_FILE_HEADER>
 *   store-head <40 hex>
 *   <64 hex>  <record path in the store>
 *   <64 hex>  <bulk folder>/
 *
 * A folder digest is the sha256 of the lines `<64 hex>  <path>\n` (salted digests) of every file git tracks under the
 * folder, sorted by path. `npm run eval:futures-records -- --check` checks them all.
 *
 * Nothing here reads market data. Backtest records only: nothing places an order or talks to an exchange.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {execFileSync} = require('child_process');

/** The one documented environment variable that names the store when `--records-dir` is not given. */
const RECORDS_ENV = 'FUTURES_RECORDS_DIR';
/** The public file of hashes, relative to the public repository root. */
const HASH_FILE = 'eval/futures-records.sha256';
const HASH_FILE_HEADER = '# T28 futures records: salted sha256 only, no value (docs/futures-holdout.md, "Where the ' +
    'T28 records live")';
/** The store's secret salt (64 lowercase hex digits and a newline), tracked in the store, never listed in public. */
const SALT_FILE = 'records.salt';
const SALT_TEXT = /^[0-9a-f]{64}\n$/;
/** Folders hashed as one digest each: their file names would show which windows and folds produced output. */
const BULK = Object.freeze(['fsd-logs/', 'runs/', 'walkforward/']);
/** The trial ledger writers and families whose records carry metrics from the futures data. */
const PRIVATE_PREFIX = 'fsd-';
/** Store-relative paths, the same as the records had in the public repository. */
const STORE_PATHS = Object.freeze({evalDir: 'eval', recordDir: 'eval/futures-holdout', trialsDir: 'eval/trials',
    runs: 'runs', walkforward: 'walkforward', scores: 'fsd-scores'});
/** Record paths that must never be tracked by the public repository (they lived there before #572). */
const PUBLIC_FORBIDDEN = Object.freeze(['eval/futures-access.jsonl', 'eval/futures-holdout']);
const SAFE_NAME = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._@+-][A-Za-z0-9._@+/-]*$/;
const HEX40 = /^[0-9a-f]{40}$/;

class RecordsStoreError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'RecordsStoreError';
        this.code = code;
    }
}

const fail = (code, message) => {
    throw new RecordsStoreError(message, code);
};
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const DOCS = 'docs/futures-holdout.md, "Where the T28 records live"';

/** True for a writer or family name whose trial records stay private (`fsd-...`). */
const isPrivateName = (name) => typeof name === 'string' && name.startsWith(PRIVATE_PREFIX);

/** The real path of `p`, or of its nearest existing parent joined with the rest (a folder not made yet). */
function realish(p) {
    const abs = path.resolve(p);
    let base = abs;
    const rest = [];
    while (!fs.existsSync(base)) {
        // The file system root always exists, so this ends
        rest.unshift(path.basename(base));
        base = path.dirname(base);
    }
    return path.join(fs.realpathSync(base), ...rest);
}

/** True when `child` is `parent` or inside it (both resolved through symbolic links). */
function isInside(parent, child) {
    const rel = path.relative(realish(parent), realish(child));
    // Only a first segment that is exactly `..` leaves the parent: `..records` is a folder inside it
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * True for a run config or walk-forward config of the CME futures test: its run reads the futures data, so its
 * records are private whatever its family or writer is named (`cmeFutures` on the config, its `base`, or a candidate's
 * overrides).
 */
function isFuturesConfig(config) {
    if (!config || typeof config !== 'object') return false;
    if (config.cmeFutures || (config.base && config.base.cmeFutures)) return true;
    const candidates = Array.isArray(config.candidates) ? config.candidates : [];
    return candidates.some((c) => Boolean(c && c.overrides && c.overrides.cmeFutures));
}

/** The store folder: `given` (a `--records-dir`), else the environment variable, else a refusal. */
function resolveRecordsDir(given, env = process.env) {
    const dir = given || (env || {})[RECORDS_ENV];
    if (!dir || typeof dir !== 'string') {
        fail('RECORDS_DIR_MISSING', `Name the private records store: --records-dir <records-dir> or ${RECORDS_ENV} ` +
            `(${DOCS})`);
    }
    return path.resolve(dir);
}

/** git in the store, with no GIT_* variable from the caller's environment (they could point it elsewhere). */
function storeGit(dir) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    return (args) => execFileSync('git', ['-C', dir, ...args], {encoding: 'utf8', env,
        stdio: ['ignore', 'pipe', 'pipe']});
}

/**
 * The shape every command checks before it writes or reads a record (issue #572). Refuses, in order:
 *   RECORDS_DIR_MISSING     the folder does not exist or is not a folder;
 *   RECORDS_DIR_MODE        its mode is not 0700 (owner only);
 *   RECORDS_DIR_INSIDE_REPO it is inside the public repository's working tree, or holds it;
 *   RECORDS_NOT_GIT         it is not the top folder of a git repository;
 *   RECORDS_HAS_REMOTE      that repository has a remote (records are never pushed anywhere).
 * Reads nothing else and writes nothing.
 * @param {string} dir
 * @param {{repoRoot: string, git?: function(string[]): string}} options
 * @returns {{root: string, git: function(string[]): string}}
 */
function checkShape(dir, {repoRoot, git}) {
    let stat;
    try {
        stat = fs.statSync(dir);
    } catch (error) {
        fail('RECORDS_DIR_MISSING', `The records store <records-dir> does not exist (${error.code}) (${DOCS})`);
    }
    if (!stat.isDirectory()) fail('RECORDS_DIR_MISSING', `The records store <records-dir> is not a folder (${DOCS})`);
    const root = fs.realpathSync(dir);
    const mode = stat.mode & 0o777;
    if (mode !== 0o700) {
        fail('RECORDS_DIR_MODE', `The records store <records-dir> has mode ${mode.toString(8).padStart(4, '0')}, ` +
            `not 0700: run chmod 700 on it (${DOCS})`);
    }
    if (isInside(repoRoot, root) || isInside(root, repoRoot)) {
        fail('RECORDS_DIR_INSIDE_REPO', 'The records store <records-dir> overlaps the public repository\'s working ' +
            `tree: it must lie outside it (${DOCS})`);
    }
    const run = git || storeGit(root);
    let top;
    try {
        top = run(['rev-parse', '--show-toplevel']).trim();
    } catch (error) {
        top = null;
    }
    if (top === null || fs.realpathSync(top) !== root) {
        fail('RECORDS_NOT_GIT', `The records store <records-dir> is not the top folder of a git repository: run ` +
            `git init in it (${DOCS})`);
    }
    if (run(['remote']).trim() !== '') {
        fail('RECORDS_HAS_REMOTE', `The records store <records-dir> has a git remote: records are never pushed; ` +
            `remove the remote (${DOCS})`);
    }
    return {root, git: run};
}

/**
 * The shape (checkShape), then a clean store with a commit. Refuses:
 *   RECORDS_NO_COMMIT  the repository has no commit yet;
 *   RECORDS_DIRTY      `git status` lists a modified, untracked or ignored file: commit the records first.
 * @returns {{root: string, git: function, head: string}}
 */
function checkClean(dir, options) {
    const store = checkShape(dir, options);
    let head;
    try {
        head = store.git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).trim();
    } catch (error) {
        head = '';
    }
    if (!HEX40.test(head)) fail('RECORDS_NO_COMMIT', `The records store <records-dir> has no commit yet (${DOCS})`);
    const dirty = store.git(['status', '--porcelain', '--untracked-files=all', '--ignored']).split('\n')
        .filter(Boolean);
    if (dirty.length) {
        const paths = dirty.map((l) => l.slice(3));
        const locks = paths.filter((p) => p.endsWith('.lock'));
        const lockHint = locks.length ? ` A lock file (${locks.slice(0, 5).join(', ')}): a command runs, or one was ` +
            'killed. Confirm none runs, then trash the lock; never commit it.' : ' Commit the records there first.';
        fail('RECORDS_DIRTY', `The records store <records-dir> is not clean (${dirty.length} paths: ` +
            `${paths.slice(0, 5).join(', ')}).${lockHint} (${DOCS})`);
    }
    return Object.assign(store, {head});
}

/** The salted digest of a record's bytes: sha256 of the salt, a newline, then the bytes. */
const saltedDigest = (salt, bytes) => crypto.createHash('sha256').update(`${salt}\n`).update(bytes).digest('hex');

/** The salt from its file's text, or RECORDS_NO_SALT. */
function parseSalt(text) {
    if (typeof text !== 'string' || !SALT_TEXT.test(text)) {
        fail('RECORDS_NO_SALT', `The records store has no valid ${SALT_FILE} (64 lowercase hex digits and a ` +
            `newline): run npm run eval:futures-records -- --init, then commit it in the store (${DOCS})`);
    }
    return text.slice(0, 64);
}

/**
 * Write a new random salt (256 bits) to `<records-dir>/records.salt`, mode 0600, in a store that passes checkShape
 * and has none (RECORDS_SALT_EXISTS otherwise: a salt is never replaced, as the published digests depend on it).
 * @returns {string} the salt file's path
 */
function initSalt(dir, {repoRoot}) {
    const store = checkShape(dir, {repoRoot});
    const file = path.join(store.root, SALT_FILE);
    if (fs.existsSync(file)) {
        fail('RECORDS_SALT_EXISTS', `The records store already has ${SALT_FILE}: a salt is never replaced (${DOCS})`);
    }
    fs.writeFileSync(file, `${crypto.randomBytes(32).toString('hex')}\n`, {mode: 0o600, flag: 'wx'});
    return file;
}

/**
 * The salted digest of every file the store's git tracks, at a clean HEAD: each record by its path, each bulk folder
 * as one digest; the salt file itself is never listed. Refuses RECORDS_NO_SALT (no tracked, valid salt file) and
 * RECORDS_BAD_FILE (a tracked symbolic link, or a path outside SAFE_NAME: letters, digits and `._@+-/`, no leading
 * `/`, no `.` or `..` segment).
 * @param {{root: string, git: function, head: string}} store  as checkClean
 * @returns {{head: string, entries: Map<string, string>}}
 */
function computeHashes(store) {
    const names = store.git(['ls-files', '-z']).split('\0').filter(Boolean).sort();
    if (!names.includes(SALT_FILE)) parseSalt(null);
    const salt = parseSalt(fs.readFileSync(path.join(store.root, SALT_FILE), 'utf8'));
    const entries = new Map();
    const bulk = new Map(BULK.map((b) => [b, []]));
    for (const name of names) {
        const file = path.join(store.root, name);
        if (!SAFE_NAME.test(name) || fs.lstatSync(file).isSymbolicLink()) {
            fail('RECORDS_BAD_FILE', 'The records store tracks a symbolic link or a file whose name is not plain ' +
                'letters, digits and ._@+-/ (no leading /, no . or .. segment): rename or remove it there, commit, ' +
                `and try again (${DOCS})`);
        }
        if (name === SALT_FILE) continue;
        const line = `${saltedDigest(salt, fs.readFileSync(file))}  ${name}`;
        const folder = BULK.find((b) => name.startsWith(b));
        if (folder) bulk.get(folder).push(`${line}\n`);
        else entries.set(name, line.slice(0, 64));
    }
    for (const [folder, lines] of bulk) {
        if (lines.length) entries.set(folder, sha256(lines.join('')));
    }
    return {head: store.head, entries: new Map([...entries].sort((a, b) => (a[0] < b[0] ? -1 : 1)))};
}

/** The public hash file's text for computeHashes' result. */
function renderHashFile({head, entries}) {
    return [HASH_FILE_HEADER, `store-head ${head}`, ...[...entries].map(([name, hex]) => `${hex}  ${name}`)]
        .join('\n') + '\n';
}

/** The hash file's head and entries, or RECORDS_HASH_FILE_INVALID. */
function parseHashFile(text) {
    const bad = (why) => fail('RECORDS_HASH_FILE_INVALID', `${HASH_FILE} is not a records hash file: ${why}`);
    if (typeof text !== 'string' || !text.endsWith('\n')) bad('it does not end with a newline');
    let head = null;
    const entries = new Map();
    for (const line of text.slice(0, -1).split('\n')) {
        if (line.startsWith('#')) continue;
        const h = /^store-head ([0-9a-f]{40})$/.exec(line);
        const e = /^([0-9a-f]{64}) {2}(\S+)$/.exec(line);
        if (h) {
            if (head !== null) bad('it names the store head twice');
            head = h[1];
        } else if (e && SAFE_NAME.test(e[2])) {
            if (entries.has(e[2])) bad(`it lists ${e[2]} twice`);
            entries.set(e[2], e[1]);
        } else {
            bad('a line is neither a comment, the store head nor "<64 hex>  <path>"');
        }
    }
    if (head === null) bad('it names no store head');
    return {head, entries};
}

/**
 * The public hash file as committed: it must exist, be tracked by the public repository's git, and parse.
 *   RECORDS_HASH_FILE_MISSING  no such file, or git does not track it;
 *   RECORDS_HASH_FILE_INVALID  it does not parse.
 * (A tracked file with uncommitted edits is the holdout command's TREE_DIRTY.)
 */
function readCommittedHashes(repoRoot, git) {
    let text;
    try {
        text = fs.readFileSync(path.join(repoRoot, HASH_FILE), 'utf8');
    } catch (error) {
        fail('RECORDS_HASH_FILE_MISSING', `${HASH_FILE} does not exist: publish the store's hashes first ` +
            '(npm run eval:futures-records -- --write)');
    }
    try {
        git(['ls-files', '--error-unmatch', '--', HASH_FILE]);
    } catch (error) {
        fail('RECORDS_HASH_FILE_MISSING', `${HASH_FILE} is not committed in the public repository`);
    }
    return parseHashFile(text);
}

/**
 * Everything the holdout gate needs of the store (issue #572): the shape, a clean store, and every record's sha256 and
 * the store HEAD equal to the committed public hashes. Refuses with checkShape's and checkClean's codes, then:
 *   RECORDS_HEAD_MISMATCH  the store's HEAD is not the committed `store-head`;
 *   RECORDS_HASH_MISMATCH  a listed record (or folder digest) is missing or has another sha256;
 *   RECORDS_UNLISTED       the store tracks a record the public file does not list.
 * Reads no market data and writes nothing.
 * @param {string} dir  the store
 * @param {{repoRoot: string, git: function(string[]): string, storeGit?: function}} options  `git` is the public one
 * @returns {{root: string, git: function, head: string, entries: Map}}
 */
function verifyStore(dir, {repoRoot, git, storeGit: run}) {
    const store = checkClean(dir, {repoRoot, git: run});
    const committed = readCommittedHashes(repoRoot, git);
    if (store.head !== committed.head) {
        fail('RECORDS_HEAD_MISMATCH', `The records store's HEAD is ${store.head}, ${HASH_FILE} names ` +
            `${committed.head}: publish the hashes of the store as it is, or restore it`);
    }
    const now = computeHashes(store);
    for (const [name, hex] of committed.entries) {
        if (!now.entries.has(name)) fail('RECORDS_HASH_MISMATCH', `${HASH_FILE} lists ${name}, the store has none`);
        if (now.entries.get(name) !== hex) {
            fail('RECORDS_HASH_MISMATCH', `${name} in the records store does not have the digest ${HASH_FILE} lists`);
        }
    }
    const extra = [...now.entries.keys()].filter((name) => !committed.entries.has(name));
    if (extra.length) {
        fail('RECORDS_UNLISTED', `The records store tracks ${extra.length} record(s) ${HASH_FILE} does not list: ` +
            extra.slice(0, 5).join(', '));
    }
    return Object.assign(store, {entries: now.entries});
}

/**
 * Refuse (PUBLIC_RECORD) when the public repository tracks a record path that now lives in the store.
 * @param {function(string[]): string} git  the public repository's git
 */
function assertNoPublicRecords(git) {
    const tracked = git(['ls-files', '--', ...PUBLIC_FORBIDDEN]).split('\n').filter(Boolean);
    if (tracked.length) {
        fail('PUBLIC_RECORD', `The public repository tracks ${tracked.length} record path(s) that belong in the ` +
            `private records store (${PUBLIC_FORBIDDEN.join(', ')}): ${DOCS}`);
    }
}

/**
 * Refuse (OUTSIDE_RECORDS) a path a command would write or read a record at, unless it is inside the store.
 * @param {string} root  the store (checkShape's `root`)
 * @param {string} p     the path, absolute or relative to the working folder
 * @param {string} what  what it is, for the message
 */
function assertInStore(root, p, what) {
    if (!isInside(root, p)) {
        fail('OUTSIDE_RECORDS', `${what} must be inside the private records store <records-dir> (${DOCS})`);
    }
}

/**
 * The store of a command that writes records of a walk-forward (walkforward.js, walkforward-costs2x.js), issue #572.
 * A private run (`fsd-` family or writer) needs the store: `recordsDir`, else the environment variable, else
 * RECORDS_DIR_MISSING; the store must pass checkShape. Any other run never uses it: `recordsDir` given for one is
 * refused (RECORDS_NOT_PRIVATE), and the variable is ignored, so the BTC ledgers and outputs stay where they were.
 * @returns {?{root: string, git: function, paths: Object}} null for a run that is not private
 */
function storeForRun({isPrivate, recordsDir, env = process.env, repoRoot}) {
    const given = recordsDir !== undefined && recordsDir !== null && recordsDir !== '';
    if (!isPrivate) {
        if (given) {
            fail('RECORDS_NOT_PRIVATE', `--records-dir is for the futures test's runs only (an ${PRIVATE_PREFIX} ` +
                'family or writer): every other run keeps its records in the repository');
        }
        return null;
    }
    const store = checkShape(resolveRecordsDir(recordsDir, env), {repoRoot});
    return Object.assign(store, {paths: storePaths(store.root)});
}

/** The store's folders, as absolute paths. */
const storePaths = (root) => Object.fromEntries(Object.entries(STORE_PATHS).map(([k, v]) => [k, path.join(root, v)]));

module.exports = {
    RecordsStoreError, resolveRecordsDir, checkShape, checkClean, computeHashes, renderHashFile, parseHashFile,
    readCommittedHashes, verifyStore, assertNoPublicRecords, assertInStore, storeForRun, storePaths, storeGit,
    isInside, isPrivateName, realPath: realish,
    isFuturesConfig, saltedDigest, parseSalt, initSalt,
    RECORDS_ENV, HASH_FILE, HASH_FILE_HEADER, BULK, PRIVATE_PREFIX, STORE_PATHS, PUBLIC_FORBIDDEN, SALT_FILE,
};
