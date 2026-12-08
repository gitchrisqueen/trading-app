/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Checks of the CME calendar table and the ES, NQ and GC contract specifications against real data (issue #435).
 * Pure functions: no file or network access, so they run on synthetic fixtures. The CLI is
 * `scripts/data/check-cme-calendar.js`; the method is in
 * docs/research/cme-calendar-check.md (results kept privately, Databento licence).
 *
 * The check is deliberately narrow. It reads only WHEN bars exist (which trade dates have bars, and when a session's
 * last bar ends) and the reference fields of a definition record (tick size, point value, unit, currency). It
 * computes and returns no price, return, range, volume, zone or setup count, so nothing here can leak a strategy
 * statistic. A report holds dates, clock times, names and counts.
 */
'use strict';

const {ctFields, ctToUtc, sessionBounds, isoDate, parseTradeDate, CLOSE_MINUTE_CT} = require('./cmesessions');
const {rthWindow} = require('./cmesetups');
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

/**
 * The window whose minutes are counted for a root on a date. ES and NQ: the RTH window of cmesetups (08:30 to 15:00
 * CT). GC has no verified RTH (P14), so no gap setup uses it; for this count only, its window is a provisional one
 * that ends at the 12:30 CT settlement time named in docs/research/futures-session-model.md and starts at 07:20 CT, the
 * start of the old floor hours (an assumption, not read from CME). Both end at the minute the prior-close bar covers.
 */
const GC_COUNT_WINDOW_CT = Object.freeze({open: 7 * 60 + 20, close: 12 * 60 + 30});
const MISSING_BUCKETS = Object.freeze(['0', '1', '2-5', '6-15', '>15']);
const MAX_MISSING_CAP = 15;
const KEEP_PERCENT = 95;

function countWindow(root, date) {
    if (root !== 'GC') return rthWindow(root, date);
    const d = new Date(parseTradeDate(date));
    const at = (minute) => ctToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), minute);
    return {openMs: at(GC_COUNT_WINDOW_CT.open), closeMs: at(GC_COUNT_WINDOW_CT.close)};
}

function bucketOf(missing) {
    if (missing === 0) return '0';
    if (missing === 1) return '1';
    if (missing <= 5) return '2-5';
    return missing <= MAX_MISSING_CAP ? '6-15' : '>15';
}

/** First index of `times` (ascending) with a value at or after `t`. */
function lowerBound(times, t) {
    let lo = 0;
    let hi = times.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (times[mid] < t) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/**
 * Missing-minute counts of a root's series over the full-calendar days of [fromDate, toDate] (issue #513, coordinator
 * ruling 2026-12-08). A full-calendar day is a weekday the reconciled calendar says is open and not abbreviated (its
 * session close is 16:00 CT). For each, the minutes of its RTH window with no bar are counted (`window minutes` minus
 * the bars in it), and the day goes into a bucket (0, 1, 2-5, 6-15, more than 15 minutes). The report also counts the
 * days whose last window minute has no bar, the prior-close bar of `buildSetups`, and the same for the abbreviated days
 * of ES and NQ that still have RTH (their own last RTH minute). `maxMissingMinutes` is the smallest
 * number of minutes that keeps at least 95% of the full-calendar days (null when it exceeds 15), computed from the
 * exact per-day counts but never reported as one. Only times go in; the report holds counts.
 * @param {{root: string, times: ArrayLike<number>, calendar: Object, fromDate: string, toDate: string}} input `times`
 *   are the bar start times of the series a run sees, ascending; `calendar` is a `reconciledCalendar` result
 */
function missingMinutesReport({root, times, calendar, fromDate, toDate}) {
    const buckets = Object.fromEntries(MISSING_BUCKETS.map((b) => [b, 0]));
    const perDay = [];
    let abbreviatedOrClosed = 0;
    let closeBarMissing = 0;
    let abbreviatedWithRth = 0;
    let abbreviatedCloseBarMissing = 0;
    for (let ms = parseTradeDate(fromDate); ms <= parseTradeDate(toDate); ms += DAY_MS) {
        const dow = new Date(ms).getUTCDay();
        if (dow === 0 || dow === 6) continue;
        const date = isoDate(ms);
        if (calendar.isClosed(date) || calendar.closeMinuteCt(date) !== CLOSE_MINUTE_CT) {
            abbreviatedOrClosed += 1;
            // An abbreviated day still gives a prior close from its own last RTH minute (ES and NQ only)
            const own = calendar.isClosed(date) || root === 'GC' ? null : rthWindow(root, date,
                calendar.closeMinuteCt(date));
            if (own) {
                abbreviatedWithRth += 1;
                const e = lowerBound(times, own.closeMs);
                if (e === 0 || times[e - 1] !== own.closeMs - MINUTE_MS) abbreviatedCloseBarMissing += 1;
            }
            continue;
        }
        const w = countWindow(root, date);
        const first = lowerBound(times, w.openMs);
        const end = lowerBound(times, w.closeMs);
        const expected = (w.closeMs - w.openMs) / MINUTE_MS;
        const missing = expected - (end - first);
        buckets[bucketOf(missing)] += 1;
        perDay.push(missing);
        if (end === first || times[end - 1] !== w.closeMs - MINUTE_MS) closeBarMissing += 1;
    }
    const total = perDay.length;
    let threshold = null;
    for (let m = 0; m <= MAX_MISSING_CAP && threshold === null; m++) {
        if (perDay.filter((d) => d <= m).length * 100 >= total * KEEP_PERCENT) threshold = m;
    }
    return {root, fromDate, toDate, window: root === 'GC' ? 'GC count window 07:20 to 12:30 CT (provisional)' :
        'RTH 08:30 to 15:00 CT', fullCalendarDays: total, abbreviatedOrClosedWeekdays: abbreviatedOrClosed, buckets,
    closeBarMissing, abbreviatedWithRth: root === 'GC' ? null : abbreviatedWithRth,
    abbreviatedCloseBarMissing: root === 'GC' ? null : abbreviatedCloseBarMissing,
    maxMissingMinutes: total === 0 ? null : threshold};
}

/** The missing-minute section of the report: counts, the rule and the chosen value per root. */
function formatMissingReport(reports) {
    const lines = ['Missing-minute counts (full-calendar days only; counts, no price or statistic)',
        `rule: the smallest maxMissingMinutes that keeps at least ${KEEP_PERCENT}% of full-calendar days; more than ` +
        `${MAX_MISSING_CAP} stops the build`];
    for (const r of reports) {
        const chosen = r.maxMissingMinutes === null ? `more than ${MAX_MISSING_CAP}: STOP` : r.maxMissingMinutes;
        lines.push('', `${r.root} missing minutes, trade dates ${r.fromDate} to ${r.toDate}, ${r.window}`,
            `  full-calendar days ${r.fullCalendarDays} ` +
                `(abbreviated or closed weekdays left out ${r.abbreviatedOrClosedWeekdays})`,
            `  days by missing minutes: ${MISSING_BUCKETS.map((b) => `${b}: ${r.buckets[b]}`).join(', ')}`,
            `  days missing the prior-close bar: ${r.closeBarMissing}`);
        if (r.abbreviatedWithRth !== null) {
            lines.push(`  abbreviated days with RTH ${r.abbreviatedWithRth}, of them missing the prior-close bar: ` +
                `${r.abbreviatedCloseBarMissing}`);
        }
        lines.push(`  maxMissingMinutes: ${chosen}`);
    }
    return lines.join('\n');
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

module.exports = {DEFINITIONS_HEADER, MISSING_BUCKETS, MAX_MISSING_CAP, KEEP_PERCENT, GC_COUNT_WINDOW_CT, clock,
    sessionsOfTimes, mergeSessions, calendarReport, missingMinutesReport, formatMissingReport, parseDefinitions,
    specReport, formatReport};
