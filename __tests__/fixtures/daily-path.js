/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Sparse 1-minute data with one daily close per Deribit day, for the tsmom benchmark tests (issue #100).
// Each day d (opens at 08:00 UTC) has two 1-minute bars: one at 08:00 that opens `gap` above the previous close
// (so a fill at the next bar's open is told apart from the signal bar's close) and one at 07:59 the next morning
// whose close is the day's close. The connector's aggregator builds the daily bar from them; the run loop skips the
// minutes in between as a gap. Dates are in 2023-2024, before the holdout.

const {toStore} = require('./backtest-scenario');

const MINUTE = 60000;
const DAY = 24 * 60 * MINUTE;
// 2023-06-01 08:00 UTC: a Deribit daily boundary
const D0 = Date.UTC(2023, 5, 1, 8, 0);

/**
 * @param {Array<number>} closes  one daily close per day, from D0
 * @param {Object} [options]
 * @param {number} [options.gap]   the 08:00 bar opens this far above the previous close (default 5)
 * @param {number} [options.start] first day's open time (default D0)
 * @returns {Array<Object>} 1-minute bars
 */
function dailyBars(closes, {gap = 5, start = D0} = {}) {
    const bars = [];
    closes.forEach((close, i) => {
        const t = start + i * DAY;
        const prev = i === 0 ? close : closes[i - 1];
        const open = prev + gap;
        bars.push({time: t, open: open, high: Math.max(open, prev), low: Math.min(open, prev), close: prev,
            volume: 1});
        bars.push({time: t + DAY - MINUTE, open: prev, high: Math.max(prev, close), low: Math.min(prev, close),
            close: close, volume: 1});
    });
    return bars;
}

/** A path of `n` closes from `start`, multiplied each day by the next factor (cycled). */
function pathFrom(start, n, factors) {
    const out = [start];
    for (let i = 1; i < n; i++) {
        out.push(Number((out[i - 1] * factors[(i - 1) % factors.length]).toFixed(4)));
    }
    return out;
}

module.exports = {MINUTE, DAY, D0, dailyBars, pathFrom, toStore};
