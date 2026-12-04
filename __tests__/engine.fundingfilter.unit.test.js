/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The funding-decile filter's rule (variant V04, docs/variant-funding-decile.md) on hand-built hourly funding rows:
// the 8-hour measure, the trailing 365-day window, the top decile, one side only, too little history, ties, gaps, the
// hour-end knowledge time of a row, no lookahead, and the parameter checks.

const ff = require('../src/engine/fundingfilter');

const HOUR = 3600000;
const DAY = 24 * HOUR;
// A whole hour before the holdout (eval/holdout.json)
const H = Date.UTC(2024, 5, 1, 12, 0);
const WINDOW_HOURS = ff.WINDOW_DAYS * 24;

/** Hourly rows ending at `end` (inclusive), `count` of them, with interest_1h = rate(k, time) for k = 0.. oldest. */
function rows(end, count, rate) {
    const out = [];
    for (let k = 0; k < count; k++) {
        const t = end - (count - 1 - k) * HOUR;
        out.push({time_ms: t, interest_1h: rate(k, t), interest_8h: 0});
    }
    return out;
}

/** A full window plus the measure's hours, every value flat at `base`, with the last 8 rows at `last`. */
function window(last, base = 0.00001, end = H) {
    const n = WINDOW_HOURS + ff.MEASURE_HOURS;
    return rows(end, n, (k) => (k >= n - ff.MEASURE_HOURS ? last : base));
}

describe('constants and parameters', () => {
    test('the research defaults are fixed in code', () => {
        expect(ff.MEASURE_HOURS).toBe(8);
        expect(ff.WINDOW_DAYS).toBe(365);
        expect(ff.MIN_MEASURES).toBe(7884);
        expect(ff.TOP_SHARE).toEqual({below: 9, of: 10});
        expect(ff.MODES).toEqual(['off', 'on']);
    });

    test('isOn only for "on"', () => {
        expect(ff.isOn({fundingFilter: 'on'})).toBe(true);
        expect(ff.isOn({fundingFilter: 'off'})).toBe(false);
        expect(ff.isOn({})).toBe(false);
        expect(ff.isOn(null)).toBe(false);
    });

    test('an unknown value is refused; "on" without a funding source is refused', () => {
        expect(() => ff.assertMode({fundingFilter: 'yes'})).toThrow('fundingFilter must be one of off, on');
        expect(() => ff.assertMode({fundingFilter: true})).toThrow('fundingFilter must be one of off, on');
        expect(() => ff.assertMode(undefined)).not.toThrow();
        expect(() => ff.assertFundingFilter({fundingFilter: 'on'}, undefined))
            .toThrow("fundingFilter 'on' needs funding history");
        expect(() => ff.assertFundingFilter({fundingFilter: 'on'}, null)).toThrow('refuses to start');
        // Issue #234: an empty array is a funding source with nothing in it, so it is refused as well
        expect(() => ff.assertFundingFilter({fundingFilter: 'on'}, [])).toThrow('needs at least one funding row');
        expect(() => ff.assertFundingFilter({fundingFilter: 'off'}, undefined)).not.toThrow();
        expect(() => ff.assertFundingFilter({}, undefined)).not.toThrow();
        expect(() => ff.assertFundingFilter({fundingFilter: 'x'}, [])).toThrow('must be one of');
    });

    test('fundingFrom reaches back the window plus one measure', () => {
        expect(ff.fundingFrom(H)).toBe(H - 365 * DAY - 8 * HOUR);
    });
});

describe('the 8-hour measure', () => {
    test('the sum of interest_1h over the 8 rows ending at each hour, from the eighth row on', () => {
        const r = rows(H, 10, (k) => k + 1);
        const s = ff.measures(r);
        expect(s.times).toEqual([H - 2 * HOUR, H - HOUR, H]);
        expect(s.values).toEqual([36, 44, 52]);
    });

    test('a missing hour leaves no measure for the 8 hours that hold it', () => {
        const r = rows(H, 20, () => 1).filter((row) => row.time_ms !== H - 5 * HOUR);
        const s = ff.measures(r);
        // Rows end at H - 19h .. H; the gap at H - 5h removes the measures of H - 5h .. H + 2h
        expect(s.times).toEqual([12, 11, 10, 9, 8, 7, 6].map((h) => H - h * HOUR));
    });

    test('rows that are not whole hours in time order are refused', () => {
        expect(() => ff.measures([{time_ms: H + 1, interest_1h: 0}])).toThrow('not a whole-hour row in time order');
        expect(() => ff.measures([{time_ms: H, interest_1h: 0}, {time_ms: H, interest_1h: 0}]))
            .toThrow('row 1 is not a whole-hour row');
        expect(() => ff.measures([{time_ms: H, interest_1h: NaN}])).toThrow('row 0');
    });

    test('series computes once per rows array', () => {
        const r = rows(H, 9, () => 1);
        expect(ff.series(r)).toBe(ff.series(r));
        expect(ff.series(r)).toEqual(ff.measures(r));
    });
});

describe('check', () => {
    test('top decile: a new long is blocked, a short passes', () => {
        const r = window(0.001);
        const buy = ff.check('buy', r, H);
        expect(buy.blocked).toBe(ff.REASON);
        expect(buy.fundingFilter).toMatchObject({hour: H, n: WINDOW_HOURS, topDecile: true, reason: null});
        // Only the current measure holds all 8 high hours; the 8,759 others hold fewer and lie strictly below it
        expect(buy.fundingFilter.below).toBe(WINDOW_HOURS - 1);
        expect(buy.fundingFilter.measure).toBeCloseTo(0.008, 12);
        const sell = ff.check('sell', r, H);
        expect(sell.blocked).toBeNull();
        expect(sell.fundingFilter.topDecile).toBe(true);
    });

    test('bottom decile blocks nothing: the filter is one-sided', () => {
        const r = window(-0.001);
        for (const side of ['buy', 'sell']) {
            const c = ff.check(side, r, H);
            expect(c.blocked).toBeNull();
            expect(c.fundingFilter).toMatchObject({below: 0, topDecile: false});
        }
    });

    test('the boundary: exactly 90% strictly below is the top decile, one fewer is not', () => {
        // A rising series: the measure at H is the largest. Put the right number of later-window measures above it.
        const n = WINDOW_HOURS + ff.MEASURE_HOURS;
        // Values strictly increasing, then the last row moved so the measure at H ranks as wanted
        const make = (aboveCount) => {
            const r = rows(H, n, (k) => k * 1e-9);
            const s = ff.measures(r);
            // The measure at H is the largest; lower it to just under the `aboveCount`-th largest of the others
            const others = s.values.slice(0, -1).slice(-WINDOW_HOURS + 1).sort((a, b) => a - b);
            const target = others[others.length - aboveCount] - 1e-12;
            const delta = target - s.values[s.values.length - 1];
            r[n - 1] = Object.assign({}, r[n - 1], {interest_1h: r[n - 1].interest_1h + delta});
            return r;
        };
        // n = 8760 measures in the window; 90% is 7884 strictly below, so up to 876 at or above the current one
        const top = ff.check('buy', make(875), H);
        expect(top.fundingFilter.n).toBe(WINDOW_HOURS);
        expect(top.fundingFilter.below).toBe(7884);
        expect(top.blocked).toBe(ff.REASON);
        const next = ff.check('buy', make(876), H);
        expect(next.fundingFilter.below).toBe(7883);
        expect(next.blocked).toBeNull();
        expect(next.fundingFilter.topDecile).toBe(false);
    });

    test('a tie is ranked by the values strictly below it only, so ties never make a top decile', () => {
        // Flat funding: every measure equals the current one, none is below
        const flat = ff.check('buy', window(0.00001, 0.00001), H);
        expect(flat.fundingFilter).toMatchObject({below: 0, topDecile: false});
        expect(flat.blocked).toBeNull();
        // The last 450 rows high: 443 measures tied at the current value, every other measure strictly below it
        const n = WINDOW_HOURS + ff.MEASURE_HOURS;
        const r = rows(H, n, (k) => (k >= n - 450 ? 0.001 : 0));
        const c = ff.check('buy', r, H);
        // Measures tied at 0.008: the last 443 hours (450 high rows give 443 full-high measures)
        expect(c.fundingFilter.below).toBe(WINDOW_HOURS - 443);
        expect(c.blocked).toBe(ff.REASON);
    });

    test('too little history: fewer than 7,884 measures in the window, nothing is blocked', () => {
        const short = rows(H, ff.MIN_MEASURES - 1 + 7, (k, t) => (t > H - 8 * HOUR ? 0.001 : 0));
        const c = ff.check('buy', short, H);
        expect(c.fundingFilter).toMatchObject({n: ff.MIN_MEASURES - 1, below: null, topDecile: null,
            reason: 'too little funding history'});
        expect(c.blocked).toBeNull();
        const enough = rows(H, ff.MIN_MEASURES + 7, (k, t) => (t > H - 8 * HOUR ? 0.001 : 0));
        expect(ff.check('buy', enough, H).fundingFilter.n).toBe(ff.MIN_MEASURES);
        expect(ff.check('buy', enough, H).blocked).toBe(ff.REASON);
    });

    test('the window is the trailing 365 days: an older measure is not counted', () => {
        const r = rows(H, WINDOW_HOURS + 500, (k, t) => (t > H - 8 * HOUR ? 0.001 : 0));
        expect(ff.check('buy', r, H).fundingFilter.n).toBe(WINDOW_HOURS);
    });

    test('no row for the decision hour (a gap in the last 8 hours, or no funding at all): nothing is blocked', () => {
        const r = window(0.001).filter((row) => row.time_ms !== H - 3 * HOUR);
        const c = ff.check('buy', r, H);
        expect(c.blocked).toBeNull();
        expect(c.fundingFilter).toMatchObject({measure: null, n: 0,
            reason: 'no funding for the 8 hours ending at the decision hour'});
        expect(ff.check('buy', [], H).fundingFilter.reason).toMatch(/no funding/);
    });

    test('hour-end knowledge time: the row of the hour that ends at H is read from H on, not before', () => {
        // The hot hour is the one that ENDS at H: the row with time_ms H
        const n = WINDOW_HOURS + ff.MEASURE_HOURS;
        const r = rows(H, n, (k) => (k === n - 1 ? 0.01 : 0));
        // At H exactly the row is known; mid-hour after it as well
        expect(ff.check('buy', r, H).blocked).toBe(ff.REASON);
        expect(ff.check('buy', r, H + 59 * 60000).blocked).toBe(ff.REASON);
        // One minute before H the decision hour is H - 1h: the hot row is not read
        const before = ff.check('buy', r, H - 60000);
        expect(before.fundingFilter.hour).toBe(H - HOUR);
        expect(before.fundingFilter.below).toBe(0);
        expect(before.blocked).toBeNull();
    });

    test('no lookahead: changing rows after the decision time leaves the answer unchanged', () => {
        const n = WINDOW_HOURS + 200;
        const base = rows(H + 100 * HOUR, n, (k) => Math.sin(k / 7) * 1e-5);
        const now = H + 30 * 60000;
        const mutate = (scale) => base.map((row) => (row.time_ms > now ? Object.assign({}, row,
            {interest_1h: row.interest_1h * scale + 0.01}) : row));
        for (const side of ['buy', 'sell']) {
            const a = ff.check(side, base, now);
            expect(ff.check(side, mutate(100), now)).toEqual(a);
            expect(ff.check(side, mutate(-100), now)).toEqual(a);
            expect(ff.check(side, base.filter((row) => row.time_ms <= now), now)).toEqual(a);
        }
    });
});
