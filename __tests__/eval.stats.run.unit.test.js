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
function writeTrial(dir, i, family, paramKey, weekly, extra = {}) {
    const config = {instrument: 'BTC-PERPETUAL', key: paramKey, i};
    if (extra.strategy) config.strategy = extra.strategy;
    const params = {key: paramKey};
    const handle = trials.startTrial({
        family, purpose: 'stats test', runId: `run-${i}`, config, configHash: sha256(JSON.stringify(config)),
        paramHash: sha256(JSON.stringify(params)), params, instrument: 'BTC-PERPETUAL', venue: 'deribit',
        from: '2020-01-06T00:00:00.000Z', to: '2022-04-25T00:00:00.000Z', timeframes: {HTF: '1D'},
        timeframePreset: 'daily', costs: {broker: {}}, data: {manifest_sha256: sha256('m'), files: {}},
    }, {trialsDir: dir, writer: 'w1', git: CLEAN, time: new Date(T0 + i * 60000)});
    if (weekly === null) {
        trials.failTrial(handle, {error: {name: 'Error', message: 'synthetic'}, barsReplayed: 0},
            {time: new Date(T0 + i * 60000 + 1000)});
        return null;
    }
    const metrics = {n_trades: extra.strategy ? 0 : 40, mean_r: 0.1, sd_r: 1, skew: 0, kurtosis: 3,
        sharpe_per_trade: 0.1,
        r_sha256: sha256(String(i)), weekly_r: {week_start: '2020-01-06', values: weekly}};
    trials.finishTrial(handle, {ledgerSha256: sha256(`ledger-${i}`), wallSeconds: 1, metrics,
        weeklyEquityReturn: extra.weeklyEquityReturn},
        {time: new Date(T0 + i * 60000 + 1000)});
    return sha256(`ledger-${i}`);
}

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
    test('uses the carry sidecar after finish and accepts a judged series in a new finished record', () => {
        const dir = path.join(root, 'judged-trials');
        const runs = path.join(root, 'judged-runs');
        const zero = new Array(WEEKS).fill(0);
        const hash = writeTrial(dir, 1, 'carry', 'first', zero, {strategy: 'carry'});
        const provided = {basis: 'btc_equity', source: 'judged_carry', week_start: '2020-01-06',
            values: zero.map((_, i) => i % 2 ? 0.01 : -0.01)};
        writeTrial(dir, 2, 'carry', 'second', zero, {strategy: 'carry', weeklyEquityReturn: provided});
        const points = zero.map((_, i) => ({time: new Date(Date.UTC(2020, 0, 6 + 7 * (i + 1))).toISOString(),
            r: i % 2 ? 0.02 : 0.04}));
        fs.mkdirSync(path.join(runs, 'run-1'), {recursive: true});
        const file = path.join(runs, 'run-1', 'judged-daily.json');
        const view = trials.loadLedgers(dir);
        const rows = trials.summaryTable(trials.buildTrials(view));
        expect(view.ok).toBe(true);
        expect(rows[0].weekly_equity_return).toBeNull();
        expect(rows[1].weekly_equity_return).toEqual(provided);
        const evaluate = () => {
            let output;
            expect(run(['--runs', runs, '--dir', dir, '--json'], (line) => { output = JSON.parse(line); })).toBe(0);
            return output.families.carry;
        };
        fs.writeFileSync(file, JSON.stringify({run_id: 'different', ledger_sha256: hash, points}));
        expect(evaluate().dsr.reason).toBe('too_few_finished_trials');
        fs.writeFileSync(file, JSON.stringify({run_id: 'run-1', ledger_sha256: hash, points}));
        const result = evaluate();
        expect(result.candidate.run_id).toBe('run-1');
        expect(result.dsr).toMatchObject({status: 'ok', trials: 2, finished_trials: 2});
        expect(result.spa).toMatchObject({status: 'ok', benchmark: 'zero'});
        expect(trials.loadLedgers(dir).records).toEqual(view.records);
    });

    test('on the committed ledger: exits 0 and names why benchmark runs cannot be scored', () => {
        const out = [];
        expect(run([], (m) => out.push(m))).toBe(0);
        const text = out.join('\n');
        expect(text).toMatch(/^trials: N = \d+/);
        expect(text).toMatch(/family v05-tsmom:/);
        expect(text).toMatch(/deflated Sharpe ratio: n\/a CANNOT COMPUTE \(no_r_trades/);
        expect(text).toMatch(/thresholds: DSR >= 0.95, PBO <= 0.25, SPA p <= 0.05/);
    });

    test('on a fixture ledger: N includes the failed trial; each statistic is shown with its inputs', () => {
        const {dir} = fixture();
        const out = [];
        expect(run(['--dir', dir], (m) => out.push(m))).toBe(0);
        const text = out.join('\n');
        expect(text).toMatch(/trials: N = 5 \(started 5, finished 4, failed 1, abandoned 0, amended 0, repeats 0\)/);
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
        expect(out.join('\n')).toMatch(/trials: N = 7 \(started 7, finished 4, failed 1, abandoned 0, amended 2, /);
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
