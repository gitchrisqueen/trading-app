#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The evaluation command of the carry paper forward test (docs/go-no-go/forward-test-carry-testnet.md, section 4.3).
 *
 *   node --max-old-space-size=12000 scripts/forward/carry-evaluate.js --ledger <attempt ledger folder> \
 *       --approval-id ruling-279-2026-12-05 --out <result folder> [--kill-switch <file>]
 *
 * It opens the ledger, makes the one read of the post-test main-market data through the holdout guard (purpose
 * `forward`, range from 8 days before point 0 to the bar after the end E), runs C through the backtest on that data,
 * rebuilds B with the paper-account module, and writes `result.json` and `report.md` into `--out`. It takes no
 * threshold, seed or tolerance option. It places no order, holds no key and calls no network: the data are the files
 * that `scripts/data/fetch-deribit-history.js` wrote. It writes no trial: C is run with the backtest's replay
 * function, which needs none, and nothing is written into eval/trials/.
 *
 * Refusals before the guard call (a bad argument, an unreadable ledger, an approval id that is not the ledger's, data
 * that do not reach E) spend nothing and may be retried. After the guard call the read is spent: a second read needs
 * a new approval id, and the result states the one it used.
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

function usage() {
    return 'Usage: node scripts/forward/carry-evaluate.js --ledger <folder> --approval-id <id> --out <folder> ' +
        '[--kill-switch <file>]';
}

function parseArgs(argv) {
    const keys = {'--ledger': 'ledger', '--approval-id': 'approvalId', '--out': 'out', '--kill-switch': 'killSwitch'};
    const args = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help' || a === '-h') {
            args.help = true;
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
    if (!args.help) {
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
function checkDataReaches(config, toMs) {
    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(config.data.manifest, 'utf8'));
    } catch (error) {
        throw new UsageError('the 1-minute data manifest cannot be read: fetch the data first (section 4.3)');
    }
    const last = Math.max(...Object.values(manifest.files || {}).map((f) => f.to_ms).filter(Number.isFinite));
    if (!(last >= toMs - ev.MIN)) {
        throw new UsageError('the 1-minute data do not reach the bar at the end of the window: fetch them first');
    }
    if (!fs.existsSync(config.fundingHistory)) {
        throw new UsageError('the funding file cannot be read: fetch the data first (section 4.3)');
    }
}

/** The loaders' own research check, over a scratch folder, for use only after the one logged forward read. */
function scratchEvalDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-eval-'));
    fs.writeFileSync(path.join(dir, holdout.CONFIG_FILE), JSON.stringify({holdoutStart: '2100-01-01T00:00:00.000Z',
        holdoutEnd: null, frozenAt: '2026-12-02'}));
    return dir;
}

function loadData(config, fromMs, toMs, scratch) {
    const store = loadBars({manifestPath: config.data.manifest, from: fromMs, to: toMs});
    const bars = Array.from({length: store.length}, (_, i) => ({time_ms: store.time[i], open: store.open[i],
        close: store.close[i]}));
    const fundingRows = loadFundingRows({file: config.fundingHistory, from: fromMs, to: toMs, evalDir: scratch});
    return {bars, fundingRows};
}

/** C: the frozen config run through the backtest's replay on the window, with no trial and no output kept. */
async function runC(raw, point0Ms, endMs, scratch) {
    const config = run.normaliseConfig(Object.assign({}, raw, {family: FAMILY, purpose: 'forward paper test',
        from: new Date(point0Ms).toISOString(), to: new Date(endMs).toISOString()}));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-eval-run-'));
    try {
        const out = await run.replay(config, 'forward-evaluation', 'forward-evaluation', dir, {connector: null,
            replayed: 0}, {log: () => {}, evalDir: scratch, trialInfo: null, git: {commit: null, dirty: null}});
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
 * `deps` (tests only): `now` (the guard's clock), `evalDir` (the guard's folder), `commitSha`, `rawConfig` (a run
 * config that names test data files), and `loadData(config, from, to)` and `runC(raw, point0Ms, endMs)`, which
 * replace the data loaders and the backtest.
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
    const end = ev.resolveEnd(point0, records, readKillLine(args.killSwitch));
    const raw = deps.rawConfig || JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    const fromMs = point0.point0Ms - WARMUP_MS;
    const toMs = end.endMs + ev.MIN;
    if (!deps.loadData) {
        checkDataReaches(raw, toMs);
    }
    const guard = holdout.assertRangeAllowed({from: fromMs, to: toMs, purpose: GUARD_PURPOSE,
        approvalId: args.approvalId}, {now: (deps.now || (() => new Date()))(), evalDir: deps.evalDir,
        commitSha: deps.commitSha});
    const scratch = scratchEvalDir();
    try {
        let result;
        try {
            const data = (deps.loadData || loadData)(raw, fromMs, toMs, scratch);
            const c = await (deps.runC || runC)(raw, point0.point0Ms, end.endMs, scratch);
            result = ev.evaluate({point0, records, data, c, killLine: readKillLine(args.killSwitch)});
        } catch (error) {
            // The read is spent: the verdict is Incomplete until the command runs again with a new approval id
            result = ev.incompleteResult(point0, `the criteria could not be computed: ${error.message}`);
        }
        result.inputs = {ledgerLines: read.chain.lines, ledgerHeadSha256: read.chain.headSha256,
            guard: {approvalId: args.approvalId, purpose: GUARD_PURPOSE, from: guard.record.from, to: guard.record.to,
                readCount: guard.readCount}};
        writeResult(outDir, result);
        return {code: 0, result};
    } finally {
        fs.rmSync(scratch, {recursive: true, force: true});
    }
}

async function main(argv, deps) {
    const args = parseArgs(argv);
    if (args.help) {
        console.log(usage());
        return 0;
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

module.exports = {main, parseArgs, runEvaluation, usage, UsageError};
