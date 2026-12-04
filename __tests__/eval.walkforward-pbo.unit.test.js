/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const wf = require('../src/backtest/walkforward');
const wft = require('../src/backtest/walkforward-trials');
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

function fixture({mode = 'rolling', count = 2, problem, dates = {}, valueAt, claim} = {}) {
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
    // `claim` writes only the first `claim` folds to the ledger, under purposes that name that many folds.
    const claimed = claim || folds.length;
    for (const fold of folds.slice(0, claimed).reverse()) {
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
                family, purpose: wf.windowPurpose(config, hash, id, claimed, fold.fold, role, candidate.id),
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
            const values = metrics.weekly_r.values.map((_, i) => valueAt ?
                valueAt(sign, fold, i, folds) : sign * (fold.fold + i % 2));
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

// Frozen-method pin (go/no-go preregistration, B2): the full B2 object of the default fixture, captured from the
// code at the freeze, so any change to a B2 number on this input fails here.
test('pins the complete B2 result of the default fixture', () => {
    const {args, windows} = fixture();
    const pbo = result(args);
    expect(pbo).toEqual({
        status: 'ok', reason: null, value: 0, parameter_sets: 2, blocks: 16, combinations: 12870,
        combinations_possible: 12870, enumerated: true, block_weeks: 4, weeks: 71, weeks_used: 64, weeks_dropped: 7,
        passes: true, training_folds: [1, 3],
        logit_summary: {count: 12870, min: 0.6931471805599452, p25: 0.6931471805599452,
            median: 0.6931471805599452, p75: 0.6931471805599452, max: 0.6931471805599452, at_or_below_zero: 0},
        columns: ['c01', 'c02'].map((c) => [1, 3].map((fold) => windows[`${c}-${fold}`].trial)),
    });
});

// A fixture whose PBO is not 0, derived by hand from the CSCV definition (Bailey, Borwein, Lopez de Prado and Zhu
// 2017), not from the code's output.
//  - Two columns, c02 = -c01, so on any set of weeks Sharpe(c02) = -Sharpe(c01), and the sign of Sharpe(c01) is the
//    sign of its mean. Each of the S = 16 blocks (4 weeks each, after the 7 oldest of 71 weeks are dropped) has a
//    level mu_b plus a +1/-1 alternation that sums to 0, so the mean of a set of blocks is the mean of its mu_b.
//  - mu_b = +2 on 6 blocks and -1 on the other 10, so the total of all 16 is 12 - 10 = 2. An in-sample set of 8
//    blocks with p positive ones sums to 2p - (8 - p) = 3p - 8; the out-of-sample set sums to 2 - (3p - 8) = 10 - 3p.
//    Neither is ever 0, so there are no ties.
//  - In sample, c01 is best when 3p - 8 > 0 (p >= 3), otherwise c02. With N = 2 columns, rank r = 2 (logit ln 2 > 0)
//    when the chosen column also wins out of sample, else r = 1 (logit -ln 2 <= 0, counted as overfit).
//    p = 3: in sample 1 > 0 picks c01; out of sample 1 > 0, c01 wins: not overfit.
//    p >= 4: picks c01; out of sample 10 - 3p < 0, c01 loses: overfit.
//    p <= 2: in sample < 0 picks c02; out of sample 10 - 3p > 0, c02 loses: overfit.
//  - Not overfit only when p = 3: C(6,3) * C(10,5) = 20 * 252 = 5040 of C(16,8) = 12870 splits.
//    PBO = (12870 - 5040) / 12870 = 7830 / 12870 = 87 / 143 = 0.608392...
describe('PBO that is not 0', () => {
    const positive = new Set([0, 2, 3, 7, 9, 14]);
    const valueAt = (sign, fold, i, folds) => {
        const offset = fold.fold === 3 ? wft.weekCount(folds[0].train_from_ms, folds[0].train_to_ms) : 0;
        const g = offset + i;
        const block = Math.floor((g - 7) / 4);
        const level = positive.has(block) ? 2 : -1;
        return sign * (level + ((g - 7) % 2 === 0 ? 1 : -1));
    };

    test('scores 87/143 for the hand-built block levels', () => {
        const {args} = fixture({valueAt});
        const pbo = result(args);
        expect(pbo).toMatchObject({status: 'ok', parameter_sets: 2, blocks: 16, weeks_used: 64,
            combinations: 12870, training_folds: [1, 3]});
        expect(pbo.value * 12870).toBeCloseTo(7830, 6);
        expect(pbo.value).toBeCloseTo(87 / 143, 12);
        expect(pbo.passes).toBe(false);
        expect(pbo.logit_summary).toMatchObject({count: 12870, at_or_below_zero: 7830});
        expect(pbo.logit_summary.min).toBeCloseTo(-Math.log(2), 12);
        expect(pbo.logit_summary.max).toBeCloseTo(Math.log(2), 12);
    });

    test('agrees with a direct enumeration of the sign rule over all 12870 splits', () => {
        const mu = Array.from({length: 16}, (_, b) => (positive.has(b) ? 2 : -1));
        const all = mu.reduce((a, v) => a + v, 0);
        let overfit = 0;
        let total = 0;
        for (let mask = 0; mask < 1 << 16; mask++) {
            let bits = 0;
            let inSample = 0;
            for (let b = 0; b < 16; b++) {
                if (mask & (1 << b)) {
                    bits++;
                    inSample += mu[b];
                }
            }
            if (bits !== 8) continue;
            const c01WinsOut = all - inSample > 0;
            const chosenWins = inSample > 0 ? c01WinsOut : !c01WinsOut;
            total++;
            if (!chosenWins) overfit++;
        }
        expect([overfit, total]).toEqual([7830, 12870]);
    });
});

describe('fold cap and the S constant', () => {
    const {B2_BLOCKS, MAX_B2_FOLDS} = require('../src/backtest/walkforward-pbo');
    const long = {trainMonths: 8, testMonths: 1, from: '2020-01-01T08:00:00.000Z'};

    test('keeps S at the pre-registered 16 and the cap above every pre-registered fold count', () => {
        expect(B2_BLOCKS).toBe(16);
        const g1 = {from: '2019-05-01T08:00:00.000Z', to: '2025-12-01T00:00:00.000Z', trainMonths: 12,
            testMonths: 3, edge_offset_minutes: 480, mode: 'rolling'};
        expect(wf.buildFolds(g1)).toHaveLength(22);
        expect(MAX_B2_FOLDS).toBeGreaterThan(22);
        // A 1-month step over the whole G1 research period is still under the cap.
        expect(wf.foldCount({...g1, testMonths: 1})).toBe(66);
        expect(MAX_B2_FOLDS).toBeGreaterThan(66);
    });

    test('foldCount matches buildFolds without building the list', () => {
        for (const mode of ['rolling', 'anchored']) {
            for (const edge_offset_minutes of [0, 480]) {
                for (const [train, test] of [[1, 1], [8, 4], [12, 3], [6, 5], [14, 6]]) {
                    for (const to of ['2020-03-01T00:00:00.000Z', '2021-09-01T08:00:00.000Z',
                        '2021-09-01T07:59:59.000Z', '2024-01-15T00:00:00.000Z']) {
                        const config = {mode, edge_offset_minutes, trainMonths: train, testMonths: test,
                            from: '2020-01-01T08:00:00.000Z', to};
                        expect(wf.foldCount(config)).toBe(wf.buildFolds(config).length);
                    }
                }
            }
        }
        expect(wf.foldCount({...long, to: '2010-01-01T00:00:00.000Z', edge_offset_minutes: 0})).toBe(0);
    });

    test('scores a walk-forward of exactly 100 folds', () => {
        const {args} = fixture({dates: {...long, to: '2029-01-01T08:00:00.000Z'}});
        expect(result(args)).toMatchObject({status: 'ok', training_folds: expect.any(Array), combinations: 12870});
    });

    test('names 101 or more folds instead of truncating', () => {
        const {args} = fixture({dates: {...long, to: '2029-02-01T08:00:00.000Z'}});
        expect(result(args)).toMatchObject({status: 'cannot_compute', reason: 'too_many_folds', value: null,
            folds: 101, max_folds: 100, detail: expect.stringMatching(/101 folds; B2 reads at most 100/)});
    });

    test('refuses a saved config that spans more folds than the ledger purpose claims', () => {
        const {args} = fixture({claim: 22, dates: {...long, to: '2029-12-01T08:00:00.000Z'}});
        expect(result(args)).toMatchObject({status: 'cannot_compute', reason: 'too_many_folds', value: null,
            folds: 111, max_folds: 100,
            detail: expect.stringMatching(/config\.json gives 111 folds but the ledger purpose records 22/)});
    });

    test.each([-1, 1440])('refuses a saved config with edge_offset_minutes %i before building folds', (offset) => {
        const {args} = fixture({dates: {edge_offset_minutes: offset}});
        expect(result(args)).toMatchObject({status: 'cannot_compute', reason: 'training_fold_table_missing'});
    });

    test('foldCount is Infinity, never NaN, when the offset leaves the Date range, and buildFolds stops', () => {
        const config = {mode: 'rolling', trainMonths: 8, testMonths: 4, from: '2020-01-01T08:00:00.000Z',
            to: '2021-09-01T08:00:00.000Z', edge_offset_minutes: -1000000000000};
        expect(wf.foldCount(config)).toBe(Infinity);
        expect(wf.buildFolds(config)).toEqual([]);
    });
});
