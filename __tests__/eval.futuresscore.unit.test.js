/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The futures scoring (issue #440; docs/go-no-go/preregistration-futures.md, section 6) on synthetic cells: the pooling
 * rules one by one against hand-worked figures, then six cells built from a seeded generator through every criterion
 * (A1 to A8, B1 to B3, C1 to C4) and the ways each can fail. No engine run, no data file, no network; the reading of
 * real walk-forward folders is in eval.futuresscore.run.unit.test.js.
 */

const F = require('../src/backtest/futuresscore');
const RB = require('../src/backtest/riskbar');
const stats = require('../src/backtest/overfitting');
const score = require('../src/backtest/score');
const stitched = require('../src/backtest/stitchedscore');
const trialsLib = require('../src/backtest/trials');

const DAY = 24 * 3600 * 1000;
const WEEK = 7 * DAY;
const SQRT252 = Math.sqrt(252);
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

/** A small seeded generator (mulberry32), so every figure below is the same on every run. */
function seeded(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// Ten test windows of three months from 2020-05-01 to 2022-11-01 (130 weeks, enough for the SPA test)
const EDGES = Array.from({length: 11}, (_, i) => Date.UTC(2020, 4 + 3 * i, 1));
const WINDOWS = EDGES.slice(0, -1).map((from, i) => ({from_ms: from, to_ms: EDGES[i + 1]}));
const FIRST_MONDAY = Date.UTC(2020, 4, 4);

/**
 * Trades: one a week, in and out inside one window. r is +3 on every `winEvery`-th trade, else -1, so the mean is
 * (3 - (winEvery - 1)) / winEvery: 1/3 for 3, -1/5 for 5. The pattern keeps every calendar year near its share of the
 * weeks, which A5 needs; `shift` moves the pattern so that the cells do not all win in the same week.
 */
function makeTrades(winEvery, shift) {
    const trades = [];
    let id = 1;
    for (let t = FIRST_MONDAY; t + 2 * DAY < EDGES[10]; t += WEEK) {
        const entry = t + 12 * 3600000;
        const exit = entry + 2 * DAY;
        if (!WINDOWS.some(w => entry >= w.from_ms && exit < w.to_ms)) continue;
        trades.push({trade_id: id, entry_ms: entry, exit_ms: exit,
            r_multiple: (id + shift) % winEvery === 0 ? 3 : -1});
        id++;
    }
    return trades;
}

/** The joined daily series of a cell: one return a day at 00:00 UTC, some days skipped (a calendar of its own). */
function makeSeries(rand, drift, skip) {
    const segments = WINDOWS.map((w, k) => {
        const returns = [];
        for (let t = w.from_ms + DAY; t <= w.to_ms; t += DAY) {
            if (t < w.to_ms && skip(t)) continue;
            returns.push({time: t, r: drift + 0.012 * (rand() + rand() + rand() - 1.5)});
        }
        return {fold: k + 1, from_ms: w.from_ms, to_ms: w.to_ms, returns};
    });
    return RB.joinSegments(segments);
}

/** The random entry of the test runs of one cell: per run, per seed, the R and the count of its random trades. */
function makeRandom(rand, seeds, runs) {
    const make = () => Array.from({length: runs}, () => Array.from({length: seeds}, () => {
        const n = 5 + Math.floor(rand() * 3);
        return {sumR: n * (rand() - 0.5) * 0.4, n};
    }));
    return {random_entry: make(), entry_cost_bound: make()};
}

/** One cell of the six, with the figures `readCell` would read from its folders. */
function makeCell(key, seed, options = {}) {
    const rand = seeded(seed);
    const [root, preset] = key.split('-');
    const trades = makeTrades(options.winEvery || 3, seed % 3);
    const weekly = trialsLib.summariseReturns(trades, {from_ms: EDGES[0], to_ms: EDGES[10]}).weekly_r;
    const weeks = weekly.values.length;
    const columns = (mean) => Array.from({length: 4}, (_, j) => Array.from({length: 78}, () =>
        (j === 0 ? mean : 0) + (rand() + rand() - 1) * 2));
    const series = makeSeries(rand, options.drift === undefined ? 0.0015 : options.drift,
        t => options.skipDays && Math.floor(t / DAY) % 7 === 3);
    return {
        key, root: root.toUpperCase(), preset, id: `fsd-${key}`, config12: 'abcdef012345', folds: 10, candidates: 4,
        periods: WINDOWS, halts: options.halts || [],
        checkLists: [[{name: 'test_run_verified', ok: true, detail: null}]],
        configChecks: [{name: 'costs2x_walkforward_config', ok: true, detail: null}],
        trades, trades2: trades.map(t => Object.assign({}, t, {r_multiple: t.r_multiple - 0.02})),
        seedCount: 1000, random: makeRandom(rand, 1000, 10),
        weekly: {status: 'ok', week_start: weekly.week_start, values: weekly.values, weeks},
        bench: {status: 'ok', week_start: weekly.week_start, weeks,
            values: weekly.values.map(() => (rand() - 0.5) * 0.2)},
        training: {layout: {training_folds: [1, 5, 9, 13, 17, 21], weeks: 78, parameter_sets: 4},
            values: columns(0.4)},
        series, doubled: {series: makeSeries(seeded(seed + 99), (options.drift === undefined ? 0.0015 :
            options.drift) - 0.0002, () => false), missing: null},
        inputs: {walk_forward_id: `fsd-${key}`},
    };
}

const KEYS = F.CELLS.map(c => c.key);
/** `options` maps a cell key to its overrides; the GC cells keep a calendar of their own (days skipped). */
const makeCells = (options = {}) => KEYS.map((key, i) => makeCell(key, 100 + i,
    Object.assign({skipDays: key.startsWith('gc')}, options[key])));

const LEDGER = {n: 24, trialSharpes: Array.from({length: 20}, (_, i) => 0.03 + 0.003 * i),
    dispersion: {used: 'all_windows'}};

// ---------------------------------------------------------------------------------------------------------
// The combined account
// ---------------------------------------------------------------------------------------------------------

describe('the combined account (section 6, C1 to C4)', () => {
    const from = Date.UTC(2021, 0, 1);
    const to = from + 3 * DAY;
    const seg = (returns, a = from, b = to) => RB.joinSegments([{fold: 1, from_ms: a, to_ms: b,
        returns: returns.map((r, i) => ({time: a + (i + 1) * DAY, r}))}]);

    test('the return is the summed USD P&L over the summed equity at the previous point', () => {
        // X: +10%, 0%, 0%; Y: 0%, -10%, 0%. Day 1: 100,000 / 2,000,000. Day 2: -100,000 / 2,100,000. Day 3: 0
        const r = F.combineAccounts([seg([0.1, 0, 0]), seg([0, -0.1, 0])]).returns.map(x => x.r);
        expect(r[0]).toBeCloseTo(0.05, 12);
        expect(r[1]).toBeCloseTo(-100000 / 2100000, 12);
        expect(r[2]).toBeCloseTo(0, 12);
    });

    test('a cell with no daily point on a date has no P&L that day, and the date is kept', () => {
        const y = RB.joinSegments([{fold: 1, from_ms: from, to_ms: to,
            returns: [{time: from + 2 * DAY, r: -0.1}, {time: to, r: 0}]}]);
        const r = F.combineAccounts([seg([0.1, 0, 0]), y]).returns;
        expect(r.map(x => x.time)).toEqual([from + DAY, from + 2 * DAY, to]);
        expect(r[0].r).toBeCloseTo(0.05, 12);
        expect(r[1].r).toBeCloseTo(-100000 / 2100000, 12);
    });

    test('the equity of every cell resets at a window edge, so the edge makes no return', () => {
        const mid = from + 2 * DAY;
        const two = (a, b) => RB.joinSegments([
            {fold: 1, from_ms: from, to_ms: mid, returns: [{time: from + DAY, r: a}, {time: mid, r: 0}]},
            {fold: 2, from_ms: mid, to_ms: to + DAY, returns: [{time: mid + DAY, r: b}, {time: to + DAY, r: 0}]},
        ]);
        // Window 1 ends with X at +50% and Y flat; window 2 starts again at 1,000,000 each: day 3 is +10% / 2
        const r = F.combineAccounts([two(0.5, 0.1), two(0, 0)]).returns.map(x => x.r);
        expect(r).toHaveLength(4);
        expect(r[0]).toBeCloseTo(0.25, 12);
        expect(r[2]).toBeCloseTo(0.05, 12);
    });

    test('cells with other windows are refused, and a wiped-out account stays at -100%', () => {
        expect(() => F.combineAccounts([seg([0, 0, 0]), seg([0, 0], from, from + 2 * DAY)]))
            .toThrow(/do not share their test windows/);
        const r = F.combineAccounts([seg([-1, 0.5, 0]), seg([-1, 0.5, 0])]).returns.map(x => x.r);
        expect(r).toEqual([-1, -1, -1]);
    });
});

describe('weekly series added across cells', () => {
    const ok = (values, week = '2020-05-04') => ({status: 'ok', week_start: week, values});

    test('are summed week by week and rounded to a millionth', () => {
        expect(F.sumWeekly([ok([1, 2.0000004]), ok([0.5, -1])])).toEqual({status: 'ok', week_start: '2020-05-04',
            values: [1.5, 1], weeks: 2});
    });

    test('a series that cannot be built, or covers other weeks, is named', () => {
        expect(F.sumWeekly([ok([1]), {status: 'cannot_compute', reason: 'test_series_missing', detail: 'x'}]))
            .toMatchObject({status: 'cannot_compute', reason: 'test_series_missing'});
        expect(F.sumWeekly([ok([1, 2]), ok([1, 2], '2020-05-11')])).toMatchObject({reason: 'misaligned_weeks'});
        expect(F.sumWeekly([ok([1, 2]), ok([1])])).toMatchObject({reason: 'misaligned_weeks'});
    });
});

// ---------------------------------------------------------------------------------------------------------
// The six cells through every criterion
// ---------------------------------------------------------------------------------------------------------

describe('six cells that all hold an edge', () => {
    let result;
    beforeAll(() => {
        result = F.scoreCells(makeCells(), LEDGER);
    }, 120000);

    const byId = (g) => Object.fromEntries(g.criteria.map(c => [c.id, c]));

    test('the pooled result passes every criterion, A1 to A8, B1 to B3 and C1 to C4, and decides', () => {
        expect(result.pooled.criteria.map(c => c.id)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8',
            'B1', 'B2', 'B3', 'C1', 'C2', 'C3', 'C4']);
        expect(result.pooled.failed).toEqual([]);
        expect(result).toMatchObject({status: 'pass', passes: true, failed: [], days_per_year: 252,
            kind: 'futures_score', preregistration: expect.stringMatching(/section 6$/)});
        expect(result.decides).toMatch(/pooled result of the six cells, with A8/);
    });

    test('the pooled trades are the six cells\' trades together, in exit-time order', () => {
        const cells = makeCells();
        const pooled = F.pooledTrades(cells, c => c.trades);
        expect(pooled).toHaveLength(sum(cells.map(c => c.trades.length)));
        expect(pooled.every((t, i) => i === 0 || t.exit_ms >= pooled[i - 1].exit_ms)).toBe(true);
        expect(result.pooled.trades).toBe(pooled.length);
        expect(byId(result.pooled).A2).toMatchObject({value: pooled.length, threshold: 100, pass: true});
        const own = score.measure(pooled, score.resolveConfig());
        expect(byId(result.pooled).A1.value).toBeCloseTo(own.score, 12);
        expect(result.pooled.total_r).toBeCloseTo(sum(pooled.map(t => t.r_multiple)), 9);
    });

    test('A7 stitches seed s over every test run of every cell: total R over total trades, both entry models', () => {
        const cells = makeCells();
        const runs = cells.flatMap(c => c.random.random_entry);
        expect(runs).toHaveLength(60);
        const manual = Array.from({length: 1000}, (_, s) => sum(runs.map(r => r[s].sumR)) / sum(runs.map(r => r[s].n)));
        const block = result.pooled.statistics.random_entry.random_entry;
        expect(block).toMatchObject({seeds_count: 1000, seeds_with_value: 1000, entry_fill: 'market'});
        expect(block.expectancy_r.distribution.mean).toBeCloseTo(sum(manual) / 1000, 12);
        expect(result.pooled.statistics.random_entry.entry_cost_bound).toMatchObject({entry_fill: 'maker_open'});
        expect(byId(result.pooled).A7).toMatchObject({pass: true});
        expect(byId(result.pooled).A7.threshold).toBeCloseTo(block.expectancy_r.distribution.p95, 12);
    });

    test('A6 is the profit score of the pooled doubled-cost trades', () => {
        const cells = makeCells();
        const doubled = score.measure(F.pooledTrades(cells, c => c.trades2), score.resolveConfig());
        expect(byId(result.pooled).A6.value).toBeCloseTo(doubled.score, 12);
    });

    test('B1 deflates the pooled weekly R with the ledger\'s N, never below the parameter sets run', () => {
        const b1 = byId(result.pooled).B1;
        expect(b1).toMatchObject({pass: true, threshold: 0.95, comparison: '>='});
        expect(result.pooled.statistics.dsr).toMatchObject({trials: 24, weeks: 132});
        expect(result.pooled.statistics.dsr.variance).toBe(stats.sampleVariance(LEDGER.trialSharpes));
        // N is the larger of the ledger's count and the sets the group's cells ran: one cell ran 4, six ran 24
        const small = F.criterionB1({status: 'ok', values: Array.from({length: 60}, (_, i) => (i % 7) - 2.5)},
            makeCells().slice(0, 1), {n: 2, trialSharpes: [0.01, 0.02]});
        expect(small.statistic.trials).toBe(4);
    });

    test('B2 is one matrix whose column is the six cells\' training weeks added, S = 16', () => {
        const cells = makeCells();
        const columns = cells[0].training.values.map((col, j) => col.map((_, i) =>
            Math.round(sum(cells.map(c => c.training.values[j][i])) * 1e6) / 1e6));
        const direct = stats.backtestOverfitting(columns, {blocks: 16, random: require('../src/backtest/metrics')
            .seededRandom(2)});
        const b2 = byId(result.pooled).B2;
        expect(b2.value).toBe(direct.value);
        expect(result.pooled.statistics.pbo).toMatchObject({parameter_sets: 4, blocks: 16, combinations: 12870,
            training_folds: [1, 5, 9, 13, 17, 21]});
        expect(result.pooled.statistics.pbo.logits).toBeUndefined();
        expect(b2).toMatchObject({pass: true, comparison: '<=', threshold: 0.25});
    });

    test('B3 tests the pooled weekly R against the pooled random-entry series, one model, 10,000 resamples', () => {
        const spa = result.pooled.statistics.spa;
        expect(spa).toMatchObject({models: 1, reps: 10000, weeks: 132, block_length: Math.ceil(Math.cbrt(132))});
        expect(byId(result.pooled).B3).toMatchObject({pass: true, threshold: 0.05, comparison: '<='});
    });

    test('C1 to C4 are on the combined account and C1 is annualised with sqrt(252), not sqrt(365)', () => {
        const cells = makeCells();
        const series = F.combineAccounts(cells.map(c => c.series));
        // The Sharpe ratio of the daily returns, worked out here with the Mertens variance of the pre-registration
        const rs = series.returns.map(x => x.r);
        const n = rs.length;
        const mean = sum(rs) / n;
        const sd = Math.sqrt(sum(rs.map(r => (r - mean) ** 2)) / (n - 1));
        const m2 = sum(rs.map(r => (r - mean) ** 2)) / n;
        const skew = sum(rs.map(r => (r - mean) ** 3)) / n / m2 ** 1.5;
        const kurt = sum(rs.map(r => (r - mean) ** 4)) / n / m2 ** 2;
        const sr = mean / sd;
        const se = Math.sqrt((1 + sr * sr / 2 - skew * sr + (kurt - 3) / 4 * sr * sr) / n);
        const c1 = byId(result.pooled).C1;
        expect(c1.value).toBeCloseTo((sr - 1.96 * se) * SQRT252, 9);
        expect(c1.detail).toBe(`sqrt(252), ${n} daily returns`);
        expect(RB.metricsOf(series, 252).sharpe.value / RB.metricsOf(series).sharpe.value)
            .toBeCloseTo(Math.sqrt(252 / 365), 12);
        expect(byId(result.pooled).C2).toMatchObject({pass: true, threshold: 0.2});
        expect(byId(result.pooled).C3).toMatchObject({pass: true, threshold: 0.5});
        expect(byId(result.pooled).C4).toMatchObject({pass: true, threshold: 0});
    });

    test('every instrument and every cell is scored too, A8 only on the pooled result and the instruments', () => {
        expect(result.instruments.map(g => [g.label, g.cells])).toEqual([['ES', ['es-daily', 'es-hourly']],
            ['NQ', ['nq-daily', 'nq-hourly']], ['GC', ['gc-daily', 'gc-hourly']]]);
        expect(result.cells.map(g => g.label)).toEqual(KEYS);
        expect(result.instruments.every(g => g.criteria.some(c => c.id === 'A8'))).toBe(true);
        expect(result.cells.every(g => !g.criteria.some(c => c.id === 'A8'))).toBe(true);
        expect(result.a8.map(x => [x.instrument, x.pass])).toEqual([['ES', true], ['NQ', true], ['GC', true]]);
        // A cell's own trades: 130 weeks of one trade each, less the weeks that straddle a window edge
        expect(result.cells[0].trades).toBe(makeCells()[0].trades.length);
        expect(result.cells.every(g => g.criteria.length === 14)).toBe(true);
    });

    test('the printed lines give the verdict first and then every criterion of every group', () => {
        const lines = F.renderLines(result);
        expect(lines[0]).toBe('POOLED OUT-OF-SAMPLE RESULT (decides, with A8): PASS');
        expect(lines[1]).toMatch(/^POOLED: \d+ trades, total R /);
        expect(lines.filter(l => /^ {2}(pass|FAIL) A8 /.test(l))).toHaveLength(4);
        expect(lines.filter(l => /^CELL /.test(l))).toHaveLength(6);
        expect(lines.filter(l => /^INSTRUMENT /.test(l))).toHaveLength(3);
        expect(lines.some(l => /^ {2}pass C1 .*sqrt\(252\)/.test(l))).toBe(true);
    });
});

describe('A pooled pass can be carried by one market; A8 says no', () => {
    test('an instrument with a negative total R fails A8 and the test, though the pooled criteria hold', () => {
        const cells = makeCells({'gc-daily': {winEvery: 5}, 'gc-hourly': {winEvery: 5}});
        const g = F.scoreGroup('pooled', 'pooled', cells, LEDGER);
        expect(g.criteria.find(c => c.id === 'A1').pass).toBe(true);
        expect(g.failed).toEqual([]);                                   // A8 is added by scoreCells
        const result = F.scoreCells(cells, LEDGER);
        expect(result.a8.map(x => [x.instrument, x.pass])).toEqual([['ES', true], ['NQ', true], ['GC', false]]);
        expect(result.failed).toEqual(['A8']);
        expect(result).toMatchObject({status: 'fail', passes: false});
        expect(result.pooled.criteria.find(c => c.id === 'A8').detail).toMatch(/GC FAIL/);
        expect(result.instruments[2].failed).toContain('A8');
        expect(F.renderLines(result)[0]).toBe('POOLED OUT-OF-SAMPLE RESULT (decides, with A8): FAIL; failed: A8');
    }, 120000);

    test('an instrument with no trade at all fails A8', () => {
        expect(F.criterionA8({trades: 0, total_r: null})).toMatchObject({pass: false, value: null});
        expect(F.criterionA8({trades: 3, total_r: 0})).toMatchObject({pass: false});
        expect(F.criterionA8({trades: 3, total_r: 0.1})).toMatchObject({pass: true, detail: '3 trades'});
    });
});

/**
 * A cell whose every fold was flat, as `readCell` reads it: no test run, so no trade, no doubled-cost trade, no random
 * entry and no input check of a run; zero in every week of its weekly and random-entry series; a zero return at every
 * daily point of its windows (go/no-go section 3: "zero trades and zero return", "never skipped"). Its training trials
 * ran, so its B2 columns stay.
 */
function flatCell(cell) {
    const zeros = () => RB.joinSegments(WINDOWS.map((w, k) => {
        const returns = [];
        for (let t = w.from_ms + DAY; t <= w.to_ms; t += DAY) returns.push({time: t, r: 0});
        return {fold: k + 1, from_ms: w.from_ms, to_ms: w.to_ms, returns};
    }));
    const weeks = (s) => Object.assign({}, s, {values: s.values.map(() => 0)});
    return Object.assign({}, cell, {trades: [], trades2: [], random: {random_entry: [], entry_cost_bound: []},
        checkLists: [], configChecks: [], weekly: weeks(cell.weekly), bench: weeks(cell.bench), series: zeros(),
        doubled: {series: zeros(), missing: null}});
}

/** The six cells with `flat` (cell keys) all-flat. */
const withFlat = (flat, options) => makeCells(options).map(c => (flat.includes(c.key) ? flatCell(c) : c));

describe('a cell whose every fold was flat enters the pool as zero trades and zero return (#598)', () => {
    const byId = (g) => Object.fromEntries(g.criteria.map(c => [c.id, c]));
    let result;
    let cells;
    beforeAll(() => {
        cells = withFlat(['es-daily']);
        result = F.scoreCells(cells, LEDGER);
    }, 120000);

    test('the pool is scored: its trades are the other five cells\', every criterion is computed as written', () => {
        const others = cells.filter(c => c.key !== 'es-daily');
        expect(result.pooled.trades).toBe(sum(others.map(c => c.trades.length)));
        expect(result.cells.map(g => g.trades)).toEqual(cells.map(c => c.trades.length));
        expect(result.cells[0]).toMatchObject({label: 'es-daily', trades: 0});
        expect(result.status).not.toBe('input_error');
        // B1 and B3 add the flat cell's zero weeks: computed, not "not computable"
        const pooled = byId(result.pooled);
        for (const id of ['B1', 'B3']) {
            expect(Number.isFinite(pooled[id].value)).toBe(true);
            expect(pooled[id].detail).not.toMatch(/not computable/);
        }
        expect(result.pooled.statistics.dsr.weeks).toBe(cells[1].weekly.values.length);
        // The pooled result here is the five cells' edge, A8 included: a flat cell does not stop a pass
        expect(result).toMatchObject({status: 'pass', passes: true, failed: []});
    });

    test('the zero weeks are added, not skipped: the pooled weekly R is the other five cells\' sum', () => {
        const five = F.sumWeekly(cells.slice(1).map(c => c.weekly));
        const six = F.sumWeekly(cells.map(c => c.weekly));
        expect(six).toEqual(five);
        expect(six.weeks).toBe(cells[0].weekly.values.length);
    });

    test('the combined account holds the flat cell\'s USD 1,000,000 at a zero return (C1 to C4)', () => {
        // Each day's return is the five cells' P&L over all six cells' equity: the flat cell holds its equity
        const five = F.combineAccounts(cells.slice(1).map(c => c.series));
        const six = F.combineAccounts(cells.map(c => c.series));
        expect(six.returns.length).toBeGreaterThanOrEqual(five.returns.length);
        const first = cells.slice(1).map(c => c.series.returns.find(x => x.time === six.returns[0].time));
        const pnl = sum(first.map(x => (x ? x.r : 0) * F.START_EQUITY_USD));
        expect(six.returns[0].r).toBeCloseTo(pnl / (6 * F.START_EQUITY_USD), 12);
        expect(byId(result.pooled).C4.pass).toBe(true);
    });

    test('A8 of an instrument is its two cells together: the flat cell adds no trade and no R', () => {
        const es = result.instruments[0];
        const hourly = result.cells.find(g => g.label === 'es-hourly');
        expect(es).toMatchObject({label: 'ES', trades: hourly.trades});
        expect(es.total_r).toBeCloseTo(hourly.total_r, 12);
        expect(byId(es).A8).toMatchObject({pass: hourly.total_r > 0, detail: `${hourly.trades} trades`});
    });

    test('an instrument whose two cells were both flat has no OOS trade and fails A8; the test fails', () => {
        const r = F.scoreCells(withFlat(['gc-daily', 'gc-hourly']), LEDGER);
        expect(r.instruments[2]).toMatchObject({label: 'GC', trades: 0});
        expect(byId(r.instruments[2]).A8).toMatchObject({pass: false, value: null, detail: '0 trades'});
        expect(r.a8.map(x => [x.instrument, x.pass])).toEqual([['ES', true], ['NQ', true], ['GC', false]]);
        expect(r.failed).toContain('A8');
        expect(r).toMatchObject({status: 'fail', passes: false});
        expect(r.status).not.toBe('input_error');
    }, 120000);

    test('every cell flat: zero trades, every criterion that cannot be computed is not passing, a fail', () => {
        const r = F.scoreCells(withFlat(KEYS), LEDGER);
        expect(r).toMatchObject({status: 'fail', passes: false});
        expect(r.pooled.trades).toBe(0);
        expect(r.pooled.checks).toEqual([]);                                   // no input error
        for (const g of [r.pooled, ...r.instruments, ...r.cells]) {
            for (const c of g.criteria.filter(x => x.value === null)) expect([g.label, c.id, c.pass]).toEqual(
                [g.label, c.id, false]);
        }
        const pooled = byId(r.pooled);
        expect(pooled.A2).toMatchObject({value: 0, pass: false});
        expect(pooled.A3).toMatchObject({value: 0, pass: false});
        expect(r.a8.every(x => x.pass === false && x.detail === '0 trades')).toBe(true);
        expect(r.failed).toEqual(expect.arrayContaining(['A1', 'A2', 'A3', 'A5', 'A6', 'A7', 'A8', 'B1', 'B3', 'C1',
            'C3', 'C4']));
        // Only two are computed and hold: C2 (no drawdown, no halt) and B2 (the training matrix, which flat folds have)
        expect(r.pooled.criteria.filter(c => c.pass).map(c => [c.id, c.value])).toEqual([['B2', expect.any(Number)],
            ['C2', 0]]);
        expect(pooled.B1.detail).toMatch(/^not computable: zero_return_variance/);
        expect(pooled.C1.detail).toBe('not defined: daily returns have no variance');
        expect(pooled.C3).toMatchObject({value: 0, pass: false});
    }, 120000);
});

describe('the ways a pooled criterion fails', () => {
    const pooled = (cells) => F.scoreGroup('pooled', 'pooled', cells, LEDGER);
    const failedOf = (g) => Object.fromEntries(g.criteria.filter(c => !c.pass).map(c => [c.id, c]));

    test('a halt in any cell\'s test window fails A4 and C2 for the pool, and is named', () => {
        const cells = makeCells();
        cells[3] = Object.assign({}, cells[3], {halts: [{fold: 4, limit: 'daily-loss'}]});
        const failed = failedOf(pooled(cells));
        expect(Object.keys(failed)).toEqual(['A4', 'C2']);
        expect(failed.A4.detail).toMatch(/halted by daily-loss \(fold 4\)/);
        expect(failed.C2.detail).toMatch(/halted by daily-loss/);
    }, 120000);

    test('a missing doubled-cost result fails C4 with its reason', () => {
        const cells = makeCells();
        cells[1] = Object.assign({}, cells[1], {doubled: {series: null, missing: 'no doubled-cost file'},
            trades2: []});
        const failed = failedOf(pooled(cells));
        expect(failed.C4.detail).toMatch(/not computable: es-hourly: no doubled-cost file/);
        expect(failed.C4.value).toBeNull();
        expect(Object.keys(failed)).toEqual(['C4']);
    }, 120000);

    test('too few trades fail A2 and A3, and a training window a cell lacks makes B2 not computable', () => {
        const cells = makeCells().map(c => Object.assign({}, c, {trades: c.trades.slice(0, 10),
            trades2: c.trades2.slice(0, 10)}));
        cells[2] = Object.assign({}, cells[2], {training: {reason: 'training_series_missing',
            detail: 'c02 fold 5 (missing)'}});
        const failed = failedOf(pooled(cells));
        expect(failed.A2).toMatchObject({value: 60, threshold: 100});
        expect(failed.A3.pass).toBe(false);
        expect(failed.B2.detail).toBe('not computable: training_series_missing');
    }, 120000);

    test('cells that ran other parameter sets, or other training windows, give no pooled B2', () => {
        const cells = makeCells();
        cells[1] = Object.assign({}, cells[1], {candidates: 3});
        expect(F.criterionB2(cells).criterion.detail).toBe('not computable: misaligned_weeks');
        const other = makeCells();
        other[1] = Object.assign({}, other[1], {training: Object.assign({}, other[1].training,
            {layout: {training_folds: [1, 5, 9], weeks: 39, parameter_sets: 4}})});
        expect(F.criterionB2(other).criterion.pass).toBe(false);
        const short = makeCells().map(c => Object.assign({}, c, {training: Object.assign({}, c.training,
            {values: c.training.values.map(col => col.slice(0, 20))})}));
        expect(F.criterionB2(short).criterion).toMatchObject({pass: false, value: null,
            detail: expect.stringMatching(/^not computable: too_few_weeks: 20 weeks give 1 per block/)});
    });

    test('too few weeks, a bad B1 pool and a random-entry series of other weeks are named', () => {
        const cells = makeCells();
        expect(F.criterionB1({status: 'cannot_compute', reason: 'test_series_missing'}, cells, LEDGER).criterion)
            .toMatchObject({pass: false, value: null, detail: 'not computable: test_series_missing'});
        const short = F.criterionB1({status: 'ok', values: [1, 2, 3]}, cells, LEDGER).criterion;
        expect(short.detail).toBe('not computable: too_few_weeks: 3 weeks, fewer than 30');
        const bad = F.criterionB1({status: 'ok', values: Array.from({length: 60}, (_, i) => i % 3)}, cells,
            {n: 24, trialSharpes: Array(30).fill(0.1)});
        expect(bad.criterion.detail).toMatch(/not computable: .*below the 30 distinct configurations/);
        const weekly = {status: 'ok', week_start: '2020-05-04', values: Array(130).fill(0.1)};
        expect(F.criterionB3(weekly, {status: 'cannot_compute', reason: 'test_series_missing'}).criterion.detail)
            .toBe('not computable: random-entry series: test_series_missing');
        expect(F.criterionB3(weekly, {status: 'ok', week_start: '2020-05-11', values: Array(130).fill(0)})
            .criterion.detail).toMatch(/random-entry weeks differ/);
        expect(F.criterionB3({status: 'cannot_compute', reason: 'x'}, weekly).criterion.pass).toBe(false);
        const short3 = F.criterionB3({status: 'ok', week_start: 'w', values: [1, 2, 3]},
            {status: 'ok', week_start: 'w', values: [0, 0, 0]});
        expect(short3.criterion.detail).toMatch(/too_few_weeks/);
    });

    test('a pooled series that cannot be joined fails C1 to C4 by name, and an unnamed bug is not hidden', () => {
        const cells = makeCells();
        cells[0] = Object.assign({}, cells[0], {series: {segments: [], returns: []}});
        const c = F.criteriaC(cells).criteria;
        expect(c.map(x => [x.id, x.pass])).toEqual([['C1', false], ['C2', false], ['C3', false], ['C4', false]]);
        expect(c[0].detail).toMatch(/not computable: the cells do not share their test windows/);
        const bad = makeCells();
        bad[0] = Object.assign({}, bad[0], {series: null});
        expect(() => F.criteriaC(bad)).toThrow(TypeError);
        const doubledBad = makeCells();
        doubledBad[0] = Object.assign({}, doubledBad[0], {doubled: {series: {segments: [], returns: []},
            missing: null}});
        expect(F.criteriaC(doubledBad).criteria[3].detail).toMatch(/do not share their test windows/);
        const doubledBug = makeCells();
        doubledBug[0] = Object.assign({}, doubledBug[0], {doubled: {series: null, missing: null}});
        expect(F.criteriaC(doubledBug).criteria[3].detail).toMatch(/not computable: es-daily: null/);
    });
});

describe('the cells must be the six of the pre-registration, with one fold layout', () => {
    test('a missing, unknown or repeated cell is refused by name', () => {
        const spec = (cell) => ({cell, walkForward: 'w', costs2x: 'c', log: 'l'});
        expect(() => F.scoreFuturesCells(KEYS.slice(1).map(spec)))
            .toThrow(/Missing: es-daily; unknown or repeated: none/);
        expect(() => F.scoreFuturesCells(KEYS.concat(['es-daily', 'zz-daily']).map(spec)))
            .toThrow(/unknown or repeated: es-daily, zz-daily/);
        expect(F.CELLS.map(c => c.key)).toEqual(['es-daily', 'es-hourly', 'nq-daily', 'nq-hourly', 'gc-daily',
            'gc-hourly']);
        expect(Object.isFrozen(F.CELLS)).toBe(true);
    });

    test('cells with other test windows, folds or parameter sets are not one test', () => {
        const cells = makeCells();
        cells[4] = Object.assign({}, cells[4], {periods: WINDOWS.slice(1)});
        expect(() => F.scoreCells(cells, LEDGER)).toThrow(/gc-daily does not have the test windows, folds and param/);
        expect(() => F.scoreCells(cells, LEDGER)).toThrow(F.FuturesScoreError);
    });

    test('a pooled result with a failed input check is an input error, not a pass or a fail', () => {
        const cells = makeCells();
        cells[0] = Object.assign({}, cells[0], {checkLists: [[{name: 'test_run_verified', ok: false,
            detail: 'hash differs'}]]});
        const g = F.scoreGroup('pooled', 'pooled', cells, LEDGER);
        expect(g).toMatchObject({status: 'input_error', passes: false});
        expect(g.checks).toEqual([{name: 'test_run_verified', ok: false, detail: 'hash differs'}]);
        const lines = F.renderLines({status: 'input_error', passes: false, failed: [], pooled: g, instruments: [],
            cells: []});
        expect(lines[0]).toBe('POOLED OUT-OF-SAMPLE RESULT (decides, with A8): INPUT ERROR');
        expect(lines).toContain('  INPUT test_run_verified: hash differs');
    }, 120000);
});

describe('a cell\'s B2 columns from its ledger rows', () => {
    test('a config that is not the walk-forward\'s, or has another fold count, names its reason', () => {
        const config = {from: '2019-05-01T00:00:00.000Z', to: '2025-12-01T00:00:00.000Z', trainMonths: 12,
            testMonths: 3, mode: 'rolling', candidates: [{}, {}]};
        const wf = {config12: '000000000000', folds: 22, candidates: 2, rows: []};
        expect(F.trainingOf(wf, config)).toMatchObject({reason: 'training_fold_table_missing',
            detail: expect.stringMatching(/does not belong to this walk-forward/)});
        const hash = require('../src/backtest/walkforward').configHash(config);
        const same = {config12: hash.slice(0, 12), folds: 21, candidates: 2, rows: []};
        expect(F.trainingOf(same, config)).toMatchObject({detail: expect.stringMatching(/another number of folds/)});
        expect(F.trainingOf(Object.assign({}, same, {folds: 101}), config)).toMatchObject({reason: 'too_many_folds'});
        expect(F.trainingOf(Object.assign({}, same, {folds: 22}), config)).toMatchObject({
            reason: 'training_series_missing'});
    });
});

describe('the pieces the futures scoring shares with the single score', () => {
    test('stitchedRandomEntry is randomEntryPerRun stitched, so a walk-forward scores as before', () => {
        const perRun = {random_entry: [[{sumR: 2, n: 4}, {sumR: 0, n: 0}], [{sumR: -1, n: 2}, {sumR: 0, n: 0}]],
            entry_cost_bound: [[{sumR: 1, n: 1}, {sumR: 1, n: 1}]]};
        const out = stitched.stitchRuns(perRun, 2);
        expect(out.random_entry).toMatchObject({seeds_count: 2, seeds_with_value: 1, seeds_without_value: 1});
        expect(out.random_entry.expectancy_r.distribution.mean).toBeCloseTo(1 / 6, 12);
        expect(out.entry_cost_bound).toMatchObject({seeds_with_value: 2, entry_fill: 'maker_open'});
        expect(stitched.stitchedRandomEntry([], 3).random_entry).toMatchObject({seeds_count: 3, seeds_with_value: 0});
        // the seed count defaults to the pre-registered 1,000 in all three
        expect(stitched.randomEntryPerRun([])).toEqual({random_entry: [], entry_cost_bound: []});
        expect(stitched.stitchRuns({random_entry: [], entry_cost_bound: []}).random_entry.seeds_count).toBe(1000);
        expect(stitched.stitchedRandomEntry([]).entry_cost_bound.seeds_count).toBe(1000);
    });

    test('seriesMetrics annualises with the days per year it is given and defaults to 365', () => {
        const rm = require('../src/backtest/riskmetrics');
        const pts = [1, 1.01, 1.0, 1.03, 1.02, 1.05].map((equity, i) => ({time: i * DAY, equity}));
        const a = rm.seriesMetrics(pts);
        const b = rm.seriesMetrics(pts, 252);
        expect(a.sharpe.value * Math.sqrt(252 / 365)).toBeCloseTo(b.sharpe.value, 12);
        expect(a.sharpe.standard_error * Math.sqrt(252 / 365)).toBeCloseTo(b.sharpe.standard_error, 12);
        expect(a.annualised_return.days_per_year).toBe(365);
        expect(b.annualised_return.days_per_year).toBe(252);
        expect(b.annualised_volatility.value).toBeCloseTo(a.annualised_volatility.value * Math.sqrt(252 / 365), 12);
        expect(RB.criterionC4({from_ms: 0, returns: pts.slice(1).map((p, i) => ({time: p.time, r:
            p.equity / pts[i].equity - 1}))}, null, 252).inputs.annualisation).toBe('sqrt(252)');
        expect(RB.criterionC1({from_ms: 0, returns: [{time: DAY, r: 0.1}]}).inputs).toEqual({daily_returns: 1});
    });
});

describe('ledger N and V', () => {
    test('are read from the trial ledger of the repo the way the single score reads them', () => {
        const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'fsd-ledger-'));
        try {
            const ctx = F.ledgerContext(dir);
            expect(ctx).toMatchObject({n: 0, trialSharpes: []});
            expect(ctx.dispersion.used).toBeDefined();
        } finally {
            require('fs').rmSync(dir, {recursive: true, force: true});
        }
        const bad = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'fsd-ledger-'));
        try {
            require('fs').writeFileSync(require('path').join(bad, 'writer-x.jsonl'), 'not json\n');
            expect(() => F.ledgerContext(bad)).toThrow(F.FuturesScoreError);
        } finally {
            require('fs').rmSync(bad, {recursive: true, force: true});
        }
    });
});

describe('the random entry of the six cells on futures bars (issue #466)', () => {
    const B = require('../src/backtest/baselines');
    const MINUTE = 60000;
    const SEEDS = 20;
    const SPEC = {ES: {fee: 2.30, price: 4000}, NQ: {fee: 2.30, price: 15000}, GC: {fee: 2.55, price: 2000}};
    const settingsOf = (root, fee) => B.costSettings({instrument: `${root}-DATED`, venue: 'cme', cmeFutures: {
        dataset: 'x', root, feePerSideUsd: fee}, broker: {slippageTicks: 2}});

    /** Two days of synthetic minute bars on a random walk, with a roll at minute 1500 (the new contract is 3 up). */
    function futuresFold(rand, settings, price, fold) {
        const n = 2880;
        const tick = settings.tickSize;
        const rows = [];
        let p = price;
        for (let i = 0; i < n; i++) {
            const open = p;
            p = Math.round((p + (rand() - 0.5) * 12 * tick) / tick) * tick + (i === 1500 ? 3 : 0);
            rows.push([open, Math.max(open, p) + 2 * tick, Math.min(open, p) - 2 * tick, p]);
        }
        const col = (k) => Float64Array.from(rows.map(r => r[k]));
        const bars = {length: n, time: Float64Array.from(rows.map((_, i) => EDGES[fold] + i * MINUTE)), open: col(0),
            high: col(1), low: col(2), close: col(3)};
        const trades = Array.from({length: 4}, (_, i) => ({trade_id: i + 1, side: i % 2 ? 'short' : 'long',
            r_multiple: i % 2 ? 1.5 : -1, planned_entry: price, planned_stop: price + (i % 2 ? 1 : -1) * 40 * tick,
            planned_target: price - (i % 2 ? 1 : -1) * 80 * tick, entry_ms: EDGES[fold] + i * 1000,
            exit_ms: EDGES[fold] + i * 1000 + 60000, holding_minutes: 90}));
        return {fold: fold + 1, bars, rolls: [{index: 1500, shift: 3, oldPrice: price + 1, newPrice: price + 4}],
            settings, trades};
    }

    test('each cell draws its random trades on the futures settings, rolls included, and the pool scores', () => {
        const cells = makeCells().map((cell, i) => {
            const rand = seeded(500 + i);
            const spec = SPEC[cell.root];
            const settings = settingsOf(cell.root, spec.fee);
            const folds = [0, 1, 2].map(k => futuresFold(rand, settings, spec.price, k));
            return Object.assign({}, cell, {seedCount: SEEDS, random: stitched.randomEntryPerRun(folds, SEEDS)});
        });
        for (const cell of cells) {
            expect(cell.random.random_entry).toHaveLength(3);
            expect(cell.random.random_entry[0]).toHaveLength(SEEDS);
            expect(cell.random.random_entry[0].every(s => Number.isFinite(s.sumR) && s.n > 0)).toBe(true);
        }
        const result = F.scoreCells(cells, LEDGER);
        const a7 = result.pooled.criteria.find(c => c.id === 'A7');
        expect(a7.value).not.toBeNull();
        expect(a7.detail).toMatch(/the baselines use 20 random seeds/);
        expect(result.pooled.statistics.random_entry.random_entry.seeds_count).toBe(SEEDS);
        expect(result.pooled.checks).toEqual([]);
        expect(result.status).not.toBe('input_error');
    }, 120000);

    test('a roll inside the window changes the random trades that cross it, and only those', () => {
        const fold = futuresFold(seeded(7), settingsOf('ES', 2.30), 4000, 0);
        const withRoll = stitched.randomEntryPerRun([fold], SEEDS);
        const without = stitched.randomEntryPerRun([Object.assign({}, fold, {rolls: []})], SEEDS);
        expect(withRoll.random_entry).not.toEqual(without.random_entry);
        expect(withRoll.random_entry[0].map(s => s.n)).toEqual(without.random_entry[0].map(s => s.n));
    });
});

describe('the record the holdout gate reads: verdicts and provenance (issue #525)', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const crypto = require('crypto');
    const {configHash, normaliseConfig} = require('../src/backtest/walkforward');
    const holdout = require('../src/backtest/futuresholdout');
    const {freezeBlock, PROSE} = require('./fixtures/futures-holdout-setup');

    const KEYS = F.CELLS.map(c => c.key);
    const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');
    const HEAD = 'a'.repeat(40);
    const DATA = 'd'.repeat(64);
    const clean = {commit: HEAD, clean: true, dirty_count: 0};
    let repo;
    let doc;
    const raw = {};
    const configs = {};
    const bound = {};

    beforeAll(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-score-record-'));
        fs.mkdirSync(path.join(repo, F.CONFIG_DIR), {recursive: true});
        for (const key of KEYS) {
            const file = `fsd-${key}.walkforward.json`;
            const text = fs.readFileSync(path.join(__dirname, '..', F.CONFIG_DIR, file), 'utf8');
            fs.writeFileSync(path.join(repo, F.CONFIG_DIR, file), text);
            raw[key] = text;
            configs[key] = sha(text);
            bound[key] = configHash(normaliseConfig(JSON.parse(text)));
        }
        doc = PROSE + freezeBlock({configs, manifest: DATA});
    });

    afterAll(() => {
        fs.rmSync(repo, {recursive: true, force: true});
    });

    /** A result as scoreCells gives it, with only the fields recordFields reads. */
    const result = ({status = 'pass', pooledFailed = [], a8 = [true, true, true], inputs} = {}) => ({status,
        pooled: {failed: pooledFailed}, a8: a8.map((pass, i) => ({instrument: F.ROOTS[i], pass})),
        inputs: inputs || Object.fromEntries(KEYS.map(k => [k, {walk_forward_config_sha256: bound[k],
            dataset_manifest_sha256: [DATA]}]))});
    const fields = (r, env = {}) => F.recordFields(r, Object.assign({git: [clean, clean], repoRoot: repo,
        docText: doc, parseFreeze: holdout.parseHoldoutFreeze}, env));

    test('a passing score at a clean commit names its commit, the frozen commit, the one manifest and the configs',
        () => {
            const out = fields(result());
            expect(out.verdicts).toEqual({pooled: 'pass', a8: 'pass', decides: 'pass'});
            expect(out.provenance).toEqual({commit: HEAD, tree_clean: true, dirty_count: 0,
                frozen_commit: 'f'.repeat(40), freeze_error: null, node_version: process.version,
                dataset_manifest_sha256: DATA,
                dataset_manifest_note: null, config_sha256: configs,
                config_matches_walk_forward: Object.fromEntries(KEYS.map(k => [k, true])), trial_code: [],
                ledger_sha256: null, ledger_n: null, cells: []});
        });

    test('the cells\' inputs are named relative to the repository root, so the gate can score them again (#529)',
        () => {
        const specs = [{cell: 'es-daily', walkForward: path.join(repo, 'walkforward', 'wf-es'),
            costs2x: path.join(repo, 'walkforward', 'wf-es', 'costs2x', 'c'), log: path.join(repo, 'logs', 'es.log'),
            config12: 'abcdef012345'}, {cell: 'nq-daily', walkForward: path.join(repo, '..', 'elsewhere'),
            costs2x: path.join(repo, 'c2'), log: path.join(repo, 'l')}];
        expect(fields(result(), {specs}).provenance.cells).toEqual([
            {cell: 'es-daily', walk_forward: 'walkforward/wf-es', costs2x: 'walkforward/wf-es/costs2x/c',
                log: 'logs/es.log', config12: 'abcdef012345'},
            // a folder outside the repository is named as it is; the gate refuses it
            {cell: 'nq-daily', walk_forward: '../elsewhere', costs2x: 'c2', log: 'l', config12: null}]);
    });

    test('the trials\' code is merged over the cells, and the ledger the score read is named', () => {
        const r = result();
        r.inputs['es-daily'].trial_code = [{commit: HEAD, dirty: false, trials: 10}];
        r.inputs['gc-hourly'].trial_code = [{commit: HEAD, dirty: false, trials: 6},
            {commit: 'b'.repeat(40), dirty: true, trials: 1}];
        r.ledger = {n: 52, sha256: 'e'.repeat(64)};
        expect(fields(r).provenance).toMatchObject({trial_code: [{commit: HEAD, dirty: false, trials: 16},
            {commit: 'b'.repeat(40), dirty: true, trials: 1}], ledger_sha256: 'e'.repeat(64), ledger_n: 52});
        r.ledger = {n: 1.5};
        expect(fields(r).provenance).toMatchObject({ledger_sha256: null, ledger_n: null});
    });

    test('the ledger fingerprint names each file by name, line count and chain head, in file order', () => {
        const a = {file: 'a.jsonl', count: 2, head: 'h1'};
        const b = {file: 'b.jsonl', count: 5, head: 'h2'};
        expect(F.ledgerFingerprint({files: [b, a]})).toBe(F.ledgerFingerprint({files: [a, b]}));
        expect(F.ledgerFingerprint({files: [a, Object.assign({}, b, {count: 6})]}))
            .not.toBe(F.ledgerFingerprint({files: [a, b]}));
        expect(F.ledgerFingerprint({files: []})).toBe(sha('[]'));
    });

    test('the verdicts: A8 apart from the pooled criteria, and an input error fails the pooled verdict', () => {
        expect(fields(result({status: 'fail', pooledFailed: ['A8'], a8: [true, false, true]})).verdicts)
            .toEqual({pooled: 'pass', a8: 'fail', decides: 'fail'});
        expect(fields(result({status: 'fail', pooledFailed: ['B2']})).verdicts)
            .toEqual({pooled: 'fail', a8: 'pass', decides: 'fail'});
        expect(fields(result({status: 'input_error'})).verdicts.pooled).toBe('fail');
        expect(fields(result({a8: [true, true]})).verdicts.a8).toBe('fail');
    });

    test('the commit: a dirty tree, HEAD that moved during the score, or no git', () => {
        const dirty = {commit: HEAD, clean: false, dirty_count: 2};
        expect(fields(result(), {git: [dirty, clean]}).provenance).toMatchObject({commit: HEAD, tree_clean: false,
            dirty_count: 2});
        expect(fields(result(), {git: [clean, dirty]}).provenance.tree_clean).toBe(false);
        const moved = {commit: 'b'.repeat(40), clean: true, dirty_count: 0};
        expect(fields(result(), {git: [clean, moved]}).provenance).toMatchObject({commit: null, tree_clean: false});
        const none = F.gitState(() => {
            throw new Error('not a git repository');
        });
        expect(none).toEqual({commit: null, clean: null, dirty_count: null});
        expect(fields(result(), {git: [none, none]}).provenance).toMatchObject({commit: null, tree_clean: false});
        const calls = [];
        expect(F.gitState((args) => {
            calls.push(args);
            return args[0] === 'rev-parse' ? `${HEAD}\n` : ' M src/app.js\n?? x\n';
        })).toEqual({commit: HEAD, clean: false, dirty_count: 2});
        expect(calls[1]).toEqual(['status', '--porcelain', '--untracked-files=all', '--', '.',
            ':(exclude)eval/trials']);
    });

    test('the freeze block: none yet, or unreadable, gives no frozen commit and says why', () => {
        const unfilled = PROSE + '<!-- futures-freeze:start -->\nNot yet filled.\n<!-- futures-freeze:end -->\n';
        expect(fields(result(), {docText: unfilled}).provenance).toMatchObject({frozen_commit: null,
            freeze_error: expect.stringMatching(/not ready/)});
        expect(fields(result(), {docText: null}).provenance.frozen_commit).toBeNull();
    });

    test('the dataset: two manifests, or a run naming none, give no single sha256 and a note', () => {
        const two = result({inputs: Object.fromEntries(KEYS.map((k, i) => [k, {walk_forward_config_sha256: bound[k],
            dataset_manifest_sha256: [i === 3 ? 'e'.repeat(64) : DATA]}]))});
        expect(fields(two).provenance).toMatchObject({dataset_manifest_sha256: null,
            dataset_manifest_note: expect.stringMatching(/name 2 dataset manifest sha256 values/)});
        const none = result({inputs: Object.fromEntries(KEYS.map(k => [k, {dataset_manifest_sha256: []}]))});
        expect(fields(none).provenance.dataset_manifest_note).toMatch(/1 dataset manifest sha256 values \(none\)/);
        expect(fields(result({inputs: {}})).provenance.dataset_manifest_sha256).toBeNull();
    });

    test('the configs: a missing file, a walk-forward from another config, a config that does not normalise', () => {
        const file = path.join(repo, F.CONFIG_DIR, 'fsd-gc-daily.walkforward.json');
        const other = result();
        other.inputs['nq-hourly'].walk_forward_config_sha256 = 'e'.repeat(64);
        expect(fields(other).provenance.config_matches_walk_forward).toMatchObject({'nq-hourly': false,
            'es-daily': true});
        try {
            fs.unlinkSync(file);
            expect(fields(result()).provenance).toMatchObject({config_sha256: {'gc-daily': null},
                config_matches_walk_forward: {'gc-daily': false}});
            fs.writeFileSync(file, '{"family": "BAD FAMILY"}');
            expect(fields(result()).provenance.config_matches_walk_forward['gc-daily']).toBe(false);
        } finally {
            fs.writeFileSync(file, raw['gc-daily']);
        }
    });
});
