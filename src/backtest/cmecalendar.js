/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * CME trading days, holidays and early closes (issue #424, docs/cme-sessions.md).
 *
 * The trading days come from the DATA: a trade date exists when the contract has bars. A small table of expected
 * US exchange holidays and early closes is the CHECK on that, not the source. The table is rule-derived and every
 * entry carries `verified: false`: CME's calendar page (https://www.cmegroup.com/trading-hours.html) answered
 * HTTP 403 and timed out on 2026-12-08, so no date here was read from CME. Whether a listed holiday is closed or an
 * abbreviated session, and the early-close time, are to verify and are never guessed here.
 */
'use strict';

const {tradeDate, isoDate, parseTradeDate, sessionBounds} = require('./cmesessions');

const DAY_MS = 86400000;
const MINUTE_MS = 60000;
const CALENDAR_SOURCE = 'https://www.cmegroup.com/trading-hours.html';
const SOURCE_NOTE = 'rule-derived from the US exchange holiday pattern; not read from CME (to verify)';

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
 * The expected holidays and early closes of one year, ascending by date. `kind` is 'holiday' (closed or an
 * abbreviated session: to verify which) or 'early' (a short session that ends before 16:00 CT).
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
        ...(julyThirdEarly(year) ? [['Day before Independence Day', 'early', julyThirdEarly(year)]] : []),
        ['Independence Day', 'holiday', observed(year, 6, 4)],
        ['Labor Day', 'holiday', isoDate(Date.UTC(year, 8, nthWeekday(year, 8, 1, 1)))],
        ['Thanksgiving Day', 'holiday', isoDate(Date.UTC(year, 10, thanksgiving))],
        ['Day after Thanksgiving', 'early', isoDate(Date.UTC(year, 10, thanksgiving + 1))],
        ...(observed(year, 11, 25) === isoDate(Date.UTC(year, 11, 24)) ? [] :
            [['Christmas Eve', 'early', isoDate(Date.UTC(year, 11, 24))]]),
        ['Christmas Day', 'holiday', observed(year, 11, 25)],
    ];
    return list.filter(([, , date]) => {
        const dow = new Date(parseTradeDate(date)).getUTCDay();
        return dow !== 0 && dow !== 6;
    }).map(([name, kind, date]) => Object.freeze({date, name, kind, verified: false, source: CALENDAR_SOURCE,
        note: SOURCE_NOTE})).sort((a, b) => a.date.localeCompare(b.date));
}

/** The expected-days table for the years `fromYear` to `toYear`, inclusive. */
function expectedDayTable(fromYear, toYear) {
    const out = [];
    for (let y = fromYear; y <= toYear; y++) out.push(...expectedDays(y));
    return out;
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

module.exports = {CALENDAR_SOURCE, expectedDays, expectedDayTable, observedSessions, reconcile, assertReconciled};
