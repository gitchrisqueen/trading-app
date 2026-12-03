/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: the trend on the ITF (spec section 7; diagrams image35, image7, image10).
// Use 2 pivot highs and 2 pivot lows. A pivot has 2 lower (or higher) bars on each side (pivot_len = 2) and
// the swing still in progress is not counted. "Equal" means within 0.25 x ATR(14).
//   Up:       higher lows, with highs not falling beyond the tolerance.
//   Down:     lower highs, with lows not rising beyond the tolerance.
//   Sideways: everything else, including a mix of higher lows and lower highs.
//
// Every bar has a range of 4 with open = close = mid, so high = mid + 2 and low = mid - 2. The path moves by
// at most 2 per bar, so the true range is max(4, |step| + 2) = 4 for every bar. ATR(14) is therefore 4 under
// any smoothing, and the equal tolerance is 0.25 x 4 = 1.0: pivots within 1.0 of each other are equal.

/**
 * ITF rows from four pivots, given as bar lows and highs: swings([L1, L2], [H1, H2]). The order in time is
 * L1, H1, L2, H2, joined by straight rising or falling runs of at least 2 bars each, so each pivot has 2
 * lower (or higher) bars on both sides and no other bar is a pivot.
 */
function swings(lows, highs) {
    const [l1, l2] = lows.map((v) => v + 2);   // bar mid = low + 2
    const [h1, h2] = highs.map((v) => v - 2);  // bar mid = high - 2
    const mids = [l1 + 4, l1 + 2, l1];         // two bars falling into the first low
    const run = (from, to) => {
        const n = Math.max(2, Math.ceil(Math.abs(to - from) / 2));
        for (let i = 1; i <= n; i++) {
            mids.push(from + (to - from) * i / n);
        }
    };
    run(l1, h1);
    run(h1, l2);
    run(l2, h2);
    mids.push(h2 - 2, h2 - 4);                 // two bars falling away from the last high
    return mids;
}

const toRows = (mids) => mids.map((m) => [m, m + 2, m - 2, m]);

const trendCase = (rule, name, lows, highs, expected, extra = {}) => Object.assign({
    rule, name, kind: 'trend', bars: {ITF: toRows(swings(lows, highs))}, price: 10, expected: {trend: expected}
}, extra);

module.exports = [
    // Lows 4 then 6 (+2, more than the 1.0 tolerance): higher lows. Highs 16 then 18: higher highs. Up
    trendCase('trend.up.higher_lows_higher_highs', 'higher lows and higher highs', [4, 6], [16, 18], 'Up'),

    // Lows 4 then 6: higher. Highs 16 and 16: equal. "Higher Highs are optional" (image35): Up
    trendCase('trend.up.higher_lows_equal_highs', 'higher lows, equal highs', [4, 6], [16, 16], 'Up'),

    // Lows 4 then 6: higher. Highs 16 then 15.5: 0.5 lower, inside the 1.0 tolerance, so equal and not falling
    // beyond it: Up (spec section 7)
    trendCase('trend.up.higher_lows_highs_within_tolerance', 'higher lows, highs 0.5 lower',
        [4, 6], [16, 15.5], 'Up'),

    // Lows 4 then 6: higher. Highs 16 then 14: 2 lower, beyond the tolerance. Higher lows with lower highs is a
    // mix, so Sideways (spec section 7)
    trendCase('trend.sideways.higher_lows_lower_highs', 'higher lows and lower highs',
        [4, 6], [16, 14], 'Sideways'),

    // Highs 18 then 16: lower. Lows 6 then 4: lower. Down
    trendCase('trend.down.lower_highs_lower_lows', 'lower highs and lower lows', [6, 4], [18, 16], 'Down'),

    // Highs 18 then 16: lower. Lows 4 and 4: equal. "Lower Lows are optional" (image35): Down
    trendCase('trend.down.lower_highs_equal_lows', 'lower highs, equal lows', [4, 4], [18, 16], 'Down'),

    // Highs 18 then 16: lower. Lows 4 then 4.5: 0.5 higher, inside the 1.0 tolerance, so not rising beyond it: Down
    trendCase('trend.down.lower_highs_lows_within_tolerance', 'lower highs, lows 0.5 higher',
        [4, 4.5], [18, 16], 'Down'),

    // Highs 16 and 16, lows 4 and 4: relatively equal highs and lows (image35): Sideways
    trendCase('trend.sideways.equal_highs_equal_lows', 'equal highs and equal lows', [4, 4], [16, 16], 'Sideways'),

    // Lows 4 then 4.5 and highs 16 then 16.5: each moved 0.5, inside the 1.0 tolerance, so equal: Sideways.
    // A strict comparison would call this an uptrend
    trendCase('trend.sideways.equal_within_tolerance', 'highs and lows within the tolerance',
        [4, 4.5], [16, 16.5], 'Sideways'),

    // Lows 6 then 4: lower, so not an uptrend. Highs 16 then 18: higher, so not a downtrend. Everything else is
    // Sideways (spec section 7)
    trendCase('trend.sideways.lower_lows_higher_highs', 'lower lows and higher highs (expanding range)',
        [6, 4], [16, 18], 'Sideways'),

    // Up pivots as in the first case, then three bars falling into a new low (mids 10, 8, 6, so lows 8, 6, 4).
    // The last bar's low 4 is below the pivot low 6 but has no bars after it, so it is not a pivot yet ("the swing
    // in progress is not counted"). The pivots stay lows 4 and 6: Up
    trendCase('trend.pivot.swing_in_progress_ignored', 'an unconfirmed new low is not counted',
        [4, 6], [16, 18], 'Up', {bars: {ITF: toRows(swings([4, 6], [16, 18]).concat([10, 8, 6]))}}),

    // The same swings on the Daily trader preset (Daily / 60 min / 15 min, so HTF / ITF = 24). pivot_len = 2 bars
    // each side whatever the preset (spec section 13), so the pivots are the same as in the first case: Up
    trendCase('trend.pivot.len_two_on_any_preset', 'pivot length 2 does not depend on the timeframe preset',
        [4, 6], [16, 18], 'Up', {timeframes: {HTF: 1440, ITF: 60, LTF: 15}})
];

module.exports.swings = swings;
