/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const wf = require('../src/backtest/walkforward');
const trials = require('../src/backtest/trials');
const {run} = require('../scripts/eval/stats');

const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');
const git = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const id = 'b2-example';
const family = 'wf-b2';
let root;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pbo-'));
});

afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function fixture({mode = 'rolling', count = 2, problem, dates = {}} = {}) {
    const config = {
        family, mode, from: '2020-01-01T08:00:00.000Z', to: '2021-09-01T08:00:00.000Z',
        trainMonths: 8, testMonths: 4, edge_offset_minutes: 480,
        candidates: ['c01', 'c02'].slice(0, count).map((id) => ({id})), ...dates,
    };
    const dir = path.join(root, 'ledger');
    const output = path.join(root, 'walkforward');
    const configFile = path.join(output, id, 'config.json');
    fs.mkdirSync(path.dirname(configFile), {recursive: true});
    fs.writeFileSync(configFile, JSON.stringify(config));

    const hash = wf.configHash(config);
    const folds = wf.buildFolds(config);
    const windows = {};
    let tick = 0;
    for (const fold of folds.slice().reverse()) {
        const candidates = config.candidates.slice().reverse();
        const runs = [{candidate: candidates[0], role: 'test'},
            ...candidates.map(candidate => ({candidate, role: 'train'}))];
        for (const {candidate, role} of runs) {
            const key = role === 'train' ? `${candidate.id}-${fold.fold}` : `test-${fold.fold}`;
            const issue = problem === 'failed_skipped' ? (key === 'c02-2' ? 'failed' : undefined) :
                (key === 'c02-3' ? problem : undefined);
            if (issue === 'absent') continue;
            const params = {candidate: candidate.id};
            const run = {candidate: candidate.id, fold: fold.fold, role};
            const time = () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000);
            const start = () => trials.startTrial({
                family, purpose: wf.windowPurpose(config, hash, id, folds.length, fold.fold, role, candidate.id),
                runId: key, config: run, params, configHash: sha(JSON.stringify(run)),
                paramHash: sha(JSON.stringify(params)), instrument: 'BTC-PERPETUAL', venue: 'deribit',
                from: fold[`${role}_from`], to: issue === 'dates' ? fold.test_to : fold[`${role}_to`],
                timeframes: {HTF: '1D'}, timeframePreset: 'daily', costs: {broker: {}},
                data: {manifest_sha256: sha('m'), files: {}},
            }, {trialsDir: dir, writer: 'w1', git, time: time()});
            const handle = start();
            if (issue === 'failed') {
                trials.failTrial(handle, {error: {message: 'synthetic failure'}}, {time: time()});
                continue;
            }
            if (issue === 'abandoned') continue;
            const metrics = trials.summariseReturns([], {
                from_ms: fold[`${role}_from_ms`], to_ms: fold[`${role}_to_ms`],
            });
            const sign = candidate.id === 'c01' ? 1 : -1;
            const values = metrics.weekly_r.values.map((_, i) => sign * (fold.fold + i % 2));
            metrics.weekly_r.values = issue === 'weeks' ? values.slice(1) : values;
            if (issue === 'no_series') delete metrics.weekly_r;
            if (issue === 'bad_series') metrics.weekly_r.values = null;
            const finish = (trial) => trials.finishTrial(trial, {
                ledgerSha256: sha(key), wallSeconds: 1, metrics,
            }, {time: time()});
            finish(handle);
            if (issue === 'duplicate') finish(start());
            windows[key] = {trial: handle.trialId, values};
        }
    }
    return {args: ['--dir', dir, '--walkforward', output], configFile, windows};
}

function result(args) {
    const out = [];
    expect(run([...args, '--json'], (line) => out.push(line))).toBe(0);
    return JSON.parse(out.join('\n')).families[family].walk_forwards[0].pbo;
}

test('joins the non-overlapping ledger windows in time order and scores every split', () => {
    const {args, windows} = fixture();
    const ordered = ['c01', 'c02'].map((candidate) => [1, 3].map((fold) => windows[`${candidate}-${fold}`]));
    const pbo = result(args);
    // c01 is strictly positive and c02 is strictly negative in every block, so c01 wins both halves
    // of every split. Its OOS rank is 2 of 2, yielding log(2) every time and PBO = 0 / 12870.
    expect(pbo).toMatchObject({status: 'ok', value: 0, parameter_sets: 2, weeks: 71, weeks_used: 64,
        weeks_dropped: 7, blocks: 16, combinations: 12870, training_folds: [1, 3],
        columns: ordered.map((column) => column.map((window) => window.trial))});
    expect(pbo.logit_summary.min).toBeCloseTo(Math.log(2));
    expect(pbo.logit_summary.max).toBeCloseTo(Math.log(2));
    const {trainingMatrix} = require('../src/backtest/walkforward-pbo');
    const {groupWalkForwards} = require('../src/backtest/walkforward-trials');
    const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(args[1])));
    const config = JSON.parse(fs.readFileSync(path.join(args[3], id, 'config.json'), 'utf8'));
    const matrix = trainingMatrix(groupWalkForwards(rows)[0], wf.buildFolds(config), 64);
    expect(matrix.values).toEqual(ordered.map((column) => column.flatMap((window) => window.values)));
});

test('finds the six preregistered G1 windows from a 22-fold rolling table', () => {
    const {args} = fixture({dates: {
        from: '2019-05-01T08:00:00.000Z', to: '2025-12-01T00:00:00.000Z', trainMonths: 12, testMonths: 3,
    }});
    expect(result(args)).toMatchObject({training_folds: [1, 5, 9, 13, 17, 21], weeks: 319, blocks: 16});
});

test('reports a single parameter set as not applicable even without an output folder', () => {
    const {args} = fixture({count: 1});
    expect(result(args.slice(0, 2))).toMatchObject({status: 'not_applicable', value: null, parameter_sets: 1});
    const out = [];
    run(args, (line) => out.push(line));
    expect(out.join('\n')).toMatch(/probability of backtest overfitting: not applicable/);
});

test('refuses an anchored table with only 36 non-overlapping training weeks', () => {
    const {args} = fixture({mode: 'anchored'});
    expect(result(args)).toMatchObject({status: 'cannot_compute', reason: 'too_few_weeks',
        weeks: 36, training_folds: [1], detail: expect.stringMatching(/at least 64 weeks/)});
});

test.each([
    ['absent', 'missing'], ['failed', 'failed'], ['abandoned', 'abandoned'], ['no_series', 'no weekly series'],
    ['bad_series', 'no weekly series'],
    ['duplicate', 'duplicate trials'], ['dates', 'window mismatch'], ['weeks', 'window mismatch'],
])('reports the candidate and fold when a training trial is %s', (problem, reason) => {
    const {args} = fixture({problem});
    const pbo = result(args);
    expect(pbo).toMatchObject({status: 'cannot_compute', reason: 'training_series_missing',
        parameter_sets: 2, missing_columns: [{candidate: 'c02', fold: 3, reason}]});
    expect(pbo.detail).toContain(`c02 fold 3 (${reason})`);
});

test('an incomplete walk-forward cannot score B2 even when every selected column is available', () => {
    const {args} = fixture({problem: 'failed_skipped'});
    expect(result(args)).toMatchObject({status: 'cannot_compute', reason: 'walk_forward_incomplete',
        training_folds: [1, 3], parameter_sets: 2});
});

test('refuses a missing or mismatched config instead of using the last fold', () => {
    const {args, configFile} = fixture();
    const expected = {status: 'cannot_compute', reason: 'training_fold_table_missing'};
    expect(result(args.slice(0, 2))).toMatchObject(expected);
    fs.writeFileSync(configFile, '{}');
    expect(result(args)).toMatchObject(expected);
    fs.unlinkSync(configFile);
    expect(result(args)).toMatchObject(expected);
});
