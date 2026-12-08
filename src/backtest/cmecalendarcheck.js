/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Checks of the CME calendar table and the ES, NQ and GC contract specifications against real data (issue #435).
 * Pure functions: no file or network access, so they run on synthetic fixtures. The CLI is
 * `scripts/data/check-cme-calendar.js`; the results are in docs/research/cme-calendar-check.md.
 *
 * The check is deliberately narrow. It reads only WHEN bars exist (which trade dates have bars, and when a session's
 * last bar ends) and the reference fields of a definition record (tick size, point value, unit, currency). It
 * computes and returns no price, return, range, volume, zone or setup count, so nothing here can leak a strategy
 * statistic. A report holds dates, clock times, names and counts.
 */
'use strict';

const {ctFields, sessionBounds, isoDate, parseTradeDate} = require('./cmesessions');
const {observedSessions, reconcile} = require('./cmecalendar');
const {PRODUCTS} = require('./cmecontracts');
const {UNIT_OF_MEASURE} = require('./cmecontinuous');

const MINUTE_MS = 60000;
const DAY_MS = 86400000;
const DEFINITIONS_HEADER =
    'symbol,instrument_id,root,expiration_ms,tick_size,point_value,unit_of_measure,currency,raw_symbol';

/** 'HH:MM' of a minute of the day. */
function clock(minute) {
    return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

/** Sessions of one contract from its bar times only (a store's `time` column or an array of `{time}`). */
function sessionsOfTimes(times) {
    return observedSessions(Array.from(times, (t) => ({time: t})));
}

/** Combine the sessions of several contracts of one root: first bar earliest, last bar latest, minutes the most. */
function mergeSessions(lists) {
    const days = new Map();
    for (const list of lists) {
        for (const s of list) {
            const d = days.get(s.tradeDate);
            if (!d) days.set(s.tradeDate, {...s});
            else {
                d.firstMs = Math.min(d.firstMs, s.firstMs);
                d.lastEndMs = Math.max(d.lastEndMs, s.lastEndMs);
                d.minutes = Math.max(d.minutes, s.minutes);
            }
        }
    }
    return [...days.values()].sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
}

/**
 * One root's calendar report for the trade dates from `fromDate` to `toDate` inclusive, against the entries of
 * `table` that apply to `root`. A holiday entry says which roots trade an abbreviated session (`open`); the rest are
 * closed. Mismatches (all of these lists should be empty once the table is right):
 *   - `missingUnexplained`: a weekday with no bars and no table entry.
 *   - `closedWithBars`: a holiday the root is expected to be closed on that has bars.
 *   - `abbreviatedAbsent`: a holiday the root is expected to trade an abbreviated session on that has no bars.
 *   - `earlyListedButFull`: a table early close whose session ran to the regular close, or has no bars.
 *   - `shortUnlisted`: a session that ended more than `toleranceMinutes` before 16:00 CT with no table entry.
 * Informational: `expectedTradeDates` (weekdays between the first and last trade date found, minus closed holidays),
 * `foundTradeDates`, `abbreviated` (holiday sessions with the clock time, CT, of the last bar's end) and
 * `shortListed` (early closes the data shows, with that time). A last bar that ends early on a quiet minute shows as
 * a slightly early close.
 */
function calendarReport({root, sessions, table, fromDate, toDate, toleranceMinutes = 30}) {
    const mine = table.filter((e) => e.roots.includes(root));
    const inRange = sessions.filter((s) => s.tradeDate >= fromDate && s.tradeDate <= toDate);
    const rec = reconcile(inRange, mine, {toleranceMinutes});
    const byDate = new Map(inRange.map((s) => [s.tradeDate, s]));
    const entry = new Map(mine.map((e) => [e.date, e]));
    const closeOf = (date) => clock(ctFields(byDate.get(date).lastEndMs).minute);
    const isShort = (date) =>
        sessionBounds(date).closeMs - byDate.get(date).lastEndMs > toleranceMinutes * MINUTE_MS;
    const isOpenHoliday = (e) => e.kind === 'holiday' && e.open.includes(root);
    const first = inRange.length ? parseTradeDate(inRange[0].tradeDate) : 0;
    const last = inRange.length ? parseTradeDate(inRange[inRange.length - 1].tradeDate) : -1;
    let expected = 0;
    const earlyListedButFull = [];
    const abbreviatedAbsent = [];
    for (let ms = first; ms <= last; ms += DAY_MS) {
        const dow = new Date(ms).getUTCDay();
        if (dow === 0 || dow === 6) continue;
        const date = isoDate(ms);
        const e = entry.get(date);
        if (!e || e.kind !== 'holiday' || isOpenHoliday(e)) expected += 1;
        if (e && e.kind === 'early' && (!byDate.has(date) || !isShort(date))) {
            earlyListedButFull.push({date, name: e.name, closeCt: byDate.has(date) ? closeOf(date) : null});
        }
        if (e && isOpenHoliday(e) && !byDate.has(date)) abbreviatedAbsent.push({date, name: e.name, closeCt: null});
    }
    const named = (date) => ({date, name: entry.get(date).name, closeCt: closeOf(date)});
    return {
        root,
        fromDate: inRange.length ? inRange[0].tradeDate : null,
        toDate: inRange.length ? inRange[inRange.length - 1].tradeDate : null,
        expectedTradeDates: expected,
        foundTradeDates: inRange.length,
        missingUnexplained: rec.missingUnexplained,
        closedWithBars: rec.holidaysWithBars.filter((d) => !isOpenHoliday(entry.get(d))).map(named),
        abbreviatedAbsent,
        earlyListedButFull,
        shortUnlisted: rec.shortUnlisted.map((date) => ({date, closeCt: closeOf(date)})),
        abbreviated: rec.holidaysWithBars.filter((d) => isOpenHoliday(entry.get(d))).map(named),
        shortListed: rec.shortListed.filter((d) => entry.get(d).kind === 'early').map(named),
    };
}

/** Parse the converter's `definitions.csv` text into rows (reference fields only). */
function parseDefinitions(text) {
    const lines = String(text).split('\n').filter((l) => l !== '');
    if (lines[0] !== DEFINITIONS_HEADER) {
        throw new Error(`definitions.csv: unexpected header ${JSON.stringify(lines[0])}`);
    }
    return lines.slice(1).map((line, i) => {
        const f = line.split(',');
        if (f.length !== 9) throw new Error(`definitions.csv line ${i + 2}: expected 9 fields, got ${f.length}`);
        return {symbol: f[0], root: f[2], expirationMs: Number(f[3]), tickSize: f[4], pointValue: f[5], unit: f[6],
            currency: f[7]};
    });
}

/**
 * Compare definition rows with the specification values and unit codes kept in the code. Only rows whose contract
 * expired before `beforeMs` are read, so a row never touches the holdout window. Returns, per root, the number of
 * rows read, the distinct (tick size, point value, unit, currency) combinations with a count each, and every mismatch.
 */
function specReport({rows, beforeMs, products = PRODUCTS, units = UNIT_OF_MEASURE}) {
    const out = {};
    for (const root of Object.keys(products)) out[root] = {root, rows: 0, combinations: [], mismatches: []};
    const seen = new Map();
    for (const r of rows) {
        const p = products[r.root];
        if (!p || !(r.expirationMs < beforeMs)) continue;
        const o = out[r.root];
        o.rows += 1;
        const key = [r.root, r.tickSize, r.pointValue, r.unit, r.currency].join('|');
        if (!seen.has(key)) {
            seen.set(key, {tickSize: r.tickSize, pointValue: r.pointValue, unit: r.unit, currency: r.currency,
                count: 0});
            o.combinations.push(seen.get(key));
        }
        seen.get(key).count += 1;
        const tick = Number(r.tickSize);
        const point = Number(r.pointValue);
        const add = (field, found, expected) => o.mismatches.push({symbol: r.symbol, field, found, expected});
        if (!(Math.abs(tick - p.tickSize) < 1e-9)) add('tickSize', r.tickSize, p.tickSize);
        if (!(Math.abs(point - p.pointValue) < 1e-9)) add('pointValue', r.pointValue, p.pointValue);
        if (!(Math.abs(tick * point - p.tickValue) < 1e-9)) add('tickValue', String(tick * point), p.tickValue);
        if (r.unit !== units[r.root]) add('unit', r.unit, units[r.root]);
        if (r.currency !== 'USD') add('currency', r.currency, 'USD');
    }
    return Object.values(out);
}

/** Plain-text report: dates, clock times, names and counts only. */
function formatReport({calendars, specs, datasetSha256, ranOn}) {
    const lines = [`CME calendar and specification check, run ${ranOn}, dataset manifest sha256 ${datasetSha256}`];
    for (const c of calendars) {
        lines.push('', `${c.root} calendar, trade dates ${c.fromDate} to ${c.toDate}`,
            `  expected ${c.expectedTradeDates}, found ${c.foundTradeDates}`,
            `  weekdays with no bars and no table entry (${c.missingUnexplained.length}): ` +
                (c.missingUnexplained.join(', ') || 'none'));
        const list = (title, items, show) => {
            lines.push(`  ${title} (${items.length})${items.length ? ':' : ': none'}`);
            for (const i of items) lines.push(`    ${show(i)}`);
        };
        const at = (i) => `${i.date} ${i.name}, ${i.closeCt ? `last bar ends ${i.closeCt} CT` : 'no bars'}`;
        list('closed holidays that have bars', c.closedWithBars, at);
        list('abbreviated holidays with no bars', c.abbreviatedAbsent, at);
        list('table early closes that ran full or have no bars', c.earlyListedButFull, at);
        list('short sessions not in the table', c.shortUnlisted, (i) => `${i.date}, last bar ends ${i.closeCt} CT`);
        list('abbreviated holiday sessions', c.abbreviated, at);
        list('early closes the data shows', c.shortListed, at);
    }
    for (const s of specs) {
        lines.push('', `${s.root} specification, ${s.rows} definition rows of contracts expired before the boundary`);
        for (const k of s.combinations) {
            lines.push(`  tick size ${k.tickSize}, point value ${k.pointValue}, unit ${k.unit}, ` +
                `currency ${k.currency}: ${k.count} rows`);
        }
        lines.push(`  mismatches (${s.mismatches.length})${s.mismatches.length ? ':' : ': none'}`);
        for (const m of s.mismatches.slice(0, 20)) {
            lines.push(`    ${m.symbol} ${m.field}: found ${m.found}, expected ${m.expected}`);
        }
        if (s.mismatches.length > 20) lines.push(`    ... and ${s.mismatches.length - 20} more`);
    }
    return lines.join('\n');
}

module.exports = {DEFINITIONS_HEADER, clock, sessionsOfTimes, mergeSessions, calendarReport,
    parseDefinitions, specReport, formatReport};
