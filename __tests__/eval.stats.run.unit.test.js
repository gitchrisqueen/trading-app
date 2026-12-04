/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The statistics command (scripts/eval/stats.js), issue #85, docs/eval-stats.md: on the committed ledger, and on
 * ledgers written in a temporary folder through the ledger's own public functions. Synthetic series, fixed seeds.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const trials = require('../src/backtest/trials');
const {seededRandom} = require('../src/backtest/metrics');
const {run, parseArgs, benchmarkReader} = require('../scripts/eval/stats');
const amendCli = require('../scripts/eval/amend');
const stats = require('../src/backtest/overfitting');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const WEEKS = 120;

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function gauss(seed) {
    const r = seededRandom(seed);
    return () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}

/** Write one trial through the ledger's public functions; `weekly` null writes a failed trial. */
function writeTrial(dir, i, family, paramKey, weekly, {strategy, git = CLEAN, purpose = 'stats test',
    writer = 'w1', configVersion = i, result = i, to = '2022-04-25T00:00:00.000Z'} = {}) {
    const config = {instrument: 'BTC-PERPETUAL', key: paramKey, strategy, configVersion};
    const params = {key: paramKey};
    const handle = trials.startTrial({
        family, purpose, runId: `run-${i}`, config, configHash: sha256(JSON.stringify(config)),
        paramHash: sha256(JSON.stringify(params)), params, instrument: 'BTC-PERPETUAL', venue: 'deribit',
        from: '2020-01-06T00:00:00.000Z', to, timeframes: {HTF: '1D'},
        timeframePreset: 'daily', costs: {broker: {}}, data: {manifest_sha256: sha256('m'), files: {}},
    }, {trialsDir: dir, writer, git, time: new Date(T0 + i * 60000)});
    if (weekly === undefined) return null;
    if (weekly === null) {
        trials.failTrial(handle, {error: {name: 'Error', message: 'synthetic'}, barsReplayed: 0},
            {time: new Date(T0 + i * 60000 + 1000)});
        return null;
    }
    const metrics = weekly && {n_trades: 40, mean_r: 0.1, sd_r: 1, skew: 0, kurtosis: 3, sharpe_per_trade: 0.1,
        r_sha256: sha256(String(result)), weekly_r: {week_start: '2020-01-06', values: weekly}};
    trials.finishTrial(handle, {ledgerSha256: sha256(`ledger-${i}`), wallSeconds: 1, metrics},
        {time: new Date(T0 + i * 60000 + 1000)});
    return sha256(`ledger-${i}`);
}

test('cross-commit equivalence needs a matching result on the earliest record', () => {
    const dir = path.join(root, 'commit-equivalence');
    const weekly = Array.from({length: WEEKS}, gauss(235));
    const later = {git: {...CLEAN, commit: 'b'.repeat(40)}};
    const n = () => trials.countTrials(trials.buildTrials(trials.loadLedgers(dir))).overall.distinct_configurations;
    writeTrial(dir, 1, 'zone-test', 'a', weekly);
    writeTrial(dir, 2, 'zone-test', 'a', weekly, {...later, result: 1});
    expect(n()).toBe(1);
    writeTrial(dir, 3, 'zone-test', 'a', weekly, later);
    expect(n()).toBe(2);
    writeTrial(dir, 4, 'zone-test', 'a', null, {...later, configVersion: 2});
    writeTrial(dir, 5, 'zone-test', 'a', undefined, {...later, configVersion: 2});
    expect(n()).toBe(4);
});

test.each([false, true])('different trial windows count separately unless walk-forward (%s)', walkForward => {
    const dir = path.join(root, `window-key-${walkForward}`);
    const weekly = Array.from({length: WEEKS}, gauss(236));
    const purpose = fold => walkForward ?
        `walk-forward window-key config aaaaaaaaaaaa: 2 folds x 1 candidates; fold ${fold}/2 train, candidate c01` :
        'plain trial';
    writeTrial(dir, 1, 'zone-test', 'a', weekly, {purpose: purpose(1)});
    writeTrial(dir, 2, 'zone-test', 'a', weekly,
        {purpose: purpose(2), result: 1, to: '2022-05-02T00:00:00.000Z'});
    const counts = trials.countTrials(trials.buildTrials(trials.loadLedgers(dir)));
    expect(counts.overall.distinct_configurations).toBe(walkForward ? 1 : 2);
});

test('a duplicate series cannot change V, and a pool larger than N is rejected', () => {
    const dir = path.join(root, 'dispersion-configurations');
    const weekly = Array.from({length: WEEKS}, gauss(237));
    const result = (n) => {
        const list = trials.buildTrials(trials.loadLedgers(dir));
        const counts = trials.countTrials(list);
        if (n !== undefined) counts.overall.distinct_configurations = n;
        return stats.ledgerStatistics(trials.summaryTable(list), counts);
    };
    writeTrial(dir, 1, 'zone-test', 'a', weekly);
    writeTrial(dir, 2, 'zone-test', 'b', weekly.map(v => v + 0.5));
    const before = result();
    writeTrial(dir, 3, 'zone-test', 'a', weekly.map(v => v + 2), {result: 1});
    const after = result();
    expect(after.dispersion).toEqual(before.dispersion);
    expect(after.families['zone-test'].dsr).toMatchObject({
        variance: before.families['zone-test'].dsr.variance, finished_trials: 2,
    });
    expect(() => result(1)).toThrow(expect.objectContaining({code: 'TRIALS_UNDERCOUNTED'}));
});

test('unproven matches retain each record across statuses, commits, families and strategies', () => {
    const dir = path.join(root, 'configuration-keys');
    const weekly = Array.from({length: WEEKS}, gauss(92));
    const later = {git: {...CLEAN, commit: 'b'.repeat(40)}, purpose: 'different label'};
    writeTrial(dir, 1, 'zone-test', 'a', null);
    writeTrial(dir, 2, 'zone-test', 'a', weekly, {...later, strategy: 'zones'});
    writeTrial(dir, 3, 'zone-test', 'a', weekly, later);
    writeTrial(dir, 4, 'zone-test', 'b', undefined);
    writeTrial(dir, 5, 'zone-test', 'b', weekly);
    writeTrial(dir, 6, 'zone-test', 'a', weekly, {strategy: 'other-r-strategy'});
    writeTrial(dir, 7, 'diag-235', 'a', weekly);
    const list = trials.buildTrials(trials.loadLedgers(dir));
    const counts = trials.countTrials(list);
    expect(counts.overall).toMatchObject({new_trials: 7, distinct_configurations: 7, duplicate_records: 0});
    expect(counts.families['zone-test']).toMatchObject({
        new_trials: 6, distinct_configurations: 6, duplicate_records: 0, failed: 1, abandoned: 1,
    });
});

test('text and JSON report both counts and the earliest usable PBO and SPA columns', () => {
    const dir = path.join(root, 'configuration-columns');
    const runs = path.join(root, 'configuration-baselines');
    const g = gauss(93);
    const weekly = Array.from({length: 3}, () => Array.from({length: WEEKS}, () => +g().toFixed(6)));
    const first = writeTrial(dir, 2, 'zone-test', 'a', weekly[0], {writer: 'z'});
    writeTrial(dir, 1, 'zone-test', 'failed', null);
    writeTrial(dir, 3, 'zone-test', 'a', weekly[0].map(v => v + 1), {result: 2});
    const secondStrategy = writeTrial(dir, 4, 'zone-test', 'a', weekly[1], {strategy: 'other-r-strategy'});
    const third = writeTrial(dir, 5, 'zone-test', 'b', weekly[2]);
    for (const [i, hash] of [[2, first], [4, secondStrategy], [5, third]]) {
        const runId = `run-${i}`;
        fs.mkdirSync(path.join(runs, runId), {recursive: true});
        fs.writeFileSync(path.join(runs, runId, 'baselines.json'), JSON.stringify({
            run_id: runId, ledger_sha256: hash,
            random_entry: {weekly_mean_r: {week_start: '2020-01-06', values: new Array(WEEKS).fill(0)}},
        }));
    }
    const out = [];
    run(['--dir', dir, '--runs', runs, '--json'], m => out.push(m));
    const result = JSON.parse(out.pop());
    expect(result.trials).toMatchObject({n: 4, distinct_configurations: 4, new_trials: 5, duplicate_records: 1});
    const {dsr, pbo, spa} = result.families['zone-test'];
    expect(dsr).toMatchObject({trials: 4, finished_trials: 3});
    // The later run of configuration a has a higher Sharpe ratio (its series is shifted up); the candidate must
    // still come from the earliest record of each configuration, as the PBO and SPA columns do
    const candidate = result.families['zone-test'].candidate;
    expect(candidate.run_id).not.toBe('run-3');
    expect(['run-2', 'run-4', 'run-5']).toContain(candidate.run_id);
    const directPbo = stats.backtestOverfitting(weekly);
    expect(pbo).toMatchObject({parameter_sets: 3, duplicate_records: 1, value: directPbo.value});
    expect(pbo.logit_summary).toEqual(stats.summariseLogits(directPbo.logits));
    const withLaterSeries = [weekly[0].map(v => v + 1), ...weekly.slice(1)];
    expect(pbo.value).not.toBe(stats.backtestOverfitting(withLaterSeries).value);
    const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(dir)));
    expect(pbo.columns).toEqual([2, 4, 5].map(i => rows.find(r => r.run_id === `run-${i}`).trial_id));
    expect(spa).toMatchObject({models: 3, duplicate_records: 1, model_runs: ['run-2', 'run-4', 'run-5']});
    expect(spa.mean_differential[0]).toBeCloseTo(stats.weeklyMoments(weekly[0]).mean, 12);
    run(['--dir', dir, '--runs', runs], m => out.push(m));
    expect(out[0]).toMatch(/N = 4 distinct configurations; 5 raw records, 1 duplicate records/);
    expect(out.filter(line => /1 duplicate candidate record/.test(line))).toHaveLength(2);
});

test('a repeat of a finished record without metrics can supply its configuration’s weekly series', () => {
    const dir = path.join(root, 'configuration-repeat');
    const weekly = Array.from({length: WEEKS}, gauss(94));
    writeTrial(dir, 1, 'zone-test', 'a', false);
    writeTrial(dir, 2, 'zone-test', 'a', weekly, {configVersion: 1});
    const list = trials.buildTrials(trials.loadLedgers(dir));
    expect(list[1].repeat_of).toBe(list[0].trial_id);
    const counts = trials.countTrials(list);
    expect(counts.overall).toMatchObject({new_trials: 1, distinct_configurations: 1, duplicate_records: 0});
    const benchmarkFor = () => ({week_start: '2020-01-06', values: new Array(WEEKS).fill(0)});
    const f = stats.ledgerStatistics(trials.summaryTable(list), counts, {benchmarkFor, reps: 99}).families['zone-test'];
    expect(f.pbo).toMatchObject({parameter_sets: 1, columns: [list[1].trial_id], duplicate_records: 0});
    expect(f.spa).toMatchObject({status: 'ok', models: 1, model_runs: ['run-2'], duplicate_records: 0});
});

function fixture({withBaselines = false} = {}) {
    counter++;
    const dir = path.join(root, `case-${counter}`);
    const runs = path.join(root, `runs-${counter}`);
    const g = gauss(counter);
    const series = (mu) => Array.from({length: WEEKS}, () => Math.round((mu + g()) * 1e6) / 1e6);
    const hashes = [];
    for (let i = 1; i <= 4; i++) hashes.push(writeTrial(dir, i, 'zone-test', `set${i}`, series(i === 1 ? 0.4 : 0)));
    writeTrial(dir, 5, 'zone-test', 'set5', null);
    if (withBaselines) {
        for (let i = 1; i <= 4; i++) {
            fs.mkdirSync(path.join(runs, `run-${i}`), {recursive: true});
            fs.writeFileSync(path.join(runs, `run-${i}`, 'baselines.json'), JSON.stringify({
                run_id: `run-${i}`, ledger_sha256: hashes[i - 1],
                random_entry: {weekly_mean_r: {week_start: '2020-01-06', values: new Array(WEEKS).fill(-0.02)}},
            }));
        }
    }
    return {dir, runs};
}

describe('the command', () => {
    test('on the committed ledger: exits 0 and names why benchmark runs cannot be scored', () => {
        const out = [];
        expect(run([], (m) => out.push(m))).toBe(0);
        const text = out.join('\n');
        expect(text).toMatch(/^trials: N = \d+/);
        expect(text).toMatch(/family v05-tsmom:\n  basis: weekly return on equity in BTC/);
        // Issue #163: the committed benchmark records predate the weekly return series, so they are named, not scored
        expect(text).toMatch(/family v05-tsmom:[^]*?deflated Sharpe ratio: n\/a CANNOT COMPUTE \(no_weekly_return/);
        expect(text).toMatch(/family v06-funding-carry:[^]*?deflated Sharpe ratio: n\/a CANNOT COMPUTE \(judged_/);
        expect(text).toMatch(/thresholds: DSR >= 0.95, PBO <= 0.25, SPA p <= 0.05/);
    });

    test('on a fixture ledger: N includes the failed trial; each statistic is shown with its inputs', () => {
        const {dir} = fixture();
        const out = [];
        expect(run(['--dir', dir], (m) => out.push(m))).toBe(0);
        const text = out.join('\n');
        expect(text).toContain('N = 5 distinct configurations; 5 raw records, 0 duplicate records ');
        expect(text).toMatch(/\(started 5, finished 4, failed 1, abandoned 0, amended 0, repeats 0\)/);
        expect(text).toMatch(/candidate tr_[0-9a-f]{16} \(run run-1\)/);
        expect(text).toMatch(/deflated Sharpe ratio: \d\.\d{3} (pass|FAIL); N 5, finished used 4, weeks 120/);
        expect(text).toMatch(/backtest overfitting: \d\.\d{3} (pass|FAIL); parameter sets 4, weeks 120 /);
        expect(text).toMatch(/blocks S 16 of 7 weeks, combinations 12870/);
        expect(text).toMatch(/SPA test against random entry: p n\/a CANNOT COMPUTE \(random_entry_series_missing/);
        expect(text).toMatch(/effective trials \(reported, not used\): \d/);
    });

    test('with --runs: the SPA test reads each run\'s baselines.json; --json prints the whole result', () => {
        const {dir, runs} = fixture({withBaselines: true});
        const out = [];
        expect(run(['--dir', dir, '--runs', runs, '--seed', '3'], (m) => out.push(m))).toBe(0);
        expect(out.join('\n')).toMatch(/random entry: p \d\.\d{3} (pass|FAIL); models 4 of 4, weeks 120,/);
        const json = [];
        run(['--dir', dir, '--runs', runs, '--json'], (m) => json.push(m));
        const result = JSON.parse(json.join('\n'));
        expect(result.families['zone-test'].spa.status).toBe('ok');
        expect(result.families['zone-test'].dsr.trials).toBe(5);
    });

    test('amended trials (runs made outside the ledger) count in N and stay out of the dispersion', () => {
        const {dir} = fixture();
        const table = () => {
            const list = trials.buildTrials(trials.loadLedgers(dir));
            return stats.ledgerStatistics(trials.summaryTable(list), trials.countTrials(list));
        };
        const before = table();
        amendCli.amendTrials([1, 2].map(i => ({family: 'zone-test', config_hash: sha256(`c${i}`),
            commit: 'c'.repeat(40), param_hash: sha256(`p${i}`), run_label: `outside-${i}`,
            reason: 'run made outside the ledger', added_by: 'unit test', source: 'example/repo#1'})),
        {trialsDir: dir, writer: 'amend-w', time: new Date(T0 + 3600000)});
        const after = table();
        expect(after.trials).toMatchObject({n: before.trials.n + 2, amended: 2, finished: before.trials.finished,
            with_sharpe: before.trials.with_sharpe});
        expect(after.dispersion).toEqual(before.dispersion);
        const f = after.families['zone-test'];
        expect(f.dsr.trials).toBe(7);
        expect(f.dsr.finished_trials).toBe(before.families['zone-test'].dsr.finished_trials);
        expect(f.dsr.value).toBeLessThan(before.families['zone-test'].dsr.value);     // a larger N deflates more
        const out = [];
        run(['--dir', dir], (m) => out.push(m));
        expect(out[0]).toContain('N = 7 distinct configurations; 7 raw records, 0 duplicate records ');
        expect(out[0]).toMatch(/\(started 7, finished 4, failed 1, abandoned 0, amended 2, /);
    });

    test('a ledger that does not verify is an error, not a failing statistic', () => {
        const {dir} = fixture();
        fs.appendFileSync(path.join(dir, 'w1.jsonl'), '{"torn":');
        expect(() => run(['--dir', dir], () => {})).toThrow(/does not verify/);
    });

    test('arguments', () => {
        const out = [];
        expect(run(['--help'], (m) => out.push(m))).toBe(0);
        expect(out[0]).toMatch(/^Usage/);
        expect(() => parseArgs(['--nope'])).toThrow(/Unexpected argument/);
        expect(() => parseArgs(['--seed', 'x'])).toThrow(/--seed/);
        expect(() => parseArgs(['--dir'])).toThrow(/--dir needs a folder/);
        expect(parseArgs(['--json', '--runs', 'r'])).toEqual({json: true, runs: 'r'});
    });
});

describe('reading the random-entry series', () => {
    test('only a baselines.json made from the same run is used', () => {
        const dir = path.join(root, 'bench');
        fs.mkdirSync(path.join(dir, 'r1'), {recursive: true});
        const write = (body) => fs.writeFileSync(path.join(dir, 'r1', 'baselines.json'), body);
        const read = benchmarkReader(dir);
        const row = {run_id: 'r1', ledger_sha256: 'h'};
        const good = {run_id: 'r1', ledger_sha256: 'h', random_entry: {weekly_mean_r: {week_start: 'w', values: [1]}}};
        write(JSON.stringify(good));
        expect(read(row)).toEqual({week_start: 'w', values: [1]});
        write(JSON.stringify(Object.assign({}, good, {ledger_sha256: 'other'})));
        expect(read(row)).toBeNull();
        write(JSON.stringify({run_id: 'r1', ledger_sha256: 'h', random_entry: {}}));
        expect(read(row)).toBeNull();
        write('not json');
        expect(read(row)).toBeNull();
        expect(read({run_id: 'missing', ledger_sha256: 'h'})).toBeNull();
        expect(read({run_id: null})).toBeNull();
        expect(benchmarkReader(undefined)(row)).toBeNull();
    });
});
