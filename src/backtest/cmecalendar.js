/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * CME trading days, holidays and early closes (issue #424, #435, docs/cme-sessions.md).
 *
 * The trading days come from the DATA: a trade date exists when the contract has bars. A small table of expected
 * US exchange holidays and early closes is the CHECK on that, not the source. The dates are rule-derived, then
 * checked against the real 1-minute bars of ES, NQ and GC for trade dates 2018-12-03 to 2025-11-28 (issue #435,
 * `scripts/data/check-cme-calendar.js`, results in docs/research/cme-calendar-check.md). `verified` is true for an
 * entry in that window whose behaviour the data shows: no bars (closed), an abbreviated session (`open`), or a
 * short session (an early close). CME's calendar page (https://www.cmegroup.com/trading-hours.html) answered
 * HTTP 403 and timed out on 2026-12-08, so entries outside the window stay `verified: false`, and so does an entry
 * whose cause no CME notice explains. Each entry also carries `closes`, the session close of each root it applies
 * to, as a CT minute of the day (issue #456). The times are read from the same results document, so an entry outside
 * the checked window has the time of the same day in the window, and the same `verified: false`. A trade date with no
 * entry runs to the regular 16:00 CT close. `reconciledCalendar` is what setup detection takes: the table checked
 * against the data's own trade dates.
 */
'use strict';

const {tradeDate, isoDate, parseTradeDate, sessionBounds, CLOSE_MINUTE_CT} = require('./cmesessions');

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
const UNEXPLAINED_NOTE = 'the data shows a short session; no CME notice found, so the cause is unverified (to verify)';
// Good Friday is a closed day, except when the US jobs report fell on it and CME equity ran an abbreviated session.
const GOOD_FRIDAY_JOBS_REPORT = Object.freeze(['2021-04-02', '2023-04-07']);
// The two CME notices below were found by web search and read as excerpts; cmegroup.com timed out on a direct fetch.
const NOTICE_SER_8289 = 'https://www.cmegroup.com/notices/ser/2018/12/SER-8289.html';
const NOTICE_SER_9499R = 'https://www.cmegroup.com/content/dam/cmegroup/notices/ser/2025/01/ser-9499r.pdf';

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

/**
 * Session close of a root on an expected day, as a CT minute of the day, from the clock times in
 * docs/research/cme-calendar-check.md (last bar's end in the research-window data): holidays 12:00 for ES and NQ;
 * gold 12:00 until 2021, 13:30 from 2022 (12:00 on 4 July 2025); the day after Thanksgiving, Christmas Eve and 3 July
 * 12:15 for ES and NQ (gold 12:45, and 13:45 from 2024 on the day after Thanksgiving); Good Friday on a jobs-report
 * day 08:15; the two national days of mourning 08:30; the gold halt of 2020-06-30 09:11.
 */
function closeMinuteFor(name, date, root) {
    const equity = root !== 'GC';
    if (name.startsWith('National Day of Mourning')) return 8 * 60 + 30;
    if (name.startsWith('Gold session halt')) return 9 * 60 + 11;
    if (name === 'Good Friday') return 8 * 60 + 15;
    if (name === 'Day after Thanksgiving') return equity ? 12 * 60 + 15 : (date < '2024-01-01' ? 12 * 60 + 45 :
        13 * 60 + 45);
    if (name === 'Christmas Eve') return equity ? 12 * 60 + 15 : 12 * 60 + 45;
    if (name === 'Day before Independence Day') return 12 * 60 + 15;
    if (name === 'Juneteenth') return equity ? 12 * 60 : 13 * 60 + 30;
    if (equity || date < '2022-01-01' || date === '2025-07-04') return 12 * 60;
    return 13 * 60 + 30;
}

/** Roots that trade an abbreviated session on a holiday (the data shows which); the others are closed. */
function openRoots(name, date) {
    if (name === 'New Year\'s Day' || name === 'Christmas Day') return [];
    if (name === 'Good Friday') return GOOD_FRIDAY_JOBS_REPORT.includes(date) ? EQUITY_ROOTS : [];
    return ALL_ROOTS;
}

/**
 * Days not on a rule: two national days of mourning, each with its CME notice, and one gold halt the data shows
 * that no CME notice was found for. Entries are `[name, 'early', date, roots, notice URL or null, unexplained]`.
 */
function adHocDays(year) {
    return [
        ['National Day of Mourning (George H. W. Bush)', 'early', '2018-12-05', EQUITY_ROOTS, NOTICE_SER_8289],
        ['Gold session halt (no CME notice found)', 'early', '2020-06-30', ['GC'], null, true],
        ['National Day of Mourning (Jimmy Carter)', 'early', '2025-01-09', EQUITY_ROOTS, NOTICE_SER_9499R],
    ].filter((e) => e[2].startsWith(`${year}-`));
}

/**
 * The expected holidays and early closes of one year, ascending by date. `kind` is 'holiday' (no regular session:
 * closed, or an abbreviated session for the roots in `open`) or 'early' (a short session that ends before 16:00 CT,
 * for the roots in `roots`). `verified` is explained in the file header.
 */
function expectedDays(year) {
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
    return list.filter(([, , date]) => {
        const dow = new Date(parseTradeDate(date)).getUTCDay();
        return dow !== 0 && dow !== 6;
    }).map(([name, kind, date, roots = ALL_ROOTS, notice = null, unexplained = false]) => {
        const inWindow = date >= CHECKED_FROM && date <= CHECKED_TO;
        const out = {date, name, kind, roots, verified: inWindow && !unexplained, source: notice || CALENDAR_SOURCE,
            note: unexplained ? UNEXPLAINED_NOTE : (inWindow ? CHECKED_NOTE : SOURCE_NOTE)};
        if (kind === 'holiday') out.open = openRoots(name, date);
        out.closes = Object.freeze(Object.fromEntries((kind === 'holiday' ? out.open : roots)
            .map((r) => [r, closeMinuteFor(name, date, r)])));
        return Object.freeze(out);
    }).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The expected-days table for the years `fromYear` to `toYear`, inclusive. With a `root` (ES, NQ or GC) it keeps only
 * the entries that apply to that root: 3 July is a short day for ES and NQ, not for gold, so it drops out for GC.
 */
function expectedDayTable(fromYear, toYear, root) {
    const out = [];
    for (let y = fromYear; y <= toYear; y++) out.push(...expectedDays(y));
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
 * @param {Array<Object>} sessions result of `observedSessions`
 * @param {string} root ES, NQ or GC
 * @returns {{root: string, report: Object, hasSession: function, entry: function, isClosed: function,
 *   closeMinuteCt: function}}
 */
function reconciledCalendar(sessions, root, {from, to} = {}) {
    if (!ALL_ROOTS.includes(root)) throw new RangeError(`unknown root ${root}`);
    if (!Array.isArray(sessions) || sessions.length === 0) throw new Error('no trade date to reconcile');
    const years = sessions.map((s) => Number(s.tradeDate.slice(0, 4)));
    const table = expectedDayTable(Math.min(...years), Math.max(...years), root);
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

module.exports = {CALENDAR_SOURCE, expectedDays, expectedDayTable, observedSessions, reconcile, assertReconciled,
    reconciledCalendar, isReconciledCalendar};
