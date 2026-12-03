/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Walk-forward trials in the overfitting statistics (issue #85, docs/eval-stats.md, "Walk-forward trials"): the
 * purpose format read back with the walk-forward's own formatter, the counts per walk-forward, the stitched
 * out-of-sample series rebuilt from the ledger alone and checked against the walk-forward's own stitched trade log,
 * and how each statistic treats walk-forward trials. Ledgers are written in a temporary folder through the ledger's
 * own functions by the walk-forward runner itself (a stub window runner, synthetic trades, fixed seeds); one test reads
 * the committed demonstration records.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const trials = require('../src/backtest/trials');
const wf = require('../src/backtest/walkforward');
const wft = require('../src/backtest/walkforward-trials');
const S = require('../src/backtest/overfitting');
const {seededRandom} = require('../src/backtest/metrics');
const {run: runStats, benchmarkReader, safeName, inside} = require('../scripts/eval/stats');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN = {commit: 'b'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const DAY = 24 * 3600 * 1000;

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-trials-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function config(extra = {}) {
    return wf.normaliseConfig(Object.assign({
        family: 'wf-stats', purpose: 'statistics test', base: {data: {manifest: 'm.json'}},
        from: '2018-01-01', to: '2024-01-02', trainMonths: 24, testMonths: 6, minTrainTrades: 5,
        selection: 'expectancy_r', minTrainExpectancyR: -100,
        candidates: [{exitPlan: 'plan1'}, {exitPlan: 'plan2'}],
    }, extra));
}

function gauss(r) {
    return () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}

/** Synthetic trades inside a window: about two a week, each closed within three days and before the window end. */
function tradesFor(req, mu) {
    const seed = parseInt(sha256(`${req.candidate.id}|${req.from_ms}|${req.to_ms}|${req.role}`).slice(0, 8), 16);
    const r = seededRandom(seed);
    const g = gauss(r);
    const out = [];
    let t = req.from_ms + r() * 3 * DAY;
    let id = 1;
    while (t < req.to_ms - DAY) {
        const exit = Math.min(req.to_ms, t + (0.2 + r() * 2.8) * DAY);
        out.push({trade_id: id++, entry_ms: Math.round(t), exit_ms: Math.round(exit),
            r_multiple: Math.round((mu + g()) * 1e4) / 1e4});
        t += (1 + r() * 4) * DAY;
    }
    return out;
}

/**
 * A window runner that runs nothing: it writes the window's trial through the ledger's own functions, with the purpose
 * the walk-forward gives it, and returns synthetic trades. `behave(req)` may return {few: true} (too few trades to be
 * selectable), {fail: true} (a failed trial, then a throw) or {abandon: true} (a started trial, then a throw).
 */
function ledgerRunner(dir, behave = () => ({})) {
    let tick = 0;
    const mu = {c01: 0.05, c02: -0.05};
    return async (req) => {
        const how = behave(req);
        let trades = tradesFor(req, mu[req.candidate.id]);
        if (how.few) trades = trades.slice(0, 2);
        const cfg = {key: req.candidate.overrides, from: req.from, to: req.to};
        tick++;
        const time = (k) => new Date(Date.UTC(2026, 11, 3, 0, 0, 0) + tick * 60000 + k);
        const handle = trials.startTrial({
            family: 'wf-stats', purpose: req.purpose, runId: req.run_id, config: cfg,
            configHash: sha256(JSON.stringify(cfg)), paramHash: sha256(JSON.stringify(req.candidate.overrides)),
            params: req.candidate.overrides, instrument: 'BTC-PERPETUAL', venue: 'deribit', from: req.from,
            to: req.to, timeframes: {HTF: '1D'}, timeframePreset: 'daily', costs: {broker: {}},
            data: {manifest_sha256: sha256('m'), files: {}},
        }, {trialsDir: dir, writer: 'wf', git: CLEAN, time: time(0)});
        if (how.fail) {
            trials.failTrial(handle, {error: {name: 'Error', message: 'synthetic'}, barsReplayed: 0}, {time: time(1)});
            throw new Error('synthetic failure');
        }
        if (how.abandon) throw new Error('synthetic kill');
        trials.finishTrial(handle, {ledgerSha256: sha256(`${req.run_id}|${req.purpose}`), wallSeconds: 1,
            metrics: trials.summariseReturns(trades, {from_ms: req.from_ms, to_ms: req.to_ms})}, {time: time(1)});
        return {trades, unfilled: 0, run_id: req.run_id, trial_id: handle.trialId};
    };
}

function ledgerRows(dir) {
    const view = trials.loadLedgers(dir);
    expect(view.ok).toBe(true);
    const list = trials.buildTrials(view);
    return {rows: trials.summaryTable(list), counts: trials.countTrials(list)};
}

async function walkForward(cfg, {id = 'wf-a', behave, dir} = {}) {
    counter++;
    const folder = dir || path.join(root, `case-${counter}`);
    let result = null;
    let error = null;
    try {
        result = await wf.runWalkForward(cfg, {runWindow: ledgerRunner(folder, behave), id});
    } catch (e) {
        error = e;
    }
    return Object.assign({dir: folder, result, error}, ledgerRows(folder));
}

// ---------------------------------------------------------------------------------------------------------
describe('the purpose format', () => {
    test('a purpose made by the walk-forward\'s own formatter parses back to the same numbers', () => {
        const cfg = config();
        const hash = wf.configHash(cfg);
        for (const [fold, role, cand] of [[1, 'train', 'c01'], [8, 'test', 'c02']]) {
            const text = wf.windowPurpose(cfg, hash, 'wf-x.1', 8, fold, role, cand);
            expect(wft.parsePurpose(text)).toEqual({id: 'wf-x.1', config12: hash.slice(0, 12), folds: 8,
                candidates: 2, fold, role, candidate: cand, note: 'statistics test'});
        }
        const bare = wf.windowPurpose(config({purpose: ''}), hash, 'wf-y', 3, 2, 'train', 'c02');
        expect(wft.parsePurpose(bare)).toMatchObject({id: 'wf-y', folds: 3, fold: 2, note: null});
    });

    test('other purposes, and purposes whose numbers do not agree, are not walk-forward trials', () => {
        const ok = 'walk-forward w config 0123456789ab: 3 folds x 2 candidates; fold 1/3 train, candidate c01';
        expect(wft.parsePurpose(ok)).not.toBeNull();
        for (const bad of ['stats test', '', null, undefined, ok.replace('fold 1/3', 'fold 1/4'),
            ok.replace('fold 1/3', 'fold 4/3'), ok.replace('fold 1/3', 'fold 0/3'), ok.replace('c01', 'c03'),
            ok.replace('c01', 'c00'), ok.replace('3 folds', '0 folds'), ok.replace('2 candidates', '0 candidates'),
            ok.replace('train', 'tune'), `x ${ok}`]) {
            expect(wft.parsePurpose(bad)).toBeNull();
        }
    });

    test('calendar helpers match the ledger\'s weekly buckets', () => {
        const ms = Date.parse('2025-03-01T08:00:00Z');                  // a Saturday
        expect(new Date(wft.weekStartMs(ms)).toISOString()).toBe('2025-02-24T00:00:00.000Z');
        const to = Date.parse('2025-04-01T08:00:00Z');
        const ledgerWeeks = trials.summariseReturns([], {from_ms: ms, to_ms: to}).weekly_r.values.length;
        expect(wft.weekCount(ms, to)).toBe(ledgerWeeks);
        expect(new Date(wft.addMonths(Date.parse('2024-11-01T08:00:00Z'), 3)).toISOString())
            .toBe('2025-02-01T08:00:00.000Z');
    });
});

// ---------------------------------------------------------------------------------------------------------
describe('counting a walk-forward from the ledger alone', () => {
    test('a complete run: F x C training trials, one test per fold that traded, flat folds named', async () => {
        const cfg = config();
        const behave = (req) => ({few: req.role === 'train' && req.fold === 3});
        const {rows, result} = await walkForward(cfg, {behave});
        expect(result.counts).toMatchObject({folds: 8, candidates: 2, train_runs: 16, test_runs: 7});
        const [w] = wft.groupWalkForwards(rows);
        expect(w).toMatchObject({id: 'wf-a', config12: result.config_sha256.slice(0, 12), family: 'wf-stats',
            folds: 8, candidates: 2, status: 'complete', flat_folds: [3], duplicates: [], not_finished: [],
            train: {expected: 16, seen: 16, finished: 16, failed: 0, abandoned: 0},
            test: {expected_at_most: 8, seen: 7, finished: 7, failed: 0, abandoned: 0}});
        expect(result.folds.filter(f => f.flat).map(f => f.fold)).toEqual([3]);
    });

    test('the stitched series from the ledger equals the weekly series of the walk-forward\'s own log', async () => {
        for (const extra of [{}, {mode: 'rolling'}]) {
            const {rows, result} = await walkForward(config(extra), {behave: (req) =>
                ({few: req.role === 'train' && (req.fold === 3 || req.fold === 8)})});
            const [w] = wft.groupWalkForwards(rows);
            expect(w.flat_folds).toEqual([3, 8]);                       // the last fold flat too: its end is derived
            const own = trials.summariseReturns(result.trades, result.window).weekly_r;
            const ledger = wft.stitchedSeries(w);
            expect(ledger.status).toBe('ok');
            expect(ledger.week_start).toBe(own.week_start);
            expect(ledger.values).toHaveLength(own.values.length);
            ledger.values.forEach((v, i) => expect(v).toBeCloseTo(own.values[i], 5));
            expect(ledger.test_trials).toHaveLength(6);
        }
    });

    test('a run stopped by a failed window: incomplete, the failed trial named, nothing stitched', async () => {
        const {rows, error} = await walkForward(config(), {behave: (req) =>
            ({fail: req.role === 'train' && req.fold === 2 && req.candidate.id === 'c02'})});
        expect(error).not.toBeNull();
        const [w] = wft.groupWalkForwards(rows);
        expect(w).toMatchObject({status: 'incomplete', train: {expected: 16, seen: 4, finished: 3, failed: 1},
            test: {seen: 1, finished: 1}});
        expect(w.not_finished).toEqual([{trial_id: expect.stringMatching(/^tr_/), status: 'failed', fold: 2,
            role: 'train', candidate: 'c02'}]);
        expect(wft.stitchedSeries(w)).toMatchObject({status: 'cannot_compute', reason: 'walk_forward_incomplete'});
    });

    test('a killed test window is an abandoned trial and leaves the run incomplete', async () => {
        const behave = (req) => ({abandon: req.role === 'test' && req.fold === 1});
        const {rows} = await walkForward(config(), {behave});
        const [w] = wft.groupWalkForwards(rows);
        expect(w).toMatchObject({status: 'incomplete', train: {seen: 2, finished: 2},
            test: {seen: 1, finished: 0, abandoned: 1}});
        expect(w.not_finished[0]).toMatchObject({status: 'abandoned', role: 'test', fold: 1});
    });

    test('the same id and config run twice into one ledger is ambiguous, not merged', async () => {
        counter++;
        const dir = path.join(root, `dup-${counter}`);
        const cfg = config({to: '2021-01-02'});
        await wf.runWalkForward(cfg, {runWindow: ledgerRunner(dir), id: 'twice'});
        await wf.runWalkForward(cfg, {runWindow: ledgerRunner(dir), id: 'twice'});
        const [w] = wft.groupWalkForwards(ledgerRows(dir).rows);
        expect(w.status).toBe('ambiguous');
        expect(w.duplicates).toContainEqual({fold: 1, role: 'test', candidate: null, trials: 2});
        expect(wft.stitchedSeries(w).reason).toBe('walk_forward_ambiguous');
        // Another id is another walk-forward
        await wf.runWalkForward(cfg, {runWindow: ledgerRunner(dir), id: 'third'});
        expect(wft.groupWalkForwards(ledgerRows(dir).rows).map(x => x.id)).toEqual(['twice', 'third']);
    });

    test('test windows that disagree with their training windows, and a single flat fold, are named', () => {
        const p = (fold, role, c) => ({walk_forward: {fold, role, candidate: c}});
        const train = (fold, c, to) => Object.assign(p(fold, 'train', c), {status: 'finished', to,
            trial_id: `t${fold}${c}`});
        const base = {id: 'w', folds: 2, candidates: 1, status: 'complete', flat_folds: [], duplicates: [],
            train: {}, test: {seen: 1}};
        const a = '2020-01-01T08:00:00.000Z';
        const b = '2020-04-01T08:00:00.000Z';
        const c = '2020-07-01T08:00:00.000Z';
        const shifted = Object.assign({}, base, {rows: [train(1, 'c01', a), train(2, 'c01', b),
            Object.assign(p(1, 'test', 'c01'), {status: 'finished', from: a, to: c, run_id: 'x'})]});
        expect(wft.stitchedSeries(shifted).reason).toBe('window_mismatch');
        const split = Object.assign({}, base, {rows: [train(1, 'c01', a), train(1, 'c02', b), train(2, 'c01', b),
            Object.assign(p(1, 'test', 'c01'), {status: 'finished', from: a, to: b, run_id: 'x'})]});
        expect(wft.stitchedSeries(split).reason).toBe('window_mismatch');
        const one = Object.assign({}, base, {folds: 1, rows: [train(1, 'c01', a),
            Object.assign(p(1, 'test', 'c01'), {status: 'finished', from: a, to: b, run_id: 'x'})]});
        expect(wft.testWindows(Object.assign({}, one, {rows: [train(1, 'c01', a)]})).reason).toBe('no_test_trials');
        const allFlat = Object.assign({}, base, {test: {seen: 0}, rows: [train(1, 'c01', a), train(2, 'c01', b)]});
        expect(wft.stitchedSeries(allFlat).reason).toBe('no_test_trials');
        const noSeries = Object.assign({}, one, {rows: one.rows.map(r => Object.assign({}, r, {weekly_r: null}))});
        expect(wft.stitchedSeries(noSeries)).toMatchObject({reason: 'test_series_missing', runs: ['x']});
        // Rows in any order: the last fold's columns come in candidate order, the widest window per candidate wins
        const rev = {folds: 2, rows: [train(2, 'c02', b), train(2, 'c01', b), train(1, 'c01', a),
            Object.assign(train(1, 'c02', a), {status: 'failed'})]};
        expect(wft.lastFoldTraining(rev).map(r => r.trial_id)).toEqual(['t2c01', 't2c02']);
        expect(wft.widestTraining(rev).map(r => r.trial_id).sort()).toEqual(['t2c01', 't2c02']);
        // A status the walk-forward counts do not know (a later ledger record type) is seen, not finished
        const purpose = 'walk-forward w config 0123456789ab: 1 folds x 1 candidates; fold 1/1 train, candidate c01';
        const [odd] = wft.groupWalkForwards([{trial_id: 't', family: 'f', status: 'amended', purpose}]);
        expect(odd.train).toEqual({expected: 1, seen: 1, finished: 0, failed: 0, abandoned: 0});
        expect(odd.status).toBe('incomplete');
        const badSeries = Object.assign({}, one, {rows: one.rows.map(r => Object.assign({}, r,
            {weekly_r: {week_start: '2019-12-30', values: [1]}}))});
        expect(wft.stitchedSeries(badSeries).reason).toBe('window_mismatch');
    });
});

// ---------------------------------------------------------------------------------------------------------
describe('the statistics of a walk-forward', () => {
    let full;
    beforeAll(async () => {
        full = await walkForward(config(), {id: 'wf-main'});
    });

    const findWf = (out, id) => out.families['wf-stats'].walk_forwards.find(w => w.id === id);

    test('DSR: the stitched out-of-sample series, N = the ledger\'s new trials, V from the larger pool', () => {
        const {rows, counts} = full;
        const out = S.ledgerStatistics(rows, counts);
        const w = findWf(out, 'wf-main');
        const series = wft.stitchedSeries(wft.groupWalkForwards(rows)[0]);
        expect(w.series).toMatchObject({week_start: series.week_start, weeks: series.weeks});
        expect(w.series.weeks).toBeGreaterThanOrEqual(30);
        expect(w.dsr.trials).toBe(24);                                  // 16 training + 8 test trials
        // The pool, within the weekly R basis: every window (24) or one per parameter set (the 2 candidates' widest)
        expect(out.dispersion.weekly_r.all_windows.trials).toBe(24);
        expect(out.dispersion.weekly_r.one_per_set.trials).toBe(2);
        const all = rows.map(r => S.weeklyMoments(r.weekly_r.values).sharpe);
        const widest = rows.filter(r => /fold 8\/8 train/.test(r.purpose)).map(r => S.weeklyMoments(
            r.weekly_r.values).sharpe);
        const larger = S.sampleVariance(widest) > S.sampleVariance(all) ? widest : all;
        expect(out.dispersion.weekly_r.used).toBe(larger === widest ? 'one_per_set' : 'all_windows');
        const direct = S.deflatedSharpe({weekly: series.values, trials: 24, trialSharpes: larger});
        expect(w.dsr.status).toBe('ok');
        expect(w.dsr.value).toBe(direct.value);
        expect(w.dsr.variance).toBe(Math.max(S.sampleVariance(widest), S.sampleVariance(all)));
        // The family's plain-trial statistics say where to look
        expect(out.families['wf-stats'].dsr.reason).toBe('walk_forward_trials_only');
        expect(out.trials.walk_forwards).toBe(1);
    });

    test('V takes whichever pool is larger, so a pool that would lower SR0 is never used', () => {
        const {rows, counts} = full;
        const g = gauss(seededRandom(7));
        // A plain trial with a very high Sharpe ratio widens both pools; the one-per-set pool, smaller, moves more
        const extra = {trial_id: 'tr_plain', family: 'other', status: 'finished', repeat_of: null, run_id: 'p',
            param_hash: 'p', n_trades: 10, purpose: 'plain', weekly_r: {week_start: '2018-01-01',
                values: Array.from({length: 60}, () => 3 + g() * 0.5)}};
        const more = rows.concat([extra]);
        const c = {overall: Object.assign({}, counts.overall, {new_trials: counts.overall.new_trials + 1}),
            families: Object.assign({}, counts.families, {other: {new_trials: 1}})};
        const out = S.ledgerStatistics(more, c);
        const pool = out.dispersion.weekly_r;
        expect(pool.used).toBe('one_per_set');
        expect(pool.one_per_set.variance).toBeGreaterThan(pool.all_windows.variance);
        expect(findWf(out, 'wf-main').dsr.variance).toBe(pool.one_per_set.variance);
    });

    test('N never falls below the number of candidates tried', () => {
        const {rows, counts} = full;
        const at = (n, rs = rows) => findWf(S.ledgerStatistics(rs, {overall: Object.assign({}, counts.overall,
            {new_trials: n}), families: counts.families}), 'wf-main');
        expect(at(30).dsr.trials).toBe(30);
        // Every window a repeat of an earlier identical run: the ledger counts no new trial, N is still C = 2
        const repeats = rows.map(r => Object.assign({}, r, {repeat_of: 'tr_0000000000000000'}));
        const w = at(0, repeats);
        expect(w.status).toBe('complete');
        expect(w.dsr.trials).toBe(2);
        expect(w.dsr.reason).toBe('too_few_finished_trials');            // repeats are not in the dispersion
    });

    test('an equity walk-forward compounds the test folds and uses zero for B3', () => {
        const {counts} = full;
        const expectedFactors = new Map();
        const rows = full.rows.map(row => {
            const multiplier = / test,/.test(row.purpose) ? 1.01 : 1.02;
            const {week_start, values} = row.weekly_r;
            const equity = {basis: 'btc_equity', week_start, values: values.map((_, i) => i % 2 ? 0 : multiplier - 1)};
            if (multiplier === 1.01) {
                equity.values.forEach((r, i) => {
                    const week = Date.parse(week_start) + i * 7 * 86400000;
                    expectedFactors.set(week, (expectedFactors.get(week) || 1) * (1 + r));
                });
            }
            return {...row, weekly_equity_return: equity, n_trades: 0, weekly_r: null};
        });
        const w = wft.groupWalkForwards(rows)[0];
        const s = wft.stitchedSeries(w, row => row.weekly_equity_return, {compound: true});
        const expected = s.values.map((_, i) =>
            (expectedFactors.get(Date.parse(s.week_start) + i * 7 * 86400000) || 1) - 1);
        expect(s.values).toEqual(expected);
        const evaluated = findWf(S.ledgerStatistics(rows, counts, {spaMinWeeks: 30, reps: 99}), 'wf-main');
        expect(evaluated.candidate.basis).toBe('btc_equity');
        expect(evaluated.spa).toMatchObject({status: 'ok', benchmark: 'zero'});
        expect(evaluated.pbo.status).toBe('not_applicable');
    });

    test('PBO: one column per candidate, its training trial on the last fold', () => {
        const {rows, counts} = full;
        const w = findWf(S.ledgerStatistics(rows, counts), 'wf-main');
        const cols = rows.filter(r => /fold 8\/8 train/.test(r.purpose))
            .sort((a, b) => (a.purpose < b.purpose ? -1 : 1));
        expect(w.pbo.columns).toEqual(cols.map(r => r.trial_id));
        expect(w.pbo.fold).toBe(8);
        const direct = S.backtestOverfitting(cols.map(r => r.weekly_r.values));
        expect(w.pbo.status).toBe('ok');
        expect(w.pbo.value).toBe(direct.value);
        // A missing training series is named, not filled with another window
        const stripped = rows.map(r => (r.trial_id === cols[1].trial_id ? Object.assign({}, r, {weekly_r: null}) : r));
        expect(findWf(S.ledgerStatistics(stripped, counts), 'wf-main').pbo.reason).toBe('training_series_missing');
    });

    test('SPA: the stitched series against the stitched random-entry series of the same test runs', () => {
        const {rows, counts} = full;
        const g = gauss(seededRandom(11));
        const benchOf = new Map();
        const benchmarkFor = (row) => {
            if (!benchOf.has(row.trial_id)) {
                benchOf.set(row.trial_id, {week_start: row.weekly_r.week_start,
                    values: row.weekly_r.values.map(() => Math.round(g() * 0.3 * 1e6) / 1e6)});
            }
            return benchOf.get(row.trial_id);
        };
        const missing = findWf(S.ledgerStatistics(rows, counts), 'wf-main').spa;
        expect(missing).toMatchObject({status: 'cannot_compute', reason: 'random_entry_series_missing'});
        expect(missing.detail).toMatch(/f01-test-c0\d/);
        const w = findWf(S.ledgerStatistics(rows, counts, {benchmarkFor, reps: 199}), 'wf-main');
        const [group] = wft.groupWalkForwards(rows);
        const strat = wft.stitchedSeries(group);
        const bench = wft.stitchedSeries(group, benchmarkFor);
        const direct = S.superiorPredictiveAbility({differentials: [strat.values.map((v, i) => v - bench.values[i])],
            random: seededRandom(1)}, {reps: 199});
        expect(w.spa.status).toBe('ok');
        expect(w.spa.p_consistent).toBe(direct.p_consistent);
        expect(w.spa.model_walk_forwards).toEqual(['wf-main']);
        expect(w.spa.not_aligned).toEqual([]);
        // A benchmark that covers other weeks is named
        const shifted = (row) => ({week_start: '2000-01-03', values: row.weekly_r.values});
        expect(findWf(S.ledgerStatistics(rows, counts, {benchmarkFor: shifted}), 'wf-main').spa.reason)
            .toBe('window_mismatch');
    });

    test('SPA: each complete walk-forward of the family over the same weeks is a model; others listed', async () => {
        const dir = path.join(root, 'two-wf');
        await walkForward(config(), {id: 'wf-p', dir});
        await walkForward(config({candidates: [{exitPlan: 'plan1'}, {exitPlan: 'plan2'}, {stopBufferTicks: 3}]}),
            {id: 'wf-q', dir});
        await walkForward(config({to: '2023-07-02'}), {id: 'wf-r', dir});
        const {rows, counts} = ledgerRows(dir);
        const flat = (row) => ({week_start: row.weekly_r.week_start, values: row.weekly_r.values.map(() => 0)});
        const out = S.ledgerStatistics(rows, counts, {benchmarkFor: flat, reps: 99});
        const p = findWf(out, 'wf-p');
        expect(p.spa.model_walk_forwards).toEqual(['wf-p', 'wf-q']);
        expect(p.spa.models).toBe(2);
        expect(p.spa.not_aligned).toEqual(['wf-r']);
        expect(findWf(out, 'wf-q').dsr.trials).toBe(counts.overall.new_trials);
        // A missing training window makes the walk-forward incomplete, named for every statistic (a missing test
        // window alone would read as a flat fold, which is what it is when the later folds ran)
        const cut = rows.filter(r => !(r.purpose.startsWith('walk-forward wf-q') &&
            /fold 5\/8 train, candidate c03/.test(r.purpose)));
        const q = findWf(S.ledgerStatistics(cut, counts), 'wf-q');
        for (const k of ['dsr', 'pbo', 'spa']) expect(q[k].status).toBe('cannot_compute');
    });

    test('walkForwardStatistics returns one walk-forward\'s trial-adjusted result, or null', () => {
        const {rows, counts} = full;
        const w = S.walkForwardStatistics(rows, counts, 'wf-main');
        expect(w).toMatchObject({id: 'wf-main', status: 'complete', trials: {n: 24}});
        expect(w.dsr.status).toBe('ok');
        expect(S.walkForwardStatistics(rows, counts, 'wf-main', {config12: w.config12}).id).toBe('wf-main');
        expect(S.walkForwardStatistics(rows, counts, 'wf-main', {config12: '000000000000'})).toBeNull();
        expect(S.walkForwardStatistics(rows, counts, 'nope')).toBeNull();
    });

    test('a family with plain trials and walk-forwards scores both, separately', () => {
        const {rows, counts} = full;
        const g = gauss(seededRandom(13));
        const plain = [0, 1].map(i => ({trial_id: `tr_p${i}`, family: 'wf-stats', status: 'finished', repeat_of: null,
            run_id: `p${i}`, param_hash: `p${i}`, n_trades: 10, purpose: 'plain',
            weekly_r: {week_start: '2018-01-01', values: Array.from({length: 80}, () => g())}}));
        const c = {overall: Object.assign({}, counts.overall, {new_trials: counts.overall.new_trials + 2}),
            families: counts.families};
        const f = S.ledgerStatistics(rows.concat(plain), c).families['wf-stats'];
        expect(f.candidate.trial_id).toMatch(/^tr_p/);
        expect(f.pbo.parameter_sets).toBe(2);
        expect(f.walk_forwards).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------------------------------------
describe('the committed demonstration records', () => {
    const file = path.join(__dirname, '..', 'eval', 'trials', 't15-walk-forward.jsonl');

    test('the counts match what eval/trials/t15-walk-forward.jsonl holds', () => {
        const text = fs.readFileSync(file, 'utf8');
        expect(text.trim().split('\n')).toHaveLength(26);
        const {rows, counts} = (() => {
            const list = trials.buildTrials(trials.loadLedgers());
            return {rows: trials.summaryTable(list), counts: trials.countTrials(list)};
        })();
        const groups = wft.groupWalkForwards(rows).filter(w => w.family === 'wf-tooling-demo');
        expect(groups.map(w => [w.id, w.config12])).toEqual([['demo-1', '7b4b9bab26fc'], ['demo-2', '754770525794']]);
        const [one, two] = groups;
        // The first attempt: stopped after fold 2's training (the dirty tree refused fold 3), nothing selectable
        expect(one).toMatchObject({folds: 3, candidates: 2, status: 'incomplete', flat_folds: [1, 2],
            train: {expected: 6, seen: 4, finished: 4, failed: 0, abandoned: 0},
            test: {expected_at_most: 3, seen: 0, finished: 0}, not_finished: [], duplicates: []});
        expect(two).toMatchObject({folds: 3, candidates: 2, status: 'complete', flat_folds: [],
            train: {expected: 6, seen: 6, finished: 6, failed: 0, abandoned: 0},
            test: {expected_at_most: 3, seen: 3, finished: 3, failed: 0, abandoned: 0}});
        expect(one.rows.length + two.rows.length).toBe(13);
        expect(counts.families['wf-tooling-demo'].started).toBe(13);
        // The stitched series: March to May 2025, the 115 test trades of the walk-forward's report (37, 29, 49)
        const s = wft.stitchedSeries(two);
        expect(s).toMatchObject({status: 'ok', week_start: '2025-02-24', weeks: 14});
        const tests = two.rows.filter(r => r.walk_forward.role === 'test');
        expect(tests.map(r => r.n_trades)).toEqual([37, 29, 49]);
        const sum = (xs) => xs.reduce((a, b) => a + b, 0);
        expect(sum(s.values)).toBeCloseTo(sum(tests.map(r => sum(r.weekly_r.values))), 5);
        const out = S.ledgerStatistics(rows, counts).families['wf-tooling-demo'];
        expect(out.walk_forwards.map(w => [w.id, w.dsr.reason])).toEqual([['demo-1', 'walk_forward_incomplete'],
            ['demo-2', 'too_few_weeks']]);
    });

    test('the command prints each walk-forward with its counts', () => {
        const out = [];
        expect(runStats([], (m) => out.push(m))).toBe(0);
        const text = out.join('\n');
        expect(text).toMatch(/walk-forwards 2\b/);
        expect(text).toMatch(/dispersion V: /);
        expect(text).toMatch(
            /walk-forward demo-1 config 7b4b9bab26fc: incomplete; 3 folds x 2 candidates; training trials 4 of 6/);
        expect(text).toMatch(/walk-forward demo-2 config 754770525794: complete; .*test trials 3 of at most 3/);
        expect(text).toMatch(/stitched out-of-sample series: weekly Sharpe -?\d\.\d{4} over 14 weeks from 2025-02-24/);
    });
});

describe('reading a walk-forward run\'s random-entry series', () => {
    test('a walk-forward window reads <walkforward>/<id>/runs/<run id>/baselines.json', () => {
        const dir = path.join(root, 'wfout');
        fs.mkdirSync(path.join(dir, 'wf-z', 'runs', 'f01-test-c01'), {recursive: true});
        const body = {run_id: 'f01-test-c01', ledger_sha256: 'h',
            random_entry: {weekly_mean_r: {week_start: 'w', values: [2]}}};
        fs.writeFileSync(path.join(dir, 'wf-z', 'runs', 'f01-test-c01', 'baselines.json'), JSON.stringify(body));
        const row = {run_id: 'f01-test-c01', ledger_sha256: 'h', walk_forward: {id: 'wf-z'}};
        expect(benchmarkReader(undefined, dir)(row)).toEqual({week_start: 'w', values: [2]});
        expect(benchmarkReader(dir, undefined)(row)).toBeNull();
        expect(benchmarkReader(undefined, dir)({run_id: 'f01-test-c01', ledger_sha256: 'h'})).toBeNull();
    });

    test('ledger text cannot point the reader outside its folder', () => {
        const dir = path.join(root, 'confine');
        const outsideDir = path.join(root, 'outside');
        fs.mkdirSync(path.join(dir, 'wf', 'runs'), {recursive: true});
        fs.mkdirSync(path.join(outsideDir, 'x'), {recursive: true});
        const body = {run_id: '../outside/x', ledger_sha256: 'h',
            random_entry: {weekly_mean_r: {week_start: 'w', values: [3]}}};
        fs.writeFileSync(path.join(outsideDir, 'x', 'baselines.json'), JSON.stringify(body));
        for (const runId of ['../outside/x', '..', '.', path.join(outsideDir, 'x'), 'a/b', '', null, 7]) {
            expect(benchmarkReader(dir, dir)({run_id: runId, ledger_sha256: 'h'})).toBeNull();
            expect(benchmarkReader(dir, dir)({run_id: runId, ledger_sha256: 'h', walk_forward: {id: 'wf'}}))
                .toBeNull();
        }
        for (const id of ['..', '../outside', '.hidden']) {
            expect(benchmarkReader(dir, root)({run_id: 'x', ledger_sha256: 'h', walk_forward: {id}})).toBeNull();
        }
        expect(safeName('f01-test-c01')).toBe(true);
        expect(safeName('.x')).toBe(false);
        expect(safeName('a'.repeat(129))).toBe(false);
        expect(inside(dir, path.join(dir, 'a', 'b'))).toBe(true);
        expect(inside(dir, path.join(dir, '..', 'outside'))).toBe(false);
        expect(inside(dir, dir)).toBe(false);
        expect(inside(dir, '/elsewhere')).toBe(false);
    });

    test('a purpose that claims more folds or candidates than the runner allows is not read', () => {
        const big = 'walk-forward w config 0123456789ab: 9999999999 folds x 1 candidates; fold 1/9999999999 train, ' +
            'candidate c01';
        expect(wft.parsePurpose(big)).toBeNull();
        const at = (f, c) => `walk-forward w config 0123456789ab: ${f} folds x ${c} candidates; fold 1/${f} train, ` +
            'candidate c01';
        expect(wft.parsePurpose(at(wft.MAX_FOLDS, wf.MAX_CANDIDATES))).not.toBeNull();
        expect(wft.parsePurpose(at(wft.MAX_FOLDS + 1, 1))).toBeNull();
        expect(wft.parsePurpose(at(1, wf.MAX_CANDIDATES + 1))).toBeNull();
        const started = Date.now();
        expect(wft.groupWalkForwards([{trial_id: 't', family: 'f', status: 'finished', purpose: big}])).toEqual([]);
        expect(Date.now() - started).toBeLessThan(1000);
    });
});
