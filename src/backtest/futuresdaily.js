/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The daily points of a CME futures run (issue #465; docs/futures-run.md, "Daily points"). The futures
 * pre-registration (section 6, C1 to C4) wants the daily returns at CME trade-date closes, annualised with sqrt(252).
 * The 24-hour grid of `riskmetrics.dailyPoints` would add a zero return for every weekend and holiday (about 365
 * points a year), so a futures run uses the trade-date closes instead:
 *
 *   - A run reads them from its own 1-minute bars: a trade date is one that has a bar (`closesFromBars`), so the data,
 *     not a table, says which days had a session.
 *   - A flat fold has no run and no bars: its points are the weekdays that the calendar table of cmecalendar.js does
 *     not list as closed (`closesFromCalendar`). A holiday whose `open` lists a root is an abbreviated
 *     session, so it is a point (#435).
 *
 * A trade date's close is its nominal 16:00 CT. An early close ends the session sooner, but the account is marked at
 * the last 1-minute bar that closed at or before the point, so the point still values it at the real close.
 *
 * The first point of a window is its start, the last is the last trade-date close at or before its end. A window edge
 * that is not a trade-date close (a Saturday, a holiday, an hour inside a session) adds no point: the stretch between
 * the last close and the edge is not a daily return of that window, and the next window starts at its own edge.
 * Pure: no clock, no file access.
 */
'use strict';

const {tradeDate, sessionBounds, isoDate} = require('./cmesessions');
const {expectedDayTable} = require('./cmecalendar');

const DAY_MS = 86400000;
const DAYS_PER_YEAR = 252;

const unique = (list) => Array.from(new Set(list)).sort((a, b) => a - b);

/** The closes (epoch ms) of the dates in `(fromMs, toMs]`, ascending. */
function closesOf(dates, fromMs, toMs) {
    return unique(dates.map(d => sessionBounds(d).closeMs)).filter(t => t > fromMs && t <= toMs);
}

/**
 * The trade-date closes in `(fromMs, toMs]` of the trade dates that have a 1-minute bar.
 * @param {Array<number>} times  the start times of the 1-minute bars (any order; a bar outside a session is ignored)
 */
function closesFromBars(times, fromMs, toMs) {
    const dates = new Set();
    for (const t of times) {
        const date = tradeDate(t);
        if (date !== null) dates.add(date);
    }
    return closesOf(Array.from(dates), fromMs, toMs);
}

/**
 * The trade-date closes in `(fromMs, toMs]` of every weekday that the calendar table does not list as a day closed
 * on every root. An abbreviated holiday session is a trade date, as it is in the bars. Used where there are no bars
 * (a flat fold).
 */
function closesFromCalendar(fromMs, toMs) {
    const first = new Date(fromMs - 2 * DAY_MS).getUTCFullYear();
    const last = new Date(toMs + 2 * DAY_MS).getUTCFullYear();
    // Closed on every root (issue #435): a holiday whose `open` lists a root is an abbreviated session with bars, so
    // `closesFromBars` counts it and so must this. The account holds all three roots, and a date is a point when any
    // root traded it.
    const holidays = new Set(expectedDayTable(first, last)
        .filter(e => e.kind === 'holiday' && e.open.length === 0).map(e => e.date));
    const dates = [];
    for (let ms = Math.floor((fromMs - DAY_MS) / DAY_MS) * DAY_MS; ms <= toMs + DAY_MS; ms += DAY_MS) {
        const dow = new Date(ms).getUTCDay();
        const date = isoDate(ms);
        if (dow !== 0 && dow !== 6 && !holidays.has(date)) dates.push(date);
    }
    return closesOf(dates, fromMs, toMs);
}

/**
 * The daily points of a window: its start, then every close of `closes` inside `(fromMs, toMs]`.
 * @param {Array<number>} closes  trade-date closes, as `closesFromBars` or `closesFromCalendar` give them
 * @returns {Array<number>}
 */
function tradeDatePoints(fromMs, toMs, closes) {
    return [fromMs].concat(unique(closes).filter(t => t > fromMs && t <= toMs));
}

/** The zero returns of a flat window at its calendar points, and the time of the last of them. */
function flatSegment(fromMs, toMs) {
    const points = tradeDatePoints(fromMs, toMs, closesFromCalendar(fromMs, toMs));
    return {returns: points.slice(1).map(time => ({time, r: 0})), last_ms: points[points.length - 1]};
}

module.exports = {DAYS_PER_YEAR, closesFromBars, closesFromCalendar, tradeDatePoints, flatSegment};
