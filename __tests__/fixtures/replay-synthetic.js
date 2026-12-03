/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// A seeded synthetic replay for the replay-equivalence test and `npm run bench:replay` (issue #123).
// The candles come from a small deterministic generator (mulberry32), so the same seed always gives the same
// bars on every machine. The path alternates exciting legs (body = range) and boring bases (small body, wide
// wicks), so the engine finds zones on every timeframe, queues entries, fills them and exits. Every price is
// on the simulated broker's 0.5 tick grid.

const {MINUTE, INSTRUMENT, warmupSentinel, toStore} = require('./backtest-scenario');

const DAY = 24 * 60 * MINUTE;
// 2024-02-01 00:00 UTC: before the holdout (eval/holdout.json), on a 15-minute boundary
const START = Date.UTC(2024, 1, 1, 0, 0);
// The runner's "hourly" preset: the engine evaluates on every closed 5-minute bar
const TIMEFRAMES = Object.freeze({HTF: 60, ITF: 15, LTF: 5});

/** mulberry32: a 32-bit seeded generator returning floats in [0, 1). */
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const half = (x) => Math.round(x * 2) / 2;

/**
 * 1-minute bars from `start`. The path is planned as 5-minute candles in regimes: trends (mostly exciting
 * candles, body = most of the range, in one direction) and ranges (boring candles, small body and wide wicks,
 * pulled back toward the range middle). Each 5-minute candle is drawn as five 1-minute bars that visit open,
 * one extreme, the other extreme and close, so the 5, 15 and 60-minute aggregates hold bases and legs.
 * @param {number} seed
 * @param {number} count - number of 1-minute bars
 * @param {number} [start]
 * @param {number} [price] - first open
 * @returns {Array<{time, open, high, low, close, volume}>}
 */
function syntheticBars(seed, count, start = START, price = 1000) {
    const rnd = mulberry32(seed);
    const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
    const bars = [];
    let t = start;
    let p = half(price);
    const minute = (open, close) => {
        bars.push({time: t, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 1});
        t += MINUTE;
    };
    // One 5-minute candle as five 1-minute bars: open -> first extreme -> second extreme -> close
    const candle = (open, high, low, close) => {
        const lowFirst = close >= open;
        const a = lowFirst ? low : high;
        const b = lowFirst ? high : low;
        const path = [open, half((open + a) / 2), a, half((a + b) / 2), b, close];
        for (let i = 0; i < 5 && bars.length < count; i++) {
            minute(path[i], path[i + 1]);
        }
        p = close;
    };
    while (bars.length < count) {
        if (rnd() < 0.5) {
            // Trend: 3 to 24 candles in one direction, back toward the start price when far from it
            let direction = rnd() < 0.5 ? 1 : -1;
            if (p > price * 1.25) direction = -1;
            if (p < price * 0.75) direction = 1;
            const n = int(3, 24);
            for (let i = 0; i < n && bars.length < count; i++) {
                const open = p;
                if (rnd() < 0.75) {
                    const close = Math.max(5, open + direction * int(4, 20));
                    candle(open, Math.max(open, close) + int(0, 1), Math.max(1, Math.min(open, close) - int(0, 1)),
                        close);
                } else {
                    const close = open + direction * 0.5;
                    candle(open, Math.max(open, close) + int(2, 6), Math.max(1, Math.min(open, close) - int(2, 6)),
                        close);
                }
            }
        } else {
            // Range: 6 to 36 boring candles around the range middle
            const mid = p;
            const n = int(6, 36);
            for (let i = 0; i < n && bars.length < count; i++) {
                const open = p;
                const pull = open > mid ? -1 : 1;
                const close = Math.max(5, open + pull * int(0, 2) * 0.5);
                candle(open, Math.max(open, close) + int(2, 8), Math.max(1, Math.min(open, close) - int(2, 8)), close);
            }
        }
    }
    return bars;
}

/**
 * The equivalence replay: a warm-up sentinel, `warmupDays` of warm-up bars, then `replayDays` of replayed bars,
 * on timeframes HTF 60, ITF 15, LTF 5.
 * @returns {{store: Object, replayFrom: number, bars: Array, timeframes: Object, instrument: string}}
 */
// Seed and length of the pinned replay. Seed 4 over four days still queues, fills and exits brackets under the T19
// zone detection (#135); the first seed, 20261203, stopped trading there.
const DEFAULTS = Object.freeze({seed: 4, warmupDays: 1, replayDays: 4});

function syntheticReplay({seed = DEFAULTS.seed, warmupDays = DEFAULTS.warmupDays,
                             replayDays = DEFAULTS.replayDays} = {}) {
    const bars = syntheticBars(seed, Math.round((warmupDays + replayDays) * DAY / MINUTE));
    const replayFrom = START + warmupDays * DAY;
    const store = toStore([warmupSentinel(replayFrom, TIMEFRAMES)].concat(bars));
    return {store, replayFrom, bars, timeframes: TIMEFRAMES, instrument: INSTRUMENT};
}

module.exports = {mulberry32, syntheticBars, syntheticReplay, START, DAY, TIMEFRAMES, DEFAULTS};
