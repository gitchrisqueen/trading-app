/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The daily points of a CME futures run (issue #465): trade-date closes, no weekend or holiday point, sqrt(252), and a
 * window whose edge is not a trade-date close still joins. Synthetic times only; no data file, no network.
 */

const FD = require('../src/backtest/futuresdaily');
const RB = require('../src/backtest/riskbar');
const F = require('../src/backtest/futuresscore');
const {equityPoints, computeRiskMetrics} = require('../src/backtest/riskmetrics');
const {ctToUtc} = require('../src/backtest/cmesessions');

const MINUTE = 60000;
const DAY = 86400000;

/** The 16:00 CT close of a trade date, as epoch ms. */
const close = (year, month1, day) => ctToUtc(year, month1 - 1, day, 16 * 60);
/** The 15:59 CT minute of a trade date: the last minute of its session. */
const lastMinute = (year, month1, day) => close(year, month1, day) - MINUTE;
const iso = (ms) => new Date(ms).toISOString();

describe('the closes of the trade dates that have bars', () => {
    test('a close is 16:00 CT in both seasons: 21:00 UTC in daylight time, 22:00 UTC in standard time', () => {
        expect(iso(close(2023, 11, 3))).toBe('2023-11-03T21:00:00.000Z');          // Friday, before the change
        expect(iso(close(2023, 11, 6))).toBe('2023-11-06T22:00:00.000Z');          // Monday, after it
    });

    test('a weekend or a holiday with no bar has no point; Sunday evening belongs to Monday', () => {
        const sundayOpen = ctToUtc(2023, 10, 5, 17 * 60 + 1);                       // Sun 2023-11-05 17:01 CT
        const times = [lastMinute(2023, 11, 3), sundayOpen, lastMinute(2023, 11, 6), lastMinute(2023, 11, 8)];
        const from = Date.UTC(2023, 10, 1);
        const to = Date.UTC(2023, 10, 10);
        expect(FD.closesFromBars(times, from, to).map(iso)).toEqual(['2023-11-03T21:00:00.000Z',
            '2023-11-06T22:00:00.000Z', '2023-11-08T22:00:00.000Z']);
    });

    test('a minute outside every session is ignored, and the window is half open: after its start, to its end', () => {
        const saturday = Date.UTC(2023, 10, 4, 15);
        const t = [lastMinute(2023, 11, 3), saturday, lastMinute(2023, 11, 6)];
        const edge = close(2023, 11, 3);
        expect(FD.closesFromBars(t, edge, close(2023, 11, 6)).map(iso)).toEqual(['2023-11-06T22:00:00.000Z']);
        expect(FD.closesFromBars(t, edge - 1, close(2023, 11, 6) - 1).map(iso)).toEqual(['2023-11-03T21:00:00.000Z']);
    });
});

describe('the closes of the calendar, for a flat fold', () => {
    test('every weekday but a day closed on every root: 22 in November 2023, Thanksgiving included', () => {
        const closes = FD.closesFromCalendar(Date.UTC(2023, 10, 1), Date.UTC(2023, 11, 1));
        expect(closes).toHaveLength(22);
        expect(closes.map(t => new Date(t).getUTCDay()).every(d => d >= 1 && d <= 5)).toBe(true);
        expect(closes.map(iso)).toContain(iso(close(2023, 11, 23)));                // abbreviated, not closed (#435)
        expect(closes.map(iso)).toContain(iso(close(2023, 11, 24)));                // an early close is a session
    });

    test('it gives the trade dates the bars give over a window with abbreviated and closed holidays', () => {
        // Presidents Day and Good Friday 2024 (closed) and Memorial Day 2024: a bar on each date the data has one
        const from = Date.UTC(2024, 1, 14);
        const to = Date.UTC(2024, 5, 1);
        const calendar = FD.closesFromCalendar(from, to);
        const days = [];
        for (let ms = from; ms < to; ms += DAY) days.push(ms);
        const barTimes = days.map(ms => new Date(ms)).filter(d => d.getUTCDay() >= 1 && d.getUTCDay() <= 5)
            .filter(d => d.toISOString().slice(0, 10) !== '2024-03-29')                // Good Friday: closed, no bars
            .map(d => lastMinute(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()));
        expect(calendar).toEqual(FD.closesFromBars(barTimes, from, to));
        expect(calendar.map(iso)).toContain(iso(close(2024, 2, 19)));                // Presidents Day, abbreviated
        expect(calendar.map(iso)).toContain(iso(close(2024, 5, 27)));                // Memorial Day, abbreviated
        expect(calendar.map(iso)).not.toContain(iso(close(2024, 3, 29)));            // Good Friday, closed
    });

    test('a window over a year end reads both years of the table', () => {
        const closes = FD.closesFromCalendar(Date.UTC(2023, 11, 20), Date.UTC(2024, 0, 5)).map(iso);
        expect(closes).not.toContain(iso(close(2023, 12, 25)));                      // Christmas Day: closed
        expect(closes).not.toContain(iso(close(2024, 1, 1)));                        // New Year's Day: closed
        expect(closes).toContain(iso(close(2024, 1, 2)));
    });
});

describe('the daily points of a window', () => {
    test('the start, then each close inside the window; an edge that is not a close adds no point', () => {
        const from = Date.UTC(2023, 11, 1);                                          // Friday 00:00 UTC
        const to = Date.UTC(2023, 11, 17);                                           // Sunday 00:00 UTC
        const points = FD.tradeDatePoints(from, to, FD.closesFromCalendar(from, to));
        expect(points[0]).toBe(from);
        expect(points).toHaveLength(1 + 11);                                         // Dec 1, 4-8, 11-15
        expect(iso(points[points.length - 1])).toBe('2023-12-15T22:00:00.000Z');
        expect(points.slice(1).every(t => t > from && t <= to)).toBe(true);
    });

    test('a flat window is zero returns at those points and names the last one', () => {
        const flat = FD.flatSegment(Date.UTC(2023, 11, 1), Date.UTC(2023, 11, 17));
        expect(flat.returns).toHaveLength(11);
        expect(flat.returns.every(x => x.r === 0)).toBe(true);
        expect(iso(flat.last_ms)).toBe('2023-12-15T22:00:00.000Z');
    });
});

describe('equity at points that are not a 24-hour grid', () => {
    const spec = {inverse: false, settlementCurrency: 'USD'};
    const bars = {time: [lastMinute(2023, 12, 1), lastMinute(2023, 12, 4)], close: [100, 110]};
    const window = {from_ms: Date.UTC(2023, 11, 1), to_ms: Date.UTC(2023, 11, 5)};
    const closes = FD.closesFromBars(bars.time, window.from_ms, window.to_ms);
    const times = FD.tradeDatePoints(window.from_ms, window.to_ms, closes);

    test('the points are the ones given: no Saturday or Sunday between Friday and Monday', () => {
        const points = equityPoints({ledger: [], bars, spec, window, times});
        expect(points.map(p => iso(p.time))).toEqual(['2023-12-01T00:00:00.000Z', '2023-12-01T22:00:00.000Z',
            '2023-12-04T22:00:00.000Z']);
        expect(equityPoints({ledger: [], bars, spec, window}).map(p => p.time).length).toBe(5);   // the 24-hour grid
    });

    test('the run metrics annualise with the days per year they are given', () => {
        const ledger = [{type: 'deposit', time: null, equity: 1000, currency: 'USD'},
            {type: 'fill', time: lastMinute(2023, 12, 1) - MINUTE, equity: 1000, position: 1, price: 100, amount: 1,
                fee: 0, currency: 'USD'}];
        const input = {ledger, bars, spec, window, times};
        const risk = computeRiskMetrics(Object.assign({daysPerYear: 252}, input));
        const calendar = computeRiskMetrics(input);
        expect(risk.sample.daily_returns).toBe(2);
        expect(risk.annualised_return.days_per_year).toBe(252);
        expect(calendar.annualised_return.days_per_year).toBe(365);
        expect(risk.annualised_volatility.value / calendar.annualised_volatility.value)
            .toBeCloseTo(Math.sqrt(252 / 365), 12);
    });
});

describe('a segment that ends at its last trade-date close', () => {
    const from = Date.UTC(2023, 11, 1);
    const to = Date.UTC(2023, 11, 17);                                              // Sunday: no close at the edge
    const last = close(2023, 12, 15);
    const returns = [{time: close(2023, 12, 4), r: 0.01}, {time: last, r: -0.02}];

    test('joins when it names its last point, and keeps the label', () => {
        const s = RB.joinSegments([{from_ms: from, to_ms: to, returns, last_ms: last}]);
        expect(s.to_ms).toBe(to);
        expect(s.segments[0]).toMatchObject({daily_returns: 2, last_ms: last});
    });

    test('is refused without it, with a last point that is not where its returns end, or outside its window', () => {
        expect(() => RB.joinSegments([{from_ms: from, to_ms: to, returns}])).toThrow(/do not end at/);
        expect(() => RB.joinSegments([{from_ms: from, to_ms: to, returns, last_ms: close(2023, 12, 14)}]))
            .toThrow(/do not end at/);
        expect(() => RB.joinSegments([{from_ms: from, to_ms: to, returns, last_ms: to + DAY}]))
            .toThrow(/not inside its window/);
        expect(() => RB.joinSegments([{from_ms: from, to_ms: to, returns, last_ms: from}]))
            .toThrow(/not inside its window/);
    });

    test('the next window starts at the edge, so two windows still touch', () => {
        const next = {from_ms: to, to_ms: Date.UTC(2023, 11, 31), returns: [{time: close(2023, 12, 18), r: 0.005}],
            last_ms: close(2023, 12, 18)};
        // The second window's last return is not at its end either (a Sunday): its last point is the 18th
        expect(() => RB.joinSegments([{from_ms: from, to_ms: to, returns, last_ms: last}, next])).not.toThrow();
        const joined = RB.joinSegments([{from_ms: from, to_ms: to, returns, last_ms: last}, next]);
        expect(joined.returns).toHaveLength(3);
    });
});

describe('the combined account over windows whose edges are not trade-date closes', () => {
    test('is scored on the trade dates: C1 is annualised with sqrt(252) over the days that traded', () => {
        const from = Date.UTC(2023, 11, 1);
        const to = Date.UTC(2023, 11, 17);
        const flat = FD.flatSegment(from, to);
        const wiggle = flat.returns.map((x, i) => ({time: x.time, r: i % 2 ? 0.004 : -0.002}));
        const cell = (series, key) => ({key, series: RB.joinSegments([{fold: 1, from_ms: from, to_ms: to,
            returns: series, last_ms: flat.last_ms}]), doubled: {series: null, missing: 'not made'}, halts: []});
        const out = F.criteriaC([cell(wiggle, 'es-daily'), cell(flat.returns, 'nq-daily')]);
        const c1 = out.criteria.find(c => c.id === 'C1');
        expect(c1.detail).toBe('sqrt(252), 11 daily returns');
        expect(out.metrics.sample.daily_returns).toBe(11);                         // not the 16 calendar days
        expect(out.metrics.sharpe.n).toBe(11);
    });
});
