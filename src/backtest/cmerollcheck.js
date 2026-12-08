/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Checks of the roll anchors against real definitions and bars (issue #499, ruling a1 of the coordinator). Pure
 * functions: no file or network access, so they run on synthetic fixtures. The CLI is
 * `scripts/data/check-cme-calendar.js`; the method is in
 * docs/research/cme-calendar-check.md (results kept privately, Databento licence).
 *
 * The roll anchors are the dates `cmerolls.js` counts its refusal days back from: the last trading day for ES and NQ,
 * the first notice day for gold. This module checks three things, all as DATES:
 *   - ES and NQ: the definition's expiration, as a US Central date, is the third Friday of the contract month (the
 *     day before it when that Friday is a closed holiday). Expiration is the last trading day.
 *   - GC: the definition's expiration is the third-last business day of the delivery month (COMEX gold's last
 *     trading day), and the first notice day the run derives from it (`firstNoticeDate` of futuresrun.js) equals the
 *     first notice day derived straight from the contract month: the last business day of the month before it.
 *   - Every root: the trade date of the contract's last bar equals the expiration date (the last trading day).
 * The data holds no first notice day, so that anchor is checked only against its own rule here, and against a public
 * secondary source in the results document.
 *
 * Nothing here reads a price, return, range, volume, zone or setup count. A report holds contract names, dates, clock
 * times and counts.
 */
'use strict';

const {ctFields, isoDate, parseTradeDate} = require('./cmesessions');
const {parseSymbol} = require('./cmecontracts');
const {expectedDays} = require('./cmecalendar');

const DAY_MS = 86400000;
const MAX_LISTED = 20;

/** 'YYYY-MM-DD' dates of the days on which no regular session runs (closed or abbreviated), years inclusive. */
function holidayDates(fromYear, toYear) {
    const out = new Set();
    for (let y = fromYear; y <= toYear; y++) {
        for (const e of expectedDays(y)) if (e.kind === 'holiday') out.add(e.date);
    }
    return out;
}

/** The days a root is closed all day, years inclusive: holidays on which it trades no abbreviated session. */
function closedDates(root, fromYear, toYear) {
    const out = new Set();
    for (let y = fromYear; y <= toYear; y++) {
        for (const e of expectedDays(y)) if (e.kind === 'holiday' && !e.open.includes(root)) out.add(e.date);
    }
    return out;
}

const isBusinessDay = (ms, holidays) => {
    const dow = new Date(ms).getUTCDay();
    return dow !== 0 && dow !== 6 && !holidays.has(isoDate(ms));
};

/** Third Friday of a month (0-based), or the business day before it when that Friday is in `holidays`. */
function thirdFridayRule(year, month, holidays) {
    const first = new Date(Date.UTC(year, month, 1)).getUTCDay();
    let ms = Date.UTC(year, month, 1 + ((5 - first + 7) % 7) + 14);
    while (!isBusinessDay(ms, holidays)) ms -= DAY_MS;
    return isoDate(ms);
}

/** The n-th last business day of a month (0-based), 1 is the last one. */
function nthLastBusinessDay(year, month, n, holidays) {
    let ms = Date.UTC(year, month + 1, 0);
    let left = n;
    for (;;) {
        if (isBusinessDay(ms, holidays) && --left === 0) return isoDate(ms);
        ms -= DAY_MS;
    }
}

/**
 * The year and 0-based month a symbol names. A 4-digit year is read as written; a 1 or 2 digit year takes the year of
 * the expiration instant (these contracts expire in their own month, so `ESH9` expiring in 2019 is 2019).
 */
function contractMonth(symbol, expirationMs) {
    const s = parseSymbol(symbol);
    const year = s.yearText.length === 4 ? Number(s.yearText) : ctFields(expirationMs).year;
    return {root: s.root, year, month: s.month - 1};
}

const clockOf = (minute) =>
    `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** The CT date of an instant. */
const ctDateOf = (ms) => {
    const f = ctFields(ms);
    return isoDate(Date.UTC(f.year, f.month, f.day));
};

/**
 * The expirations of the rows of one equity index root against the third-Friday rule.
 * @param {{rows: Array<{symbol, root, expirationMs}>, root: string, beforeMs: number, lastBarDates?: Object<string,
 *          string|null>, holidays: Set<string>}} p `lastBarDates[symbol]` is the trade date of that contract's last
 *   bar; rows of a contract that expired at or after `beforeMs` are not read.
 * @returns {{root, rows: number, clockTimes: Array<{clock, count}>, mismatches: Array<{symbol, found, expected,
 *            kind}>, lastBarMismatches: Array<{symbol, found, expected}>, lastBarChecked: number}}
 */
function equityRollReport({rows, root, beforeMs, lastBarDates = {}, holidays}) {
    const mine = rows.filter((r) => r.root === root && r.expirationMs < beforeMs);
    const clocks = new Map();
    const mismatches = [];
    const lastBarMismatches = [];
    let lastBarChecked = 0;
    for (const r of mine) {
        const f = ctFields(r.expirationMs);
        clocks.set(clockOf(f.minute), (clocks.get(clockOf(f.minute)) || 0) + 1);
        const named = contractMonth(r.symbol, r.expirationMs);
        const expected = thirdFridayRule(named.year, named.month, holidays);
        const found = ctDateOf(r.expirationMs);
        if (found !== expected) mismatches.push({symbol: r.symbol, found, expected, kind: 'third-friday'});
        if (lastBarDates[r.symbol] !== undefined) {
            lastBarChecked += 1;
            if (lastBarDates[r.symbol] !== found) {
                lastBarMismatches.push(lastBarEntry(r.symbol, lastBarDates[r.symbol], found));
            }
        }
    }
    return {root, rows: mine.length, clockTimes: [...clocks].map(([clock, count]) => ({clock, count})),
        mismatches, lastBarMismatches, lastBarChecked};
}

/**
 * The expirations and first notice days of gold rows.
 * @param {{rows, beforeMs: number, lastBarDates?: Object<string, string|null>, holidays: Set<string>,
 *          firstNotice: function(number): string, cycle: string}} p `firstNotice(expirationMs)` is the function the
 *   run uses (`firstNoticeDate` of futuresrun.js); `cycle` is the month codes the run holds (GJMQZ).
 * @returns {{root, rows, cycleRows, firstNotice: Array<{symbol, firstNotice, lastTradeDate}>, mismatches,
 *            firstNoticeMismatches, orderMismatches, lastBarMismatches, lastBarChecked}}
 */
function goldRollReport({rows, beforeMs, lastBarDates = {}, holidays, firstNotice, cycle = 'GJMQZ'}) {
    const mine = rows.filter((r) => r.root === 'GC' && r.expirationMs < beforeMs);
    const out = {root: 'GC', rows: mine.length, cycleRows: 0, firstNotice: [], mismatches: [],
        firstNoticeMismatches: [], orderMismatches: [], lastBarMismatches: [], lastBarChecked: 0};
    for (const r of mine) {
        const named = contractMonth(r.symbol, r.expirationMs);
        const found = ctDateOf(r.expirationMs);
        const expected = nthLastBusinessDay(named.year, named.month, 3, holidays);
        if (found !== expected) out.mismatches.push({symbol: r.symbol, found, expected, kind: 'third-last-business'});
        const fromMonth = nthLastBusinessDay(named.year, named.month - 1, 1, holidays);
        const fromExpiration = firstNotice(r.expirationMs);
        if (fromExpiration !== fromMonth) {
            out.firstNoticeMismatches.push({symbol: r.symbol, found: fromExpiration, expected: fromMonth});
        }
        if (!(fromExpiration < found)) {
            out.orderMismatches.push({symbol: r.symbol, firstNotice: fromExpiration, lastTradeDate: found});
        }
        if (cycle.includes(parseSymbol(r.symbol).monthCode)) {
            out.cycleRows += 1;
            out.firstNotice.push({symbol: r.symbol, firstNotice: fromExpiration, lastTradeDate: found});
        }
        if (lastBarDates[r.symbol] !== undefined) {
            out.lastBarChecked += 1;
            if (lastBarDates[r.symbol] !== found) {
                out.lastBarMismatches.push(lastBarEntry(r.symbol, lastBarDates[r.symbol], found));
            }
        }
    }
    return out;
}

/** Weekdays (Monday to Friday) from date `a` up to date `b`: positive when `a` is earlier. */
function weekdaysBetween(a, b) {
    const from = parseTradeDate(a);
    const to = parseTradeDate(b);
    const step = from <= to ? DAY_MS : -DAY_MS;
    let n = 0;
    for (let ms = from; ms !== to; ms += step) {
        const next = new Date(ms + step).getUTCDay();
        if (next !== 0 && next !== 6) n += step > 0 ? 1 : -1;
    }
    return n;
}

/** A contract whose last bar is not on its expiration date: `gap` is the weekdays the bar is early (< 0: late). */
function lastBarEntry(symbol, lastBar, expiration) {
    return {symbol, found: lastBar, expected: expiration, gap: lastBar ? weekdaysBetween(lastBar, expiration) : null};
}

/** Count of last-bar mismatches by gap in weekdays: `late` (a bar after the expiration date), `none` (no bars). */
function lastBarSummary(mismatches) {
    const gaps = new Map();
    let late = 0;
    let none = 0;
    for (const m of mismatches) {
        if (m.gap === null) none += 1;
        else if (m.gap < 0) late += 1;
        else gaps.set(m.gap, (gaps.get(m.gap) || 0) + 1);
    }
    return {late, none, early: [...gaps].sort((a, b) => a[0] - b[0]).map(([weekdays, count]) => ({weekdays, count}))};
}

/** The trade date, from the sessions of a contract, of its last bar (sessions ascending), or null with no bars. */
function lastTradeDateOf(sessions) {
    return sessions.length ? sessions[sessions.length - 1].tradeDate : null;
}

/** Plain-text roll report: names, dates and counts only. */
function formatRollReport({equities, gold}) {
    const lines = ['Roll anchors (issue #499)'];
    const list = (title, items, show) => {
        lines.push(`  ${title} (${items.length})${items.length ? ':' : ': none'}`);
        for (const i of items.slice(0, MAX_LISTED)) lines.push(`    ${show(i)}`);
        if (items.length > MAX_LISTED) lines.push(`    ... and ${items.length - MAX_LISTED} more`);
    };
    const lastBarLines = (checked, mismatches) => {
        const sum = lastBarSummary(mismatches);
        const early = sum.early.reduce((a, g) => a + g.count, 0);
        lines.push(`  last bar read for ${checked} contracts: ${checked - mismatches.length} on the expiration date, ` +
            `${early} before it, ${sum.late} after it, ${sum.none} with no bars`);
        if (early) {
            lines.push(`  weekdays before the expiration date: ${sum.early.map((g) => `${g.weekdays} x${g.count}`)
                .join(', ')}`);
        }
        list('contracts with a last bar after the expiration date', mismatches.filter((m) => m.gap < 0),
            (m) => `${m.symbol}: last bar on ${m.found}, expiration ${m.expected}`);
        list('contracts whose last bar is more than 2 weekdays before the expiration date',
            mismatches.filter((m) => m.gap > 2),
            (m) => `${m.symbol}: last bar on ${m.found}, expiration ${m.expected}`);
    };
    for (const e of equities) {
        lines.push('', `${e.root} last trading day, ${e.rows} definition rows of contracts expired before the boundary`,
            `  expiration clock times (CT): ${e.clockTimes.map((c) => `${c.clock} x${c.count}`).join(', ') || 'none'}`);
        list('expirations that are not the third-Friday rule', e.mismatches,
            (m) => `${m.symbol}: found ${m.found}, rule ${m.expected}`);
        lastBarLines(e.lastBarChecked, e.lastBarMismatches);
    }
    if (gold) {
        lines.push('', `GC last trading day and first notice day, ${gold.rows} definition rows of contracts expired ` +
            `before the boundary (${gold.cycleRows} in the held cycle)`);
        list('expirations that are not the third-last business day of the delivery month', gold.mismatches,
            (m) => `${m.symbol}: found ${m.found}, rule ${m.expected}`);
        list('first notice days (run) that differ from the last business day of the month before delivery',
            gold.firstNoticeMismatches, (m) => `${m.symbol}: run ${m.found}, rule ${m.expected}`);
        list('first notice days not before the last trading day', gold.orderMismatches,
            (m) => `${m.symbol}: first notice ${m.firstNotice}, last trading day ${m.lastTradeDate}`);
        lastBarLines(gold.lastBarChecked, gold.lastBarMismatches);
        lines.push('  first notice day by held-cycle contract (symbol, first notice day, last trading day):');
        for (const f of gold.firstNotice) lines.push(`    ${f.symbol} ${f.firstNotice} ${f.lastTradeDate}`);
    }
    return lines.join('\n');
}

module.exports = {holidayDates, closedDates, thirdFridayRule, nthLastBusinessDay, contractMonth, equityRollReport,
    goldRollReport, lastTradeDateOf, formatRollReport, weekdaysBetween,
    lastBarSummary};
