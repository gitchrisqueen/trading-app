#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The evaluation command of the carry paper forward test (docs/go-no-go/forward-test-carry-testnet.md, section 4.3).
 *
 *   node --max-old-space-size=12000 scripts/forward/carry-evaluate.js --ledger <attempt ledger folder> \
 *       --approval-id ruling-279-2026-12-05 --out <result folder> [--kill-switch <file>]
 *   node --max-old-space-size=12000 scripts/forward/carry-evaluate.js --reproduce
 *
 * `--reproduce` is the reproduction check of section 5.1 (scripts/forward/carry-reproduce.js): it takes no other
 * argument, makes no network call and no guarded read, and exits 1 on any mismatch with the committed G2 outputs.
 *
 * It opens the ledger, makes the one read of the post-test main-market data through the holdout guard (purpose
 * `forward`, range from 8 days before point 0 to the bar after the end E), runs C through the backtest on that data,
 * rebuilds B with the paper-account module, and writes `result.json` and `report.md` into `--out`. The read is
 * `withForwardRead`: one logged call, then a grant for exactly that range, inside which the loaders' own `research`
 * reads are allowed (nothing outside it). It takes no threshold, seed or tolerance option. It places no order,
 * holds no key and calls no network: the data are the files
 * that `scripts/data/fetch-deribit-history.js` wrote. It writes no trial: C is run with the backtest's replay
 * function, which needs none, and nothing is written into eval/trials/.
 *
 * Run it from the repository root, in a clean checkout of the commit that merged the freeze PR (the forward frozen
 * commit with the freeze block filled; see --help): the guard logs `git rev-parse
 * HEAD`, and the config and data paths are relative to the root. The guard's log is eval/holdout-access.jsonl.
 * The heap flag above is the doc's; the window needs far less than the `--reproduce` run.
 *
 * Exit code: 0 when a result was written, whatever its verdict (an "Incomplete" after a spent read included: read
 * `verdict.result`), and 1 for a refusal or a crash.
 *
 * Refusals before the guard call spend nothing and may be retried:
 *   - a bad argument, or an `--out` inside eval/trials/ or holding a result.json: fix the argument or pick a folder;
 *   - a ledger folder that cannot be opened: fix the path (a broken chain is not a refusal: it is the verdict
 *     "Incomplete", written without a read);
 *   - an approval id that is not the one in the ledger's POINT0 line: give that one;
 *   - data that do not reach E: the message names the exact fetch command and time; run it, then run this again.
 * After the guard call the read is spent and the attempt's approval id is spent with it. A provisional "Incomplete"
 * result.json that names the guard record is written at once and replaced by the final one, so a crash leaves a
 * record of the spent read. The command accepts only the ledger's own approval id, and the ledger's POINT0 line
 * allows only that one id, so a second read is not possible for this attempt: it stays "Incomplete", or a new attempt
 * with a new ledger and a new owner-approved id (section 3.3) starts. The guard refuses a reused id. `--help`
 * prints the runbook: every refusal, what it spends and what to do.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ledgerLib = require('../../src/forward/ledger');
const holdout = require('../../src/backtest/holdout');
const {loadBars} = require('../../src/backtest/barstore');
const {loadFundingRows} = require('../../src/backtest/fundinghistory');
const run = require('../backtest/run');
const ev = require('../../src/forward/evaluate');
const {reproduce} = require('./carry-reproduce');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const CONFIG_FILE = path.join(REPO_ROOT, 'backtests', 'go-no-go', 'g2-carry.run.json');
const TRIALS_DIR = path.join(REPO_ROOT, 'eval', 'trials');
const WARMUP_MS = 8 * ev.DAY;
const FAMILY = 'fwd-carry-paper';
const GUARD_PURPOSE = 'forward';

class UsageError extends Error {
    constructor(message) {
        super(message);
        this.name = 'UsageError';
    }
}

/** What the operator needs at 2 a.m., printed by `--help`: refusals, what each spends, and where the facts are. */
const RUNBOOK = [
    'Run from the repository root, in a clean checkout of the commit that merged the freeze PR: the forward frozen',
    'commit with only the freeze block filled. The guard reads the freeze block from this working tree (the frozen',
    'commit itself has it unfilled and is refused with FORWARD_NOT_FROZEN) and logs HEAD. Before the first run:',
    '`git status --porcelain` prints nothing and exits 0, and `git rev-parse HEAD` names the freeze PR\'s merge',
    'commit on master (its PR page, or `git log --first-parent -1 -- docs/go-no-go/forward-test-carry-testnet.md`,',
    'right for a squash merge too): write the expected value down first. If either is wrong, fix the checkout: an',
    'allowed read through the wrong tree is spent. To run again after a refusal that the guard logged, the only',
    'change the tree may hold is the line the guard appended to eval/holdout-access.jsonl (and the --out folder):',
    '`git status --porcelain -- . \':!eval/holdout-access.jsonl\' \':!forward\'` must print nothing. Never revert or',
    'edit the log.',
    '--reproduce (alone): runs g2-carry.run.json on the research period from data/deribit/BTC-PERPETUAL/ (fetched',
    'earlier with `npm run fetch:deribit -- --instrument BTC-PERPETUAL --to 2025-12-01`, kept out of the repository)',
    'and compares the fills and the hedged-day series with the committed G2 outputs. No network, no guarded read.',
    'It needs the 12,000 MB heap flag and minutes of run time. Exit 0 when both match; exit 1 on any mismatch, with',
    'the first differing row and the count of differing rows printed. The ledger and data hashes are only reported.',
    'Exit code 0: a result was written, whatever its verdict (read verdict.result). Exit 1: a refusal or a crash.',
    'Refusals that spend nothing (the message says what to do): a bad argument; an --out inside eval/trials/ or one',
    'that holds a result.json; a ledger folder that cannot be opened; an approval id that is not the ledger\'s; data',
    'that do not reach E (the message names the fetch command); a stopped record that names a closing fill that is',
    'not in the ledger (the ledger is damaged: report it to the owner).',
    'Guard refusals (src/backtest/holdout.js). None spends the approval id; APPROVAL_REUSED says it was already',
    'spent. FORWARD_NOT_FROZEN, FORWARD_FREEZE_INVALID, APPROVAL_NOT_LISTED, ID_TOO_LONG, NO_APPROVAL,',
    'FORWARD_TOO_EARLY and APPROVAL_REUSED append a "refused" line to eval/holdout-access.jsonl. BAD_RANGE is',
    'refused before anything is logged when the range lacks `from` or `to` or is inverted (this command always',
    'names both, so it does not arise here). The others (NO_TIME, LOG_LOCKED, LOG_BROKEN, NO_CONFIG, BAD_CONFIG,',
    'NO_COMMIT, READ_OPEN) cannot be logged:',
    '  FORWARD_NOT_FROZEN the freeze block of the forward-test document is not filled: the test is not frozen yet.',
    '  FORWARD_FREEZE_INVALID  the freeze block cannot be read: do not edit it here; report it to the owner.',
    '  APPROVAL_NOT_LISTED, ID_TOO_LONG, NO_APPROVAL   the id is not the one the freeze block lists: report it.',
    '  FORWARD_TOO_EARLY  the range starts before 2026-12-01T08:00Z: the ledger\'s point 0 is wrong; report it.',
    '  BAD_RANGE, NO_TIME a fault in the command or its input (neither is logged here): report it.',
    '  LOG_LOCKED         the access-log lock (eval/holdout-access.jsonl.lock) is held, and nothing was appended: if',
    '                     another forward or go/no-go run is active, wait for it; if none is, a crash left the lock:',
    '                     check that `npm run eval:holdout` passes, then `trash eval/holdout-access.jsonl.lock` by',
    '                     hand (never commit it) and run again. Nothing is spent.',
    '  READ_OPEN          a read grant is already open in this process: it is a fault in the calling code, not in',
    '                     the operator\'s input. Nothing is logged or spent: report it to the owner.',
    '  LOG_BROKEN         the access log does not verify: never edit it by hand; report it to the owner.',
    '  NO_CONFIG, BAD_CONFIG   eval/holdout.json is missing or invalid: run from the repository root; restore it.',
    '  NO_COMMIT          git cannot name HEAD: run inside a git checkout.',
    '  APPROVAL_REUSED    the read is spent: the attempt stays Incomplete (a new attempt starts, section 3.3).',
    'After the guard call a provisional "Incomplete" result.json names the spent read. A failure after it keeps its',
    'name and message in result.inputs.error; the stack trace goes to stderr only (the unit\'s journal under systemd).',
].join('\n');

function helpText() {
    return `${usage()}\n\n${RUNBOOK}`;
}

function usage() {
    return 'Usage: node scripts/forward/carry-evaluate.js --ledger <folder> --approval-id <id> --out <folder> ' +
        '[--kill-switch <file>]\n   or: node scripts/forward/carry-evaluate.js --reproduce';
}

function parseArgs(argv) {
    const keys = {'--ledger': 'ledger', '--approval-id': 'approvalId', '--out': 'out', '--kill-switch': 'killSwitch'};
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') {
            args.help = true;
        } else if (a === '--reproduce') {
            args.reproduce = true;
        } else if (keys[a]) {
            const v = argv[++i];
            if (typeof v !== 'string' || v === '' || v.startsWith('--')) {
                throw new UsageError(`${a} needs a value. ${usage()}`);
            }
            args[keys[a]] = v;
        } else {
            throw new UsageError(`Unknown argument ${a}. ${usage()}`);
        }
    }
    if (args.reproduce && Object.keys(args).length > 1) {
        throw new UsageError(`--reproduce takes no other argument. ${usage()}`);
    }
    if (!args.help && !args.reproduce) {
        for (const k of ['ledger', 'approvalId', 'out']) {
            if (!args[k]) {
                throw new UsageError(`--${k.replace('approvalId', 'approval-id')} is required. ${usage()}`);
            }
        }
    }
    return args;
}

function readLedger(dir) {
    let ledger;
    try {
        ledger = ledgerLib.openLedger({dir});
    } catch (error) {
        if (error instanceof ledgerLib.LedgerError && error.code === 'BAD_CHAIN') {
            return {chain: {ok: false}};
        }
        throw error;
    }
    const chain = ledger.verifyChain();
    const records = {};
    for (const kind of ledgerLib.APPENDABLE) {
        records[kind] = ledger.records(kind);
    }
    return {chain, point0: ledger.firstLine(), records};
}

function readKillLine(file) {
    if (!file) {
        return null;
    }
    try {
        return fs.readFileSync(file, 'utf8').split('\n')[0];
    } catch (error) {
        return error.code === 'ENOENT' ? null : '';
    }
}

/** Refuse, before the guard call, what would fail after it: data that do not reach E. */
function checkDataReaches(config, toMs, endMs) {
    const fetch = `node scripts/data/fetch-deribit-history.js --instrument BTC-PERPETUAL --to ${
        new Date(endMs + ev.HOUR).toISOString()}`;
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(config.data.manifest, 'utf8'));
    } catch (error) {
        throw new UsageError(`the 1-minute data manifest cannot be read: fetch the data first (${fetch})`);
    }
    const last = Math.max(...Object.values(manifest.files || {}).map((f) => f.to_ms).filter(Number.isFinite));
    if (!(last >= toMs - ev.MIN)) {
        throw new UsageError(`the 1-minute data do not reach the bar at the end of the window: fetch them first ` +
            `(${fetch})`);
    }
    if (!fs.existsSync(config.fundingHistory)) {
        throw new UsageError(`the funding file cannot be read: fetch the data first (${fetch})`);
    }
}

/** Named refusal of a bar read that the open forward grant does not cover (item 4 of #370). */
class ForwardReadError extends Error {
    constructor(message) {
        super(message);
        this.name = 'ForwardReadError';
        this.code = 'BARS_OUTSIDE_GRANT';
    }
}

/**
 * The bar store makes no guard call of its own, so the bars are checked here, through the guard with purpose
 * `research`, before they are read. While the forward grant is open, a range wholly inside the grant's range returns
 * `granted: true`. A range that reaches outside it is refused by the guard (HOLDOUT_LOCKED); a range that the guard
 * would allow as an ordinary research read, but that no grant covers, is refused here with BARS_OUTSIDE_GRANT.
 */
function assertBarsInsideGrant(fromMs, toMs, evalDir) {
    const read = holdout.assertRangeAllowed({from: fromMs, to: toMs, purpose: 'research'}, {evalDir});
    if (read.granted !== true) {
        throw new ForwardReadError('the bar range is not inside the open forward grant: the bars are read only ' +
            'inside the logged range of the one forward read');
    }
}

function loadData(config, fromMs, toMs, evalDir) {
    assertBarsInsideGrant(fromMs, toMs, evalDir);
    const store = loadBars({manifestPath: config.data.manifest, from: fromMs, to: toMs});
    const bars = Array.from({length: store.length}, (_, i) => ({time_ms: store.time[i], open: store.open[i],
        close: store.close[i]}));
    const fundingRows = loadFundingRows({file: config.fundingHistory, from: fromMs, to: toMs, evalDir});
    return {bars, fundingRows};
}

/** C: the frozen config run through the backtest's replay on the window, with no trial and no output kept. */
async function runC(raw, point0Ms, endMs, evalDir) {
    const config = run.normaliseConfig(Object.assign({}, raw, {family: FAMILY, purpose: 'forward paper test',
        from: new Date(point0Ms).toISOString(), to: new Date(endMs).toISOString()}));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-eval-run-'));
    try {
        const out = await run.replay(config, 'forward-evaluation', 'forward-evaluation', dir, {connector: null,
            replayed: 0}, {log: () => {}, evalDir, trialInfo: null, git: {commit: null, dirty: null}});
        return {decisions: out.result.decisions, fills: out.result.ledger.filter((e) => e.type === 'fill')};
    } finally {
        fs.rmSync(dir, {recursive: true, force: true});
    }
}

function writeResult(outDir, result) {
    fs.mkdirSync(outDir, {recursive: true});
    fs.writeFileSync(path.join(outDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'report.md'), ev.renderReport(result));
}

/**
 * `deps` (tests only): `now` (the guard's clock), `evalDir` (the guard's folder), `commitSha`, `forwardFreezeDoc` (the
 * path of a forward-test document with a filled freeze block), `rawConfig` (a run
 * config that names test data files), and `loadData(config, from, to)` and `runC(raw, point0Ms, endMs)`, which
 * replace the data loaders and the backtest, and `endRule` (`{minDays, capDays}`, in place of the frozen 56 and 182
 * days of section 3.1, so that a short synthetic attempt can end at its own P). The command line never sets it.
 * @returns {Promise<{code: number, result: Object}>}
 */
async function runEvaluation(args, deps = {}) {
    const outDir = path.resolve(args.out);
    if (outDir === TRIALS_DIR || outDir.startsWith(TRIALS_DIR + path.sep)) {
        throw new UsageError('--out may not be inside eval/trials/: the evaluation adds no trial');
    }
    if (fs.existsSync(path.join(outDir, 'result.json'))) {
        throw new UsageError('--out already holds a result.json: pick another folder');
    }
    const read = readLedger(args.ledger);
    if (!read.chain.ok) {
        const result = ev.incompleteResult(null, 'the ledger chain does not verify');
        writeResult(outDir, result);
        return {code: 0, result};
    }
    const {point0, records} = read;
    if (args.approvalId !== point0.approvalId) {
        throw new UsageError('the approval id is not the one in the ledger\'s POINT0 line');
    }
    const killLine = readKillLine(args.killSwitch);
    const end = ev.resolveEnd(point0, records, killLine, deps.endRule);
    const raw = deps.rawConfig || JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const fromMs = point0.point0Ms - WARMUP_MS;
    const toMs = end.endMs + ev.MIN;
    if (!deps.loadData) {
        checkDataReaches(raw, toMs, end.endMs);
    }
    const guardOptions = {now: (deps.now || (() => new Date()))(), evalDir: deps.evalDir,
        commitSha: deps.commitSha, forwardFreezeDoc: deps.forwardFreezeDoc};
    // One logged forward call, then a grant for exactly its range: the loaders keep purpose `research` and are let
    // through inside the range. A refusal throws here, before any data is read and before the result is written.
    return holdout.withForwardRead({from: fromMs, to: toMs, approvalId: args.approvalId}, guardOptions,
        async (guard) => {
            const inputs = {ledgerLines: read.chain.lines, ledgerHeadSha256: read.chain.headSha256,
                guard: {approvalId: args.approvalId, purpose: GUARD_PURPOSE, from: guard.record.from,
                    to: guard.record.to, readCount: guard.readCount}};
            // The read is spent from here on: a crash must leave a record of it, so a provisional result goes
            // down first
            const save = (result) => {
                try {
                    writeResult(outDir, Object.assign(result, {inputs}));
                } catch (error) {
                    console.error(`[carry-evaluate] the result could not be written; ${JSON.stringify({
                        verdict: result.verdict, inputs})}`);
                    throw error;
                }
            };
            save(ev.incompleteResult(point0, 'the read is spent and the evaluation did not finish'));
            let result;
            try {
                const data = (deps.loadData || loadData)(raw, fromMs, toMs, deps.evalDir);
                const c = await (deps.runC || runC)(raw, point0.point0Ms, end.endMs, deps.evalDir);
                result = ev.evaluate({point0, records, data, c, killLine, endRule: deps.endRule});
            } catch (error) {
                // The stack holds local paths, so it goes to stderr only; the result keeps the name and the message
                console.error(`[carry-evaluate] ${error.stack || error}`);
                inputs.error = {name: error.name || 'Error', message: String(error.message)};
                result = ev.incompleteResult(point0, `the criteria could not be computed: ${error.message}`);
            }
            save(result);
            return {code: 0, result};
        });
}

async function main(argv, deps) {
    const args = parseArgs(argv);
    if (args.help) {
        console.log(helpText());
        return 0;
    }
    if (args.reproduce) {
        const check = await reproduce((deps || {}).reproduce);
        check.lines.forEach((line) => console.log(`[carry-evaluate] reproduce: ${line}`));
        console.log(`[carry-evaluate] reproduce: ${check.ok ? 'REPRODUCED' : 'NOT REPRODUCED'}`);
        return check.ok ? 0 : 1;
    }
    const {result} = await runEvaluation(args, deps);
    console.log(`[carry-evaluate] ${result.verdict.result}: ${result.verdict.sentence}`);
    return 0;
}

if (require.main === module) {
    main(process.argv.slice(2)).then(
        (code) => process.exit(code),
        (error) => {
            console.error(`[carry-evaluate] ${error.name || 'Error'}: ${error.message}`);
            process.exit(1);
        }
    );
}

module.exports = {main, parseArgs, runEvaluation, usage, helpText, UsageError, ForwardReadError, loadData};
