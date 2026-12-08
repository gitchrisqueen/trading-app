/*
 * Unit tests for src/backtest/cmecalendarcheck.js and scripts/data/check-cme-calendar.js (issue #435).
 * Synthetic fixtures only: a few invented trade days with a bar at the open and one at the close. No real data, no
 * network.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const check = require('../src/backtest/cmecalendarcheck');
const {expectedDayTable} = require('../src/backtest/cmecalendar');
const {sessionBounds} = require('../src/backtest/cmesessions');
const {FUTURES_BOUNDARY_MS} = require('../src/backtest/futuresguard');
const script = require('../scripts/data/check-cme-calendar');

const MIN = 60000;

/** Bar times of a synthetic trade day: the first minute of the session and the last one before `closeMinuteCt`. */
function dayTimes(date, closeMinuteCt = 960) {
    const b = sessionBounds(date, closeMinuteCt);
    return [b.openMs, b.closeMs - MIN];
}

const sessionsFor = (days) => check.sessionsOfTimes(days.flatMap(([date, close]) => dayTimes(date, close)));
const WINDOW = {fromDate: '2024-01-01', toDate: '2024-12-31'};

describe('merging sessions', () => {
    test('sessionsOfTimes reads times only and mergeSessions takes the widest span per trade date', () => {
        const a = check.sessionsOfTimes(dayTimes('2024-07-02', 12 * 60));
        const b = check.sessionsOfTimes(dayTimes('2024-07-02'));
        const c = check.sessionsOfTimes(dayTimes('2024-07-05'));
        const merged = check.mergeSessions([a, b, c]);
        expect(merged.map((s) => s.tradeDate)).toEqual(['2024-07-02', '2024-07-05']);
        expect(merged[0].lastEndMs).toBe(sessionBounds('2024-07-02').closeMs);
        expect(merged[0].firstMs).toBe(sessionBounds('2024-07-02').openMs);
        expect(merged[0].minutes).toBe(2);
        expect(check.mergeSessions([])).toEqual([]);
        expect(check.sessionsOfTimes(new Float64Array(dayTimes('2024-07-02')))).toHaveLength(1);
    });

    test('a report holds only dates, clock times, names and counts', () => {
        const report = check.calendarReport({root: 'ES', sessions: sessionsFor([['2024-07-02'], ['2024-07-03', 735],
            ['2024-12-25', 720], ['2024-12-26', 540]]), table: expectedDayTable(2024, 2024), ...WINDOW});
        expect(Object.keys(report).sort()).toEqual(['abbreviated', 'abbreviatedAbsent', 'closedWithBars',
            'earlyListedButFull', 'expectedTradeDates', 'foundTradeDates', 'fromDate', 'missingUnexplained', 'root',
            'shortListed', 'shortUnlisted', 'toDate']);
        const items = [...report.shortListed, ...report.shortUnlisted, ...report.closedWithBars];
        expect(items.length).toBeGreaterThan(0);
        for (const item of items) {
            expect(Object.keys(item).every((k) => ['date', 'name', 'closeCt'].includes(k))).toBe(true);
            expect(item.closeCt).toMatch(/^\d\d:\d\d$/);
        }
        expect(typeof report.expectedTradeDates).toBe('number');
    });
});

describe('calendar report', () => {
    const table = expectedDayTable(2024, 2024, 'ES');

    test('a clean week: a short 3 July, an abbreviated 4 July, a full Friday', () => {
        const report = check.calendarReport({root: 'ES', table, ...WINDOW,
            sessions: sessionsFor([['2024-07-02'], ['2024-07-03', 735], ['2024-07-04', 720], ['2024-07-05']])});
        expect(report).toMatchObject({root: 'ES', fromDate: '2024-07-02', toDate: '2024-07-05', foundTradeDates: 4,
            expectedTradeDates: 4, missingUnexplained: [], closedWithBars: [], abbreviatedAbsent: [],
            earlyListedButFull: [], shortUnlisted: []});
        expect(report.abbreviated).toEqual([{date: '2024-07-04', name: 'Independence Day', closeCt: '12:00'}]);
        expect(report.shortListed).toEqual([{date: '2024-07-03', name: 'Day before Independence Day',
            closeCt: '12:15'}]);
    });

    test('an abbreviated holiday session is reported with its clock time and counts as a trade date', () => {
        const report = check.calendarReport({root: 'ES', table, ...WINDOW,
            sessions: sessionsFor([['2024-05-24'], ['2024-05-27', 720], ['2024-05-28']])});
        expect(report.abbreviated).toEqual([{date: '2024-05-27', name: 'Memorial Day', closeCt: '12:00'}]);
        expect(report.shortListed).toEqual([]);
        expect(report.expectedTradeDates).toBe(3);
        expect(report.closedWithBars).toEqual([]);
    });

    test('every kind of mismatch is listed by date', () => {
        const report = check.calendarReport({root: 'ES', table, ...WINDOW, sessions: sessionsFor([
            ['2024-12-20'],
            ['2024-12-23'],
            ['2024-12-24'], // a listed early close that ran the full day
            ['2024-12-25', 720], // a closed holiday with bars
            ['2024-12-26', 540], // a short session not in the table
            // 2024-12-27 has no bars and no entry
            ['2024-12-30'],
        ])});
        expect(report.closedWithBars).toEqual([{date: '2024-12-25', name: 'Christmas Day', closeCt: '12:00'}]);
        expect(report.earlyListedButFull).toEqual([{date: '2024-12-24', name: 'Christmas Eve', closeCt: '16:00'}]);
        expect(report.shortUnlisted).toEqual([{date: '2024-12-26', closeCt: '09:00'}]);
        expect(report.missingUnexplained).toEqual(['2024-12-27']);
        expect(report.expectedTradeDates).toBe(6); // seven weekdays, minus the closed Christmas Day
    });

    test('an abbreviated holiday with no bars and an early close with no bars are mismatches', () => {
        const noHoliday = check.calendarReport({root: 'ES', table, ...WINDOW,
            sessions: sessionsFor([['2024-05-24'], ['2024-05-28']])});
        expect(noHoliday.abbreviatedAbsent).toEqual([{date: '2024-05-27', name: 'Memorial Day', closeCt: null}]);
        const full = check.calendarReport({root: 'ES', table, ...WINDOW,
            sessions: sessionsFor([['2024-11-26'], ['2024-11-29'], ['2024-12-02']])});
        expect(full.earlyListedButFull).toEqual([{date: '2024-11-29', name: 'Day after Thanksgiving',
            closeCt: '16:00'}]);
        const none = check.calendarReport({root: 'ES', table, ...WINDOW,
            sessions: sessionsFor([['2024-11-26'], ['2024-12-02']])});
        expect(none.earlyListedButFull).toEqual([{date: '2024-11-29', name: 'Day after Thanksgiving',
            closeCt: null}]);
    });

    test('only the entries of the root apply: gold trades a full 3 July and the mourning days are equity only', () => {
        const full = sessionsFor([['2024-07-02'], ['2024-07-03'], ['2024-07-05']]);
        expect(check.calendarReport({root: 'GC', table: expectedDayTable(2024, 2024), sessions: full, ...WINDOW})
            .earlyListedButFull).toEqual([]);
        expect(check.calendarReport({root: 'ES', table: expectedDayTable(2024, 2024), sessions: full, ...WINDOW})
            .earlyListedButFull.map((e) => e.date)).toEqual(['2024-07-03']);
    });

    test('the date range limits what is read, and an empty range gives an empty report', () => {
        const sessions = sessionsFor([['2024-07-02'], ['2024-07-03', 735], ['2025-01-06']]);
        const first = check.calendarReport({root: 'ES', table, sessions, fromDate: '2024-07-03',
            toDate: '2024-12-31'});
        expect(first).toMatchObject({fromDate: '2024-07-03', toDate: '2024-07-03', foundTradeDates: 1});
        const empty = check.calendarReport({root: 'ES', table, sessions, fromDate: '2030-01-01',
            toDate: '2030-12-31'});
        expect(empty).toMatchObject({fromDate: null, toDate: null, foundTradeDates: 0, expectedTradeDates: 0});
    });
});

describe('specification report', () => {
    const row = (over = {}) => ({symbol: 'ESH2024', root: 'ES', expirationMs: Date.UTC(2024, 2, 15), tickSize: '0.25',
        pointValue: '50', unit: 'IPNT', currency: 'USD', ...over});
    const find = (report, root) => report.find((r) => r.root === root);

    test('matching rows give counts and no mismatch; rows at or after the boundary are never read', () => {
        const report = check.specReport({beforeMs: FUTURES_BOUNDARY_MS, rows: [row(), row({symbol: 'ESM2024'}),
            row({symbol: 'GCG2025', root: 'GC', tickSize: '0.1', pointValue: '100', unit: 'TRYOZ'}),
            row({symbol: 'NQZ2025', root: 'NQ', tickSize: 'bad', expirationMs: FUTURES_BOUNDARY_MS}),
            row({symbol: 'CLH2024', root: 'CL'})]});
        expect(find(report, 'ES')).toMatchObject({rows: 2, mismatches: [],
            combinations: [{tickSize: '0.25', pointValue: '50', unit: 'IPNT', currency: 'USD', count: 2}]});
        expect(find(report, 'GC')).toMatchObject({rows: 1, mismatches: []});
        expect(find(report, 'NQ')).toMatchObject({rows: 0, mismatches: []});
        expect(report.map((r) => r.root)).toEqual(['ES', 'NQ', 'GC']);
    });

    test('each wrong field is named with what was found and what was expected', () => {
        const report = check.specReport({beforeMs: FUTURES_BOUNDARY_MS, rows: [
            row({tickSize: '0.5'}), row({pointValue: '20'}), row({unit: 'OZT'}), row({currency: 'EUR'})]});
        const bad = find(report, 'ES').mismatches;
        expect(bad).toEqual(expect.arrayContaining([
            {symbol: 'ESH2024', field: 'tickSize', found: '0.5', expected: 0.25},
            {symbol: 'ESH2024', field: 'pointValue', found: '20', expected: 50},
            {symbol: 'ESH2024', field: 'unit', found: 'OZT', expected: 'IPNT'},
            {symbol: 'ESH2024', field: 'currency', found: 'EUR', expected: 'USD'},
        ]));
        // the tick value is derived: tick 0.5 x point 50 = 25, not 12.5; point 20 x tick 0.25 = 5, not 12.5
        expect(bad.filter((m) => m.field === 'tickValue').map((m) => m.found)).toEqual(['25', '5']);
        expect(find(report, 'ES').combinations).toHaveLength(4);
    });

    test('the unit code in the code is the one the real definitions use for gold', () => {
        const units = require('../src/backtest/cmecontinuous').UNIT_OF_MEASURE;
        expect(units).toEqual({ES: 'IPNT', NQ: 'IPNT', GC: 'TRYOZ'});
    });
});

describe('definitions text', () => {
    test('parseDefinitions reads the converter header and refuses anything else', () => {
        const text = `${check.DEFINITIONS_HEADER}\nESH2024,1,ES,1710500000000,0.25,50,IPNT,USD,ESH4\n\n`;
        expect(check.parseDefinitions(text)).toEqual([{symbol: 'ESH2024', root: 'ES', expirationMs: 1710500000000,
            tickSize: '0.25', pointValue: '50', unit: 'IPNT', currency: 'USD'}]);
        expect(() => check.parseDefinitions('a,b\n1,2')).toThrow(/unexpected header/);
        expect(() => check.parseDefinitions(`${check.DEFINITIONS_HEADER}\nESH2024,1,ES`)).toThrow(/line 2.*9 fields/);
    });
});

describe('report text', () => {
    const base = {datasetSha256: 'ab'.repeat(32), ranOn: '2026-12-08'};

    test('lists every section, names mismatches and cuts a long list at 20', () => {
        const calendars = [check.calendarReport({root: 'ES', table: expectedDayTable(2024, 2024, 'ES'), ...WINDOW,
            sessions: sessionsFor([['2024-12-24'], ['2024-12-25', 720], ['2024-12-26', 540], ['2024-12-30']])})];
        const rows = Array.from({length: 22}, (_, i) => ({symbol: `ESH${2000 + i}`, root: 'ES', expirationMs: 0,
            tickSize: '0.25', pointValue: '50', unit: 'OZT', currency: 'USD'}));
        const specs = check.specReport({rows, beforeMs: FUTURES_BOUNDARY_MS});
        const text = check.formatReport({calendars, specs, ...base});
        expect(text).toContain(`run 2026-12-08, dataset manifest sha256 ${'ab'.repeat(32)}`);
        expect(text).toContain('ES calendar, trade dates 2024-12-24 to 2024-12-30');
        expect(text).toContain('closed holidays that have bars (1):\n' +
            '    2024-12-25 Christmas Day, last bar ends 12:00 CT');
        expect(text).toContain('table early closes that ran full or have no bars (1):');
        expect(text).toContain('short sessions not in the table (1):\n    2024-12-26, last bar ends 09:00 CT');
        expect(text).toContain('abbreviated holidays with no bars (0): none');
        expect(text).toContain('ES specification, 22 definition rows');
        expect(text).toContain('ESH2000 unit: found OZT, expected IPNT');
        expect(text).toContain('... and 2 more');
        const clean = check.formatReport({calendars: [], ...base, specs: check.specReport({rows: [], beforeMs: 1})});
        expect(clean).toContain('mismatches (0): none');
        expect(clean).not.toContain('more');
    });
});

describe('check script', () => {
    const BAR_HEADER = 'time_ms,open,high,low,close,volume';
    const SECRET_PRICE = '4321.75';

    /** A dataset in the converter's layout with one ES contract: two bars on 2024-07-02, one past the boundary. */
    function dataset(defs) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cme-check-test-'));
        const contract = path.join(dir, 'ES', 'ESU2024');
        fs.mkdirSync(contract, {recursive: true});
        const times = [...dayTimes('2024-07-02'), ...dayTimes('2024-07-03', 735), FUTURES_BOUNDARY_MS + MIN];
        const csv = `${BAR_HEADER}\n${times.map((t) => `${t},${SECRET_PRICE},${SECRET_PRICE},${SECRET_PRICE},` +
            `${SECRET_PRICE},9`).join('\n')}\n`;
        fs.writeFileSync(path.join(contract, 'bars.csv'), csv);
        const entry = {rows: times.length, sha256: crypto.createHash('sha256').update(csv).digest('hex'),
            from_ms: times[0], to_ms: times[times.length - 1]};
        fs.writeFileSync(path.join(contract, 'manifest.json'), JSON.stringify({resolution: '1',
            files: {'bars.csv': entry}}));
        fs.mkdirSync(path.join(dir, 'ES', 'not-a-contract'));
        fs.writeFileSync(path.join(dir, 'manifest.json'), '{"format":"cme-futures-1"}');
        fs.writeFileSync(path.join(dir, 'definitions.csv'), defs || `${check.DEFINITIONS_HEADER}\n` +
            `ESU2024,1,ES,${Date.UTC(2024, 8, 20)},0.25,50,IPNT,USD,ESU4\n`);
        return dir;
    }

    test('run prints dates, times and counts for the research window and never a price or the data path', () => {
        const dir = dataset();
        const out = [];
        script.run(['--data', dir, '--roots', 'ES'], (line) => out.push(line), () => new Date(Date.UTC(2026, 11, 8)));
        const text = out.join('\n');
        const manifestSha = crypto.createHash('sha256').update('{"format":"cme-futures-1"}').digest('hex');
        expect(text).toContain(`run 2026-12-08, dataset manifest sha256 ${manifestSha}`);
        expect(text).toContain('ES calendar, trade dates 2024-07-02 to 2024-07-03');
        expect(text).toContain('2024-07-03 Day before Independence Day, last bar ends 12:15 CT');
        expect(text).toContain('ES specification, 1 definition rows');
        expect(text).not.toContain(SECRET_PRICE);
        expect(text).not.toContain(dir);
        expect(text).not.toContain('2025-12');
    });

    test('a bar after the boundary is not read: the trade date it opens is never reported', () => {
        const out = [];
        const now = () => new Date(Date.UTC(2026, 11, 8));
        script.run(['--data', dataset(), '--roots', 'ES'], (line) => out.push(line), now);
        expect(out.join('\n')).not.toMatch(/trade dates \S+ to 2025-12/);
        expect(script.LAST_TRADE_DATE).toBe('2025-11-30');
    });

    test('arguments: help, a missing value, an unknown flag, a bad root, no data folder', () => {
        const out = [];
        script.run(['--help'], (line) => out.push(line));
        expect(out.join('\n')).toMatch(/Usage: node scripts\/data\/check-cme-calendar.js/);
        expect(() => script.parseArgs(['--data'])).toThrow(/needs a value/);
        expect(() => script.parseArgs(['--data', '--roots'])).toThrow(/needs a value/);
        expect(() => script.parseArgs(['--what'])).toThrow(/unknown argument/);
        expect(() => script.parseArgs(['--roots', 'CL'])).toThrow(/must be from/);
        expect(() => script.run([])).toThrow(/--data is required/);
        expect(script.parseArgs(['--data', 'x', '--roots', 'GC,ES'])).toEqual({data: 'x', roots: ['GC', 'ES']});
    });
});
