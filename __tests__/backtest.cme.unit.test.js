/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const sessions = require('../src/backtest/cmesessions');
const calendar = require('../src/backtest/cmecalendar');
const contracts = require('../src/backtest/cmecontracts');
const rolls = require('../src/backtest/cmerolls');
const {ExpiryError} = require('../src/backtest/datedfutures');

const MIN = 60000;
const at = (iso) => Date.parse(iso);

/** Synthetic 1-minute bars from `fromIso` (inclusive) to `toIso` (exclusive); price drifts with the minute index. */
function minuteBars(fromIso, toIso, base = 100) {
    const out = [];
    for (let t = at(fromIso), i = 0; t < at(toIso); t += MIN, i++) {
        const p = base + (i % 50) / 10;
        out.push({time: t, open: p, high: p + 0.5, low: p - 0.5, close: p + 0.1, volume: 2});
    }
    return out;
}

describe('US Central time', () => {
    test('daylight time starts at 02:00 on the second Sunday of March and ends on the first Sunday of November', () => {
        expect(sessions.ctOffsetMinutes(at('2024-03-10T07:59:00Z'))).toBe(-360);
        expect(sessions.ctOffsetMinutes(at('2024-03-10T08:00:00Z'))).toBe(-300);
        expect(sessions.ctOffsetMinutes(at('2024-11-03T06:59:00Z'))).toBe(-300);
        expect(sessions.ctOffsetMinutes(at('2024-11-03T07:00:00Z'))).toBe(-360);
        // 2019: March 10 and November 3, a year where the first of March is a Friday
        expect(sessions.ctOffsetMinutes(at('2019-03-10T08:00:00Z'))).toBe(-300);
        expect(sessions.ctOffsetMinutes(at('2019-11-03T07:00:00Z'))).toBe(-360);
    });

    test('a bad time or a year before the modelled rule refuses', () => {
        expect(() => sessions.ctOffsetMinutes(NaN)).toThrow(/finite number/);
        expect(() => sessions.ctOffsetMinutes(at('2006-06-01T00:00:00Z'))).toThrow(/from 2007/);
    });
});

describe('trade date', () => {
    test('the Sunday 17:00 CT open belongs to Monday, in winter and in summer', () => {
        expect(sessions.tradeDate(at('2024-03-03T23:00:00Z'))).toBe('2024-03-04'); // 17:00 CST
        expect(sessions.tradeDate(at('2024-03-03T22:59:00Z'))).toBeNull();
        expect(sessions.tradeDate(at('2024-03-10T22:00:00Z'))).toBe('2024-03-11'); // 17:00 CDT, the day DST began
        expect(sessions.tradeDate(at('2024-03-10T21:59:00Z'))).toBeNull();
        expect(sessions.tradeDate(at('2024-10-27T22:00:00Z'))).toBe('2024-10-28'); // 17:00 CDT
        expect(sessions.tradeDate(at('2024-11-03T23:00:00Z'))).toBe('2024-11-04'); // 17:00 CST, the day DST ended
    });

    test('an evening minute belongs to the next trade date, a morning minute to its own', () => {
        expect(sessions.tradeDate(at('2024-03-12T22:00:00Z'))).toBe('2024-03-13'); // Tue 17:00 CDT
        expect(sessions.tradeDate(at('2024-03-13T20:59:00Z'))).toBe('2024-03-13'); // Wed 15:59 CDT
        expect(sessions.tradeDate(at('2024-03-14T22:00:00Z'))).toBe('2024-03-15'); // Thu 17:00 CDT is Friday's
        expect(sessions.tradeDate(at('2024-12-31T23:30:00Z'))).toBe('2025-01-01'); // across a year end, 17:30 CST
    });

    test('the break, the weekend and Friday after 16:00 CT have no trade date', () => {
        expect(sessions.tradeDate(at('2024-03-12T21:00:00Z'))).toBeNull(); // Tue 16:00 CDT
        expect(sessions.tradeDate(at('2024-03-12T21:59:00Z'))).toBeNull(); // Tue 16:59 CDT
        expect(sessions.tradeDate(at('2024-03-15T20:59:00Z'))).toBe('2024-03-15'); // Fri 15:59 CDT
        expect(sessions.tradeDate(at('2024-03-15T21:00:00Z'))).toBeNull();
        expect(sessions.tradeDate(at('2024-03-15T23:00:00Z'))).toBeNull(); // Fri 18:00 CDT
        expect(sessions.tradeDate(at('2024-03-16T15:00:00Z'))).toBeNull(); // Saturday
        expect(sessions.tradeDate(at('2024-03-17T15:00:00Z'))).toBeNull(); // Sunday before the open
    });
});

describe('session bounds', () => {
    test('a normal session runs 23 hours from 17:00 CT the previous calendar day to 16:00 CT', () => {
        const winter = sessions.sessionBounds('2024-03-07');
        expect(new Date(winter.openMs).toISOString()).toBe('2024-03-06T23:00:00.000Z');
        expect(new Date(winter.closeMs).toISOString()).toBe('2024-03-07T22:00:00.000Z');
        const monday = sessions.sessionBounds('2024-03-11'); // opens Sunday, DST began that morning
        expect(new Date(monday.openMs).toISOString()).toBe('2024-03-10T22:00:00.000Z');
        expect(new Date(monday.closeMs).toISOString()).toBe('2024-03-11T21:00:00.000Z');
        expect((monday.closeMs - monday.openMs) / 3600000).toBe(23);
        const fall = sessions.sessionBounds('2024-11-04');
        expect((fall.closeMs - fall.openMs) / 3600000).toBe(23);
    });

    test('an early close ends the session sooner', () => {
        const b = sessions.sessionBounds('2024-11-29', 12 * 60);
        expect(new Date(b.closeMs).toISOString()).toBe('2024-11-29T18:00:00.000Z');
        expect((b.closeMs - b.openMs) / 3600000).toBe(19);
    });

    test('a weekend date, a bad date and a bad close refuse', () => {
        expect(() => sessions.sessionBounds('2024-03-09')).toThrow(/weekend/);
        expect(() => sessions.sessionBounds('2024-03-10')).toThrow(/weekend/);
        expect(() => sessions.sessionBounds('2024-02-30')).toThrow(/not a real date/);
        expect(() => sessions.sessionBounds('03/11/2024')).toThrow(/must look like/);
        expect(() => sessions.sessionBounds('2024-03-11', 17 * 60)).toThrow(/closeMinuteCt/);
        expect(() => sessions.sessionBounds('2024-03-11', 90.5)).toThrow(/closeMinuteCt/);
    });
});

describe('bars across sessions', () => {
    // Sunday open through Monday close, across the March 2024 DST change (Sunday 02:00 CT, before the open)
    const monday = minuteBars('2024-03-10T22:00:00Z', '2024-03-11T21:00:00Z');

    test('a full Sunday-open Monday is one daily bar of 1380 minutes and 23 hourly bars, none in the break', () => {
        const {bars, outside} = sessions.buildSessionBars(monday);
        expect(outside).toEqual([]);
        expect(bars[1440]).toHaveLength(1);
        const day = bars[1440][0];
        expect(day).toMatchObject({tradeDate: '2024-03-11', time: at('2024-03-10T22:00:00Z'),
            closeTime: at('2024-03-11T21:00:00Z'), minutes: 1380, expectedMinutes: 1380, incomplete: false,
            open: monday[0].open, close: monday[monday.length - 1].close});
        expect(day.high).toBe(Math.max(...monday.map((b) => b.high)));
        expect(day.volume).toBe(2760);
        expect(bars[60]).toHaveLength(23);
        expect(bars[60][0].time).toBe(at('2024-03-10T22:00:00Z'));
        expect(bars[60][22].time).toBe(at('2024-03-11T20:00:00Z'));
        expect(bars[60].every((b) => !b.incomplete)).toBe(true);
        expect(bars[15]).toHaveLength(92);
        expect(bars[5]).toHaveLength(276);
    });

    test('winter and summer both put the hourly edges on the session edges', () => {
        const winter = sessions.buildSessionBars(minuteBars('2024-03-03T23:00:00Z', '2024-03-04T22:00:00Z'));
        expect(winter.bars[60]).toHaveLength(23);
        expect(winter.bars[1440][0].time).toBe(at('2024-03-03T23:00:00Z'));
        expect(winter.bars[1440][0].closeTime).toBe(at('2024-03-04T22:00:00Z'));
    });

    test('minutes in the break, the weekend and before the Sunday open are reported, not used', () => {
        const input = [...minuteBars('2024-03-12T20:58:00Z', '2024-03-12T22:02:00Z'), // Tue 15:58 to 17:02 CDT
            ...minuteBars('2024-03-16T12:00:00Z', '2024-03-16T12:02:00Z')]; // Saturday
        const {bars, outside} = sessions.buildSessionBars(input);
        expect(outside).toHaveLength(60 + 2);
        expect(outside[0]).toBe(at('2024-03-12T21:00:00Z'));
        expect(bars[60].every((b) => b.time !== at('2024-03-12T21:00:00Z'))).toBe(true);
        // 15:58 and 15:59 sit in Tuesday's session; 17:00 and 17:01 open Wednesday's
        expect(bars[1440].map((d) => [d.tradeDate, d.minutes])).toEqual([['2024-03-12', 2], ['2024-03-13', 2]]);
    });

    test('gaps are kept: the next open is its first trade, never the previous close', () => {
        const tue = minuteBars('2024-03-11T22:00:00Z', '2024-03-12T21:00:00Z', 100);
        const wed = minuteBars('2024-03-12T22:00:00Z', '2024-03-13T21:00:00Z', 120);
        const {bars} = sessions.buildSessionBars([...tue, ...wed], {timeframes: [1440]});
        expect(bars[1440]).toHaveLength(2);
        expect(bars[1440][1].open).toBe(120);
        expect(bars[1440][1].open).not.toBe(bars[1440][0].close);
    });

    test('a thin session is incomplete, not filled', () => {
        const thin = minuteBars('2024-03-11T22:00:00Z', '2024-03-11T22:10:00Z')
            .concat(minuteBars('2024-03-12T14:00:00Z', '2024-03-12T14:05:00Z'));
        const {bars} = sessions.buildSessionBars(thin, {timeframes: [60, 1440]});
        expect(bars[1440][0]).toMatchObject({minutes: 15, expectedMinutes: 1380, incomplete: true});
        expect(bars[60].map((b) => [b.time, b.minutes, b.incomplete])).toEqual([
            [at('2024-03-11T22:00:00Z'), 10, true], [at('2024-03-12T14:00:00Z'), 5, true]]);
    });

    test('an early close ends the daily bar and refuses later minutes', () => {
        const input = minuteBars('2024-11-28T23:00:00Z', '2024-11-29T18:05:00Z'); // Thu 17:00 CST to Fri 12:05 CST
        const {bars, outside} = sessions.buildSessionBars(input, {earlyCloses: {'2024-11-29': 12 * 60}});
        expect(outside).toHaveLength(5);
        expect(bars[1440][0]).toMatchObject({tradeDate: '2024-11-29', closeTime: at('2024-11-29T18:00:00Z'),
            minutes: 1140, expectedMinutes: 1140, incomplete: false});
        expect(bars[60]).toHaveLength(19);
    });

    test('a bar volume that is missing counts as 0, an empty input gives empty bars, a bad bar refuses', () => {
        const noVolume = [{time: at('2024-03-11T22:00:00Z'), open: 1, high: 2, low: 0.5, close: 1.5}];
        expect(sessions.buildSessionBars(noVolume).bars[1440][0].volume).toBe(0);
        expect(sessions.buildSessionBars([]).bars).toEqual({5: [], 15: [], 60: [], 1440: []});
        expect(sessions.buildSessionBars([], {timeframes: [60]}).bars).toEqual({60: []});
        const good = {time: at('2024-03-11T22:00:00Z'), open: 1, high: 2, low: 0.5, close: 1.5};
        expect(() => sessions.buildSessionBars([{...good, close: NaN}])).toThrow(/bar.close/);
        expect(() => sessions.buildSessionBars([{...good, time: good.time + 5}])).toThrow(/minute boundary/);
        expect(() => sessions.buildSessionBars([good, good])).toThrow(/not after the previous bar/);
    });
});

describe('expected holidays and early closes', () => {
    const dates = (year) => calendar.expectedDays(year).map((e) => [e.date, e.kind]);

    test('2024 lists the US exchange holidays and the three short days, every entry checked against the data', () => {
        expect(dates(2024)).toEqual([['2024-01-01', 'holiday'], ['2024-01-15', 'holiday'], ['2024-02-19', 'holiday'],
            ['2024-03-29', 'holiday'], ['2024-05-27', 'holiday'], ['2024-06-19', 'holiday'],
            ['2024-07-03', 'early'], ['2024-07-04', 'holiday'], ['2024-09-02', 'holiday'],
            ['2024-11-28', 'holiday'], ['2024-11-29', 'early'], ['2024-12-24', 'early'], ['2024-12-25', 'holiday']]);
        for (const e of calendar.expectedDays(2024)) {
            expect(e).toMatchObject({verified: true, source: calendar.CALENDAR_SOURCE});
            expect(e.note).toMatch(/matches the research-window data/);
        }
    });

    test('entries outside the checked window (2018-12-03 to 2025-11-28) stay unverified', () => {
        for (const year of [2017, 2026, 2027]) {
            for (const e of calendar.expectedDays(year)) {
                expect(e).toMatchObject({verified: false});
                expect(e.note).toMatch(/outside the checked window.*to verify/);
            }
        }
        const dec2025 = calendar.expectedDays(2025).filter((e) => e.date > '2025-11-28');
        expect(dec2025.map((e) => e.date)).toEqual(['2025-12-24', '2025-12-25']);
        expect(dec2025.every((e) => !e.verified)).toBe(true);
        expect(calendar.expectedDays(2018).filter((e) => e.date < '2018-12-03').every((e) => !e.verified)).toBe(true);
    });

    test('holidays say which roots trade an abbreviated session, the rest are closed', () => {
        const entry = (year, name) => calendar.expectedDays(year).find((e) => e.name === name);
        for (const name of ['New Year\'s Day', 'Christmas Day']) expect(entry(2024, name).open).toEqual([]);
        for (const name of ['Martin Luther King Jr. Day', 'Presidents Day', 'Memorial Day', 'Juneteenth',
            'Independence Day', 'Labor Day', 'Thanksgiving Day']) {
            expect(entry(2024, name).open).toEqual(['ES', 'NQ', 'GC']);
        }
        // Good Friday is closed, except on the two days the US jobs report fell on it (equity index only)
        expect(entry(2024, 'Good Friday').open).toEqual([]);
        expect(entry(2025, 'Good Friday').open).toEqual([]);
        expect(entry(2021, 'Good Friday')).toMatchObject({date: '2021-04-02', open: ['ES', 'NQ']});
        expect(entry(2023, 'Good Friday')).toMatchObject({date: '2023-04-07', open: ['ES', 'NQ']});
        expect(entry(2024, 'Day after Thanksgiving').open).toBeUndefined();
    });

    test('national days of mourning are listed with their roots and their CME notices', () => {
        const day = (date) => calendar.expectedDays(Number(date.slice(0, 4))).find((e) => e.date === date);
        expect(day('2018-12-05')).toMatchObject({kind: 'early', roots: ['ES', 'NQ'], verified: true,
            source: expect.stringMatching(/SER-8289/)});
        expect(day('2025-01-09')).toMatchObject({kind: 'early', roots: ['ES', 'NQ'], verified: true,
            source: expect.stringMatching(/ser-9499r/)});
    });

    test('the code holds no short day without a CME notice: those are entries of the private overlay (#571)', () => {
        for (let y = 2018; y <= 2026; y++) {
            for (const e of calendar.expectedDays(y)) {
                expect(e.name).not.toMatch(/halt|no CME notice/i);
                expect(e.source).toMatch(/^https:\/\/www\.cmegroup\.com\//);
            }
        }
    });

    test('3 July is a short day for ES and NQ only, and a root keeps the entries that apply to it', () => {
        const july3 = (root) => calendar.expectedDayTable(2023, 2025, root).filter((e) => e.date.endsWith('-07-03'));
        expect(july3('ES').map((e) => e.date)).toEqual(['2023-07-03', '2024-07-03', '2025-07-03']);
        expect(july3('NQ')).toHaveLength(3);
        expect(july3('GC')).toEqual([]);
        expect(july3(undefined)).toHaveLength(3);
        const mourning = (root) => calendar.expectedDayTable(2018, 2025, root)
            .filter((e) => e.name.startsWith('National Day')).map((e) => e.date);
        expect(mourning('ES')).toEqual(['2018-12-05', '2025-01-09']);
        expect(mourning('GC')).toEqual([]);
    });

    test('weekend holidays move to the nearest weekday and weekend-only dates drop out', () => {
        const d2022 = dates(2022).map((e) => e[0]);
        expect(d2022).toContain('2022-06-20'); // Juneteenth, a Sunday, observed Monday
        expect(d2022).toContain('2022-12-26'); // Christmas, a Sunday, observed Monday
        expect(d2022).not.toContain('2022-01-01'); // a Saturday: no weekday entry
        expect(d2022).not.toContain('2021-12-31');
        for (const d of ['2023-01-02', '2017-01-02', '2012-01-02']) { // 1 January a Sunday: observed Monday
            expect(dates(Number(d.slice(0, 4)))).toContainEqual([d, 'holiday']);
        }
        // 3 July is a short day only when 4 July is a Tuesday to Friday
        expect(dates(2023)).toContainEqual(['2023-07-03', 'early']);
        expect(dates(2025)).toContainEqual(['2025-07-03', 'early']);
        expect(dates(2022).map((e) => e[0])).not.toContain('2022-07-01'); // 4 July a Monday
        expect(dates(2022).map((e) => e[0])).not.toContain('2022-07-03');
        expect(dates(2020).filter((e) => e[0] === '2020-07-03')).toEqual([['2020-07-03', 'holiday']]);
        expect(dates(2021).map((e) => e[0])).toContain('2021-07-05'); // Independence Day, a Sunday
        expect(dates(2020).map((e) => e[0])).toContain('2020-07-03'); // a Saturday, observed Friday
        expect(dates(2021)).toContainEqual(['2021-12-24', 'holiday']); // Christmas observed Friday
        expect(dates(2021).filter((e) => e[0] === '2021-12-24')).toHaveLength(1); // no second, early, entry
        expect(dates(2019).map((e) => e[0])).not.toContain('2019-06-19'); // Juneteenth starts in 2022
        expect(dates(2019)).toContainEqual(['2019-04-19', 'holiday']); // Good Friday
        expect(dates(2025)).toContainEqual(['2025-04-18', 'holiday']);
    });

    test('a range builds the years in order', () => {
        const table = calendar.expectedDayTable(2019, 2025);
        expect(table[0].date.slice(0, 4)).toBe('2019');
        expect(table[table.length - 1].date.slice(0, 4)).toBe('2025');
        expect(table.map((e) => e.date)).toEqual([...table.map((e) => e.date)].sort());
    });
});

describe('session closes of the expected days (issue #456)', () => {
    const find = (date) => calendar.expectedDays(Number(date.slice(0, 4))).find((e) => e.date === date);
    const clock = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const closes = (date) => Object.fromEntries(Object.entries(find(date).closes).map(([r, m]) => [r, clock(m)]));

    // Each expected close below is the one the CME document named next to it states (issue #571; the URLs are in
    // CME_SCHEDULES of cmecalendar.js). None is read from market data.
    test('the closes CME holiday schedules and notices state are in the table, CT, per root, with their source', () => {
        expect(closes('2022-01-17')).toEqual({ES: '12:00', NQ: '12:00', GC: '13:30'}); // 2022 MLK schedule
        expect(closes('2021-01-18')).toEqual({ES: '12:00', NQ: '12:00', GC: '12:00'}); // 2021 MLK schedule
        expect(closes('2022-02-21')).toEqual({ES: '12:00', NQ: '12:00', GC: '13:30'}); // 2022 Presidents Day
        expect(closes('2020-07-03')).toEqual({ES: '12:00', NQ: '12:00', GC: '12:00'}); // 2020 Independence Day
        expect(closes('2023-07-04')).toEqual({ES: '12:00', NQ: '12:00', GC: '13:30'}); // 4th-of-july-2023.pdf
        expect(closes('2023-06-19')).toEqual({ES: '12:00', NQ: '12:00', GC: '13:30'}); // juneteenth-2023.pdf
        expect(closes('2023-11-24')).toEqual({ES: '12:15', NQ: '12:15', GC: '12:45'}); // thanksgiving-day-2023.pdf
        expect(closes('2020-12-24')).toEqual({ES: '12:15', NQ: '12:15', GC: '12:45'}); // 2020 Christmas schedule
        expect(closes('2023-07-03')).toEqual({ES: '12:15', NQ: '12:15'}); // 3 July: metals run the full session
        expect(closes('2023-04-07')).toEqual({ES: '08:15', NQ: '08:15'}); // Good Friday 2023, a jobs-report day
        expect(closes('2021-04-02')).toEqual({ES: '08:15', NQ: '08:15'}); // 2021 Good Friday schedule
        expect(closes('2018-12-05')).toEqual({ES: '08:30', NQ: '08:30'}); // SER-8289
        expect(closes('2025-01-09')).toEqual({ES: '08:30', NQ: '08:30'}); // SER-9499R
        for (const date of ['2022-01-17', '2023-11-24', '2023-07-03', '2018-12-05', '2025-01-09']) {
            for (const src of Object.values(find(date).closeSources)) {
                expect(src).toMatch(/^https:\/\/www\.cmegroup\.com\/.+\.(xls|pdf|html)$/);
            }
        }
    });

    test('a year whose CME schedule was not read applies the same rule and says so', () => {
        expect(closes('2024-01-15')).toEqual({ES: '12:00', NQ: '12:00', GC: '13:30'});
        expect(closes('2024-12-24')).toEqual({ES: '12:15', NQ: '12:15', GC: '12:45'});
        expect(closes('2019-11-29')).toEqual({ES: '12:15', NQ: '12:15', GC: '12:45'});
        expect(closes('2026-01-19')).toEqual({ES: '12:00', NQ: '12:00', GC: '13:30'});
        for (const date of ['2024-01-15', '2024-12-24', '2019-11-29', '2026-01-19']) {
            for (const src of Object.values(find(date).closeSources)) expect(src).toMatch(/^rule \(CLOSE_RULES\)/);
        }
    });

    test('every close source is a listed cmegroup.com document or the rule label; rule-labelled closes by year', () => {
        // Counts of code entries (root closes), computed from the rule table only: no market data
        const ruled = {};
        for (let year = 2018; year <= 2027; year++) {
            for (const e of calendar.expectedDays(year)) {
                for (const src of Object.values(e.closeSources)) {
                    if (/^rule \(CLOSE_RULES\)/.test(src)) ruled[year] = (ruled[year] || 0) + 1;
                    else expect(src).toMatch(/^https:\/\/www\.cmegroup\.com\/.+\.(xls|pdf|html)$/);
                }
            }
        }
        expect(ruled).toEqual({2018: 17, 2019: 18, 2020: 9, 2021: 9, 2022: 9, 2023: 6, 2024: 29, 2025: 29, 2026: 27,
            2027: 24});
    });

    test('a closed holiday has no close, and every close is before the 16:00 CT regular close', () => {
        expect(find('2024-12-25').closes).toEqual({});
        expect(find('2024-03-29').closes).toEqual({}); // Good Friday, closed
        for (let y = 2018; y <= 2026; y++) {
            for (const e of calendar.expectedDays(y)) {
                for (const m of Object.values(e.closes)) expect(m).toBeLessThan(16 * 60);
            }
        }
    });
});

describe('the reconciled calendar (issue #456)', () => {
    const full = (date, closeMinuteCt = 960) => {
        const b = sessions.sessionBounds(date, closeMinuteCt);
        return {tradeDate: date, firstMs: b.openMs, lastEndMs: b.closeMs, minutes: 1000};
    };

    test('answers per date: data, closed, and the session close (16:00 CT without an entry)', () => {
        const cal = calendar.reconciledCalendar([full('2024-11-26'), full('2024-11-27'),
            full('2024-11-29', 12 * 60 + 15), full('2024-12-02')], 'ES');
        expect(calendar.isReconciledCalendar(cal)).toBe(true);
        expect(cal.root).toBe('ES');
        expect(cal.hasSession('2024-11-27')).toBe(true);
        expect(cal.hasSession('2024-11-28')).toBe(false);
        expect(cal.isClosed('2024-11-28')).toBe(false); // Thanksgiving trades an abbreviated session
        expect(cal.closeMinuteCt('2024-11-28')).toBe(12 * 60);
        expect(cal.closeMinuteCt('2024-11-29')).toBe(12 * 60 + 15);
        expect(cal.closeMinuteCt('2024-11-27')).toBe(16 * 60);
        expect(cal.entry('2024-11-29')).toMatchObject({name: 'Day after Thanksgiving', verified: true});
        expect(cal.entry('2024-11-27')).toBeNull();
    });

    test('a date the root is closed on is closed, and a forged object is not a reconciled calendar', () => {
        const cal = calendar.reconciledCalendar([full('2024-12-23'), full('2024-12-24', 12 * 60 + 15),
            full('2024-12-26')], 'NQ');
        expect(cal.isClosed('2024-12-25')).toBe(true);
        expect(cal.closeMinuteCt('2024-12-25')).toBe(16 * 60);
        expect(calendar.isReconciledCalendar({...cal})).toBe(false);
        expect(calendar.isReconciledCalendar(null)).toBe(false);
    });

    test('refuses a data set that does not reconcile, an unknown root and no sessions', () => {
        expect(() => calendar.reconciledCalendar([full('2024-03-12'), full('2024-03-14')], 'ES'))
            .toThrow(/does not reconcile.*2024-03-13/);
        expect(() => calendar.reconciledCalendar([full('2024-03-12', 600)], 'ES')).toThrow(/short session not in/);
        expect(() => calendar.reconciledCalendar([full('2024-03-12')], 'ZB')).toThrow(RangeError);
        expect(() => calendar.reconciledCalendar([], 'ES')).toThrow(/no trade date/);
    });

    test('with a range, a session cut by its edge is not checked', () => {
        const openMs = sessions.sessionBounds('2024-03-13').openMs;
        const cut = [full('2024-03-12'), {...full('2024-03-13'), lastEndMs: openMs + 3600000}];
        expect(() => calendar.reconciledCalendar(cut, 'ES')).toThrow(/short session not in the table: 2024-03-13/);
        const to = openMs + 3600000;
        expect(calendar.reconciledCalendar(cut, 'ES', {from: sessions.sessionBounds('2024-03-12').openMs, to})
            .hasSession('2024-03-13')).toBe(true);
    });
});

describe('trading days from the data, checked against the table', () => {
    const table = calendar.expectedDayTable(2024, 2024);
    /** A regular trade day's bars: 10 minutes at the open and 10 minutes ending at the 16:00 CT close. */
    function dayBars(date, closeMinuteCt = 960) {
        const b = sessions.sessionBounds(date, closeMinuteCt);
        return [...minuteBars(new Date(b.openMs).toISOString(), new Date(b.openMs + 10 * MIN).toISOString()),
            ...minuteBars(new Date(b.closeMs - 10 * MIN).toISOString(), new Date(b.closeMs).toISOString())];
    }

    test('a Thursday holiday and a Black Friday early close reconcile with no unexplained gap', () => {
        const july = [...dayBars('2024-07-02'), ...dayBars('2024-07-03', 12 * 60), ...dayBars('2024-07-05')];
        const julyReport = calendar.reconcile(calendar.observedSessions(july), table);
        expect(julyReport.tradeDates).toEqual(['2024-07-02', '2024-07-03', '2024-07-05']);
        expect(julyReport.missingUnexplained).toEqual([]); // 2024-07-04 has no bars and is in the table
        expect(julyReport.shortListed).toEqual(['2024-07-03']);
        const fullJuly3 = calendar.reconcile(calendar.observedSessions(dayBars('2024-07-03')), table);
        expect(fullJuly3.shortUnlisted).toEqual([]); // a full 16:00 CT session is not short
        const nov = [...dayBars('2024-11-27'), ...dayBars('2024-11-29', 12 * 60), ...dayBars('2024-12-02')]
            .sort((a, b) => a.time - b.time);
        const novReport = calendar.reconcile(calendar.observedSessions(nov), table);
        expect(novReport.missingUnexplained).toEqual([]); // 2024-11-28, Thanksgiving
        expect(novReport.shortListed).toEqual(['2024-11-29']);
        expect(calendar.assertReconciled(novReport)).toBe(novReport);
    });

    test('the Sunday-open minutes count toward Monday and a holiday with bars is flagged', () => {
        const sundayOpen = minuteBars('2024-07-07T22:00:00Z', '2024-07-07T22:05:00Z'); // Sun 17:00 CDT
        const july4 = dayBars('2024-07-04');
        const sessionsSeen = calendar.observedSessions([...july4, ...sundayOpen].sort((a, b) => a.time - b.time));
        expect(sessionsSeen.map((s) => s.tradeDate)).toEqual(['2024-07-04', '2024-07-08']);
        expect(sessionsSeen[1]).toMatchObject({minutes: 5, firstMs: at('2024-07-07T22:00:00Z')});
        const report = calendar.reconcile(sessionsSeen, table);
        expect(report.holidaysWithBars).toEqual(['2024-07-04']);
        expect(report.missingUnexplained).toEqual(['2024-07-05']);
    });

    test('a listed early close is reported as listed, an unlisted short session as unlisted and refused', () => {
        const input = [...dayBars('2024-11-27'), ...dayBars('2024-11-29', 12 * 60), ...dayBars('2024-12-02', 600)]
            .sort((a, b) => a.time - b.time);
        const report = calendar.reconcile(calendar.observedSessions(input), table);
        expect(report.shortListed).toEqual(['2024-11-29']);
        expect(report.shortUnlisted).toEqual(['2024-12-02']);
        expect(() => calendar.assertReconciled(report)).toThrow(/short session not in the table: 2024-12-02/);
    });

    test('a weekday with no bars and no entry stops the run, a clean report passes through', () => {
        const input = [...dayBars('2024-03-12'), ...dayBars('2024-03-14')].sort((a, b) => a.time - b.time);
        const report = calendar.reconcile(calendar.observedSessions(input), table);
        expect(report.missingUnexplained).toEqual(['2024-03-13']);
        expect(() => calendar.assertReconciled(report)).toThrow(/no bars and not in the table: 2024-03-13/);
        const clean = calendar.reconcile(calendar.observedSessions(dayBars('2024-03-12')), table);
        expect(calendar.assertReconciled(clean)).toBe(clean);
        expect(calendar.reconcile([], table).tradeDates).toEqual([]);
    });

    test('a session whose bars stop within the tolerance of the close is not short', () => {
        const input = [...minuteBars('2024-03-11T22:00:00Z', '2024-03-11T22:10:00Z'),
            ...minuteBars('2024-03-12T20:30:00Z', '2024-03-12T20:45:00Z')]; // the last bar ends 15 minutes early
        const report = calendar.reconcile(calendar.observedSessions(input), table, {toleranceMinutes: 30});
        expect(report.shortUnlisted).toEqual([]);
        const strict = calendar.reconcile(calendar.observedSessions(input), table, {toleranceMinutes: 5});
        expect(strict.shortUnlisted).toEqual(['2024-03-12']);
    });
});

describe('contract facts', () => {
    const es = {symbol: 'ESH4', tickSize: 0.25, tickValue: 12.5};

    test('a symbol is parsed and a bad one refuses', () => {
        expect(contracts.parseSymbol('ESH4')).toEqual({symbol: 'ESH4', root: 'ES', monthCode: 'H', month: 3,
            yearText: '4'});
        expect(contracts.parseSymbol('GCZ25')).toMatchObject({root: 'GC', month: 12, yearText: '25'});
        // the converter's unique name (issue #475): root, month code, four-digit expiration year
        expect(contracts.parseSymbol('ESZ2018')).toMatchObject({root: 'ES', month: 12, yearText: '2018'});
        for (const bad of ['ESH', 'CLH4', 'ESA4', 'ES H4', 'ESZ201', 'ESZ20188', '', undefined]) {
            expect(() => contracts.parseSymbol(bad)).toThrow(/must look like ESH5/);
        }
    });

    test('tick and point value are read from the definition, the point value derived', () => {
        expect(contracts.readContractFacts(es)).toEqual({symbol: 'ESH4', root: 'ES', tickSize: 0.25, tickValue: 12.5,
            pointValue: 50});
        expect(contracts.readContractFacts({symbol: 'GCM4', tickSize: 0.1, tickValue: 10}).pointValue)
            .toBeCloseTo(100);
        expect(() => contracts.readContractFacts({symbol: 'ESH4', tickSize: 0, tickValue: 12.5})).toThrow(/tickSize/);
        expect(() => contracts.readContractFacts({symbol: 'ESH4', tickSize: 0.25})).toThrow(/tickValue/);
        expect(() => contracts.readContractFacts({symbol: 'ESH4', tickSize: '0.25', tickValue: 12.5}))
            .toThrow(/positive/);
        expect(() => contracts.readContractFacts(undefined)).toThrow(/must look like/);
    });

    test('the specification values match for ES, NQ and GC and a mismatch is named', () => {
        expect(contracts.checkFacts(es)).toEqual({ok: true, mismatches: []});
        expect(contracts.checkFacts({symbol: 'NQM4', tickSize: 0.25, tickValue: 5}).ok).toBe(true);
        expect(contracts.checkFacts({symbol: 'GCQ4', tickSize: 0.1, tickValue: 10}).ok).toBe(true);
        const wrong = contracts.checkFacts({symbol: 'NQM4', tickSize: 0.25, tickValue: 12.5});
        expect(wrong.ok).toBe(false);
        expect(wrong.mismatches.map((m) => m.field)).toEqual(['tickValue', 'pointValue']);
        expect(() => contracts.assertFacts({symbol: 'NQM4', tickSize: 0.25, tickValue: 12.5}))
            .toThrow(/disagrees with the specification: tickValue 12.5 != 5/);
        expect(contracts.assertFacts(es).root).toBe('ES');
    });

    test('product facts are verified against the real definitions; the gold roll anchor and fees are not', () => {
        for (const root of ['ES', 'NQ', 'GC']) {
            expect(contracts.PRODUCTS[root]).toMatchObject({verified: true, rollAnchorVerified: root !== 'GC', root});
            expect(contracts.PRODUCTS[root].source).toMatch(/^https:\/\/www\.cmegroup\.com\//);
            expect(contracts.FEES[root]).toMatchObject({verified: false});
            expect(contracts.perSideFee(root)).toBeGreaterThan(0);
        }
        expect(() => contracts.perSideFee('ES', {ES: {usdPerSide: null, source: 'x'}})).toThrow(/not filled in/);
        expect(contracts.PRODUCTS.GC.rollAnchor).toBe('firstNoticeDate');
        expect(contracts.PRODUCTS.ES.rollAnchor).toBe('lastTradeDate');
        expect(() => contracts.perSideFee('CL')).toThrow(/no fee entry/);
        expect(contracts.perSideFee('ES', {ES: {usdPerSide: 1.5}})).toBe(1.5);
    });
});

describe('front-month roll schedule', () => {
    /** Monday to Friday dates from `from` to `to` inclusive (no holidays; the schedule counts the dates given). */
    function weekdays(from, to) {
        const out = [];
        for (let ms = Date.parse(from); ms <= Date.parse(to); ms += 86400000) {
            const dow = new Date(ms).getUTCDay();
            if (dow !== 0 && dow !== 6) out.push(new Date(ms).toISOString().slice(0, 10));
        }
        return out;
    }
    const es = {ESH4: {lastTradeDate: '2024-03-15'}, ESM4: {lastTradeDate: '2024-06-21'}};
    const dates = weekdays('2024-02-26', '2024-03-22');

    test('the next contract takes over the session after its volume passes the held one', () => {
        const volumes = {};
        for (const d of dates) volumes[d] = {ESH4: 1000, ESM4: 100};
        volumes['2024-03-05'] = {ESH4: 500, ESM4: 501};
        volumes['2024-03-06'] = {ESH4: 900, ESM4: 100}; // the old contract is bigger again: no roll back
        const s = rolls.frontMonthSchedule({tradeDates: dates, volumes, contracts: es});
        expect(s.rolls).toEqual([{decisionDate: '2024-03-05', effectiveDate: '2024-03-06', from: 'ESH4', to: 'ESM4',
            reason: 'volume', fromVolume: 500, toVolume: 501}]);
        expect(rolls.heldOn(s, '2024-03-05')).toBe('ESH4');
        expect(rolls.heldOn(s, '2024-03-06')).toBe('ESM4');
        expect(rolls.heldOn(s, '2024-03-22')).toBe('ESM4');
        expect(s.refuseDays).toBe(5);
        expect(() => rolls.heldOn(s, '2024-03-09')).toThrow(/not in the schedule/);
    });

    test('a tie does not roll, and a volume known only after the decision session is not used', () => {
        const volumes = {};
        for (const d of dates) volumes[d] = {ESH4: 1000, ESM4: 100};
        volumes['2024-03-04'] = {ESH4: 700, ESM4: 700};
        volumes['2024-03-05'] = {ESH4: 700, ESM4: 5000}; // decided at the close of the 5th, effective the 6th
        const s = rolls.frontMonthSchedule({tradeDates: dates, volumes, contracts: es});
        expect(s.rolls.map((r) => [r.decisionDate, r.effectiveDate])).toEqual([['2024-03-05', '2024-03-06']]);
        expect(rolls.heldOn(s, '2024-03-05')).toBe('ESH4');
    });

    test('with no volume signal the held contract is rolled when it enters its last 5 trade dates', () => {
        const volumes = {};
        for (const d of dates) volumes[d] = {ESH4: 1000, ESM4: 100};
        const s = rolls.frontMonthSchedule({tradeDates: dates, volumes, contracts: es});
        // the last 5 trade dates of ESH4 are 11, 12, 13, 14 and 15 March: the first of them is the first refused
        expect(s.rolls).toEqual([{decisionDate: '2024-03-08', effectiveDate: '2024-03-11', from: 'ESH4', to: 'ESM4',
            reason: 'forced', fromVolume: 1000, toVolume: 100}]);
        expect(rolls.heldOn(s, '2024-03-08')).toBe('ESH4');
        for (const d of ['2024-03-11', '2024-03-12', '2024-03-13', '2024-03-14', '2024-03-15']) {
            expect(rolls.heldOn(s, d)).toBe('ESM4');
        }
        expect(rolls.frontMonthSchedule({tradeDates: dates, volumes, contracts: es, refuseDays: 2}).rolls[0]
            .effectiveDate).toBe('2024-03-14');
    });

    test('gold counts back from first notice day, not the last trading day', () => {
        const gc = {GCJ4: {lastTradeDate: '2024-04-26', firstNoticeDate: '2024-03-28'},
            GCM4: {lastTradeDate: '2024-06-26', firstNoticeDate: '2024-05-31'}};
        const gcDates = weekdays('2024-03-11', '2024-04-10');
        const volumes = {};
        for (const d of gcDates) volumes[d] = {GCJ4: 400, GCM4: 40};
        const s = rolls.frontMonthSchedule({tradeDates: gcDates, volumes, contracts: gc});
        expect(s.rolls.map((r) => [r.decisionDate, r.effectiveDate, r.reason]))
            .toEqual([['2024-03-21', '2024-03-22', 'forced']]); // 22, 25, 26, 27, 28 March: five dates to notice
        expect(() => rolls.frontMonthSchedule({tradeDates: gcDates, volumes,
            contracts: {GCJ4: {lastTradeDate: '2024-04-26'}, GCM4: gc.GCM4}})).toThrow(/needs firstNoticeDate/);
    });

    test('a contract with no lastTradeDate is an ExpiryError, not a TypeError', () => {
        const bad = {GCJ4: {firstNoticeDate: '2024-03-28'}, GCM4: {lastTradeDate: '2024-06-26'}};
        for (const contracts of [bad, {GCJ4: null}]) {
            expect(() => rolls.frontMonthSchedule({tradeDates: ['2024-03-11'], volumes: {}, contracts}))
                .toThrow(expect.objectContaining({name: 'ExpiryError', code: 'NO_EXPIRY_DATE'}));
        }
    });

    test('an illiquid month left in the list is rolled into and out of, so the caller passes the cycle only', () => {
        const gc = {GCG4: {lastTradeDate: '2024-02-28', firstNoticeDate: '2024-01-31'},
            GCH4: {lastTradeDate: '2024-03-27', firstNoticeDate: '2024-02-29'}, // thin month, not in the cycle
            GCJ4: {lastTradeDate: '2024-04-26', firstNoticeDate: '2024-03-28'}};
        const gcDates = weekdays('2024-01-02', '2024-03-15');
        const volumes = {};
        for (const d of gcDates) volumes[d] = {GCG4: 400, GCH4: 5, GCJ4: 300};
        const s = rolls.frontMonthSchedule({tradeDates: gcDates, volumes, contracts: gc});
        expect(s.rolls.map((r) => [r.from, r.to, r.reason])).toEqual([['GCG4', 'GCH4', 'forced'],
            ['GCH4', 'GCJ4', 'volume']]);
        const cycle = {GCG4: gc.GCG4, GCJ4: gc.GCJ4};
        expect(rolls.frontMonthSchedule({tradeDates: gcDates, volumes, contracts: cycle}).rolls
            .map((r) => [r.from, r.to, r.reason])).toEqual([['GCG4', 'GCJ4', 'forced']]);
    });

    test('the start can be given, defaults to the busiest contract and refuses a contract in its last days', () => {
        const volumes = {'2024-02-26': {ESH4: 10, ESM4: 30}};
        const early = rolls.frontMonthSchedule({tradeDates: ['2024-02-26', '2024-02-27'], volumes, contracts: es});
        expect(early.held[0].contract).toBe('ESM4'); // the busiest on the first date
        expect(early.rolls).toEqual([]);
        const given = rolls.frontMonthSchedule({tradeDates: ['2024-02-26', '2024-02-27'], volumes, contracts: es,
            initial: 'ESH4'});
        expect(given.held.map((h) => h.contract)).toEqual(['ESH4', 'ESM4']);
        expect(given.rolls[0].reason).toBe('volume');
        const late = weekdays('2024-03-11', '2024-03-18');
        expect(() => rolls.frontMonthSchedule({tradeDates: late, volumes: {}, contracts: es, initial: 'ESH4'}))
            .toThrow(/inside its last 5 days/);
        expect(() => rolls.frontMonthSchedule({tradeDates: late, volumes: {}, contracts: es}))
            .toThrow(/no contract to start/);
        expect(() => rolls.frontMonthSchedule({tradeDates: late, volumes: {}, contracts: es, initial: 'ESU4'}))
            .toThrow(/no contract to start/);
    });

    describe('the start skips an expiring volume leader (issue #560)', () => {
        // Notice day Thu 2024-03-28: the five dates after Thu 2024-03-21 are 22, 25, 26, 27 and 28 March
        const gc = {GCJ4: {lastTradeDate: '2024-04-26', firstNoticeDate: '2024-03-28'},
            GCM4: {lastTradeDate: '2024-06-26', firstNoticeDate: '2024-05-31'}};
        const start = (from, volumes, contracts = gc, to = '2024-04-10') => rolls.frontMonthSchedule({
            tradeDates: weekdays(from, to), volumes: {[from]: volumes}, contracts});

        test('a leader with exactly 5 trade dates left is kept', () => {
            const s = start('2024-03-21', {GCJ4: 400, GCM4: 40});
            expect(s.held[0]).toEqual({tradeDate: '2024-03-21', contract: 'GCJ4'});
        });

        test('a leader with 4 trade dates left is skipped for the leader of the rest', () => {
            const s = start('2024-03-22', {GCJ4: 400, GCM4: 40});
            expect(s.held.map((h) => h.contract)).toEqual(Array(s.held.length).fill('GCM4'));
            expect(s.rolls).toEqual([]);
        });

        test('the start reads only the volume of the first date: later volume does not change it', () => {
            const volumes = {'2024-03-22': {GCJ4: 400, GCM4: 40}, '2024-03-25': {GCJ4: 1, GCM4: 9999}};
            const s = rolls.frontMonthSchedule({tradeDates: weekdays('2024-03-22', '2024-04-10'), volumes,
                contracts: gc});
            expect(s.held[0].contract).toBe('GCM4');
        });

        test('a skipped leader: the series starts on the next listed contract', () => {
            const g = {GCG0: {lastTradeDate: '2020-02-26', firstNoticeDate: '2020-01-31'},
                GCJ0: {lastTradeDate: '2020-04-28', firstNoticeDate: '2020-03-31'}};
            const s = start('2020-01-27', {GCG0: 900, GCJ0: 100}, g, '2020-02-14');
            expect(s.held[0]).toEqual({tradeDate: '2020-01-27', contract: 'GCJ0'});
        });

        test('with no contract that qualifies, the start still refuses, with the expiring code', () => {
            expect(() => start('2024-03-22', {GCJ4: 400}, {GCJ4: gc.GCJ4}))
                .toThrow(expect.objectContaining({name: 'ExpiryError', code: 'CONTRACT_EXPIRING'}));
            expect(() => start('2024-03-22', {GCJ4: 400, GCM4: 0}))
                .toThrow(expect.objectContaining({code: 'CONTRACT_EXPIRING'}));
        });

        test('with no volume at all, the start refuses as before', () => {
            expect(() => start('2024-03-22', {})).toThrow(expect.objectContaining({code: 'NO_NEXT_CONTRACT'}));
        });
    });

    test('a roll with no later contract, or into a contract that is itself in its last days, refuses', () => {
        const volumes = {};
        for (const d of dates) volumes[d] = {ESH4: 1000};
        const one = {ESH4: es.ESH4};
        expect(() => rolls.frontMonthSchedule({tradeDates: dates, volumes, contracts: one}))
            .toThrow(expect.objectContaining({name: 'ExpiryError', code: 'NO_NEXT_CONTRACT'}));
        const near = {ESH4: es.ESH4, ESM4: {lastTradeDate: '2024-03-15'}};
        expect(() => rolls.frontMonthSchedule({tradeDates: dates, volumes, contracts: near}))
            .toThrow(expect.objectContaining({code: 'CONTRACT_EXPIRING'}));
        expect(() => rolls.frontMonthSchedule({tradeDates: dates, volumes: {}, contracts: es, initial: 'ESH4',
            refuseDays: 100})).toThrow(ExpiryError);
    });

    test('a contract whose last day is past the data is never refused, and bad inputs refuse', () => {
        const volumes = {'2024-03-04': {ESH4: 1, ESM4: 2}};
        const s = rolls.frontMonthSchedule({tradeDates: ['2024-03-04', '2024-03-05'], volumes, contracts: es,
            initial: 'ESH4'});
        expect(s.held.map((h) => h.contract)).toEqual(['ESH4', 'ESM4']);
        const ok = {tradeDates: dates, volumes: {}, contracts: es};
        expect(() => rolls.frontMonthSchedule({...ok, tradeDates: []})).toThrow(/non-empty/);
        expect(() => rolls.frontMonthSchedule({...ok, refuseDays: -1})).toThrow(/refuseDays/);
        expect(() => rolls.frontMonthSchedule({...ok, tradeDates: ['2024-03-05', '2024-03-04']})).toThrow(/ascend/);
        expect(() => rolls.frontMonthSchedule({...ok, tradeDates: ['2024-03-04', '2024-03-04']})).toThrow(/ascend/);
        expect(() => rolls.frontMonthSchedule({...ok, contracts: {ESH4: {lastTradeDate: 'soon'}}}))
            .toThrow(/must look like/);
    });
});
