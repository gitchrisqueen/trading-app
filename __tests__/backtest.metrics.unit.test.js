/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the backtest metrics (src/backtest/metrics.js, issue #58). Every expected value is worked out by hand in
 * the comments, from a trade list small enough to check with a pencil.
 */

const {computeMetrics, blockBootstrap, seededRandom, tCritical, drawdownR, drawdownPct, wilson, WEEK_MS,
    MONDAY_EPOCH_MS} = require('../src/backtest/metrics');

const DAY = 24 * 3600 * 1000;
const MIN = 60000;

/** A trade row with only the fields the metrics read. */
function trade(id, r, exitMs, extra = {}) {
    return Object.assign({trade_id: id, r_multiple: r, entry_ms: exitMs - 10 * MIN, exit_ms: exitMs, fees_r: 0.1,
        funding_r: 0, open_at_end: false, r_null_reason: null}, extra);
}

// R by trade, in exit order: 3, -1, -1, 2, -1, -1, -1, 3, 0, 1. The first four exit in 2024, the other six in 2025.
const R = [3, -1, -1, 2, -1, -1, -1, 3, 0, 1];
const EXITS = [
    Date.UTC(2024, 0, 2), Date.UTC(2024, 0, 9), Date.UTC(2024, 0, 16), Date.UTC(2024, 0, 23),
    Date.UTC(2025, 0, 7), Date.UTC(2025, 0, 14), Date.UTC(2025, 0, 21), Date.UTC(2025, 0, 28),
    Date.UTC(2025, 1, 4), Date.UTC(2025, 1, 11),
];
const SAMPLE = R.map((r, i) => trade(i + 1, r, EXITS[i]));
const WINDOW = {from_ms: Date.UTC(2024, 0, 1), to_ms: Date.UTC(2026, 0, 1)};

describe('hand-built sample of 10 trades', () => {
    const m = computeMetrics(SAMPLE, {window: WINDOW, seed: 7, bootstrapReps: 2000});

    test('trade count and exclusions', () => {
        expect(m.sample.trades).toBe(10);
        expect(m.exclusions).toMatchObject({trades_in_log: 10, trades_in_metrics: 10, trades_excluded: 0});
    });

    test('win rate: 4 wins (3, 2, 3, 1), 5 losses, 1 breakeven; 4 / 10 = 0.4', () => {
        expect(m.win_rate).toMatchObject({value: 0.4, wins: 4, losses: 5, breakeven: 1, n: 10});
        // Wilson 95% interval of 4 / 10: centre (0.4 + 1.96^2 / 20) / (1 + 1.96^2 / 10) = 0.5921 / 1.3842 = 0.4278,
        // half-width 1.96 * sqrt(0.24 / 10 + 1.96^2 / 400) / 1.3842 = 1.96 * 0.18413 / 1.3842 = 0.2607
        expect(m.win_rate.ci95_wilson[0]).toBeCloseTo(0.1682, 3);
        expect(m.win_rate.ci95_wilson[1]).toBeCloseTo(0.6873, 3);
    });

    test('expectancy: total 3 - 5 + 2 + 3 + 0 + 1 = 4 over 10 trades = 0.4 R', () => {
        expect(m.expectancy_r.value).toBeCloseTo(0.4, 12);
        expect(m.expectancy_r.total_r).toBeCloseTo(4, 12);
        // squared deviations from 0.4: 2.6^2 = 6.76 (x2), (-1.4)^2 = 1.96 (x5), 1.6^2 = 2.56, 0.4^2 = 0.16,
        // 0.6^2 = 0.36. Sum 13.52 + 9.8 + 2.56 + 0.16 + 0.36 = 26.4. Variance 26.4 / 9, sd 1.71270, se = sd / sqrt(10)
        expect(m.expectancy_r.stdev_r).toBeCloseTo(Math.sqrt(26.4 / 9), 12);
        expect(m.expectancy_r.standard_error).toBeCloseTo(0.541603, 6);
    });

    test('median: sorted -1 x5, 0, 1, 2, 3, 3; the 5th and 6th are -1 and 0, so -0.5', () => {
        expect(m.median_r).toEqual({value: -0.5, n: 10});
    });

    test('profit factor: gross profit 9, gross loss 5, 9 / 5 = 1.8', () => {
        expect(m.profit_factor).toMatchObject({value: 1.8, gross_profit_r: 9, gross_loss_r: 5, n: 10});
    });

    test('average win 9 / 4 = 2.25 (n 4); average loss -5 / 5 = -1 (n 5)', () => {
        expect(m.average_win_r).toEqual({value: 2.25, n: 4});
        expect(m.average_loss_r).toEqual({value: -1, n: 5});
    });

    test('max drawdown in R: cumulative 3 2 1 3 2 1 0 3 3 4, peak 3 until the last, worst 3 - 0 = 3', () => {
        expect(m.max_drawdown_r).toEqual({value: 3, n: 10});
    });

    test('max drawdown in percent of equity at 0.5% and 1% risk', () => {
        // Equity multiplies by (1 + f * R) per trade. At f = 0.01: 1.03, 1.0197, 1.009503, 1.029693, then three
        // losses to 1.029693 * 0.99^3 = 0.999109. The peak is 1.03, so the drop is 1 - 0.999109 / 1.03 = 2.999%,
        // a little under 3 R * 1% = 3% because compounding shrinks each loss.
        const pct = m.max_drawdown_pct.find(d => d.risk_fraction === 0.01);
        expect(pct.n).toBe(10);
        expect(pct.max_drawdown_pct).toBeCloseTo(2.999, 3);
        expect(m.max_drawdown_pct.map(d => d.risk_fraction)).toEqual([0.005, 0.01]);
    });

    test('longest losing streak: R <= 0 in a row. -1 -1, then -1 -1 -1, then 0: the longest is 3', () => {
        expect(m.longest_losing_streak).toMatchObject({value: 3, n: 10});
    });

    test('results by year: 2024 holds 3 - 1 - 1 + 2 = 3 R in 4 trades; 2025 holds 1 R in 6', () => {
        expect(m.by_year).toEqual([
            {year: 2024, n: 4, total_r: 3, mean_r: 0.75, win_rate: 0.5, small_sample: true},
            {year: 2025, n: 6, total_r: 1, mean_r: 1 / 6, win_rate: 2 / 6, small_sample: true},
        ]);
    });

    test('share of total R from the best year (3 / 4) and from the best 5% (ceil(0.5) = 1 trade: 3 / 4)', () => {
        expect(m.best_year_share_of_total_r).toMatchObject({value: 0.75, year: 2024, year_total_r: 3, n: 10});
        expect(m.best_5pct_trades_share_of_total_r).toMatchObject({value: 0.75, top_trades: 1, top_total_r: 3});
    });

    test('fees: 10 trades x 0.1 R = 1 R; funding 0', () => {
        expect(m.fees_r.value).toBeCloseTo(1, 12);
        expect(m.funding_r.value).toBe(0);
    });

    test('smallest reliably detectable edge: (t(9) + 0.8416) * se, se the larger of the two standard errors', () => {
        // plain se = 0.541603. The weekly bootstrap implies half-width / 1.96. The larger of the two is used.
        // With the plain se: (2.262157 + 0.841621) * 0.541603 = 1.6810 R; the 95% interval half-width t * se = 1.2252 R
        const d = m.min_detectable_edge_r;
        expect(d).toMatchObject({n: 10, power: 0.8});
        expect(d.standard_error_plain).toBeCloseTo(0.541603, 6);
        expect(d.standard_error_used).toBeGreaterThanOrEqual(d.standard_error_plain);
        expect(d.standard_error_used).toBeCloseTo(Math.max(0.541603, d.bootstrap_half_width / 1.959964), 5);
        expect(d.value).toBeCloseTo((2.26215716 + 0.8416212) * d.standard_error_used, 6);
        expect(d.ci_half_width_95).toBeCloseTo(2.26215716 * d.standard_error_used, 6);
        expect(d.value).toBeGreaterThan(d.ci_half_width_95);
        expect(d.value).toBeGreaterThanOrEqual(1.681);
    });

    test('with the bootstrap wider than the plain error, the bootstrap error is the one used', () => {
        // 40 weeks; the first 20 weeks hold only wins, the rest only losses: the weeks differ far more than the
        // trades inside them, so the block interval is wider than the plain one
        const monday = (k) => MONDAY_EPOCH_MS + k * WEEK_MS;
        const rows = Array.from({length: 80}, (_, i) =>
            trade(i + 1, i < 40 ? 1.5 : -1, monday(Math.floor(i / 2)) + DAY));
        const d = computeMetrics(rows, {seed: 1, bootstrapReps: 2000}).min_detectable_edge_r;
        expect(d.bootstrap_half_width / 1.959964).toBeGreaterThan(d.standard_error_plain);
        expect(d.standard_error_used).toBeCloseTo(d.bootstrap_half_width / 1.959964, 6);
    });

    test('trades per month: 10 trades over 24.016 months', () => {
        expect(m.trades_per_month.n).toBe(10);
        expect(m.trades_per_month.value).toBeCloseTo(10 / (730 / (365.25 / 12)), 2);       // window is 730 days
    });

    test('a small sample says so, in words', () => {
        expect(m.warnings.join(' ')).toMatch(/Very small sample: 10 trades/);
        expect(m.warnings.join(' ')).toMatch(/below the 100-trade floor/);
        expect(m.warnings.join(' ')).toMatch(/weekly blocks/);
        expect(m.warnings.join(' ')).toMatch(/no larger than the smallest edge/);
    });

    test('the same input and seed give the identical object', () => {
        const again = computeMetrics(SAMPLE.slice().reverse(), {window: WINDOW, seed: 7, bootstrapReps: 2000});
        expect(again).toEqual(m);
    });
});

describe('every figure carries its sample size', () => {
    test('each scalar metric has n, each yearly row has n', () => {
        const m = computeMetrics(SAMPLE, {window: WINDOW});
        for (const key of ['win_rate', 'expectancy_r', 'median_r', 'profit_factor', 'average_win_r', 'average_loss_r',
            'max_drawdown_r', 'longest_losing_streak', 'exposure', 'trades_per_month', 'best_year_share_of_total_r',
            'best_5pct_trades_share_of_total_r', 'fees_r', 'funding_r', 'min_detectable_edge_r']) {
            expect(typeof m[key].n).toBe('number');
        }
        m.max_drawdown_pct.forEach(d => expect(typeof d.n).toBe('number'));
        m.by_year.forEach(y => expect(typeof y.n).toBe('number'));
    });

    test('the same holds for an empty run, where nothing is defined', () => {
        const m = computeMetrics([], {window: WINDOW});
        expect(m.sample.trades).toBe(0);
        expect(m.expectancy_r).toMatchObject({value: null, n: 0, reason: 'no trades'});
        expect(m.win_rate.value).toBeNull();
        expect(m.warnings.join(' ')).toMatch(/No trades/);
        expect(m.by_year.map(y => [y.year, y.n, y.total_r])).toEqual([[2024, 0, null], [2025, 0, null]]);
        expect(m.max_drawdown_pct).toEqual([]);
    });
});

describe('exclusions are counted, never silent', () => {
    test('trades without an R multiple stay out of the figures and are counted by reason', () => {
        const rows = SAMPLE.concat([
            trade(11, null, EXITS[9] + DAY, {r_null_reason: 'planned risk is zero or not finite'}),
            trade(12, null, EXITS[9] + 2 * DAY, {r_null_reason: 'planned risk is zero or not finite'}),
            trade(13, null, null, {exit_ms: null, open_at_end: true,
                r_null_reason: 'open at the end of the run and no mark price was given'}),
            trade(14, null, EXITS[9] + 3 * DAY, {r_null_reason: null}),
        ]);
        const m = computeMetrics(rows, {window: WINDOW, unfilledBrackets: 5});
        expect(m.sample.trades).toBe(10);
        expect(m.expectancy_r.value).toBeCloseTo(0.4, 12);
        expect(m.exclusions).toEqual({
            trades_in_log: 14, trades_in_metrics: 10, trades_excluded: 4,
            excluded_by_reason: {
                'planned risk is zero or not finite': 2,
                'open at the end of the run and no mark price was given': 1,
                'no R multiple': 1,
            },
            never_filled_brackets: 5, open_at_end_of_run: 1,
        });
        expect(m.warnings.join(' ')).toMatch(/4 of 14 trades have no R multiple/);
        expect(m.warnings.join(' ')).toMatch(/1 trade\(s\) were still open/);
        expect(m.trades_per_month.n).toBe(14);       // the rate counts every trade in the log
    });
});

describe('figures that are not defined are null with a reason, never 0 or Infinity', () => {
    test('no losing trade: no profit factor and no average loss', () => {
        const m = computeMetrics([trade(1, 2, EXITS[0]), trade(2, 1, EXITS[1])], {window: WINDOW});
        expect(m.profit_factor).toMatchObject({value: null, gross_profit_r: 3, n: 2});
        expect(m.profit_factor.reason).toMatch(/no losing trade/);
        expect(m.average_loss_r).toMatchObject({value: null, n: 0});
    });

    test('no winning trade: no average win; total R not above 0 gives no share of it', () => {
        const m = computeMetrics([trade(1, -1, EXITS[0]), trade(2, -0.5, EXITS[1])], {window: WINDOW});
        expect(m.average_win_r).toMatchObject({value: null, n: 0});
        expect(m.profit_factor.value).toBe(0);              // gross profit 0 over gross loss 1.5 is a real 0
        expect(m.best_year_share_of_total_r.value).toBeNull();
        expect(m.best_5pct_trades_share_of_total_r.reason).toMatch(/not above 0/);
    });

    test('one trade: no standard error, no interval, no detectable edge', () => {
        const m = computeMetrics([trade(1, 2, EXITS[0])], {window: WINDOW});
        expect(m.expectancy_r).toMatchObject({value: 2, standard_error: null, bootstrap_ci95: null,
            ci_excludes_zero: null, ci_reliable: false});
        expect(m.expectancy_r.standard_error_reason).toMatch(/fewer than 2/);
        expect(m.expectancy_r.bootstrap_reason).toMatch(/fewer than 2 weekly blocks/);
        expect(m.min_detectable_edge_r).toMatchObject({value: null, n: 1});
        expect(m.warnings.join(' ')).toMatch(/Very small sample: 1 trade\./);
    });

    test('identical R in every trade: zero variance, so no detectable edge is reported', () => {
        const m = computeMetrics([trade(1, 1, EXITS[0]), trade(2, 1, EXITS[1]), trade(3, 1, EXITS[2])],
            {window: WINDOW});
        expect(m.min_detectable_edge_r.value).toBeNull();
        expect(m.min_detectable_edge_r.reason).toMatch(/zero variance/);
    });

    test('no replay window: exposure and trades per month are null with a reason', () => {
        const m = computeMetrics(SAMPLE, {});
        expect(m.exposure.value).toBeNull();
        expect(m.trades_per_month).toMatchObject({value: null, n: 10});
        expect(m.by_year.map(y => y.year)).toEqual([2024, 2025]);
    });
});

describe('exposure', () => {
    // Window 1,000 minutes. Trade A: bars at minutes 0..99 (entry bar 0, exit bar 99 inclusive = 100 bars).
    // Trade B: minutes 50..149 (100 bars), overlapping A for 50. Union = 0..149 = 150 minutes. 150 / 1000 = 0.15.
    // Trade C starts before the window and is clipped: exit bar at minute 9 -> 10 minutes inside. Total 160.
    const from = Date.UTC(2024, 0, 1);
    const window = {from_ms: from, to_ms: from + 1000 * MIN};
    const span = (a, b) => trade(1, 1, from + b * MIN, {entry_ms: from + a * MIN});

    test('union of the bars in a position over the window, clipped to it', () => {
        const rows = [span(0, 99), span(50, 149), span(-20, 9)];
        const m = computeMetrics(rows.map((r, i) => Object.assign(r, {trade_id: i + 1, r_multiple: 1})), {window});
        // C covers -20..9 clipped to 0..9 = 10 bars, which A already covers: the union stays 150
        expect(m.exposure.in_position_minutes).toBe(150);
        expect(m.exposure.value).toBeCloseTo(0.15, 12);
        expect(m.exposure.window_minutes).toBe(1000);
    });

    test('a trade wholly outside the window adds nothing', () => {
        const m = computeMetrics([span(2000, 2010), span(0, 9)].map((r, i) => Object.assign(r, {trade_id: i + 1})),
            {window});
        expect(m.exposure.value).toBeCloseTo(0.01, 12);
    });
});

describe('drawdown and streak helpers', () => {
    test('R drawdown counts the start as a peak: a first loss is a drawdown', () => {
        expect(drawdownR([-1, -1, 2])).toBe(2);
        expect(drawdownR([])).toBe(0);
        expect(drawdownR([1, 1, 1])).toBe(0);
    });

    test('percent drawdown compounds a fixed fraction: +1R then -1R at 1% is exactly 1%', () => {
        // equity 1 -> 1.01 -> 1.01 * 0.99; peak 1.01; drop = 1 - 0.99 = 1%
        expect(drawdownPct([1, -1], 0.01).max_drawdown_pct).toBeCloseTo(1, 10);
        expect(drawdownPct([1, -1], 0.01).final_equity_multiple).toBeCloseTo(0.9999, 12);
    });

    test('a loss beyond 1 / fraction ruins the account and the drawdown is 100%', () => {
        const d = drawdownPct([-1, 5], 1);
        expect(d).toMatchObject({max_drawdown_pct: 100, ruined: true, final_equity_multiple: 0});
    });

    test('a loss worse than -1R (slippage) is drawn in full', () => {
        // 1 - 0.01 * 1.5 = 0.985 -> 1.5% drawdown
        expect(drawdownPct([-1.5], 0.01).max_drawdown_pct).toBeCloseTo(1.5, 10);
    });
});

describe('bootstrap', () => {
    // Weekly blocks: a trade's block is the UTC week (Monday to Sunday) of its exit.
    const monday = (k) => MONDAY_EPOCH_MS + k * WEEK_MS;

    test('the generator and the interval are deterministic for a seed, and differ across seeds', () => {
        const a = seededRandom(5);
        const b = seededRandom(5);
        expect([a(), a(), a()]).toEqual([b(), b(), b()]);
        const draws = Array.from({length: 1000}, seededRandom(9));
        expect(Math.min(...draws)).toBeGreaterThanOrEqual(0);
        expect(Math.max(...draws)).toBeLessThan(1);
        expect(draws.reduce((x, y) => x + y, 0) / 1000).toBeCloseTo(0.5, 1);

        const trades = Array.from({length: 40}, (_, i) => trade(i + 1, (i % 7) - 2, monday(i) + DAY));
        const one = blockBootstrap(trades, 500, 3);
        expect(blockBootstrap(trades, 500, 3)).toEqual(one);
        const other = blockBootstrap(trades, 500, 4);
        expect([other.low, other.high]).not.toEqual([one.low, one.high]);
        expect(one.blocks).toBe(40);
    });

    test('sunday night and monday morning fall in different weeks; trades in one week share a block', () => {
        const trades = [
            trade(1, 1, monday(0) + 6 * DAY + 23 * 3600 * 1000),
            trade(2, 1, monday(1) + 1000),
            trade(3, 1, monday(1) + 2 * DAY),
        ];
        expect(blockBootstrap(trades, 100, 1).blocks).toBe(2);
    });

    test('sanity: 400 trades with R uniform on [-1.5, 2.5] (true mean 0.5) give an interval around 0.5', () => {
        // sd of the uniform = 4 / sqrt(12) = 1.1547, so se = 1.1547 / 20 = 0.0577 and a 95% interval has a
        // half-width of about 1.96 * 0.0577 = 0.113. Four trades per week over 100 weeks.
        const random = seededRandom(2024);
        const trades = Array.from({length: 400}, (_, i) =>
            trade(i + 1, -1.5 + 4 * random(), monday(Math.floor(i / 4)) + (i % 4) * DAY));
        const m = computeMetrics(trades, {seed: 11, bootstrapReps: 4000});
        const [low, high] = m.expectancy_r.bootstrap_ci95;
        expect(m.expectancy_r.value).toBeGreaterThan(0.38);
        expect(m.expectancy_r.value).toBeLessThan(0.62);
        expect(low).toBeLessThan(m.expectancy_r.value);
        expect(high).toBeGreaterThan(m.expectancy_r.value);
        expect(low).toBeLessThan(0.5);
        expect(high).toBeGreaterThan(0.5);
        expect(high - low).toBeGreaterThan(0.15);        // about 2 x 0.113 = 0.226
        expect(high - low).toBeLessThan(0.32);
        expect(m.expectancy_r.standard_error).toBeCloseTo(1.1547 / 20, 1);
        expect(m.expectancy_r.ci_excludes_zero).toBe(true);
        expect(m.expectancy_r.ci_reliable).toBe(true);
        expect(m.expectancy_r.bootstrap_blocks).toBe(100);
    });

    test('a rough interval makes no claim about zero: 3 weeks that all win give null, not true', () => {
        const monday = (k) => MONDAY_EPOCH_MS + k * WEEK_MS;
        const rows = Array.from({length: 9}, (_, i) => trade(i + 1, 1 + (i % 3), monday(Math.floor(i / 3)) + DAY));
        const e = computeMetrics(rows, {seed: 1, bootstrapReps: 500}).expectancy_r;
        expect(e.bootstrap_ci95[0]).toBeGreaterThan(0);
        expect(e.ci_excludes_zero).toBeNull();
        expect(e.ci_reliable).toBe(false);
        expect(e.ci_reliable_reason).toMatch(/too rough/);
    });

    test('an edge of exactly 0 is not called significant', () => {
        const trades = Array.from({length: 60}, (_, i) =>
            trade(i + 1, i % 2 ? 1 : -1, monday(Math.floor(i / 2)) + DAY));
        const m = computeMetrics(trades, {seed: 1, bootstrapReps: 2000});
        expect(m.expectancy_r.value).toBe(0);
        expect(m.expectancy_r.ci_excludes_zero).toBe(false);
        expect(m.warnings.join(' ')).toMatch(/no larger than the smallest edge/);
    });
});

describe('t critical values', () => {
    test('table values and the series beyond the table', () => {
        expect(tCritical(1)).toBeCloseTo(12.706, 3);
        expect(tCritical(9)).toBeCloseTo(2.262, 3);
        expect(tCritical(30)).toBeCloseTo(2.042, 3);
        expect(tCritical(60)).toBeCloseTo(2.000, 3);
        expect(tCritical(120)).toBeCloseTo(1.980, 3);
        expect(tCritical(100000)).toBeCloseTo(1.960, 3);
    });

    test('Wilson interval of 5 / 10 is symmetric about 0.5', () => {
        const [low, high] = wilson(5, 10);
        expect(low).toBeCloseTo(0.2366, 3);
        expect(high).toBeCloseTo(0.7634, 3);
    });
});

describe('the sample-size warnings fade as the count grows', () => {
    test('300 trades over 150 weeks: no small-sample or floor warning', () => {
        const random = seededRandom(1);
        const trades = Array.from({length: 300}, (_, i) =>
            trade(i + 1, -1 + 4 * random(), MONDAY_EPOCH_MS + Math.floor(i / 2) * WEEK_MS + DAY));
        const m = computeMetrics(trades, {seed: 1, bootstrapReps: 500});
        expect(m.warnings.join(' ')).not.toMatch(/Very small sample|100-trade floor|weekly blocks/);
    });
});
