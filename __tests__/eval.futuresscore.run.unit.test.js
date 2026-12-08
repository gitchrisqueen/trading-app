/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The futures scoring on real walk-forward folders (issue #440): a one-fold walk-forward of the synthetic scenario
 * through the real engine and simulated broker, in the existing BTC walk-forward format (the futures run path, #458,
 * will write the same format), its doubled-cost re-run, and the command that reads six cells. The same folder stands
 * for each of the six cells; the pooling itself is worked out on distinct synthetic cells in
 * eval.futuresscore.unit.test.js. No network, no market data, no holdout read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {CSV_HEADER} = require('../src/backtest/barstore');
const F = require('../src/backtest/futuresscore');
const R = require('../src/backtest/riskbar-read');
const trials = require('../src/backtest/trials');
const wft = require('../src/backtest/walkforward-trials');
const {configHash, windowPurpose} = require('../src/backtest/walkforward');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const costsCommand = require('../scripts/backtest/walkforward-costs2x');
const command = require('../scripts/eval/futures-score');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {makeStore} = require('./fixtures/records-store');
const {scenario, warmupSentinel, TIMEFRAMES, INSTRUMENT} = require('./fixtures/backtest-scenario');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const COSTS = {fillRule: 'trade_through', slippageTicks: 2, makerFee: 0.0001, takerFee: 0.0003, fundingRate8h: 0};
const MINUTE = 60000;
const KEYS = F.CELLS.map(c => c.key);

describe('six cells read from a walk-forward folder and its doubled-cost re-run', () => {
    // `dir` is the private records store (issue #572): every input and output of the score is inside it
    let dir;
    let publicRepo;
    let trialsDir;
    let wfDir;
    let logFile;
    let s;
    let cellArgs;

    const iso = (ms) => new Date(ms).toISOString();

    function config(from, to) {
        return normaliseConfig(Object.assign({instrument: INSTRUMENT, data: {manifest: path.join(dir, 'manifest.json')},
            from: iso(from), to: iso(to), timeframes: TIMEFRAMES, broker: COSTS, startingEquityBTC: 1,
            contextRules: 'legacy'}, ZONE_LINE_EXITS));
    }

    const trialFor = (purpose) => ({family: 'fsd-int', purpose, writer: 'w1', trialsDir, git: GIT});
    const dbl = () => path.join(wfDir, 'costs2x', 'c2x');
    const options = (extra) => Object.assign({trialsDir, reference: null, seeds: 20}, extra);
    const specs = () => KEYS.map(cell => ({cell, walkForward: wfDir, costs2x: dbl(), log: logFile}));

    beforeAll(async () => {
        // The engine logs once per run that it refuses to repeat a finished bracket (docs/testing.md); not under test
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        dir = makeStore(fs.mkdtempSync(path.join(os.tmpdir(), 'futures-run-')));
        publicRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-run-public-'));
        trialsDir = path.join(dir, 'trials');
        s = scenario();
        const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
        const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
            .join('\n') + '\n';
        fs.writeFileSync(path.join(dir, 'scenario.csv'), csv);
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({resolution: '1', files: {
            'scenario.csv': {rows: bars.length, sha256: sha256(csv), from_ms: bars[0].time,
                to_ms: bars[bars.length - 1].time}}}) + '\n');

        // One fold: training on the first two replay minutes, testing on the rest (the trade is in the test window)
        const split = s.replayFrom + 2 * MINUTE;
        wfDir = path.join(dir, 'walkforward', 'wf-int');
        const runs = path.join(wfDir, 'runs');
        fs.mkdirSync(runs, {recursive: true});
        const purpose = (role) => windowPurpose({candidates: [{}]}, 'abcdef012345'.padEnd(64, '0'), 'wf-int', 1, 1,
            role, 'c01');
        await runFromConfig(config(s.replayFrom, split), {out: runs, runId: 'f01-train-c01',
            trial: trialFor(purpose('train'))});
        await runFromConfig(config(split, s.end), {out: runs, runId: 'f01-test-c01',
            trial: trialFor(purpose('test'))});
        // The BTC-format fixture stands in for a futures cell, so its walk-forward config states the pre-registered
        // USD equity (#467); the test runs' own configs state none, which the check allows
        const wfConfig = {base: Object.assign(config(split, s.end), {startingEquity: 1000000})};
        const folds = [{fold: 1, test_from: iso(split), test_to: iso(s.end), flat: false, selected: 'c01',
            test: {run_id: 'f01-test-c01'}}];
        for (const [name, value] of Object.entries({config: wfConfig, folds,
            metrics: {config_sha256: configHash(wfConfig)}, progress: {status: 'done'}})) {
            fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
        }
        logFile = path.join(dir, 'walkforward.log');
        fs.writeFileSync(logFile, '[walkforward] fold 1/1 train c01\n[walkforward] fold 1/1 test with c01\n');
        expect(await costsCommand.main([wfDir, '--id', 'c2x', '--writer', 'w2', '--records-dir', dir],
            {trial: {trialsDir, git: GIT}, print: () => {}})).toBe(0);
        cellArgs = ['--records-dir', dir].concat(KEYS.flatMap(cell => ['--cell', cell.replace('-', ':'),
            '--walkforward', wfDir, '--costs2x', dbl(), '--log', logFile]));
    }, 120000);

    afterAll(() => {
        console.warn.mockRestore();
        fs.rmSync(dir, {recursive: true, force: true});
        fs.rmSync(publicRepo, {recursive: true, force: true});
    });

    test('each cell is read through the checks of the single score, and the pool is not a pass', () => {
        const r = F.scoreFuturesCells(specs(), options());
        expect(r).toMatchObject({kind: 'futures_score', status: 'fail', passes: false});
        expect(r.failed).toEqual(expect.arrayContaining(['A2', 'A3', 'A7', 'B1', 'B2', 'B3']));
        expect(r.pooled.criteria.map(c => c.id)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'B1', 'B2',
            'B3', 'C1', 'C2', 'C3', 'C4']);
        expect(r.pooled.checks).toEqual([]);                      // the same checks of every run, all of them held
        expect(Object.keys(r.inputs)).toEqual(KEYS);
        expect(r.inputs['es-daily']).toMatchObject({walk_forward_id: 'wf-int', walk_forward_config12: 'abcdef012345',
            costs2x_id: 'c2x', costs2x_writer: 'w2', test_halts: [], test_trials: [expect.any(String)],
            costs2x_sha256: sha256(fs.readFileSync(path.join(dbl(), 'costs2x.json'), 'utf8')),
            log_sha256: sha256(fs.readFileSync(logFile, 'utf8'))});
        const byId = Object.fromEntries(r.pooled.criteria.map(c => [c.id, c]));
        // six cells, one trade each: the same folder six times
        expect(byId.A2).toMatchObject({value: 6, threshold: 100, pass: false});
        expect(r.pooled.trades).toBe(6);
        expect(r.cells.map(g => g.trades)).toEqual([1, 1, 1, 1, 1, 1]);
        expect(byId.A7.detail).toMatch(/the baselines use 20 random seeds/);
        expect(byId.A4).toMatchObject({pass: true});
        expect(byId.A8.pass).toBe(r.instruments.every(g => g.total_r > 0));
        expect(byId.A6.pass).toBeDefined();
        expect(byId.B1.detail).toMatch(/not computable: too_few_weeks/);
        // the fixture's purposes carry a made-up config hash, so config.json is not recognised as theirs
        expect(byId.B2.detail).toMatch(/training_fold_table_missing/);
        expect(byId.B3.detail).toMatch(/random-entry series: test_series_missing/);
        expect(byId.C1.detail).toBe('not defined: fewer than 3 daily returns');
        expect(r.instruments.map(g => g.label)).toEqual(['ES', 'NQ', 'GC']);
    }, 180000);

    test('a test run\'s own baselines.json supplies the random-entry weekly series of B3', () => {
        const manifest = readJson(path.join(wfDir, 'runs', 'f01-test-c01', 'manifest.json'));
        const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(trialsDir)));
        const group = wft.groupWalkForwards(rows).find(w => w.id === 'wf-int');
        const weeks = wft.stitchedSeries(group);
        const file = path.join(wfDir, 'runs', 'f01-test-c01', 'baselines.json');
        const read = F.benchmarkReader(wfDir);
        const row = group.rows.find(x => x.run_id === 'f01-test-c01');
        expect(read(row)).toBeNull();                                             // no file yet
        const baselines = {run_id: 'f01-test-c01', ledger_sha256: manifest.ledger_sha256,
            random_entry: {weekly_mean_r: {week_start: weeks.week_start, values: weeks.values.map(() => 0.01)}}};
        fs.writeFileSync(file, JSON.stringify(baselines));
        try {
            expect(read(row)).toEqual(baselines.random_entry.weekly_mean_r);
            expect(F.scoreFuturesCells(specs(), options()).pooled.criteria.find(c => c.id === 'B3').detail)
                .toMatch(/too_few_weeks/);                            // the series is read; one window is too short
            fs.writeFileSync(file, JSON.stringify(Object.assign({}, baselines, {ledger_sha256: 'x'})));
            expect(read(row)).toBeNull();                              // made from another run
            fs.writeFileSync(file, JSON.stringify(Object.assign({}, baselines, {random_entry: {}})));
            expect(read(row)).toBeNull();
            fs.writeFileSync(file, 'not json');
            expect(read(row)).toBeNull();
        } finally {
            fs.rmSync(file, {force: true});
        }
        expect(read(Object.assign({}, row, {run_id: '../x'}))).toBeNull();
    }, 180000);

    test('a cell that does not start with USD 1,000,000 stops the scoring (#467)', () => {
        // The folder is bound to its config by hash, in the ledger and in the doubled-cost file, so the config read
        // is changed here, after those checks, to see that readCell refuses it
        const real = R.readWalkForward;
        const withEquity = (startingEquity) => jest.spyOn(R, 'readWalkForward').mockImplementation((...args) => {
            const source = real(...args);
            const base = Object.assign({}, source.config.base, {startingEquity});
            if (startingEquity === undefined) delete base.startingEquity;
            return Object.assign({}, source, {config: Object.assign({}, source.config, {base})});
        });
        try {
            withEquity(500000);
            expect(() => F.scoreFuturesCells(specs(), options()))
                .toThrow(/es-daily starts with a walk-forward startingEquity of 500000, not USD 1000000/);
            R.readWalkForward.mockRestore();
            withEquity(undefined);
            expect(() => F.scoreFuturesCells(specs(), options())).toThrow(/startingEquity of null, not USD 1000000/);
        } finally {
            R.readWalkForward.mockRestore();
        }
        expect(() => F.scoreFuturesCells(specs(), options())).not.toThrow();
    }, 180000);

    test('a test run that states another starting equity is refused; one that states none is not (#467)', () => {
        const cell = {key: 'nq-hourly'};
        const base = {base: {startingEquity: 1000000}};
        expect(() => F.checkStartingEquity(cell, base, [{fold: 1, starting_equity: 1000000}, {fold: 2}])).not.toThrow();
        expect(() => F.checkStartingEquity(cell, base, [{fold: 1, starting_equity: 1000000},
            {fold: 7, starting_equity: 2000000}]))
            .toThrow(/nq-hourly starts with a test run \(fold 7\) startingEquity of 2000000/);
        expect(() => F.checkStartingEquity(cell, {}, [])).toThrow(expect.objectContaining({code: 'EQUITY'}));
    });

    test('a cell whose log, doubled-cost output or walk-forward cannot be read stops the scoring', () => {
        const bad = specs();
        bad[0] = Object.assign({}, bad[0], {log: path.join(dir, 'nope.log')});
        expect(() => F.scoreFuturesCells(bad, options())).toThrow(/The log of es-daily .* cannot be read/);
        const noCosts = specs();
        noCosts[1] = Object.assign({}, noCosts[1], {costs2x: path.join(dir, 'no-costs')});
        expect(() => F.scoreFuturesCells(noCosts, options())).toThrow(/does not exist/);
        expect(() => F.scoreFuturesCells(specs(), options({trialsDir: path.join(dir, 'empty-ledger')})))
            .toThrow(/is not in the ledger/);
    });

    describe('the command', () => {
        const run = (argv, overrides) => {
            const lines = [];
            const code = command.main(argv, (m) => lines.push(m), overrides);
            return {code, lines};
        };

        test('reads six cells, prints every figure, says what decides, writes futures-score.json', () => {
            const out = path.join(dir, 'out');
            const {code, lines} = run(['--id', 'fs1', '--writer', 'w3', '--out', out, ...cellArgs], options());
            expect(code).toBe(1);                                           // verified, but A2 and others fail
            expect(lines[0]).toMatch(/^\[futures-score\] POOLED OUT-OF-SAMPLE RESULT \(decides, with A8\): FAIL; fai/);
            expect(lines.some(l => /FAIL A2 min_trades: value 6\.000, needs >= 100\.000/.test(l))).toBe(true);
            expect(lines.filter(l => /\] CELL /.test(l))).toHaveLength(6);
            expect(lines[lines.length - 1])
                .toBe(`[futures-score] Wrote futures-score.json in ${path.join(out, 'fs1')} (the records store: ` +
                    'commit it there)');
            const written = readJson(path.join(out, 'fs1', 'futures-score.json'));
            expect(written).toMatchObject({id: 'fs1', writer: 'w3', kind: 'futures_score', status: 'fail',
                days_per_year: 252, version: 1});
            expect(written.pooled.statistics.random_entry.random_entry.seeds_count).toBe(20);
            expect(() => run(['--id', 'fs1', '--writer', 'w3', '--out', out, ...cellArgs], options()))
                .toThrow(/already exists; pick another --id/);
        }, 180000);

        test('the file also holds the verdicts and the provenance the holdout gate reads (#525)', () => {
            const holdout = require('../src/backtest/futuresholdout');
            const {freezeBlock, PROSE} = require('./fixtures/futures-holdout-setup');
            const repo = path.join(publicRepo, 'repo-525');
            const configs = {};
            fs.mkdirSync(path.join(repo, F.CONFIG_DIR), {recursive: true});
            for (const key of KEYS) {
                const text = `{"family": "fsd-${key}"}\n`;
                fs.writeFileSync(path.join(repo, F.CONFIG_DIR, `fsd-${key}.walkforward.json`), text);
                configs[key] = sha256(text);
            }
            const data = sha256(fs.readFileSync(path.join(dir, 'manifest.json')));
            const docPath = path.join(repo, 'prereg.md');
            fs.writeFileSync(docPath, PROSE + freezeBlock({configs, manifest: data}));
            const git = (args) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : '');
            const out = path.join(dir, 'out-record');
            const {code, lines} = run(['--id', 'fs-rec', '--writer', 'w3', '--out', out, ...cellArgs],
                options({repoRoot: repo, docPath, git}));
            expect(code).toBe(1);
            const written = readJson(path.join(out, 'fs-rec', 'futures-score.json'));
            expect(written.inputs['es-daily']).toMatchObject({dataset_manifest_sha256: [data],
                walk_forward_config_sha256: configHash(readJson(path.join(wfDir, 'config.json')))});
            const a8 = written.a8.every(x => x.pass) ? 'pass' : 'fail';
            expect(written.verdicts).toEqual({pooled: 'fail', a8, decides: 'fail'});
            // The fixture's walk-forward config is not one of these six files, so none is bound to it
            expect(written.provenance).toEqual({commit: 'c'.repeat(40), tree_clean: true, dirty_count: 0,
                frozen_commit: 'f'.repeat(40), freeze_error: null, node_version: process.version,
                dataset_manifest_sha256: data,
                dataset_manifest_note: null, config_sha256: configs,
                config_matches_walk_forward: Object.fromEntries(KEYS.map(k => [k, false])),
                // the fixture's trials ran at commit a...a on a clean tree: 2 walk-forward and 1 doubled-cost, x 6
                trial_code: [{commit: 'a'.repeat(40), dirty: false, trials: 18}],
                ledger_sha256: F.ledgerFingerprint(trials.loadLedgers(trialsDir)), ledger_n: written.ledger.n,
                // the inputs relative to the records store (#529, #572)
                cells: KEYS.map(cell => ({cell, walk_forward: 'walkforward/wf-int',
                    costs2x: 'walkforward/wf-int/costs2x/c2x', log: 'walkforward.log', config12: null}))});
            expect(written.ledger.sha256).toBe(written.provenance.ledger_sha256);
            expect(written.inputs['es-daily'].trial_code).toEqual([{commit: 'a'.repeat(40), dirty: false, trials: 3}]);
            expect(lines[lines.length - 2]).toBe(`[futures-score] For the holdout gate: pooled fail, A8 ${a8}; ` +
                `commit ${'c'.repeat(40)} (clean tree), frozen commit ${'f'.repeat(40)}, dataset manifest ${data}, ` +
                '0 of 6 configs match their walk-forward');
            // The holdout command's gate reads this file and refuses it: the pooled result failed
            const freeze = holdout.parseHoldoutFreeze(fs.readFileSync(docPath, 'utf8'));
            expect(() => holdout.checkScore({file: path.join(out, 'fs-rec', 'futures-score.json'), repoRoot: repo,
                recordsRoot: dir, freeze, head: 'c'.repeat(40), git: () => ''}))
                .toThrow(expect.objectContaining({code: 'SCORE_FAILED'}));

            // Without a freeze block and with a dirty tree, the file says so and the line too
            const dirty = (args) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : ' M src/app.js\n');
            const other = run(['--id', 'fs-rec2', '--writer', 'w3', '--out', out, ...cellArgs],
                options({repoRoot: repo, docPath: path.join(repo, 'none.md'), git: dirty}));
            expect(readJson(path.join(out, 'fs-rec2', 'futures-score.json')).provenance).toMatchObject({
                tree_clean: false, dirty_count: 1, frozen_commit: null});
            expect(other.lines[other.lines.length - 2]).toMatch(/NOT a clean tree\), frozen commit none \(/);
        }, 180000);

        test('the holdout gate scores the recorded inputs again: the record as written passes, a hand edit is ' +
            'refused (#529)', () => {
            const holdout = require('../src/backtest/futuresholdout');
            const {FUTURES_BOUNDARY_MS} = require('../src/backtest/futuresguard');
            const {loadHistory} = require('../src/backtest/historicalconnector');
            const {freezeBlock, PROSE} = require('./fixtures/futures-holdout-setup');
            // The walk-forward folder and its log are inside the records store; the configs are the public repo's
            const repo = path.join(publicRepo, 'repo-529');
            const configs = {};
            fs.mkdirSync(path.join(repo, F.CONFIG_DIR), {recursive: true});
            for (const key of KEYS) {
                const text = `{"family": "fsd-${key}"}\n`;
                fs.writeFileSync(path.join(repo, F.CONFIG_DIR, `fsd-${key}.walkforward.json`), text);
                configs[key] = sha256(text);
            }
            const docPath = path.join(repo, 'prereg-529.md');
            const docText = PROSE + freezeBlock({configs, manifest: sha256(fs.readFileSync(path.join(dir,
                'manifest.json')))});
            fs.writeFileSync(docPath, docText);
            const git = (args) => (args[0] === 'rev-parse' ? `${'c'.repeat(40)}\n` : '');
            expect(run(['--id', 'fs-529', '--writer', 'w3', '--out', path.join(dir, 'reports'), ...cellArgs],
                options({repoRoot: repo, docPath, git})).code).toBe(1);
            const written = fs.readFileSync(path.join(dir, 'reports', 'fs-529', 'futures-score.json'), 'utf8');
            expect(JSON.parse(written).provenance.cells[0]).toEqual({cell: 'es-daily',
                walk_forward: 'walkforward/wf-int', costs2x: 'walkforward/wf-int/costs2x/c2x', log: 'walkforward.log',
                config12: null});

            const loads = [];
            let n = 0;
            const gate = (text) => {
                const file = `reports/edited-${++n}.json`;
                fs.writeFileSync(path.join(dir, file), text);
                return holdout.recomputeScore({score: {file, sha256: sha256(text)}, repoRoot: repo, recordsRoot: dir,
                    docText, git,
                    trialsDir, rescore: F.scoreWithRecord, scoreOptions: {reference: null, seeds: 20,
                        loadHistory: (o) => {
                            loads.push(o);
                            return loadHistory(o);
                        }}});
            };
            const edited = (change) => {
                const r = JSON.parse(written);
                change(r);
                return JSON.stringify(r, null, 2) + '\n';
            };
            const why = (text) => {
                try {
                    gate(text);
                } catch (error) {
                    return `${error.code} ${error.message}`;
                }
                return 'passed';
            };

            // As written, and as written with its keys in another order: the same figures
            expect(gate(written)).toEqual({fields: 18});
            const reordered = (x) => (Array.isArray(x) ? x.map(reordered) : x !== null && typeof x === 'object' ?
                Object.fromEntries(Object.keys(x).reverse().map(k => [k, reordered(x[k])])) : x);
            expect(gate(JSON.stringify(reordered(JSON.parse(written))))).toEqual({fields: 18});
            // Every bar it read was a research bar of the test windows: none at or after the futures boundary
            expect(loads.length).toBeGreaterThan(0);
            expect(loads.every(o => o.to <= FUTURES_BOUNDARY_MS && (o.holdout === undefined ||
                (o.holdout.purpose === 'research' && o.holdout.approvalId === undefined)))).toBe(true);

            // Hand edits: a verdict, A8, trial_code, a pooled figure, the whole record turned into a pass
            const a8 = JSON.parse(written).verdicts.a8;
            expect(why(edited(r => {
                r.verdicts.pooled = 'pass';
            }))).toMatch(/^SCORE_RECOMPUTE_MISMATCH .*differs: verdicts \(committed \{"a8":"\w+","decides":"fail",/);
            expect(why(edited(r => {
                r.verdicts.a8 = a8 === 'pass' ? 'fail' : 'pass';
            }))).toMatch(/^SCORE_RECOMPUTE_MISMATCH .*differs: verdicts \(/);
            expect(why(edited(r => {
                r.a8[0].pass = !r.a8[0].pass;
            }))).toMatch(/^SCORE_RECOMPUTE_MISMATCH .*differs: a8 \(committed \[\{"detail":"\d+ trades","instrument"/);
            expect(why(edited(r => {
                r.provenance.trial_code[0].trials = 17;
            }))).toMatch(new RegExp('^SCORE_RECOMPUTE_MISMATCH .*differs: provenance\\.trial_code \\(committed ' +
                '\\[\\{"commit":"a{40}","dirty":false,"trials":17\\}\\], recomputed \\[\\{"commit":"a{40}",' +
                '"dirty":false,"trials":18\\}\\]\\)$'));
            expect(why(edited(r => {
                r.pooled.criteria.find(c => c.id === 'A2').value = 600;
            }))).toMatch(/differs: pooled\.criteria \(/);
            expect(why(edited(r => {
                r.inputs['gc-hourly'].log_sha256 = 'e'.repeat(64);
            }))).toMatch(/differs: inputs \(/);
            expect(why(edited(r => Object.assign(r, {status: 'pass', passes: true, failed: [],
                verdicts: {pooled: 'pass', a8: 'pass', decides: 'pass'}, pooled: Object.assign(r.pooled,
                    {failed: []})})))).toMatch(/differs: status .*; passes .*; failed .*; verdicts .*; pooled\.failed/);
            // What the gate does not compare: the run's own id and writer
            expect(why(edited(r => {
                r.writer = 'someone else';
            }))).toBe('passed');

            // Inputs that cannot be scored again
            expect(why(edited(r => {
                r.provenance.cells[2].log = 'nope.log';
            }))).toMatch(/^SCORE_RECOMPUTE_FAILED The recorded inputs cannot be scored again \(FuturesScoreError: The/);
            expect(why(edited(r => {
                delete r.provenance.cells;
            }))).toMatch(/^SCORE_INVALID .*provenance\.cells, issue #529/);
        }, 180000);

        test('exit 0 when the pooled result and A8 pass, exit 2 for an input error', () => {
            const scored = jest.spyOn(F, 'scoreWithRecord');
            const block = {trades: 0, total_r: 0, expectancy_r: 0, criteria: [], checks: []};
            const record = {verdicts: {}, provenance: {config_matches_walk_forward: {}}};
            try {
                scored.mockReturnValueOnce(Object.assign({status: 'pass', passes: true, failed: [], pooled: block,
                    instruments: [], cells: []}, record));
                expect(run(['--id', 'fs-pass', '--writer', 'w', '--records-dir', dir, '--out', path.join(dir, 'o2')],
                    {}).code).toBe(0);
                scored.mockReturnValueOnce(Object.assign({status: 'input_error', passes: false, failed: [],
                    pooled: block, instruments: [], cells: []}, record));
                const bad = run(['--id', 'fs-bad', '--writer', 'w', '--records-dir', dir, '--out',
                    path.join(dir, 'o2')], {});
                expect(bad.code).toBe(2);
                expect(bad.lines[0]).toBe('[futures-score] POOLED OUT-OF-SAMPLE RESULT (decides, with A8): ' +
                    'INPUT ERROR');
            } finally {
                scored.mockRestore();
            }
        });

        test('refuses what it cannot read: a missing option, a stray option, a bad name, a bad hash', () => {
            expect(run(['--help'], {}).lines[0]).toMatch(/^Usage: node scripts\/eval\/futures-score.js /);
            expect(() => run(['--writer', 'w'], {})).toThrow(/Usage/);
            expect(() => run(['--id', 'x'], {})).toThrow(/Usage/);
            expect(() => run(['--id', '.x', '--writer', 'w'], {})).toThrow(/--id may hold only/);
            expect(() => run(['--id', 'x', '--writer', 'w', '--seeds', '5'], {})).toThrow(/Unknown argument --seeds/);
            expect(() => run(['--id', 'x', '--writer', 'w', '--log', 'l'], {})).toThrow(/follow a --cell/);
            expect(() => run(['--id', 'x', '--writer', 'w', '--cell'], {})).toThrow(/--cell needs a value/);
            expect(() => run(['--id', 'x', '--writer', 'w', '--cell', 'es:daily', '--log', 'l'], {}))
                .toThrow(/Cell es-daily needs --walkforward, --costs2x and --log/);
            expect(() => run(['--id', 'x', '--writer', 'w', '--cell', 'es:daily', '--walkforward', 'w',
                '--costs2x', 'c', '--log', 'l', '--config', 'zz'], {})).toThrow(/--config takes the first 12 hex/);
            expect(() => run(['--id', 'x', '--writer', 'w', '--records-dir', dir, '--out', path.join(dir, 'o3'),
                '--cell', 'es:daily', '--walkforward', path.join(dir, 'w'), '--costs2x', path.join(dir, 'c'), '--log',
                path.join(dir, 'l'), '--config', 'abcdef012345'], {})).toThrow(/exactly six cells/);
            expect(command.parseArgs(['--cell', 'NQ:Hourly', '--walkforward', 'w']).cells).toEqual([
                {cell: 'nq-hourly', walkForward: 'w'}]);
        });
    });
});
