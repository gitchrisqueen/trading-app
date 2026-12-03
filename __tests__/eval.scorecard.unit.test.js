/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Score cards (issue #86, docs/eval-leaderboard.md): the card writer reads score.json, baselines.json and the trade
 * logs of local run folders (the trade loader is injected here: no market data), refuses names that leave their folder,
 * never overwrites a card silently, and writes no local path.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const sc = require('../src/backtest/scorecard');
const lb = require('../src/backtest/leaderboard');
const score = require('../src/backtest/score');
const trials = require('../src/backtest/trials');
const cardCli = require('../scripts/eval/card');
const fx = require('./fixtures/leaderboard');

let root;
let f;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'scorecard-'));
    f = fx.buildLedger(root);
    f.rows = fx.rowsByRun(f.trialsDir);
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

let counter = 0;

/** runs/run-a and runs/run-a2 with score.json and baselines.json; trades come from the injected loader. */
function runFolders(options = {}) {
    counter++;
    const runs = path.join(root, `runs-${counter}`);
    const row = f.rows.get('run-a');
    const row2 = f.rows.get('run-a2');
    fs.mkdirSync(path.join(runs, 'run-a'), {recursive: true});
    fs.mkdirSync(path.join(runs, 'run-a2'), {recursive: true});
    const baselinesText = JSON.stringify(fx.baselinesFor(row, f.trades.a));
    fs.writeFileSync(path.join(runs, 'run-a', 'baselines.json'), baselinesText);
    const doc = fx.scoreDocFor(row, row2, fx.sha256(baselinesText));
    if (options.editScore) options.editScore(doc);
    fs.writeFileSync(path.join(runs, 'run-a', 'score.json'), JSON.stringify(doc));
    return {runs, runA: path.join(runs, 'run-a')};
}

const loader = (overrides = {}) => (dir) => {
    const name = path.basename(dir);
    if (overrides[name]) return overrides[name];
    const trades = {'run-a': f.trades.a, 'run-a2': f.trades.a2, 'f01-test-c01': f.trades.t1,
        'f02-test-c01': f.trades.t2}[name];
    return {trades, check: {name: 'bars_loaded', ok: true, detail: null}};
};

describe('run cards', () => {
    test('a card is built from score.json and verifies against the ledger', () => {
        const {runA} = runFolders();
        const card = sc.readRunCard(runA, {trialsDir: f.trialsDir, loadTrades: loader()});
        expect(card).toMatchObject({kind: 'run', run_id: 'run-a', family: 'zone-test',
            costs2x: {run_id: 'run-a2'}, out_of_sample: [{from: fx.FROM, to: fx.TO}]});
        expect(card.trades.length).toBe(60);
        expect(card.card_sha256).toBe(lb.cardHash(card));
        expect(card.baselines.random_entry_p95).toBe(0.05);
        expect(card.baselines).toMatchObject({random_entry_applies: true, random_entry_reason_code: null,
            random_entry_reason: null});
        expect(card.writer_checks.map(c => c.name)).toEqual(lb.REQUIRED_WRITER_CHECKS.slice().sort());
        const b = lb.buildLeaderboard({view: trials.loadLedgers(f.trialsDir), cards: [{file: sc.cardFileName(card),
            text: JSON.stringify(card)}], holdoutStartMs: Date.parse('2025-12-01'), holdoutStart: 'x'});
        expect(b.entries.find(e => e.run_id === 'run-a').card.status).toBe('verified');
    });

    test('missing values in the baselines and score.json become nulls, never invented', () => {
        const row = f.rows.get('run-a');
        const row2 = f.rows.get('run-a2');
        const card = sc.buildRunCard({scoreDoc: {inputs: {trial_id: row.trial_id, run_id: 'run-a',
            costs2x_run_id: 'run-a2', baselines_sha256: 'h'}}, row, trades: [{entry_ms: 1, exit_ms: null,
            r_multiple: NaN}], row2, trades2: [], baselines: {run_id: 'run-a'}, baselinesSha256: 'h'});
        expect(card.trades).toEqual([[1, null, null]]);
        expect(card.out_of_sample).toEqual([]);
        expect(card.writer_checks).toEqual([]);
        expect(card.baselines).toMatchObject({seeds_count: null, master_seed: null, random_entry_p95: null,
            random_entry_p95_ci95: null, strategy_trades: null, strategy_expectancy_r: null, weekly_mean_r: null});
    });

    test.each([
        ['an older baselines.json without random_entry_applies', (b) => { delete b.random_entry_applies; },
            'not_stated', /does not say the random-entry baseline applies/],
        ['random_entry_applies true but no random entry', (b) => { b.random_entry = null; }, 'not_stated',
            /does not say the random-entry baseline applies/],
        ['random_entry_applies false with no code or reason', (b) => {
            Object.assign(b, {random_entry_applies: false, random_entry_reason_code: undefined,
                random_entry_reason: 7});
        }, 'not_stated', /says the random-entry baseline does not apply and gives no reason/],
    ])('random_entry is not read when baselines.json does not say it applies: %s', (label, change, code, reason) => {
        const row = f.rows.get('run-a');
        const row2 = f.rows.get('run-a2');
        const baselines = fx.baselinesFor(row, f.trades.a);
        change(baselines);
        const card = sc.buildRunCard({scoreDoc: fx.scoreDocFor(row, row2, 'h'), row, trades: f.trades.a, row2,
            trades2: f.trades.a2, baselines, baselinesSha256: 'h'});
        expect(card.baselines).toMatchObject({random_entry_applies: false, random_entry_reason_code: code,
            random_entry_p95: null, random_entry_p95_ci95: null, seeds_count: null, master_seed: null,
            weekly_mean_r: null});
        expect(card.baselines.random_entry_reason).toMatch(reason);
    });

    test.each([
        ['score.json is missing', (o) => { o.noScore = true; },
            /score.json \(run npm run eval:score first\) is missing/],
        ['score.json is not JSON', (o) => { o.badScore = true; }, /not valid JSON/],
        ['the trial is not in the ledger', (o) => { o.editScore = (d) => { d.inputs.trial_id = 'tr_0'; }; },
            /not a finished trial/],
        ['score.json has no inputs', (o) => { o.editScore = (d) => { delete d.inputs; }; }, /not a finished trial/],
        ['a doubled-cost id that leaves the folder', (o) => {
            o.editScore = (d) => { d.inputs.costs2x_run_id = '../run-a2'; };
        }, /is not a folder name/],
        ['a doubled-cost id of ".."', (o) => { o.editScore = (d) => { d.inputs.costs2x_run_id = '..'; }; },
            /is not a folder name/],
        ['a doubled-cost run the ledger does not hold', (o) => {
            o.editScore = (d) => { d.inputs.costs2x_run_id = 'run-zz'; };
        }, /is not one finished trial/],
        ['baselines changed after scoring', (o) => {
            o.editScore = (d) => { d.inputs.baselines_sha256 = 'x'; };
        }, /baselines.json changed/],
        ['score.json from another run', (o) => { o.editScore = (d) => { d.inputs.run_id = 'run-x'; }; },
            /was not made from this run/],
        ['bars that could not be read', (o) => {
            o.loader = {'run-a2': {trades: [], check: {ok: false, detail: 'the 1-minute bars could not be read'}}};
        }, /the doubled-cost run: the 1-minute bars could not be read/],
    ])('refused: %s', (label, set, message) => {
        const o = {};
        set(o);
        const {runA} = runFolders(o);
        if (o.noScore) fs.rmSync(path.join(runA, 'score.json'));
        if (o.badScore) fs.writeFileSync(path.join(runA, 'score.json'), '{');
        expect(() => sc.readRunCard(runA, {trialsDir: f.trialsDir, loadTrades: loader(o.loader)}))
            .toThrow(message);
    });

    test('score.json naming another doubled-cost run than the one given is refused', () => {
        const row = f.rows.get('run-a');
        expect(() => sc.buildRunCard({scoreDoc: {inputs: {trial_id: row.trial_id, run_id: 'run-a',
            costs2x_run_id: 'run-zz'}}, row, trades: [], row2: f.rows.get('run-a2'), trades2: [], baselines: {},
        baselinesSha256: 'h'})).toThrow(/names another doubled-cost run/);
    });

    test('a ledger that does not verify stops the writer', () => {
        const {runA} = runFolders();
        const broken = path.join(root, 'broken');
        fs.mkdirSync(broken);
        fs.writeFileSync(path.join(broken, 'w1.jsonl'), 'not json\n');
        expect(() => sc.readRunCard(runA, {trialsDir: broken, loadTrades: loader()})).toThrow(/does not verify/);
    });

    test('a card holding a local path is refused before it is written', () => {
        const row = f.rows.get('run-a');
        const row2 = f.rows.get('run-a2');
        expect(() => sc.buildRunCard({scoreDoc: {inputs: {trial_id: row.trial_id, run_id: 'run-a',
            costs2x_run_id: 'run-a2', baselines_sha256: 'h'}, checks: [{name: '/home/someone/x', ok: true}]},
        row, trades: [], row2, trades2: [], baselines: {}, baselinesSha256: 'h'})).toThrow(/local absolute path/);
    });

    test('the default trade loader is the score\'s own, read-only', () => {
        expect(() => score.runTrades(path.join(root, 'no-such-run'))).toThrow(/Cannot read the run folder/);
        const {runA} = runFolders();
        expect(() => sc.readRunCard(runA, {trialsDir: f.trialsDir})).toThrow(/Cannot read the run folder/);
    });
});

describe('walk-forward cards', () => {
    function wfFolder(name = 'wf1') {
        counter++;
        const dir = path.join(root, `wf-${counter}`, name);
        fs.mkdirSync(path.join(dir, 'runs'), {recursive: true});
        return dir;
    }

    test('a card is built from the test runs and verifies', () => {
        const card = sc.readWalkForwardCard(wfFolder(), {trialsDir: f.trialsDir, loadTrades: loader(),
            config12: 'abcdef012345'});
        expect(card.folds.map(x => [x.fold, x.run_id, x.trades.length])).toEqual([[1, 'f01-test-c01', 30],
            [2, 'f02-test-c01', 30]]);
        expect(sc.cardFileName(card)).toBe(`${lb.walkForwardCardId('wf-test', 'wf1', 'abcdef012345')}.json`);
    });

    test.each([
        ['a walk-forward the ledger does not hold', 'wf9', {}, /is not in the ledger/],
        ['another config hash', 'wf1', {config12: '000000000000'}, /is not in the ledger/],
        ['an id that is not a folder name', '.hidden', {}, /is not a folder name/],
    ])('refused: %s', (label, name, extra, message) => {
        expect(() => sc.readWalkForwardCard(wfFolder(name), Object.assign({trialsDir: f.trialsDir,
            loadTrades: loader()}, extra))).toThrow(message);
    });

    test('two walk-forwards with one id need --config; an incomplete one is refused', () => {
        const dir = path.join(root, 'wf-two');
        fx.buildLedger(dir);
        const trialsDir = path.join(dir, 'trials');
        // A second walk-forward with the same id and another config: one training window only, so incomplete
        const {windowPurpose} = require('../src/backtest/walkforward');
        fx.writeTrial(trialsDir, {i: 30, family: 'wf-test', key: 'c01', runId: 'g01-train-c01', writer: 'w3',
            from: '2020-01-01T08:00:00.000Z', to: '2021-01-01T08:00:00.000Z', trades: [],
            purpose: windowPurpose({candidates: [{}]}, '1'.repeat(64), 'wf1', 2, 1, 'train', 'c01')});
        expect(() => sc.readWalkForwardCard(wfFolder(), {trialsDir, loadTrades: loader()}))
            .toThrow(/2 walk-forwards in the ledger have the id wf1: pass --config/);
        expect(() => sc.readWalkForwardCard(wfFolder(), {trialsDir, loadTrades: loader(), config12: '111111111111'}))
            .toThrow(/is incomplete/);
    });
});

describe('writing cards', () => {
    test('written once, unchanged on a repeat, refused when different unless --replace', () => {
        const dir = path.join(root, `cards-${++counter}`);
        const card = sc.readWalkForwardCard(path.join(root, 'x', 'wf1'), {trialsDir: f.trialsDir,
            loadTrades: loader()});
        expect(sc.writeCard(dir, card)).toEqual({file: sc.cardFileName(card), written: true});
        expect(sc.writeCard(dir, card).written).toBe(false);
        const other = JSON.parse(JSON.stringify(card));
        other.folds[0].trades.pop();
        expect(() => sc.writeCard(dir, other)).toThrow(/pass --replace/);
        expect(sc.writeCard(dir, other, {replace: true}).written).toBe(true);
    });

    test('safeName keeps names in their folder', () => {
        expect(['run-a', 'a.b_c'].every(sc.safeName)).toBe(true);
        expect(['', '.', '..', '../x', 'a/b', 'a\\b', 5, '.x'].some(sc.safeName)).toBe(false);
    });

    test('with no options the writers read the repo ledger and the real run folders', () => {
        const {runA} = runFolders();
        expect(() => sc.readRunCard(runA)).toThrow(/is not a finished trial of the ledger/);
        const demo = path.join(root, 'defaults', 'demo-2');
        fs.mkdirSync(path.join(demo, 'runs'), {recursive: true});
        expect(() => sc.readWalkForwardCard(demo)).toThrow(/Cannot read the run folder/);
    });
});

describe('the card command', () => {
    test('writes a walk-forward card and says what to do next', () => {
        const cards = path.join(root, `cli-${++counter}`);
        const lines = [];
        const wf = path.join(root, 'cli-wf', 'wf1');
        expect(cardCli.run(['--walkforward', wf, '--cards', cards, '--trials', f.trialsDir, '--config',
            'abcdef012345'], (l) => lines.push(l), {loadTrades: loader()})).toBe(0);
        expect(lines[0]).toMatch(/^Wrote eval\/cards\/wf_[0-9a-f]{16}\.json\. Next: npm run eval:leaderboard/);
        lines.length = 0;
        cardCli.run(['--walkforward', wf, '--cards', cards, '--trials', f.trialsDir, '--replace'],
            (l) => lines.push(l), {loadTrades: loader()});
        expect(lines[0]).toMatch(/^Unchanged:/);
    });

    test('writes a run card', () => {
        const {runA} = runFolders();
        const cards = path.join(root, `cli-${++counter}`);
        expect(cardCli.run([runA, '--cards', cards, '--trials', f.trialsDir], () => {}, {loadTrades: loader()}))
            .toBe(0);
        expect(fs.readdirSync(cards)).toEqual([`${f.rows.get('run-a').trial_id}.json`]);
    });

    test.each([
        [[], /Give one run folder or one --walkforward/],
        [['a', '--walkforward', 'b'], /Give one run folder or one --walkforward/],
        [['a', 'b'], /Unexpected argument: b/],
        [['--nope'], /Unexpected argument: --nope/],
        [['--walkforward', 'w', '--config', 'xyz'], /--config takes/],
    ])('refuses arguments %j', (argv, message) => {
        expect(() => cardCli.parseArgs(argv)).toThrow(message);
    });
});
