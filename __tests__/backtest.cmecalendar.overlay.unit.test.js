/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The private calendar overlay of src/backtest/cmecalendar.js (issue #571): loaded from the dataset directory, checked
 * against the sha256 the records hash file records, and refused with its own code when missing or changed. Every
 * overlay here is SYNTHETIC: its dates, close minutes and reasons are invented and are no real CME session close.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const calendar = require('../src/backtest/cmecalendar');
const {sessionBounds} = require('../src/backtest/cmesessions');
const {SYNTHETIC_OVERLAY, SYNTHETIC_HASH_FILE, writeSyntheticOverlay} = require('./fixtures/calendar-overlay');

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const codeOf = (fn) => {
    try {
        fn();
    } catch (error) {
        return error.code;
    }
    return null;
};

let dir;
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cme-overlay-'));
});
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

/** Write an overlay document into the dataset dir and return its sha256. */
function put(doc) {
    const text = typeof doc === 'string' ? doc : JSON.stringify(doc);
    fs.writeFileSync(path.join(dir, calendar.OVERLAY_FILE), text);
    return sha256(text);
}

const entry = (over = {}) => Object.assign({root: 'GC', date: '2019-03-13', closeMinuteCt: 600,
    reason: 'synthetic halt'}, over);
const doc = (entries) => ({format: calendar.OVERLAY_FORMAT, entries});

describe('loading the overlay', () => {
    test('the synthetic overlay loads against the test records hash file the jest setup names', () => {
        expect(process.env[calendar.RECORDS_HASH_ENV]).toBe(SYNTHETIC_HASH_FILE);
        writeSyntheticOverlay(dir);
        const overlay = calendar.loadCalendarOverlay(dir);
        expect(overlay.sha256).toBe(sha256(fs.readFileSync(SYNTHETIC_OVERLAY)));
        expect(overlay.entries).toEqual([entry({reason: 'synthetic test entry: an intraday halt'})]);
        expect(Object.isFrozen(overlay.entries[0])).toBe(true);
    });

    test('a missing overlay is refused (OVERLAY_MISSING)', () => {
        expect(codeOf(() => calendar.loadCalendarOverlay(dir))).toBe('OVERLAY_MISSING');
        expect(() => calendar.loadCalendarOverlay(dir)).toThrow(calendar.CalendarOverlayError);
    });

    test('an overlay whose sha256 differs from the recorded one is refused (OVERLAY_HASH), before it is parsed', () => {
        put(doc([entry()]));
        expect(codeOf(() => calendar.loadCalendarOverlay(dir))).toBe('OVERLAY_HASH');
        put('not json at all');
        expect(codeOf(() => calendar.loadCalendarOverlay(dir))).toBe('OVERLAY_HASH');
    });

    test('the message names the file and never an entry value', () => {
        const sha = put(doc([entry({closeMinuteCt: 1234, reason: 'SECRET-REASON'})]));
        for (const fn of [() => calendar.loadCalendarOverlay(dir, {expectedSha256: 'f'.repeat(64)}),
            () => calendar.loadCalendarOverlay(dir, {expectedSha256: sha})]) {
            let message = '';
            try {
                fn();
            } catch (error) {
                message = error.message;
            }
            expect(message).not.toMatch(/1234|SECRET-REASON|2019-03-13/);
        }
    });

    test('the recorded sha256 must exist once in the records hash file (OVERLAY_UNRECORDED)', () => {
        const file = path.join(dir, 'records.sha256');
        expect(codeOf(() => calendar.recordedOverlaySha256(file))).toBe('OVERLAY_UNRECORDED');
        fs.writeFileSync(file, `${'a'.repeat(64)}  futures-score.json\n`);
        expect(codeOf(() => calendar.recordedOverlaySha256(file))).toBe('OVERLAY_UNRECORDED');
        fs.writeFileSync(file, `${'a'.repeat(64)}  calendar-overlay.json\n${'b'.repeat(64)}  calendar-overlay.json\n`);
        expect(codeOf(() => calendar.recordedOverlaySha256(file))).toBe('OVERLAY_UNRECORDED');
        fs.writeFileSync(file, `# hashes\n${'c'.repeat(64)}  futures-score.json\n` +
            `${'d'.repeat(64)} *calendar-overlay.json\n`);
        expect(calendar.recordedOverlaySha256(file)).toBe('d'.repeat(64));
        expect(codeOf(() => calendar.loadCalendarOverlay(dir, {expectedSha256: 'xyz'}))).toBe('OVERLAY_UNRECORDED');
    });

    test('the default records hash file is the environment variable, else eval/futures-records.sha256', () => {
        const saved = process.env[calendar.RECORDS_HASH_ENV];
        try {
            delete process.env[calendar.RECORDS_HASH_ENV];
            const sha = put(doc([]));
            // The public records hash file holds the real overlay's sha256, never this synthetic one
            const code = codeOf(() => calendar.loadCalendarOverlay(dir));
            expect(['OVERLAY_HASH', 'OVERLAY_UNRECORDED']).toContain(code);
            expect(sha).not.toBe(calendar.recordedOverlaySha256(SYNTHETIC_HASH_FILE));
        } finally {
            process.env[calendar.RECORDS_HASH_ENV] = saved;
        }
    });

    test('an overlay that is not the documented schema is refused (OVERLAY_INVALID)', () => {
        const bad = [
            'not json', JSON.stringify({entries: []}), JSON.stringify({format: calendar.OVERLAY_FORMAT}),
            doc([entry({root: 'ZB'})]), doc([entry({date: '2019-02-30'})]), doc([entry({date: '13-03-2019'})]),
            doc([entry({date: '2019-03-16'})]), doc([entry({closeMinuteCt: 960})]), doc([entry({closeMinuteCt: 0})]),
            doc([entry({closeMinuteCt: 600.5})]), doc([entry({reason: ' '})]), doc([entry({reason: 7})]),
            doc([Object.assign(entry(), {extra: 1})]), doc([{root: 'GC', date: '2019-03-13', closeMinuteCt: 600}]),
            doc([null]), doc([entry(), entry({closeMinuteCt: 610})]),
        ];
        for (const d of bad) {
            const sha = put(d);
            expect(codeOf(() => calendar.loadCalendarOverlay(dir, {expectedSha256: sha}))).toBe('OVERLAY_INVALID');
        }
        const sha = put(doc([entry(), entry({root: 'ES', reason: 'SECRET'})]));
        expect(() => calendar.loadCalendarOverlay(dir, {expectedSha256: sha})).not.toThrow();
    });
});

describe('the table with an overlay', () => {
    const load = (entries) => calendar.loadCalendarOverlay(dir, {expectedSha256: put(doc(entries))});

    test('an entry on a date with no rule adds an unverified early close for its root only', () => {
        const overlay = load([entry()]);
        const day = calendar.expectedDays(2019, overlay).find((e) => e.date === '2019-03-13');
        expect(day).toMatchObject({kind: 'early', roots: ['GC'], verified: false, closes: {GC: 600}});
        expect(day.closeSources.GC).toMatch(/overlay/);
        expect(calendar.expectedDays(2019).map((e) => e.date)).not.toContain('2019-03-13');
        expect(calendar.expectedDayTable(2019, 2019, 'ES', overlay).map((e) => e.date)).not.toContain('2019-03-13');
        expect(calendar.expectedDayTable(2019, 2019, 'GC', overlay).map((e) => e.date)).toContain('2019-03-13');
        expect(calendar.expectedDays(2020, overlay).map((e) => e.date)).not.toContain('2019-03-13');
    });

    test('an entry adds its root to a rule day that leaves the root out, and two roots of one date share it', () => {
        const overlay = load([entry({date: '2024-07-03', closeMinuteCt: 700}),
            entry({root: 'ES', date: '2019-03-13'})]);
        const july3 = calendar.expectedDays(2024, overlay).find((e) => e.date === '2024-07-03');
        expect(july3.roots).toEqual(['ES', 'NQ', 'GC']);
        expect(july3.closes.GC).toBe(700);
        expect(july3.verified).toBe(true);
        const both = load([entry(), entry({root: 'ES'})]);
        expect(calendar.expectedDays(2019, both).find((e) => e.date === '2019-03-13').roots).toEqual(['ES', 'GC']);
    });

    test('an entry may not replace a close a CME notice gives, nor open a root a holiday closes', () => {
        const mourning = load([entry({root: 'ES', date: '2018-12-05', closeMinuteCt: 700})]);
        expect(codeOf(() => calendar.expectedDays(2018, mourning))).toBe('OVERLAY_CONFLICT');
        const christmas = load([entry({date: '2024-12-25'})]);
        expect(codeOf(() => calendar.expectedDays(2024, christmas))).toBe('OVERLAY_CONFLICT');
    });

    test('a table function takes only an overlay loadCalendarOverlay returned', () => {
        expect(() => calendar.expectedDays(2019, {sha256: 'x', entries: [entry()]})).toThrow(/loadCalendarOverlay/);
        expect(() => calendar.expectedDayTable(2019, 2019, 'GC', {entries: []})).toThrow(TypeError);
    });
});

describe('the reconciled calendar with an overlay', () => {
    const load = (entries) => calendar.loadCalendarOverlay(dir, {expectedSha256: put(doc(entries))});
    const day = (date, closeMinuteCt = 960) => {
        const b = sessionBounds(date, closeMinuteCt);
        return {tradeDate: date, firstMs: b.openMs, lastEndMs: b.closeMs, minutes: 1000};
    };
    const week = (closeOn13 = 600) => [day('2019-03-11'), day('2019-03-12'), day('2019-03-13', closeOn13),
        day('2019-03-14'), day('2019-03-15')];

    test('a short session the overlay lists reconciles and takes the overlay close', () => {
        writeSyntheticOverlay(dir);
        const cal = calendar.reconciledCalendar(week(), 'GC', {overlay: calendar.loadCalendarOverlay(dir)});
        expect(cal.closeMinuteCt('2019-03-13')).toBe(600);
        expect(cal.closeMinuteCt('2019-03-14')).toBe(960);
        expect(cal.entry('2019-03-13')).toMatchObject({verified: false});
    });

    test('without the overlay the same short session is refused, as an unlisted short session', () => {
        expect(() => calendar.reconciledCalendar(week(), 'GC')).toThrow(/short session not in the table: 2019-03-13/);
    });

    test('a sourced constant applies with no overlay entry, and with an overlay that does not name its date', () => {
        const thanksgiving = [day('2023-11-21'), day('2023-11-22'), day('2023-11-24', 12 * 60 + 15), day('2023-11-27')];
        writeSyntheticOverlay(dir);
        for (const overlay of [null, calendar.loadCalendarOverlay(dir)]) {
            const cal = calendar.reconciledCalendar(thanksgiving, 'ES', {overlay});
            expect(cal.closeMinuteCt('2023-11-23')).toBe(12 * 60);
            expect(cal.closeMinuteCt('2023-11-24')).toBe(12 * 60 + 15);
            expect(cal.entry('2023-11-24').closeSources.ES).toMatch(/^https:\/\/www\.cmegroup\.com\/.*2023\.pdf$/);
        }
    });

    test('an overlay entry replaces a rule close on a date no listed CME schedule covers', () => {
        const overlay = load([entry({date: '2019-11-29', closeMinuteCt: 700})]);
        const fri = calendar.expectedDays(2019, overlay).find((e) => e.date === '2019-11-29');
        expect(fri.closes).toEqual({ES: 12 * 60 + 15, NQ: 12 * 60 + 15, GC: 700});
        expect(fri.closeSources.GC).toMatch(/overlay/);
        expect(fri.closeSources.ES).toMatch(/^rule/);
        const listed = load([entry({date: '2023-11-24', closeMinuteCt: 700})]);
        expect(codeOf(() => calendar.expectedDays(2023, listed))).toBe('OVERLAY_CONFLICT');
    });
});
