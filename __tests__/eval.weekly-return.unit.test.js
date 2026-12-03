/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #163 (go/no-go pre-registration, prerequisite P3): the weekly return on equity that a `finished` trial record
 * carries (docs/eval-trials.md, "The weekly return series"). Hand-computed compounding, the week convention shared
 * with `weekly_r`, the record format (an optional field of version 1 records; older records still verify), and a
 * run through the backtest command. Synthetic data in a temporary folder; no real-data run.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const trials = require('../src/backtest/trials');
const rm = require('../src/backtest/riskmetrics');
const {normaliseConfig, runFromConfig, summariseRun} = require('../scripts/backtest/run');
const {generateReport} = require('../src/backtest/report');
const {CSV_HEADER} = require('../src/backtest/barstore');
const {DAY, D0, dailyBars, pathFrom} = require('./fixtures/daily-path');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const H8 = 8 * 3600000;
const utc = (y, m, d) => Date.UTC(y, m - 1, d);

let root;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'weekly-return-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

describe('compounding daily returns into weeks', () => {
    // Wednesday 2024-01-03 08:00 to Wednesday 2024-01-17 08:00 UTC: weeks from Monday 2024-01-01, three of them.
    // Daily returns end at 08:00 on Jan 4 to Jan 17: 4 in week 0 (partial), 7 in week 1, 3 in week 2 (partial).
    const window = {from_ms: utc(2024, 1, 3) + H8, to_ms: utc(2024, 1, 17) + H8};
    const rs = [0.01, -0.02, 0.03, 0,                                   // week 0: Jan 4, 5, 6, 7
        -0.01, -0.01, -0.01, -0.01, -0.01, -0.01, -0.01,                // week 1: a losing week, Jan 8 to 14
        0, 0, 0];                                                       // week 2: a flat partial week, Jan 15 to 17
    const daily = rs.map((r, i) => ({time: utc(2024, 1, 4 + i) + H8, r}));

    test('a week is the product of its daily gross returns minus 1 (hand-computed)', () => {
        const w = trials.summariseEquityReturns(daily, window, 'BTC');
        expect(w.basis).toBe('equity_return');
        expect(w.currency).toBe('BTC');
        expect(w.week_start).toBe('2024-01-01');
        expect(w.daily_returns).toBe(14);
        expect(w.values).toHaveLength(3);
        // 1.01 x 0.98 x 1.03 x 1 = 1.019494
        expect(w.values[0]).toBeCloseTo(0.019494, 12);
        // 0.99^7 = 0.9320653479069899
        expect(w.values[1]).toBeCloseTo(-0.0679346520930101, 12);
        expect(w.values[2]).toBe(0);
    });

    test('the weeks are exactly the weeks of weekly_r for the same window', () => {
        const w = trials.summariseEquityReturns(daily, window, 'BTC');
        const r = trials.summariseReturns([{r_multiple: 1, exit_ms: utc(2024, 1, 9)}], window).weekly_r;
        expect(w.week_start).toBe(r.week_start);
        expect(w.values).toHaveLength(r.values.length);
        expect(trials.weekGrid(window)).toMatchObject({weeks: 3, week_start: '2024-01-01'});
    });

    test('a week with no daily point is 0 and stays; a return at the window end is in the last week', () => {
        // Sunday 2024-01-07 09:00 to Monday 2024-01-15 00:00: week 0 (Jan 1 to 7) holds no daily point
        const win = {from_ms: utc(2024, 1, 7) + 9 * 3600000, to_ms: utc(2024, 1, 15)};
        const d = [{time: utc(2024, 1, 8) + H8, r: 0.1}, {time: utc(2024, 1, 15), r: 0.1}];
        const w = trials.summariseEquityReturns(d, win, 'BTC');
        expect(w.week_start).toBe('2024-01-01');
        // ceil((Jan 15 00:00 - Jan 1 00:00) / 7 days) = 2 weeks; the return ending at Jan 15 00:00 is clamped into
        // week 1, as weekly_r clamps an exit at the window end
        expect(w.values).toEqual([0, 0.21]);
        expect(trials.summariseEquityReturns([], win, 'BTC').values).toEqual([0, 0]);
    });

    test('compounded over every week, the series gives the end equity over the start equity', () => {
        const points = [1, 1.02, 0.99, 1.05, 1.05, 0.9, 0.95, 1.1, 1.0].map((equity, i) =>
            ({time: utc(2024, 1, 3) + H8 + i * DAY, equity}));
        const win = {from_ms: points[0].time, to_ms: points[points.length - 1].time};
        const w = trials.summariseEquityReturns(rm.dailyReturns(points), win, 'BTC');
        const product = w.values.reduce((a, v) => a * (1 + v), 1);
        expect(product).toBeCloseTo(1.0, 10);           // end equity 1.0 over start equity 1
        expect(w.values.length).toBe(2);
        // Week 0 ends with Sunday Jan 7 08:00 (equity 1.05 from 1); week 1 from there to 1.0
        expect(w.values[0]).toBeCloseTo(0.05, 12);
        expect(w.values[1]).toBeCloseTo(1.0 / 1.05 - 1, 12);
    });

    test('daily returns: equity over the previous point minus 1, -1 when the previous equity is not above 0', () => {
        expect(rm.dailyReturns([{time: 1, equity: 2}, {time: 2, equity: 3}, {time: 3, equity: 0},
            {time: 4, equity: 1}])).toEqual([{time: 2, r: 0.5}, {time: 3, r: -1}, {time: 4, r: -1}]);
    });

    test('malformed daily returns are refused', () => {
        for (const bad of [null, [{time: 1}], [{time: 'x', r: 0}], [{time: 1, r: -1.5}], [null]]) {
            expect(() => trials.summariseEquityReturns(bad, window, 'BTC')).toThrow(/daily returns must be/);
        }
    });
});

describe('the finished record', () => {
    let counter = 0;
    function write(dir, metrics, config = {}) {
        counter++;
        const cfg = Object.assign({instrument: 'BTC-PERPETUAL', i: counter}, config);
        const handle = trials.startTrial({
            family: 'wr-test', purpose: 'weekly return test', runId: `run-${counter}`, config: cfg,
            configHash: sha256(JSON.stringify(cfg)), paramHash: sha256('p'), params: {}, instrument: 'BTC-PERPETUAL',
            venue: 'deribit', from: '2024-01-03T08:00:00.000Z', to: '2024-01-17T08:00:00.000Z',
            timeframes: {decision: '1D'}, timeframePreset: 'custom', costs: {broker: {}},
            data: {manifest_sha256: sha256('m'), files: {}},
        }, {trialsDir: dir, writer: 'w1', git: CLEAN, time: new Date(T0 + counter * 60000)});
        return () => trials.finishTrial(handle, {ledgerSha256: sha256(`l${counter}`), wallSeconds: 1, metrics},
            {time: new Date(T0 + counter * 60000 + 1000)});
    }
    const base = {n_trades: 0, mean_r: null, sd_r: null, skew: null, kurtosis: null, sharpe_per_trade: null,
        r_sha256: sha256('[]'), weekly_r: {week_start: '2024-01-01', values: [0, 0, 0]}};
    const series = {basis: 'equity_return', currency: 'BTC', week_start: '2024-01-01', values: [0.01, -0.02, 0],
        daily_returns: 14};

    test('an old record without the field and a new one with it both verify; the table shows each', () => {
        const dir = path.join(root, 'records');
        write(dir, base)();
        write(dir, Object.assign({}, base, {weekly_return: series}), {strategy: 'tsmom'})();
        write(dir, Object.assign({}, base, {weekly_return: null,
            weekly_return_error: 'the 1-minute bars are not available to mark the position each day'}))();
        const view = trials.loadLedgers(dir);
        expect(view.ok).toBe(true);
        const rows = trials.summaryTable(trials.buildTrials(view));
        expect(rows.map(r => r.weekly_return)).toEqual([null, series, null]);
        expect(rows.map(r => r.strategy)).toEqual(['zones', 'tsmom', 'zones']);
        // Not a CSV column: the CSV header is unchanged
        expect(trials.TABLE_COLUMNS).not.toContain('weekly_return');
        expect(trials.TABLE_COLUMNS).not.toContain('strategy');
        // The record stays version 1
        const lines = fs.readFileSync(path.join(dir, 'w1.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        expect(lines.every(l => l.v === 1)).toBe(true);
    });

    test('a malformed series is refused before it is written', () => {
        const dir = path.join(root, 'malformed');
        for (const bad of [{}, Object.assign({}, series, {values: []}), Object.assign({}, series, {values: ['x']}),
            Object.assign({}, series, {basis: 'r'}), Object.assign({}, series, {currency: 'btc'}),
            Object.assign({}, series, {week_start: '2024-1-1'}), Object.assign({}, series, {daily_returns: -1}),
            Object.assign({}, series, {values: [-2]}), 'text']) {
            expect(write(dir, Object.assign({}, base, {weekly_return: bad})))
                .toThrow(/metrics.weekly_return is malformed/);
        }
    });

    test('an amended row has no series and no strategy', () => {
        const dir = path.join(root, 'records');
        const rows = trials.summaryTable(trials.buildTrials(trials.loadLedgers(dir)));
        const fake = {trial_id: 'tr_0', writer: 'a', family: 'f', status: 'amended', amended: true, repeat_of: null,
            repeat_of_recorded: null, ended: null, started: {reason: 'r', time: 't', commit: null, config_hash: null,
                param_hash: null, run_id: null, ledger_sha256: null, added_by: 'x', source: 'y', unknown: {}}};
        const row = trials.summaryTable([fake])[0];
        expect(row.weekly_return).toBeNull();
        expect(row.strategy).toBeNull();
        expect(rows.length).toBe(3);
    });
});

describe('through the backtest command', () => {
    let store;
    let trialsDir;
    const CLOSES = pathFrom(20000, 12, [1.02]).concat(pathFrom(25000, 12, [0.98]));

    function writeStore(name, bars) {
        const folder = path.join(root, name);
        fs.mkdirSync(folder);
        const csv = [CSV_HEADER].concat(bars.map(b => [b.time, b.open, b.high, b.low, b.close, b.volume].join(',')))
            .join('\n') + '\n';
        fs.writeFileSync(path.join(folder, 'bars.csv'), csv);
        const manifest = path.join(folder, 'manifest.json');
        fs.writeFileSync(manifest, JSON.stringify({resolution: '1', files: {'bars.csv': {rows: bars.length,
            sha256: sha256(csv), from_ms: bars[0].time, to_ms: bars[bars.length - 1].time}}}));
        return manifest;
    }

    beforeAll(() => {
        store = writeStore('daily', dailyBars(CLOSES));
        trialsDir = path.join(root, 'trials');
    });

    const tsmom = () => normaliseConfig({strategy: 'tsmom', data: {manifest: store},
        from: new Date(D0 + 8 * DAY).toISOString(), to: new Date(D0 + 22 * DAY).toISOString(),
        tsmom: {lookbackDays: [2, 4, 6], volWindowDays: 4}});
    const opts = (runId) => ({trial: {family: 'wr-tsmom', purpose: 'unit test', writer: 'w', trialsDir, git: CLEAN},
        out: path.join(root, 'runs'), runId});

    test('a run without R records the weekly return on equity in BTC from the daily equity points', async () => {
        const cfg = tsmom();
        const {dir} = await runFromConfig(cfg, opts('tsmom-wr'));
        const records = fs.readFileSync(path.join(trialsDir, 'w.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
        const finished = records.find(r => r.stage === 'finished' && r.run_id === 'tsmom-wr');
        const w = finished.metrics.weekly_return;
        expect(finished.metrics.n_trades).toBe(0);
        expect(w).toMatchObject({basis: 'equity_return', currency: 'BTC',
            week_start: finished.metrics.weekly_r.week_start});
        expect(w.values).toHaveLength(finished.metrics.weekly_r.values.length);
        const out = generateReport(dir, {seed: 1, bootstrapReps: 200});
        expect(w.daily_returns).toBe(out.risk.sample.daily_returns);
        // The same points as the risk-based metrics: compounded, the weeks give the run's total return
        const product = w.values.reduce((a, v) => a * (1 + v), 1);
        expect(product - 1).toBeCloseTo(out.risk.total_return.value, 9);
        expect(w.values.some(v => v !== 0)).toBe(true);
        expect(trials.loadLedgers(trialsDir).ok).toBe(true);
    });

    test('when the bars cannot be read again, the series is null and says why', async () => {
        const manifest = writeStore('gone', dailyBars(CLOSES));
        const cfg = normaliseConfig({strategy: 'tsmom', data: {manifest},
            from: new Date(D0 + 8 * DAY).toISOString(), to: new Date(D0 + 22 * DAY).toISOString(),
            tsmom: {lookbackDays: [2, 4, 6], volWindowDays: 4}});
        const {dir} = await runFromConfig(cfg, opts('tsmom-gone'));
        fs.renameSync(manifest, `${manifest}.moved`);
        const {metrics, metricsError} = summariseRun(dir, cfg);
        expect(metricsError).toBeNull();
        expect(metrics.weekly_return).toBeNull();
        expect(metrics.weekly_return_error).toBe('the 1-minute bars are not available to mark the position each day');
    });
});
