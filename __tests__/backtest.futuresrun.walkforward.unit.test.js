/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Walk-forward over a CME futures config (issue #458, part 2): the fold layout the futures pre-registration fixes, the
 * refusals at config load, and the real walk-forward command over a synthetic ES dataset, whose every window is a
 * trial in the ledger with the instrument and the dataset manifest sha256. Synthetic fixtures only; no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const wf = require('../src/backtest/walkforward');
const cmd = require('../scripts/backtest/walkforward');
const futuresRun = require('../src/backtest/futuresrun');
const trials = require('../src/backtest/trials');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {makeStore} = require('./fixtures/records-store');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {writeCmeScenario} = require('./fixtures/cme-scenario');

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
let dir;
let fixture;

beforeAll(() => {
    // The scratch folder is a synthetic private records store (issue #572): the fsd- walk-forwards write there
    dir = makeStore(fs.mkdtempSync(path.join(os.tmpdir(), 'futures-wf-')));
    fixture = writeCmeScenario(path.join(dir, 'cme'), {start: Date.UTC(2023, 6, 20)});
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

const base = (extra = {}) => Object.assign({cmeFutures: {dataset: fixture.dataset, root: 'ES', feePerSideUsd: 2.30},
    timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquity: 1000000,
    contextRules: 'legacy'}, ZONE_LINE_EXITS, extra);

describe('the walk-forward config on a futures base', () => {
    test('the pre-registered layout: 22 rolling folds of 12 and 3 months, edges at 00:00 UTC', () => {
        const c = wf.normaliseConfig({family: 'fsd-es-daily', base: base({scoreMode: 'ota'}), from: '2019-05-01',
            to: '2025-12-01', mode: 'rolling', trainMonths: 12, testMonths: 3, minTrainTrades: 30,
            maxCandidates: 4, grid: {otaTimeMaxBars: [6, 3], stopBufferAtr: [0.1, 0.25]}});
        const folds = wf.buildFolds(c);
        expect(c.edge_offset_minutes).toBe(0);
        expect(folds).toHaveLength(22);
        expect(folds[0]).toMatchObject({train_from: '2019-05-01T00:00:00.000Z', test_from: '2020-05-01T00:00:00.000Z',
            test_to: '2020-08-01T00:00:00.000Z'});
        expect(folds[21]).toMatchObject({train_from: '2024-08-01T00:00:00.000Z', test_from: '2025-08-01T00:00:00.000Z',
            test_to: '2025-11-01T00:00:00.000Z'});
        expect(c.candidates).toHaveLength(4);
    });

    test('an ota key over a base that is not ota is refused when the config loads, grid or list', () => {
        const raw = (extra) => Object.assign({family: 'f', base: base(), from: '2023-11-01', to: '2024-01-01',
            trainMonths: 1, testMonths: 1}, extra);
        expect(() => wf.normaliseConfig(raw({grid: {otaTimeMaxBars: [6, 3]}})))
            .toThrow(/Candidate c01 sets otaTimeMaxBars, which needs scoreMode 'ota'; its scoreMode is the default/);
        expect(() => wf.normaliseConfig(raw({candidates: [{scoreMode: 'ota', otaTimeMaxBars: 3},
            {otaTimeMaxBars: 6}]}))).toThrow(/Candidate c02 sets otaTimeMaxBars/);
        expect(() => wf.normaliseConfig(raw({base: base({scoreMode: 'threshold'}),
            grid: {otaLimitMinScore: [9]}}))).toThrow(/its scoreMode is "threshold"/);
        expect(wf.normaliseConfig(raw({base: base({scoreMode: 'ota'}), grid: {otaTimeMaxBars: [6, 3]}}))
            .candidates).toHaveLength(2);
    });

    test('a futures base needs no data.manifest, and may not reach the futures holdout', () => {
        expect(() => wf.normaliseConfig({family: 'f', base: {timeframes: 'daily'}, from: '2023-11-01',
            candidates: [{}]})).toThrow(/data.manifest or cmeFutures/);
        expect(() => wf.normaliseConfig({family: 'f', base: base(), from: '2024-11-01', to: '2025-12-02',
            candidates: [{}]})).toThrow(/may not touch the holdout \(from 2025-12-01/);
    });
});

describe('the walk-forward command on a futures dataset', () => {
    let out;
    let printed;
    let trialsDir;

    beforeAll(async () => {
        out = path.join(dir, 'wf');
        trialsDir = path.join(dir, 'trials');
        printed = [];
        const file = path.join(dir, 'wf.json');
        fs.writeFileSync(file, JSON.stringify({family: 'fsd-test', purpose: 'futures walk-forward test',
            base: base(), from: '2023-11-01', to: '2024-01-01', mode: 'rolling', trainMonths: 1, testMonths: 1,
            minTrainTrades: 1, grid: {stopBufferTicks: [0, 2]}}));
        await cmd.main([file, '--out', out, '--id', 'es', '--quiet', '--records-dir', dir], {
            print: (m) => printed.push(m),
            trial: {trialsDir, git: CLEAN_GIT, writer: 'w'}});
    });

    test('every window ran through the run command as a futures run', () => {
        const metrics = JSON.parse(fs.readFileSync(path.join(out, 'es', 'metrics.json'), 'utf8'));
        // One fold (train November, test December); its two training runs made no trade, so the fold is flat
        expect(metrics.counts).toMatchObject({folds: 1, candidates: 2, train_runs: 2, test_runs: 0});
        const run = JSON.parse(fs.readFileSync(path.join(out, 'es', 'runs', 'f01-train-c01', 'manifest.json'),
            'utf8'));
        expect(run.config).toMatchObject({instrument: 'ES-DATED', venue: 'cme', cmeFutures: {root: 'ES'}});
        expect(run.futures.rolls_before_replay).toBe(1);
    });

    test('the outputs carry the instrument and the dataset manifest sha256, and no funding warning', () => {
        const metrics = JSON.parse(fs.readFileSync(path.join(out, 'es', 'metrics.json'), 'utf8'));
        const run = JSON.parse(fs.readFileSync(path.join(out, 'es', 'runs', 'f01-train-c02', 'manifest.json'),
            'utf8'));
        expect(metrics.futures).toEqual({root: 'ES', instrument: 'ES-DATED',
            dataset_manifest_sha256: run.data.manifest_sha256});
        expect(metrics.warnings.join(' ')).not.toMatch(/Funding/);
        expect(fs.existsSync(path.join(out, 'es', 'trades.csv'))).toBe(true);
    });

    test('a walk-forward with no out-of-sample trade still writes the first_hour column (issue #482)', () => {
        const lines = fs.readFileSync(path.join(out, 'es', 'trades.csv'), 'utf8').trim().split('\n');
        expect(lines).toHaveLength(1);                               // the header only: no test run traded
        expect(lines[0]).toMatch(/,first_hour,fold,candidate_id,run_trade_id$/);
    });

    test('each window is a finished trial in the ledger with the instrument and the dataset manifest sha256', () => {
        const view = trials.loadLedgers(trialsDir);
        expect(view.ok).toBe(true);
        const lines = view.records;
        const started = lines.filter(r => r.stage === 'started');
        expect(started).toHaveLength(2);
        const sha = JSON.parse(fs.readFileSync(path.join(out, 'es', 'metrics.json'), 'utf8')).futures
            .dataset_manifest_sha256;
        for (const r of started) {
            expect(r).toMatchObject({family: 'fsd-test', instrument: 'ES-DATED', venue: 'cme',
                data: {manifest_sha256: sha}});
            expect(r.costs.broker.feePerSideUsd).toBe(2.30);
        }
        expect(lines.filter(r => r.stage === 'finished')).toHaveLength(2);
    });

    test('data that does not reach back to the first window\'s warm-up is refused before any trial', async () => {
        const file = path.join(dir, 'early.json');
        fs.writeFileSync(file, JSON.stringify({family: 'fsd-early', base: base(), from: '2023-09-01',
            to: '2024-01-01', trainMonths: 1, testMonths: 1, candidates: [{}]}));
        await expect(cmd.main([file, '--out', out, '--id', 'early', '--quiet', '--records-dir', dir], {print: () => {},
            trial: {trialsDir, git: CLEAN_GIT, writer: 'w'}}))
            .rejects.toThrow(/The data starts at 2023-07-20T.* warm-up/);
        expect(fs.existsSync(path.join(out, 'early'))).toBe(false);
    });

    test('data that starts after the load start but before the warm-up start is refused before any trial', async () => {
        // November 2023: warm-up from 2023-07-31, load (and calendar check) from 2023-07-27; the data starts 07-28
        const late = writeCmeScenario(path.join(dir, 'late'), {start: Date.UTC(2023, 6, 28)});
        const file = path.join(dir, 'late.json');
        const lateTrials = path.join(dir, 'late-trials');
        fs.writeFileSync(file, JSON.stringify({family: 'fsd-late', base: base({cmeFutures: {dataset: late.dataset,
            root: 'ES', feePerSideUsd: 2.30}}), from: '2023-11-01', to: '2024-01-01', trainMonths: 1, testMonths: 1,
            candidates: [{}]}));
        await expect(cmd.main([file, '--out', out, '--id', 'late', '--quiet', '--records-dir', dir], {print: () => {},
            trial: {trialsDir: lateTrials, git: CLEAN_GIT, writer: 'w'}}))
            .rejects.toThrow(/The data starts at 2023-07-28T.*needs 1-minute bars from 2023-07-27T00:00:00.000Z/);
        expect(fs.existsSync(path.join(out, 'late'))).toBe(false);
        expect(trials.loadLedgers(lateTrials).records).toEqual([]);
    });

    test('a window that reads another dataset stops the walk-forward there, with no result file', async () => {
        const file = path.join(dir, 'changed.json');
        fs.writeFileSync(file, JSON.stringify({family: 'fsd-changed', base: base(), from: '2023-11-01',
            to: '2024-01-01', trainMonths: 1, testMonths: 1, minTrainTrades: 1, selection: 'expectancy_r',
            candidates: [{}]}));
        let n = 0;
        // Stand-ins for the run and the report: the training run reads one dataset, the test run another
        const fakeRun = async (config, options) => {
            const runDir = path.join(options.out, options.runId);
            fs.mkdirSync(runDir);
            fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({config,
                trial: {trial_id: `tr_${options.runId}`}, summary: {account: {funding_modelled: false}},
                data: {manifest_sha256: String(n++).repeat(64)}}));
            return {dir: runDir};
        };
        const fakeReport = (runDir) => {
            const {config} = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
            const from = Date.parse(config.from);
            return {trades: [{trade_id: 1, entry_ms: from + 1000, exit_ms: from + 2000, r_multiple: 1,
                open_at_end: false}], unfilled: []};
        };
        await expect(cmd.main([file, '--out', out, '--id', 'changed', '--quiet', '--records-dir', dir], {
            print: () => {},
            runFromConfig: fakeRun, generateReport: fakeReport, trial: {trialsDir, git: CLEAN_GIT, writer: 'w'}}))
            .rejects.toMatchObject({code: 'DATA_CHANGED', message: expect.stringMatching(/at fold 1 test c01/)});
        const folder = path.join(out, 'changed');
        expect(JSON.parse(fs.readFileSync(path.join(folder, 'progress.json'), 'utf8')).status).toBe('failed');
        for (const name of ['folds.json', 'trades.csv', 'equity.csv', 'metrics.json', 'report.md']) {
            expect(fs.existsSync(path.join(folder, name))).toBe(false);
        }
    });

    test('the dataset start ignores contracts that expired before the load start', () => {
        expect(futuresRun.dataStartMs({dataset: fixture.dataset, root: 'ES', before: Date.UTC(2023, 9, 1)}))
            .toBe(Date.UTC(2023, 6, 20, 20, 59));
    });
});

describe('the dataset of a walk-forward', () => {
    test('the train and test windows\' dataset sha256 reach the result', async () => {
        const config = wf.normaliseConfig({family: 'f', base: base(), from: '2023-11-01', to: '2024-01-01',
            trainMonths: 1, testMonths: 1, minTrainTrades: 1, selection: 'expectancy_r', candidates: [{}]});
        const sha = 'c'.repeat(64);
        const seen = [];
        const runWindow = async (req) => {
            seen.push(req.role);
            return {trades: [{trade_id: 1, entry_ms: req.from_ms + 1000, exit_ms: req.from_ms + 2000, r_multiple: 1,
                open_at_end: false}], unfilled: 0, run_id: req.run_id, funding_modelled: null, dataset_sha256: sha};
        };
        const result = await wf.runWalkForward(config, {runWindow, id: 'x'});
        expect(seen).toEqual(['train', 'test']);
        expect(result.datasets).toEqual([sha]);
        expect(wf.resultJson(config, result).futures).toEqual({root: 'ES', instrument: 'ES-DATED',
            dataset_manifest_sha256: sha});
    });

    test('a research end after the futures boundary is refused even when the BTC holdout starts later', () => {
        const evalDir = fs.mkdtempSync(path.join(dir, 'eval-'));
        fs.writeFileSync(path.join(evalDir, 'holdout.json'), JSON.stringify({holdoutStart: '2027-01-01T00:00:00.000Z',
            holdoutEnd: null, frozenAt: '2026-12-02'}));
        expect(() => wf.normaliseConfig({family: 'f', base: base(), from: '2025-01-01', to: '2026-01-01',
            candidates: [{}]}, {evalDir})).toThrow(/after 2025-12-01, the futures holdout/);
    });

    test('windows that read two different datasets are refused in the result', () => {
        const config = {base: base()};
        expect(() => wf.resultJson(config, {id: 'x', config_sha256: 'h', counts: {runs: 0, train_runs: 0,
            test_runs: 0, folds: 0, candidates: 0}, window: {from_ms: 0, to_ms: 1}, folds: [], warnings: [],
            metrics: {}, datasets: ['a'.repeat(64), 'b'.repeat(64)]})).toThrow(/2 different futures datasets/);
    });
});
