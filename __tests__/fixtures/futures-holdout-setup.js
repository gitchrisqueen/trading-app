/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Test setup for the futures holdout command (issue #441): a scratch repo layout (pre-registration with a fixture
// freeze block, the six walk-forward configs, a holdout sets file, a passing score record (issue #525), eval and
// record folders), a fake git and the command's test seams. Synthetic data only (fixtures/cme-holdout-scenario.js);
// no network.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {EventEmitter} = require('events');

const holdout = require('../../src/backtest/futuresholdout');
const futuresScore = require('../../src/backtest/futuresscore');
const {TIMEFRAMES} = require('./backtest-scenario');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const HEAD = 'a'.repeat(40);
const FROZEN = 'f'.repeat(40);
const KEYS = ['es-daily', 'es-hourly', 'nq-daily', 'nq-hourly', 'gc-daily', 'gc-hourly'];
const PROSE = '# Futures pre-registration (test fixture)\n\nSection 7 names the approval id.\n';
/** The fingerprint of an empty trial ledger (a folder with no ledger file, as each scratch layout has). */
const EMPTY_LEDGER = futuresScore.ledgerFingerprint({files: []});

/** A walk-forward config of the shape of backtests/futures-sd, on the synthetic dataset. */
function wfConfig(key, dataset) {
    const root = key.slice(0, 2).toUpperCase();
    return {family: `fsd-${key}`, purpose: 'test fixture', base: {cmeFutures: {dataset, root, feePerSideUsd: 2.3},
        timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquity: 1000000,
        contextRules: 'legacy', exitPlan: 'zone_target', stopBufferAtr: 0},
    from: '2023-01-01', to: '2025-12-01', mode: 'rolling', trainMonths: 12, testMonths: 3, maxCandidates: 4,
    grid: {stopBufferTicks: [0, 1]}};
}

function freezeBlock({configs, manifest, id = holdout.APPROVAL_ID, extra = []}) {
    const lines = ['<!-- futures-freeze:start -->', `- Futures-read approval id: \`${id}\``,
        `- Futures frozen commit: \`${FROZEN}\``, `- Dataset manifest.json sha256 \`${manifest}\``];
    for (const key of KEYS) {
        lines.push(`- Config \`${holdout.CONFIG_DIR}/fsd-${key}.walkforward.json\` sha256 \`${configs[key]}\``);
    }
    return lines.concat(extra, ['<!-- futures-freeze:end -->']).join('\n') + '\n';
}

/**
 * A futures-score.json that passes the holdout gate: pooled and A8 pass, the provenance names the given frozen commit,
 * manifest and configs (keyed by cell). Only the fields the gate reads; `change` is merged into the top level, and
 * `provenance` and `verdicts` into theirs.
 */
function scoreRecord({frozen = FROZEN, commit = HEAD, manifest, configs, change = {}}) {
    const pooledCriteria = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'B1', 'B2', 'B3', 'C1', 'C2', 'C3', 'C4']
        .map((id) => ({id, pass: true}));
    const doc = {id: 'fsd-score-a1', writer: 'fsd-score', version: 1, kind: 'futures_score', status: 'pass',
        passes: true, failed: [], a8: ['ES', 'NQ', 'GC'].map((instrument) => ({instrument, id: 'A8', pass: true})),
        pooled: {label: 'pooled (six cells)', kind: 'pooled', failed: [], passes: true, criteria: pooledCriteria},
        verdicts: {pooled: 'pass', a8: 'pass', decides: 'pass'},
        provenance: {commit, tree_clean: true, dirty_count: 0, frozen_commit: frozen, freeze_error: null,
            node_version: process.version,
            dataset_manifest_sha256: manifest, dataset_manifest_note: null, config_sha256: Object.assign({}, configs),
            config_matches_walk_forward: Object.fromEntries(KEYS.map((k) => [k, true])),
            trial_code: [{commit, dirty: false, trials: 48}], ledger_sha256: EMPTY_LEDGER, ledger_n: 0,
            cells: KEYS.map((cell) => ({cell, walk_forward: `walkforward/fsd-${cell}-a1`,
                costs2x: `walkforward/fsd-${cell}-a1/costs2x/c2x`, log: `fsd-logs/${cell}-a1.log`,
                config12: cell === 'es-daily' ? 'abcdef012345' : null}))}};
    const {provenance, verdicts, ...top} = change;
    return Object.assign(doc, top, {provenance: Object.assign(doc.provenance, provenance),
        verdicts: Object.assign(doc.verdicts, verdicts)});
}

/**
 * A scratch layout. `sets` maps cell keys to candidate ids (default: es-daily and es-hourly c01, the rest null).
 * @returns {Object} {dir, options, paths, git, gitCalls, proc, exits, printed, rewriteDoc, writeSets, writeScore}
 */
function makeSetup(dataset, window, {sets} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-holdout-'));
    const paths = {evalDir: path.join(dir, 'eval'), recordDir: path.join(dir, 'eval', 'futures-holdout'),
        configDir: path.join(dir, 'configs'), out: path.join(dir, 'runs'), docPath: path.join(dir, 'prereg.md'),
        sets: path.join(dir, 'sets.json'), score: path.join(dir, 'docs', 'reports', 'fsd-score-a1.json'),
        trialsDir: path.join(dir, 'eval', 'trials')};
    fs.mkdirSync(paths.evalDir);
    fs.mkdirSync(paths.configDir);
    const configs = {};
    for (const key of KEYS) {
        const text = JSON.stringify(wfConfig(key, dataset), null, 2) + '\n';
        fs.writeFileSync(path.join(paths.configDir, `fsd-${key}.walkforward.json`), text);
        configs[key] = sha256(text);
    }
    const manifest = sha256(fs.readFileSync(path.join(dataset, 'manifest.json')));
    const rewriteDoc = (block = {}) => fs.writeFileSync(paths.docPath,
        PROSE + freezeBlock(Object.assign({configs, manifest}, block)));
    rewriteDoc();
    const writeSets = (value) => fs.writeFileSync(paths.sets, JSON.stringify(value) + '\n');
    writeSets(sets || {'es-daily': 'c01', 'es-hourly': 'c01', 'nq-daily': null, 'nq-hourly': null, 'gc-daily': null,
        'gc-hourly': null});
    const writeScore = (change) => {
        fs.mkdirSync(path.dirname(paths.score), {recursive: true});
        fs.writeFileSync(paths.score, JSON.stringify(scoreRecord({manifest, configs, change}), null, 2) + '\n');
    };
    writeScore();
    // `tracked`: whether git tracks the score record; `scoreAncestor`, `scoreDiff`: the score commit against HEAD
    const state = {head: HEAD, status: '', diff: '', ancestor: true, tracked: true, scoreAncestor: true,
        scoreDiff: ''};
    const gitCalls = [];
    const git = (args) => {
        gitCalls.push(args);
        if (args[0] === 'status') return state.status;
        if (args[0] === 'rev-parse') return `${state.head}\n`;
        const ofScore = args[args.length - 2] !== FROZEN && ['merge-base', 'diff'].includes(args[0]);
        if (args[0] === 'merge-base') {
            if (!(ofScore ? state.scoreAncestor : state.ancestor)) throw new Error('not an ancestor');
            return '';
        }
        if (args[0] === 'diff') return ofScore ? state.scoreDiff : state.diff;
        if (args[0] === 'ls-files') {
            // A plain listing (no --error-unmatch): the record paths the public repository tracks (issue #572)
            if (args[1] !== '--error-unmatch') return state.publicRecords || '';
            if (!state.tracked) throw new Error('error: pathspec did not match any file(s) known to git');
            return `${args[args.length - 1]}\n`;
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const proc = new EventEmitter();
    const exits = [];
    const printed = [];
    let tick = 0;
    // The recompute (issue #529) scores the recorded cells again; here it returns the committed record unchanged,
    // unless a test sets `state.rescore`. The real recompute runs in eval.futuresscore.run.unit.test.js
    const rescoreCalls = [];
    const rescore = (specs, scoreOptions, env) => {
        rescoreCalls.push({specs, scoreOptions, env});
        const committed = JSON.parse(fs.readFileSync(paths.score, 'utf8'));
        return state.rescore ? state.rescore(committed) : committed;
    };
    const options = {sets: paths.sets, score: paths.score, repoRoot: dir, docPath: paths.docPath,
        evalDir: paths.evalDir,
        recordDir: paths.recordDir, configDir: paths.configDir, out: paths.out, trialsDir: paths.trialsDir, window, git,
        seeds: 20,
        now: () => new Date(Date.UTC(2026, 11, 9, 12, 0, tick++)), print: (m) => printed.push(m),
        deps: {process: proc, exit: (code) => exits.push(code), rescore}};
    return {dir, options, paths, git, gitCalls, state, proc, exits, printed, rewriteDoc, writeSets, writeScore, configs,
        manifest, rescoreCalls};
}

const logLines = (evalDir) => {
    const file = path.join(evalDir, 'futures-access.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const recordOf = (s, attempt) => readJson(path.join(s.paths.recordDir, `${attempt}.record.json`));

async function codeOf(promise) {
    try {
        await promise;
    } catch (error) {
        return error.code;
    }
    return 'ok';
}

module.exports = {makeSetup, wfConfig, freezeBlock, scoreRecord, logLines, readJson, recordOf, codeOf, sha256, HEAD,
    FROZEN, KEYS, PROSE, EMPTY_LEDGER};
