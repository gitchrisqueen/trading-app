/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The doubled-cost command (scripts/backtest/walkforward-costs2x.js, issue #173). The run command and its check are
 * stubbed (the run command has its own tests, and eval.stitchedscore.run.unit.test.js runs the real one): these check
 * what the command adds: the checks before any trial is written, the config and trial settings of each doubled run,
 * which folds it runs (the selected parameter set only, none for a flat fold), the output file and the refusals.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const cmd = require('../scripts/backtest/walkforward-costs2x');
const costs2x = require('../src/backtest/costs2x');
const fx = require('./fixtures/leaderboard');
const {configHash} = require('../src/backtest/walkforward');

let dir;
let calls;
let printed;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'costs2x-cmd-'));
    calls = [];
    printed = [];
});

afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

/** The ledger of the fixture walk-forward `wf1`, and a walk-forward folder holding its test runs' manifests. */
function setup(options = {}) {
    const f = fx.buildLedger(path.join(dir, 'ledger'), Object.assign({wfBroker: true}, options));
    const rows = fx.rowsByRun(f.trialsDir);
    const wfDir = path.join(dir, 'walkforward', 'wf1');
    for (const run of ['f01-test-c01', 'f02-test-c01']) {
        const row = rows.get(run);
        if (!row) continue;
        const config = {instrument: 'BTC-PERPETUAL', venue: 'deribit', from: row.from, to: row.to, key: 'c01',
            broker: fx.BROKER};
        fs.mkdirSync(path.join(wfDir, 'runs', run), {recursive: true});
        fs.writeFileSync(path.join(wfDir, 'runs', run, 'manifest.json'), JSON.stringify({run_id: run,
            config_sha256: row.config_hash, config}));
    }
    const config = {base: {venue: 'deribit'}};
    const folds = ['2021-01-01', '2021-04-01'].map((date, i) => {
        const runId = `f0${i + 1}-test-c01`;
        const row = rows.get(runId);
        return {fold: i + 1, test_from: `${date}T08:00:00.000Z`,
            test_to: i === 0 ? '2021-04-01T08:00:00.000Z' : '2021-07-01T08:00:00.000Z',
            flat: !row, selected: row ? 'c01' : null, test: {run_id: row ? runId : null}};
    });
    for (const [name, value] of Object.entries({config, folds, metrics: {config_sha256: configHash(config)},
        progress: {status: 'done'}})) {
        fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value) + '\n');
    }
    return {f, rows, wfDir, out: path.join(wfDir, 'costs2x')};
}

async function fakeRun(config, options) {
    calls.push({config, options});
    const runDir = path.join(options.out, options.runId);
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({trial: {trial_id:
        `tr_${String(calls.length).padStart(16, '0')}`}, ledger_sha256: String(calls.length).repeat(64).slice(0, 64)}));
    return {dir: runDir};
}

const order = [];
const checkRun = (config, options) => {
    order.push(`check ${options.runId}`);
    if (options.trial.failCheck === options.runId) throw new Error('check failed');
};

const run = (argv, s, extra = {}) => cmd.main(argv, Object.assign({
    runFromConfig: async (config, options) => {
        order.push(`run ${options.runId}`);
        return fakeRun(config, options);
    },
    checkRun, print: (m) => printed.push(m), trial: Object.assign({trialsDir: s.f.trialsDir}, extra.trial)},
extra.overrides));

const argv = (s, more = []) => [s.wfDir, '--id', 'costs-a1', '--writer', 'w-costs'].concat(more);

describe('arguments', () => {
    test('parse the folder, the options and the flags', () => {
        expect(cmd.parseArgs(['w', '--id', 'x', '--writer', 'y', '--config', 'abcdef012345', '--quiet',
            '--allow-dirty'])).toEqual({walkForward: 'w', id: 'x', writer: 'y', config12: 'abcdef012345',
            quiet: true, allowDirty: true});
        expect(cmd.parseArgs([])).toEqual({quiet: false});
        expect(cmd.parseArgs(['--help']).help).toBe(true);
    });

    test('an unknown flag, a second folder, a missing id or writer, a bad id or config', async () => {
        const s = setup();
        expect(() => cmd.parseArgs(['--out', 'o'])).toThrow(/Unknown argument --out/);
        expect(() => cmd.parseArgs(['a', 'b'])).toThrow(/Only one walk-forward folder/);
        await expect(run([], s)).rejects.toThrow(/Usage/);
        await expect(run([s.wfDir, '--id', 'x'], s)).rejects.toThrow(/Usage/);
        await expect(run([s.wfDir, '--writer', 'x'], s)).rejects.toThrow(/Usage/);
        await expect(run([s.wfDir, '--id', '.x', '--writer', 'w'], s)).rejects.toThrow(/--id may hold only/);
        await expect(run(argv(s, ['--config', 'xyz']), s)).rejects.toThrow(/--config takes/);
        expect(await run(['--help'], s)).toBe(0);
        expect(printed[0]).toMatch(/^Usage: node scripts\/backtest\/walkforward-costs2x.js/);
    });
});

describe('the command', () => {
    test('re-runs each fold\'s selected parameter set on its test window at doubled fees and slippage', async () => {
        const s = setup();
        expect(await run(argv(s), s)).toBe(0);
        expect(printed[0]).toBe('Doubled-cost re-run of walk-forward wf1 (config abcdef012345): 2 of 2 folds traded, ' +
            '0 flat');
        expect(printed[1]).toBe('Fees and slippage doubled: maker 0.0002, taker 0.0006, 2 ticks. Funding is not ' +
            'doubled.');
        // every check comes before the first run: a bad later fold must not leave the earlier ones run
        expect(order.slice(-4)).toEqual(['check f01-test-c01-costs2x', 'check f02-test-c01-costs2x',
            'run f01-test-c01-costs2x', 'run f02-test-c01-costs2x']);
        expect(calls.map(c => c.options.runId)).toEqual(['f01-test-c01-costs2x', 'f02-test-c01-costs2x']);
        calls.forEach((c, i) => {
            // the test run's own config (the selected parameter set), the costs doubled, funding not
            expect(c.config).toMatchObject({key: 'c01', from: i === 0 ? '2021-01-01T08:00:00.000Z' :
                '2021-04-01T08:00:00.000Z', broker: {makerFee: 0.0002, takerFee: 0.0006, slippageTicks: 2,
                fundingRate8h: 0.0001}});
            expect(c.options.out).toBe(path.join(s.out, 'costs-a1', 'runs'));
            expect(c.options.trial).toMatchObject({family: 'wf-test-costs2x', writer: 'w-costs',
                trialsDir: s.f.trialsDir});
            expect(costs2x.parseCosts2xPurpose(c.options.trial.purpose)).toEqual({id: 'wf1',
                config12: 'abcdef012345', fold: i + 1, folds: 2, candidate: 'c01'});
        });
        const file = costs2x.parseFile(fs.readFileSync(path.join(s.out, 'costs-a1', 'costs2x.json'), 'utf8'));
        expect(file).toMatchObject({id: 'costs-a1', writer: 'w-costs', status: 'done'});
        expect(file.folds.map(x => [x.fold, x.flat, x.source_run_id, x.run_id, x.trial_id])).toEqual([
            [1, false, 'f01-test-c01', 'f01-test-c01-costs2x', 'tr_0000000000000001'],
            [2, false, 'f02-test-c01', 'f02-test-c01-costs2x', 'tr_0000000000000002']]);
        const progress = JSON.parse(fs.readFileSync(path.join(s.out, 'costs-a1', 'progress.json'), 'utf8'));
        expect(progress).toMatchObject({id: 'costs-a1', status: 'done'});
        expect(progress.windows.map(w => [w.fold, w.status])).toEqual([[1, 'done'], [2, 'done']]);
        expect(printed[printed.length - 1]).toMatch(/Wrote .*costs-a1: 2 doubled-cost runs/);
    });

    test('a flat fold has no test run, so no doubled-cost run, and stays flat in the file', async () => {
        const s = setup({flatSecond: true});
        expect(await run(argv(s, ['--quiet']), s)).toBe(0);
        expect(printed[0]).toMatch(/1 of 2 folds traded, 1 flat/);
        expect(calls.map(c => c.options.runId)).toEqual(['f01-test-c01-costs2x']);
        const file = costs2x.parseFile(fs.readFileSync(path.join(s.out, 'costs-a1', 'costs2x.json'), 'utf8'));
        expect(file.folds[1]).toMatchObject({fold: 2, flat: true, selected: null, source_run_id: null,
            run_id: null, trial_id: null, ledger_sha256: null,
            test_from: '2021-04-01T08:00:00.000Z', test_to: '2021-07-01T08:00:00.000Z'});
        expect(printed.some(m => m.startsWith('[costs2x] fold'))).toBe(false);          // --quiet
    });

    test('progress lines name each fold unless --quiet', async () => {
        const s = setup({flatSecond: true});
        await run(argv(s), s);
        expect(printed.filter(m => m.startsWith('[costs2x] fold'))).toEqual([
            '[costs2x] fold 1/2 doubled costs with c01 (test run f01-test-c01)',
            '[costs2x] fold 2/2 flat: no test run, no doubled-cost run']);
    });

    test('a run that fails stops the command with no output file, and says which fold and run', async () => {
        const s = setup();
        const failing = async (config, options) => {
            if (options.runId.startsWith('f02')) throw Object.assign(new Error('engine error'), {name: 'EngineError'});
            return fakeRun(config, options);
        };
        await expect(run(argv(s), s, {overrides: {runFromConfig: failing}}))
            .rejects.toThrow(/fold 2 doubled-cost run f02-test-c01-costs2x: engine error/);
        expect(fs.existsSync(path.join(s.out, 'costs-a1', 'costs2x.json'))).toBe(false);
        const progress = JSON.parse(fs.readFileSync(path.join(s.out, 'costs-a1', 'progress.json'), 'utf8'));
        expect(progress.status).toBe('failed');
        expect(progress.windows).toMatchObject([{fold: 1, status: 'done'}, {fold: 2, status: 'failed',
            error: 'EngineError: engine error'}]);
    });

    test('a failed check on any fold stops before any trial is written and any folder is made', async () => {
        const s = setup();
        const failing = (config, options) => {
            if (options.runId.startsWith('f02')) throw new Error('trial refused');
        };
        await expect(run(argv(s), s, {overrides: {checkRun: failing}})).rejects.toThrow(/trial refused/);
        expect(calls).toEqual([]);
        expect(fs.existsSync(s.out)).toBe(false);
    });

    test('a walk-forward whose doubled-cost runs are finished in the ledger is not run again', async () => {
        const s = setup({costs2x: true});
        await expect(run(argv(s), s)).rejects.toThrow(/already has 2 finished doubled-cost trial\(s\) in the ledger/);
        expect(calls).toEqual([]);
        expect(fs.existsSync(s.out)).toBe(false);
    });

    test('the one permitted re-run, with an id ending in -a2, is not blocked by the first one\'s runs', async () => {
        const s = setup({costs2x: true});
        expect(await run([s.wfDir, '--id', 'costs-a2', '--writer', 'w-costs'], s)).toBe(0);
        expect(calls).toHaveLength(2);
    });

    test('a failed or abandoned doubled-cost trial does not block the re-run the pre-registration allows', async () => {
        const s = setup();
        fx.writeTrial(s.f.trialsDir, {i: 40, family: 'wf-test-costs2x', key: 'c01', runId: 'f01-test-c01-costs2x',
            from: '2021-01-01T08:00:00.000Z', to: '2021-04-01T08:00:00.000Z', broker: fx.WF_DOUBLED, trades: null,
            purpose: costs2x.costs2xPurpose({id: 'wf1', config12: 'abcdef012345', folds: 2, fold: 1,
                candidate: 'c01'})});
        expect(await run(argv(s), s)).toBe(0);
        expect(calls).toHaveLength(2);
    });

    test('an existing output folder is refused, never overwritten', async () => {
        const s = setup();
        fs.mkdirSync(path.join(s.out, 'costs-a1'), {recursive: true});
        await expect(run(argv(s), s)).rejects.toThrow(/Output folder .*costs-a1 already exists; pick another --id/);
        expect(calls).toEqual([]);
    });

    test('an output location that cannot be made is reported as it is', async () => {
        const s = setup();
        fs.writeFileSync(s.out, 'a file where the folder should be');
        await expect(run(argv(s), s)).rejects.toThrow(/EEXIST|ENOTDIR/);
    });
});

describe('what the command refuses to re-run', () => {
    test('a walk-forward the ledger does not hold, an id that is not a folder name', async () => {
        const s = setup();
        await expect(run([path.join(dir, 'walkforward', 'wf9'), '--id', 'x', '--writer', 'w'], s))
            .rejects.toThrow(/Walk-forward wf9 is not in the ledger/);
        await expect(run([path.join(dir, '.hidden'), '--id', 'x', '--writer', 'w'], s))
            .rejects.toThrow(/is not a folder name/);
        await expect(run(argv(s, ['--config', '000000000000']), s)).rejects.toThrow(/not in the ledger/);
    });

    test('a ledger that does not verify', async () => {
        const s = setup();
        const broken = path.join(dir, 'broken');
        fs.mkdirSync(broken);
        fs.writeFileSync(path.join(broken, 'w1.jsonl'), 'not json\n');
        await expect(run(argv(s), s, {trial: {trialsDir: broken}})).rejects.toThrow(/does not verify/);
    });

    test('two walk-forwards with one id need --config, and an incomplete one is not re-run', async () => {
        const s = setup();
        const {windowPurpose} = require('../src/backtest/walkforward');
        fx.writeTrial(s.f.trialsDir, {i: 30, family: 'wf-test', key: 'c01', runId: 'g01-train-c01', writer: 'w3',
            from: '2020-01-01T08:00:00.000Z', to: '2021-01-01T08:00:00.000Z', trades: [],
            purpose: windowPurpose({candidates: [{}]}, '1'.repeat(64), 'wf1', 2, 1, 'train', 'c01')});
        await expect(run(argv(s), s)).rejects.toThrow(/2 walk-forwards in the ledger have the id wf1: pass --config/);
        await expect(run(argv(s, ['--config', '111111111111']), s)).rejects.toThrow(/is incomplete/);
    });

    test('a fold file that disagrees with the ledger is refused before any run', async () => {
        const s = setup();
        const file = path.join(s.wfDir, 'folds.json');
        const folds = JSON.parse(fs.readFileSync(file, 'utf8'));
        folds[1].selected = 'c02';
        fs.writeFileSync(file, JSON.stringify(folds));
        await expect(run(argv(s), s)).rejects.toThrow(/folds.json does not match the ledger/);
        expect(calls).toEqual([]);
        expect(fs.existsSync(s.out)).toBe(false);
    });

    test('a test run whose manifest is missing', async () => {
        const s = setup();
        fs.rmSync(path.join(s.wfDir, 'runs', 'f02-test-c01', 'manifest.json'));
        await expect(run(argv(s), s)).rejects.toThrow(/Cannot read the manifest of test run f02-test-c01/);
    });

    test.each([
        ['a config that is not the one its hash names', (m) => { m.config.broker.slippageTicks = 3; }],
        ['another run id', (m) => { m.run_id = 'other'; }],
        ['another config hash than the ledger\'s', (m) => { m.config_sha256 = 'a'.repeat(64); }],
    ])('a test run manifest with %s is not the ledger\'s record', async (label, change) => {
        const s = setup();
        const file = path.join(s.wfDir, 'runs', 'f01-test-c01', 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        change(manifest);
        fs.writeFileSync(file, JSON.stringify(manifest));
        await expect(run(argv(s), s)).rejects.toThrow(/is not the ledger's record of the trial/);
    });

    test('a manifest with no config is refused', async () => {
        const s = setup();
        const file = path.join(s.wfDir, 'runs', 'f01-test-c01', 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete manifest.config;
        fs.writeFileSync(file, JSON.stringify(manifest));
        await expect(run(argv(s), s)).rejects.toThrow(/is not the ledger's record of the trial/);
    });
});

describe('a walk-forward whose every fold was flat (go/no-go section 3: "never skipped"; section 4)', () => {
    const {windowPurpose} = require('../src/backtest/walkforward');
    const hash = 'cdef01234567'.padEnd(64, '0');
    const purpose = (fold, role) => windowPurpose({candidates: [{}]}, hash, 'wf-flat', 2, fold, role, 'c01');

    /**
     * Fold 1 trains 2020-01-01 to 2021-01-01 and fold 2 2020-04-01 to 2021-04-01, one parameter set, and neither has a
     * test trial: both folds are flat. `failSecond` makes fold 2's training trial fail (an incomplete walk-forward);
     * `progress` is the folder's progress status.
     */
    function flatSetup({failSecond = false, progress = 'done', folds: change} = {}) {
        const s = setup();
        const flatLedger = path.join(dir, 'flat-ledger');
        fs.mkdirSync(flatLedger);
        fx.writeTrial(flatLedger, {i: 1, family: 'wf-flat', key: 'c01', runId: 'f01-train-c01', trades: [],
            from: '2020-01-01T08:00:00.000Z', to: '2021-01-01T08:00:00.000Z', purpose: purpose(1, 'train')});
        fx.writeTrial(flatLedger, {i: 2, family: 'wf-flat', key: 'c01', runId: 'f02-train-c01',
            trades: failSecond ? null : [], from: '2020-04-01T08:00:00.000Z', to: '2021-04-01T08:00:00.000Z',
            purpose: purpose(2, 'train')});
        const wfDir = path.join(dir, 'walkforward', 'wf-flat');
        fs.mkdirSync(wfDir, {recursive: true});
        const config = {base: {venue: 'deribit'}};
        const folds = [['2021-01-01', '2021-04-01'], ['2021-04-01', '2021-07-01']].map(([from, to], i) => ({
            fold: i + 1, test_from: `${from}T08:00:00.000Z`, test_to: `${to}T08:00:00.000Z`, flat: true,
            selected: null, test: {run_id: null}}));
        if (change) change(folds);
        for (const [name, value] of Object.entries({config, folds, metrics: {config_sha256: configHash(config)},
            progress: {status: progress}})) {
            fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value) + '\n');
        }
        return {s, wfDir, flatLedger, out: path.join(wfDir, 'costs2x', 'x')};
    }

    const flatRun = (t, argv = []) => run([t.wfDir, '--id', 'x', '--writer', 'w'].concat(argv), t.s,
        {trial: {trialsDir: t.flatLedger}});

    test('writes an all-flat costs2x.json, every fold flat with no run, and runs nothing', async () => {
        const t = flatSetup();
        expect(await flatRun(t)).toBe(0);
        expect(calls).toEqual([]);
        expect(printed[0]).toBe('Doubled-cost re-run of walk-forward wf-flat (config cdef01234567): 0 of 2 folds ' +
            'traded, 2 flat');
        expect(printed[1]).toBe('Every fold was flat: no test run, so no doubled-cost run; the file records every ' +
            'fold flat with zero trades and zero return (go/no-go section 4: a flat fold stays flat).');
        expect(printed.filter(m => m.startsWith('[costs2x] fold'))).toEqual([
            '[costs2x] fold 1/2 flat: no test run, no doubled-cost run',
            '[costs2x] fold 2/2 flat: no test run, no doubled-cost run']);
        expect(printed[printed.length - 1]).toBe(`[costs2x] Wrote ${t.out}: 0 doubled-cost runs (trials of family ` +
            'wf-flat-costs2x), every fold flat; next: npm run eval:stitched-score');
        const text = fs.readFileSync(path.join(t.out, 'costs2x.json'), 'utf8');
        const file = costs2x.parseFile(text);
        expect(file).toEqual({kind: 'walkforward-costs2x', version: 1, id: 'x', writer: 'w', status: 'done',
            walkforward: {id: 'wf-flat', config_sha256: configHash({base: {venue: 'deribit'}}),
                folds_sha256: expect.stringMatching(/^[0-9a-f]{64}$/)},
            all_flat: true, costs: {funding_doubled: false},
            folds: [['2021-01-01', '2021-04-01'], ['2021-04-01', '2021-07-01']].map(([from, to], i) => ({
                fold: i + 1, test_from: `${from}T08:00:00.000Z`, test_to: `${to}T08:00:00.000Z`, flat: true,
                selected: null, source_run_id: null, run_id: null, trial_id: null, ledger_sha256: null}))});
        // The file is bound to the walk-forward folder's own folds.json bytes
        const crypto = require('crypto');
        expect(file.walkforward.folds_sha256).toBe(crypto.createHash('sha256')
            .update(fs.readFileSync(path.join(t.wfDir, 'folds.json'))).digest('hex'));
        expect(JSON.parse(fs.readFileSync(path.join(t.out, 'progress.json'), 'utf8'))).toEqual({id: 'x',
            status: 'done', windows: []});
        expect(fs.readdirSync(path.join(t.out, 'runs'))).toEqual([]);
    });

    test('an incomplete walk-forward (a training window failed) is still refused, and nothing is written', async () => {
        const t = flatSetup({failSecond: true});
        await expect(flatRun(t)).rejects.toThrow(/Walk-forward wf-flat is incomplete: only a complete walk-forward/);
        expect(fs.existsSync(path.join(t.wfDir, 'costs2x'))).toBe(false);
    });

    test('a folder whose progress is not done is still refused, and nothing is written', async () => {
        const t = flatSetup({progress: 'running'});
        await expect(flatRun(t)).rejects.toThrow(/is not complete \(progress status running\)/);
        expect(fs.existsSync(path.join(t.wfDir, 'costs2x'))).toBe(false);
    });

    test('a folds.json that does not match the ledger is still refused', async () => {
        const t = flatSetup({folds: (folds) => { folds[1].test_to = '2021-08-01T08:00:00.000Z'; }});
        await expect(flatRun(t)).rejects.toThrow(/folds.json does not match the ledger/);
        expect(fs.existsSync(path.join(t.wfDir, 'costs2x'))).toBe(false);
    });
});
