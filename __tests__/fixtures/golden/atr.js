/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: the Average True Range (spec sections 9, 11.2 and 12). The spec uses ATR(14) and the source does
// not say how it is smoothed. The engine's choice (`atr_smoothing = simple`, a research default, untested) is the
// mean of the true ranges of the last `atr_period` bars; with fewer bars, the mean of the bars there are.
// True range = max(high - low, |high - previous close|, |low - previous close|); the first bar uses its range.
// Rows are [open, high, low, close].

// One wide bar, then 14 bars of range 2 at the same level. True ranges: 16, then 2 x 14 (no gaps: each bar opens
// and closes at 100, inside the next bar's range).
const WIDE_THEN_FLAT = [[100, 108, 92, 100]].concat(Array.from({length: 14}, () => [100, 101, 99, 100]));

module.exports = [
    {
        rule: 'atr.simple.default', name: 'default ATR(14) is the simple mean of the last 14 true ranges',
        kind: 'atr', bars: {LTF: WIDE_THEN_FLAT},
        // atr_period 14, simple: the last 14 true ranges are all 2, so the mean is 2. (Wilder smoothing would
        // give (16 + 13 x 2) / 14 = 3 after 14 bars, then (3 x 13 + 2) / 14 = 41 / 14.)
        expected: {atr: 2}
    },
    {
        rule: 'atr.simple.too_few_bars', name: 'fewer bars than atr_period: the mean of the bars there are',
        kind: 'atr', bars: {LTF: WIDE_THEN_FLAT.slice(0, 3)},
        // 3 bars, period 14: true ranges 16, 2, 2, mean 20 / 3
        expected: {atr: 20 / 3}
    },
    {
        rule: 'atr.true_range.gap', name: 'the true range includes the gap from the previous close', kind: 'atr',
        bars: {LTF: [[100, 101, 99, 100], [105, 106, 104, 105]]}, params: {atr_period: 1},
        // Bar 1: range 106 - 104 = 2, |106 - 100| = 6, |104 - 100| = 4, so its true range is 6; ATR(1) = 6
        expected: {atr: 6}
    }
];
