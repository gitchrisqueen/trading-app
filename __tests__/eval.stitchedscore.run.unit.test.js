/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The doubled-cost command, the stitched score and the walk-forward card on real runs (issue #173): a one-fold
 * walk-forward made of the synthetic scenario through the real engine and simulated broker (its training window and
 * its test window), each window a trial in a temporary ledger. The doubled-cost command re-runs the test window at
 * doubled fees and slippage, the scoring command reads both, the card writer binds them, and the leaderboard verifies
 * the card. No network, no market data, no holdout read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {CSV_HEADER} = require('../src/backtest/barstore');
const costs2x = require('../src/backtest/costs2x');
const lb = require('../src/backtest/leaderboard');
const sc = require('../src/backtest/scorecard');
const st = require('../src/backtest/stitchedscore');
const trials = require('../src/backtest/trials');
const R = require('../src/backtest/riskbar-read');
const {loadHistory} = require('../src/backtest/historicalconnector');
const {configHash, windowPurpose} = require('../src/backtest/walkforward');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const costsCommand = require('../scripts/backtest/walkforward-costs2x');
const scoreCommand = require('../scripts/eval/stitched-score');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {scenario, warmupSentinel, TIMEFRAMES, INSTRUMENT} = require('./fixtures/backtest-scenario');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const COSTS = {fillRule: 'trade_through', slippageTicks: 2, makerFee: 0.0001, takerFee: 0.0003, fundingRate8h: 0};
const MINUTE = 60000;
const LOG = '[walkforward] fold 1/1 train c01\n[walkforward] fold 1/1 test with c01\n';

describe('a walk-forward through the doubled-cost command, the stitched score and the card', () => {
    let dir;
    let trialsDir;
    let wfDir;
    let scoreOut;
    let logFile;
    let s;
    let trialInfo;

    const iso = (ms) => new Date(ms).toISOString();

    function config(from, to) {
        return normaliseConfig(Object.assign({instrument: INSTRUMENT, data: {manifest: path.join(dir, 'manifest.json')},
            from: iso(from), to: iso(to), timeframes: TIMEFRAMES, broker: COSTS, startingEquityBTC: 1,
            contextRules: 'legacy'}, ZONE_LINE_EXITS));
    }

    const trialFor = (purpose) => ({family: 'wf-int', purpose, writer: 'w1', trialsDir, git: GIT});

    beforeAll(async () => {
        // The engine logs once per run that it refuses to repeat a finished bracket (docs/testing.md); not under test
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitched-run-'));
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
        const purpose = (role) => windowPurpose({candidates: [{}]}, 'abcdef012345'.padEnd(64, '0'), 'wf-int',
            1, 1, role,
            'c01');
        await runFromConfig(config(s.replayFrom, split), {out: runs, runId: 'f01-train-c01',
            trial: trialFor(purpose('train'))});
        await runFromConfig(config(split, s.end), {out: runs, runId: 'f01-test-c01',
            trial: trialFor(purpose('test'))});
        trialInfo = {trialsDir, git: GIT};
        const wfConfig = {base: config(split, s.end)};
        const folds = [{fold: 1, test_from: iso(split), test_to: iso(s.end), flat: false, selected: 'c01',
            test: {run_id: 'f01-test-c01'}}];
        for (const [name, value] of Object.entries({config: wfConfig, folds,
            metrics: {config_sha256: configHash(wfConfig)}, progress: {status: 'done'}})) {
            fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
        }
        scoreOut = path.join(dir, 'score-out');
        logFile = path.join(dir, 'walkforward.log');
        fs.writeFileSync(logFile, '[walkforward] fold 1/1 train c01\n[walkforward] fold 1/1 test with c01\n');
    }, 120000);

    afterAll(() => {
        console.warn.mockRestore();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    const dbl = () => path.join(wfDir, 'costs2x', 'c2x');
    const scoreDir = () => path.join(scoreOut, 's1');

    test('the doubled-cost command re-runs the selected parameter set on the test window at doubled costs',
        async () => {
        const out = [];
        expect(await costsCommand.main([wfDir, '--id', 'c2x', '--writer', 'w2'],
            {trial: trialInfo, print: (m) => out.push(m)})).toBe(0);
        expect(out[0]).toMatch(/^Doubled-cost re-run of walk-forward wf-int \(config abcdef012345\): 1 of 1 folds /);
        expect(out[0]).toMatch(/1 of 1 folds traded, 0 flat$/);
        expect(out[1]).toBe('Fees and slippage doubled: maker 0.0002, taker 0.0006, 4 ticks. Funding is not doubled.');
        const file = costs2x.parseFile(fs.readFileSync(path.join(dbl(), 'costs2x.json'), 'utf8'));
        expect(file).toMatchObject({id: 'c2x', writer: 'w2', kind: 'walkforward-costs2x', status: 'done'});
        expect(file.folds[0]).toMatchObject({fold: 1, flat: false, selected: 'c01', source_run_id: 'f01-test-c01',
            run_id: 'f01-test-c01-costs2x'});
        // the doubled run is the test run with its costs doubled and nothing else changed
        const base = readJson(path.join(wfDir, 'runs', 'f01-test-c01', 'manifest.json'));
        const twice = readJson(path.join(dbl(), 'runs', 'f01-test-c01-costs2x', 'manifest.json'));
        expect(twice.config.broker).toMatchObject({slippageTicks: 4, makerFee: 0.0002, takerFee: 0.0006,
            fundingRate8h: 0});
        expect(costs2x.doubledCostsCheck(base.config, twice.config)).toMatchObject({ok: true});
        expect(file.folds[0].ledger_sha256).toBe(twice.ledger_sha256);
        expect(file.folds[0].trial_id).toBe(twice.trial.trial_id);
        const source = R.readWalkForward(wfDir, {loadHistory});
        expect(R.readWalkForwardCosts2x(source, undefined, {loadHistory})).toMatchObject({
            id: 'c2x', missing: null, file: path.join(dbl(), 'costs2x.json'),
            btc: {segments: [{fold: 1, run_id: 'f01-test-c01-costs2x'}]},
        });
        // a ledger trial of its own family, with a purpose that names the walk-forward, fold and candidate
        const view = trials.loadLedgers(trialsDir);
        const row = trials.summaryTable(trials.buildTrials(view)).find(r => r.trial_id === twice.trial.trial_id);
        expect(row).toMatchObject({family: 'wf-int-costs2x', status: 'finished', run_id: 'f01-test-c01-costs2x'});
        expect(costs2x.parseCosts2xPurpose(row.purpose)).toEqual({id: 'wf-int', config12: 'abcdef012345', fold: 1,
            folds: 1, candidate: 'c01'});
    }, 120000);

    test('the scoring command reads both, writes the verdict and the stitched baselines, and says A1 to A7', () => {
        const out = [];
        const code = scoreCommand.main([wfDir, '--costs2x', dbl(), '--log', logFile, '--id', 's1', '--writer', 'w3',
            '--out', scoreOut], (m) => out.push(m), {trialsDir, reference: null});
        expect(code).toBe(1);                                        // one trade: the floors of A2 and A3 fail
        const result = readJson(path.join(scoreDir(), 'score.json'));
        expect(result.kind).toBe('walk_forward_stitched');
        expect(result.criteria.map(c => c.id)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']);
        expect(result.criteria.map(c => c.name)).toEqual(['profit_score', 'min_trades', 'min_weekly_blocks',
            'max_drawdown', 'year_concentration', 'costs_doubled', 'random_entry_baseline']);
        expect(result.criteria.find(c => c.id === 'A2')).toMatchObject({pass: false, value: 1, threshold: 100});
        expect(result.costs_doubled).toMatchObject({multiplier: 2, n: 1});    // the doubled-cost trades were scored
        const failedChecks = result.checks.filter(c => !c.ok).map(c => `${c.name}: ${c.detail}`);
        expect(failedChecks).toEqual([]);
        for (const name of lb.WF_REQUIRED_WRITER_CHECKS) {
            expect(result.checks.find(c => c.name === name)).toMatchObject({ok: true});
        }
        expect(result.inputs).toMatchObject({id: 's1', writer: 'w3', walk_forward_id: 'wf-int',
            walk_forward_config12: 'abcdef012345', costs2x_id: 'c2x', costs2x_writer: 'w2', test_halts: []});
        const baselinesText = fs.readFileSync(path.join(scoreDir(), 'stitched-baselines.json'), 'utf8');
        expect(result.inputs.baselines_sha256).toBe(sha256(baselinesText));
        expect(result.inputs.costs2x_sha256).toBe(sha256(fs.readFileSync(path.join(dbl(), 'costs2x.json'), 'utf8')));
        expect(result.inputs.log_sha256).toBe(sha256(fs.readFileSync(logFile, 'utf8')));
        const b = JSON.parse(baselinesText);
        expect(b).toMatchObject({kind: 'stitched_random_entry', writer: 'w3', seeds_count: 1000, master_seed: 1,
            strategy: {trades: 1}, folds: [{fold: 1, run_id: 'f01-test-c01', trades: 1}]});
        expect(b.random_entry).toMatchObject({entry_fill: 'market', seeds_count: 1000, master_seed: 1});
        expect(b.entry_cost_bound).toMatchObject({entry_fill: 'maker_open', seeds_count: 1000, master_seed: 1});
        expect(b.random_entry.expectancy_r.distribution.n).toBeGreaterThan(0);
        expect(out.some(line => /FAIL A2 min_trades: value 1\.000, needs >= 100\.000/.test(line))).toBe(true);
        expect(out[out.length - 1]).toMatch(/^\[stitched-score\] Wrote score.json and stitched-baselines.json in /);
    }, 120000);

    test('another seed count is computed as asked and fails A7 as too few seeds', () => {
        const r = st.scoreWalkForwardFolders(wfDir, dbl(), {logText: fs.readFileSync(logFile, 'utf8'), id: 's5',
            writer: 'w3', trialsDir, reference: null, seeds: 5});
        expect(r.baselines.seeds_count).toBe(5);
        expect(r.score.criteria.find(c => c.id === 'A7')).toMatchObject({pass: false});
        expect(r.score.criteria.find(c => c.id === 'A7').detail).toMatch(/the baselines use 5 random seeds/);
    }, 120000);

    test('the scoring is deterministic: another id gives the same figures', () => {
        const again = st.scoreWalkForwardFolders(wfDir, dbl(), {logText: fs.readFileSync(logFile, 'utf8'),
            id: 's2', writer: 'w3', trialsDir, reference: null});
        const first = readJson(path.join(scoreDir(), 'score.json'));
        expect(again.score.floors).toEqual(first.floors);
        expect(again.score.score).toEqual(first.score);
        expect(again.baselines.random_entry).toEqual(readJson(path.join(scoreDir(), 'stitched-baselines.json'))
            .random_entry);
    }, 120000);

    test('the card binds the doubled-cost trades and the baselines, and the leaderboard verifies it', () => {
        const card = sc.readWalkForwardCard(wfDir, {trialsDir, scoreDir: scoreDir(), costs2xDir: dbl()});
        expect(card.costs2x.folds.map(f => [f.fold, f.run_id, f.trades.length])).toEqual([
            [1, 'f01-test-c01-costs2x', 1]]);
        expect(card.baselines).toMatchObject({seeds_count: 1000, master_seed: 1, strategy_trades: 1,
            folds: [{fold: 1, run_id: 'f01-test-c01', trades: 1}]});
        const text = JSON.stringify(lb.sortKeys(card), null, 2) + '\n';
        const board = lb.buildLeaderboard({view: trials.loadLedgers(trialsDir), cards: [{file: sc.cardFileName(card),
            text}], holdoutStartMs: Date.parse('2025-12-01T00:00:00.000Z'), holdoutStart: '2025-12-01T00:00:00.000Z'});
        expect(board.refused_cards).toEqual([]);
        const entry = board.entries.find(e => e.kind === 'walk_forward');
        expect(entry.card.status).toBe('verified');
        expect(entry.score.checks_failed).toEqual([]);
        const floor = (name) => entry.score.floors.find(f => f.name === name);
        expect(floor('costs_doubled')).toMatchObject({pass: false, value: null});   // one trade: no score to compare
        expect(floor('random_entry_baseline')).toHaveProperty('threshold_entry_cost_bound');
        expect(floor('min_trades')).toMatchObject({pass: false, value: 1});
        expect(entry.promotion.promoted).toBe(false);
    }, 120000);

    test('a card whose baselines were made from other trades is refused: the binding is to the ledger', () => {
        const card = JSON.parse(JSON.stringify(sc.readWalkForwardCard(wfDir, {trialsDir, scoreDir: scoreDir(),
            costs2xDir: dbl()})));
        card.baselines.folds[0].ledger_sha256 = 'f'.repeat(64);
        card.card_sha256 = lb.cardHash(card);
        const board = lb.buildLeaderboard({view: trials.loadLedgers(trialsDir), cards: [{file: sc.cardFileName(card),
            text: JSON.stringify(lb.sortKeys(card))}], holdoutStartMs: Date.parse('2025-12-01'), holdoutStart: 'x'});
        expect(board.refused_cards[0].reason).toMatch(/baselines fold 1 was not made from its test trial/);
    }, 120000);

    test('a halt in a test window fails A4; a stuck-handler halt stops it; an existing output is refused',
        () => {
        const halted = fs.readFileSync(logFile, 'utf8') +
            '[TradingLogic.js] RISK LIMIT | drawdown | measured: 16% | threshold: 15% | action: halt (x)\n';
        const r = st.scoreWalkForwardFolders(wfDir, dbl(), {logText: halted, id: 's3', writer: 'w3', trialsDir,
            reference: null});
        expect(r.score.criteria.find(c => c.id === 'A4')).toMatchObject({pass: false});
        expect(r.score.criteria.find(c => c.id === 'A4').detail).toBe('halted by drawdown (fold 1)');
        expect(r.score.inputs.test_halts).toEqual([{fold: 1, limit: 'drawdown'}]);
        const stuck = halted.replace('drawdown', 'stuck-handler');
        expect(() => st.scoreWalkForwardFolders(wfDir, dbl(), {logText: stuck, id: 's4', writer: 'w3', trialsDir,
            reference: null})).toThrow(/infrastructure stop/);
        expect(() => scoreCommand.main([wfDir, '--costs2x', dbl(), '--log', logFile, '--id', 's1', '--writer', 'w3',
            '--out', scoreOut], () => {}, {trialsDir, reference: null})).toThrow(/already exists/);
    }, 120000);

    test.each([
        ['a running result', (f) => { f.status = 'running'; }, /status running, not done/],
        ['a wrong folds hash', (f) => { f.walkforward.folds_sha256 = '0'.repeat(64); }, /bound to another/],
        ['doubled funding', (f) => { f.costs.funding_doubled = true; }, /funding_doubled must be false/],
        ['a wrong ledger hash', (f) => { f.folds[0].ledger_sha256 = '0'.repeat(64); }, /ledger hash or trial id/],
    ])('the risk reader and score card both refuse %s', (label, change, message) => {
        const copy = fs.mkdtempSync(path.join(dir, 'bad-card-'));
        fs.symlinkSync(path.join(dbl(), 'runs'), path.join(copy, 'runs'));
        const costsFile = path.join(copy, 'costs2x.json');
        const costs = readJson(path.join(dbl(), 'costs2x.json'));
        change(costs);
        const text = JSON.stringify(costs);
        fs.writeFileSync(costsFile, text);
        const doc = readJson(path.join(scoreDir(), 'score.json'));
        doc.inputs.costs2x_sha256 = sha256(text);
        fs.writeFileSync(path.join(copy, 'score.json'), JSON.stringify(doc));
        fs.copyFileSync(path.join(scoreDir(), 'stitched-baselines.json'), path.join(copy, 'stitched-baselines.json'));

        const source = R.readWalkForward(wfDir, {loadHistory});
        expect(R.readWalkForwardCosts2x(source, costsFile, {loadHistory}).missing).toMatch(message);
        const cardMessage = label === 'a running result' ? /status must be done/ : message;
        expect(() => sc.readWalkForwardCard(wfDir, {trialsDir, scoreDir: copy, costs2xDir: costsFile, loadHistory}))
            .toThrow(cardMessage);
    });

    test.each([
        ['an extra fold', (f) => { f.folds.push({...f.folds[0], fold: 2}); }, /does not list the walk-forward/],
        ['another config hash', (f) => { f.walkforward.config_sha256 = '0'.repeat(64); }, /bound to another/],
        ['another folds hash', (f) => { f.walkforward.folds_sha256 = '0'.repeat(64); }, /bound to another/],
        ['another walk-forward id', (f) => { f.walkforward.id = 'wf-other'; }, /bound to another walk-forward/],
        ['a flat fold where the ledger has a test run', (f) => {
            f.folds[0] = costs2x.foldEntry({fold: 1, testFrom: f.folds[0].test_from, testTo: f.folds[0].test_to,
                selected: null, sourceRunId: null, doubled: null});
        }, /does not match the walk-forward's window or flat fold/],
        ['another window', (f) => { f.folds[0].test_to = '2020-01-01T00:00:00.000Z'; },
            /does not match the walk-forward's window/],
        ['another test run', (f) => { f.folds[0].source_run_id = 'f01-test-c09'; }, /names another test run/],
        ['another candidate', (f) => { f.folds[0].selected = 'c09'; }, /names another test run or candidate/],
        ['a doubled-cost trial that is not in the ledger', (f) => {
            f.folds[0].trial_id = 'tr_' + '0'.repeat(16);
        },
            /is not one finished trial of family wf-int-costs2x/],
        ['another ledger hash', (f) => { f.folds[0].ledger_sha256 = '0'.repeat(64); },
            /is not one finished trial of family wf-int-costs2x/],
        ['the test trial as the doubled one', (f) => {
            const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(trialsDir)));
            const t = rows.find(r => r.run_id === 'f01-test-c01');
            f.folds[0].trial_id = t.trial_id;
            f.folds[0].run_id = t.run_id;
            f.folds[0].ledger_sha256 = t.ledger_sha256;
        }, /is not one finished trial of family wf-int-costs2x/],
    ])('the scoring refuses a doubled-cost file with %s, and writes nothing', (label, change, message) => {
        const copy = path.join(dir, `bad-${label.replace(/\W+/g, '-')}`);
        fs.mkdirSync(copy);
        fs.symlinkSync(path.join(dbl(), 'runs'), path.join(copy, 'runs'));
        const file = readJson(path.join(dbl(), 'costs2x.json'));
        change(file);
        fs.writeFileSync(path.join(copy, 'costs2x.json'), JSON.stringify(file));
        expect(() => st.scoreWalkForwardFolders(wfDir, copy, {logText: LOG, id: 'x', writer: 'w', trialsDir,
            reference: null})).toThrow(message);
    });

    test.each([
        ['an empty log', '', /no train or test line for fold 1/],
        ['a log of a --quiet run (no walk-forward lines)', '[TradingLogic.js] other\n', /no train or test line/],
        ['a log with no test line for a fold that traded', '[walkforward] fold 1/1 train c01\n',
            /no test line for fold 1/],
        ['a log of a walk-forward with another fold count', '[walkforward] fold 1/22 train c01\n',
            /names 22 folds; walk-forward wf-int has 1/],
    ])('the scoring refuses %s: it cannot show every halt, so A4 would pass on nothing', (label, logText, message) => {
        expect(() => st.scoreWalkForwardFolders(wfDir, dbl(), {logText, id: 'x', writer: 'w', trialsDir,
            reference: null})).toThrow(message);
    });

    test('a log must have the flat line for a flat fold', () => {
        const wf = {id: 'w', folds: 2};
        const windows = [{fold: 1, trial: {}}, {fold: 2, trial: null}];
        const ok = '[walkforward] fold 1/2 train c01\n[walkforward] fold 1/2 test with c01\n' +
            '[walkforward] fold 2/2 train c01\n[walkforward] fold 2/2 no selectable candidate: flat\n';
        expect(() => st.checkLog(ok, wf, windows)).not.toThrow();
        expect(() => st.checkLog(ok.replace('no selectable', 'test with'), wf, windows))
            .toThrow(/no test line|no no line/);
    });

    test('refusals before any file is read: ids, an unknown or incomplete walk-forward, a missing file', () => {
        const base = {logText: LOG, id: 'x', writer: 'w', trialsDir, reference: null};
        expect(() => st.scoreWalkForwardFolders(path.join(dir, 'nope', 'wf-zz'), dbl(), base))
            .toThrow(/walk-forward wf-zz is not in the ledger/);
        expect(() => st.scoreWalkForwardFolders(path.join(dir, '.hidden'), dbl(), base))
            .toThrow(/is not a folder name/);
        expect(() => st.scoreWalkForwardFolders(wfDir, dbl(), Object.assign({config12: '0'.repeat(12)}, base)))
            .toThrow(/is not in the ledger/);
        expect(() => st.scoreWalkForwardFolders(wfDir, path.join(dir, 'no-costs'), base))
            .toThrow(/the doubled-cost file .* does not exist/);
        const unreadable = path.join(dir, 'unreadable-costs');
        fs.mkdirSync(path.join(unreadable, 'costs2x.json'), {recursive: true});
        expect(() => st.scoreWalkForwardFolders(wfDir, unreadable, base)).toThrow(/costs2x.json is missing/);
        const broken = path.join(dir, 'broken-ledger');
        fs.mkdirSync(broken);
        fs.writeFileSync(path.join(broken, 'w1.jsonl'), 'not json\n');
        expect(() => st.scoreWalkForwardFolders(wfDir, dbl(), Object.assign({}, base, {trialsDir: broken})))
            .toThrow(/does not verify/);
    });
});
