/*
 * Unit tests for src/backtest/cmerollcheck.js and the roll section of scripts/data/check-cme-calendar.js (issue #499).
 * Synthetic fixtures only: invented definition rows and a few bar times. No real data, no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const roll = require('../src/backtest/cmerollcheck');
const {firstNoticeDate} = require('../src/backtest/futuresrun');
const {ctToUtc} = require('../src/backtest/cmesessions');
const {FUTURES_BOUNDARY_MS} = require('../src/backtest/futuresguard');
const script = require('../scripts/data/check-cme-calendar');
const {writeSyntheticOverlay} = require('./fixtures/calendar-overlay');

const HOLIDAYS = roll.holidayDates(2018, 2027);
const ES_HOLIDAYS = roll.closedDates('ES', 2018, 2027);
/** An expiration instant on a CT date at a CT minute of the day. */
const at = (y, m, d, minute = 510) => ctToUtc(y, m - 1, d, minute);
const row = (symbol, expirationMs) => ({symbol, root: symbol.slice(0, 2), expirationMs});

describe('rules', () => {
    test('third Friday, and the business day before it when it is a closed holiday', () => {
        expect(roll.thirdFridayRule(2024, 2, new Set())).toBe('2024-03-15');
        expect(roll.thirdFridayRule(2024, 11, ES_HOLIDAYS)).toBe('2024-12-20');
        expect(roll.thirdFridayRule(2024, 2, new Set(['2024-03-15']))).toBe('2024-03-14');
        expect(roll.thirdFridayRule(2025, 5, new Set(['2025-06-20', '2025-06-19']))).toBe('2025-06-18');
        expect(roll.thirdFridayRule(2025, 5, new Set())).toBe('2025-06-20');
    });

    test('n-th last business day skips weekends and holidays', () => {
        expect(roll.nthLastBusinessDay(2024, 3, 3, HOLIDAYS)).toBe('2024-04-26');
        expect(roll.nthLastBusinessDay(2021, 4, 1, HOLIDAYS)).toBe('2021-05-28'); // Memorial Day 2021-05-31
        expect(roll.nthLastBusinessDay(2024, 10, 1, HOLIDAYS)).toBe('2024-11-29'); // 30 Nov is a Saturday
        expect(roll.nthLastBusinessDay(2024, 2, 1, HOLIDAYS)).toBe('2024-03-28'); // Good Friday 2024-03-29
    });

    test('contract month: a 4-digit year as written, a short year from the expiration', () => {
        expect(roll.contractMonth('ESH2019', at(2019, 3, 15))).toEqual({root: 'ES', year: 2019, month: 2});
        expect(roll.contractMonth('GCZ9', at(2019, 12, 27, 750))).toEqual({root: 'GC', year: 2019, month: 11});
    });

    test('weekdays between two dates, signed', () => {
        expect(roll.weekdaysBetween('2019-01-28', '2019-01-29')).toBe(1);
        expect(roll.weekdaysBetween('2019-01-25', '2019-01-29')).toBe(2);
        expect(roll.weekdaysBetween('2019-01-29', '2019-01-28')).toBe(-1);
        expect(roll.weekdaysBetween('2019-01-29', '2019-01-29')).toBe(0);
    });
});

describe('equity roll report', () => {
    const rows = [row('ESH2024', at(2024, 3, 15)), row('ESM2024', at(2024, 6, 21)), row('ESU2024', at(2024, 9, 20)),
        row('ESZ2025', at(2025, 12, 19))];
    const lastBars = {ESH2024: '2024-03-15', ESM2024: '2024-06-20', ESU2024: '2024-09-20'};

    test('a clean set has no mismatch; a contract expiring after the boundary is not read', () => {
        const r = roll.equityRollReport({rows, root: 'ES', beforeMs: FUTURES_BOUNDARY_MS, holidays: ES_HOLIDAYS});
        expect(r).toMatchObject({rows: 3, mismatches: [], clockTimes: [{clock: '08:30', count: 3}]});
    });

    test('a wrong expiration date is listed with the rule date; other roots are ignored', () => {
        const bad = [row('ESH2024', at(2024, 3, 22)), row('NQH2024', at(2024, 3, 15))];
        const r = roll.equityRollReport({rows: bad, root: 'ES', beforeMs: FUTURES_BOUNDARY_MS, holidays: ES_HOLIDAYS});
        expect(r.mismatches).toEqual([{symbol: 'ESH2024', found: '2024-03-22', expected: '2024-03-15',
            kind: 'third-friday'}]);
        expect(r.rows).toBe(1);
    });

    test('last bar dates: on, before (with the weekday gap) and after the expiration date', () => {
        const r = roll.equityRollReport({rows, root: 'ES', beforeMs: FUTURES_BOUNDARY_MS, holidays: ES_HOLIDAYS,
            lastBarDates: {...lastBars, ESU2024: '2024-09-23'}});
        expect(r.lastBarChecked).toBe(3);
        expect(r.lastBarMismatches).toEqual([
            {symbol: 'ESM2024', found: '2024-06-20', expected: '2024-06-21', gap: 1},
            {symbol: 'ESU2024', found: '2024-09-23', expected: '2024-09-20', gap: -1}]);
        expect(roll.lastBarSummary(r.lastBarMismatches)).toEqual({late: 1, none: 0, early: [{weekdays: 1, count: 1}]});
    });

    test('a contract with no bars is a mismatch with no gap', () => {
        const r = roll.equityRollReport({rows, root: 'ES', beforeMs: FUTURES_BOUNDARY_MS, holidays: ES_HOLIDAYS,
            lastBarDates: {ESH2024: null}});
        expect(r.lastBarMismatches).toEqual([{symbol: 'ESH2024', found: null, expected: '2024-03-15', gap: null}]);
        expect(roll.lastBarSummary(r.lastBarMismatches).none).toBe(1);
        expect(roll.lastTradeDateOf([])).toBeNull();
        expect(roll.lastTradeDateOf([{tradeDate: '2024-03-14'}, {tradeDate: '2024-03-15'}])).toBe('2024-03-15');
    });
});

describe('gold roll report', () => {
    const rows = [row('GCJ2024', at(2024, 4, 26, 750)), row('GCZ2024', at(2024, 12, 27, 750)),
        row('GCM2021', at(2021, 6, 28, 750)), row('GCK2019', at(2019, 5, 29, 750))];
    const base = {rows, beforeMs: FUTURES_BOUNDARY_MS, holidays: HOLIDAYS, firstNotice: firstNoticeDate};

    test('first notice days match the rule, including month ends on a holiday or a weekend', () => {
        const r = roll.goldRollReport(base);
        expect(r).toMatchObject({rows: 4, cycleRows: 3, mismatches: [], firstNoticeMismatches: [],
            orderMismatches: []});
        expect(r.firstNotice).toEqual([
            {symbol: 'GCJ2024', firstNotice: '2024-03-28', lastTradeDate: '2024-04-26'},
            {symbol: 'GCZ2024', firstNotice: '2024-11-29', lastTradeDate: '2024-12-27'},
            {symbol: 'GCM2021', firstNotice: '2021-05-28', lastTradeDate: '2021-06-28'}]);
    });

    test('the 16 secondary source dates (gold GCQ6 to GCV7, from a public calendar) equal the rule', () => {
        const dates = [[2026, 8, '2026-07-31', '2026-08-27'], [2026, 10, '2026-09-30', '2026-10-28'],
            [2026, 12, '2026-11-30', '2026-12-29'], [2027, 2, '2027-01-29', '2027-02-24'],
            [2027, 4, '2027-03-31', '2027-04-28'], [2027, 6, '2027-05-28', '2027-06-28'],
            [2027, 8, '2027-07-30', '2027-08-27'], [2027, 10, '2027-09-30', '2027-10-27']];
        expect(dates).toHaveLength(8);
        for (const [y, m, notice, last] of dates) {
            expect(roll.nthLastBusinessDay(y, m - 1, 3, HOLIDAYS)).toBe(last);
            expect(roll.nthLastBusinessDay(y, m - 2, 1, HOLIDAYS)).toBe(notice);
        }
    });

    test('a wrong expiration, a wrong run anchor and a notice day after the last trading day are listed', () => {
        const bad = roll.goldRollReport({...base, rows: [row('GCJ2024', at(2024, 4, 25, 750))],
            firstNotice: () => '2024-04-30'});
        expect(bad.mismatches).toEqual([{symbol: 'GCJ2024', found: '2024-04-25', expected: '2024-04-26',
            kind: 'third-last-business'}]);
        expect(bad.firstNoticeMismatches).toEqual([{symbol: 'GCJ2024', found: '2024-04-30', expected: '2024-03-28'}]);
        expect(bad.orderMismatches).toEqual([{symbol: 'GCJ2024', firstNotice: '2024-04-30',
            lastTradeDate: '2024-04-25'}]);
    });

    test('last bar dates are counted for gold too', () => {
        const r = roll.goldRollReport({...base, lastBarDates: {GCJ2024: '2024-04-25', GCZ2024: '2024-12-27'}});
        expect(r.lastBarChecked).toBe(2);
        expect(r.lastBarMismatches).toHaveLength(1);
    });
});

describe('report text', () => {
    test('holds names, dates and counts and lists what fails', () => {
        const rows = [row('ESH2024', at(2024, 3, 22)), row('GCJ2024', at(2024, 4, 26, 750))];
        const lastBarDates = {ESH2024: '2024-03-25', GCJ2024: '2024-04-22'};
        const eq = roll.equityRollReport({rows, root: 'ES', beforeMs: FUTURES_BOUNDARY_MS, holidays: ES_HOLIDAYS,
            lastBarDates});
        const gold = roll.goldRollReport({rows, beforeMs: FUTURES_BOUNDARY_MS, holidays: HOLIDAYS, lastBarDates,
            firstNotice: firstNoticeDate});
        const text = roll.formatRollReport({equities: [eq], gold});
        expect(text).toMatch(/ESH2024: found 2024-03-22, rule 2024-03-15/);
        expect(text).toMatch(/1 after it/);
        expect(text).toMatch(/GCJ2024: last bar on 2024-04-22, expiration 2024-04-26/);
        expect(text).toMatch(/weekdays before the expiration date: 4 x1/);
        expect(text).toMatch(/GCJ2024 2024-03-28 2024-04-26/);
        const badGold = roll.goldRollReport({rows: [row('GCJ2024', at(2024, 4, 25, 750))],
            beforeMs: FUTURES_BOUNDARY_MS, holidays: HOLIDAYS, firstNotice: () => '2024-04-30'});
        const badText = roll.formatRollReport({equities: [], gold: badGold});
        expect(badText).toMatch(/GCJ2024: run 2024-04-30, rule 2024-03-28/);
        expect(badText).toMatch(/GCJ2024: first notice 2024-04-30, last trading day 2024-04-25/);
        expect(roll.formatRollReport({equities: [], gold: null})).toBe('Roll anchors (issue #499)');
        const many = Array.from({length: 22}, (_, i) => ({symbol: `ESH${i}`, found: 'a', expected: 'b'}));
        expect(roll.formatRollReport({equities: [{root: 'ES', rows: 22, clockTimes: [], mismatches: many,
            lastBarChecked: 0, lastBarMismatches: []}], gold: null})).toMatch(/\.\.\. and 2 more/);
    });
});

describe('the command', () => {
    test('prints the roll section for a synthetic dataset and nothing else about prices', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rollcheck-'));
        try {
            const header = 'symbol,instrument_id,root,expiration_ms,tick_size,point_value,unit_of_measure,currency,' +
                'raw_symbol';
            const defs = [header, `ESH2024,1,ES,${at(2024, 3, 15)},0.25,50,IPNT,USD,ESH4`,
                `GCJ2024,2,GC,${at(2024, 4, 26, 750)},0.1,100,TRYOZ,USD,GCJ4`];
            fs.writeFileSync(path.join(dir, 'definitions.csv'), `${defs.join('\n')}\n`);
            fs.writeFileSync(path.join(dir, 'manifest.json'), '{"format":"cme-futures-1","files":{}}');
            writeSyntheticOverlay(dir);
            fs.mkdirSync(path.join(dir, 'ES'));
            fs.mkdirSync(path.join(dir, 'GC'));
            const out = [];
            script.run(['--data', dir, '--roots', 'ES,GC'], (s) => out.push(s), () => new Date('2026-12-08T10:00:00Z'));
            expect(out.join('\n')).toMatch(/Roll anchors \(issue #499\)[\s\S]*ES last trading day, 1 definition rows/);
            expect(out.join('\n')).toMatch(/GC last trading day and first notice day, 1 definition rows/);
            const noGold = [];
            script.run(['--data', dir, '--roots', 'ES'], (s) => noGold.push(s));
            expect(noGold.join('\n')).not.toMatch(/GC last trading day/);
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });
});
