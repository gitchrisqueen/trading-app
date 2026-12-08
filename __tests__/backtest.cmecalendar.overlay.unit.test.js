/**
 * The private calendar overlay of src/backtest/cmecalendar.js (issue #571): loaded from the dataset directory, checked
 * against its salted digest in the records hash file (the salt of the private records store), and refused with its own
 * code when missing or changed, or when there is no store or hash file. Every overlay, store, salt and hash file here
 * is SYNTHETIC: the dates, close minutes and reasons are invented and are no real CME session close.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const calendar = require('../src/backtest/cmecalendar');
const records = require('../src/backtest/recordsstore');
const {sessionBounds} = require('../src/backtest/cmesessions');
const {SYNTHETIC_OVERLAY, SYNTHETIC_RECORDS, writeSyntheticOverlay, syntheticStore, recordOverlay} =
    require('./fixtures/calendar-overlay');
const {SALT} = require('./fixtures/records-store');

const codeOf = (fn) => {
    try {
        fn();
    } catch (error) {
        return error.code;
    }
    return null;
};

let dir;
let store;
beforeAll(() => {
    store = syntheticStore();
});
afterAll(() => fs.rmSync(store, {recursive: true, force: true}));
beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cme-overlay-'));
});
afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

const hashFile = () => path.join(dir, 'futures-records.sha256');
/** Write an overlay document into the dataset dir, record its salted digest, and return the loader options. */
function put(doc) {
    const text = typeof doc === 'string' ? doc : JSON.stringify(doc);
    fs.writeFileSync(path.join(dir, calendar.OVERLAY_FILE), text);
    return recordOverlay(store, hashFile(), Buffer.from(text));
}

const entry = (over = {}) => Object.assign({root: 'GC', date: '2019-03-13', closeMinuteCt: 600,
    reason: 'synthetic halt'}, over);
const doc = (entries) => ({format: calendar.OVERLAY_FORMAT, entries});

describe('loading the overlay', () => {
    test('the synthetic overlay loads against the test records folder the jest setup names', () => {
        expect(process.env[calendar.OVERLAY_TEST_ENV]).toBe(SYNTHETIC_RECORDS);
        writeSyntheticOverlay(dir);
        const overlay = calendar.loadCalendarOverlay(dir);
        const salt = fs.readFileSync(path.join(SYNTHETIC_RECORDS, 'records.salt'), 'utf8').slice(0, 64);
        expect(overlay.digest).toBe(records.saltedDigest(salt, fs.readFileSync(SYNTHETIC_OVERLAY)));
        expect(overlay.entries).toEqual([entry({reason: 'synthetic test entry: an intraday halt'})]);
        expect(Object.isFrozen(overlay.entries[0])).toBe(true);
    });

    test('with a store named, the digest is salted with its salt and checked against the named hash file', () => {
        const options = put(doc([entry()]));
        const overlay = calendar.loadCalendarOverlay(dir, options);
        const bytes = fs.readFileSync(path.join(dir, calendar.OVERLAY_FILE));
        expect(overlay.digest).toBe(records.saltedDigest(SALT, bytes));
        // The digest is salted: a plain sha256 of the bytes is not what is recorded
        expect(overlay.digest).not.toBe(require('crypto').createHash('sha256').update(bytes).digest('hex'));
    });

    test('a missing overlay is refused (OVERLAY_MISSING)', () => {
        expect(codeOf(() => calendar.loadCalendarOverlay(dir))).toBe('OVERLAY_MISSING');
        expect(() => calendar.loadCalendarOverlay(dir)).toThrow(calendar.CalendarOverlayError);
        const options = put(doc([]));
        fs.rmSync(path.join(dir, calendar.OVERLAY_FILE));
        expect(codeOf(() => calendar.loadCalendarOverlay(dir, options))).toBe('OVERLAY_MISSING');
    });

    test('an overlay whose salted digest differs is refused (OVERLAY_HASH), before it is parsed', () => {
        put(doc([entry()]));
        expect(codeOf(() => calendar.loadCalendarOverlay(dir))).toBe('OVERLAY_HASH');
        const options = put(doc([entry()]));
        fs.writeFileSync(path.join(dir, calendar.OVERLAY_FILE), 'not json at all');
        expect(codeOf(() => calendar.loadCalendarOverlay(dir, options))).toBe('OVERLAY_HASH');
        // The same bytes under another salt are refused too
        const other = syntheticStore();
        try {
            fs.writeFileSync(path.join(other, 'records.salt'), `${'c3'.repeat(32)}\n`);
            const again = put(doc([]));
            expect(codeOf(() => calendar.loadCalendarOverlay(dir, again))).toBeNull();
            expect(codeOf(() => calendar.loadCalendarOverlay(dir, Object.assign({}, again, {recordsDir: other}))))
                .toBe('OVERLAY_HASH');
        } finally {
            fs.rmSync(other, {recursive: true, force: true});
        }
    });

    test('no store, or a store that fails the shape check or has no salt, is refused (OVERLAY_NO_STORE)', () => {
        const options = put(doc([]));
        const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-store-'));
        const unsalted = require('./fixtures/records-store').makeStore();
        try {
            fs.chmodSync(plain, 0o700);
            for (const recordsDir of [path.join(dir, 'none'), plain, unsalted, path.join(__dirname, '..')]) {
                expect(codeOf(() => calendar.loadCalendarOverlay(dir, Object.assign({}, options, {recordsDir}))))
                    .toBe('OVERLAY_NO_STORE');
            }
            fs.writeFileSync(path.join(unsalted, 'records.salt'), 'short\n');
            expect(codeOf(() => calendar.loadCalendarOverlay(dir, Object.assign({}, options,
                {recordsDir: unsalted})))).toBe('OVERLAY_NO_STORE');
        } finally {
            fs.rmSync(plain, {recursive: true, force: true});
            fs.rmSync(unsalted, {recursive: true, force: true});
        }
    });

    test('in a Jest run, without the test folder and a named store, FUTURES_RECORDS_DIR is ignored', () => {
        put(doc([]));
        const saved = {test: process.env[calendar.OVERLAY_TEST_ENV], dir: process.env[records.RECORDS_ENV]};
        try {
            delete process.env[calendar.OVERLAY_TEST_ENV];
            process.env[records.RECORDS_ENV] = store;
            expect(codeOf(() => calendar.loadCalendarOverlay(dir))).toBe('OVERLAY_NO_STORE');
        } finally {
            process.env[calendar.OVERLAY_TEST_ENV] = saved.test;
            if (saved.dir === undefined) delete process.env[records.RECORDS_ENV];
            else process.env[records.RECORDS_ENV] = saved.dir;
        }
    });

    test('no hash file, an invalid one, or one with no overlay line is refused (OVERLAY_UNRECORDED)', () => {
        const options = put(doc([]));
        const load = () => calendar.loadCalendarOverlay(dir, options);
        fs.rmSync(hashFile());
        expect(codeOf(load)).toBe('OVERLAY_UNRECORDED');
        fs.writeFileSync(hashFile(), `${'a'.repeat(64)}  calendar-overlay.json\n`);
        expect(codeOf(load)).toBe('OVERLAY_UNRECORDED');
        fs.writeFileSync(hashFile(), records.renderHashFile({head: '1'.repeat(40),
            entries: new Map([['fsd-scores/x.json', 'a'.repeat(64)]])}));
        expect(codeOf(load)).toBe('OVERLAY_UNRECORDED');
    });

    test('the default hash file is the repository\'s eval/futures-records.sha256, never the synthetic one', () => {
        const options = put(doc([]));
        const saved = process.env[calendar.OVERLAY_TEST_ENV];
        try {
            delete process.env[calendar.OVERLAY_TEST_ENV];
            const code = codeOf(() => calendar.loadCalendarOverlay(dir, {recordsDir: options.recordsDir}));
            // The public file lists the real overlay's digest under the real salt, never this synthetic overlay's
            expect(['OVERLAY_HASH', 'OVERLAY_UNRECORDED']).toContain(code);
        } finally {
            process.env[calendar.OVERLAY_TEST_ENV] = saved;
        }
    });

    test('the message names the file and never an entry value', () => {
        const options = put(doc([entry({closeMinuteCt: 1234, reason: 'SECRET-REASON'})]));
        const bad = Object.assign({}, options, {hashFile: path.join(dir, 'other.sha256')});
        recordOverlay(store, bad.hashFile, Buffer.from('other'));
        for (const o of [bad, options]) {
            const fn = () => calendar.loadCalendarOverlay(dir, o);
            let message = '';
            try {
                fn();
            } catch (error) {
                message = error.message;
            }
            expect(message).not.toMatch(/1234|SECRET-REASON|2019-03-13/);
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
            const options = put(d);
            expect(codeOf(() => calendar.loadCalendarOverlay(dir, options))).toBe('OVERLAY_INVALID');
        }
        const options = put(doc([entry(), entry({root: 'ES', reason: 'SECRET'})]));
        expect(() => calendar.loadCalendarOverlay(dir, options)).not.toThrow();
    });
});

describe('the table with an overlay', () => {
    const load = (entries) => calendar.loadCalendarOverlay(dir, put(doc(entries)));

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
        // The refusal names the entry by its index only, never its root, date or close
        const second = load([entry(), entry({root: 'NQ', date: '2018-12-05', closeMinuteCt: 777})]);
        let message = '';
        try {
            calendar.expectedDays(2018, second);
        } catch (error) {
            expect(error.code).toBe('OVERLAY_CONFLICT');
            message = error.message;
        }
        expect(message).toMatch(/calendar-overlay\.json entry 1 /);
        expect(message).not.toMatch(/NQ|2018-12-05|777/);
    });

    test('a table function takes only an overlay loadCalendarOverlay returned', () => {
        expect(() => calendar.expectedDays(2019, {digest: 'x', entries: [entry()]})).toThrow(/loadCalendarOverlay/);
        expect(() => calendar.expectedDayTable(2019, 2019, 'GC', {entries: []})).toThrow(TypeError);
    });
});

describe('the reconciled calendar with an overlay', () => {
    const load = (entries) => calendar.loadCalendarOverlay(dir, put(doc(entries)));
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
