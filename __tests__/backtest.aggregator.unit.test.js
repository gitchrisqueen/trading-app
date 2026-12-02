/*
 * Unit tests for src/backtest/aggregator.js. Synthetic data only, no network.
 */
const { Aggregator, LookaheadError, BarOrderError } = require('../src/backtest/aggregator');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2024, 0, 1); // midnight, a Monday

/** Deterministic synthetic 1m bar at minute index i from T0. */
function bar(i, extra = {}) {
    const base = 100 + (i % 17) + Math.floor(i / 50);
    return {
        time: T0 + i * MIN,
        open: base,
        high: base + 3 + (i % 5),
        low: base - 2 - (i % 3),
        close: base + 1,
        volume: 10 + (i % 7),
        ...extra,
    };
}

function feed(agg, from, to, skip = () => false) {
    const all = [];
    for (let i = from; i < to; i++) {
        if (!skip(i)) all.push(...agg.push(bar(i)));
    }
    return all;
}

describe('construction', () => {
    test('defaults to 15, 60, 180, 1440', () => {
        expect(new Aggregator().timeframes).toEqual([15, 60, 180, 1440]);
    });

    test('sorts and dedupes timeframes', () => {
        expect(new Aggregator({ timeframes: [60, 15, 60] }).timeframes).toEqual([15, 60]);
    });

    test.each([
        [{ timeframes: [] }],
        [{ timeframes: [0] }],
        [{ timeframes: [1.5] }],
        [{ timeframes: [10], baseMinutes: 3 }],
        [{ baseMinutes: 0 }],
        [{ timeframes: [60], offsets: { 60: -1 } }],
        [{ timeframes: [60], offsets: { 60: 0.5 } }],
    ])('rejects bad options %j', (options) => {
        expect(() => new Aggregator(options)).toThrow(RangeError);
    });
});

describe('bucket boundaries', () => {
    test('a bar opens at the epoch-aligned bucket start, midnight included', () => {
        const agg = new Aggregator({ timeframes: [60, 1440] });
        const out = feed(agg, 0, 61);
        const hourly = out.filter((e) => e.tf === 60);
        expect(hourly).toHaveLength(1);
        expect(hourly[0].bar.time).toBe(T0);
        expect(out.filter((e) => e.tf === 1440)).toHaveLength(0);
    });

    test('the daily bar spans midnight to midnight and the next one starts at midnight', () => {
        const agg = new Aggregator({ timeframes: [1440] });
        const out = feed(agg, 0, 2 * 1440 + 1);
        expect(out.map((e) => e.bar.time)).toEqual([T0, T0 + DAY]);
        expect(out.every((e) => !e.bar.incomplete && e.bar.minutes === 1440)).toBe(true);
    });

    test('15m buckets sit on :00, :15, :30, :45', () => {
        const agg = new Aggregator({ timeframes: [15] });
        const times = feed(agg, 7, 80).map((e) => e.bar.time);
        expect(times).toEqual([T0 + 0, T0 + 15 * MIN, T0 + 30 * MIN, T0 + 45 * MIN, T0 + 60 * MIN]);
    });

    test('buckets across a month file boundary stay aligned', () => {
        const agg = new Aggregator({ timeframes: [60, 1440] });
        const start = Date.UTC(2024, 0, 31, 23, 0); // last hour of January
        const out = [];
        for (let i = 0; i < 185; i++) {
            out.push(...agg.push({ time: start + i * MIN, open: 1, high: 2, low: 0.5, close: 1.5, volume: 1 }));
        }
        const daily = out.filter((e) => e.tf === 1440);
        expect(daily).toHaveLength(1);
        expect(daily[0].bar.time).toBe(Date.UTC(2024, 0, 31)); // 60 of 1440 minutes present
        expect(daily[0].bar.incomplete).toBe(true);
        expect(daily[0].bar.minutes).toBe(60);
        const hourly = out.filter((e) => e.tf === 60).map((e) => e.bar.time);
        expect(hourly).toEqual([start, Date.UTC(2024, 1, 1, 0), Date.UTC(2024, 1, 1, 1)]);
        expect(out.find((e) => e.tf === 60 && e.bar.time === Date.UTC(2024, 1, 1, 0)).bar.minutes).toBe(60);
    });

    test('a per-timeframe offset moves the bucket start (Deribit 1D opens 08:00 UTC)', () => {
        const agg = new Aggregator({ timeframes: [1440], offsets: { 1440: 480 } });
        const out = feed(agg, 0, 1440 + 480 + 1);
        expect(out.map((e) => e.bar.time)).toEqual([T0 - 16 * HOUR, T0 + 8 * HOUR]);
        expect(out[1].bar.minutes).toBe(1440);
    });
});

describe('emit once and emit timing', () => {
    test('a bar is not emitted before its last minute closes, then emitted exactly once', () => {
        const agg = new Aggregator({ timeframes: [60] });
        expect(feed(agg, 0, 59)).toHaveLength(0); // minutes 0..58: the hour is still forming
        expect(agg.now).toBe(T0 + 59 * MIN);
        const closing = agg.push(bar(59)); // the last minute closes at T0 + 60 min
        expect(agg.now).toBe(T0 + 60 * MIN);
        expect(closing).toHaveLength(1);
        expect(closing[0].bar).toMatchObject({ time: T0, minutes: 60, incomplete: false });
        const rest = feed(agg, 60, 300);
        expect(rest.filter((e) => e.bar.time === T0)).toHaveLength(0);
        expect(agg.advance(T0 + 300 * MIN).filter((e) => e.bar.time === T0)).toHaveLength(0);
        const end = T0 + 5 * HOUR;
        const all = agg.getBars(60, T0, end, end);
        expect(all.map((b) => b.time)).toEqual([0, 1, 2, 3, 4].map((h) => T0 + h * HOUR));
    });

    test('with the last minute missing, the bucket closes when the next bucket arrives', () => {
        const agg = new Aggregator({ timeframes: [60] });
        expect(feed(agg, 0, 61, (i) => i === 59)).toEqual([expect.objectContaining({ tf: 60 })]);
    });

    test('push returns closed bars smallest timeframe first', () => {
        const agg = new Aggregator({ timeframes: [60, 15] });
        const out = feed(agg, 0, 61);
        expect(out.map((e) => e.tf)).toEqual([15, 15, 15, 15, 60]);
        expect(out.map((e) => e.bar.time)).toEqual([0, 15, 30, 45, 0].map((m) => T0 + m * MIN));
    });

    test('advance emits a bucket when the clock passes its end with no next bar', () => {
        const agg = new Aggregator({ timeframes: [60] });
        feed(agg, 0, 58); // minutes 58 and 59 never arrive
        expect(agg.advance(T0 + 60 * MIN - 1)).toHaveLength(0);
        const out = agg.advance(T0 + 60 * MIN);
        expect(out).toHaveLength(1);
        expect(out[0].bar).toMatchObject({ minutes: 58, incomplete: true });
        expect(agg.advance(T0 + 2 * HOUR)).toHaveLength(0); // nothing left to emit
    });

    test('advance cannot go backwards', () => {
        const agg = new Aggregator({ timeframes: [60] });
        feed(agg, 0, 10);
        expect(() => agg.advance(T0)).toThrow(BarOrderError);
        expect(() => agg.advance(NaN)).toThrow(TypeError);
    });

    test('emitted bars are frozen', () => {
        const agg = new Aggregator({ timeframes: [15] });
        const [first] = feed(agg, 0, 16);
        expect(Object.isFrozen(first.bar)).toBe(true);
    });
});

describe('OHLCV arithmetic', () => {
    test('open from the first minute, close from the last, high and low extremes, volume summed', () => {
        const agg = new Aggregator({ timeframes: [15] });
        const mins = [
            { open: 10, high: 12, low: 9, close: 11, volume: 1 },
            { open: 11, high: 20, low: 10, close: 15, volume: 2 },
            { open: 15, high: 16, low: 3, close: 4, volume: 3 },
            { open: 4, high: 8, low: 4, close: 7, volume: 4 },
        ];
        const out = [];
        mins.forEach((m, i) => out.push(...agg.push({ time: T0 + i * MIN, ...m })));
        out.push(...agg.advance(T0 + 15 * MIN));
        expect(out).toHaveLength(1);
        expect(out[0].bar).toMatchObject({
            time: T0, open: 10, high: 20, low: 3, close: 7, volume: 10, minutes: 4, incomplete: true,
        });
    });

    test('a bar without volume counts as zero volume', () => {
        const agg = new Aggregator({ timeframes: [15] });
        agg.push({ time: T0, open: 1, high: 2, low: 1, close: 2 });
        const [e] = agg.advance(T0 + 15 * MIN);
        expect(e.bar.volume).toBe(0);
    });

    test('a full bucket matches a direct computation', () => {
        const agg = new Aggregator({ timeframes: [60] });
        const mins = [];
        for (let i = 0; i < 60; i++) mins.push(bar(i));
        const out = [];
        mins.forEach((m) => out.push(...agg.push(m)));
        out.push(...agg.push(bar(60)));
        expect(out[0].bar).toEqual({
            time: T0,
            open: mins[0].open,
            high: Math.max(...mins.map((m) => m.high)),
            low: Math.min(...mins.map((m) => m.low)),
            close: mins[59].close,
            volume: mins.reduce((s, m) => s + m.volume, 0),
            minutes: 60,
            incomplete: false,
        });
    });
});

describe('gaps', () => {
    test('a bucket with missing minutes is emitted, flagged incomplete, with the minute count', () => {
        const agg = new Aggregator({ timeframes: [15] });
        const out = feed(agg, 0, 31, (i) => i === 3 || i === 4 || i === 9);
        expect(out).toHaveLength(2);
        expect(out[0].bar).toMatchObject({ time: T0, minutes: 12, incomplete: true });
        expect(out[1].bar).toMatchObject({ time: T0 + 15 * MIN, minutes: 15, incomplete: false });
    });

    test('a bucket with no minutes is not emitted', () => {
        const agg = new Aggregator({ timeframes: [15] });
        const out = feed(agg, 0, 75, (i) => i >= 15 && i < 45); // buckets 15 and 30 have no minutes
        expect(out.map((e) => e.bar.time)).toEqual([0, 45, 60].map((m) => T0 + m * MIN));
        const end = T0 + 2 * HOUR;
        expect(agg.getBars(15, T0, end, end).map((b) => b.time)).toEqual([0, 45, 60].map((m) => T0 + m * MIN));
    });

    test('a gap that spans a whole bucket still closes the bucket before it', () => {
        const agg = new Aggregator({ timeframes: [60] });
        feed(agg, 0, 30);
        const out = agg.push(bar(5 * 60)); // five hours later
        expect(out).toHaveLength(1);
        expect(out[0].bar).toMatchObject({ time: T0, minutes: 30, incomplete: true });
    });

    test('pushed bars that already carry a minute count add up', () => {
        const agg = new Aggregator({ timeframes: [60], baseMinutes: 15 });
        const out = [];
        for (let i = 0; i < 4; i++) {
            const minutes = i === 2 ? 10 : 15;
            const b = { time: T0 + i * 15 * MIN, open: 1, high: 1, low: 1, close: 1, volume: 1, minutes };
            out.push(...agg.push(b));
        }
        expect(out).toHaveLength(1);
        expect(out[0].bar).toMatchObject({ minutes: 55, incomplete: true });
    });
});

describe('lookahead guard', () => {
    function loaded() {
        const agg = new Aggregator({ timeframes: [60] });
        feed(agg, 0, 3 * 60 + 20); // hours 0, 1, 2 closed; hour 3 forming
        return agg;
    }

    test('throws LookaheadError when `to` is after `now`', () => {
        const agg = loaded();
        const now = T0 + 3 * HOUR + 20 * MIN;
        expect(() => agg.getBars(60, T0, now + 1, now)).toThrow(LookaheadError);
        try {
            agg.getBars(60, T0, now + 1, now);
        } catch (error) {
            expect(error.name).toBe('LookaheadError');
            expect(error).toBeInstanceOf(Error);
        }
    });

    test('never returns the still-forming bar', () => {
        const agg = loaded();
        const now = T0 + 3 * HOUR + 20 * MIN;
        const bars = agg.getBars(60, T0, now, now);
        expect(bars.map((b) => b.time)).toEqual([T0, T0 + HOUR, T0 + 2 * HOUR]);
    });

    test('returns only bars closed at or before `now`, even for an earlier `now`', () => {
        const agg = loaded();
        expect(agg.getBars(60, T0, T0 + 2 * HOUR, T0 + 2 * HOUR).map((b) => b.time)).toEqual([T0, T0 + HOUR]);
        expect(agg.getBars(60, T0, T0 + 2 * HOUR - 1, T0 + 2 * HOUR - 1).map((b) => b.time)).toEqual([T0]);
        expect(agg.getBars(60, T0, T0 + HOUR, T0 + HOUR - 1 + 1).map((b) => b.time)).toEqual([T0]);
    });

    test('a bar closing exactly at `now` is visible', () => {
        const agg = loaded();
        expect(agg.getBars(60, T0 + HOUR, T0 + 2 * HOUR, T0 + 2 * HOUR)).toHaveLength(1);
    });

    test('honours the from bound and returns an empty array for no bars', () => {
        const agg = loaded();
        const now = T0 + 3 * HOUR;
        expect(agg.getBars(60, T0 + HOUR, now, now).map((b) => b.time)).toEqual([T0 + HOUR, T0 + 2 * HOUR]);
        expect(agg.getBars(60, T0 - DAY, T0, T0)).toEqual([]);
    });

    test('rejects an unknown timeframe and non-numeric arguments', () => {
        const agg = loaded();
        expect(() => agg.getBars(30, T0, T0, T0)).toThrow(RangeError);
        expect(() => agg.getBars(60, 'x', T0, T0)).toThrow(TypeError);
    });
});

describe('input validation', () => {
    test('rejects out-of-order, repeated and off-grid bars', () => {
        const agg = new Aggregator({ timeframes: [15] });
        agg.push(bar(5));
        expect(() => agg.push(bar(5))).toThrow(BarOrderError);
        expect(() => agg.push(bar(4))).toThrow(BarOrderError);
        expect(() => agg.push({ ...bar(6), time: bar(6).time + 1 })).toThrow(BarOrderError);
    });

    test('rejects a bar for a bucket that advance already emitted', () => {
        const agg = new Aggregator({ timeframes: [15] });
        agg.push(bar(0));
        agg.advance(T0 + 15 * MIN);
        expect(() => agg.push(bar(1))).toThrow(BarOrderError);
    });

    test('a rejected bar leaves no trace in any timeframe', () => {
        const agg = new Aggregator({ timeframes: [15, 60] });
        agg.push(bar(0));
        agg.advance(T0 + HOUR); // closes the 15m bucket 0 and the 60m bucket 0
        const snapshot = () => ({
            now: agg.now,
            lastTime: agg._lastTime,
            frames: [...agg._frames.values()].map((f) => ({ cur: f.cur && { ...f.cur }, out: f.out.slice() })),
        });
        const before = snapshot();
        // minute 20 is a fresh 15m bucket but sits in the already emitted 60m bucket
        expect(() => agg.push(bar(20))).toThrow(BarOrderError);
        expect(snapshot()).toEqual(before);
        expect(before.lastTime).toBe(T0);
        expect(before.frames.every((f) => f.cur === null)).toBe(true);
        expect(agg.push(bar(61))).toEqual([]); // nothing from the rejected bar leaks out
        const out = agg.advance(T0 + 2 * HOUR);
        expect(out.map((e) => [e.tf, e.bar.time, e.bar.minutes])).toEqual([
            [15, T0 + 60 * MIN, 1],
            [60, T0 + 60 * MIN, 1],
        ]);
    });

    test('a bar with a bad minutes count is rejected and changes nothing', () => {
        const agg = new Aggregator({ timeframes: [60], baseMinutes: 15 });
        const base = { time: T0, open: 1, high: 1, low: 1, close: 1, volume: 1 };
        for (const minutes of [NaN, '5', 0, -1, 16, 1.5, null]) {
            expect([minutes, () => agg.push({ ...base, minutes })]).toEqual([minutes, expect.any(Function)]);
            expect(() => agg.push({ ...base, minutes })).toThrow(RangeError);
        }
        expect(agg.now).toBe(-Infinity);
        const out = agg.push({ ...base, minutes: 15 }); // the same bar is still accepted
        expect(out).toEqual([]);
        expect(agg.now).toBe(T0 + 15 * MIN);
    });

    test('rejects missing or non-finite fields', () => {
        const agg = new Aggregator({ timeframes: [15] });
        expect(() => agg.push(null)).toThrow(TypeError);
        expect(() => agg.push({ ...bar(0), close: NaN })).toThrow(TypeError);
        expect(() => agg.push({ ...bar(0), volume: Infinity })).toThrow(TypeError);
        const { open, ...noOpen } = bar(0); // eslint-disable-line no-unused-vars
        expect(() => agg.push(noOpen)).toThrow(TypeError);
    });
});

describe('determinism and composition', () => {
    function run(timeframes, count, skip) {
        const agg = new Aggregator({ timeframes });
        feed(agg, 0, count, skip);
        agg.advance(T0 + count * MIN);
        return agg;
    }

    test('same input gives the same output', () => {
        const skip = (i) => i % 97 === 0;
        const a = run([15, 60, 180, 1440], 3 * 1440, skip);
        const b = run([15, 60, 180, 1440], 3 * 1440, skip);
        for (const tf of [15, 60, 180, 1440]) {
            const end = T0 + 3 * DAY;
            expect(a.getBars(tf, T0, end, end)).toEqual(b.getBars(tf, T0, end, end));
        }
    });

    test('1m to 60m directly equals 1m to 15m to 60m, gaps included', () => {
        const count = 2 * 1440 + 37;
        const skip = (i) => i % 53 === 0 || (i > 400 && i < 470) || (i > 1000 && i < 1015);
        const direct = run([60], count, skip);
        const via15 = run([15], count, skip);
        const end = T0 + 3 * DAY;

        const chained = new Aggregator({ timeframes: [60], baseMinutes: 15 });
        for (const b of via15.getBars(15, T0, end, end)) chained.push(b);
        chained.advance(T0 + count * MIN);

        const strip = (bars) => bars.map((b) => ({ ...b }));
        expect(strip(chained.getBars(60, T0, end, end))).toEqual(strip(direct.getBars(60, T0, end, end)));
        expect(direct.getBars(60, T0, end, end).length).toBeGreaterThan(40);
        expect(direct.getBars(60, T0, end, end).some((b) => b.incomplete)).toBe(true);
    });
});
