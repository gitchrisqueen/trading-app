/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #265 (T26b-P7): the three cases where the distinct-configuration count N could come out too low after P6
 * (docs/eval-trials.md, "Distinct configurations"). Ledgers are written in a temporary folder through the ledger's
 * own public functions.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const trials = require('../src/backtest/trials');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const git = (commit) => ({commit: commit.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [],
    dirty_sha256: null});
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const EMPTY_R = sha256('[]');

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'undercount-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

const newDir = () => path.join(root, `ledger-${counter++}`);

/**
 * Write one trial. `end` is 'finished', 'failed' or 'abandoned'. `config` is the run config's version: two trials with
 * the same version, commit and data manifest are ledger repeats. `metrics` and `summary` go into the finished record.
 */
function write(dir, i, {end = 'finished', config = 1, commit = 'a', purpose = 'undercount test', ledger = `l${i}`,
    metrics = {n_trades: 5, r_sha256: sha256(`r${i}`)}, summary = null, to = '2022-04-25T00:00:00.000Z'} = {}) {
    const runConfig = {instrument: 'BTC-PERPETUAL', version: config};
    const params = {key: 'a'};
    const handle = trials.startTrial({
        family: 'fam', purpose, runId: `run-${i}`, config: runConfig, configHash: sha256(JSON.stringify(runConfig)),
        paramHash: sha256(JSON.stringify(params)), params, instrument: 'BTC-PERPETUAL', venue: 'deribit',
        from: '2020-01-06T00:00:00.000Z', to, timeframes: {HTF: '1D'}, timeframePreset: 'daily',
        costs: {broker: {}}, data: {manifest_sha256: sha256('m'), files: {}},
    }, {trialsDir: dir, writer: 'w1', git: git(commit), time: new Date(T0 + i * 60000)});
    if (end === 'failed') {
        trials.failTrial(handle, {error: {name: 'Error', message: 'synthetic'}, barsReplayed: 0},
            {time: new Date(T0 + i * 60000 + 1000)});
    } else if (end === 'finished') {
        trials.finishTrial(handle, {ledgerSha256: sha256(ledger), wallSeconds: 1, metrics, summary},
            {time: new Date(T0 + i * 60000 + 1000)});
    }
}

const load = dir => trials.buildTrials(trials.loadLedgers(dir));
const n = dir => trials.countTrials(load(dir)).overall.distinct_configurations;

describe('failed or abandoned ledger repeats', () => {
    test('count as their own configuration; a finished repeat still collapses', () => {
        const dir = newDir();
        write(dir, 1);
        expect(n(dir)).toBe(1);
        write(dir, 2);
        expect(load(dir)[1].repeat_of).toBe(load(dir)[0].trial_id);
        expect(n(dir)).toBe(1);
        write(dir, 3, {end: 'failed'});
        expect(load(dir)[2].repeat_of).toBe(load(dir)[0].trial_id);
        expect(n(dir)).toBe(2);
        write(dir, 4, {end: 'abandoned'});
        expect(load(dir)[3].repeat_of).toBe(load(dir)[0].trial_id);
        expect(n(dir)).toBe(3);
        const all = trials.countTrials(load(dir)).overall;
        expect(all.new_trials - all.distinct_configurations).toBe(all.duplicate_records);
    });

    test('a failed run on a new commit counts, and a later finished run with the earliest result collapses', () => {
        const dir = newDir();
        write(dir, 1);
        write(dir, 2, {end: 'failed', commit: 'b', config: 2});
        write(dir, 3, {commit: 'b', config: 2, metrics: {n_trades: 5, r_sha256: sha256('r1')}});
        expect(n(dir)).toBe(2);
    });
});

describe('the result hash of a run with no trades', () => {
    const zero = {n_trades: 0, r_sha256: EMPTY_R};

    test('two zero-trade runs on different commits with the same ledger hash are two configurations', () => {
        const dir = newDir();
        write(dir, 1, {config: 1, commit: 'a', ledger: 'same', metrics: zero, summary: {fills: 0}});
        write(dir, 2, {config: 2, commit: 'b', ledger: 'same', metrics: zero, summary: {fills: 0}});
        expect(n(dir)).toBe(2);
    });

    test('a run with no recorded fills never collapses on its ledger hash', () => {
        const dir = newDir();
        write(dir, 1, {config: 1, commit: 'a', ledger: 'same', metrics: zero});
        write(dir, 2, {config: 2, commit: 'b', ledger: 'same', metrics: zero});
        expect(n(dir)).toBe(2);
    });

    test('a run without R but with fills still collapses on an identical ledger, and not on a different one', () => {
        const dir = newDir();
        write(dir, 1, {config: 1, commit: 'a', ledger: 'same', metrics: zero, summary: {fills: 12}});
        write(dir, 2, {config: 2, commit: 'b', ledger: 'same', metrics: zero, summary: {fills: 12}});
        expect(n(dir)).toBe(1);
        write(dir, 3, {config: 3, commit: 'c', ledger: 'other', metrics: zero, summary: {fills: 12}});
        expect(n(dir)).toBe(2);
    });
});

describe('the walk-forward fold layout', () => {
    const purpose = (config12, folds, fold) => `walk-forward wf config ${config12}: ${folds} folds x 1 candidates; ` +
        `fold ${fold}/${folds} train, candidate c01`;

    test('two layouts of one parameter set count twice; the windows of one layout count once', () => {
        const dir = newDir();
        write(dir, 1, {config: 1, purpose: purpose('aaaaaaaaaaaa', 2, 1)});
        write(dir, 2, {config: 2, purpose: purpose('aaaaaaaaaaaa', 2, 2), to: '2022-05-02T00:00:00.000Z'});
        expect(n(dir)).toBe(1);
        write(dir, 3, {config: 3, purpose: purpose('bbbbbbbbbbbb', 2, 1)});
        write(dir, 4, {config: 4, purpose: purpose('bbbbbbbbbbbb', 2, 2), to: '2022-05-02T00:00:00.000Z'});
        expect(n(dir)).toBe(2);
    });

    test('layouts with another fold count are separate, and a plain run does not take the layout', () => {
        const dir = newDir();
        write(dir, 1, {config: 1, purpose: purpose('aaaaaaaaaaaa', 2, 1)});
        write(dir, 2, {config: 2, purpose: purpose('cccccccccccc', 3, 1)});
        expect(n(dir)).toBe(2);
        write(dir, 3, {config: 3});
        expect(n(dir)).toBe(3);
    });

    test('a failed or abandoned window counts on its own and does not take the layout for later windows', () => {
        const dir = newDir();
        write(dir, 1, {config: 1, purpose: purpose('aaaaaaaaaaaa', 3, 1), end: 'failed'});
        write(dir, 2, {config: 2, purpose: purpose('aaaaaaaaaaaa', 3, 2), end: 'abandoned'});
        expect(n(dir)).toBe(2);
        write(dir, 3, {config: 3, purpose: purpose('aaaaaaaaaaaa', 3, 3)});
        write(dir, 4, {config: 4, purpose: purpose('aaaaaaaaaaaa', 3, 3), to: '2022-05-02T00:00:00.000Z'});
        expect(n(dir)).toBe(3);
    });

    test('an identical result does not merge two layouts', () => {
        const dir = newDir();
        const same = {n_trades: 5, r_sha256: sha256('same')};
        write(dir, 1, {config: 1, commit: 'a', purpose: purpose('aaaaaaaaaaaa', 2, 1), metrics: same});
        write(dir, 2, {config: 2, commit: 'b', purpose: purpose('bbbbbbbbbbbb', 2, 1), metrics: same});
        expect(n(dir)).toBe(2);
    });
});
