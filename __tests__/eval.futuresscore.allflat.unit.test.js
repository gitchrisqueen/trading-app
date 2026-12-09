/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * A walk-forward whose every fold was flat (issue #598), read from its folders: the doubled-cost command writes its
 * all-flat costs2x.json, the futures score reads the cell as zero trades and zero return (go/no-go section 3: "zero
 * trades and zero return", "never skipped"; section 4: "a flat fold stays flat"), the command exits 1 (a fail, not an
 * input error) when every cell is such a cell, and the holdout gate's recompute (#529) gets the same record from the
 * same inputs. The pooling with cells that traded is worked out on synthetic cells in eval.futuresscore.unit.test.js.
 * Synthetic ledger and folders only: no engine run, no bar, no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const F = require('../src/backtest/futuresscore');
const R = require('../src/backtest/riskbar-read');
const stitched = require('../src/backtest/stitchedscore');
const trials = require('../src/backtest/trials');
const holdout = require('../src/backtest/futuresholdout');
const wft = require('../src/backtest/walkforward-trials');
const {configHash, windowPurpose} = require('../src/backtest/walkforward');
const costsCommand = require('../scripts/backtest/walkforward-costs2x');
const command = require('../scripts/eval/futures-score');
const fx = require('./fixtures/leaderboard');
const {makeStore} = require('./fixtures/records-store');
const {freezeBlock, PROSE, scoreRecord} = require('./fixtures/futures-holdout-setup');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const KEYS = F.CELLS.map(c => c.key);
const HASH = 'cdef01234567'.padEnd(64, '0');
/** Two folds, one parameter set: fold 1 tests 2021-01-01 to 2021-04-01, fold 2 to 2021-07-01; neither traded. */
const TRAIN = [['2020-01-01', '2021-01-01'], ['2020-04-01', '2021-04-01']];
const TESTS = [['2021-01-01', '2021-04-01'], ['2021-04-01', '2021-07-01']];
const at8 = (date) => `${date}T08:00:00.000Z`;
/** No bar is read for a cell with no test run: a loader call would be a bug. */
const noBars = () => {
    throw new Error('no bar may be read for an all-flat cell');
};

describe('six cells whose every fold was flat, read from their folders', () => {
    let dir;
    let publicRepo;
    let trialsDir;
    let wfDir;
    let logFile;
    let cellArgs;
    let printed;

    const dbl = () => path.join(wfDir, 'costs2x', 'c2x');
    const options = (extra) => Object.assign({trialsDir, reference: null, seeds: 20, loadHistory: noBars}, extra);
    const specs = () => KEYS.map(cell => ({cell, walkForward: wfDir, costs2x: dbl(), log: logFile}));

    beforeAll(async () => {
        dir = makeStore(fs.mkdtempSync(path.join(os.tmpdir(), 'futures-allflat-')));
        publicRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-allflat-public-'));
        trialsDir = path.join(dir, 'trials');
        fs.mkdirSync(trialsDir);
        TRAIN.forEach(([from, to], i) => fx.writeTrial(trialsDir, {i: i + 1, family: 'fsd-flat', key: 'c01',
            runId: `f0${i + 1}-train-c01`, trades: [], from: at8(from), to: at8(to),
            purpose: windowPurpose({candidates: [{}]}, HASH, 'wf-flat', 2, i + 1, 'train', 'c01')}));
        wfDir = path.join(dir, 'walkforward', 'wf-flat');
        fs.mkdirSync(wfDir, {recursive: true});
        const config = {base: {cmeFutures: {root: 'ES', feePerSideUsd: 2.3}, startingEquity: 1000000}};
        const folds = TESTS.map(([from, to], i) => ({fold: i + 1, test_from: at8(from), test_to: at8(to), flat: true,
            selected: null, test: {run_id: null}}));
        for (const [name, value] of Object.entries({config, folds, metrics: {config_sha256: configHash(config)},
            progress: {status: 'done'}})) {
            fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
        }
        logFile = path.join(dir, 'walkforward.log');
        fs.writeFileSync(logFile, [1, 2].map(k => `[walkforward] fold ${k}/2 train c01\n` +
            `[walkforward] fold ${k}/2 no selectable candidate: flat\n`).join(''));
        printed = [];
        expect(await costsCommand.main([wfDir, '--id', 'c2x', '--writer', 'w2', '--records-dir', dir],
            {trial: {trialsDir}, print: (m) => printed.push(m)})).toBe(0);
        cellArgs = ['--records-dir', dir].concat(KEYS.flatMap(cell => ['--cell', cell.replace('-', ':'),
            '--walkforward', wfDir, '--costs2x', dbl(), '--log', logFile]));
    });

    afterAll(() => {
        fs.rmSync(dir, {recursive: true, force: true});
        fs.rmSync(publicRepo, {recursive: true, force: true});
    });

    test('the doubled-cost command wrote an all-flat file in the store, bound to the walk-forward', () => {
        const file = readJson(path.join(dbl(), 'costs2x.json'));
        expect(file).toMatchObject({all_flat: true, costs: {funding_doubled: false}, walkforward: {id: 'wf-flat',
            folds_sha256: sha256(fs.readFileSync(path.join(wfDir, 'folds.json')))}});
        expect(file.folds.map(f => [f.fold, f.flat, f.run_id])).toEqual([[1, true, null], [2, true, null]]);
        expect(printed[0]).toMatch(/0 of 2 folds traded, 2 flat$/);
        // The risk reader joins it as zeros on the futures trade dates: the doubled-cost series of C4 exists
        const source = R.readWalkForward(wfDir, {loadHistory: noBars});
        const doubled = R.readWalkForwardCosts2x(source, dbl(), {loadHistory: noBars});
        expect(doubled.missing).toBeNull();
        expect(doubled.btc.returns.length).toBeGreaterThan(100);
        expect(doubled.btc.returns.every(x => x.r === 0)).toBe(true);
        expect(doubled.btc.returns.map(x => x.time)).toEqual(source.series.returns.map(x => x.time));
    });

    test('readCell: zero trades, no random entry, zero weeks, a zero return every trade date, its training trials',
        () => {
            const cell = F.readCell(F.CELLS[0], specs()[0], options());
            expect(cell).toMatchObject({key: 'es-daily', id: 'wf-flat', folds: 2, candidates: 1, trades: [],
                trades2: [], checkLists: [], configChecks: [], halts: [],
                random: {random_entry: [], entry_cost_bound: []}});
            expect(cell.periods).toEqual(TESTS.map(([from, to]) => ({from_ms: Date.parse(at8(from)),
                to_ms: Date.parse(at8(to))})));
            // Every week from the first test window's week to the last one's end, each zero
            const weeks = wft.weekCount(Date.parse(at8('2021-01-01')), Date.parse(at8('2021-07-01')));
            for (const s of [cell.weekly, cell.bench]) {
                expect(s).toMatchObject({status: 'ok', week_start: '2020-12-28', weeks, test_trials: [],
                    flat_folds: [1, 2]});
                expect(s.values).toEqual(new Array(weeks).fill(0));
            }
            expect(cell.series.returns.every(x => x.r === 0)).toBe(true);
            expect(cell.doubled).toMatchObject({missing: null});
            expect(cell.inputs).toMatchObject({test_trials: [], dataset_manifest_sha256: [sha256('m')],
                trial_code: [{commit: 'a'.repeat(40), dirty: false, trials: 2}], costs2x_id: 'c2x'});
        });

    test('the pool of six all-flat cells is a fail on zero trades; every criterion not computed is not passing', () => {
        const r = F.scoreFuturesCells(specs(), options());
        expect(r).toMatchObject({status: 'fail', passes: false});
        expect(r.pooled).toMatchObject({trades: 0, checks: []});
        for (const g of [r.pooled, ...r.instruments, ...r.cells]) {
            for (const c of g.criteria.filter(x => x.value === null)) {
                expect([g.label, c.id, c.pass]).toEqual([g.label, c.id, false]);
            }
        }
        expect(r.a8.map(x => [x.instrument, x.pass, x.detail])).toEqual([['ES', false, '0 trades'],
            ['NQ', false, '0 trades'], ['GC', false, '0 trades']]);
        const byId = Object.fromEntries(r.pooled.criteria.map(c => [c.id, c]));
        expect(byId.A2).toMatchObject({value: 0, pass: false});
        expect(byId.B1.detail).toMatch(/^not computable: too_few_weeks: 27 weeks/);        // two 3-month windows
        expect(byId.C1.detail).toBe('not defined: daily returns have no variance');
        expect(byId.C2).toMatchObject({value: 0, pass: true});
        expect(byId.C4.detail).toMatch(/not defined/);
    });

    test('the command exits 1, not 2: zero trades is a fail, not an input error', () => {
        const lines = [];
        const out = path.join(dir, 'out');
        expect(command.main(['--id', 'fs-flat', '--writer', 'w3', '--out', out, ...cellArgs], (m) => lines.push(m),
            options())).toBe(1);
        expect(lines[0]).toMatch(/^\[futures-score\] POOLED OUT-OF-SAMPLE RESULT \(decides, with A8\): FAIL; failed: /);
        expect(lines.some(l => /FAIL A2 min_trades: value 0\.000, needs >= 100\.000/.test(l))).toBe(true);
        expect(readJson(path.join(out, 'fs-flat', 'futures-score.json'))).toMatchObject({status: 'fail',
            verdicts: {pooled: 'fail', a8: 'fail', decides: 'fail'}});
    });

    test('every all-flat cell names the one dataset its training trials recorded; the gate accepts that value (#600)',
        () => {
            const repo = path.join(publicRepo, 'repo-600');
            const configs = {};
            fs.mkdirSync(path.join(repo, F.CONFIG_DIR), {recursive: true});
            for (const key of KEYS) {
                const text = `{"family": "fsd-${key}"}\n`;
                fs.writeFileSync(path.join(repo, F.CONFIG_DIR, `fsd-${key}.walkforward.json`), text);
                configs[key] = sha256(text);
            }
            const docPath = path.join(repo, 'prereg.md');
            const git = (args) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : '');
            fs.writeFileSync(docPath, PROSE + freezeBlock({configs, manifest: sha256('m')}));
            const out = path.join(dir, 'reports-600');
            expect(command.main(['--id', 'fs-600', '--writer', 'w3', '--out', out, ...cellArgs], () => {},
                options({repoRoot: repo, docPath, git}))).toBe(1);
            const record = readJson(path.join(out, 'fs-600', 'futures-score.json'));
            expect(record.provenance).toMatchObject({dataset_manifest_sha256: sha256('m'),
                dataset_manifest_note: null});
            for (const key of KEYS) expect(record.inputs[key].dataset_manifest_sha256).toEqual([sha256('m')]);
            // The same value in a record that passes, through the gate's own check: no SCORE_MANIFEST_MISMATCH
            const {provenance} = record;
            const file = path.join(dir, 'reports-600', 'fs-pass.json');
            fs.writeFileSync(file, JSON.stringify(scoreRecord({manifest: provenance.dataset_manifest_sha256, configs,
                change: {provenance: {ledger_sha256: provenance.ledger_sha256, ledger_n: provenance.ledger_n}}})));
            const freeze = holdout.parseHoldoutFreeze(PROSE + freezeBlock({configs, manifest: sha256('m')}));
            expect(holdout.checkScore({file, repoRoot: repo, recordsRoot: dir, freeze, head: 'a'.repeat(40),
                git: () => '', trialsDir})).toMatchObject({file: 'reports-600/fs-pass.json'});
            // And with the manifest the gate does not know, it still refuses (the gate is as strong as before)
            fs.writeFileSync(file, JSON.stringify(scoreRecord({manifest: 'e'.repeat(64), configs,
                change: {provenance: {ledger_sha256: provenance.ledger_sha256, ledger_n: provenance.ledger_n}}})));
            expect(() => holdout.checkScore({file, repoRoot: repo, recordsRoot: dir, freeze, head: 'a'.repeat(40),
                git: () => '', trialsDir})).toThrow(expect.objectContaining({code: 'SCORE_MANIFEST_MISMATCH'}));
        });

    test('the holdout gate scores the recorded inputs again and gets the same record (#529); it stays unread', () => {
        const repo = path.join(publicRepo, 'repo');
        const configs = {};
        fs.mkdirSync(path.join(repo, F.CONFIG_DIR), {recursive: true});
        for (const key of KEYS) {
            const text = `{"family": "fsd-${key}"}\n`;
            fs.writeFileSync(path.join(repo, F.CONFIG_DIR, `fsd-${key}.walkforward.json`), text);
            configs[key] = sha256(text);
        }
        const docPath = path.join(repo, 'prereg.md');
        const docText = PROSE + freezeBlock({configs, manifest: 'd'.repeat(64)});
        fs.writeFileSync(docPath, docText);
        const git = (args) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : '');
        expect(command.main(['--id', 'fs-gate', '--writer', 'w3', '--out', path.join(dir, 'reports'), ...cellArgs],
            () => {}, options({repoRoot: repo, docPath, git}))).toBe(1);
        const file = 'reports/fs-gate/futures-score.json';
        const text = fs.readFileSync(path.join(dir, file), 'utf8');
        expect(holdout.recomputeScore({score: {file, sha256: sha256(text)}, repoRoot: repo, recordsRoot: dir, docText,
            git, trialsDir, rescore: F.scoreWithRecord, scoreOptions: {reference: null, seeds: 20,
                loadHistory: noBars}})).toEqual({fields: 18});
        // The gate's own check refuses the record before any read: the pooled result did not pass
        const freeze = holdout.parseHoldoutFreeze(docText);
        expect(() => holdout.checkScore({file: path.join(dir, file), repoRoot: repo, recordsRoot: dir, freeze,
            head: 'c'.repeat(40), git: () => ''})).toThrow(expect.objectContaining({code: 'SCORE_FAILED'}));
    });

    test('the stitched score of one all-flat walk-forward is ineligible on its floors, not an input error', () => {
        const out = stitched.scoreWalkForwardFolders(wfDir, dbl(), {logText: fs.readFileSync(logFile, 'utf8'),
            id: 's1', writer: 'w', trialsDir, reference: null, seeds: 20, loadHistory: noBars});
        expect(out.score).toMatchObject({status: 'ineligible', eligible: false, score: null});
        expect(out.score.checks.filter(c => !c.ok)).toEqual([]);
        expect(out.score.criteria.map(c => [c.id, c.pass])).toEqual([['A1', false], ['A2', false], ['A3', false],
            ['A4', false], ['A5', false], ['A6', false], ['A7', false]]);
        expect(out.baselines).toMatchObject({folds: [], strategy: {trades: 0}});
        expect(out.score.inputs).toMatchObject({test_trials: [], costs2x_trials: []});
    });

    test('the ledger holds only the two training trials: the command wrote no trial', () => {
        const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(trialsDir)));
        expect(rows.map(r => r.run_id)).toEqual(['f01-train-c01', 'f02-train-c01']);
    });
});

/*
 * An all-flat cell names its dataset from its own training trials (issue #600): they must agree on one manifest, or
 * the score refuses with its own code and writes nothing.
 */
describe('an all-flat cell whose training trials do not name one dataset', () => {
    let dir;
    let trialsDir;
    let wfDir;
    let logFile;
    let cellArgs;

    const dbl = () => path.join(wfDir, 'costs2x', 'c2x');
    const options = () => ({trialsDir, reference: null, seeds: 20, loadHistory: noBars});

    beforeAll(async () => {
        dir = makeStore(fs.mkdtempSync(path.join(os.tmpdir(), 'futures-flat-manifest-')));
        trialsDir = path.join(dir, 'trials');
        fs.mkdirSync(trialsDir);
        // The two training trials ran on two datasets
        TRAIN.forEach(([from, to], i) => fx.writeTrial(trialsDir, {i: i + 1, family: 'fsd-flat', key: 'c01',
            runId: `f0${i + 1}-train-c01`, trades: [], from: at8(from), to: at8(to), dataSha: sha256(`data-${i}`),
            purpose: windowPurpose({candidates: [{}]}, HASH, 'wf-flat', 2, i + 1, 'train', 'c01')}));
        wfDir = path.join(dir, 'walkforward', 'wf-flat');
        fs.mkdirSync(wfDir, {recursive: true});
        const config = {base: {cmeFutures: {root: 'ES', feePerSideUsd: 2.3}, startingEquity: 1000000}};
        const folds = TESTS.map(([from, to], i) => ({fold: i + 1, test_from: at8(from), test_to: at8(to), flat: true,
            selected: null, test: {run_id: null}}));
        for (const [name, value] of Object.entries({config, folds, metrics: {config_sha256: configHash(config)},
            progress: {status: 'done'}})) {
            fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
        }
        logFile = path.join(dir, 'walkforward.log');
        fs.writeFileSync(logFile, [1, 2].map(k => `[walkforward] fold ${k}/2 train c01\n` +
            `[walkforward] fold ${k}/2 no selectable candidate: flat\n`).join(''));
        expect(await costsCommand.main([wfDir, '--id', 'c2x', '--writer', 'w2', '--records-dir', dir],
            {trial: {trialsDir}, print: () => {}})).toBe(0);
        cellArgs = ['--records-dir', dir].concat(KEYS.flatMap(cell => ['--cell', cell.replace('-', ':'),
            '--walkforward', wfDir, '--costs2x', dbl(), '--log', logFile]));
    });

    afterAll(() => {
        fs.rmSync(dir, {recursive: true, force: true});
    });

    test('the score refuses with FLAT_MANIFEST_MISMATCH (exit 2 through the command) and writes nothing', () => {
        const out = path.join(dir, 'out');
        expect(() => command.main(['--id', 'fs-mixed', '--writer', 'w3', '--out', out, ...cellArgs], () => {},
            options())).toThrow(expect.objectContaining({name: 'FuturesScoreError', code: 'FLAT_MANIFEST_MISMATCH',
            message: expect.stringMatching(/^es-daily has no test run, and its 2 training trials name 2 dataset/)}));
        expect(fs.existsSync(out)).toBe(false);
    });
});

describe('flatCellDatasetHashes', () => {
    const wf = (...roles) => ({rows: roles.map((role, i) => ({trial_id: `t${i}`, walk_forward: {role}}))});
    const A = 'a'.repeat(64);
    const code = (fn) => {
        try {
            fn();
        } catch (error) {
            return error.code;
        }
        return null;
    };

    test('one hash when every training trial names it, whatever the test rows', () => {
        const m = new Map([['t0', A], ['t1', A], ['t2', 'b'.repeat(64)]]);
        expect(F.flatCellDatasetHashes(wf('train', 'train', 'test'), m, 'es-daily')).toEqual([A]);
    });

    test('two hashes: FLAT_MANIFEST_MISMATCH', () => {
        const m = new Map([['t0', A], ['t1', 'b'.repeat(64)]]);
        expect(code(() => F.flatCellDatasetHashes(wf('train', 'train'), m, 'es-daily'))).toBe('FLAT_MANIFEST_MISMATCH');
    });

    test('a training trial that records none (an amended trial), or no training trial: FLAT_MANIFEST_MISSING', () => {
        expect(code(() => F.flatCellDatasetHashes(wf('train', 'train'), new Map([['t0', A]]), 'es-daily')))
            .toBe('FLAT_MANIFEST_MISSING');
        expect(code(() => F.flatCellDatasetHashes(wf(), new Map(), 'es-daily'))).toBe('FLAT_MANIFEST_MISSING');
    });
});
