/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #155: weekly and monthly bars in the backtest aggregator and the historical connector. Synthetic data only.
//
// Boundaries. Deribit's chart data has no resolution above 1D, and its daily candle runs 08:00 UTC to 08:00 UTC
// (docs/backtest-data.md, "Live boundary check"). So a weekly or monthly bar here is a whole number of Deribit days:
// - week: Monday 08:00 UTC to the next Monday 08:00 UTC (ISO 8601 weeks start on Monday), the Deribit days that open
//   Monday to Sunday; offset 6240 minutes from the epoch, which was a Thursday;
// - month: the 1st at 08:00 UTC to the next 1st at 08:00 UTC, the Deribit days that open in that calendar month.

const {Aggregator, LookaheadError, BarOrderError, MONTH_MINUTES, bucketBounds} = require('../src/backtest/aggregator');
const HistoricalDataConnector = require('../src/backtest/historicalconnector');
const {warmupStart} = require('../src/backtest/runner');
const {toStore, INSTRUMENT} = require('./fixtures/backtest-scenario');

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK_MIN = 7 * 1440;
const D8 = (y, m, d) => Date.UTC(y, m, d, 8); // a Deribit daily open (month m is 0-based)
const VENUE = HistoricalDataConnector.VENUES.deribit.barOffsetsMinutes;

/** Deribit-style daily bars aggregator input: one per 08:00 UTC open. */
function dailyAggregator(timeframes) {
    return new Aggregator({timeframes, baseMinutes: 1440, baseOffset: 480, calendarMonth: true, offsets: VENUE});
}

/** A daily bar with hand-set prices. */
const day = (time, open, high, low, close, volume = 1) => ({time, open, high, low, close, volume});

describe('the boundaries', () => {
    test('the Deribit venue offsets: day 08:00, week Monday 08:00, month the 1st 08:00', () => {
        expect(VENUE).toEqual({1440: 480, 10080: 6240, 43200: 480});
        // 2024-01-01 was a Monday
        const week = bucketBounds(Date.UTC(2024, 0, 3, 12), {minutes: WEEK_MIN, offsetMinutes: 6240});
        expect(week).toEqual({open: D8(2024, 0, 1), close: D8(2024, 0, 8)});
        expect(new Date(week.open).getUTCDay()).toBe(1);
        // Monday before 08:00 is still the week before (it is the Sunday Deribit day)
        expect(bucketBounds(Date.UTC(2024, 0, 8, 7, 59), {minutes: WEEK_MIN, offsetMinutes: 6240}).open)
            .toBe(D8(2024, 0, 1));
    });

    test.each([
        ['January, 31 days', Date.UTC(2024, 0, 15), D8(2024, 0, 1), D8(2024, 1, 1)],
        ['February of a leap year, 29 days', Date.UTC(2024, 1, 29, 9), D8(2024, 1, 1), D8(2024, 2, 1)],
        ['February, 28 days', Date.UTC(2025, 1, 10), D8(2025, 1, 1), D8(2025, 2, 1)],
        ['April, 30 days', Date.UTC(2024, 3, 30, 23), D8(2024, 3, 1), D8(2024, 4, 1)],
        ['the 1st before 08:00 belongs to the month before', Date.UTC(2024, 2, 1, 7, 59), D8(2024, 1, 1),
            D8(2024, 2, 1)],
        ['December into the next year', Date.UTC(2025, 0, 1, 7), D8(2024, 11, 1), D8(2025, 0, 1)],
    ])('a calendar month: %s', (name, t, open, close) => {
        expect(bucketBounds(t, {minutes: MONTH_MINUTES, offsetMinutes: 480, month: true})).toEqual({open, close});
    });

    test('bucketBounds defaults to no offset and a fixed bucket', () => {
        expect(bucketBounds(90 * MIN, {minutes: 60})).toEqual({open: 60 * MIN, close: 120 * MIN});
    });

    test('without calendarMonth, 43200 is a fixed 30-day bucket as before', () => {
        const agg = new Aggregator({timeframes: [MONTH_MINUTES]});
        expect(agg.closeTime(MONTH_MINUTES, 0)).toBe(30 * DAY);
        expect(() => agg.closeTime(60, 0)).toThrow(RangeError);
    });
});

describe('weekly bars from Deribit daily bars', () => {
    // Wednesday 2024-01-03 to Tuesday 2024-01-16: a partial first week, one whole week, a partial last week
    const bars = [
        day(D8(2024, 0, 3), 100, 110, 95, 105, 2),
        day(D8(2024, 0, 4), 105, 120, 101, 118, 3),
        day(D8(2024, 0, 5), 118, 119, 90, 92, 1),
        day(D8(2024, 0, 6), 92, 99, 91, 97, 1),
        day(D8(2024, 0, 7), 97, 98, 96, 96.5, 1),
        day(D8(2024, 0, 8), 96.5, 130, 96, 125, 4), // Monday: a new week
        day(D8(2024, 0, 9), 125, 126, 80, 81, 5),
        day(D8(2024, 0, 10), 81, 85, 79, 84, 1),
        day(D8(2024, 0, 11), 84, 86, 83, 85, 1),
        day(D8(2024, 0, 12), 85, 87, 82, 86, 1),
        day(D8(2024, 0, 13), 86, 88, 85, 87, 1),
        day(D8(2024, 0, 14), 87, 89, 86, 88, 1),
        day(D8(2024, 0, 15), 88, 140, 70, 75, 9), // Monday: the last, partial week
        day(D8(2024, 0, 16), 75, 76, 74, 75.5, 1),
    ];

    function run() {
        const agg = dailyAggregator([1440, WEEK_MIN]);
        const weekly = [];
        for (const b of bars) {
            weekly.push(...agg.push(b).filter((e) => e.tf === WEEK_MIN).map((e) => e.bar));
        }
        return {agg, weekly};
    }

    test('hand-computed open, high, low, close and volume; the partial first week is flagged', () => {
        const {weekly} = run();
        expect(weekly).toEqual([
            {time: D8(2024, 0, 1), open: 100, high: 120, low: 90, close: 96.5, volume: 8, minutes: 5 * 1440,
                incomplete: true},
            {time: D8(2024, 0, 8), open: 96.5, high: 130, low: 79, close: 88, volume: 14, minutes: WEEK_MIN,
                incomplete: false},
        ]);
    });

    test('the partial last week is never shown while it forms; at its end it is flagged incomplete', () => {
        const {agg} = run();
        const now = agg.now;
        expect(now).toBe(D8(2024, 0, 17));
        expect(agg.getBars(WEEK_MIN, 0, now, now).map((b) => b.time)).toEqual([D8(2024, 0, 1), D8(2024, 0, 8)]);
        expect(() => agg.getBars(WEEK_MIN, 0, now + 1, now)).toThrow(LookaheadError);
        const last = agg.advance(D8(2024, 0, 22));
        expect(last.map((e) => [e.tf, e.bar.time, e.bar.minutes, e.bar.incomplete, e.bar.high, e.bar.low]))
            .toEqual([[WEEK_MIN, D8(2024, 0, 15), 2 * 1440, true, 140, 70]]);
    });

    test('lookahead guard: the week of 2024-01-08 appears only at Monday 2024-01-15 08:00', () => {
        const {agg} = run();
        const close = D8(2024, 0, 15);
        expect(agg.getBars(WEEK_MIN, D8(2024, 0, 8), close - 1, close - 1)).toEqual([]);
        expect(agg.getBars(WEEK_MIN, D8(2024, 0, 8), close, close)).toHaveLength(1);
        expect(agg.closeTime(WEEK_MIN, D8(2024, 0, 8))).toBe(close);
    });
});

describe('monthly bars from Deribit daily bars', () => {
    /** Daily bars from `from` (inclusive) to `to` (exclusive), a slow ramp with set extremes. */
    function days(from, to, extremes = {}) {
        const out = [];
        for (let t = from, i = 0; t < to; t += DAY, i++) {
            const base = 100 + i;
            const b = day(t, base, base + 1, base - 1, base + 0.5, 1);
            Object.assign(b, extremes[t] || {});
            out.push(b);
        }
        return out;
    }

    test('January (31 days, from the 20th: partial) and leap February (29 days) with hand-computed OHLC', () => {
        const agg = dailyAggregator([1440, MONTH_MINUTES]);
        const input = days(D8(2024, 0, 20), D8(2024, 2, 3), {
            [D8(2024, 0, 31)]: {high: 500},           // the last Deribit day of January, open 2024-01-31 08:00
            [D8(2024, 1, 1)]: {low: 1},               // the first of February
            [D8(2024, 1, 29)]: {high: 600},           // the leap day
        });
        const monthly = [];
        for (const b of input) {
            monthly.push(...agg.push(b).filter((e) => e.tf === MONTH_MINUTES).map((e) => e.bar));
        }
        // January: 12 days (20th to 31st), i = 0..11; February: 29 days, i = 12..40
        expect(monthly).toEqual([
            {time: D8(2024, 0, 1), open: 100, high: 500, low: 99, close: 111.5, volume: 12, minutes: 12 * 1440,
                incomplete: true},
            {time: D8(2024, 1, 1), open: 112, high: 600, low: 1, close: 140.5, volume: 29, minutes: 29 * 1440,
                incomplete: false},
        ]);
        // February closes at 2024-03-01 08:00, not 30 days after it opened
        expect(agg.closeTime(MONTH_MINUTES, D8(2024, 1, 1))).toBe(D8(2024, 2, 1));
        expect(agg.getBars(MONTH_MINUTES, 0, D8(2024, 2, 1) - 1, D8(2024, 2, 1) - 1).map((b) => b.time))
            .toEqual([D8(2024, 0, 1)]);
        // March (two days so far) is not shown while it forms
        expect(agg.getBars(MONTH_MINUTES, 0, agg.now, agg.now)).toHaveLength(2);
    });

    test('a 30-day month (April) is whole at 30 days; the month ends at the 1st 08:00, never at a fixed 30 days',
        () => {
            const agg = dailyAggregator([MONTH_MINUTES]);
            const out = days(D8(2024, 3, 1), D8(2024, 4, 2)).flatMap((b) => agg.push(b));
            expect(out.map((e) => [e.bar.time, e.bar.minutes, e.bar.incomplete]))
                .toEqual([[D8(2024, 3, 1), 30 * 1440, false]]);
        });
});

describe('1-minute bars give the same weekly and monthly bars as the Deribit days built from them', () => {
    test('1m to week and month directly equals 1m to day (08:00) to week and month, partial ends included', () => {
        const from = Date.UTC(2024, 0, 29, 13, 7);     // a Monday afternoon, late January
        const to = Date.UTC(2024, 2, 2, 17, 0);        // the 2nd of March
        const direct = new Aggregator({timeframes: [1440, WEEK_MIN, MONTH_MINUTES], calendarMonth: true,
            offsets: VENUE});
        const daily = [];
        for (let t = from, i = 0; t < to; t += MIN, i++) {
            const p = 1000 + Math.sin(i / 300) * 50 + (i % 13);
            const b = {time: t, open: p, high: p + 1 + (i % 5), low: p - 1 - (i % 3), close: p + 0.5, volume: 1};
            daily.push(...direct.push(b).filter((e) => e.tf === 1440).map((e) => e.bar));
        }
        daily.push(...direct.advance(D8(2024, 2, 4)).filter((e) => e.tf === 1440).map((e) => e.bar));
        direct.advance(D8(2024, 3, 1));

        const composed = dailyAggregator([WEEK_MIN, MONTH_MINUTES]);
        for (const b of daily) {
            composed.push(b);
        }
        composed.advance(D8(2024, 3, 1));

        // The days carry their minute counts, so the partial first and last periods match too
        for (const tf of [WEEK_MIN, MONTH_MINUTES]) {
            const a = direct.getBars(tf, 0, D8(2024, 3, 1), D8(2024, 3, 1));
            expect(composed.getBars(tf, 0, D8(2024, 3, 1), D8(2024, 3, 1))).toEqual(a);
            expect(a[0].incomplete && a[a.length - 1].incomplete).toBe(true);
        }
        expect(direct.getBars(MONTH_MINUTES, 0, D8(2024, 3, 1), D8(2024, 3, 1)).map((b) => b.time))
            .toEqual([D8(2024, 0, 1), D8(2024, 1, 1), D8(2024, 2, 1)]);
    });
});

describe('validation', () => {
    test('baseOffset must sit inside one input bar, and every bucket must start on an input bar start', () => {
        expect(() => new Aggregator({timeframes: [10080], baseMinutes: 1440, baseOffset: 1440})).toThrow(RangeError);
        expect(() => new Aggregator({timeframes: [10080], baseMinutes: 1440, baseOffset: -1})).toThrow(RangeError);
        // A Monday-midnight week cannot be built from 08:00 days
        expect(() => new Aggregator({timeframes: [10080], baseMinutes: 1440, baseOffset: 480, offsets: {10080: 5760}}))
            .toThrow(/bucket start on an input bar start/);
        expect(() => new Aggregator({timeframes: [MONTH_MINUTES], calendarMonth: true,
            offsets: {[MONTH_MINUTES]: 28 * 1440}})).toThrow(/under 28 days/);
    });

    test('an input bar off the 08:00 grid is refused', () => {
        const agg = dailyAggregator([WEEK_MIN]);
        expect(() => agg.push(day(Date.UTC(2024, 0, 3), 1, 1, 1, 1))).toThrow(/plus 480 minutes/);
    });

    test('a day for a month already emitted is refused; the first day of the next month is not', () => {
        const agg = dailyAggregator([MONTH_MINUTES]);
        agg.push(day(D8(2024, 0, 30), 1, 1, 1, 1));
        expect(agg.advance(D8(2024, 1, 1)).map((e) => e.bar.time)).toEqual([D8(2024, 0, 1)]);
        expect(() => agg.push(day(D8(2024, 0, 31), 1, 1, 1, 1))).toThrow(BarOrderError);
        expect(() => agg.push(day(D8(2024, 1, 1), 1, 1, 1, 1))).not.toThrow();
    });
});

describe('HistoricalDataConnector with 1W and 1M (the backtest side of #155)', () => {
    /** 1-minute bars from `from` for `n` minutes, flat at 100 except a set high on one minute. */
    function minutes(from, n) {
        const bars = [];
        for (let i = 0; i < n; i++) {
            bars.push({time: from + i * MIN, open: 100, high: 100 + (i === 60 ? 50 : 1), low: 99, close: 100,
                volume: 1});
        }
        return bars;
    }

    test('weekly and monthly bars are built with the Deribit boundaries and fired only once closed', async () => {
        // 2024-01-31 06:00 to 2024-02-01 10:00, replayed from 07:00. The Deribit day of the 30th closes at 08:00 on
        // the 31st; the January month and the day of the 31st close at 2024-02-01 08:00; the week of 2024-01-29 does
        // not close. The one high of 150 is at 07:00 on the 31st, in January and in the day of the 30th.
        const from = Date.UTC(2024, 0, 31, 6);
        const store = toStore(minutes(from, 28 * 60));
        const c = new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: ['1M', '1W', '1D'],
            replayFrom: from + 60 * MIN, store});
        const fired = [];
        for (const tf of ['1M', '1W', '1D']) {
            await c.subscribeBars(INSTRUMENT, tf, (u) => fired.push([tf, u.tick, u.high]));
        }
        for (let i = c.replayStartIndex; i < store.length; i++) {
            await c.fireClosedBars(c.closeBar(c.barAt(i)));
        }
        // Highest timeframe first at the shared close
        expect(fired).toEqual([['1D', D8(2024, 0, 30), 150], ['1M', D8(2024, 0, 1), 150],
            ['1D', D8(2024, 0, 31), 101]]);
        const now = c.clock.now();
        // getBars reads from the first stored bar on: the January bar opened before it, so only the day of the 31st
        expect((await c.getBars(INSTRUMENT, from, now, '1D')).map((b) => b.time)).toEqual([D8(2024, 0, 31)]);
        expect(await c.getBars(INSTRUMENT, from, now, '1M')).toEqual([]);
        expect(await c.getBars(INSTRUMENT, from, now, '1W')).toEqual([]);
        expect(c.fatalError).toBeNull();
    });

    test('1M and a 43200-minute timeframe together are refused', () => {
        const store = toStore(minutes(Date.UTC(2024, 0, 1), 10));
        expect(() => new HistoricalDataConnector({instrument: INSTRUMENT, timeframes: ['1M', 43200, 60],
            replayFrom: Date.UTC(2024, 0, 1, 0, 5), store})).toThrow(/calendar month/);
    });

    test('warm-up for 1M and 1W starts on the month and week boundaries', () => {
        const replayFrom = Date.UTC(2024, 5, 15, 12);
        // 730, 364 and 93 days back (market.js monthly windows), each moved to its bucket start
        expect(warmupStart(replayFrom, {HTF: '1M', ITF: '1W', LTF: '1D'})).toBe(D8(2022, 5, 1));
        // A custom triple: 93 days back from 2024-06-15 12:00 is 2024-03-14 12:00, in the week of Monday the 11th
        expect(warmupStart(replayFrom, {HTF: '1W', ITF: 60, LTF: 15})).toBe(D8(2024, 2, 11));
    });
});
