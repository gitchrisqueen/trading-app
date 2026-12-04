/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The backtest command and the trial ledger together (issue #82, docs/eval-trials.md): a run cannot return a
 * result unless its trial was written first. The data is the synthetic scenario in a temporary folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

jest.mock('../src/backtest/runner', () => {
    const actual = jest.requireActual('../src/backtest/runner');
    return Object.assign({}, actual, {runBacktest: jest.fn(actual.runBacktest)});
});

const runner = require('../src/backtest/runner');
const trials = require('../src/backtest/trials');
const SimBroker = require('../src/backtest/simbroker');
const {main, parseArgs, normaliseConfig, runFromConfig, resolveCosts, portableConfig} =
    require('../scripts/backtest/run');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {scenario, warmupSentinel, TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

let dir;
let manifestPath;
let s;
let counter = 0;
let trialsDir;
let out;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trials-run-'));
    s = scenario();
    const bars = [warmupSentinel(s.replayFrom)].concat(s.bars);
    const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
        .join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'scenario.csv'), csv);
    manifestPath = path.join(dir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
        resolution: '1',
        files: {'scenario.csv': {rows: bars.length, sha256: sha256(csv), from_ms: bars[0].time,
            to_ms: bars[bars.length - 1].time}},
    }));
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

beforeEach(() => {
    counter++;
    trialsDir = path.join(dir, `trials-${counter}`);
    out = path.join(dir, `runs-${counter}`);
});

const spies = [];
const spy = (object, name) => {
    const mock = jest.spyOn(object, name);
    spies.push(mock);
    return mock;
};

afterEach(() => {
    while (spies.length) spies.pop().mockRestore();
    runner.runBacktest.mockClear();
});

function config(extra = {}) {
    return normaliseConfig(Object.assign({
        instrument: 'BTC-PERPETUAL',
        data: {manifest: manifestPath},
        from: new Date(s.replayFrom).toISOString(),
        to: new Date(s.end).toISOString(),
        timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquityBTC: 1,
        contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra));
}

function trial(extra) {
    return Object.assign({family: 'zone-baseline', purpose: 'unit test', writer: 'w', trialsDir: trialsDir,
        git: CLEAN}, extra);
}

let tick = 0;
const now = () => new Date(Date.UTC(2026, 11, 3, 12, 0, tick++));

function run(cfg, extra) {
    return runFromConfig(cfg, Object.assign({out: out, runId: `r${tick}`, trial: trial(), now: now}, extra));
}

function records() {
    const file = path.join(trialsDir, 'w.jsonl');
    return fs.existsSync(file) ?
        fs.readFileSync(file, 'utf8').split('\n').filter(l => l !== '').map(l => JSON.parse(l)) : [];
}

describe('a run and its trial', () => {
    test('the started record is on disk before the replay begins', async () => {
        let seen = null;
        runner.runBacktest.mockImplementationOnce(() => {
            seen = records();
            throw new Error('replay stub');
        });
        await expect(run(config(), {runId: 'a'})).rejects.toThrow('replay stub');
        expect(seen).toHaveLength(1);
        expect(seen[0]).toMatchObject({stage: 'started', family: 'zone-baseline', run_id: 'a'});
    });

    test('a replay that throws leaves a started and a failed record, and error.json names the trial', async () => {
        runner.runBacktest.mockImplementationOnce(() => {
            throw new RangeError('replay stub');
        });
        await expect(run(config(), {runId: 'b'})).rejects.toThrow('replay stub');
        const recs = records();
        expect(recs.map(r => r.stage)).toEqual(['started', 'failed']);
        expect(recs[1]).toMatchObject({trial_id: recs[0].trial_id,
            error: {name: 'RangeError', message: 'replay stub'}});
        const failure = JSON.parse(fs.readFileSync(path.join(out, 'b', 'error.json'), 'utf8'));
        expect(failure.trial).toMatchObject({trial_id: recs[0].trial_id, writer: 'w', family: 'zone-baseline'});
        expect(trials.loadLedgers(trialsDir).ok).toBe(true);
    });

    test('a refused range (the holdout) is a failed trial: it was started', async () => {
        await expect(run(config({from: '2025-11-30', to: '2025-12-02'}), {runId: 'h'}))
            .rejects.toMatchObject({name: 'HoldoutError'});
        expect(records().map(r => r.stage)).toEqual(['started', 'failed']);
    });

    test('a finished run writes a finished record with the ledger hash, the wall time and the metrics', async () => {
        const {manifest, dir: runDir} = await run(config(), {runId: 'ok'});
        const recs = records();
        expect(recs.map(r => r.stage)).toEqual(['started', 'finished']);
        expect(recs[1]).toMatchObject({trial_id: recs[0].trial_id, ledger_sha256: manifest.ledger_sha256,
            // 3 order requests: since #179 the sell queued in its supply zone is a missed limit entry, not a 4th
            summary: {bars_replayed: 5, fills: 2, order_requests: 3}});
        expect(recs[1].wall_seconds).toBeGreaterThanOrEqual(0);
        expect(recs[1].metrics).toMatchObject({n_trades: expect.any(Number),
            r_sha256: expect.stringMatching(/^[0-9a-f]{64}$/)});
        expect(recs[1].metrics.weekly_r.values.length).toBeGreaterThan(0);
        expect(manifest.trial).toEqual({trial_id: recs[0].trial_id, writer: 'w', family: 'zone-baseline'});
        const onDisk = JSON.parse(fs.readFileSync(path.join(runDir, 'manifest.json'), 'utf8'));
        expect(onDisk.trial.trial_id).toBe(recs[0].trial_id);
        expect(fs.existsSync(path.join(runDir, 'metrics.json'))).toBe(true);
    });

    test('the finished record carries the halt of the run result, and null when the run was not halted (#245)', async () => {
        const halt = {kind: 'drawdown', limit: 'drawdown', at: '2025-01-21T08:00:00.000Z', last_fill_at: null,
            equity: 0.84, high_water: 1, currency: 'BTC', drawdown_pct: 16, measured: '16.00%',
            threshold: '15.00%', reason: null};
        runner.runBacktest.mockImplementationOnce(async (options) => Object.assign(
            {}, await jest.requireActual('../src/backtest/runner').runBacktest(options), {halt}));
        await run(config(), {runId: 'halted'});
        await run(config(), {runId: 'unhalted'});
        const finished = records().filter(r => r.stage === 'finished');
        expect(finished.map(r => r.halt)).toEqual([halt, null]);
        expect(trials.loadLedgers(trialsDir).ok).toBe(true);
    });

    test('the started record holds the config, the engine parameters, the costs and the data hashes', async () => {
        const cfg = config({contextRules: 'legacy', sizingMode: 'legacy',
            broker: {slippageTicks: 3, takerFee: 0.0004}});
        await run(cfg, {runId: 'full'});
        const rec = records()[0];
        // The path is stored relative to the data root (the folder of the manifest); the hash is of the config as run
        const stored = Object.assign({}, cfg, {data: {manifest: 'manifest.json'}});
        expect(rec).toMatchObject({
            family: 'zone-baseline', purpose: 'unit test', config: stored, config_hash: sha256(JSON.stringify(cfg)),
            instrument: 'BTC-PERPETUAL', venue: 'deribit', from: cfg.from, to: cfg.to, timeframe_preset: 'custom',
            timeframes: cfg.timeframes, git: {commit: CLEAN.commit, dirty: false, allow_dirty: false},
        });
        // every mode switch, and the defaults that were not set, are written out
        expect(rec.params).toMatchObject({contextRules: 'legacy', sizingMode: 'legacy', riskPct: 0.01,
            minRewardRiskRatio: 3});
        expect(rec.costs.broker).toEqual({fillRule: 'trade_through', penetrateTicks: 2, slippageTicks: 3,
            sameBarMode: 'pessimistic', restingGapFill: 'limit', makerFee: null, takerFee: 0.0004, fundingRate8h: 0});
        expect(rec.costs.instrument_spec.name).toBe('BTC-PERPETUAL');
        expect(rec.data.manifest_sha256).toBe(sha256(fs.readFileSync(manifestPath)));
        expect(Object.keys(rec.data.files)).toEqual(['scenario.csv']);
    });

    test('the engine gets exactly the parameters the record holds, every mode switch included', async () => {
        const cfg = config({contextRules: 'legacy', zoneDetection: 'legacy', freshnessRules: 'legacy',
            scoringRules: 'legacy', sizingMode: 'legacy'});
        await run(cfg, {runId: 'sw'});
        const given = runner.runBacktest.mock.calls[0][0].params;
        expect(Object.keys(given).sort()).toEqual(['contextRules', 'entryMode', 'exitPlan', 'exitRules',
            'freshnessRules', 'instrument', 'marketSetup', 'scoreMode', 'scoringRules', 'sizingMode', 'stopBufferAtr',
            'stopBufferTicks', 'trailMode', 'zoneDetection']);
        const rec = records()[0];
        for (const key of Object.keys(given)) expect(rec.params[key]).toBe(given[key]);
        expect(rec.params).toMatchObject({contextRules: 'legacy', zoneDetection: 'legacy', scoringRules: 'legacy',
            sizingMode: 'legacy'});
    });

    test('the timeframe preset is named when the timeframes are a preset', async () => {
        await run(config({timeframes: 'daily'}), {runId: 'p'}).catch(() => {});
        expect(records()[0].timeframe_preset).toBe('daily');
    });

    test('the parameter hash ignores the range and the data, and changes with every setting', async () => {
        const base = config();
        const later = config({from: new Date(s.replayFrom - 24 * 3600000).toISOString()});
        const variants = [config({sizingMode: 'legacy'}),
            config({broker: {fillRule: 'trade_through', slippageTicks: 3}}), config({timeframes: 'hourly'})];
        await run(base, {runId: 'p0'});
        await run(later, {runId: 'p1'}).catch(() => {});                    // too little warm-up data: a failed trial
        for (let i = 0; i < variants.length; i++) await run(variants[i], {runId: `v${i}`}).catch(() => {});
        const recs = records().filter(r => r.stage === 'started');
        expect(recs).toHaveLength(5);
        expect(recs[1].config_hash).not.toBe(recs[0].config_hash);
        expect(recs[1].param_hash).toBe(recs[0].param_hash);
        const hashes = new Set(recs.map(r => r.param_hash));
        expect(hashes.size).toBe(4);
    });

    test('the default costs in a trial record are the ones SimBroker applies', () => {
        const costs = resolveCosts(config({broker: {}})).broker;
        const broker = new SimBroker({});
        expect(costs).toMatchObject({fillRule: broker.fillRule, penetrateTicks: broker.penetrateTicks,
            slippageTicks: broker.slippageTicks, sameBarMode: broker.sameBarMode,
            restingGapFill: broker.restingGapFill});
        expect(costs.fundingRate8h).toBe(0);
    });

    test('--no-report leaves the metrics out and says why', async () => {
        await run(config(), {runId: 'nr', report: false});
        const fin = records()[1];
        expect(fin.metrics).toBeNull();
        expect(fin.metrics_error).toMatch(/report skipped/);
    });

    test('a report that fails does not fail the trial: finished, with the error recorded', async () => {
        const report = require('../src/backtest/report');
        spy(report, 'generateReport').mockImplementation(() => {
            throw new Error('no bars');
        });
        await run(config(), {runId: 'bad-report'});
        const fin = records()[1];
        expect(fin).toMatchObject({stage: 'finished', metrics: null, metrics_error: 'Error: no bars'});
    });
});

describe('what a run refuses', () => {
    test('a run without a trial is refused: there is no way to turn the ledger off', async () => {
        await expect(runFromConfig(config(), {out: out, runId: 'x'})).rejects.toMatchObject({code: 'NO_TRIAL'});
        expect(fs.existsSync(out)).toBe(false);
        expect(runner.runBacktest).not.toHaveBeenCalled();
    });

    test.each([[undefined], [''], ['Not A Family']])('family %j: refused before any write', async (f) => {
        await expect(run(config(), {trial: trial({family: f})})).rejects.toMatchObject({name: 'TrialError'});
        expect(fs.existsSync(out)).toBe(false);
        expect(fs.existsSync(trialsDir)).toBe(false);
        expect(runner.runBacktest).not.toHaveBeenCalled();
    });

    test('the command refuses a config without a family, and takes it from the config file', async () => {
        const cfgPath = path.join(dir, `config-${counter}.json`);
        const raw = {instrument: 'BTC-PERPETUAL', data: {manifest: manifestPath}, from: config().from, to: config().to,
            timeframes: TIMEFRAMES, contextRules: 'legacy', ...ZONE_LINE_EXITS};
        fs.writeFileSync(cfgPath, JSON.stringify(raw));
        await expect(main(['--config', cfgPath, '--out', out, '--quiet'], {trial: {trialsDir: trialsDir, git: CLEAN,
            writer: 'w'}})).rejects.toMatchObject({code: 'NO_FAMILY'});
        const labelled = Object.assign({family: 'zone-baseline', purpose: 'from the file'}, raw);
        fs.writeFileSync(cfgPath, JSON.stringify(labelled));
        const log = spy(console, 'log').mockImplementation(() => {});
        await expect(main(['--config', cfgPath, '--out', out, '--run-id', 'm', '--quiet', '--no-report'],
            {trial: {trialsDir: trialsDir, git: CLEAN, writer: 'w'}})).resolves.toBe(0);
        expect(records()[0]).toMatchObject({family: 'zone-baseline', purpose: 'from the file'});
        expect(log.mock.calls[0][0]).toMatch(/trial tr_[0-9a-f]{16}$/);
        // family and purpose are trial labels, not engine settings: they are not in the config or its hash
        expect(records()[0].config).not.toHaveProperty('family');
        expect(records()[0].config_hash).toBe(sha256(JSON.stringify(config({contextRules: 'legacy',
            timeframes: TIMEFRAMES, broker: {}}))));
    });

    test('a tampered ledger refuses the run before a folder is made', async () => {
        await run(config(), {runId: 't1'});
        const file = path.join(trialsDir, 'w.jsonl');
        const text = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, text.replace('"purpose":"unit test"', '"purpose":"edited"'));
        await expect(run(config(), {runId: 't2'})).rejects.toMatchObject({code: 'LEDGER_BROKEN'});
        expect(fs.existsSync(path.join(out, 't2'))).toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe(text.replace('"purpose":"unit test"', '"purpose":"edited"'));
    });

    test('a truncated ledger is refused when it no longer extends the committed copy', async () => {
        await run(config(), {runId: 'c1'});
        await run(config({sizingMode: 'legacy'}), {runId: 'c2'});
        const file = path.join(trialsDir, 'w.jsonl');
        const committed = {'w.jsonl': fs.readFileSync(file, 'utf8')};
        const lines = committed['w.jsonl'].split('\n').filter(l => l !== '');
        fs.writeFileSync(file, lines.slice(0, 2).join('\n') + '\n');
        expect(trials.loadLedgers(trialsDir).ok).toBe(true);                // a shorter chain still verifies ...
        await expect(run(config(), {runId: 'c3', trial: trial({reference: committed})}))
            .rejects.toMatchObject({code: 'LEDGER_BROKEN'});                // ... but not against the committed copy
        expect(fs.existsSync(path.join(out, 'c3'))).toBe(false);
    });

    test('a dirty tree is refused unless --allow-dirty, which is recorded in the trial', async () => {
        const dirty = Object.assign({}, CLEAN, {dirty: true, dirty_count: 1, dirty_paths: ['src/x.js'],
            dirty_sha256: sha256('d')});
        await expect(run(config(), {runId: 'd1', trial: trial({git: dirty})}))
            .rejects.toMatchObject({code: 'DIRTY_TREE'});
        expect(fs.existsSync(path.join(out, 'd1'))).toBe(false);
        expect(records()).toEqual([]);
        await run(config(), {runId: 'd2', trial: trial({git: dirty, allowDirty: true})});
        expect(records()[0].git).toMatchObject({dirty: true, allow_dirty: true, dirty_paths: ['src/x.js']});
        expect(parseArgs(['--allow-dirty', '--writer', 'agent-a', '--no-report']))
            .toEqual({out: 'runs', quiet: false, allowDirty: true, writer: 'agent-a', report: false});
    });

    test('a refused run id or a run folder that exists is not a trial', async () => {
        await expect(run(config(), {runId: 'a b'})).rejects.toThrow(/Run id/);
        expect(fs.existsSync(trialsDir)).toBe(false);
        await run(config(), {runId: 'once'});
        await expect(run(config({sizingMode: 'legacy'}), {runId: 'once'})).rejects.toThrow(/already exists/);
        expect(records().map(r => r.stage)).toEqual(['started', 'finished']);
    });

    test('an unreadable data manifest is refused before any record is written', async () => {
        const cfg = config({data: {manifest: path.join(dir, 'no-such-manifest.json')}});
        await expect(run(cfg, {runId: 'nm'})).rejects.toThrow(/no-such-manifest/);
        expect(fs.existsSync(trialsDir)).toBe(false);
    });
});

describe('local paths (issue #147)', () => {
    const repoRoot = path.resolve(__dirname, '..');

    test('a run given an absolute manifest path stores it relative to the data root, and no record holds the folder',
        async () => {
            await run(config(), {runId: 'lp1'});
            const text = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8');
            expect(records()[0].config.data).toEqual({manifest: 'manifest.json'});
            expect(text).not.toContain(dir);
            expect(trials.findLocalPathRecords(trials.loadLedgers(trialsDir))).toEqual([]);
        });

    test('portableConfig: repo paths become repo-relative, other absolute paths relative to the data root', () => {
        const abs = (...p) => path.join(path.sep, 'srv', 'x', ...p);
        const base = {data: {manifest: abs('data', 'v', '1', 'manifest.json')},
            fundingHistory: abs('data', 'v', 'f.csv')};
        // the deepest folder that holds both files is the data root
        expect(portableConfig(base)).toMatchObject({data: {manifest: '1/manifest.json'}, fundingHistory: 'f.csv'});
        // an explicit data root wins
        expect(portableConfig(base, abs('data'))).toMatchObject({data: {manifest: 'v/1/manifest.json'},
            fundingHistory: 'v/f.csv'});
        // a path outside the given data root stays absolute, so the ledger refuses it
        expect(portableConfig(base, abs('data', 'v', '1')).fundingHistory).toBe(abs('data', 'v', 'f.csv'));
        // a path in the repo is repo-relative; a relative path is kept as it is
        const inRepo = {data: {manifest: path.join(repoRoot, 'data', 'm.json')}, fundingHistory: 'data/f.csv'};
        expect(portableConfig(inRepo)).toMatchObject({data: {manifest: 'data/m.json'}, fundingHistory: 'data/f.csv'});
        expect(portableConfig({data: {manifest: 'a/m.json'}}).fundingHistory).toBeUndefined();
        // the input is not changed
        expect(base.data.manifest).toBe(abs('data', 'v', '1', 'manifest.json'));
    });

    test('a purpose that holds a home-directory path is refused before a folder or a record is made', async () => {
        await expect(run(config(), {runId: 'lp2', trial: trial({purpose: 'data in /home/someone/data/x'})}))
            .rejects.toMatchObject({name: 'TrialError', code: 'LOCAL_PATH'});
        expect(fs.existsSync(out)).toBe(false);
        expect(fs.existsSync(trialsDir)).toBe(false);
        expect(runner.runBacktest).not.toHaveBeenCalled();
    });

    test('a data file outside the data root is refused with the field named, and the run makes no result', async () => {
        const cfg = config();
        const elsewhere = Object.assign({}, cfg, {data: {manifest: manifestPath}});
        await expect(run(elsewhere, {runId: 'lp3', trial: trial({dataRoot: path.join(dir, 'not-here')})}))
            .rejects.toThrow(/input\.config\.data\.manifest \(absolute-path\)/);
        expect(fs.existsSync(path.join(out, 'lp3'))).toBe(false);
        expect(fs.existsSync(trialsDir)).toBe(false);
        expect(runner.runBacktest).not.toHaveBeenCalled();
    });

    test('a path in an error message is replaced in the failed record, not refused', async () => {
        runner.runBacktest.mockImplementationOnce(() => {
            throw new Error(`cannot read ${manifestPath} or /home/someone/x.csv or ` +
                `${path.join(repoRoot, 'data', 'y.csv')}`);
        });
        await expect(run(config(), {runId: 'lp4'})).rejects.toThrow(/cannot read/);
        const recs = records();
        expect(recs.map(r => r.stage)).toEqual(['started', 'failed']);
        expect(recs[1].error.message).toBe('cannot read <local-path> or <local-path> or data/y.csv');
        // the run folder's own error.json is local and git-ignored: it keeps the full text
        const failure = JSON.parse(fs.readFileSync(path.join(out, 'lp4', 'error.json'), 'utf8'));
        expect(failure.error.message).toContain(manifestPath);
    });

    test('a report error with a path is replaced in the finished record', async () => {
        const report = require('../src/backtest/report');
        spy(report, 'generateReport').mockImplementation(() => {
            throw new Error(`no ledger at ${path.join(dir, 'gone', 'ledger.json')}`);
        });
        await run(config(), {runId: 'lp5'});
        expect(records()[1]).toMatchObject({stage: 'finished', metrics: null,
            metrics_error: 'Error: no ledger at <local-path>'});
    });
});

describe('repeats, abandoned trials and run folders', () => {
    test('running the same config on the same commit again is recorded as a repeat', async () => {
        await run(config(), {runId: 'q1'});
        await run(config(), {runId: 'q2'});
        await run(config({sizingMode: 'legacy'}), {runId: 'q3'});
        const starts = records().filter(r => r.stage === 'started');
        expect(starts[1].repeat_of).toBe(starts[0].trial_id);
        expect(starts[2].repeat_of).toBeNull();
        const counts = trials.countTrials(trials.buildTrials(trials.loadLedgers(trialsDir)));
        expect(counts.overall).toMatchObject({started: 3, finished: 3, repeats: 1, new_trials: 2, param_sets: 2});
        // same config, same data, same code: the same results, so the second trial's hashes match the first's
        const fins = records().filter(r => r.stage === 'finished');
        expect(fins[1].ledger_sha256).toBe(fins[0].ledger_sha256);
        expect(fins[1].metrics.r_sha256).toBe(fins[0].metrics.r_sha256);
    });

    test('a crash after the results are written leaves the trial started, and it still counts', async () => {
        // the ledger cannot be written at the end: neither the finished nor the failed record
        spy(trials, 'finishTrial').mockImplementation(() => {
            throw new Error('disk full');
        });
        spy(trials, 'failTrial').mockImplementation(() => {
            throw new Error('disk full');
        });
        const log = jest.fn();
        await expect(run(config(), {runId: 'crash', log: log})).rejects.toThrow('disk full');
        expect(fs.existsSync(path.join(out, 'crash', 'manifest.json'))).toBe(true);     // the results exist ...
        const view = trials.loadLedgers(trialsDir);
        expect(view.ok).toBe(true);
        const list = trials.buildTrials(view);
        expect(list.map(t => t.status)).toEqual(['abandoned']);                          // ... and so does the trial
        expect(trials.countTrials(list).overall).toMatchObject({started: 1, abandoned: 1});
        expect(log).toHaveBeenCalledWith(expect.stringMatching(/Could not write the failed record/));
        // the audit sees the run folder carries a trial the ledger knows
        expect(trials.auditRuns(out, view)).toEqual({checked: 1, problems: []});
    });

    test('the run folders audit: a result that was edited or made outside the ledger is reported', async () => {
        await run(config(), {runId: 'g1'});
        await run(config({sizingMode: 'legacy'}), {runId: 'g2'});
        const view = trials.loadLedgers(trialsDir);
        expect(trials.auditRuns(out, view)).toEqual({checked: 2, problems: []});
        const file = path.join(out, 'g2', 'manifest.json');
        const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
        delete manifest.trial;
        fs.writeFileSync(file, JSON.stringify(manifest));
        const other = path.join(out, 'g1', 'manifest.json');
        const m1 = JSON.parse(fs.readFileSync(other, 'utf8'));
        m1.config_sha256 = sha256('edited after the fact');
        fs.writeFileSync(other, JSON.stringify(m1));
        const audit = trials.auditRuns(out, view);
        expect(audit.problems).toHaveLength(2);
        expect(audit.problems.join('\n')).toMatch(/g1: config hash differs/);
        expect(audit.problems.join('\n')).toMatch(/g2: result without a trial id/);
    });

    test('two runs of one writer at once do not fork the chain', async () => {
        const results = await Promise.all([run(config(), {runId: 'par1'}),
            run(config({sizingMode: 'legacy'}), {runId: 'par2'}),
            run(config({broker: {slippageTicks: 4}}), {runId: 'par3'})]);
        expect(results).toHaveLength(3);
        const view = trials.loadLedgers(trialsDir);
        expect(view.ok).toBe(true);
        expect(trials.countTrials(trials.buildTrials(view)).overall).toMatchObject({started: 3, finished: 3});
    });
});
