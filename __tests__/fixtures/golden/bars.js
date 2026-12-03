/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Helpers for the golden fixtures (issue #87). A fixture lists its candles as [open, high, low, close]
// rows, one array per timeframe role (HTF, ITF, LTF). The rows get fixed timestamps here: bar i of a
// timeframe that lasts `tf` minutes opens at T0 + i * tf minutes. Nothing reads the wall clock.

const {MINUTE, T0} = require('../candles');

/** Bars with fixed timestamps from [open, high, low, close] rows. */
function series(tfMinutes, rows) {
    return rows.map((r, i) => ({
        time: T0 + i * tfMinutes * MINUTE, open: r[0], high: r[1], low: r[2], close: r[3]
    }));
}

/** Mirror rows about a price axis: price p becomes axis - p, so highs become lows. Turns demand into supply. */
function mirror(rows, axis) {
    return rows.map(([o, h, l, c]) => [axis - o, axis - l, axis - h, axis - c]);
}

module.exports = {T0, MINUTE, series, mirror};
