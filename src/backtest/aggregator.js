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
// The key of a calendar-month timeframe: its nominal length in minutes (30 days), as in src/engine/market.js. A month
// bucket is not this long: it runs from the start of one UTC calendar month to the next, plus the offset (issue #155).
const MONTH_MINUTES = 30 * 1440;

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

/**
 * Open and close (epoch ms) of the bucket that holds time `t`. A fixed bucket is `minutes` long and starts on the
 * epoch plus `offsetMinutes`. A calendar month (`month`) starts at 00:00 UTC on the 1st plus `offsetMinutes`, and ends
 * where the next month starts. Deterministic: Date.UTC only, no wall clock.
 * @param {number} t epoch ms
 * @param {{minutes: number, offsetMinutes?: number, month?: boolean}} frame
 * @returns {{open: number, close: number}}
 */
function bucketBounds(t, { minutes, offsetMinutes = 0, month = false }) {
    const offsetMs = offsetMinutes * MINUTE_MS;
    if (month) {
        const d = new Date(t - offsetMs);
        const y = d.getUTCFullYear();
        const m = d.getUTCMonth();
        return { open: Date.UTC(y, m, 1) + offsetMs, close: Date.UTC(y, m + 1, 1) + offsetMs };
    }
    const ms = minutes * MINUTE_MS;
    const open = Math.floor((t - offsetMs) / ms) * ms + offsetMs;
    return { open, close: open + ms };
}

class Aggregator {
    /**
     * @param {object} [options]
     * @param {number[]} [options.timeframes] output timeframes in minutes (default 15, 60, 180, 1440)
     * @param {number} [options.baseMinutes] timeframe of the input bars (default 1)
     * @param {Object<number, number>} [options.offsets] per-timeframe bucket offset in minutes
     *   (default 0, which is UTC epoch alignment). Deribit's 1D candle opens at 08:00 UTC, so
     *   `{1440: 480}` matches it.
     * @param {boolean} [options.calendarMonth] when true, the timeframe MONTH_MINUTES (43200) is a calendar month:
     *   its offset is counted from 00:00 UTC on the 1st (`{43200: 480}`: the 1st at 08:00 UTC). Default false, where
     *   43200 is a fixed 30-day bucket as before.
     * @param {number} [options.baseOffset] where the input bars start, in minutes after a `baseMinutes` boundary of
     *   the epoch (default 0). Deribit's daily bars open at 08:00 UTC: `{baseMinutes: 1440, baseOffset: 480}`.
     *   Every bucket must start on an input bar's start.
     * @param {Object<number, function(number): {open: number, close: number}>} [options.bucketFns] a timeframe's
     *   own bucket rule in place of the fixed grid: the open and close (epoch ms) of the bucket that holds a time. The
     *   CME futures run uses it for the trade-date daily bar (issue #458, docs/futures-run.md). Default none.
     */
    constructor({ timeframes = DEFAULT_TIMEFRAMES, baseMinutes = 1, offsets = {}, calendarMonth = false,
        baseOffset = 0, bucketFns = {} } = {}) {
        assertMinutes(baseMinutes, 'baseMinutes');
        if (!Array.isArray(timeframes) || timeframes.length === 0) {
            throw new RangeError('timeframes must be a non-empty array');
        }
        if (!Number.isInteger(baseOffset) || baseOffset < 0 || baseOffset >= baseMinutes) {
            throw new RangeError('baseOffset must be a whole number of minutes from 0 to below baseMinutes');
        }
        this.baseMs = baseMinutes * MINUTE_MS;
        this.baseOffsetMs = baseOffset * MINUTE_MS;
        this._frames = new Map();
        for (const tf of [...new Set(timeframes)].sort((a, b) => a - b)) {
            assertMinutes(tf, 'timeframe');
            const month = calendarMonth === true && tf === MONTH_MINUTES;
            if (tf % baseMinutes !== 0 && !month) {
                throw new RangeError(`timeframe ${tf} is not a multiple of baseMinutes ${baseMinutes}`);
            }
            const offset = offsets[tf] === undefined ? 0 : offsets[tf];
            if (!Number.isInteger(offset) || offset < 0 || (offset - baseOffset) % baseMinutes !== 0) {
                throw new RangeError(`offset for ${tf} must be a whole, non-negative number of minutes that puts ` +
                    'the bucket start on an input bar start');
            }
            if (month && offset >= 28 * 1440) {
                throw new RangeError(`offset for the calendar month must be under 28 days`);
            }
            const fn = bucketFns[tf];
            if (fn !== undefined && typeof fn !== 'function') {
                throw new RangeError(`bucketFns for ${tf} must be a function`);
            }
            this._frames.set(tf, {
                tf, ms: tf * MINUTE_MS, offset, month, fn, cur: null, lastEmitted: -Infinity, out: [],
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
        if ((t - this.baseOffsetMs) % this.baseMs !== 0) {
            throw new BarOrderError(`bar time ${t} is not on a ${this.baseMinutes}-minute boundary` +
                (this.baseOffsetMs ? ` plus ${this.baseOffsetMs / MINUTE_MS} minutes` : ''));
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
            const open = this._bounds(f, t).open;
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
                f.cur = { time: open, end: this._bounds(f, t).close, open: bar.open, high: bar.high, low: bar.low,
                    close: bar.close, volume, minutes };
            } else {
                const c = f.cur;
                if (bar.high > c.high) c.high = bar.high;
                if (bar.low < c.low) c.low = bar.low;
                c.close = bar.close;
                c.volume += volume;
                c.minutes += minutes;
            }
            // The bucket's last slot just closed.
            if (f.cur.end <= this._clock) emitted.push(this._close(f));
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
            if (f.cur && f.cur.end <= now) emitted.push(this._close(f));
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
            if (this._bounds(f, out[i].time).close <= now) result.push(out[i]);
        }
        return result;
    }

    /**
     * Close time (epoch ms) of the bar of timeframe `tf` that opens at `time`: `time` plus the timeframe, or the
     * start of the next month for a calendar month.
     */
    closeTime(tf, time) {
        const f = this._frames.get(tf);
        if (!f) throw new RangeError(`timeframe ${tf} is not configured`);
        return this._bounds(f, time).close;
    }

    /**
     * The bucket of timeframe `tf` still forming (not emitted), as a frozen bar like the closed ones, or null. Live
     * only: the Deribit connector shows the forming week or month as Deribit shows its forming day. The
     * lookahead-guarded reads (`getBars`) never return it.
     */
    forming(tf) {
        const f = this._frames.get(tf);
        if (!f) throw new RangeError(`timeframe ${tf} is not configured`);
        if (!f.cur) return null;
        const c = f.cur;
        return Object.freeze({ time: c.time, open: c.open, high: c.high, low: c.low, close: c.close, volume: c.volume,
            minutes: c.minutes, incomplete: c.minutes < (c.end - c.time) / MINUTE_MS });
    }

    _bounds(f, t) {
        if (f.fn) return f.fn(t);
        return bucketBounds(t, { minutes: f.tf, offsetMinutes: f.offset, month: f.month });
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
            incomplete: c.minutes < (c.end - c.time) / MINUTE_MS,
        });
        f.cur = null;
        f.lastEmitted = bar.time;
        f.out.push(bar);
        return { tf: f.tf, bar };
    }
}

/**
 * Weekly or calendar-month bars from daily bars that open at `dayOffset` minutes after midnight UTC (Deribit: 480),
 * through the same Aggregator the backtest uses (issue #155). Returns every period the days reach, oldest first; the
 * last one may still be forming. Days are taken in time order, one per time (a later copy of a day replaces it).
 * @param {Array<{time, open, high, low, close, volume?}>} days
 * @param {{minutes: number, month?: boolean, offsetMinutes: number, dayOffset: number}} frame
 * @returns {Array<Object>} bars with time, open, high, low, close, volume, minutes and incomplete
 * @throws {BarOrderError} when a day is not on the daily grid
 */
function barsFromDays(days, { minutes, month = false, offsetMinutes, dayOffset }) {
    const agg = new Aggregator({ timeframes: [minutes], baseMinutes: 1440, baseOffset: dayOffset,
        calendarMonth: month, offsets: { [minutes]: offsetMinutes } });
    const byTime = new Map();
    for (const day of days) byTime.set(day.time, day);
    const out = [];
    for (const day of [...byTime.values()].sort((a, b) => a.time - b.time)) {
        out.push(...agg.push({ time: day.time, open: day.open, high: day.high, low: day.low, close: day.close,
            volume: Number.isFinite(day.volume) ? day.volume : 0 }).map((e) => e.bar));
    }
    const forming = agg.forming(minutes);
    if (forming) out.push(forming);
    return out;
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

module.exports = {
    Aggregator, LookaheadError, BarOrderError, DEFAULT_TIMEFRAMES, MONTH_MINUTES, bucketBounds, barsFromDays,
};
