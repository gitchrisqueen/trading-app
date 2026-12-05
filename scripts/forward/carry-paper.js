#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry paper runner (issue #338). It runs the frozen funding-carry rule on the main market's live PUBLIC data,
 * as docs/go-no-go/forward-test-carry-testnet.md fixes it (merged b74351b). It places no orders, holds no API key and
 * reads no key variable: its whole require graph holds no private API client (a test walks it).
 *
 *   node scripts/forward/carry-paper.js [--preflight] [--scratch-state <dir>]
 *
 * Start checks (section 6, "Restart behaviour"), in this order; each refusal is one
 * `ALERT | carry-fwd | <what> | <next action>` line on standard error and the exit code below:
 *   a. the checkout's commit and the runner config's sha256 against CARRY_FWD_EXPECTED_COMMIT and
 *      CARRY_FWD_CONFIG_SHA256, and package-lock.json's sha256 against the config (OF4); then, except with
 *      `--scratch-state`, TRADING_KILL_SWITCH_FILE against the config's kill-switch path (section 3.4);
 *   b. CARRY_FWD_POINT0: an ISO UTC time at exactly 08:00:00, not before 2026-12-09T08:00:00Z;
 *   c. the public host, exactly www.deribit.com;
 *   d. the exchange's clock (`serverTime()` of the reader), within 5 s;
 *   e. the ledger: created with its POINT0 line at the first start (`createLedger`), otherwise opened
 *      (`openLedger({dir, expectedPoint0})`) with its hash chain verified and its POINT0 line equal to this start's;
 *   then, after point 0 on a restart, the paper account rebuilt from the ledger against its last snapshot (OF3).
 * Exit codes (#371): a refusal that is not a stop (arguments, config, unset environment, kill-switch path, point 0,
 * host, modules, clock, ledger) exits 1, so the unit starts the runner again once the cause is fixed; every stop exits
 * 0, so `Restart=on-failure` never restarts a stopped attempt. An OF4 mismatch at a real start (not `--preflight`;
 * the commit, the config's sha256 or package-lock.json's against well-formed expected values) is a stop: with no
 * ledger it writes nothing; with the attempt's ledger (its POINT0 line names the expected commit and config) it writes
 * `stopped`, cause OF4, after the POINT0 line before point 0, and at or after point 0 the alert and `stopped` with no
 * close, as a stop before the restart check (ruling 8). That stop is recorded before any network read (#381): under
 * OF4 the reader is not built and the exchange's clock (check d) is not read. A HEAD or package-lock.json that cannot
 * be read at all is not a mismatch (ruling on #381): one ALERT line, nothing written, exit 1. The same holds at every
 * daily point (ruling (A) on #383): the restart's start check then decides, exit 1 again while it stays unreadable,
 * OF4 once it reads and differs. A refusal whose reason is an error's message (config, clock, arguments, modules,
 * state, a preflight read) prints it as errorText does (#383 item 4): its first line, in printable ASCII with no `|`,
 * cut to 200 characters. Any error nobody expected is one
 * `ALERT | carry-fwd | unexpected error | ...` line: a ledger refusal is OF2 (exit 0); anything else, a full disk
 * included, exits 1.
 * A `stopped` record at start: exit 0, so the unit never restarts a stopped test. A ledger whose chain does not
 * verify at a (non-preflight) restart is OF2: one ALERT line and exit 0, since no record can be appended to it
 * (ruling 9). The kill-switch file at start: with no ledger, an ALERT line and nothing written; with a ledger, the
 * attempt starts as usual and its first poll stops it (section 3.4, scripts/forward/carry-paper-limits.js): only
 * `stopped` before point 0, the whole stop procedure of section 3.2 at or after it. Either way, exit 0.
 *
 * `--preflight` runs the checks, reads the public data (server time, the funding rows of the last 7 days, the last
 * 1-minute bar), prints each result and exits. On the attempt's own state folder it calls neither ledger call and
 * writes nothing: it refuses when that folder is not empty or the kill-switch path exists, else reports that a start
 * would create the ledger. `--scratch-state <dir>` replaces the state folder with <dir> and the kill-switch path with
 * <dir>/kill-switch, creates or opens the ledger there as a start would, and with it the runner never records a
 * decision, in any mode (section 6).
 *
 * The reader, the ledger and the paper-account module are the data build's (#343, #345), loaded through
 * scripts/forward/carry-paper-modules.js. The daily loop is scripts/forward/carry-paper-loop.js. The reader is built
 * with the host, the timeout and the three limits of the hashed config only, and the runner refuses to start when a
 * limit differs from the reader's exported constant. It never passes `env` or `fetchImpl`: either would skip the
 * reader's refusal of proxy and TLS overrides (a test reads the call).
 *
 * The clean-checkout part of OF4 (`git status --porcelain` empty) is the unit's `ExecStartPre=` (coordinator ruling 4
 * on #338): the runner starts no process. The commit, the config's sha256 and package-lock.json's sha256 are checked
 * at this start and again at every daily point (`frozenCheck`, OF4).
 *
 * The risk limits, the kill-switch check every 5 minutes and the stop procedure (section 9 item 4, #339) are
 * scripts/forward/carry-paper-limits.js, given to the loop as its hooks.
 *
 * The runner config is scripts/forward/carry-paper.config.json; its sha256 is CARRY_FWD_CONFIG_SHA256. Its state
 * folder and kill-switch path are relative to the home folder of the user that runs it, so no host path is
 * committed.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const checks = require('./carry-paper-checks');
const core = require('./carry-paper-core');
const limits = require('./carry-paper-limits');
const loop = require('./carry-paper-loop');
const modules = require('./carry-paper-modules');
const {APPROVAL_ID, assertReader, assertLedger, assertLedgerModule, assertPaperAccount, assertHooks,
    guardScratchLedger} = require('./carry-paper-interfaces');

const ROOT = path.join(__dirname, '..', '..');
const CONFIG_PATH = path.join(__dirname, 'carry-paper.config.json');
const PACKAGE_LOCK_PATH = path.join(ROOT, 'package-lock.json');
/** The ledger's file name in the state folder (section 5.3). */
const LEDGER_FILE = 'ledger.jsonl';
const MINUTE_MS = 60000;
const DAY_MS = 24 * 3600000;
/** The kill-switch file is read up to this many bytes: its first line is a cause, never long. */
const KILL_SWITCH_READ_BYTES = 256;

const CONFIG_KEYS = Object.freeze(['version', 'attemptId', 'label', 'instrument', 'strategyConfig', 'marketHost',
    'stateDir', 'killSwitchFile', 'timings', 'reader', 'rules', 'packageLockSha256']);
/** The config schema version. 3: `reader.maxRows` (was `maxRowsPerRead`) and the `rules` block. */
const CONFIG_VERSION = 3;
/** Offsets in ms after the daily point, and periods in ms (sections 1.4, 1.5, 3.4). */
const TIMING_KEYS = Object.freeze(['firstTryMs', 'retryEveryMs', 'decisionLastTryMs', 'decisionDeadlineMs',
    'recordWithinMs', 'fillFirstTryMs', 'fillLastTryMs', 'fillDeadlineMs', 'clockToleranceMs', 'killSwitchCheckMs',
    'restartReadMs']);
/** The reader's transport limits (section 5.3), held in the hashed config (section 5.1). */
const READER_KEYS = Object.freeze(['timeoutMs', 'maxResponseBytes', 'maxBarsPerCall', 'maxRows']);
/** Each reader limit and the reader module's exported constant it must equal. */
const READER_CONSTANTS = Object.freeze({timeoutMs: 'DEFAULT_TIMEOUT_MS', maxResponseBytes: 'MAX_RESPONSE_BYTES',
    maxBarsPerCall: 'MAX_BARS_PER_CALL', maxRows: 'MAX_ROWS'});
/**
 * The runner constants of coordinator ruling 5 on #338 (2026-12-05), held in the hashed config. The runner
 * implements exactly these values, so any other value is refused (the restart-read deadline is
 * `timings.restartReadMs`):
 * - `restartReadFailExitCode`: when the restart reads do not complete by the deadline, the runner writes nothing and
 *   exits with this code, so the unit restarts it;
 * - `restartSnapshotPointMs`: the `pointMs` of a restart snapshot;
 * - `peakSnapshotReasons`: the snapshot reasons that move the running peaks (RL5's drawdown is measured from them);
 * - `lateStartMissAlert`: the alert code that records a day missed because the runner started after its last try.
 */
const RULES = Object.freeze({restartReadFailExitCode: 1, restartSnapshotPointMs: null,
    peakSnapshotReasons: Object.freeze(['daily', 'end']), lateStartMissAlert: 'read-failed'});
/** The decision is recorded by 08:03:00, the end of the E1 window (section 1.5). */
const RECORD_BY_MS = 3 * MINUTE_MS;

// ------------------------------------------------------------------ arguments and config

/** @returns {{preflight: boolean, scratchState: (string|null)}} */
function parseArgs(argv) {
    const out = {preflight: false, scratchState: null};
    const seen = new Set();
    const once = (flag) => {
        if (seen.has(flag)) {
            throw new Error(`${flag} given twice`);
        }
        seen.add(flag);
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--preflight') {
            once(a);
            out.preflight = true;
        } else if (a === '--scratch-state' || a.startsWith('--scratch-state=')) {
            once('--scratch-state');
            const value = a === '--scratch-state' ? argv[++i] : a.slice('--scratch-state='.length);
            if (!value || value.startsWith('--')) {
                throw new Error('--scratch-state needs a folder');
            }
            out.scratchState = value;
        } else {
            throw new Error(`unknown argument ${a}`);
        }
    }
    return out;
}

function relativeInside(value, key) {
    if (typeof value !== 'string' || value.length === 0 || path.isAbsolute(value) ||
        value.split(/[\\/]/).includes('..') || value.startsWith('~')) {
        throw new Error(`config ${key} must be a relative path inside the home folder, got ${JSON.stringify(value)}`);
    }
}

function wholeMsObject(obj, keys, name) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        throw new Error(`config ${name} must be an object`);
    }
    for (const key of Object.keys(obj)) {
        if (!keys.includes(key)) {
            throw new Error(`config ${name} has an unknown key ${key}`);
        }
    }
    for (const key of keys) {
        if (!Number.isInteger(obj[key]) || obj[key] <= 0) {
            throw new Error(`config ${name}.${key} must be a whole number above 0, got ${JSON.stringify(obj[key])}`);
        }
    }
}

/**
 * The kill-switch path must lie inside the state folder: the unit's `ProtectHome=tmpfs` hides every other path under
 * the home folder, so a kill-switch file elsewhere would read as "no such file" for the whole attempt.
 */
function checkKillSwitchInside(stateDir, killSwitchFile) {
    const rel = path.relative(path.resolve('/', stateDir), path.resolve('/', killSwitchFile));
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`config killSwitchFile must lie inside stateDir, got ${JSON.stringify(killSwitchFile)} and ` +
            `${JSON.stringify(stateDir)}`);
    }
}

/** The order the timings of sections 1.4 and 1.5 must keep. */
function checkTimingOrder(t, r) {
    const rules = [
        [t.firstTryMs < t.decisionLastTryMs, 'firstTryMs < decisionLastTryMs'],
        [t.decisionLastTryMs + r.timeoutMs <= t.decisionDeadlineMs,
            'decisionLastTryMs + reader.timeoutMs <= decisionDeadlineMs'],
        [t.decisionDeadlineMs + t.recordWithinMs <= RECORD_BY_MS, 'decisionDeadlineMs + recordWithinMs <= 08:03:00'],
        [t.fillFirstTryMs < t.fillLastTryMs, 'fillFirstTryMs < fillLastTryMs'],
        [t.fillLastTryMs + r.timeoutMs <= t.fillDeadlineMs, 'fillLastTryMs + reader.timeoutMs <= fillDeadlineMs'],
        [t.retryEveryMs >= r.timeoutMs, 'retryEveryMs >= reader.timeoutMs'],
        [loop.BAR_CHUNK_MS / MINUTE_MS <= r.maxRows, 'one bar read stays under reader.maxRows'],
    ];
    for (const [ok, rule] of rules) {
        if (!ok) {
            throw new Error(`config timings break the rule ${rule}`);
        }
    }
}

/** The `rules` block must hold exactly RULES. */
function checkRules(rules) {
    if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
        throw new Error('config rules must be an object');
    }
    for (const key of Object.keys(rules)) {
        if (!Object.prototype.hasOwnProperty.call(RULES, key)) {
            throw new Error(`config rules has an unknown key ${key}`);
        }
    }
    for (const key of Object.keys(RULES)) {
        if (JSON.stringify(rules[key]) !== JSON.stringify(RULES[key])) {
            throw new Error(`config rules.${key} must be ${JSON.stringify(RULES[key])} (coordinator ruling 5 on ` +
                `#338), got ${JSON.stringify(rules[key])}`);
        }
    }
}

/**
 * The reader limits of the config against the reader module's exported constants: the runner refuses to start when
 * one differs, so the hashed config and the reader cannot drift apart.
 */
function checkReaderLimits(readerConfig, readerModule) {
    for (const [key, name] of Object.entries(READER_CONSTANTS)) {
        if (readerConfig[key] !== readerModule[name]) {
            throw new Error(`config reader.${key} is ${readerConfig[key]}, the reader's ${name} is ` +
                `${readerModule[name]}`);
        }
    }
}

/**
 * Build the public data reader from the hashed config. Only the host, the timeout and the three limits are passed:
 * never `env` or `fetchImpl` (see the header).
 */
function buildReader(config, readerModule) {
    checkReaderLimits(config.reader, readerModule);
    return readerModule.createPublicReader({host: config.marketHost, timeoutMs: config.reader.timeoutMs,
        maxResponseBytes: config.reader.maxResponseBytes, maxRows: config.reader.maxRows,
        maxBarsPerCall: config.reader.maxBarsPerCall});
}

/** Validate the runner config's parsed JSON; returns a frozen copy. */
function parseConfig(bytes, source = 'the runner config') {
    let raw;
    try {
        raw = JSON.parse(bytes.toString('utf8'));
    } catch (err) {
        throw new Error(`${source} is not valid JSON: ${err.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error(`${source} must be a JSON object`);
    }
    for (const key of Object.keys(raw)) {
        if (!CONFIG_KEYS.includes(key)) {
            throw new Error(`${source} has an unknown key ${key}`);
        }
    }
    for (const key of CONFIG_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(raw, key)) {
            throw new Error(`${source} is missing key ${key}`);
        }
    }
    if (raw.version !== CONFIG_VERSION) {
        throw new Error(`${source} version must be ${CONFIG_VERSION}`);
    }
    for (const key of ['attemptId', 'label', 'instrument', 'strategyConfig', 'marketHost']) {
        if (typeof raw[key] !== 'string' || raw[key].length === 0) {
            throw new Error(`config ${key} must be a non-empty string`);
        }
    }
    if (!/^[a-z0-9-]{1,32}$/.test(raw.attemptId)) {
        throw new Error(`config attemptId must match ^[a-z0-9-]{1,32}$, got ${JSON.stringify(raw.attemptId)}`);
    }
    if (typeof raw.packageLockSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.packageLockSha256)) {
        throw new Error('config packageLockSha256 must be a sha256 in lower-case hex');
    }
    relativeInside(raw.stateDir, 'stateDir');
    relativeInside(raw.killSwitchFile, 'killSwitchFile');
    checkKillSwitchInside(raw.stateDir, raw.killSwitchFile);
    wholeMsObject(raw.timings, TIMING_KEYS, 'timings');
    wholeMsObject(raw.reader, READER_KEYS, 'reader');
    checkTimingOrder(raw.timings, raw.reader);
    checkRules(raw.rules);
    return Object.freeze(Object.assign({}, raw, {timings: Object.freeze(Object.assign({}, raw.timings)),
        reader: Object.freeze(Object.assign({}, raw.reader)), rules: RULES}));
}

function loadConfig(file) {
    return parseConfig(fs.readFileSync(file), file);
}

/** The state folder and kill-switch path: the config's (under the home folder), or the scratch folder's. */
function resolveState(config, {homeDir, scratchState}) {
    if (scratchState) {
        const dir = path.resolve(scratchState);
        return {stateDir: dir, killSwitchFile: path.join(dir, 'kill-switch'), scratch: true};
    }
    return {stateDir: path.join(homeDir, config.stateDir), killSwitchFile: path.join(homeDir, config.killSwitchFile),
        scratch: false};
}

// ------------------------------------------------------------------ the checkout's commit, without a process

/** The commit the checkout at `repo` is at, read from its git files (a worktree's `.git` file is followed). */
function readGitHead(repo) {
    const dotGit = path.join(repo, '.git');
    let gitDir = dotGit;
    if (fs.statSync(dotGit).isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (!m) {
            throw new Error(`${dotGit} names no gitdir`);
        }
        gitDir = path.resolve(repo, m[1].trim());
    }
    const commonFile = path.join(gitDir, 'commondir');
    const commonDir = fs.existsSync(commonFile) ? path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim())
        : gitDir;
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}$/.test(head)) {
        return head;
    }
    const ref = /^ref:\s*(\S+)$/.exec(head);
    if (ref) {
        for (const dir of [gitDir, commonDir]) {
            const loose = path.join(dir, ref[1]);
            if (fs.existsSync(loose)) {
                return fs.readFileSync(loose, 'utf8').trim();
            }
        }
        const packed = path.join(commonDir, 'packed-refs');
        if (fs.existsSync(packed)) {
            for (const line of fs.readFileSync(packed, 'utf8').split('\n')) {
                const [sha, name] = line.trim().split(' ');
                if (name === ref[1] && /^[0-9a-f]{40}$/.test(sha)) {
                    return sha;
                }
            }
        }
    }
    throw new Error(`cannot resolve the checkout's HEAD (${head})`);
}

// ------------------------------------------------------------------ the run

/** A file or folder exists. A read error other than "no such file" counts as existing (section 3.4). */
function pathExists(p) {
    try {
        fs.lstatSync(p);
        return true;
    } catch (err) {
        return err.code !== 'ENOENT';
    }
}

/** The first line of a file, read from at most its first KILL_SWITCH_READ_BYTES bytes. Throws if unreadable. */
function readFirstLine(file) {
    const fd = fs.openSync(file, 'r');
    try {
        const buf = Buffer.alloc(KILL_SWITCH_READ_BYTES);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        return buf.subarray(0, n).toString('utf8').split('\n')[0];
    } finally {
        fs.closeSync(fd);
    }
}

const REAL_CLOCK = Object.freeze({
    now: () => Date.now(),
    sleepUntil: (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms - Date.now()))),
});

const DEFAULT_DEPS = Object.freeze({
    configPath: CONFIG_PATH,
    packageLock: () => fs.readFileSync(PACKAGE_LOCK_PATH),
    homeDir: os.homedir(),
    gitHead: () => readGitHead(ROOT),
    clock: REAL_CLOCK,
    reader: (config) => buildReader(config, modules.readerModule()),
    ledgerModule: () => modules.ledgerModule(),
    paperAccount: () => modules.paperAccountModule(),
    files: Object.freeze({
        ledgerExists: (dir) => pathExists(path.join(dir, LEDGER_FILE)),
        dirEntries: (dir) => (pathExists(dir) ? fs.readdirSync(dir) : []),
        exists: pathExists,
        readFirstLine,
    }),
    // null: #339's hooks (carry-paper-limits.js) over the opened ledger; tests may inject others
    hooks: null,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    onLedger: () => {},
    // Errors the top-level handler passes on instead of handling: none in a real run (tests: the fake clock's end)
    rethrow: () => false,
});

const NEXT = Object.freeze({
    arguments: 'run with [--preflight] [--scratch-state <dir>]',
    config: 'restore the runner config of the forward frozen commit',
    killSwitchPath: 'set TRADING_KILL_SWITCH_FILE in the unit to the config\'s kill-switch path under the home folder',
    frozen: 'run the forward frozen commit with the values of the freeze block',
    frozenStop: 'the attempt stops as OF4: do not start the unit again until scripts/forward/systemd/README.md, ' +
        '"Runner exits 0 without a stopped record", says so',
    unreadable: 'not a stop: make the forward frozen checkout readable; the unit starts the runner again',
    point0: 'set CARRY_FWD_POINT0 to the attempt\'s point 0, e.g. 2026-12-09T08:00:00Z',
    host: 'restore the runner config: the market host is www.deribit.com',
    clock: 'fix the host clock (NTP) or the network, then start again',
    modules: 'run a forward frozen commit that holds the reader, the ledger and the paper-account module',
    state: 'a new attempt needs an empty state folder and no kill-switch file (section 3.3)',
    ledger: 'do not start: report the ledger to the owner',
    stopped: 'none: the attempt is over; a new attempt needs a new state folder (section 3.3)',
    killSwitch: 'none: the kill-switch file stops the attempt (section 3.4)',
    read: 'check the main market\'s public API, then run the preflight again',
});

/** A read error for an ALERT line: the first line of its message in printable ASCII, `|` excluded, cut to 200. */
function errorText(err) {
    const e = err || {};
    return String(e.message === undefined ? err : e.message).split(/[\r\n]/)[0].slice(0, 200)
        .replace(/[^\x20-\x7e]|\|/g, '?');
}

/** The freeze block's commit and config sha256 from the unit's environment, in lower case; null when malformed. */
function expectedFrozen(env) {
    const commit = typeof env.CARRY_FWD_EXPECTED_COMMIT === 'string' ? env.CARRY_FWD_EXPECTED_COMMIT.toLowerCase() : '';
    const sha = typeof env.CARRY_FWD_CONFIG_SHA256 === 'string' ? env.CARRY_FWD_CONFIG_SHA256.toLowerCase() : '';
    return /^[0-9a-f]{40}$/.test(commit) && /^[0-9a-f]{64}$/.test(sha) ? {commit, sha} : null;
}

/**
 * The runner's start and run (#338). Never rejects: one top-level handler (#371) turns any unexpected error into one
 * `ALERT | carry-fwd | unexpected error | ...` line. A ledger refusal (`loop.LEDGER_REFUSALS`) is OF2 and exits 0
 * (the loop stops the attempt as OF2 itself; one found at start writes nothing, as ruling 9's OF2 at start); any
 * other error, a filesystem failure of the ledger included, exits 1, so
 * `Restart=on-failure` starts the runner again, unless the ledger already holds `stopped`.
 *
 * @param {Object} options
 * @param {Array<string>} options.argv   the arguments after the script name
 * @param {Object} [options.env]         defaults to process.env; only CARRY_FWD_* names and TRADING_KILL_SWITCH_FILE
 *                                       are read
 * @param {Object} [options.deps]        overrides of DEFAULT_DEPS (tests inject doubles)
 * @returns {Promise<number>} the exit code
 */
async function main({argv, env = process.env, deps = {}}) {
    const d = Object.assign({}, DEFAULT_DEPS, deps);
    const held = {ledger: null};
    try {
        return await start({argv, env, deps, d, held});
    } catch (err) {
        if (d.rethrow(err)) {
            throw err;
        }
        const refusal = loop.isLedgerRefusal(err);
        d.stderr(loop.unexpectedErrorLine(err, refusal ? loop.UNEXPECTED_NEXT.ledger : loop.UNEXPECTED_NEXT.other));
        if (refusal) {
            return 0;
        }
        try {
            // A stopped attempt is never restarted (section 6)
            return held.ledger && held.ledger.last('stopped') ? 0 : 1;
        } catch (e) {
            return 1;
        }
    }
}

/** The body of `main`: the start checks of section 6, then the attempt. */
async function start({argv, env, deps, d, held}) {
    const files = Object.assign({}, DEFAULT_DEPS.files, deps.files);
    // An OF4 mismatch found at a real start (#371): the start is a stop, so every later refusal exits 0 too
    let of4 = null;
    const alert = (what, reason, next) => {
        d.stderr(`ALERT | carry-fwd | ${what}: ${reason} | ${next}`);
        return of4 ? 0 : 1;
    };
    const report = [];
    const pass = (name, detail) => report.push(`PREFLIGHT | carry-fwd | ${name} | ok${detail ? ` | ${detail}` : ''}`);
    const flush = () => report.splice(0).forEach(line => d.stdout(line));

    let args;
    try {
        args = parseArgs(argv);
    } catch (err) {
        return alert('arguments', errorText(err), NEXT.arguments);
    }

    // a. the frozen commit, the config's sha256 and package-lock.json's sha256 (OF4)
    let bytes;
    try {
        bytes = fs.readFileSync(d.configPath);
    } catch (err) {
        return alert('config', errorText(err), NEXT.config);
    }
    const configSha = crypto.createHash('sha256').update(bytes).digest('hex');
    // Ruling on #381 (item 3): a HEAD that cannot be read is not OF4's "differs". One ALERT line and exit 1, before
    // anything is written, so the unit starts the runner again; only a value that reads fine and differs is OF4
    let head;
    try {
        head = d.gitHead();
    } catch (err) {
        return alert('commit unreadable', `the checkout's HEAD cannot be read (${errorText(err)})`, NEXT.unreadable);
    }
    const frozen = checks.checkFrozen({expectedCommit: env.CARRY_FWD_EXPECTED_COMMIT, head,
        expectedSha: env.CARRY_FWD_CONFIG_SHA256, configSha});
    // OF4 at a real start is a stop (sections 3.1 and 3.3, #371): exit 0, and `stopped` once the attempt's ledger is
    // found. A preflight, or expected values that are unset or malformed (a unit not set up), is a refusal: exit 1
    const expected = expectedFrozen(env);
    const startStop = (which, reason) => {
        if (args.preflight || !expected) {
            return alert(`OF4 ${which}`, reason, NEXT.frozen);
        }
        of4 = {which};
        d.stderr(`ALERT | carry-fwd | OF4 ${which}: ${reason} | ${NEXT.frozenStop}`);
        return null;
    };
    if (!frozen.ok) {
        const code = startStop(frozen.which, frozen.reason);
        if (code !== null) {
            return code;
        }
    }
    let config;
    try {
        config = parseConfig(bytes);
    } catch (err) {
        return alert('config', errorText(err), NEXT.config);
    }
    let lockSha = null;
    if (!of4) {
        // Ruling on #381 (item 3), as for the HEAD above. Under an OF4 already found the lockfile is not read: the
        // start is a stop whatever it holds
        try {
            lockSha = crypto.createHash('sha256').update(d.packageLock()).digest('hex');
        } catch (err) {
            return alert('package-lock unreadable', `package-lock.json cannot be read (${errorText(err)})`,
                NEXT.unreadable);
        }
    }
    if (!of4 && lockSha !== config.packageLockSha256) {
        const code = startStop('package-lock', `package-lock.json's sha256 is ${lockSha}, not ` +
            config.packageLockSha256);
        if (code !== null) {
            return code;
        }
    }
    // The POINT0 line names the frozen commit and config: under OF4, the expected ones, which a ledger of this
    // attempt holds; else the checkout's, which equal them
    const commit = of4 ? expected.commit : head.trim().toLowerCase();
    const point0ConfigSha = of4 ? expected.sha : configSha;
    const state = resolveState(config, {homeDir: d.homeDir, scratchState: args.scratchState});
    if (!state.scratch && !of4) {
        // Section 3.4: the unit's kill-switch path is the config's, so the config hash covers it
        const ks = env.TRADING_KILL_SWITCH_FILE;
        if (typeof ks !== 'string' || !path.isAbsolute(ks) || path.normalize(ks) !== state.killSwitchFile) {
            return alert('kill-switch path', `TRADING_KILL_SWITCH_FILE ${ks === undefined ? 'is unset' :
                'differs from the config\'s kill-switch path'}`, NEXT.killSwitchPath);
        }
    }
    if (!of4) {
        pass('frozen', `commit ${commit}, config sha256 ${configSha}, package-lock sha256 ${lockSha}`);
    }

    // b. point 0
    const p0 = checks.checkPoint0(env.CARRY_FWD_POINT0);
    if (!p0.ok) {
        return alert('point 0', p0.reason, NEXT.point0);
    }
    pass('point0', env.CARRY_FWD_POINT0);

    // c. the public host
    const host = checks.checkHost(config.marketHost);
    if (!host.ok) {
        return alert('host', host.reason, NEXT.host);
    }
    pass('host', config.marketHost);

    // d. the exchange's clock, through the reader. An OF4 stop found at start needs no network (#381, item 2): the
    // commit and hash checks are local, so the stop is recorded with no reader and no read, by the host's clock. Only
    // the stop's own records follow, and a stop before the restart check makes no close (ruling 8), so none reads
    let reader = null;
    let clock = {ok: true, offsetMs: 0};
    if (!of4) {
        try {
            reader = assertReader(d.reader(config));
        } catch (err) {
            return alert('modules', errorText(err), NEXT.modules);
        }
        try {
            const before = d.clock.now();
            const server = await reader.serverTime();
            clock = checks.checkClock({serverMs: server && server.ms, before, after: d.clock.now(),
                toleranceMs: config.timings.clockToleranceMs});
        } catch (err) {
            clock = {ok: false, reason: err.message};
        }
        if (!clock.ok) {
            return alert('clock', errorText(clock.reason), NEXT.clock);
        }
        pass('clock', `offset ${clock.offsetMs} ms, tolerance ${config.timings.clockToleranceMs} ms`);
    }
    const exNow = () => d.clock.now() + clock.offsetMs;

    // e. the ledger
    if (args.preflight && !state.scratch) {
        // On the attempt's own folder: no ledger call, nothing written (sections 5.3 and 6)
        let entries;
        try {
            entries = files.dirEntries(state.stateDir);
        } catch (err) {
            return alert('state', errorText(err), NEXT.state);
        }
        if (entries.length) {
            return alert('state', `the attempt's state folder is not empty (${entries.length} entries)`, NEXT.state);
        }
        if (files.exists(state.killSwitchFile)) {
            return alert('state', 'the attempt\'s kill-switch path exists', NEXT.state);
        }
        pass('ledger', 'state folder empty, no kill-switch file: a start would create the ledger');
        return preflightReads({d, config, reader, exNow, report, flush, alert});
    }
    let paper = null;
    let ledgerModule;
    try {
        if (!args.preflight) {
            paper = assertPaperAccount(d.paperAccount());
        }
        ledgerModule = assertLedgerModule(d.ledgerModule());
    } catch (err) {
        return alert('modules', errorText(err), NEXT.modules);
    }
    const point0Line = {point0Ms: p0.ms, point0: env.CARRY_FWD_POINT0, attemptId: config.attemptId, commit,
        configSha256: point0ConfigSha, startingEquityBtc: 1, approvalId: APPROVAL_ID, schema: 1};
    if (of4 && !files.ledgerExists(state.stateDir)) {
        // OF4 at a start with no ledger: nothing is written and no ledger is created (#371, item 7)
        flush();
        return 0;
    }
    // Errata 2 (#363): a kill-switch file at a start with no ledger yet writes nothing and creates no ledger
    if (!files.ledgerExists(state.stateDir) && files.exists(state.killSwitchFile)) {
        if (args.preflight) {
            report.push('PREFLIGHT | carry-fwd | kill-switch | present | the runner would stop; no ledger is created');
            flush();
            return 0;
        }
        flush();
        d.stderr(`ALERT | carry-fwd | kill switch: the kill-switch file exists at start, and there is no ledger | ` +
            NEXT.killSwitch);
        return 0;
    }
    let ledger;
    let restart;
    let chain;
    let broken = false;
    try {
        restart = files.ledgerExists(state.stateDir);
        ledger = assertLedger(restart ? ledgerModule.openLedger({dir: state.stateDir, expectedPoint0: point0Line})
            : ledgerModule.createLedger({dir: state.stateDir, point0: point0Line}));
        if (state.scratch) {
            ledger = guardScratchLedger(ledger);
        }
        const verified = ledger.verifyChain();
        broken = !verified || verified.ok !== true;
        chain = checks.checkLedger({chain: verified, firstLine: ledger.firstLine(), expected: point0Line});
    } catch (err) {
        broken = Boolean(err) && err.name === 'LedgerError' && err.code === 'BAD_CHAIN';
        chain = {ok: false, reason: errorText(err)};
    }
    if (!chain.ok) {
        if (broken && restart && !args.preflight) {
            // OF2 at start (ruling 9): the chain cannot take a record, and starting again cannot mend it
            flush();
            d.stderr(loop.alertLine('OF2', []));
            return 0;
        }
        return alert('ledger', chain.reason, NEXT.ledger);
    }
    d.onLedger(ledger);
    held.ledger = ledger;
    pass('ledger', `${restart ? 'opened' : 'created'}${state.scratch ? ', scratch state' : ''}`);

    const stopped = ledger.last('stopped');
    if (stopped) {
        flush();
        d.stderr(`ALERT | carry-fwd | stopped: the ledger holds a stopped record (cause ${stopped.cause}) | ` +
            NEXT.stopped);
        return 0;
    }
    const killSwitch = files.exists(state.killSwitchFile);
    if (args.preflight) {
        if (killSwitch) {
            report.push('PREFLIGHT | carry-fwd | kill-switch | present | the runner would stop');
            flush();
            return 0;
        }
        return preflightReads({d, config, reader, exNow, report, flush, alert});
    }
    flush();
    // OF4 at every daily point: the same three hashes as check a, read again (section 5.1). Ruling (A) on #383: a HEAD
    // or package-lock.json that cannot be read at all is not OF4's "differs". It returns `{unreadable}`, the ALERT line
    // of the start check; the loop prints it, writes nothing and exits 1, and the start check of the restart decides
    const frozenCheck = () => {
        let headNow;
        try {
            headNow = d.gitHead();
        } catch (err) {
            return {unreadable: `ALERT | carry-fwd | commit unreadable: the checkout's HEAD cannot be read ` +
                `(${errorText(err)}) | ${NEXT.unreadable}`};
        }
        let shaNow;
        try {
            shaNow = crypto.createHash('sha256').update(fs.readFileSync(d.configPath)).digest('hex');
        } catch (err) {
            shaNow = `unreadable (${err.code})`;
        }
        const f = checks.checkFrozen({expectedCommit: env.CARRY_FWD_EXPECTED_COMMIT, head: headNow,
            expectedSha: env.CARRY_FWD_CONFIG_SHA256, configSha: shaNow});
        if (!f.ok) {
            return {which: f.which, reason: f.reason};
        }
        let lockNow;
        try {
            lockNow = crypto.createHash('sha256').update(d.packageLock()).digest('hex');
        } catch (err) {
            return {unreadable: `ALERT | carry-fwd | package-lock unreadable: package-lock.json cannot be read ` +
                `(${errorText(err)}) | ${NEXT.unreadable}`};
        }
        return lockNow === config.packageLockSha256 ? null : {which: 'package-lock',
            reason: `package-lock.json's sha256 is ${lockNow}, not ${config.packageLockSha256}`};
    };
    const hooks = assertHooks(d.hooks || limits.createHooks({ledger, killSwitchFile: state.killSwitchFile, files,
        frozenCheck}));
    if (of4) {
        // OF4 at start, with the attempt's ledger: the stop, before the restart check (#371, item 7). Before point 0
        // only `stopped` (section 3.3); at or after it the alert and `stopped`, with no close (ruling 8)
        return loop.runAttempt({config, reader, ledger, paper, clock: d.clock, offsetMs: clock.offsetMs, restart,
            scratch: state.scratch, hooks, frozenCheck, stdout: d.stdout, stderr: d.stderr,
            stopAtStart: {cause: 'OF4', values: [checks.FROZEN_VALUE[of4.which]]}});
    }
    if (killSwitch) {
        // A ledger without a `stopped` record (errata 2): #339's hook returns null, and the attempt's first poll,
        // after a restart's rebuild, stops it with the file's mapped cause
        const code = hooks.killSwitchAtStart ? await hooks.killSwitchAtStart({ledger, state}) : 0;
        if (code !== null) {
            if (!hooks.killSwitchAtStart) {
                d.stderr(`ALERT | carry-fwd | kill switch: the kill-switch file exists at start | ${NEXT.killSwitch}`);
            }
            return code;
        }
    }
    return loop.runAttempt({config, reader, ledger, paper, clock: d.clock, offsetMs: clock.offsetMs, restart,
        scratch: state.scratch, hooks, frozenCheck, stdout: d.stdout, stderr: d.stderr});
}

/** The preflight's public reads: the funding rows of the last 7 days and the last 1-minute bar (section 6). */
async function preflightReads({d, config, reader, exNow, report, flush, alert}) {
    const point = loop.pointAtOrBefore(exNow());
    const nowMinute = Math.floor(exNow() / MINUTE_MS) * MINUTE_MS;
    let rows;
    let bars;
    try {
        rows = (await reader.fundingRows({fromMs: point - core.PARAMS.lookbackDays * DAY_MS, toMs: point}))
            .filter(r => r.time_ms > point - core.PARAMS.lookbackDays * DAY_MS && r.time_ms <= point);
        bars = await reader.minuteBars({fromMs: nowMinute - 10 * MINUTE_MS, toMs: nowMinute});
    } catch (err) {
        flush();
        return alert('preflight read', errorText(err), NEXT.read);
    }
    const s = core.FROZEN.signal(rows, point, core.PARAMS);
    const at = new Date(point).toISOString();
    const fundingOk = s.coverage >= core.PARAMS.minCoverage;
    report.push(`PREFLIGHT | carry-fwd | funding | ${fundingOk ? 'ok' : 'fail'} | ${rows.length} of 168 rows to ` +
        `${at}, coverage ${s.coverage.toFixed(3)}, signal ${s.annualised === null ? 'none' : s.annualised.toFixed(6)}`);
    const last = bars.length ? bars[bars.length - 1] : null;
    report.push(last ? `PREFLIGHT | carry-fwd | bar | ok | open ${last.open}, close ${last.close} at ` +
        `${new Date(last.time_ms).toISOString()}` : 'PREFLIGHT | carry-fwd | bar | fail | no 1-minute bar in the ' +
        `10 minutes to ${new Date(nowMinute).toISOString()}`);
    flush();
    return fundingOk && last ? 0 : 1;
}

module.exports = {main, expectedFrozen, parseArgs, parseConfig, loadConfig, resolveState, readGitHead, pathExists,
    readFirstLine, checkReaderLimits, buildReader, DEFAULT_DEPS, CONFIG_PATH, PACKAGE_LOCK_PATH, LEDGER_FILE,
    TIMING_KEYS, READER_KEYS, READER_CONSTANTS, RULES, CONFIG_VERSION};

/* istanbul ignore next: the command-line entry */
if (require.main === module) {
    // main() never rejects; the catch is for a failure of its own handler (standard error closed)
    main({argv: process.argv.slice(2)}).then((code) => {
        process.exitCode = code;
    }).catch(() => {
        process.exitCode = 1;
    });
}
