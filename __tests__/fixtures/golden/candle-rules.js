/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Golden fixtures: candle classification (spec section 3; wiki/StrategyRulesFromDiagrams.md section 1).
// Rows are [open, high, low, close]. Body = |open - close|, range = high - low.
// Boring: body <= 0.50 x range. Exciting: body > 0.50 x range.

module.exports = [
    {
        rule: 'candle.boring.small_body', name: 'body 2 of range 10', kind: 'candle',
        bar: [100, 105, 95, 102],
        // body |100 - 102| = 2, range 105 - 95 = 10, and 2 <= 0.50 x 10 = 5
        expected: {class: 'boring', body: 2, range: 10}
    },
    {
        rule: 'candle.boring.body_equals_half', name: 'body exactly half of the range', kind: 'candle',
        bar: [100, 110, 100, 105],
        // body 5, range 10; the md says boring is body <= 50% of range, so 5 <= 5 is boring
        expected: {class: 'boring', body: 5, range: 10}
    },
    {
        rule: 'candle.exciting.body_above_half', name: 'body 6 of range 10', kind: 'candle',
        bar: [100, 110, 100, 106],
        // body 6, range 10, and 6 > 0.50 x 10 = 5
        expected: {class: 'exciting', body: 6, range: 10}
    },
    {
        rule: 'candle.body.absolute_value', name: 'a falling candle has a positive body', kind: 'candle',
        bar: [108, 109, 99, 100],
        // body |108 - 100| = 8 (not -8), range 109 - 99 = 10, and 8 > 5 is exciting (spec section 3)
        expected: {class: 'exciting', body: 8, range: 10}
    },
    {
        rule: 'candle.zero_range.boring', name: 'open = high = low = close', kind: 'candle',
        bar: [5, 5, 5, 5],
        // range 0, body 0; 0 <= 0.50 x 0, so boring (spec section 12 item 1: a zero-range candle is boring)
        expected: {class: 'boring', body: 0, range: 0}
    }
];
