/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the profit score on run folders and for `npm run eval:score` (issue #84, docs/eval-profit.md). The runs are
 * real: the synthetic scenario through the real engine and simulated broker, each as a trial in a temporary ledger.
 * One trade is too few for a score, so a folder here is ineligible on its floors, which is the point: these tests
 * check that every input is read, verified and reported, and that the exit code says which of the three outcomes it is.
 * No network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const {CSV_HEADER} = require('../src/backtest/barstore');
const {generateReport} = require('../src/backtest/report');
const S = require('../src/backtest/score');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const baselinesCommand = require('../scripts/backtest/baselines');
const command = require('../scripts/eval/score');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {scenario, warmupSentinel, TIMEFRAMES, INSTRUMENT} = require('./fixtures/backtest-scenario');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value) + '\n');
const GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

describe('scoring run folders', () => {
    let dir;
    let manifestPath;
    let trialsDir;
    let s;
    let counter = 0;
    let periods;

    beforeAll(() => {
        // The engine logs once per run that it refuses to repeat a finished bracket (docs/testing.md); not under test
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-score-'));
        trialsDir = path.join(dir, 'trials');
        s = scenario();
        periods = [{from_ms: s.replayFrom, to_ms: s.end}];
        const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
        const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
            .join('\n') + '\n';
        fs.writeFileSync(path.join(dir, 'scenario.csv'), csv);
        manifestPath = path.join(dir, 'manifest.json');
        writeJson(manifestPath, {resolution: '1', files: {'scenario.csv': {rows: bars.length, sha256: sha256(csv),
            from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}});
    });

    afterAll(() => {
        console.warn.mockRestore();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    const COSTS = {fillRule: 'trade_through', slippageTicks: 2, makerFee: 0.0001, takerFee: 0.0003,
        fundingRate8h: 0};
    const DOUBLED = {fillRule: 'trade_through', slippageTicks: 4, makerFee: 0.0002, takerFee: 0.0006,
        fundingRate8h: 0};

    function config(extra = {}) {
        return normaliseConfig(Object.assign({
            instrument: INSTRUMENT, data: {manifest: manifestPath}, from: new Date(s.replayFrom).toISOString(),
            to: new Date(s.end).toISOString(), timeframes: TIMEFRAMES, broker: COSTS, startingEquityBTC: 1,
            contextRules: 'legacy',
        }, ZONE_LINE_EXITS, extra));
    }

    async function makeRun(extra, withBaselines = true) {
        const trial = {family: 'score-test', purpose: 'unit test', writer: 'w', trialsDir: trialsDir, git: GIT};
        const run = await runFromConfig(config(extra), {out: path.join(dir, 'runs'), runId: `r${++counter}`,
            trial: trial, report: false});
        if (withBaselines) {
            baselinesCommand.main([run.dir, '--seeds', '25'], () => {});
        }
        return run.dir;
    }

    const options = (extra) => Object.assign({outOfSample: periods, trialsDir: trialsDir, reference: null}, extra);
    const checkOf = (result, name) => result.checks.find(c => c.name === name);
    const failedChecks = (result) => result.checks.filter(c => !c.ok).map(c => c.name);
    const edit = (runDir, file, change) => {
        const p = path.join(runDir, file);
        writeJson(p, change(readJson(p)));
    };

    test('reads a run and its doubled-cost run: every check passes, the floors say why it is ineligible', async () => {
        const base = await makeRun();
        const costed = await makeRun({broker: DOUBLED});
        const result = S.scoreRunFolder(base, options({costs2xDir: costed}));
        expect(failedChecks(result)).toEqual([]);
        for (const name of ['run_hashes', 'trial_ledger_intact', 'trial_finished', 'holdout_untouched',
            'out_of_sample_inside_run', 'baselines_present', 'baselines_match_run', 'costs2x_run_hashes',
            'costs2x_trial_finished', 'costs2x_holdout_untouched', 'costs_doubled_config', 'bars_loaded',
            'trial_family_recorded', 'costs2x_bars_loaded']) {
            expect(checkOf(result, name)).toMatchObject({ok: true});
        }
        expect(result.sample).toMatchObject({trades_in_log: 1, out_of_sample: 1, in_sample: 0});
        expect(result.score).toBeNull();                                    // one trade, one weekly block
        expect(result.eligible).toBe(false);
        expect(result.status).toBe('ineligible');
        const manifest = readJson(path.join(base, 'manifest.json'));
        expect(result.inputs).toMatchObject({run_id: manifest.run_id, config_sha256: manifest.config_sha256,
            ledger_sha256: manifest.ledger_sha256, trial_id: manifest.trial.trial_id,
            costs2x_run_id: readJson(path.join(costed, 'manifest.json')).run_id});
        expect(result.inputs.baselines_sha256).toBe(sha256(fs.readFileSync(path.join(base, 'baselines.json'), 'utf8')));
        expect(result.floors.find(f => f.name === 'min_trades')).toMatchObject({value: 1, pass: false});
        expect(result.floors.find(f => f.name === 'random_entry_baseline').detail)
            .toMatch(/the baselines use 25 random seeds; at least 1000 are needed/);
        expect(result.trials).toMatchObject({family: 'score-test'});
        expect(result.trials.all_trials.started).toBeGreaterThanOrEqual(2);
        expect(result.trials.note).toMatch(/deflated Sharpe ratio/);
        // runTrades (issue #86, the score card writer) returns the trade log the score itself scored, and reading
        // it changes nothing: scoring the same folder again gives a byte-identical result
        const own = S.runTrades(base, options());
        expect(own.check).toMatchObject({name: 'bars_loaded', ok: true});
        const again = S.scoreRun({trades: own.trades, outOfSample: periods});
        expect(again.sample).toEqual(result.sample);
        expect(again.expectancy_r).toBe(result.expectancy_r);
        expect(own.trades.map(t => t.r_multiple)).toEqual([result.expectancy_r]);
        expect(JSON.stringify(S.scoreRunFolder(base, options({costs2xDir: costed})))).toBe(JSON.stringify(result));
    }, 120000);

    test('the command writes score.json and returns 1 for a verified run whose floors fail', async () => {
        const base = await makeRun();
        const costed = await makeRun({broker: DOUBLED});
        const out = [];
        const code = command.main([base, '--costs2x', costed, '--oos',
            `${new Date(s.replayFrom).toISOString()}..${new Date(s.end).toISOString()}`], (m) => out.push(m),
        {trialsDir: trialsDir, reference: null});
        expect(code).toBe(1);
        expect(out[0]).toMatch(/^\[score\] INELIGIBLE: score not defined \(fewer than 2 weekly blocks/);
        expect(out.some(line => /FAIL min_trades: 1 out-of-sample trade/.test(line))).toBe(true);
        expect(out[out.length - 1]).toBe(`[score] Wrote score.json in ${base}`);
        const written = readJson(path.join(base, 'score.json'));
        expect(written).toMatchObject({status: 'ineligible', eligible: false, score: null, version: 1});
        expect(written.floors).toHaveLength(6);
    }, 120000);

    test('without a doubled-cost run the run has an input problem, and the command returns 2', async () => {
        const base = await makeRun();
        const result = S.scoreRunFolder(base, options());
        expect(failedChecks(result)).toEqual(['costs2x_supplied']);
        expect(result.status).toBe('input_error');
        const out = [];
        expect(command.main([base, '--oos', `${new Date(s.replayFrom).toISOString()}..2024-02-01`],
            (m) => out.push(m), {trialsDir: trialsDir, reference: null})).toBe(2);
        expect(out.some(line => /INPUT costs2x_supplied: no doubled-cost run was given/.test(line))).toBe(true);
    }, 120000);

    test('without a declared out-of-sample period it returns 2 too', async () => {
        const base = await makeRun();
        const code = command.main([base], () => {}, {trialsDir: trialsDir, reference: null});
        expect(code).toBe(2);
        expect(failedChecks(readJson(path.join(base, 'score.json')))).toEqual(['out_of_sample_declared',
            'costs2x_supplied']);
    }, 120000);

    test('the command returns 0 for an eligible verdict', () => {
        const spy = jest.spyOn(S, 'scoreRunFolder').mockReturnValue({status: 'eligible', eligible: true, score: 0.3,
            summary: 'ELIGIBLE: fixture', floors: [], checks: [{name: 'x', ok: true}]});
        const target = fs.mkdtempSync(path.join(dir, 'fixture-'));
        const out = [];
        expect(command.main([target, '--oos', '2023-01-01..2024-01-01'], (m) => out.push(m))).toBe(0);
        expect(out[0]).toBe('[score] ELIGIBLE: fixture');
        expect(readJson(path.join(target, 'score.json')).eligible).toBe(true);
        spy.mockRestore();
    });

    describe('what makes a run unverifiable', () => {
        test('an edited ledger fails the hashes, the score is still computed and shown', async () => {
            const base = await makeRun();
            edit(base, 'ledger.json', (ledger) => ledger.slice(0, -1));
            const result = S.scoreRunFolder(base, options());
            expect(checkOf(result, 'run_hashes').ok).toBe(false);
            expect(checkOf(result, 'run_hashes').detail).toMatch(/ledger.json does not match the manifest/);
            expect(result.eligible).toBe(false);
            expect(result.status).toBe('input_error');
        }, 120000);

        test('a trial that is not in the ledger, an abandoned trial and a run with no trial id', async () => {
            const base = await makeRun();
            const manifest = readJson(path.join(base, 'manifest.json'));
            edit(base, 'manifest.json', (m) => Object.assign(m, {trial: Object.assign({}, m.trial,
                {trial_id: 'tr_0000000000000000'})}));
            expect(checkOf(S.scoreRunFolder(base, options()), 'trial_finished').detail)
                .toBe('trial tr_0000000000000000 is not in the ledger');
            edit(base, 'manifest.json', (m) => Object.assign(m, {trial: Object.assign({}, m.trial,
                {trial_id: manifest.trial.trial_id})}));
            expect(checkOf(S.scoreRunFolder(base, options()), 'trial_finished').ok).toBe(true);
            edit(base, 'manifest.json', (m) => {
                delete m.trial;
                return m;
            });
            expect(checkOf(S.scoreRunFolder(base, options()), 'trial_finished').detail)
                .toBe('the run carries no trial id: it was not run through the ledger');
        }, 120000);

        test('a trial record for another run or another trade ledger is no proof for this one', async () => {
            const base = await makeRun();
            const manifest = readJson(path.join(base, 'manifest.json'));
            edit(base, 'manifest.json', (m) => Object.assign(m, {run_id: 'renamed'}));
            expect(checkOf(S.scoreRunFolder(base, options()), 'trial_finished').detail)
                .toMatch(/^the ledger's record of trial tr_\w+ is for a different configuration or run$/);
            edit(base, 'manifest.json', (m) => Object.assign(m, {run_id: manifest.run_id,
                ledger_sha256: 'f'.repeat(64)}));
            expect(checkOf(S.scoreRunFolder(base, options()), 'trial_finished').detail)
                .toMatch(/^the ledger's finished record of trial tr_\w+ holds a different trade ledger hash$/);
        }, 120000);

        test('a deleted decision record fails the hashes', async () => {
            const base = await makeRun();
            fs.rmSync(path.join(base, 'decisions.json'));
            const result = S.scoreRunFolder(base, options());
            expect(checkOf(result, 'run_hashes').detail).toMatch(/^decisions.json does not match the manifest/);
            expect(result.sample.trades_in_log).toBe(1);
        }, 120000);

        test('a finished record cut off the ledger leaves an abandoned trial, and a committed copy shows the cut',
            async () => {
                const isolated = path.join(dir, `trials-${++counter}`);
                const trial = {family: 'score-test', purpose: 'unit test', writer: 'w', trialsDir: isolated, git: GIT};
                const run = await runFromConfig(config(), {out: path.join(dir, 'runs'), runId: `r${++counter}`, trial,
                    report: false});
                baselinesCommand.main([run.dir, '--seeds', '5'], () => {});
                const file = path.join(isolated, 'w.jsonl');
                const full = fs.readFileSync(file, 'utf8');
                const opts = (extra) => ({outOfSample: periods, trialsDir: isolated, reference: null, ...extra});
                expect(checkOf(S.scoreRunFolder(run.dir, opts()), 'trial_finished').ok).toBe(true);
                const lines = full.split('\n').filter(l => l !== '');
                fs.writeFileSync(file, lines.slice(0, -1).join('\n') + '\n');
                const cut = S.scoreRunFolder(run.dir, opts());
                expect(checkOf(cut, 'trial_finished').detail).toMatch(/^trial tr_\w+ is abandoned, not finished$/);
                const against = S.scoreRunFolder(run.dir, opts({reference: {'w.jsonl': full}}));
                expect(checkOf(against, 'trial_ledger_intact').detail)
                    .toBe('the ledger does not extend its committed copy ' +
                        '(w.jsonl has fewer lines than the reference copy)');
                fs.writeFileSync(file, 'not json\n');
                expect(checkOf(S.scoreRunFolder(run.dir, opts()), 'trial_finished').detail)
                    .toMatch(/^the trial ledger does not verify: w\.jsonl: line 1 is not valid JSON/);
            }, 120000);

        test('with no ledger override the committed copy is read from git; failing that, the check fails', async () => {
            const base = await makeRun();
            const read = jest.spyOn(require('../src/backtest/trials'), 'readRefFiles');
            read.mockReturnValueOnce({});
            expect(checkOf(S.scoreRunFolder(base, {outOfSample: periods, trialsDir: undefined}), 'trial_ledger_intact'))
                .toMatchObject({ok: true});
            read.mockImplementationOnce(() => {
                throw new Error('no git here');
            });
            const result = S.scoreRunFolder(base, {outOfSample: periods});
            expect(read).toHaveBeenCalledWith('HEAD');
            expect(S.scoreRunFolder(base).checks.find(c => c.name === 'out_of_sample_declared').ok).toBe(false);
            // Given a ledger folder and no reference, the committed copy is not read from git at all
            const named = S.scoreRunFolder(base, {outOfSample: periods, trialsDir: trialsDir});
            expect(checkOf(named, 'trial_ledger_intact').ok).toBe(true);
            expect(read).toHaveBeenCalledTimes(3);                            // the three calls above, not this one
            expect(checkOf(result, 'trial_ledger_intact').detail)
                .toBe('the committed copy of the ledger cannot be read (no git here)');
            read.mockRestore();
        }, 120000);

        test('with no override the committed holdout log is read from git; failing that, the check fails', async () => {
            const base = await makeRun();
            const git = jest.spyOn(require('child_process'), 'execFileSync');
            git.mockImplementationOnce(() => '');
            const live = S.scoreRunFolder(base, {outOfSample: periods, trialsDir: trialsDir, reference: null});
            expect(git).toHaveBeenCalledWith('git', ['show', 'HEAD:eval/holdout-access.jsonl'],
                expect.objectContaining({encoding: 'utf8'}));
            expect(checkOf(live, 'holdout_untouched').ok).toBe(true);
            git.mockImplementationOnce(() => {
                throw new Error('no git here');
            });
            const broken = S.scoreRunFolder(base, {outOfSample: periods, trialsDir: trialsDir, reference: null});
            expect(checkOf(broken, 'holdout_untouched').detail)
                .toBe('the committed copy of the holdout access log cannot be read (no git here)');
            git.mockRestore();
        }, 120000);

        test('a holdout boundary inside the run, an unreadable boundary and a broken access log', async () => {
            const base = await makeRun();
            const eval1 = fs.mkdtempSync(path.join(dir, 'holdout-'));
            writeJson(path.join(eval1, 'holdout.json'), {holdoutStart: new Date(s.replayFrom + 60000).toISOString(),
                holdoutEnd: null, frozenAt: '2026-12-02'});
            const touched = S.scoreRunFolder(base, options({evalDir: eval1}));
            expect(checkOf(touched, 'holdout_untouched').ok).toBe(false);
            const detail = checkOf(touched, 'holdout_untouched').detail;
            expect(detail).toMatch(/the replay window .* reaches into the holdout/);
            expect(detail).toMatch(/out-of-sample period .* reaches into the/);
            const eval2 = fs.mkdtempSync(path.join(dir, 'holdout-'));
            expect(checkOf(S.scoreRunFolder(base, options({evalDir: eval2})), 'holdout_untouched').detail)
                .toMatch(/^the holdout boundary cannot be read: Holdout config not found/);
            writeJson(path.join(eval2, 'holdout.json'), {holdoutStart: '2030-01-01', holdoutEnd: null,
                frozenAt: '2026-12-02'});
            expect(checkOf(S.scoreRunFolder(base, options({evalDir: eval2})), 'holdout_untouched').ok).toBe(true);
            fs.writeFileSync(path.join(eval2, 'holdout-access.jsonl'), 'garbage\n');
            expect(checkOf(S.scoreRunFolder(base, options({evalDir: eval2})), 'holdout_untouched').detail)
                .toBe('the holdout access log does not verify (line 1 is not valid JSON)');
            // a run whose window ends exactly at the boundary has not touched it (the end is exclusive)
            writeJson(path.join(eval2, 'holdout.json'), {holdoutStart: new Date(s.end).toISOString(),
                holdoutEnd: null, frozenAt: '2026-12-02'});
            fs.writeFileSync(path.join(eval2, 'holdout-access.jsonl'), '');
            expect(checkOf(S.scoreRunFolder(base, options({evalDir: eval2})), 'holdout_untouched').ok).toBe(true);
            // a log with lines cut off its end no longer extends the committed copy
            const entry = (n, prev) => JSON.stringify({seq: n, time: '2026-01-01T00:00:00.000Z', approvalId: `a${n}`,
                purpose: 'gonogo', from: null, to: null, holdoutStart: '2030-01-01T00:00:00.000Z',
                commit: 'a'.repeat(40), readCount: n, repeat: n > 1, prev: prev});
            const GENESIS = '0'.repeat(64);
            const first = entry(1, GENESIS);
            const second = entry(2, crypto.createHash('sha256').update(first).digest('hex'));
            fs.writeFileSync(path.join(eval2, 'holdout-access.jsonl'), `${first}\n`);
            writeJson(path.join(eval2, 'holdout.json'), {holdoutStart: '2030-01-01', holdoutEnd: null,
                frozenAt: '2026-12-02'});
            const cut = S.scoreRunFolder(base, options({evalDir: eval2, holdoutReference: `${first}\n${second}\n`}));
            expect(checkOf(cut, 'holdout_untouched').detail)
                .toBe('the holdout access log does not verify (log has fewer lines than the reference copy)');
            const kept = S.scoreRunFolder(base, options({evalDir: eval2, holdoutReference: `${first}\n`}));
            expect(checkOf(kept, 'holdout_untouched').ok).toBe(true);
            // a closed holdout window before the run does not overlap it either
            writeJson(path.join(eval2, 'holdout.json'), {holdoutStart: '2010-01-01', holdoutEnd: '2011-01-01',
                frozenAt: '2026-12-02'});
            expect(checkOf(S.scoreRunFolder(base, options({evalDir: eval2})), 'holdout_untouched').ok).toBe(true);
        }, 120000);

        test('periods outside the run window are refused, including one that reaches the real holdout', async () => {
            const base = await makeRun();
            const wide = [{from_ms: s.replayFrom - 86400000, to_ms: s.end}];
            const result = S.scoreRunFolder(base, options({outOfSample: wide}));
            expect(checkOf(result, 'out_of_sample_inside_run').detail)
                .toMatch(/^1 out-of-sample period\(s\) reach outside the run's replay window/);
            const late = [{from_ms: s.replayFrom, to_ms: Date.UTC(2026, 5, 1)}];
            const touched = S.scoreRunFolder(base, options({outOfSample: late}));
            expect(checkOf(touched, 'holdout_untouched').ok).toBe(false);
            expect(checkOf(touched, 'out_of_sample_inside_run').ok).toBe(false);
        }, 120000);

        test('baselines that are missing, unreadable or from another run do not count', async () => {
            const base = await makeRun();
            const file = path.join(base, 'baselines.json');
            const text = fs.readFileSync(file, 'utf8');
            const other = JSON.parse(text);
            other.run_id = 'someone-elses-run';
            writeJson(file, other);
            const mismatch = S.scoreRunFolder(base, options());
            expect(checkOf(mismatch, 'baselines_match_run')).toMatchObject({ok: false,
                detail: 'baselines.json was made from a different run (run id, config or ledger hash differ)'});
            expect(mismatch.floors.find(f => f.name === 'random_entry_baseline').detail)
                .toBe('no baselines supplied');
            fs.writeFileSync(file, '{broken');
            expect(checkOf(S.scoreRunFolder(base, options()), 'baselines_present').detail)
                .toBe('baselines.json is not valid JSON');
            fs.rmSync(file);
            expect(checkOf(S.scoreRunFolder(base, options()), 'baselines_present').detail)
                .toMatch(/^no baselines.json in the run folder: run npm run backtest:baselines on it first/);
        }, 120000);

        test('metrics.json, when present, must describe the run', async () => {
            const base = await makeRun();
            generateReport(base);
            expect(checkOf(S.scoreRunFolder(base, options()), 'metrics_match_trade_log').ok).toBe(true);
            edit(base, 'metrics.json', (m) => Object.assign(m, {sample: Object.assign({}, m.sample, {trades: 7})}));
            expect(checkOf(S.scoreRunFolder(base, options()), 'metrics_match_trade_log').ok).toBe(false);
            fs.writeFileSync(path.join(base, 'metrics.json'), '{broken');
            expect(checkOf(S.scoreRunFolder(base, options()), 'metrics_readable').ok).toBe(false);
        }, 120000);

        test('bars that cannot be read, or are empty, fail the run: an open trade could be hidden', async () => {
            const base = await makeRun();
            const gone = S.scoreRunFolder(base, options({loadHistory: () => {
                throw new Error('bars gone');
            }}));
            expect(checkOf(gone, 'bars_loaded')).toMatchObject({ok: false});
            expect(checkOf(gone, 'bars_loaded').detail).toMatch(/^the 1-minute bars could not be read \(bars gone\): /);
            expect(gone.eligible).toBe(false);
            expect(gone.status).toBe('input_error');
            expect(gone.sample.trades_in_log).toBe(1);
            const empty = S.scoreRunFolder(base, options({loadHistory: () => ({length: 0})}));
            expect(checkOf(empty, 'bars_loaded').detail).toMatch(/^the replay window holds no 1-minute bars: /);
            expect(checkOf(S.scoreRunFolder(base, options()), 'bars_loaded').ok).toBe(true);
        }, 120000);

        test('a run window that is not a valid pair of dates fails the holdout and window checks', async () => {
            const base = await makeRun();
            for (const [key, value] of [['from', 'not a date'], ['to', undefined]]) {
                const copy = path.join(dir, `bad-window-${key}`);
                fs.cpSync(base, copy, {recursive: true});
                edit(copy, 'manifest.json', (m) => Object.assign(m, {config: Object.assign({}, m.config,
                    {[key]: value})}));
                const result = S.scoreRunFolder(copy, options());
                expect(checkOf(result, 'holdout_untouched').ok).toBe(false);
                expect(checkOf(result, 'holdout_untouched').detail).toMatch(/not a valid pair of dates in order/);
                expect(checkOf(result, 'out_of_sample_inside_run').ok).toBe(false);
                expect(result.eligible).toBe(false);
            }
            const copy = path.join(dir, 'reversed-window');
            fs.cpSync(base, copy, {recursive: true});
            edit(copy, 'manifest.json', (m) => Object.assign(m, {config: Object.assign({}, m.config,
                {from: m.config.to, to: m.config.from})}));
            expect(checkOf(S.scoreRunFolder(copy, options()), 'out_of_sample_inside_run').ok).toBe(false);
        }, 120000);

        test('a run that names no family is an input error', async () => {
            const base = await makeRun();
            edit(base, 'manifest.json', (m) => Object.assign(m, {trial: Object.assign({}, m.trial,
                {family: undefined})}));
            const result = S.scoreRunFolder(base, options());
            expect(checkOf(result, 'trial_family_recorded')).toMatchObject({ok: false});
            expect(result.trials).toBeNull();
            expect(result.status).toBe('input_error');
        }, 120000);

        test('every verdict says the score is not adjusted for the tries behind it, with their number', async () => {
            const base = await makeRun();
            const result = S.scoreRunFolder(base, options());
            const notice = new RegExp('^Not adjusted for selection: family score-test has \\d+ trial\\(s\\) in ' +
                'the ledger, \\d+ in all\\.$');
            expect(result.warnings.some(w => notice.test(w))).toBe(true);
            expect(result.summary).toMatch(/Not adjusted for selection: family score-test has \d+ trial/);
        }, 120000);

    });

    describe('what makes a doubled-cost run the wrong run', () => {
        test('costs that are not exactly doubled are named', async () => {
            const base = await makeRun();
            const wrong = await makeRun({broker: Object.assign({}, DOUBLED, {slippageTicks: 3})});
            const result = S.scoreRunFolder(base, options({costs2xDir: wrong}));
            expect(checkOf(result, 'costs_doubled_config').ok).toBe(false);
            expect(checkOf(result, 'costs_doubled_config').detail).toBe('slippageTicks is 3, expected 4 (2 x 2)');
            expect(result.eligible).toBe(false);
            const same = S.scoreRunFolder(base, options({costs2xDir: base}));
            expect(checkOf(same, 'costs_doubled_config').detail).toMatch(/makerFee is 0.0001, expected 0.0002/);
        }, 120000);

        test('a run that differs in more than its costs is refused', async () => {
            const base = await makeRun();
            const other = await makeRun({broker: DOUBLED, contextRules: 'spec'});
            const result = S.scoreRunFolder(base, options({costs2xDir: other}));
            expect(checkOf(result, 'costs_doubled_config').detail).toMatch(/differs from the base run in more than/);
        }, 120000);

        test('a doubled-cost run that is itself unverified spoils the verdict, with its own prefixed checks',
            async () => {
                const base = await makeRun();
                const costed = await makeRun({broker: DOUBLED});
                edit(costed, 'requests.json', (r) => r.slice(0, -1));
                const result = S.scoreRunFolder(base, options({costs2xDir: costed}));
                expect(checkOf(result, 'costs2x_run_hashes').ok).toBe(false);
                expect(checkOf(result, 'run_hashes').ok).toBe(true);
                expect(result.status).toBe('input_error');
            }, 120000);

        test('the cost doubling is read from the instrument fees when the config names none', () => {
            const cfg = (broker) => Object.assign({}, config(), {broker});
            const a = cfg({fillRule: 'trade_through', slippageTicks: 1});
            const spec = require('../src/backtest/baselines').costSettings(a);
            const b = cfg({fillRule: 'trade_through', slippageTicks: 2, makerFee: spec.makerFee * 2,
                takerFee: spec.takerFee * 2, fundingRate8h: 0});
            expect(S.costsDoubledCheck(a, b, 2)).toMatchObject({ok: true});
            const bad = S.costsDoubledCheck(a, cfg({fillRule: 'touch', slippageTicks: 2, makerFee: spec.makerFee * 2,
                takerFee: spec.takerFee * 2, fundingRate8h: 0}), 2);
            expect(bad.detail).toBe('fillRule differs (trade_through against touch)');
            const unresolved = S.costsDoubledCheck(cfg({fillRule: 'bogus'}), cfg({fillRule: 'bogus'}), 2);
            expect(unresolved.ok).toBe(false);
            expect(unresolved.detail).toMatch(/^the cost settings cannot be resolved: /);
        });
    });

    describe('a run folder that cannot be read', () => {
        test('writes an ineligible score.json instead of leaving an old verdict, and fails the command', async () => {
            const base = await makeRun();
            writeJson(path.join(base, 'score.json'), {eligible: true, status: 'eligible', stale: true});
            fs.rmSync(path.join(base, 'ledger.json'));
            const argv = [base, '--oos', '2024-01-10..2024-01-11'];
            expect(() => command.main(argv, () => {}, {trialsDir, reference: null}))
                .toThrow(/Cannot read the run folder/);
            expect(readJson(path.join(base, 'score.json'))).toMatchObject({eligible: false, score: null,
                status: 'input_error', error: expect.stringMatching(/^Cannot read the run folder/)});
        }, 120000);

        test('a bad argument beside a run folder overwrites its old verdict', async () => {
            const base = await makeRun();
            writeJson(path.join(base, 'score.json'), {eligible: true, status: 'eligible', stale: true});
            const badDate = [base, '--oos', '2022-13-01..2023-01-01'];
            expect(() => command.main(badDate, () => {})).toThrow(/must be a UTC date/);
            expect(readJson(path.join(base, 'score.json'))).toMatchObject({eligible: false, status: 'input_error'});
            writeJson(path.join(base, 'score.json'), {eligible: true, stale: true});
            expect(() => command.main([base, '--bogus'], () => {})).toThrow(/Unknown argument/);
            expect(readJson(path.join(base, 'score.json')).eligible).toBe(false);
            // the doubled-cost folder named first is not the run folder: only the real one is overwritten
            const costed = await makeRun({broker: DOUBLED});
            writeJson(path.join(base, 'score.json'), {eligible: true, stale: true});
            expect(() => command.main(['--costs2x', costed, base, '--oos', 'bad'], () => {})).toThrow(S.ScoreError);
            expect(readJson(path.join(base, 'score.json')).eligible).toBe(false);
            expect(fs.existsSync(path.join(costed, 'score.json'))).toBe(false);
            // a folder with no manifest still gets the failure verdict; a missing one is left alone
            const bare = fs.mkdtempSync(path.join(dir, 'bare-'));
            writeJson(path.join(bare, 'score.json'), {eligible: true, stale: true});
            expect(() => command.main([bare, '--bogus'], () => {})).toThrow(/Unknown argument/);
            expect(readJson(path.join(bare, 'score.json')).eligible).toBe(false);
            expect(() => command.main([path.join(dir, 'absent'), '--bogus'], () => {})).toThrow(/Unknown argument/);
            // a folder that cannot be written does not hide the argument error
            const locked = fs.mkdtempSync(path.join(dir, 'locked-'));
            fs.mkdirSync(path.join(locked, 'score.json'));
            expect(() => command.main([locked, '--bogus'], () => {})).toThrow(/Unknown argument/);
            // no run folder named: nothing is written anywhere
            expect(() => command.main(['--bogus'], () => {})).toThrow(/Unknown argument/);
        }, 120000);

        test('an unfinished run, and a folder that does not exist', () => {
            const unfinished = fs.mkdtempSync(path.join(dir, 'unfinished-'));
            writeJson(path.join(unfinished, 'manifest.json'), {});
            writeJson(path.join(unfinished, 'ledger.json'), []);
            writeJson(path.join(unfinished, 'requests.json'), []);
            expect(() => S.scoreRunFolder(unfinished, options())).toThrow(/is not a finished run/);
            const missing = path.join(dir, 'nowhere');
            expect(() => command.main([missing, '--oos', '2024-01-10..2024-01-11'], () => {})).toThrow(S.ScoreError);
            expect(fs.existsSync(path.join(missing, 'score.json'))).toBe(false);
        });
    });
});

describe('the command line', () => {
    test('parses a folder, repeated periods and the doubled-cost folder', () => {
        const args = command.parseArgs(['runs/a', '--oos', '2023-01-01..2023-07-01', '--oos', '2024-01-01..2024-02-01',
            '--costs2x', 'runs/b']);
        expect(args).toMatchObject({runDir: 'runs/a', costs2xDir: 'runs/b'});
        expect(args.outOfSample).toEqual([{from_ms: Date.UTC(2023, 0, 1), to_ms: Date.UTC(2023, 6, 1)},
            {from_ms: Date.UTC(2024, 0, 1), to_ms: Date.UTC(2024, 1, 1)}]);
    });

    test.each([
        [['a', 'b'], /Only one run folder is accepted/],
        [['a', '--bogus'], /Unknown argument --bogus/],
        [['a', '--oos'], /--oos needs FROM\.\.TO/],
        [['a', '--costs2x'], /--costs2x needs a run folder/],
        [['a', '--oos', '2024-02-01..2024-01-01'], /ends before it starts/],
    ])('refuses %p', (argv, message) => {
        expect(() => command.parseArgs(argv)).toThrow(message);
    });

    test('prints the usage for --help and refuses a call with no folder', () => {
        const out = [];
        expect(command.main(['--help'], (m) => out.push(m))).toBe(0);
        expect(out[0]).toMatch(/^Usage: npm run eval:score -- <run folder> --oos FROM\.\.TO/);
        expect(() => command.main([], () => {})).toThrow(/^Usage: /);
    });
});
