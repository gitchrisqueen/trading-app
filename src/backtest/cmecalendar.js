/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * CME trading days, holidays and early closes (issue #424, #435, docs/cme-sessions.md).
 *
 * The trading days come from the DATA: a trade date exists when the contract has bars. A small table of expected
 * US exchange holidays and early closes is the CHECK on that, not the source. The dates are rule-derived, then
 * checked against the 1-minute bars of ES, NQ and GC for trade dates 2018-12-03 to 2025-11-28 (issue #435,
 * `scripts/data/check-cme-calendar.js`; method in docs/research/cme-calendar-check.md, results kept privately under
 * the Databento licence). `verified` is true for an entry in that window that the check confirmed: no bars (closed),
 * an abbreviated session (`open`), or a short session (an early close). CME's calendar page
 * (https://www.cmegroup.com/trading-hours.html) answered HTTP 403 and timed out on 2026-12-08, so entries outside the
 * window stay `verified: false`. Each entry also carries `closes`, the session close of each root it applies to, as a
 * CT minute of the day (issue #456). Every close in this file is the rule of CLOSE_RULES, the pattern the CME holiday
 * schedules and Special Executive Reports listed in CME_SCHEDULES state (issue #571). On a date a listed document
 * covers, `closeSources` is that document's URL; on any other date (a 2018 to 2023 holiday whose schedule was not read,
 * and every unlisted date from 2024) it is the rule label (RULE_SOURCE). A close neither a listed document nor the rule
 * gives lives in a private calendar overlay kept with the dataset, outside the repo, and checked against its salted
 * digest in the records hash file (`loadCalendarOverlay`, docs/cme-sessions.md). A trade date with no entry runs to the
 * regular 16:00 CT close. `reconciledCalendar` is what setup detection takes: the table checked against the data's own
 * trade dates.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {tradeDate, isoDate, parseTradeDate, sessionBounds, CLOSE_MINUTE_CT} = require('./cmesessions');
const records = require('./recordsstore');

const DAY_MS = 86400000;
const MINUTE_MS = 60000;
const CALENDAR_SOURCE = 'https://www.cmegroup.com/trading-hours.html';
const ALL_ROOTS = Object.freeze(['ES', 'NQ', 'GC']);
const EQUITY_ROOTS = Object.freeze(['ES', 'NQ']);
const CHECKED_FROM = '2018-12-03';
const CHECKED_TO = '2025-11-28';
const SOURCE_NOTE = 'rule-derived from the US exchange holiday pattern; outside the checked window, not read ' +
    'from CME (to verify)';
const CHECKED_NOTE = 'rule-derived and matches the research-window data (docs/research/cme-calendar-check.md)';
// Good Friday is a closed day, except the dates the US jobs report fell on it, which the table lists as abbreviated
// equity sessions (issue #435 check; CME's 2021 and 2023 Good Friday schedules state the 08:15 CT close, below).
const GOOD_FRIDAY_JOBS_REPORT = Object.freeze(['2021-04-02', '2023-04-07']);
// The two CME notices below were read in full on 2026-12-08 through their Internet Archive copies, after cmegroup.com
// answered HTTP 403 to a direct fetch (as for CME_SCHEDULES below).
const NOTICE_SER_8289 = 'https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html';
const NOTICE_SER_9499R = 'https://www.cmegroup.com/content/dam/cmegroup/notices/ser/2025/01/ser-9499r.pdf';

// The private calendar overlay (issue #571, docs/cme-sessions.md "Private calendar overlay"): the closes no CME notice
// gives, kept with the dataset (outside the repo). The same file is a record of the private records store
// (recordsstore.js), so its salted digest is a line of the public records hash file; the copy with the dataset is
// checked against that line.
const OVERLAY_FILE = 'calendar-overlay.json';
const OVERLAY_FORMAT = 'cme-calendar-overlay/1';
const REPO_ROOT = path.join(__dirname, '..', '..');
// Test only (a Jest run): a folder with a synthetic `records.salt` and `futures-records.sha256`; ignored elsewhere
const OVERLAY_TEST_ENV = 'FUTURES_OVERLAY_TEST_RECORDS';
const OVERLAY_NAME = 'Close from the private overlay (no CME notice)';
const OVERLAY_SOURCE = 'private calendar overlay (salted sha256 checked)';
const OVERLAY_NOTE = 'a close no CME notice gives, from the private overlay stored with the dataset (to verify)';
// A close on a date no listed CME document covers: the rule (CLOSE_RULES), stated by the listed ones in other years
const RULE_SOURCE = 'rule (CLOSE_RULES); no CME schedule of this date read';
const LOADED_OVERLAYS = new WeakSet();

/** A refusal of the calendar overlay, or of a calendar that needs it; `code` says which. */
class CalendarOverlayError extends Error {
    constructor(message, code) {
        super(message);
        this.name = 'CalendarOverlayError';
        this.code = code;
    }
}

const overlayFail = (code, message) => {
    throw new CalendarOverlayError(message, code);
};
const inTestRun = () => process.env.NODE_ENV === 'test' && process.env.JEST_WORKER_ID !== undefined;

/**
 * The store's salt and the public hash file the overlay is checked against. The store is `recordsDir`, else (outside
 * a Jest run) the one FUTURES_RECORDS_DIR names; it must pass the records store's shape check (recordsstore.js
 * checkShape) and hold a valid `records.salt`. The hash file is `hashFile`, else this repository's
 * `eval/futures-records.sha256`. Test seam, inside a Jest run only: the folder FUTURES_OVERLAY_TEST_RECORDS names
 * (a synthetic `records.salt` and `futures-records.sha256`) gives the salt when no `recordsDir` is named, and the
 * default hash file. Refuses OVERLAY_NO_STORE (no store, or one that fails the shape check or has no valid salt).
 * @returns {{salt: string, hashFile: string}}
 */
function overlayRecords({recordsDir, hashFile} = {}) {
    const testDir = inTestRun() ? process.env[OVERLAY_TEST_ENV] : undefined;
    const file = hashFile || (testDir ? path.join(testDir, path.basename(records.HASH_FILE)) :
        path.join(REPO_ROOT, records.HASH_FILE));
    if (testDir && !recordsDir) return {salt: readSalt(testDir), hashFile: file};
    let root;
    try {
        const dir = records.resolveRecordsDir(recordsDir, inTestRun() ? {} : process.env);
        root = records.checkShape(dir, {repoRoot: REPO_ROOT}).root;
    } catch (error) {
        if (!(error instanceof records.RecordsStoreError)) throw error;
        overlayFail('OVERLAY_NO_STORE', `The calendar overlay is checked against the private records store, and ` +
            `it is not usable (${error.code}): name it with --records-dir or ${records.RECORDS_ENV} ` +
            '(docs/futures-holdout.md, "Where the T28 records live")');
    }
    return {salt: readSalt(root), hashFile: file};
}

/** The salt of a store folder (recordsstore.parseSalt), or OVERLAY_NO_STORE. */
function readSalt(dir) {
    try {
        return records.parseSalt(fs.readFileSync(path.join(dir, records.SALT_FILE), 'utf8'));
    } catch (error) {
        return overlayFail('OVERLAY_NO_STORE', `The records store has no valid ${records.SALT_FILE}, so the ` +
            'calendar overlay cannot be checked');
    }
}

/**
 * The overlay's salted digest as the public records hash file lists it (the line for `calendar-overlay.json`, a
 * record of the store; parsed with recordsstore.parseHashFile). Refuses OVERLAY_UNRECORDED when the file is missing,
 * is not a records hash file, or has no line for the overlay.
 */
function recordedOverlayDigest(hashFile) {
    let text;
    try {
        text = fs.readFileSync(hashFile, 'utf8');
    } catch (error) {
        overlayFail('OVERLAY_UNRECORDED', `Cannot read the records hash file (${error.code || error.message}): the ` +
            'calendar overlay\'s digest is not recorded');
    }
    let entries;
    try {
        entries = records.parseHashFile(text).entries;
    } catch (error) {
        if (!(error instanceof records.RecordsStoreError)) throw error;
        overlayFail('OVERLAY_UNRECORDED', `The records hash file is not valid (${error.code})`);
    }
    if (!entries.has(OVERLAY_FILE)) {
        overlayFail('OVERLAY_UNRECORDED', `The records hash file lists no ${OVERLAY_FILE}: commit the overlay ` +
            'into the records store and publish the hashes (npm run eval:futures-records -- --write)');
    }
    return entries.get(OVERLAY_FILE);
}

/** The overlay's entries, checked; a bad entry is named by its index only, never by its content. */
function parseOverlay(buf) {
    let doc;
    try {
        doc = JSON.parse(buf.toString('utf8'));
    } catch (error) {
        throw new CalendarOverlayError(`${OVERLAY_FILE} is not valid JSON`, 'OVERLAY_INVALID');
    }
    if (!doc || doc.format !== OVERLAY_FORMAT || !Array.isArray(doc.entries)) {
        throw new CalendarOverlayError(`${OVERLAY_FILE} is not a ${OVERLAY_FORMAT} file with an entries list`,
            'OVERLAY_INVALID');
    }
    const seen = new Set();
    return Object.freeze(doc.entries.map((e, i) => {
        const bad = (what) => new CalendarOverlayError(`${OVERLAY_FILE} entry ${i}: ${what}`, 'OVERLAY_INVALID');
        if (!e || typeof e !== 'object' || Object.keys(e).sort().join() !== 'closeMinuteCt,date,reason,root') {
            throw bad('needs exactly root, date, closeMinuteCt and reason');
        }
        if (!ALL_ROOTS.includes(e.root)) throw bad('unknown root');
        const dateMs = typeof e.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e.date) ?
            Date.parse(`${e.date}T00:00:00Z`) : NaN;
        if (!Number.isFinite(dateMs) || isoDate(dateMs) !== e.date) throw bad('date is not a real YYYY-MM-DD');
        const dow = new Date(dateMs).getUTCDay();
        if (dow === 0 || dow === 6) throw bad('date is a weekend');
        if (!Number.isInteger(e.closeMinuteCt) || e.closeMinuteCt <= 0 || e.closeMinuteCt >= CLOSE_MINUTE_CT) {
            throw bad(`closeMinuteCt must be a whole CT minute from 1 to ${CLOSE_MINUTE_CT - 1}`);
        }
        if (typeof e.reason !== 'string' || e.reason.trim() === '') throw bad('reason must be a non-empty string');
        const key = `${e.root} ${e.date}`;
        if (seen.has(key)) throw bad('a second entry for the same root and date');
        seen.add(key);
        return Object.freeze({root: e.root, date: e.date, closeMinuteCt: e.closeMinuteCt, reason: e.reason});
    }));
}

/**
 * Load the dataset's private calendar overlay (`<dataset>/calendar-overlay.json`) and check it: its salted digest
 * (recordsstore.saltedDigest, with the store's salt) must equal the line for `calendar-overlay.json` in the public
 * records hash file. The digest is checked before the file is parsed. Refusals, each with its code: OVERLAY_NO_STORE
 * (no usable store or salt), OVERLAY_UNRECORDED (no hash file, or no line for the overlay), OVERLAY_MISSING (no file
 * with the dataset), OVERLAY_HASH (its digest differs), OVERLAY_INVALID (not the documented schema). Only a result of
 * this function is taken as an overlay by the table functions.
 * @param {string} dataset the dataset directory
 * @param {{recordsDir?: string, hashFile?: string}} [options] see `overlayRecords`
 * @returns {{digest: string, entries: Array<{root: string, date: string, closeMinuteCt: number, reason: string}>}}
 */
function loadCalendarOverlay(dataset, options = {}) {
    const {salt, hashFile} = overlayRecords(options);
    const expected = recordedOverlayDigest(hashFile);
    let buf;
    try {
        buf = fs.readFileSync(path.join(dataset, OVERLAY_FILE));
    } catch (error) {
        overlayFail('OVERLAY_MISSING', `The dataset has no readable ${OVERLAY_FILE} (${error.code || error.message})`);
    }
    if (records.saltedDigest(salt, buf) !== expected) {
        overlayFail('OVERLAY_HASH', `The salted sha256 of ${OVERLAY_FILE} differs from the one the records hash file ` +
            'lists');
    }
    const overlay = Object.freeze({digest: expected, entries: parseOverlay(buf)});
    LOADED_OVERLAYS.add(overlay);
    return overlay;
}

/** Refuse an overlay `loadCalendarOverlay` did not return; null and undefined mean none. */
function checkedOverlay(overlay) {
    if (overlay === null || overlay === undefined) return null;
    if (!LOADED_OVERLAYS.has(overlay)) throw new TypeError('overlay must be a loadCalendarOverlay result');
    return overlay;
}

/** Day of month of the n-th weekday `dow` (0 = Sunday) of a month, 0-based month. `n` of -1 is the last one. */
function nthWeekday(year, month, dow, n) {
    if (n > 0) {
        const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
        return 1 + ((dow - first + 7) % 7) + 7 * (n - 1);
    }
    const lastDay = new Date(Date.UTC(year, month + 1, 0));
    return lastDay.getUTCDate() - ((lastDay.getUTCDay() - dow + 7) % 7);
}

/** Easter Sunday (anonymous Gregorian algorithm) as [month0, day]. */
function easter(year) {
    const a = year % 19;
    const b = Math.floor(year / 100);
    const c = year % 100;
    const d = Math.floor(b / 4);
    const e = b % 4;
    const g = Math.floor((8 * b + 13) / 25);
    const h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4);
    const k = c % 4;
    const l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31);
    return [month - 1, ((h + l - 7 * m + 114) % 31) + 1];
}

/** A fixed-date holiday that falls on a weekend is observed on the nearest weekday (Saturday: Friday). */
function observed(year, month, day) {
    const ms = Date.UTC(year, month, day);
    const dow = new Date(ms).getUTCDay();
    if (dow === 6) return isoDate(ms - DAY_MS);
    return isoDate(dow === 0 ? ms + DAY_MS : ms);
}

/** New Year's Day: a Sunday 1 January is observed on Monday 2 January; a Saturday one gets no weekday. */
function newYear(year) {
    const ms = Date.UTC(year, 0, 1);
    return isoDate(new Date(ms).getUTCDay() === 0 ? ms + DAY_MS : ms);
}

/** 3 July as a short day when 4 July is a Tuesday to Friday (to verify), else null. */
function julyThirdEarly(year) {
    const dow = new Date(Date.UTC(year, 6, 4)).getUTCDay();
    return dow >= 2 && dow <= 5 ? isoDate(Date.UTC(year, 6, 3)) : null;
}

/** A CT minute of the day from hours and minutes. */
const ct = (h, m = 0) => h * 60 + m;

/**
 * The session closes of the expected days, as CT minutes, per rule. Each rule is one the CME Globex holiday schedules
 * and Special Executive Reports listed in CME_SCHEDULES below state, for the dates each covers. Equity
 * index is ES and NQ, metals is GC.
 *   - Holiday halt (Martin Luther King Jr., Presidents, Memorial, Juneteenth, Independence, Labor, Thanksgiving Day):
 *     equity 12:00 (2018 to 2023 schedules); metals 12:00 to 2021 (2018 to 2021 schedules), 13:30 from 2022 (2022 and
 *     2023 schedules).
 *   - Day after Thanksgiving: equity 12:15, metals 12:45 (2018, 2020, 2021, 2022, 2023 schedules).
 *   - Christmas Eve: equity 12:15, metals 12:45 (2018, 2019, 2020 schedules).
 *   - 3 July: equity 12:15; metals run the full session, so GC has no entry (2019 and 2023 schedules).
 *   - Good Friday on a US jobs-report day: equity 08:15 (2021 and 2023 schedules); metals closed.
 *   - National days of mourning: equity 08:30 (SER-8289 and SER-9499R).
 * A close on a date no listed document covers (a 2018 to 2023 holiday whose schedule was not read, and every unlisted
 * date from 2024) applies the same rule, labelled RULE_SOURCE in `closeSources`, and the private overlay may replace
 * it. A close neither a listed document nor the rule gives is not here (issue #571).
 */
const CLOSE_RULES = Object.freeze({
    holiday: {equity: ct(12), metals: (date) => (date < '2022-01-01' ? ct(12) : ct(13, 30))},
    'Day after Thanksgiving': {equity: ct(12, 15), metals: ct(12, 45)},
    'Christmas Eve': {equity: ct(12, 15), metals: ct(12, 45)},
    'Day before Independence Day': {equity: ct(12, 15)},
    'Good Friday': {equity: ct(8, 15)},
    'National Day of Mourning': {equity: ct(8, 30)},
});

// CME Globex holiday schedules (Excel files to 2022, PDFs in 2023) and Special Executive Reports, each with the dates
// whose closes it states. cmegroup.com answered HTTP 403 from the machine that read them, so each was read on
// 2026-12-08 from its Internet Archive copy (web.archive.org/web/<time>/<url>). The date is the one the document
// prints (its "Updated" date, or a notice's date); null when it prints none.
const HOLIDAY_FILES = 'https://www.cmegroup.com/tools-information/holiday-calendar/files/';
const TRADING_HOURS_FILES = 'https://www.cmegroup.com/trading-hours/files/';
const CME_SCHEDULES = Object.freeze([
    [`${HOLIDAY_FILES}2018-thanksgiving-holiday-schedule.xls`, null, ['2018-11-22', '2018-11-23']],
    [NOTICE_SER_8289, '2018-12-03', ['2018-12-05']],
    [`${HOLIDAY_FILES}2018-christmas-holiday-schedule.xls`, null, ['2018-12-24']],
    [`${HOLIDAY_FILES}2019/2019-4th-of-july-holiday-schedule-compact.xls`, null, ['2019-07-03', '2019-07-04']],
    [`${HOLIDAY_FILES}2019-christmas-holiday-schedule.xls`, '2019-12-13', ['2019-12-24']],
    [`${HOLIDAY_FILES}2020-mlk-day-schedule.xls`, '2020-04-06', ['2020-01-20']],
    [`${HOLIDAY_FILES}2020-independence-day-schedule.xls`, '2020-06-26', ['2020-07-03']],
    [`${HOLIDAY_FILES}2020-thanksgiving-schedule.xls`, '2020-10-13', ['2020-11-26', '2020-11-27']],
    [`${HOLIDAY_FILES}2020-christmas-holiday-schedule.xls`, '2020-11-10', ['2020-12-24']],
    [`${HOLIDAY_FILES}2021-mlk-day-holiday-schedule.xls`, '2020-12-23', ['2021-01-18']],
    [`${HOLIDAY_FILES}2021-presidents-day-holiday-schedule.xls`, '2021-02-11', ['2021-02-15']],
    [`${HOLIDAY_FILES}2021-good-friday-holiday-schedule.xls`, '2021-03-31', ['2021-04-02']],
    [`${HOLIDAY_FILES}2021-thanksgiving-holiday-schedule.xls`, '2021-11-23', ['2021-11-25', '2021-11-26']],
    [`${HOLIDAY_FILES}2022-mlk-day-holiday-schedule.xls`, '2021-12-14', ['2022-01-17']],
    [`${HOLIDAY_FILES}2022-presidents-day-holiday-schedule.xls`, '2022-01-24', ['2022-02-21']],
    [`${HOLIDAY_FILES}2022-juneteenth-holiday-schedule.xls`, '2022-05-18', ['2022-06-20']],
    [`${HOLIDAY_FILES}2022-thanksgiving-holiday-schedule.xls`, '2022-06-29', ['2022-11-24', '2022-11-25']],
    ['https://www.cmegroup.com/files/good-friday.pdf', null, ['2023-04-07']],
    [`${TRADING_HOURS_FILES}memorial-day-2023.pdf`, null, ['2023-05-29']],
    [`${TRADING_HOURS_FILES}juneteenth-2023.pdf`, null, ['2023-06-19']],
    [`${TRADING_HOURS_FILES}4th-of-july-2023.pdf`, null, ['2023-07-03', '2023-07-04']],
    [`${TRADING_HOURS_FILES}labor-day-2023.pdf`, null, ['2023-09-04']],
    [`${TRADING_HOURS_FILES}thanksgiving-day-2023.pdf`, null, ['2023-11-23', '2023-11-24']],
    [NOTICE_SER_9499R, '2025-01-07', ['2025-01-09']],
].map(([url, printed, dates]) => Object.freeze({url, printed, dates: Object.freeze(dates)})));
const SCHEDULE_OF_DATE = new Map(CME_SCHEDULES.flatMap((s) => s.dates.map((d) => [d, s.url])));

/** The rule of an expected day's name (CLOSE_RULES key). */
function ruleOf(name) {
    if (name.startsWith('National Day of Mourning')) return CLOSE_RULES['National Day of Mourning'];
    return CLOSE_RULES[name] || CLOSE_RULES.holiday;
}

/**
 * The close of a root on an expected day: `{minute, source, confirmed}`. `source` is the URL of the listed CME document
 * that states it for that date (`confirmed` true), or null for a date no listed document covers.
 */
function sourcedClose(name, date, root) {
    const rule = ruleOf(name);
    const value = rule[root === 'GC' ? 'metals' : 'equity'];
    const minute = typeof value === 'function' ? value(date) : value;
    const url = SCHEDULE_OF_DATE.get(date);
    return url ? {minute, source: url, confirmed: true} : {minute, source: null, confirmed: false};
}

/** Roots that trade an abbreviated session on a holiday (confirmed by the issue #435 check); the others are closed. */
function openRoots(name, date) {
    if (name === 'New Year\'s Day' || name === 'Christmas Day') return [];
    if (name === 'Good Friday') return GOOD_FRIDAY_JOBS_REPORT.includes(date) ? EQUITY_ROOTS : [];
    return ALL_ROOTS;
}

/**
 * Days not on a rule: two national days of mourning, each with its CME notice. Entries are
 * `[name, 'early', date, roots, notice URL]`. A short session no CME notice explains is not here: it is an entry of
 * the private overlay (issue #571).
 */
function adHocDays(year) {
    return [
        ['National Day of Mourning (George H. W. Bush)', 'early', '2018-12-05', EQUITY_ROOTS, NOTICE_SER_8289],
        ['National Day of Mourning (Jimmy Carter)', 'early', '2025-01-09', EQUITY_ROOTS, NOTICE_SER_9499R],
    ].filter((e) => e[2].startsWith(`${year}-`));
}

/**
 * The expected holidays and early closes of one year, ascending by date. `kind` is 'holiday' (no regular session:
 * closed, or an abbreviated session for the roots in `open`) or 'early' (a short session that ends before 16:00 CT,
 * for the roots in `roots`). `verified` is explained in the file header. `closes` holds the close of each root the
 * entry applies to, as a CT minute, and `closeSources` where it comes from: the URL of the CME document that states it
 * for that date, the rule (`RULE_SOURCE`) in a year whose schedule is not listed, or the private overlay. `overlay` is
 * a `loadCalendarOverlay` result, or none.
 */
function expectedDays(year, overlay = null) {
    const [em, ed] = easter(year);
    const thanksgiving = nthWeekday(year, 10, 4, 4);
    const list = [
        ['New Year\'s Day', 'holiday', newYear(year)],
        ['Martin Luther King Jr. Day', 'holiday', isoDate(Date.UTC(year, 0, nthWeekday(year, 0, 1, 3)))],
        ['Presidents Day', 'holiday', isoDate(Date.UTC(year, 1, nthWeekday(year, 1, 1, 3)))],
        ['Good Friday', 'holiday', isoDate(Date.UTC(year, em, ed - 2))],
        ['Memorial Day', 'holiday', isoDate(Date.UTC(year, 4, nthWeekday(year, 4, 1, -1)))],
        ...(year >= 2022 ? [['Juneteenth', 'holiday', observed(year, 5, 19)]] : []),
        ...(julyThirdEarly(year) ? [['Day before Independence Day', 'early', julyThirdEarly(year), EQUITY_ROOTS]] :
            []),
        ['Independence Day', 'holiday', observed(year, 6, 4)],
        ['Labor Day', 'holiday', isoDate(Date.UTC(year, 8, nthWeekday(year, 8, 1, 1)))],
        ['Thanksgiving Day', 'holiday', isoDate(Date.UTC(year, 10, thanksgiving))],
        ['Day after Thanksgiving', 'early', isoDate(Date.UTC(year, 10, thanksgiving + 1))],
        ...(observed(year, 11, 25) === isoDate(Date.UTC(year, 11, 24)) ? [] :
            [['Christmas Eve', 'early', isoDate(Date.UTC(year, 11, 24))]]),
        ['Christmas Day', 'holiday', observed(year, 11, 25)],
        ...adHocDays(year),
    ];
    const days = list.filter(([, , date]) => {
        const dow = new Date(parseTradeDate(date)).getUTCDay();
        return dow !== 0 && dow !== 6;
    }).map(([name, kind, date, roots = ALL_ROOTS, notice = null]) => {
        const inWindow = date >= CHECKED_FROM && date <= CHECKED_TO;
        const out = {date, name, kind, roots, verified: inWindow, source: notice || CALENDAR_SOURCE,
            note: inWindow ? CHECKED_NOTE : SOURCE_NOTE};
        if (kind === 'holiday') out.open = openRoots(name, date);
        const sourced = (kind === 'holiday' ? out.open : roots).map((r) => [r, sourcedClose(name, date, r)]);
        out.closes = Object.fromEntries(sourced.map(([r, c]) => [r, c.minute]));
        out.closeSources = Object.fromEntries(sourced.map(([r, c]) => [r, c.confirmed ? c.source : RULE_SOURCE]));
        return out;
    });
    (checkedOverlay(overlay) || {entries: []}).entries.forEach((e, i) => {
        if (e.date.startsWith(`${year}-`)) applyOverlayEntry(days, e, i);
    });
    return days.map((d) => Object.freeze(Object.assign(d, {roots: Object.freeze(d.roots.slice()),
        closes: Object.freeze(d.closes), closeSources: Object.freeze(d.closeSources)})))
        .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Put one overlay entry into the year's days: the close of its root on its date. A date with no rule entry gets an
 * 'early' entry of its own (`verified: false`). A root a rule entry leaves out (3 July for GC) is added to it. It
 * replaces a rule close only on a date no listed CME document covers. Refused (OVERLAY_CONFLICT): an entry for a root
 * a holiday closes, or for a close a listed CME document states for that date. The message names the entry by its
 * index `i` only, never its root, date or close.
 */
function applyOverlayEntry(days, e, i) {
    let day = days.find((d) => d.date === e.date);
    if (!day) {
        day = {date: e.date, name: OVERLAY_NAME, kind: 'early', roots: [], verified: false, source: OVERLAY_SOURCE,
            note: OVERLAY_NOTE, closes: {}, closeSources: {}};
        days.push(day);
    }
    const conflict = (what) => new CalendarOverlayError(`${OVERLAY_FILE} entry ${i} ${what}`, 'OVERLAY_CONFLICT');
    if (day.kind === 'holiday' && !day.open.includes(e.root)) throw conflict('falls on a day the root is closed');
    if (day.closeSources[e.root] !== undefined && day.closeSources[e.root] !== RULE_SOURCE) {
        throw conflict('replaces a close a CME document states for that date');
    }
    if (day.kind === 'early' && !day.roots.includes(e.root)) {
        day.roots = ALL_ROOTS.filter((r) => r === e.root || day.roots.includes(r));
    }
    day.closes[e.root] = e.closeMinuteCt;
    day.closeSources[e.root] = OVERLAY_SOURCE;
}

/**
 * The expected-days table for the years `fromYear` to `toYear`, inclusive. With a `root` (ES, NQ or GC) it keeps only
 * the entries that apply to that root: 3 July is a short day for ES and NQ, not for gold, so it drops out for GC.
 * `overlay` is a `loadCalendarOverlay` result (or none): its closes fill the ones no CME notice gives.
 */
function expectedDayTable(fromYear, toYear, root, overlay = null) {
    const out = [];
    for (let y = fromYear; y <= toYear; y++) out.push(...expectedDays(y, overlay));
    return root === undefined ? out : out.filter((e) => e.roots.includes(root));
}

/**
 * What the 1-minute bars say about each trade date: first and last bar, and how many minutes. Bars outside a
 * session (tradeDate null) are skipped. Trade dates are the keys of the result, ascending.
 * @returns {Array<{tradeDate, firstMs, lastEndMs, minutes}>}
 */
function observedSessions(bars) {
    const days = new Map();
    for (const bar of bars) {
        const date = tradeDate(bar.time);
        if (!date) continue;
        const d = days.get(date);
        if (!d) days.set(date, {tradeDate: date, firstMs: bar.time, lastEndMs: bar.time + MINUTE_MS, minutes: 1});
        else {
            d.firstMs = Math.min(d.firstMs, bar.time);
            d.lastEndMs = Math.max(d.lastEndMs, bar.time + MINUTE_MS);
            d.minutes += 1;
        }
    }
    return [...days.values()].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
}

/**
 * Check the trade dates the data has against the expected-days table.
 *   - `missingUnexplained`: a Monday to Friday between the first and last trade date with no bars and no table entry.
 *     This is a data gap or a holiday the table lacks.
 *   - `holidaysWithBars`: a table 'holiday' that has bars (an abbreviated session, or bad data: to verify).
 *   - `shortListed` / `shortUnlisted`: a session whose last bar ends more than `toleranceMinutes` before the 16:00 CT
 *     close, on a date the table does or does not list. A short session is not an error; an unlisted one needs a
 *     reading. A session is short when its LAST bar ends early, so one that stops in the evening is short too.
 * @param {Array<Object>} sessions result of `observedSessions`
 * @param {Array<Object>} table result of `expectedDayTable`
 * @param {{toleranceMinutes?: number}} [options] default 30
 */
function reconcile(sessions, table, {toleranceMinutes = 30} = {}) {
    const listed = new Map(table.map((e) => [e.date, e]));
    const seen = new Map(sessions.map((s) => [s.tradeDate, s]));
    const report = {tradeDates: sessions.map((s) => s.tradeDate), missingUnexplained: [], holidaysWithBars: [],
        shortListed: [], shortUnlisted: []};
    if (sessions.length === 0) return report;
    const first = parseTradeDate(sessions[0].tradeDate);
    const last = parseTradeDate(sessions[sessions.length - 1].tradeDate);
    for (let ms = first; ms <= last; ms += DAY_MS) {
        const date = isoDate(ms);
        const dow = new Date(ms).getUTCDay();
        if (dow === 0 || dow === 6) continue;
        const entry = listed.get(date);
        const s = seen.get(date);
        if (!s) {
            if (!entry) report.missingUnexplained.push(date);
            continue;
        }
        if (entry && entry.kind === 'holiday') report.holidaysWithBars.push(date);
        if (sessionBounds(date).closeMs - s.lastEndMs > toleranceMinutes * MINUTE_MS) {
            (entry ? report.shortListed : report.shortUnlisted).push(date);
        }
    }
    return report;
}

/** Refuse to go on when a weekday has no bars and no table entry, or a short session is unlisted. */
function assertReconciled(report) {
    const problems = [];
    if (report.missingUnexplained.length) {
        problems.push(`no bars and not in the table: ${report.missingUnexplained.join(', ')}`);
    }
    if (report.shortUnlisted.length) {
        problems.push(`short session not in the table: ${report.shortUnlisted.join(', ')}`);
    }
    if (problems.length) throw new Error(`CME calendar does not reconcile with the data (${problems.join('; ')})`);
    return report;
}

const RECONCILED = new WeakSet();

/**
 * The expected-days table of one root checked against the data's own trade dates, the form setup detection takes
 * (issue #456). It throws (`assertReconciled`) when a weekday has no bars and no table entry, or a short session is
 * not in the table. With `from` and `to` (ms, [from, to)) a session cut by a range edge is not checked, as the futures
 * run does. The result answers, per trade date: whether the data has it (`hasSession`), its table entry (`entry`),
 * whether the root is closed on it (`isClosed`: a holiday the root does not trade) and the session close as a CT
 * minute (`closeMinuteCt`; 16:00 CT for a date with no entry). Only this function makes one (`isReconciledCalendar`).
 * `overlay` is the dataset's `loadCalendarOverlay` result: on real data it holds the closes no CME document states
 * (issue #571), so a run on real data must pass it; the futures run and the check script always do.
 * @param {Array<Object>} sessions result of `observedSessions`
 * @param {string} root ES, NQ or GC
 * @param {{from?: number, to?: number, overlay?: Object}} [options]
 * @returns {{root: string, report: Object, hasSession: function, entry: function, isClosed: function,
 *   closeMinuteCt: function}}
 */
function reconciledCalendar(sessions, root, {from, to, overlay = null} = {}) {
    if (!ALL_ROOTS.includes(root)) throw new RangeError(`unknown root ${root}`);
    if (!Array.isArray(sessions) || sessions.length === 0) throw new Error('no trade date to reconcile');
    const years = sessions.map((s) => Number(s.tradeDate.slice(0, 4)));
    const table = expectedDayTable(Math.min(...years), Math.max(...years), root, overlay);
    const checked = from === undefined || to === undefined ? sessions : sessions.filter((s) => {
        const b = sessionBounds(s.tradeDate);
        return b.openMs >= from && b.closeMs <= to;
    });
    const report = assertReconciled(reconcile(checked, table));
    const entries = new Map(table.map((e) => [e.date, e]));
    const dates = new Set(sessions.map((s) => s.tradeDate));
    const isClosed = (date) => {
        const e = entries.get(date);
        return Boolean(e && e.kind === 'holiday' && !e.open.includes(root));
    };
    const calendar = Object.freeze({
        root, report,
        hasSession: (date) => dates.has(date),
        entry: (date) => entries.get(date) || null,
        isClosed,
        closeMinuteCt: (date) => {
            const e = entries.get(date);
            return e && !isClosed(date) ? e.closes[root] : CLOSE_MINUTE_CT;
        },
    });
    RECONCILED.add(calendar);
    return calendar;
}

/** True for an object `reconciledCalendar` returned. */
function isReconciledCalendar(calendar) {
    return RECONCILED.has(calendar);
}

module.exports = {CALENDAR_SOURCE, OVERLAY_FILE, OVERLAY_FORMAT, OVERLAY_TEST_ENV, CalendarOverlayError,
    loadCalendarOverlay, expectedDays, expectedDayTable, observedSessions, reconcile,
    assertReconciled, reconciledCalendar, isReconciledCalendar};
