/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the profit score (issue #84, docs/eval-profit.md) on hand-built trade logs with known answers: the score,
 * each floor at, just under and just over its threshold, and the ways a strategy or an agent could pass without a real
 * edge. No run folders here (eval.score.run.unit.test.js has them), no network.
 */

const {seededRandom, blockBootstrap, computeMetrics} = require('../src/backtest/metrics');
const S = require('../src/backtest/score');

const DAY = 24 * 3600 * 1000;
const START = Date.UTC(2020, 0, 6);                                   // a Monday
const PERIOD = [{from_ms: Date.UTC(2019, 0, 1), to_ms: Date.UTC(2027, 0, 1)}];
// Most tests read figures and floors, not eligibility, so they bootstrap with fewer replicates to stay fast. A run
// scored with any other replicate count is never eligible (default_thresholds), so tests of eligibility pass FULL.
const REPS = 300;
const FAST = {bootstrapReps: REPS};
const FULL = {config: {}};

const OK_CHECK = {checks: [{name: 'inputs', ok: true}]};

/** One trade per row: R multiple `rs[i]`, entered every `stepDays` days from START, held for one day. */
function logOf(rs, stepDays = 14, start = START) {
    return rs.map((r, i) => ({trade_id: i + 1, entry_ms: start + i * stepDays * DAY,
        exit_ms: start + i * stepDays * DAY + DAY, r_multiple: r}));
}

/** n trades alternating +2 R and -1 R: expectancy 0.5 R for an even n, spread over several years. */
const alternating = (n, first = 2) => Array.from({length: n}, (_, i) => (i % 2 === 0 ? first : -1));

/** The baselines.json fields the score reads, consistent with `own` (the scored trades' n and expectancy). */
function baselinesFor(own, extra = {}) {
    return Object.assign({
        strategy: {trades: own.n, expectancy_r: own.expectancy_r},
        random_entry: {seeds_count: 1000, master_seed: 1, expectancy_r: {distribution: {p95: 0.1,
            p95_ci95: [0.08, 0.12]}}},
    }, extra);
}

/** Score a log with every other input in order: periods, checks, baselines below it, costs at -0.1 R per trade. */
function score(trades, extra = {}) {
    const first = S.scoreRun({trades, outOfSample: PERIOD, verification: OK_CHECK, config: FAST});
    const own = {n: first.sample.out_of_sample, expectancy_r: first.expectancy_r};
    const costed = {trades: trades.map(t => Object.assign({}, t, {r_multiple: t.r_multiple - 0.1}))};
    return S.scoreRun(Object.assign({trades, outOfSample: PERIOD, verification: OK_CHECK, baselines: baselinesFor(own),
        costs2x: costed, config: FAST}, extra));
}

const floorOf = (result, name) => result.floors.find(f => f.name === name);
const failed = (result) => result.floors.filter(f => !f.pass).map(f => f.name);

describe('the score, by hand', () => {
    test.each([[0.5], [1], [-1], [0]])('a log of identical trades of %p R scores exactly that R', (r) => {
        const result = S.scoreRun({trades: logOf(Array(60).fill(r)), outOfSample: PERIOD, verification: OK_CHECK,
            config: {bootstrapReps: REPS}});
        expect(result.score).toBe(r);
        expect(result.expectancy_r).toBe(r);
        expect(result.bootstrap).toMatchObject({low: r, high: r, blocks: 60, reps: REPS, seed: 1});
    });

    test('is the lower bound of the weekly block bootstrap of the out-of-sample trades, no more than the mean', () => {
        const trades = logOf(alternating(120));
        const result = S.scoreRun({trades, outOfSample: PERIOD, verification: OK_CHECK, config: {bootstrapReps: REPS}});
        const boot = blockBootstrap(trades, REPS, 1);
        expect(result.expectancy_r).toBe(0.5);
        expect(result.bootstrap.low).toBe(boot.low);
        expect(result.bootstrap.high).toBe(boot.high);
        expect(result.score).toBe(Math.min(boot.low, 0.5));
        expect(result.score).toBeLessThan(0.5);
        expect(result.score).toBeGreaterThan(0);
        expect(result.sample).toMatchObject({trades_in_log: 120, out_of_sample: 120, in_sample: 0});
    });

    test('is capped at the point estimate: a lopsided log cannot score above its own mean', () => {
        // One +10 R trade among a hundred break-even trades: most resamples hold no big week, a few hold several
        const trades = logOf([10].concat(Array(100).fill(0)), 7);
        const result = S.scoreRun({trades, outOfSample: PERIOD, verification: OK_CHECK, config: {bootstrapReps: REPS}});
        expect(result.expectancy_r).toBeCloseTo(10 / 101, 12);
        expect(result.score).toBeLessThanOrEqual(result.expectancy_r);
    });

    test('uses the seed it is given: the same seed gives the same score, another seed another interval', () => {
        const random = seededRandom(3);
        const trades = logOf(Array.from({length: 120}, () => (random() - 0.3) * 4));
        const run = (seed) => S.scoreRun({trades, outOfSample: PERIOD, verification: OK_CHECK,
            config: {bootstrapReps: REPS, seed}});
        expect(run(1)).toEqual(run(1));
        expect(run(2).bootstrap.seed).toBe(2);
        expect(run(2).bootstrap.low).not.toBe(run(1).bootstrap.low);
    });

    test('a score is not defined without two weekly blocks, and the run is not eligible', () => {
        const result = score(logOf([1, 2, 3], 0), FULL);                          // all three trades in one week
        expect(result.score).toBeNull();
        expect(result.eligible).toBe(false);
        expect(result.summary).toMatch(/score not defined \(fewer than 2 weekly blocks/);
        expect(result.reasons.some(r => r.startsWith('score: not defined'))).toBe(true);
    });

    test('no trades: no score, every floor fails closed', () => {
        const result = score([], FULL);
        expect(result.score).toBeNull();
        expect(result.eligible).toBe(false);
        expect(failed(result)).toEqual(['min_trades', 'min_weekly_blocks', 'max_drawdown', 'year_concentration',
            'costs_doubled', 'random_entry_baseline']);
    });

    test('property: the score never exceeds the point estimate of expectancy', () => {
        const random = seededRandom(7);
        for (let k = 0; k < 120; k++) {
            const n = 2 + Math.floor(random() * 150);
            const mean = (random() - 0.5) * 2;
            const skew = random() < 0.5 ? 1 : 4;
            const rs = Array.from({length: n}, () => mean + (random() - 0.5) * 4 * (random() < 0.15 ? skew : 1));
            const step = [1, 3, 7, 14][Math.floor(random() * 4)];
            const result = S.scoreRun({trades: logOf(rs, step), outOfSample: PERIOD, verification: OK_CHECK,
                config: {bootstrapReps: 50, seed: k}});
            if (result.score !== null) {
                expect(result.score).toBeLessThanOrEqual(result.expectancy_r);
            }
        }
    });
});

describe('a log that passes everything', () => {
    test('is eligible, with all six floors passing and a summary that says so', () => {
        const result = score(logOf(alternating(120)), FULL);
        expect(failed(result)).toEqual([]);
        expect(result.checks.every(c => c.ok)).toBe(true);
        expect(result.eligible).toBe(true);
        expect(result.status).toBe('eligible');
        expect(result.reasons).toEqual([]);
        expect(result.floors).toHaveLength(6);
        expect(result.summary).toMatch(
            /^ELIGIBLE: score 0\.\d+ R \(lower 95% bound of expectancy, 120 out-of-sample trades,/);
        expect(result.summary).toMatch(/all 6 floors passed\.$/);
        expect(result.config).toEqual(S.DEFAULT_CONFIG);
        for (const f of result.floors) {
            expect(f).toEqual(expect.objectContaining({name: expect.any(String), pass: true,
                comparison: expect.any(String), guards_against: expect.any(String)}));
        }
    });
});

describe('floor: at least 100 trades', () => {
    test.each([[99, false], [100, true], [101, true]])('%p trades: pass is %p', (n, pass) => {
        const result = score(logOf(alternating(n)));
        const f = floorOf(result, 'min_trades');
        expect(f).toMatchObject({value: n, threshold: 100, pass: pass});
    });

    test('shows the smallest edge that count can detect beside the count', () => {
        const f = floorOf(score(logOf(alternating(40))), 'min_trades');
        expect(f.pass).toBe(false);
        expect(f.min_detectable_edge_r).toBeGreaterThan(0.4);
        expect(f.detail).toMatch(
            /^40 out-of-sample trades \(0\.\d+ R is the smallest edge 40 trades can reliably detect\)$/);
        const result = score(logOf(alternating(40)), FULL);
        expect(result.summary).toMatch(
            /INELIGIBLE: score .* 40 out-of-sample trades, smallest detectable edge 0\.\d+ R\)/);
        expect(result.summary).toMatch(/failed floors: min_trades/);
        expect(result.eligible).toBe(false);
        expect(result.status).toBe('ineligible');
    });
});

describe('floor: at least 30 weekly blocks', () => {
    /** `weeks` weeks of `perWeek` trades each, +2 R and -1 R alternating so the expectancy stays above 0. */
    function weekly(weeks, perWeek) {
        const rs = alternating(weeks * perWeek);
        return rs.map((r, i) => {
            const week = Math.floor(i / perWeek);
            const at = START + week * 7 * DAY + (i % perWeek) * 3600 * 1000;
            return {trade_id: i + 1, entry_ms: at, exit_ms: at + 1800 * 1000, r_multiple: r};
        });
    }

    test.each([[29, false], [30, true], [31, true]])('%p weeks of trades: pass is %p', (weeks, pass) => {
        expect(floorOf(score(weekly(weeks, 4)), 'min_weekly_blocks')).toMatchObject({value: weeks, threshold: 30,
            pass: pass});
    });

    test('150 trades in 5 weeks have enough trades but too few blocks to trust the interval', () => {
        const result = score(weekly(5, 30), FULL);
        expect(floorOf(result, 'min_trades').pass).toBe(true);
        expect(floorOf(result, 'min_weekly_blocks').pass).toBe(false);
        expect(result.eligible).toBe(false);
    });
});

describe('floor: max drawdown at most 20% at 1% risk per trade', () => {
    const lossesThenWins = (losses) => logOf(Array(losses).fill(-1).concat(Array(150).fill(1)), 14);

    test('22 straight losses cost 1 - 0.99^22, about 19.9%: pass', () => {
        const f = floorOf(score(lossesThenWins(22)), 'max_drawdown');
        expect(f.value).toBeCloseTo((1 - 0.99 ** 22) * 100, 9);
        expect(f).toMatchObject({threshold: 20, pass: true, risk_fraction: 0.01});
    });

    test('23 straight losses cost about 20.6%: fail', () => {
        const result = score(lossesThenWins(23), FULL);
        const f = floorOf(result, 'max_drawdown');
        expect(f.value).toBeCloseTo((1 - 0.99 ** 23) * 100, 9);
        expect(f.pass).toBe(false);
        expect(result.eligible).toBe(false);
    });

    test('a drawdown exactly at the threshold passes, one hair over fails', () => {
        const trades = lossesThenWins(23);
        const measured = floorOf(score(trades), 'max_drawdown').value;
        const at = S.scoreRun({trades, outOfSample: PERIOD, verification: OK_CHECK,
            config: {bootstrapReps: REPS, maxDrawdownPct: measured}});
        const under = S.scoreRun({trades, outOfSample: PERIOD, verification: OK_CHECK,
            config: {bootstrapReps: REPS, maxDrawdownPct: measured - 1e-9}});
        expect(floorOf(at, 'max_drawdown').pass).toBe(true);
        expect(floorOf(under, 'max_drawdown').pass).toBe(false);
    });

    test('a ruined account fails whatever the percentage says', () => {
        const result = S.scoreRun({trades: logOf([-200, 5, 5]), outOfSample: PERIOD, verification: OK_CHECK,
            config: {bootstrapReps: REPS, maxDrawdownPct: 100}});
        const f = floorOf(result, 'max_drawdown');
        expect(f.pass).toBe(false);
        expect(f.detail).toBe('the account is ruined');
    });
});

describe('floor: no calendar year carries more than half of the total R', () => {
    /** One trade per row: [year, R]. */
    const byYear = (rows) => rows.map(([year, r], i) => ({trade_id: i + 1, entry_ms: Date.UTC(year, 5, 1 + i),
        exit_ms: Date.UTC(year, 5, 1 + i, 12), r_multiple: r}));
    const share = (rows) => floorOf(S.scoreRun({trades: byYear(rows), outOfSample: PERIOD, verification: OK_CHECK,
        config: {bootstrapReps: REPS}}), 'year_concentration');

    test('a year with exactly half passes', () => {
        const f = share([[2020, 10], [2021, 5], [2022, 5]]);
        expect(f).toMatchObject({value: 0.5, threshold: 0.5, pass: true});
    });

    test('a year with a little over half fails', () => {
        const f = share([[2020, 11], [2021, 5], [2022, 4]]);
        expect(f.value).toBe(0.55);
        expect(f.pass).toBe(false);
        expect(f.detail).toBe('year 2020 carries the largest share');
    });

    test('a year with a little under half passes', () => {
        expect(share([[2020, 9], [2021, 6], [2022, 5]])).toMatchObject({value: 0.45, pass: true});
    });

    test('one year of data is all one year: fails', () => {
        expect(share([[2021, 1], [2021, 2], [2021, 3]])).toMatchObject({value: 1, pass: false});
    });

    test('a losing sample has no meaningful share: fails with a reason', () => {
        const f = share([[2020, -1], [2021, -2], [2022, 1]]);
        expect(f.pass).toBe(false);
        expect(f.value).toBeNull();
        expect(f.detail).toBe('total R is not above 0: no year share is meaningful');
    });

    test('a good edge that comes from one year is ineligible, and only for that reason', () => {
        // 2023 holds 40 trades at +2 R / -1 R; each other year holds 20 trades barely above break-even
        const rows = [];
        for (let i = 0; i < 40; i++) rows.push([2023, i % 3 === 2 ? -1 : 2]);
        for (const year of [2020, 2021, 2022, 2024]) {
            for (let i = 0; i < 20; i++) rows.push([year, i % 2 === 0 ? 1.1 : -1]);
        }
        const seen = {};
        const trades = rows.map(([year, r], i) => {
            seen[year] = (seen[year] || 0) + 1;
            const at = Date.UTC(year, 0, 1) + (seen[year] - 1) * 8 * DAY;
            return {trade_id: i + 1, entry_ms: at, exit_ms: at + DAY, r_multiple: r};
        });
        expect(trades).toHaveLength(120);
        const result = score(trades, FULL);
        expect(result.expectancy_r).toBeGreaterThan(0.3);
        expect(result.score).toBeGreaterThan(0);
        expect(failed(result)).toEqual(['year_concentration']);
        expect(floorOf(result, 'year_concentration').value).toBeGreaterThan(0.5);
        expect(result.eligible).toBe(false);
    });
});

describe('floor: the score stays at or above 0 at doubled costs', () => {
    const costedAt = (trades, r) => ({trades: trades.map(t => Object.assign({}, t, {r_multiple: r}))});
    const base = logOf(alternating(120));
    const withCosts = (costs2x, extra) => score(base, Object.assign({costs2x}, extra));

    test('a doubled-cost score of exactly 0 passes', () => {
        const f = floorOf(withCosts(costedAt(base, 0)), 'costs_doubled');
        expect(f).toMatchObject({value: 0, threshold: 0, pass: true});
    });

    test('a hair under 0 fails, a hair over passes', () => {
        const under = floorOf(withCosts(costedAt(base, -1e-4)), 'costs_doubled');
        const over = floorOf(withCosts(costedAt(base, 1e-4)), 'costs_doubled');
        expect(under.value).toBeCloseTo(-1e-4, 12);
        expect(under.pass).toBe(false);
        expect(over.value).toBeCloseTo(1e-4, 12);
        expect(over.pass).toBe(true);
    });

    test('a log that fails only at doubled costs is ineligible, and the summary names that floor', () => {
        const result = withCosts({trades: base.map(t => Object.assign({}, t, {r_multiple: t.r_multiple - 0.6}))},
            FULL);
        expect(result.score).toBeGreaterThan(0);                           // good at the stated costs
        expect(failed(result)).toEqual(['costs_doubled']);
        expect(result.eligible).toBe(false);
        expect(result.summary).toMatch(/failed floors: costs_doubled\.$/);
        expect(result.costs_doubled).toMatchObject({multiplier: 2, n: 120});
        expect(result.costs_doubled.score).toBeLessThan(0);
    });

    test('with no doubled-cost run the floor fails closed', () => {
        const result = score(base, {costs2x: undefined, config: {}});
        expect(floorOf(result, 'costs_doubled')).toMatchObject({pass: false, value: null,
            detail: 'no 2x-cost run supplied'});
        expect(result.costs_doubled).toBeNull();
        expect(result.eligible).toBe(false);
    });

    test('a doubled-cost run too short to score fails closed', () => {
        const result = withCosts(costedAt(base.slice(0, 1), 5));
        expect(floorOf(result, 'costs_doubled').pass).toBe(false);
        expect(floorOf(result, 'costs_doubled').detail).toMatch(/^no score at 2x costs \(fewer than 2 weekly blocks/);
    });

    test('the doubled-cost trades are held to the same out-of-sample periods', () => {
        const inSampleWinners = costedAt(base, 0).trades.concat([{trade_id: 999, entry_ms: Date.UTC(2010, 0, 1),
            exit_ms: Date.UTC(2010, 0, 2), r_multiple: 500}]);
        const narrow = [{from_ms: Date.UTC(2019, 0, 1), to_ms: Date.UTC(2027, 0, 1)}];
        const result = score(base, {costs2x: {trades: inSampleWinners}, outOfSample: narrow});
        expect(result.costs_doubled.sample).toMatchObject({in_sample: 1, out_of_sample: 120});
        expect(result.costs_doubled.score).toBe(0);
    });
});

describe('floor: expectancy above the random-entry 95th percentile', () => {
    const trades = logOf(alternating(120));
    const own = {n: 120, expectancy_r: 0.5};
    const withBaselines = (b, extra) => score(trades, Object.assign({baselines: b}, extra));

    test('a baseline 95th percentile equal to the expectancy is not beaten: fail', () => {
        const b = baselinesFor(own);
        b.random_entry.expectancy_r.distribution.p95 = 0.5;
        expect(floorOf(withBaselines(b), 'random_entry_baseline')).toMatchObject({value: 0.5, threshold: 0.5,
            pass: false});
    });

    test('a hair below passes, a hair above fails', () => {
        const b = baselinesFor(own);
        b.random_entry.expectancy_r.distribution.p95 = 0.5 - 1e-6;
        expect(floorOf(withBaselines(b), 'random_entry_baseline').pass).toBe(true);
        b.random_entry.expectancy_r.distribution.p95 = 0.5 + 1e-6;
        expect(floorOf(withBaselines(b), 'random_entry_baseline').pass).toBe(false);
    });

    test('a strategy indistinguishable from random entry fails only this floor', () => {
        const b = baselinesFor(own);
        b.random_entry.expectancy_r.distribution = {p95: 0.62, p95_ci95: [0.6, 0.64]};
        const result = withBaselines(b, FULL);
        expect(failed(result)).toEqual(['random_entry_baseline']);
        expect(floorOf(result, 'random_entry_baseline').threshold_ci95).toEqual([0.6, 0.64]);
        expect(result.eligible).toBe(false);
    });

    test('with no baselines, or none with a percentile, it fails closed', () => {
        expect(floorOf(withBaselines(null), 'random_entry_baseline')).toMatchObject({pass: false,
            detail: 'no baselines supplied'});
        expect(floorOf(withBaselines({random_entry: {}}), 'random_entry_baseline').detail)
            .toBe('the baselines hold no random-entry 95th percentile');
    });

    test('baselines that name no trades, or no interval around the percentile, are read without a crash', () => {
        const b = baselinesFor(own);
        delete b.random_entry.expectancy_r.distribution.p95_ci95;
        const noInterval = floorOf(withBaselines(b), 'random_entry_baseline');
        expect(noInterval).toMatchObject({threshold: 0.1, threshold_ci95: null, pass: true});
        delete b.strategy;
        expect(floorOf(withBaselines(b), 'random_entry_baseline')).toMatchObject({pass: false,
            detail: 'the baselines do not say which trades they were computed on'});
    });

    test('baselines made on other trades do not count (a different count or expectancy)', () => {
        const other = baselinesFor({n: 150, expectancy_r: 0.5});
        expect(floorOf(withBaselines(other), 'random_entry_baseline').pass).toBe(false);
        expect(floorOf(withBaselines(other), 'random_entry_baseline').detail).toMatch(/computed on 150 trades/);
        const drifted = baselinesFor({n: 120, expectancy_r: 0.4});
        expect(floorOf(withBaselines(drifted), 'random_entry_baseline').pass).toBe(false);
    });

    test('baselines with too few seeds, or a chosen master seed, do not count', () => {
        const few = baselinesFor(own);
        few.random_entry.seeds_count = 999;
        expect(floorOf(withBaselines(few), 'random_entry_baseline').detail).toMatch(/999 random seeds; at least 1000/);
        const picked = baselinesFor(own);
        picked.random_entry.master_seed = 77;
        const result = withBaselines(picked);
        expect(floorOf(result, 'random_entry_baseline').pass).toBe(false);
        expect(floorOf(result, 'random_entry_baseline').detail).toMatch(/master seed 77; the score accepts seed 1/);
    });

    test('a trade count or expectancy the baselines cannot describe is no baseline: no expectancy, no verdict', () => {
        const result = S.scoreRun({trades: [], outOfSample: PERIOD, verification: OK_CHECK,
            baselines: baselinesFor({n: 0, expectancy_r: null})});
        expect(floorOf(result, 'random_entry_baseline')).toMatchObject({pass: false,
            detail: 'no expectancy to compare'});
    });
});

describe('out-of-sample trades only', () => {
    const good = logOf(alternating(120));
    const cutoff = [{from_ms: Date.UTC(2019, 0, 1), to_ms: Date.UTC(2027, 0, 1)}];

    test('in-sample trades are excluded and counted, and cannot raise the score', () => {
        const winners = logOf(Array(30).fill(40), 14, Date.UTC(2015, 0, 5));
        const withOld = S.scoreRun({trades: good.concat(winners), outOfSample: cutoff, verification: OK_CHECK,
            config: {bootstrapReps: REPS}});
        const without = S.scoreRun({trades: good, outOfSample: cutoff, verification: OK_CHECK,
            config: {bootstrapReps: REPS}});
        expect(withOld.score).toBe(without.score);
        expect(withOld.expectancy_r).toBe(0.5);
        expect(withOld.sample).toMatchObject({trades_in_log: 150, out_of_sample: 120, in_sample: 30, straddling: 0,
            no_time: 0});
        expect(withOld.warnings[0])
            .toBe('30 in-sample, 0 straddling and 0 untimed trade(s) were left out of the score.');
    });

    test('a trade that crosses a period edge, and one with no time, are excluded and counted', () => {
        const edge = Date.UTC(2020, 6, 1);
        const trades = [
            {trade_id: 1, entry_ms: edge - DAY, exit_ms: edge + DAY, r_multiple: 9},
            {trade_id: 2, entry_ms: null, exit_ms: edge + 2 * DAY, r_multiple: 9},
            {trade_id: 3, entry_ms: edge + 3 * DAY, exit_ms: edge + 4 * DAY, r_multiple: 1},
            {trade_id: 4, entry_ms: edge - 40 * DAY, exit_ms: edge - 39 * DAY, r_multiple: 9},
        ];
        const split = S.splitOutOfSample(trades, [{from_ms: edge, to_ms: edge + 100 * DAY}]);
        expect(split.counts).toEqual({trades_in_log: 4, out_of_sample: 1, in_sample: 1, straddling: 1, no_time: 1});
        expect(split.used.map(t => t.trade_id)).toEqual([3]);
    });

    test('a period end is exclusive and its start inclusive', () => {
        const p = [{from_ms: 1000, to_ms: 2000}];
        const at = (entry, exit) => S.splitOutOfSample([{entry_ms: entry, exit_ms: exit}], p).counts.out_of_sample;
        expect(at(1000, 1999)).toBe(1);
        expect(at(999, 1500)).toBe(0);
        expect(at(1500, 2000)).toBe(0);
    });

    test('with no period declared the score is still shown, but the run is not eligible', () => {
        const result = S.scoreRun({trades: good, verification: OK_CHECK, config: {bootstrapReps: REPS}});
        expect(result.score).toBeGreaterThan(0);
        expect(result.eligible).toBe(false);
        expect(result.status).toBe('input_error');
        expect(result.checks.find(c => c.name === 'out_of_sample_declared')).toMatchObject({ok: false});
    });

    test('doubled-cost trades with no period declared are scored over all of them', () => {
        const result = S.scoreRun({trades: good, costs2x: {trades: good}, verification: OK_CHECK,
            config: {bootstrapReps: REPS}});
        expect(result.costs_doubled).toMatchObject({n: 120, sample: null});
        expect(result.costs_doubled.score).toBeGreaterThan(0);
    });

    test('an input with no trades at all is an empty log, not a crash', () => {
        const result = S.scoreRun({});
        expect(result).toMatchObject({score: null, eligible: false, status: 'input_error'});
        expect(result.sample).toMatchObject({trades_in_log: 0, out_of_sample: 0});
    });

    test('a malformed period is refused', () => {
        expect(() => S.scoreRun({trades: good, outOfSample: [{from_ms: 5, to_ms: 5}], verification: OK_CHECK}))
            .toThrow(/finite from_ms before to_ms/);
        expect(() => S.scoreRun({trades: good, outOfSample: [null], verification: OK_CHECK})).toThrow(S.ScoreError);
    });
});

describe('inputs that are missing or do not verify', () => {
    const trades = logOf(alternating(120));
    const everything = (extra) => score(trades, extra);

    test('no verification at all: ineligible, with the reason, and the score still shown', () => {
        const result = everything(Object.assign({verification: undefined}, FULL));
        expect(result.score).toBeGreaterThan(0);
        expect(result.eligible).toBe(false);
        expect(result.status).toBe('input_error');
        expect(result.summary).toMatch(/^INELIGIBLE \(input error\): score 0\.\d+ R/);
        expect(result.summary).toMatch(/input problems: inputs_verified/);
        expect(result.checks.find(c => c.name === 'inputs_verified').detail)
            .toBe('no verification of the run inputs was supplied');
    });

    test('one failed check makes the run ineligible with its detail among the reasons', () => {
        const result = everything(Object.assign({verification: {checks: [{name: 'run_hashes', ok: true},
            {name: 'trial_finished', ok: false, detail: 'trial tr_x is abandoned, not finished'}]}}, FULL));
        expect(result.eligible).toBe(false);
        expect(result.reasons).toEqual(['trial_finished: trial tr_x is abandoned, not finished']);
        expect(failed(result)).toEqual([]);
    });

    test('a check that is not strictly true is a failure', () => {
        const result = everything({verification: {checks: [{name: 'weird', ok: 'yes'}]}});
        expect(result.checks.find(c => c.name === 'weird').ok).toBe(false);
        expect(result.eligible).toBe(false);
    });

    test('a trade without an R multiple makes the run ineligible instead of vanishing', () => {
        const result = everything({trades: trades.concat([{trade_id: 500, entry_ms: START + 5 * DAY,
            exit_ms: START + 6 * DAY, r_multiple: null, r_null_reason: 'no stop'}])});
        expect(result.checks.find(c => c.name === 'all_trades_have_r')).toMatchObject({ok: false});
        expect(result.eligible).toBe(false);
        expect(result.reasons.find(r => r.startsWith('all_trades_have_r:')))
            .toMatch(/^all_trades_have_r: 1 out-of-sample trade\(s\) have no R multiple/);
    });

    test('metrics that do not describe the trade log fail the run', () => {
        const honest = computeMetrics(trades, {bootstrapReps: 10});
        expect(everything({metrics: honest}).checks.find(c => c.name === 'metrics_match_trade_log').ok).toBe(true);
        const edited = JSON.parse(JSON.stringify(honest));
        edited.expectancy_r.value = 0.9;
        const result = everything({metrics: edited});
        expect(result.checks.find(c => c.name === 'metrics_match_trade_log').ok).toBe(false);
        expect(result.eligible).toBe(false);
        edited.expectancy_r.value = honest.expectancy_r.value;
        edited.sample.trades = 119;
        expect(everything({metrics: edited}).eligible).toBe(false);
        const bare = everything({metrics: {sample: {trades: 120}}});
        expect(bare.checks.find(c => c.name === 'metrics_match_trade_log').ok).toBe(false);
        const none = S.scoreRun({trades: [], outOfSample: PERIOD, verification: OK_CHECK,
            metrics: computeMetrics([], {})});
        expect(none.checks.find(c => c.name === 'metrics_match_trade_log').ok).toBe(true);
    });
});

describe('the configuration', () => {
    test('the defaults are the thresholds the plan states', () => {
        expect(S.DEFAULT_CONFIG).toMatchObject({minTrades: 100, maxDrawdownPct: 20, riskFraction: 0.01,
            maxYearShare: 0.5, costMultiplier: 2, minCostedScore: 0});
        expect(Object.isFrozen(S.DEFAULT_CONFIG)).toBe(true);
        expect(S.resolveConfig()).toEqual(S.DEFAULT_CONFIG);
    });

    test('a run scored with any other threshold is shown but never eligible', () => {
        const trades = logOf(alternating(120));
        const loose = score(trades, {config: {bootstrapReps: REPS, minTrades: 10}});
        expect(floorOf(loose, 'min_trades').threshold).toBe(10);
        expect(loose.eligible).toBe(false);
        expect(loose.checks.find(c => c.name === 'default_thresholds').ok).toBe(false);
        const exact = score(trades, {config: {bootstrapReps: 10000}});
        expect(exact.checks.find(c => c.name === 'default_thresholds').ok).toBe(true);
    });

    test('refuses unknown keys, non-numbers and impossible values', () => {
        expect(() => S.resolveConfig({minTrade: 1})).toThrow('Unknown score setting minTrade');
        expect(() => S.resolveConfig({minTrades: '100'})).toThrow('Score setting minTrades must be a number');
        expect(() => S.resolveConfig({riskFraction: 0.5})).toThrow(/riskFraction must be above 0 and at most 0.02/);
        expect(() => S.resolveConfig({bootstrapReps: 0.5})).toThrow(/bootstrapReps must be a whole number/);
        expect(S.resolveConfig({baselineMasterSeed: null}).baselineMasterSeed).toBeNull();
    });

    test('a null baseline master seed accepts any seed', () => {
        const trades = logOf(alternating(120));
        const own = {n: 120, expectancy_r: 0.5};
        const b = baselinesFor(own);
        b.random_entry.master_seed = 9;
        const result = score(trades, {baselines: b, config: {bootstrapReps: REPS, baselineMasterSeed: null}});
        expect(floorOf(result, 'random_entry_baseline').pass).toBe(true);
    });
});

describe('periods written FROM..TO', () => {
    test('parses dates and zoned date-times', () => {
        expect(S.parsePeriod('2023-01-01..2024-01-01')).toEqual({from_ms: Date.UTC(2023, 0, 1),
            to_ms: Date.UTC(2024, 0, 1)});
        expect(S.parsePeriod('2023-01-01T12:00:00Z..2023-01-02T00:00:00+00:00')).toEqual({
            from_ms: Date.UTC(2023, 0, 1, 12), to_ms: Date.UTC(2023, 0, 2)});
    });

    test.each([
        ['2023-01-01', /FROM\.\.TO/],
        ['..2023-01-01', /FROM\.\.TO/],
        ['2024-01-01..2023-01-01', /ends before it starts/],
        ['2023-01-01T10:00:00..2023-01-02', /must be a UTC date/],
        ['nonsense..2023-01-02', /must be a UTC date/],
    ])('refuses %p', (text, message) => {
        expect(() => S.parsePeriod(text)).toThrow(message);
    });
});
