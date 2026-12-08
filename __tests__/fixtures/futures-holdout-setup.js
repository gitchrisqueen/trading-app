/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Test setup for the futures holdout command (issue #441): a scratch repo layout (pre-registration with a fixture
// freeze block, the six walk-forward configs, a holdout sets file, eval and record folders), a fake git and the
// command's test seams. Synthetic data only (fixtures/cme-holdout-scenario.js); no network.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const {EventEmitter} = require('events');

const holdout = require('../../src/backtest/futuresholdout');
const {TIMEFRAMES} = require('./backtest-scenario');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const HEAD = 'a'.repeat(40);
const FROZEN = 'f'.repeat(40);
const KEYS = ['es-daily', 'es-hourly', 'nq-daily', 'nq-hourly', 'gc-daily', 'gc-hourly'];
const PROSE = '# Futures pre-registration (test fixture)\n\nSection 7 names the approval id.\n';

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
 * A scratch layout. `sets` maps cell keys to candidate ids (default: es-daily and es-hourly c01, the rest null).
 * @returns {Object} {dir, options, paths, git, gitCalls, proc, exits, printed, rewriteDoc, writeSets}
 */
function makeSetup(dataset, window, {sets} = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-holdout-'));
    const paths = {evalDir: path.join(dir, 'eval'), recordDir: path.join(dir, 'eval', 'futures-holdout'),
        configDir: path.join(dir, 'configs'), out: path.join(dir, 'runs'), docPath: path.join(dir, 'prereg.md'),
        sets: path.join(dir, 'sets.json')};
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
    const state = {head: HEAD, status: '', diff: '', ancestor: true};
    const gitCalls = [];
    const git = (args) => {
        gitCalls.push(args);
        if (args[0] === 'status') return state.status;
        if (args[0] === 'rev-parse') return `${state.head}\n`;
        if (args[0] === 'merge-base') {
            if (!state.ancestor) throw new Error('not an ancestor');
            return '';
        }
        if (args[0] === 'diff') return state.diff;
        throw new Error(`unexpected git ${args.join(' ')}`);
    };
    const proc = new EventEmitter();
    const exits = [];
    const printed = [];
    let tick = 0;
    const options = {sets: paths.sets, repoRoot: dir, docPath: paths.docPath, evalDir: paths.evalDir,
        recordDir: paths.recordDir, configDir: paths.configDir, out: paths.out, window, git, seeds: 20,
        now: () => new Date(Date.UTC(2026, 11, 9, 12, 0, tick++)), print: (m) => printed.push(m),
        deps: {process: proc, exit: (code) => exits.push(code)}};
    return {dir, options, paths, git, gitCalls, state, proc, exits, printed, rewriteDoc, writeSets, configs, manifest};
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

module.exports = {makeSetup, wfConfig, freezeBlock, logLines, readJson, recordOf, codeOf, sha256, HEAD, FROZEN,
    KEYS, PROSE};
