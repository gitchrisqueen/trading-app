/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #163 (go/no-go pre-registration, prerequisite P3, criteria B1 and B3): the overfitting statistics for
 * strategies without R multiples. Their basis is the weekly return on equity in BTC (for carry, its judged daily
 * series compounded by week); B1 takes V from the pool of weekly return Sharpe ratios; B3 is against zero. R families
 * keep weekly R and the random-entry null. Ledgers are written in a temporary folder through the ledger's own
 * functions; the expected values come from the existing pure functions on the same series. Fixed seeds.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const trials = require('../src/backtest/trials');
const stats = require('../src/backtest/overfitting');
const {seededRandom} = require('../src/backtest/metrics');
const {run, judgedReader} = require('../scripts/eval/stats');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const CLEAN = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);
const DAY = 86400000;
const WEEKS = 120;
const FROM = '2020-01-06T08:00:00.000Z';                 // a Monday, 08:00 UTC (the Deribit daily edge)
const TO = new Date(Date.parse(FROM) + WEEKS * 7 * DAY).toISOString();

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-no-r-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function gauss(seed) {
    const r = seededRandom(seed);
    return () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
}

/** A weekly series of `WEEKS` values with mean `mu` and sd `sd`, rounded as a ledger value would be. */
function series(seed, mu, sd) {
    const g = gauss(seed);
    return Array.from({length: WEEKS}, () => Math.round((mu + sd * g()) * 1e9) / 1e9);
}

const weeklyReturn = (values) => ({basis: 'equity_return', currency: 'BTC', week_start: '2020-01-06', values,
    daily_returns: values.length * 7});

/**
 * Write one finished trial through the ledger's public functions.
 * @param {Object} t  {family, key (parameter set), strategy, weeklyR (values or null for zeros), weeklyReturn (a
 *                    series object, or undefined for a record written before the field existed), nTrades}
 * @returns {{runId: string, ledgerSha256: string}}
 */
function writeTrial(dir, t) {
    counter++;
    const config = Object.assign({instrument: 'BTC-PERPETUAL', key: t.key, i: t.configVersion ?? counter},
        t.strategy ? {strategy: t.strategy} : {});
    const params = {key: t.key};
    const runId = `run-${counter}`;
    const handle = trials.startTrial({
        family: t.family, purpose: 'no-R stats test', runId, config, configHash: sha256(JSON.stringify(config)),
        paramHash: sha256(JSON.stringify(params)), params, instrument: 'BTC-PERPETUAL', venue: 'deribit',
        from: FROM, to: TO, timeframes: {decision: '1D'}, timeframePreset: 'custom', costs: {broker: {}},
        data: {manifest_sha256: sha256('m'), files: {}},
    }, {trialsDir: dir, writer: 'w1', git: CLEAN, time: new Date(T0 + counter * 60000)});
    const metrics = {n_trades: t.nTrades || 0, mean_r: null, sd_r: null, skew: null, kurtosis: null,
        sharpe_per_trade: null, r_sha256: sha256(String(counter)),
        weekly_r: {week_start: '2020-01-06', values: t.weeklyR || new Array(WEEKS).fill(0)}};
    if (t.weeklyReturn !== undefined) metrics.weekly_return = t.weeklyReturn;
    const ledgerSha256 = sha256(`ledger-${counter}`);
    trials.finishTrial(handle, {ledgerSha256, wallSeconds: 1, metrics}, {time: new Date(T0 + counter * 60000 + 1)});
    return {runId, ledgerSha256};
}

function load(dir) {
    const list = trials.buildTrials(trials.loadLedgers(dir));
    return {rows: trials.summaryTable(list), counts: trials.countTrials(list)};
}

/** A daily judged series over the carry run's window: `r(i)` for day i, its point ending at FROM + (i + 1) days. */
function judgedPoints(r) {
    return Array.from({length: WEEKS * 7}, (_, i) => ({time: new Date(Date.parse(FROM) + (i + 1) * DAY).toISOString(),
        r: r(i)}));
}

function writeJudged(runs, runId, ledgerSha256, points) {
    fs.mkdirSync(path.join(runs, runId), {recursive: true});
    fs.writeFileSync(path.join(runs, runId, 'judged-daily.json'), JSON.stringify({run_id: runId,
        ledger_sha256: ledgerSha256, points}));
}

describe('B1 and B3 for a strategy without R: weekly return on equity in BTC', () => {
    let dir;
    let tsmomSeries;
    let rows;
    let counts;

    beforeAll(() => {
        dir = path.join(root, 'main');
        // A zone family: weekly R, and (as every new run) a weekly return series too
        for (let k = 1; k <= 3; k++) {
            writeTrial(dir, {family: 'zone-x', key: `z${k}`, nTrades: 40, weeklyR: series(10 + k, 0.05, 1),
                weeklyReturn: weeklyReturn(series(20 + k, 0.0005, 0.02))});
        }
        // The tsmom family: two parameter sets with the series, one old record without it (counts in N only)
        tsmomSeries = [series(31, 0.006, 0.02), series(32, 0.001, 0.02)];
        for (const [k, key] of ['ls', 'lo'].entries()) {
            writeTrial(dir, {family: 'bench-tsmom', key, strategy: 'tsmom',
                weeklyReturn: weeklyReturn(tsmomSeries[k])});
        }
        writeTrial(dir, {family: 'bench-tsmom', key: 'old', strategy: 'tsmom'});
        // A family whose only records predate the field (the committed tsmom and carry records are like this)
        writeTrial(dir, {family: 'bench-old', key: 'old', strategy: 'tsmom'});
        ({rows, counts} = load(dir));
    });

    const pool = () => rows.filter(r => r.status === 'finished' && r.weekly_return)
        .map(r => stats.weeklyMoments(r.weekly_return.values).sharpe);

    test('V for the no-R family is the pool of weekly return Sharpe ratios; R families keep the weekly R pool', () => {
        const result = stats.ledgerStatistics(rows, counts, {reps: 999});
        const p = pool();
        expect(p).toHaveLength(5);                       // 3 zone runs and the 2 tsmom runs that have the series
        expect(result.dispersion_weekly_return.all_windows).toEqual({trials: 5, variance: stats.sampleVariance(p)});
        expect(result.dispersion_weekly_return.used).toBe('all_windows');
        const f = result.families['bench-tsmom'];
        expect(f.basis).toBe('weekly_return_btc');
        expect(f.dsr.variance).toBeCloseTo(stats.sampleVariance(p), 15);
        const z = result.families['zone-x'];
        expect(z.basis).toBe('weekly_r');
        expect(z.dsr.variance).toBeCloseTo(result.dispersion.all_windows.variance, 15);
        expect(z.dsr.variance).not.toBeCloseTo(f.dsr.variance, 6);
        expect(z.spa.benchmark).toBe('random_entry');
    });

    test('B1: the deflated Sharpe ratio equals the pure function on the best series, N over every family', () => {
        const result = stats.ledgerStatistics(rows, counts, {reps: 999});
        const f = result.families['bench-tsmom'];
        const sharpes = tsmomSeries.map(s => stats.weeklyMoments(s).sharpe);
        const best = sharpes[0] > sharpes[1] ? 0 : 1;
        expect(f.candidate.weekly_sharpe).toBeCloseTo(sharpes[best], 15);
        expect(f.candidate.weeks).toBe(WEEKS);
        // N = every trial of every family (7 here: 3 zone, 3 tsmom, 1 old), the old records included
        expect(counts.overall.new_trials).toBe(7);
        const expected = stats.deflatedSharpe({weekly: tsmomSeries[best], trials: 7, trialSharpes: pool()});
        expect(f.dsr.status).toBe('ok');
        expect(f.dsr.trials).toBe(7);
        expect(f.dsr.value).toBeCloseTo(expected.value, 12);
        expect(f.dsr.expected_max_sharpe).toBeCloseTo(expected.expected_max_sharpe, 12);
    });

    test('B3: Hansen\'s SPA test against zero on the weekly return series, 10,000 resamples, seed 1', () => {
        const result = stats.ledgerStatistics(rows, counts);
        const s = result.families['bench-tsmom'].spa;
        const expected = stats.superiorPredictiveAbility({differentials: tsmomSeries, random: seededRandom(1)});
        expect(s.status).toBe('ok');
        expect(s.benchmark).toBe('zero');
        expect(s.reps).toBe(10000);
        expect(s.block_length).toBe(Math.ceil(Math.cbrt(WEEKS)));
        expect(s.models).toBe(2);
        expect(s.value).toBe(expected.p_consistent);
        expect(s.statistic).toBeCloseTo(expected.statistic, 12);
        expect(s.model_runs).toEqual(rows.filter(r => r.family === 'bench-tsmom' && r.weekly_return)
            .map(r => r.run_id));
    });

    test('determinism: the same seed gives the same p-value', () => {
        const a = stats.ledgerStatistics(rows, counts, {reps: 999, seed: 7}).families['bench-tsmom'].spa;
        const b = stats.ledgerStatistics(rows, counts, {reps: 999, seed: 7}).families['bench-tsmom'].spa;
        expect(a.value).toBe(b.value);
        expect(a.p_upper).toBe(b.p_upper);
    });

    test('old records without the series: named precisely, counted in N, left out of V', () => {
        const result = stats.ledgerStatistics(rows, counts, {reps: 999});
        const f = result.families['bench-old'];
        expect(f.basis).toBe('weekly_return_btc');
        for (const k of ['dsr', 'pbo', 'spa']) {
            expect(f[k]).toMatchObject({status: 'cannot_compute', reason: 'no_weekly_return_series', value: null});
        }
        expect(f.dsr.detail).toMatch(/recorded before the ledger held a weekly return series \(issue #163\)/);
        expect(f.pbo.duplicate_records).toBe(0);
        expect(f.spa.duplicate_records).toBe(0);
        expect(f.spa.benchmark).toBe('zero');
        expect(result.trials.n).toBe(7);
        expect(result.dispersion_weekly_return.all_windows.trials).toBe(5);
    });

    test('the command says which basis each family used and what the SPA test is against', () => {
        const out = [];
        expect(run(['--dir', dir], (m) => out.push(m))).toBe(0);
        const text = out.join('\n');
        expect(text).toMatch(/\ndispersion V: all windows eligible/);
        expect(text).toContain(
            'dispersion V for strategies without R (weekly return on equity in BTC): all windows eligible');
        expect(text).toMatch(/family bench-tsmom:\n {2}basis: weekly return on equity in BTC \(no R multiple\)/);
        expect(text).toMatch(/family zone-x:\n {2}basis: net R per week/);
        expect(text).toMatch(/family bench-tsmom:[^]*?SPA test against zero \(holding the BTC collateral\): p \d/);
        expect(text).toMatch(/family zone-x:[^]*?SPA test against random entry/);
        expect(text).toMatch(/family bench-old:[^]*?CANNOT COMPUTE \(no_weekly_return_series/);
    });
});

describe('families that cannot be judged on one basis', () => {
    test('a family that mixes a strategy with R and one without is named, not scored', () => {
        const dir = path.join(root, 'mixed');
        writeTrial(dir, {family: 'mixed', key: 'a', nTrades: 40, weeklyR: series(41, 0.05, 1),
            weeklyReturn: weeklyReturn(series(42, 0, 0.02))});
        writeTrial(dir, {family: 'mixed', key: 'b', strategy: 'tsmom',
            weeklyReturn: weeklyReturn(series(43, 0, 0.02))});
        const {rows, counts} = load(dir);
        const f = stats.ledgerStatistics(rows, counts, {reps: 99}).families.mixed;
        expect(f.dsr).toMatchObject({status: 'cannot_compute', reason: 'mixed_bases'});
        expect(f.dsr.detail).toMatch(/strategies tsmom, zones/);
        // A row from another caller may have no `strategy` field: it is a zones row
        const bare = rows.map(r => (r.strategy === 'zones' ? Object.assign({}, r, {strategy: undefined}) : r));
        expect(stats.ledgerStatistics(bare, counts, {reps: 99}).families.mixed.dsr.detail)
            .toMatch(/strategies tsmom, zones/);
    });

    test('one parameter set run twice is one column: the first finished trial, as for weekly R', () => {
        const dir = path.join(root, 'twice');
        const first = series(46, 0.004, 0.02);
        writeTrial(dir, {family: 'twice', key: 'a', strategy: 'tsmom', configVersion: 1,
            weeklyReturn: weeklyReturn(first)});
        writeTrial(dir, {family: 'twice', key: 'a', strategy: 'tsmom', configVersion: 1,
            weeklyReturn: weeklyReturn(series(47, 0.004, 0.02))});
        const {rows, counts} = load(dir);
        const f = stats.ledgerStatistics(rows, counts, {reps: 99}).families.twice;
        expect(f.pbo).toMatchObject({status: 'cannot_compute', reason: 'too_few_parameter_sets', duplicate_records: 1});
        expect(f.spa).toMatchObject({models: 1, duplicate_records: 1});
        expect(f.spa.model_runs).toEqual([rows[0].run_id]);
        expect(f.spa.value).toBe(stats.superiorPredictiveAbility({differentials: [first], random: seededRandom(1)},
            {reps: 99}).p_consistent);
    });

    test('a no-R family whose series never varies is named; parameter sets over different weeks are named', () => {
        const dir = path.join(root, 'flat');
        writeTrial(dir, {family: 'flat', key: 'a', strategy: 'tsmom',
            weeklyReturn: weeklyReturn(new Array(WEEKS).fill(0))});
        const short = Object.assign(weeklyReturn(series(44, 0.001, 0.02).slice(0, 100)), {week_start: '2020-01-13'});
        writeTrial(dir, {family: 'apart', key: 'a', strategy: 'tsmom',
            weeklyReturn: weeklyReturn(series(45, 0, 0.02))});
        writeTrial(dir, {family: 'apart', key: 'b', strategy: 'tsmom', weeklyReturn: short});
        const {rows, counts} = load(dir);
        const result = stats.ledgerStatistics(rows, counts, {reps: 99});
        expect(result.families.flat.dsr).toMatchObject({status: 'cannot_compute', reason: 'no_weekly_series'});
        expect(result.families.apart.pbo).toMatchObject({status: 'cannot_compute', reason: 'misaligned_weeks'});
        expect(result.families.apart.spa).toMatchObject({status: 'cannot_compute', reason: 'misaligned_weeks',
            benchmark: 'zero'});
        expect(result.families.apart.dsr.status).toBe('ok');
    });
});

describe('the funding-carry benchmark: its judged daily series, compounded by week', () => {
    test('a hand-made judged series is compounded into the weeks of weekly_r (hand-computed)', () => {
        const runs = path.join(root, 'carry-hand-runs');
        const row = {run_id: 'c1', ledger_sha256: sha256('l'), from: FROM, to: TO};
        // Day 1 to 7 end in week 0, day 8 to 14 in week 1: +1% on day 1 and day 2, -2% on day 8, 0 otherwise
        writeJudged(runs, 'c1', row.ledger_sha256, judgedPoints(i => ({0: 0.01, 1: 0.01, 7: -0.02})[i] || 0));
        const judged = judgedReader(runs)(row);
        expect(judged.points).toHaveLength(WEEKS * 7);
        expect(judged.points[0]).toEqual({time: Date.parse(FROM) + DAY, r: 0.01});
        const window = {from_ms: Date.parse(FROM), to_ms: Date.parse(TO)};
        const w = trials.summariseEquityReturns(judged.points, window, 'USD');
        expect(w.week_start).toBe('2020-01-06');
        expect(w.values[0]).toBeCloseTo(0.0201, 12);       // 1.01 x 1.01 - 1
        expect(w.values[1]).toBeCloseTo(-0.02, 12);
        expect(w.values.slice(2).every(v => v === 0)).toBe(true);
    });

    function carryLedger(name, r) {
        const dir = path.join(root, name);
        const runs = path.join(root, `${name}-runs`);
        const tsmom = writeTrial(dir, {family: 'bench-tsmom', key: 'ls', strategy: 'tsmom',
            weeklyReturn: weeklyReturn(series(51, 0.004, 0.02))});
        writeTrial(dir, {family: 'zone-x', key: 'z', nTrades: 40, weeklyR: series(52, 0, 1),
            weeklyReturn: weeklyReturn(series(53, 0, 0.02))});
        const carry = writeTrial(dir, {family: 'bench-carry', key: 'c', strategy: 'carry', configVersion: 1,
            weeklyReturn: weeklyReturn(series(54, -0.001, 0.03))});
        if (r) writeJudged(runs, carry.runId, carry.ledgerSha256, judgedPoints(r));
        return {dir, runs, carry, tsmom};
    }

    test('B1 and B3 use the compounded judged series; V is the weekly return pool; B3 is against zero', () => {
        const g = gauss(61);
        const daily = Array.from({length: WEEKS * 7}, (_, i) => (i % 3 === 2 ? 0 : 0.0004 + 0.003 * g()));
        const {dir, runs} = carryLedger('carry-ok', i => Math.round(daily[i] * 1e9) / 1e9);
        const out = [];
        run(['--dir', dir, '--runs', runs, '--json'], (m) => out.push(m));
        const result = JSON.parse(out.join('\n'));
        const f = result.families['bench-carry'];
        expect(f.basis).toBe('carry_judged_weekly_usd');
        const weekly = trials.summariseEquityReturns(judgedPoints(i => Math.round(daily[i] * 1e9) / 1e9)
            .map(p => ({time: Date.parse(p.time), r: p.r})), {from_ms: Date.parse(FROM), to_ms: Date.parse(TO)},
        'USD').values;
        const {rows, counts} = load(dir);
        const p = rows.filter(r => r.weekly_return).map(r => stats.weeklyMoments(r.weekly_return.values).sharpe);
        const dsr = stats.deflatedSharpe({weekly, trials: counts.overall.new_trials, trialSharpes: p});
        expect(f.dsr.value).toBeCloseTo(dsr.value, 12);
        expect(f.dsr.variance).toBeCloseTo(stats.sampleVariance(p), 15);
        expect(f.candidate.weeks).toBe(weekly.length);
        const spa = stats.superiorPredictiveAbility({differentials: [weekly], random: seededRandom(1)});
        expect(f.spa).toMatchObject({status: 'ok', benchmark: 'zero', models: 1});
        expect(f.spa.value).toBe(spa.p_consistent);
        expect(f.pbo).toMatchObject({status: 'cannot_compute', reason: 'too_few_parameter_sets'});
        // The one cross-basis statistic says so (docs/eval-stats.md, "Never mixed, with one exception")
        expect(f.dsr.basis_note).toMatch(/^cross-basis: .* judged USD series; V is the pool of weekly BTC return/);
        expect(result.families['bench-tsmom'].dsr).not.toHaveProperty('basis_note');
        const text = [];
        run(['--dir', dir, '--runs', runs], (m) => text.push(m));
        expect(text.join('\n')).toMatch(/family bench-carry:[^]*?deflated Sharpe ratio: .*\[cross-basis: /);
    });

    test('an all-zero judged series is not defined: named, never a zero or a pass', () => {
        const {dir, runs} = carryLedger('carry-zero', () => 0);
        const {rows, counts} = load(dir);
        const f = stats.ledgerStatistics(rows, counts, {reps: 99, judgedFor: judgedReader(runs)})
            .families['bench-carry'];
        for (const k of ['dsr', 'pbo', 'spa']) {
            expect(f[k]).toMatchObject({status: 'cannot_compute', reason: 'judged_series_all_zero', value: null});
            expect(f[k].passes).not.toBe(true);
        }
        expect(f.dsr.detail).toMatch(/not defined, which is not a pass/);
    });

    test('without the judged series the carry family is named, with the runs it needs', () => {
        const {dir, carry} = carryLedger('carry-missing', null);
        const {rows, counts} = load(dir);
        const f = stats.ledgerStatistics(rows, counts, {reps: 99}).families['bench-carry'];
        expect(f.dsr).toMatchObject({status: 'cannot_compute', reason: 'judged_series_missing'});
        expect(f.dsr.detail).toContain(carry.runId);
        expect(f.spa.benchmark).toBe('zero');
    });

    test('a carry configuration can take its judged series from the next finished run', () => {
        const {dir, runs} = carryLedger('carry-fallback', null);
        const rerun = writeTrial(dir, {family: 'bench-carry', key: 'c', strategy: 'carry', configVersion: 1});
        writeJudged(runs, rerun.runId, rerun.ledgerSha256, judgedPoints(i => i % 11 === 0 ? 0.001 : -0.0001));
        const {rows, counts} = load(dir);
        const f = stats.ledgerStatistics(rows, counts, {reps: 99, judgedFor: judgedReader(runs)})
            .families['bench-carry'];
        expect(f.counts).toMatchObject({distinct_configurations: 1, new_trials: 1});
        expect(f.pbo).toMatchObject({parameter_sets: 1, duplicate_records: 0});
        expect(f.spa).toMatchObject({status: 'ok', model_runs: [rerun.runId], duplicate_records: 0});
    });
});

describe('reading the judged daily series', () => {
    const runs = () => path.join(root, 'judged-read');
    const row = (over = {}) => Object.assign({run_id: 'j1', ledger_sha256: sha256('lj'), from: FROM, to: TO}, over);
    const good = () => judgedPoints(() => 0.001);

    test('only a file made from the same run, with well-formed points inside the run, is used', () => {
        const read = judgedReader(runs());
        writeJudged(runs(), 'j1', sha256('lj'), good());
        expect(read(row()).points).toHaveLength(WEEKS * 7);
        expect(read(row({ledger_sha256: sha256('other')}))).toBeNull();
        expect(read(row({run_id: 'j2'}))).toBeNull();                      // no file
        expect(read(row({run_id: '../j1'}))).toBeNull();                   // not one folder name
        expect(read(row({walk_forward: {id: 'w'}}))).toBeNull();
        expect(judgedReader(undefined)(row())).toBeNull();
        const bad = [
            [],                                                            // no point
            good().slice().reverse(),                                      // times not rising
            [{time: FROM, r: 0}],                                          // at the start: no return ends there
            [{time: new Date(Date.parse(TO) + DAY).toISOString(), r: 0}],  // after the end
            [{time: good()[0].time, r: -1.5}],                             // below -1
            [{time: good()[0].time, r: 'x'}],
            [{time: 5, r: 0}],
            [null],
        ];
        for (const points of bad) {
            writeJudged(runs(), 'j3', sha256('lj'), points);
            expect(read(row({run_id: 'j3'}))).toBeNull();
        }
        // The file the risk-bar command of issue #194 writes (src/backtest/riskbar.js) is read as written
        const {judgedDailyDoc} = require('../src/backtest/riskbar');
        const returns = Array.from({length: 14}, (_, i) =>
            ({time: Date.parse(FROM) + (i + 1) * DAY, r: i % 2 ? 0 : 0.01}));
        fs.mkdirSync(path.join(runs(), 'j4'), {recursive: true});
        fs.writeFileSync(path.join(runs(), 'j4', 'judged-daily.json'),
            JSON.stringify(judgedDailyDoc('j4', sha256('lj'), returns), null, 2) + '\n');
        expect(read(row({run_id: 'j4'})).points).toEqual(returns);
        fs.writeFileSync(path.join(runs(), 'j3', 'judged-daily.json'), 'not json');
        expect(read(row({run_id: 'j3'}))).toBeNull();
        fs.writeFileSync(path.join(runs(), 'j3', 'judged-daily.json'), 'null');
        expect(read(row({run_id: 'j3'}))).toBeNull();
    });
});
