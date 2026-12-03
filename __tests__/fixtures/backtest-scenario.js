/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Synthetic 1-minute candles for the backtest connector and run-loop tests (issue #57).
// Timeframes are HTF 15, ITF 5, LTF 1 minutes, as in the characterisation harness, so a few hours of
// candles give the engine every structure it needs. Prices are small round numbers; the simulated
// broker only needs them on its 0.5 tick grid where orders are placed (zone lines are whole numbers).

const {warmupStart} = require('../../src/backtest/runner');

const MINUTE = 60 * 1000;
const TIMEFRAMES = Object.freeze({HTF: 15, ITF: 5, LTF: 1});
const INSTRUMENT = 'BTC-PERPETUAL';
// 2024-01-10 00:00 UTC: on a 15-minute boundary, and before the holdout (eval/holdout.json)
const T0 = Date.UTC(2024, 0, 10, 0, 0);

/** Builds a 1-minute path. Ramps are exciting bars (body = range); bases are boring bars. */
class PathBuilder {
    constructor(start = T0, price = 100) {
        this.bars = [];
        this.t = start;
        this.price = price;
    }

    bar(open, high, low, close) {
        this.bars.push({time: this.t, open, high, low, close, volume: 1});
        this.t += MINUTE;
        this.price = close;
        return this;
    }

    /** n minutes moving in equal steps from the current price to `to`. */
    ramp(to, n) {
        const step = (to - this.price) / n;
        for (let i = 0; i < n; i++) {
            const open = this.price;
            const close = Number((open + step).toFixed(2));
            this.bar(open, Math.max(open, close), Math.min(open, close), close);
        }
        return this;
    }

    /** n boring bars with bodies from lo to hi and wicks half a point beyond. */
    base(n, lo, hi) {
        for (let i = 0; i < n; i++) {
            this.bar(lo, hi + 0.5, lo - 0.5, hi);
        }
        return this;
    }
}

/**
 * The end-to-end scenario. Warm-up history (before REPLAY_FROM) holds:
 *   HTF (15m): a supply base with bodies 130-131 and a demand base with bodies 80-81, so price sits at
 *              Equilibrium on the curve and the HTF reward-to-risk is 49 (profit-zone score 3);
 *   ITF (5m):  a rising zig-zag (higher highs, higher lows);
 *   LTF (1m):  a 2-bar supply base 107-108, a drop, a 2-bar demand base 100-101 (the hand-built demand zone)
 *              and a small rally to 103.
 * The engine queues a buy: entry 101 (demand proximal), stop 99.5 (distal: the lowest wick of the demand base,
 * whose bars wick half a point below their bodies; T19), target 107 (supply proximal).
 * Replay: price dips to 100.5 (the entry trades through 101 and fills), then one bar rallies to 108 (the target
 * trades through 107 and fills).
 */
function scenario() {
    const p = new PathBuilder();
    p.ramp(130, 15);
    p.ramp(134, 5).ramp(126, 5).ramp(131, 5);
    p.ramp(135, 5).ramp(127, 5).ramp(130, 5);
    p.ramp(80, 15);
    p.ramp(84, 5).ramp(76, 5).ramp(81, 5);
    p.ramp(85, 5).ramp(77, 5).ramp(80, 5);
    p.ramp(95, 15).ramp(90, 10).ramp(102, 15).ramp(97, 10).ramp(106, 13);
    p.base(2, 107, 108);
    p.ramp(100, 6);
    p.base(2, 100, 101);
    p.ramp(103, 3);
    const replayFrom = p.t;
    p.ramp(102, 2).ramp(100.5, 2).ramp(108, 1);
    return {bars: p.bars, replayFrom: replayFrom, end: p.t};
}

/**
 * One boring bar at the start of the engine's warm-up window. The engine asks for 93 days of HTF history
 * (TradingLogic.getAPIBars); the connector refuses a request that starts before the data. This bar makes the
 * data reach back far enough, and the gap after it yields no bars (gaps are never filled).
 */
function warmupSentinel(replayFrom, timeframes = TIMEFRAMES) {
    const time = warmupStart(replayFrom, timeframes);
    return {time: time, open: 100, high: 101, low: 99, close: 100, volume: 1};
}

/** Columns in the shape loadBars returns. */
function toStore(bars) {
    const store = {length: bars.length, meta: {files: [], manifestGaps: 0}};
    for (const key of ['time', 'open', 'high', 'low', 'close', 'volume']) {
        store[key] = Float64Array.from(bars.map(b => b[key]));
    }
    return store;
}

/** The scenario's store: the warm-up sentinel followed by the scenario bars. */
function scenarioStore() {
    const s = scenario();
    return Object.assign(s, {store: toStore([warmupSentinel(s.replayFrom)].concat(s.bars))});
}

module.exports = {MINUTE, TIMEFRAMES, INSTRUMENT, T0, PathBuilder, scenario, warmupSentinel, toStore, scenarioStore};
