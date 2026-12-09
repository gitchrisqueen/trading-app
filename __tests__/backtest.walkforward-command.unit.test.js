/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the walk-forward command (scripts/backtest/walkforward.js), issue #60. The backtest run and the report are
 * stubbed (the run command has its own tests): these check what the command adds, which is the fold table first, the
 * window configs it hands to the run command, the trial settings, the output folder and the refusals that must come
 * before any trial is written.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const cmd = require('../scripts/backtest/walkforward');
const {HoldoutError} = require('../src/backtest/holdout');

const HOUR_MS = 3600 * 1000;
let dir;
let manifestPath;
let calls;
let printed;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walkforward-'));
    manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({resolution: '1', files: {
        '2021-01.csv': {from_ms: Date.UTC(2021, 0, 1), to_ms: Date.UTC(2021, 0, 31)},
        '2021-02.csv': {from_ms: Date.UTC(2021, 1, 1), to_ms: Date.UTC(2021, 1, 28)}}}));
    calls = [];
    printed = [];
});

afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function configFile(extra = {}) {
    const file = path.join(dir, 'wf.json');
    fs.writeFileSync(file, JSON.stringify(Object.assign({
        family: 'wf-cmd', purpose: 'command test', base: {data: {manifest: manifestPath}, timeframes: 'daily'},
        from: '2022-01-01', to: '2024-01-01', trainMonths: 12, testMonths: 3, minTrainTrades: 2,
        selection: 'expectancy_r',
        candidates: [{exitPlan: 'plan1'}, {exitPlan: 'plan2'}],
    }, extra)));
    return file;
}

// A stand-in for runFromConfig: records the call and writes the one file the command reads back
async function fakeRun(config, options) {
    calls.push({config, options});
    const runDir = path.join(options.out, options.runId);
    fs.mkdirSync(runDir);
    fs.writeFileSync(path.join(runDir, 'manifest.json'), JSON.stringify({config,
        trial: {trial_id: `tr_${options.runId}`}, summary: {account: {funding_modelled: false}}}));
    return {dir: runDir};
}

// Plan 1 is better in training; plan 2 would be better in testing
function fakeReport(runDir) {
    const {config} = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
    const from = Date.parse(config.from);
    const to = Date.parse(config.to);
    const training = to - from > 100 * 24 * HOUR_MS;
    const r = config.exitPlan === 'plan1' ? (training ? 0.5 : -0.2) : (training ? 0.1 : 1.5);
    const trades = [1, 2, 3].map(i => ({trade_id: i, uid: `u${i}`, entry_ms: from + i * 24 * HOUR_MS,
        exit_ms: from + i * 24 * HOUR_MS + HOUR_MS, r_multiple: r, open_at_end: false}));
    return {trades, unfilled: []};
}

const run = (argv, extra = {}) => cmd.main(argv, Object.assign({
    runFromConfig: fakeRun, generateReport: fakeReport, print: (m) => printed.push(m),
    trial: {trialsDir: path.join(dir, 'trials')}}, extra));

describe('arguments', () => {
    test('parse the config, the options and the flags', () => {
        expect(cmd.parseArgs(['c.json', '--out', 'o', '--id', 'x', '--writer', 'w', '--quiet', '--folds-only',
            '--allow-dirty'])).toEqual({config: 'c.json', out: 'o', id: 'x', writer: 'w', quiet: true,
            foldsOnly: true, allowDirty: true});
        // No --out: main picks walkforward/, or <records-dir>/walkforward/ for an fsd- run (issue #572)
        expect(cmd.parseArgs([])).toEqual({quiet: false});
        expect(cmd.parseArgs(['--records-dir', 'r']).recordsDir).toBe('r');
        expect(cmd.parseArgs(['--help']).help).toBe(true);
    });

    test('an unknown flag or a second config is refused, and no config prints the usage', async () => {
        expect(() => cmd.parseArgs(['--bogus'])).toThrow(/Unknown argument --bogus/);
        expect(() => cmd.parseArgs(['a.json', 'b.json'])).toThrow(/Only one config/);
        await expect(run([])).rejects.toThrow(/Usage/);
        expect(await run(['--help'])).toBe(0);
        expect(printed[0]).toMatch(/^Usage/);
    });
});

describe('the command', () => {
    test('prints the fold table first, runs every candidate on every training window and the winner on each test',
        async () => {
            const out = path.join(dir, 'out');
            expect(await run([configFile(), '--out', out, '--id', 'wf-a', '--quiet'])).toBe(0);
            expect(printed[0]).toMatch(/^Walk-forward folds \(anchored/);
            expect(printed[printed.length - 1])
                .toMatch(/Wrote .*wf-a: 3 folds, 9 runs \(trials\), 9 out-of-sample trades/);
            expect(calls.map(c => c.options.runId)).toEqual([
                'f01-train-c01', 'f01-train-c02', 'f01-test-c01', 'f02-train-c01', 'f02-train-c02', 'f02-test-c01',
                'f03-train-c01', 'f03-train-c02', 'f03-test-c01']);
            // window configs: the base, the candidate's overrides, the fold's window; each validated by the run command
            const first = calls[0].config;
            expect(first).toMatchObject({from: '2022-01-01T08:00:00.000Z', to: '2023-01-01T08:00:00.000Z',
                exitPlan: 'plan1', timeframes: {HTF: '1D', ITF: 60, LTF: 15}});
            expect(calls[1].config.exitPlan).toBe('plan2');
            expect(calls[2].config).toMatchObject({from: '2023-01-01T08:00:00.000Z', to: '2023-04-01T08:00:00.000Z',
                exitPlan: 'plan1'});
            // every run is a trial: the family and the purpose with the counts go to the run command
            for (const c of calls) {
                expect(c.options.trial).toMatchObject({family: 'wf-cmd', trialsDir: path.join(dir, 'trials')});
                expect(c.options.trial.purpose)
                    .toMatch(/^walk-forward wf-a config [0-9a-f]{12}: 3 folds x 2 candidates; /);
                expect(c.options.out).toBe(path.join(out, 'wf-a', 'runs'));
            }
        });

    test('writes config, folds, the stitched trade log, equity, metrics and the report', async () => {
        const out = path.join(dir, 'out');
        await run([configFile(), '--out', out, '--id', 'wf-b', '--quiet']);
        const folder = path.join(out, 'wf-b');
        expect(fs.readdirSync(folder).sort()).toEqual(['config.json', 'equity.csv', 'folds.json', 'metrics.json',
            'progress.json', 'report.md', 'runs', 'trades.csv']);
        const folds = JSON.parse(fs.readFileSync(path.join(folder, 'folds.json'), 'utf8'));
        // plan 1 wins training and is applied to testing, although plan 2 would have scored better there
        expect(folds.map(f => f.selected)).toEqual(['c01', 'c01', 'c01']);
        const metrics = JSON.parse(fs.readFileSync(path.join(folder, 'metrics.json'), 'utf8'));
        expect(metrics.out_of_sample.expectancy_r.value).toBeCloseTo(-0.2, 9);
        expect(metrics.counts.runs).toBe(9);
        expect(fs.readFileSync(path.join(folder, 'trades.csv'), 'utf8').trim().split('\n')).toHaveLength(10);
        expect(fs.readFileSync(path.join(folder, 'report.md'), 'utf8')).toMatch(/^# Walk-forward wf-b/);
        expect(JSON.parse(fs.readFileSync(path.join(folder, 'config.json'), 'utf8')).candidates).toHaveLength(2);
    });

    test('the default id is the config hash, so the same config twice is refused as an existing folder', async () => {
        const out = path.join(dir, 'out');
        await run([configFile(), '--out', out, '--quiet']);
        const [name] = fs.readdirSync(out);
        expect(name).toMatch(/^wf-[0-9a-f]{12}$/);
        const before = calls.length;
        await expect(run([configFile(), '--out', out, '--quiet']))
            .rejects.toThrow(/already exists; pick another --id/);
        expect(calls).toHaveLength(before);
    });

    test('--folds-only prints the table and reads nothing, runs nothing and writes nothing', async () => {
        const out = path.join(dir, 'out');
        expect(await run([configFile(), '--out', out, '--folds-only'])).toBe(0);
        expect(printed).toHaveLength(2);
        expect(printed[1]).toMatch(/^Config sha256: [0-9a-f]{64} \(the first 12 characters/);
        expect(calls).toHaveLength(0);
        expect(fs.existsSync(out)).toBe(false);
    });

    test('progress lines are printed unless --quiet', async () => {
        await run([configFile(), '--out', path.join(dir, 'out'), '--id', 'wf-c']);
        expect(printed).toContain('[walkforward] fold 1/3 train c01');
    });

    test('a bad id is refused before anything runs', async () => {
        await expect(run([configFile(), '--out', path.join(dir, 'out'), '--id', '../x']))
            .rejects.toThrow(/id may hold/);
        expect(calls).toHaveLength(0);
    });
});

describe('a run that stops partway', () => {
    const failOnSecondWindow = async (config, options) => {
        if (calls.length === 1) {
            calls.push({config, options});
            throw new Error('data gap');
        }
        return fakeRun(config, options);
    };

    test('the error names the fold, role, candidate and run folder, and exits non-zero from the command', async () => {
        const out = path.join(dir, 'out');
        let error;
        try {
            await run([configFile(), '--out', out, '--id', 'wf-x', '--quiet'], {runFromConfig: failOnSecondWindow});
        } catch (e) {
            error = e;
        }
        expect(error.message)
            .toMatch(/^fold 1 train, candidate c02 \(run folder .*wf-x.runs.f01-train-c02\): data gap$/);
        expect(calls).toHaveLength(2);
    });

    test('progress.json lists the windows done and the one that failed; no result file is written', async () => {
        const out = path.join(dir, 'out');
        await expect(run([configFile(), '--out', out, '--id', 'wf-x', '--quiet'], {runFromConfig: failOnSecondWindow}))
            .rejects.toThrow(/data gap/);
        const folder = path.join(out, 'wf-x');
        const progress = JSON.parse(fs.readFileSync(path.join(folder, 'progress.json'), 'utf8'));
        expect(progress.status).toBe('failed');
        expect(progress.windows.map(w => [w.status, w.fold, w.role, w.candidate, w.run_id])).toEqual([
            ['done', 1, 'train', 'c01', 'f01-train-c01'], ['failed', 1, 'train', 'c02', 'f01-train-c02']]);
        expect(progress.windows[0].trial_id).toBe('tr_f01-train-c01');
        expect(progress.windows[1].error).toBe('Error: data gap');
        expect(fs.readdirSync(folder).sort()).toEqual(['config.json', 'progress.json', 'runs']);
        // a rerun with the same id is refused, and does not touch what is there
        await expect(run([configFile(), '--out', out, '--id', 'wf-x', '--quiet'])).rejects.toThrow(/already exists/);
    });

    test('a finished run leaves progress.json with status done and every window', async () => {
        const out = path.join(dir, 'out');
        await run([configFile(), '--out', out, '--id', 'wf-y', '--quiet']);
        const progress = JSON.parse(fs.readFileSync(path.join(out, 'wf-y', 'progress.json'), 'utf8'));
        expect(progress.status).toBe('done');
        expect(progress.windows).toHaveLength(9);
    });
});

describe('refusals that come before any trial', () => {
    test('a research end inside the holdout is refused by the guard, with nothing printed or run', async () => {
        await expect(run([configFile({to: '2026-01-01'}), '--out', path.join(dir, 'out')]))
            .rejects.toBeInstanceOf(HoldoutError);
        expect(printed).toHaveLength(0);
        expect(calls).toHaveLength(0);
        expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
    });

    test('too many candidates is refused with nothing run', async () => {
        const many = Array.from({length: 33}, (_, i) => ({stopBufferTicks: i}));
        await expect(run([configFile({candidates: many}), '--out', path.join(dir, 'out')]))
            .rejects.toThrow(/Too many candidates/);
        expect(calls).toHaveLength(0);
    });

    test('a candidate the run command would refuse is found in preflight, not after earlier trials were written',
        async () => {
            const file = configFile({candidates: [{exitPlan: 'plan1'}, {exitPlan: 'plan9'}]});
            await expect(run([file, '--out', path.join(dir, 'out')])).rejects.toThrow(/exitPlan/);
            expect(calls).toHaveLength(0);
            expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
        });

    test('data that starts after the first window warm-up is refused before any trial', async () => {
        fs.writeFileSync(manifestPath, JSON.stringify({resolution: '1', files: {
            '2022-01.csv': {from_ms: Date.UTC(2022, 0, 1), to_ms: Date.UTC(2022, 0, 31)}}}));
        await expect(run([configFile(), '--out', path.join(dir, 'out')]))
            .rejects.toThrow(/data starts at 2022-01-01T00:00:00.000Z, but candidate c01's first training window/);
        expect(calls).toHaveLength(0);
        fs.writeFileSync(manifestPath, JSON.stringify({resolution: '1', files: {}}));
        await expect(run([configFile(), '--out', path.join(dir, 'out')])).rejects.toThrow(/starts at nowhere/);
    });

    test('the warm-up is checked for every candidate, not only the first, before any trial', async () => {
        // A candidate with its own timeframes can need earlier data. The real presets all warm up for 93 days, so the
        // runner's warm-up function is replaced for one timeframe set.
        jest.resetModules();
        jest.doMock('../src/backtest/runner', () => {
            const real = jest.requireActual('../src/backtest/runner');
            return Object.assign({}, real, {warmupStart: (from, tf, venue) =>
                real.warmupStart(from, tf, venue) - (tf.ITF === 240 ? 400 * 24 * HOUR_MS : 0)});
        });
        const isolated = require('../scripts/backtest/walkforward');
        const file = configFile({candidates: [{exitPlan: 'plan1'},
            {exitPlan: 'plan2', timeframes: {HTF: '1D', ITF: 240, LTF: 60}}]});
        await expect(isolated.main([file, '--out', path.join(dir, 'out')], {runFromConfig: fakeRun,
            generateReport: fakeReport, print: () => {}, trial: {}}))
            .rejects.toThrow(/candidate c02's first training window needs 1-minute bars from 2020-/);
        expect(calls).toHaveLength(0);
        expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
        jest.dontMock('../src/backtest/runner');
        jest.resetModules();
    });

    test('a candidate timeframe set the run command cannot supply is refused before any trial', async () => {
        const file = configFile({candidates: [{exitPlan: 'plan1'}, {timeframes: {HTF: '2W', ITF: '1D', LTF: 60}}]});
        await expect(run([file, '--out', path.join(dir, 'out')])).rejects.toThrow(/not supplied/);
        expect(calls).toHaveLength(0);
    });

    test('dataStartMs is the earliest file start in the manifest', () => {
        expect(new Date(cmd.dataStartMs(manifestPath)).toISOString()).toBe('2021-01-01T00:00:00.000Z');
    });
});
