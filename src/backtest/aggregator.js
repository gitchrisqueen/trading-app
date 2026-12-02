/*
 * Bar aggregator for the backtest: builds higher-timeframe bars from 1-minute bars
 * and never shows one before it closes. See docs/backtest-data.md.
 *
 * Deterministic: no wall-clock calls. The only clock is the simulated time that
 * `push` (the close of the pushed bar) and `advance` move forward.
 */
'use strict';

const MINUTE_MS = 60000;
const DEFAULT_TIMEFRAMES = [15, 60, 180, 1440];

/** A read asked for bars that are not closed yet at the simulated time. */
class LookaheadError extends Error {
    constructor(message) {
        super(message);
        this.name = 'LookaheadError';
    }
}

/** Input bars arrived out of order, twice, or for a bucket that was already emitted. */
class BarOrderError extends Error {
    constructor(message) {
        super(message);
        this.name = 'BarOrderError';
    }
}

function assertMinutes(value, label) {
    if (!Number.isInteger(value) || value <= 0) {
        throw new RangeError(`${label} must be a positive whole number of minutes`);
    }
}

class Aggregator {
    /**
     * @param {object} [options]
     * @param {number[]} [options.timeframes] output timeframes in minutes (default 15, 60, 180, 1440)
     * @param {number} [options.baseMinutes] timeframe of the input bars (default 1)
     * @param {Object<number, number>} [options.offsets] per-timeframe bucket offset in minutes
     *   (default 0, which is UTC epoch alignment). Deribit's 1D candle opens at 08:00 UTC, so
     *   `{1440: 480}` matches it.
     */
    constructor({ timeframes = DEFAULT_TIMEFRAMES, baseMinutes = 1, offsets = {} } = {}) {
        assertMinutes(baseMinutes, 'baseMinutes');
        if (!Array.isArray(timeframes) || timeframes.length === 0) {
            throw new RangeError('timeframes must be a non-empty array');
        }
        this.baseMs = baseMinutes * MINUTE_MS;
        this._frames = new Map();
        for (const tf of [...new Set(timeframes)].sort((a, b) => a - b)) {
            assertMinutes(tf, 'timeframe');
            if (tf % baseMinutes !== 0) {
                throw new RangeError(`timeframe ${tf} is not a multiple of baseMinutes ${baseMinutes}`);
            }
            const offset = offsets[tf] === undefined ? 0 : offsets[tf];
            if (!Number.isInteger(offset) || offset < 0 || offset % baseMinutes !== 0) {
                throw new RangeError(`offset for ${tf} must be a whole, non-negative multiple of baseMinutes`);
            }
            this._frames.set(tf, {
                tf, ms: tf * MINUTE_MS, offsetMs: offset * MINUTE_MS, cur: null, lastEmitted: -Infinity, out: [],
            });
        }
        this.baseMinutes = baseMinutes;
        this._lastTime = -Infinity;
        this._clock = -Infinity;
    }

    get timeframes() {
        return [...this._frames.keys()];
    }

    /** Simulated time: the close of the newest input bar, or the last `advance`. */
    get now() {
        return this._clock;
    }

    /**
     * Feeds the next input bar (time order, one per slot). Returns the higher-timeframe
     * bars this bar closed, as `{tf, bar}`, smallest timeframe first. Each bar is emitted once.
     * `bar.minutes` (optional, a whole number from 1 to `baseMinutes`) is how many minutes the
     * bar holds; it defaults to `baseMinutes`. A rejected bar changes no state.
     */
    push(bar) {
        const t = bar && bar.time;
        for (const key of ['time', 'open', 'high', 'low', 'close']) {
            if (!bar || !Number.isFinite(bar[key])) throw new TypeError(`bar.${key} must be a finite number`);
        }
        const volume = bar.volume === undefined ? 0 : bar.volume;
        if (!Number.isFinite(volume)) throw new TypeError('bar.volume must be a finite number');
        if (t % this.baseMs !== 0) {
            throw new BarOrderError(`bar time ${t} is not on a ${this.baseMinutes}-minute boundary`);
        }
        if (t <= this._lastTime) {
            throw new BarOrderError(`bar time ${t} is not after the previous bar ${this._lastTime}`);
        }
        const minutes = bar.minutes === undefined ? this.baseMinutes : bar.minutes;
        if (!Number.isInteger(minutes) || minutes < 1 || minutes > this.baseMinutes) {
            throw new RangeError(`bar.minutes must be a whole number from 1 to ${this.baseMinutes}`);
        }

        // Validate every timeframe before changing any state, so a rejected bar leaves no trace.
        const opens = new Map();
        for (const f of this._frames.values()) {
            const open = Math.floor((t - f.offsetMs) / f.ms) * f.ms + f.offsetMs;
            if (open <= f.lastEmitted) {
                throw new BarOrderError(
                    `bar time ${t} belongs to the ${f.tf}m bucket ${open}, which was already emitted`
                );
            }
            opens.set(f, open);
        }

        this._lastTime = t;
        this._clock = Math.max(this._clock, t + this.baseMs);
        const emitted = [];
        for (const f of this._frames.values()) {
            const open = opens.get(f);
            // The bucket's last slot never came and the next bucket has started.
            if (f.cur && f.cur.time !== open) emitted.push(this._close(f));
            if (!f.cur) {
                f.cur = { time: open, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume, minutes };
            } else {
                const c = f.cur;
                if (bar.high > c.high) c.high = bar.high;
                if (bar.low < c.low) c.low = bar.low;
                c.close = bar.close;
                c.volume += volume;
                c.minutes += minutes;
            }
            // The bucket's last slot just closed.
            if (open + f.ms <= this._clock) emitted.push(this._close(f));
        }
        return emitted;
    }

    /**
     * Moves the simulated clock to `now` and emits every bucket whose end has passed,
     * flagged incomplete when minutes are missing. Same return shape as `push`.
     */
    advance(now) {
        if (!Number.isFinite(now)) throw new TypeError('now must be a finite number');
        if (now < this._clock) {
            throw new BarOrderError(`now ${now} is before the simulated time ${this._clock}`);
        }
        this._clock = now;
        const emitted = [];
        for (const f of this._frames.values()) {
            if (f.cur && f.cur.time + f.ms <= now) emitted.push(this._close(f));
        }
        return emitted;
    }

    /**
     * Closed bars of one timeframe with `from <= time < to`, oldest first.
     * Only bars whose close time (`time` + timeframe) is at or before `now` are returned.
     * It reads bars already emitted: a bucket with missing minutes appears only after a later
     * `push` or an `advance` past its end. It does not move the clock.
     * @throws {LookaheadError} when `to` is later than `now`
     */
    getBars(tf, from, to, now) {
        const f = this._frames.get(tf);
        if (!f) throw new RangeError(`timeframe ${tf} is not configured`);
        for (const [label, v] of [['from', from], ['to', to], ['now', now]]) {
            if (!Number.isFinite(v)) throw new TypeError(`${label} must be a finite number`);
        }
        if (to > now) throw new LookaheadError(`to ${to} is later than now ${now}`);
        const out = f.out;
        const lo = lowerBound(out, from);
        const result = [];
        for (let i = lo; i < out.length && out[i].time < to; i++) {
            if (out[i].time + f.ms <= now) result.push(out[i]);
        }
        return result;
    }

    _close(f) {
        const c = f.cur;
        const bar = Object.freeze({
            time: c.time,
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            volume: c.volume,
            minutes: c.minutes,
            incomplete: c.minutes < f.tf,
        });
        f.cur = null;
        f.lastEmitted = bar.time;
        f.out.push(bar);
        return { tf: f.tf, bar };
    }
}

/** Index of the first bar with `time >= value` in a time-sorted array. */
function lowerBound(bars, value) {
    let lo = 0;
    let hi = bars.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (bars[mid].time < value) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

module.exports = { Aggregator, LookaheadError, BarOrderError, DEFAULT_TIMEFRAMES };
