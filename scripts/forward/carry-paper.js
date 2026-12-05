#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry paper runner (issue #338, phase 1: the skeleton). It runs the frozen funding-carry rule on the main
 * market's live PUBLIC data. It places no orders, holds no API key and reads no key variable: its whole require graph
 * holds no private API client (a test walks it).
 *
 *   node scripts/forward/carry-paper.js --preflight [--scratch-state <dir>]
 *
 * Start checks, in this order, each refusal one `ALERT | carry-fwd | <what> | <next action>` line on standard error
 * and a non-zero exit (scripts/forward/carry-paper-checks.js):
 *   a. the checkout's commit and the runner config's sha256 against CARRY_FWD_EXPECTED_COMMIT and
 *      CARRY_FWD_CONFIG_SHA256 (OF4);
 *   b. CARRY_FWD_POINT0: an ISO UTC time at exactly 08:00:00, not before 2026-12-09T08:00:00Z;
 *   c. the public host, exactly www.deribit.com;
 *   d. the exchange's clock (public/get_time), within 5 s;
 *   e. the ledger's hash chain, through the injected ledger, and on a restart the point 0 of its first line.
 *
 * `--preflight` runs every check, reads the public funding rows and the 1-minute close the next decision would use,
 * prints the results and exits. On the attempt's own state folder it opens the ledger read-only and writes nothing.
 * `--scratch-state <dir>` replaces the state folder with <dir> and the kill-switch path with <dir>/kill-switch; the
 * ledger the run gets then refuses every decision and paper-fill line, so the runner never records a decision.
 *
 * The runner config is scripts/forward/carry-paper.config.json; its sha256 is CARRY_FWD_CONFIG_SHA256. Its state
 * folder and kill-switch path are relative to the home folder of the user that runs it, so no host path is
 * committed.
 *
 * Not yet here (phase 2): the daily loop, its waits, the paper fill, fee, funding and rounding rules. They are set by
 * the paper-mode amendment of the pre-registration (#336); until then the run without --preflight refuses.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const checks = require('./carry-paper-checks');
const core = require('./carry-paper-core');
const {createPublicMarketData} = require('./carry-paper-market');
const {assertLedger, assertMarketData, guardScratchLedger} = require('./carry-paper-interfaces');

const ROOT = path.join(__dirname, '..', '..');
const CONFIG_PATH = path.join(__dirname, 'carry-paper.config.json');
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60000;
const DECISION_OFFSET_MS = 8 * HOUR_MS;

const CONFIG_KEYS = Object.freeze(['version', 'attemptId', 'label', 'instrument', 'strategyConfig', 'marketHost',
    'stateDir', 'killSwitchFile', 'timings']);
const TIME_KEYS = Object.freeze(['decisionUtc', 'fundingWaitUntilUtc', 'decisionDeadlineUtc']);
const MS_KEYS = Object.freeze(['clockToleranceMs', 'checkIntervalMs']);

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
    if (raw.version !== 1) {
        throw new Error(`${source} version must be 1`);
    }
    for (const key of ['attemptId', 'label', 'instrument', 'strategyConfig', 'marketHost']) {
        if (typeof raw[key] !== 'string' || raw[key].length === 0) {
            throw new Error(`config ${key} must be a non-empty string`);
        }
    }
    relativeInside(raw.stateDir, 'stateDir');
    relativeInside(raw.killSwitchFile, 'killSwitchFile');
    const t = raw.timings;
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
        throw new Error('config timings must be an object');
    }
    for (const key of Object.keys(t)) {
        if (!TIME_KEYS.includes(key) && !MS_KEYS.includes(key)) {
            throw new Error(`config timings has an unknown key ${key}`);
        }
    }
    for (const key of TIME_KEYS) {
        if (typeof t[key] !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(t[key])) {
            throw new Error(`config timings.${key} must be HH:MM:SS (UTC), got ${JSON.stringify(t[key])}`);
        }
    }
    for (const key of MS_KEYS) {
        if (!Number.isInteger(t[key]) || t[key] <= 0) {
            throw new Error(`config timings.${key} must be a whole number of ms above 0, ` +
                `got ${JSON.stringify(t[key])}`);
        }
    }
    return Object.freeze(Object.assign({}, raw, {timings: Object.freeze(Object.assign({}, t))}));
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

const DEFAULT_DEPS = Object.freeze({
    configPath: CONFIG_PATH,
    homeDir: os.homedir(),
    gitHead: () => readGitHead(ROOT),
    now: () => Date.now(),
    market: (config) => createPublicMarketData({host: config.marketHost}),
    openLedger: () => {
        throw new Error('the forward ledger has not landed yet: there is no default ledger to open');
    },
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    onLedger: () => {},
});

const NEXT = Object.freeze({
    arguments: 'run with --preflight and optionally --scratch-state <dir>',
    config: 'restore the runner config of the forward frozen commit',
    frozen: 'run the forward frozen commit with the values of the freeze block',
    point0: 'set CARRY_FWD_POINT0 to the attempt\'s point 0, e.g. 2026-12-09T08:00:00Z',
    host: 'restore the runner config: the market host is www.deribit.com',
    clock: 'fix the host clock (NTP) or the network, then start again',
    ledger: 'do not start: report the ledger to the owner',
    read: 'check the main market\'s public API, then run the preflight again',
    daily: 'wait for the paper-mode amendment (#336) and phase 2 of #338',
});

/** The latest daily point (08:00:00 UTC) at or before `ms`. */
function decisionPointAtOrBefore(ms) {
    return Math.floor((ms - DECISION_OFFSET_MS) / DAY_MS) * DAY_MS + DECISION_OFFSET_MS;
}

/** The daily run. Its waits and its paper accounting come from the #336 amendment; phase 2 writes it. */
async function runDaily() {
    throw new Error('set by the #336 amendment');
}

/**
 * @param {Object} options
 * @param {Array<string>} options.argv   the arguments after the script name
 * @param {Object} [options.env]         defaults to process.env; only CARRY_FWD_* names are read
 * @param {Object} [options.deps]        overrides of DEFAULT_DEPS (tests inject doubles)
 * @returns {Promise<number>} the exit code
 */
async function main({argv, env = process.env, deps = {}}) {
    const d = Object.assign({}, DEFAULT_DEPS, deps);
    const alert = (what, reason, next) => {
        d.stderr(`ALERT | carry-fwd | ${what}: ${reason} | ${next}`);
        return 1;
    };
    const report = [];
    const pass = (name, detail) => report.push(`PREFLIGHT | carry-fwd | ${name} | ok${detail ? ` | ${detail}` : ''}`);

    let args;
    try {
        args = parseArgs(argv);
    } catch (err) {
        return alert('arguments', err.message, NEXT.arguments);
    }

    // a. the frozen commit and the config's sha256
    let bytes;
    try {
        bytes = fs.readFileSync(d.configPath);
    } catch (err) {
        return alert('config', err.message, NEXT.config);
    }
    const configSha = crypto.createHash('sha256').update(bytes).digest('hex');
    let head;
    try {
        head = d.gitHead();
    } catch (err) {
        head = undefined;
    }
    const frozen = checks.checkFrozen({expectedCommit: env.CARRY_FWD_EXPECTED_COMMIT, head,
        expectedSha: env.CARRY_FWD_CONFIG_SHA256, configSha});
    if (!frozen.ok) {
        return alert(`OF4 ${frozen.which}`, frozen.reason, NEXT.frozen);
    }
    let config;
    try {
        config = parseConfig(bytes);
    } catch (err) {
        return alert('config', err.message, NEXT.config);
    }
    pass('frozen', `commit ${head.trim().toLowerCase()}, config sha256 ${configSha}`);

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

    // d. the exchange's clock
    let market;
    let clock;
    try {
        market = assertMarketData(d.market(config));
        const before = d.now();
        const serverMs = await market.getServerTime();
        clock = checks.checkClock({serverMs, before, after: d.now(), toleranceMs: config.timings.clockToleranceMs});
    } catch (err) {
        clock = {ok: false, reason: err.message};
    }
    if (!clock.ok) {
        return alert('clock', clock.reason, NEXT.clock);
    }
    pass('clock', `offset ${clock.offsetMs} ms, tolerance ${config.timings.clockToleranceMs} ms`);

    // e. the ledger's hash chain
    const state = resolveState(config, {homeDir: d.homeDir, scratchState: args.scratchState});
    let ledger;
    let chain;
    try {
        ledger = assertLedger(d.openLedger(state.stateDir, {readOnly: args.preflight && !state.scratch}));
        if (state.scratch) {
            ledger = guardScratchLedger(ledger);
        }
        chain = checks.checkLedger({chain: ledger.verifyChain(), firstLine: ledger.firstLine(),
            point0: env.CARRY_FWD_POINT0});
    } catch (err) {
        chain = {ok: false, reason: err.message};
    }
    if (!chain.ok) {
        return alert('ledger', chain.reason, NEXT.ledger);
    }
    d.onLedger(ledger);
    pass('ledger', `${chain.restart ? 'restart' : 'new'}${state.scratch ? ', scratch state' : ''}`);

    if (args.preflight) {
        return preflightReads({d, config, market, report, alert});
    }
    try {
        await runDaily({config, market, ledger, state});
    } catch (err) {
        return alert('daily run', err.message, NEXT.daily);
    }
    /* istanbul ignore next: unreachable until phase 2 writes the daily run */
    return 0;
}

/** The preflight's public reads: the funding rows and the 1-minute close the latest daily point would use. */
async function preflightReads({d, config, market, report, alert}) {
    const point = decisionPointAtOrBefore(d.now());
    let rows;
    let close;
    try {
        rows = await market.getFundingRows(config.instrument, point - core.PARAMS.lookbackDays * DAY_MS, point);
        close = await market.getMinuteClose(config.instrument, point - MINUTE_MS);
    } catch (err) {
        return alert('preflight read', err.message, NEXT.read);
    }
    const s = core.FROZEN.signal(rows, point, core.PARAMS);
    const at = new Date(point).toISOString();
    report.push(`PREFLIGHT | carry-fwd | funding | ok | ${rows.length} rows to ${at}, coverage ` +
        `${s.coverage.toFixed(3)}, signal ${s.annualised === null ? 'none' : s.annualised.toFixed(6)}`);
    report.push(close === null ? `PREFLIGHT | carry-fwd | price | missing | no 1-minute bar at ` +
        `${new Date(point - MINUTE_MS).toISOString()}` : `PREFLIGHT | carry-fwd | price | ok | ${close} at ` +
        `${new Date(point - MINUTE_MS).toISOString()}`);
    for (const line of report) {
        d.stdout(line);
    }
    return 0;
}

module.exports = {main, parseArgs, parseConfig, loadConfig, resolveState, readGitHead, decisionPointAtOrBefore,
    DEFAULT_DEPS, CONFIG_PATH};

/* istanbul ignore next: the command-line entry */
if (require.main === module) {
    main({argv: process.argv.slice(2)}).then((code) => {
        process.exitCode = code;
    });
}
