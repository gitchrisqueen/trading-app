/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * CME Globex session model for ES, NQ and GC (issue #424, design in docs/research/futures-session-model.md).
 * Pure functions, no data and no network.
 *
 *   - Globex week: Sunday 17:00 CT to Friday 16:00 CT. Monday to Thursday have a break from 16:00 to 17:00 CT.
 *   - Trade date: the calendar date (CT) on which a session ENDS. Sunday 17:00 CT belongs to Monday.
 *   - The daily bar of a trade date runs from 17:00 CT the previous calendar day to 16:00 CT (an early close ends it
 *     sooner). Gaps between bars are kept: a bar opens at its first trade and is never filled from the last close.
 *   - US Central time: UTC-6 in winter, UTC-5 from the second Sunday of March 02:00 to the first Sunday of November
 *     02:00 (the rule in force since 2007).
 */
'use strict';

const {Aggregator} = require('./aggregator');

const MINUTE_MS = 60000;
const DAY_MS = 86400000;
const OPEN_MINUTE_CT = 17 * 60;
const CLOSE_MINUTE_CT = 16 * 60;
const DEFAULT_TIMEFRAMES = Object.freeze([5, 15, 60, 1440]);
const DAILY = 1440;
const TRADE_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Day of month of the n-th Sunday of a month (month 0-based). */
function nthSunday(year, month, n) {
    const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
    return ((7 - firstDow) % 7) + 1 + 7 * (n - 1);
}

/** US Central offset from UTC in minutes at an instant: -300 in daylight time, -360 in standard time. */
function ctOffsetMinutes(utcMs) {
    if (!Number.isFinite(utcMs)) throw new TypeError(`time must be a finite number, got ${JSON.stringify(utcMs)}`);
    const year = new Date(utcMs).getUTCFullYear();
    if (year < 2007) throw new RangeError(`US daylight-saving rule modelled from 2007, got year ${year}`);
    const start = Date.UTC(year, 2, nthSunday(year, 2, 2), 8); // 02:00 CST
    const end = Date.UTC(year, 10, nthSunday(year, 10, 1), 7); // 02:00 CDT
    return utcMs >= start && utcMs < end ? -300 : -360;
}

/** Wall-clock fields in US Central at an instant. */
function ctFields(utcMs) {
    const d = new Date(utcMs + ctOffsetMinutes(utcMs) * MINUTE_MS);
    return {year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate(), dow: d.getUTCDay(),
        minute: d.getUTCHours() * 60 + d.getUTCMinutes()};
}

/** Epoch ms of a US Central wall-clock time. Only for times away from the 02:00 Sunday changes (16:00, 17:00). */
function ctToUtc(year, month, day, minuteOfDay) {
    const local = Date.UTC(year, month, day) + minuteOfDay * MINUTE_MS;
    return local - ctOffsetMinutes(local + 6 * 60 * MINUTE_MS) * MINUTE_MS;
}

function isoDate(ms) {
    return new Date(ms).toISOString().slice(0, 10);
}

/** Parse 'YYYY-MM-DD' to its UTC-midnight ms; refuse a bad shape or an impossible date. */
function parseTradeDate(text) {
    const m = TRADE_DATE_PATTERN.exec(String(text));
    if (!m) throw new Error(`trade date must look like 2025-03-14, got ${JSON.stringify(text)}`);
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (isoDate(ms) !== text) throw new Error(`trade date ${text} is not a real date`);
    return ms;
}

/**
 * The trade date ('YYYY-MM-DD') of the minute that starts at `utcMs`, or null when Globex is closed then (the
 * Monday to Thursday break, Friday after 16:00 CT, Saturday, Sunday before 17:00 CT). Holidays are the calendar's
 * business (cmecalendar.js), not this function's.
 */
function tradeDate(utcMs) {
    const f = ctFields(utcMs);
    let add;
    if (f.dow === 6) return null;
    if (f.dow === 0) add = f.minute >= OPEN_MINUTE_CT ? 1 : null;
    else if (f.dow === 5) add = f.minute < CLOSE_MINUTE_CT ? 0 : null;
    else if (f.minute < CLOSE_MINUTE_CT) add = 0;
    else add = f.minute >= OPEN_MINUTE_CT ? 1 : null;
    return add === null ? null : isoDate(Date.UTC(f.year, f.month, f.day + add));
}

/**
 * Open and close (epoch ms) of a trade date's session: 17:00 CT the previous calendar day to `closeMinuteCt`
 * (default 16:00 CT; an early close passes an earlier minute of the day).
 * @throws when the date is not a Monday to Friday or the close is not inside the day
 */
function sessionBounds(date, closeMinuteCt = CLOSE_MINUTE_CT) {
    const ms = parseTradeDate(date);
    const dow = new Date(ms).getUTCDay();
    if (dow === 0 || dow === 6) {
        throw new Error(`trade date ${date} is a weekend day: Globex trade dates are Monday to Friday`);
    }
    if (!Number.isInteger(closeMinuteCt) || closeMinuteCt <= 0 || closeMinuteCt > CLOSE_MINUTE_CT) {
        throw new RangeError(`closeMinuteCt must be a whole minute of the day from 1 to ${CLOSE_MINUTE_CT}`);
    }
    const d = new Date(ms);
    const prev = new Date(ms - DAY_MS);
    return {tradeDate: date,
        openMs: ctToUtc(prev.getUTCFullYear(), prev.getUTCMonth(), prev.getUTCDate(), OPEN_MINUTE_CT),
        closeMs: ctToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), closeMinuteCt)};
}

/**
 * The trade-date daily bucket that holds the minute starting at `utcMs`: its session's open and close (the bucket
 * rule of the CME run's daily bar, issue #458). A minute outside every session has no bucket and throws.
 */
function sessionBucket(utcMs) {
    const date = tradeDate(utcMs);
    if (date === null) {
        throw new RangeError(`${new Date(utcMs).toISOString()} is outside every Globex session: it has no trade date`);
    }
    const b = sessionBounds(date);
    return {open: b.openMs, close: b.closeMs};
}

function checkMinuteBar(bar, last) {
    for (const key of ['time', 'open', 'high', 'low', 'close']) {
        if (!bar || !Number.isFinite(bar[key])) throw new TypeError(`bar.${key} must be a finite number`);
    }
    if (bar.time % MINUTE_MS !== 0) throw new RangeError(`bar time ${bar.time} is not on a minute boundary`);
    if (bar.time <= last) throw new RangeError(`bar time ${bar.time} is not after the previous bar ${last}`);
}

/**
 * Build bars of each timeframe from 1-minute bars, across CME sessions.
 *   - 5, 15 and 60 minutes: UTC-epoch buckets (the 16:00 CT close and 17:00 CT open are whole UTC hours in both
 *     seasons), built by the backtest's Aggregator; a bucket never spans the break because no minute exists in it.
 *   - 1440: one bar per trade date, `time` the session open and `closeTime` its close (23 hours, or less on an early
 *     close). It is not a UTC-day bar.
 * A minute outside its session (the break, a weekend, or after an early close) is not used and is listed in
 * `outside`, never dropped silently. Missing minutes are never filled: a bucket short of minutes is `incomplete`,
 * which inside a session is normal (a minute with no trade prints no record).
 * @param {Array<{time,open,high,low,close,volume?}>} bars 1-minute bars, `time` the bar start, ascending
 * @param {{timeframes?: number[], earlyCloses?: Object<string, number>}} [options] `earlyCloses` maps a trade date to
 *   its close as a CT minute of the day (for example 720 for 12:00 CT)
 * @returns {{bars: Object<number, Array<Object>>, outside: number[]}}
 */
function buildSessionBars(bars, {timeframes = DEFAULT_TIMEFRAMES, earlyCloses = {}} = {}) {
    const intraday = timeframes.filter((tf) => tf !== DAILY);
    const agg = intraday.length ? new Aggregator({timeframes: intraday, baseMinutes: 1}) : null;
    const out = {};
    for (const tf of timeframes) out[tf] = [];
    const days = new Map();
    const outside = [];
    let last = -Infinity;
    for (const bar of bars) {
        checkMinuteBar(bar, last);
        last = bar.time;
        const date = tradeDate(bar.time);
        const bounds = date && sessionBounds(date, earlyCloses[date]);
        if (!bounds || bar.time < bounds.openMs || bar.time >= bounds.closeMs) {
            outside.push(bar.time);
            continue;
        }
        const volume = Number.isFinite(bar.volume) ? bar.volume : 0;
        if (agg) for (const e of agg.push({...bar, volume})) out[e.tf].push(e.bar);
        const day = days.get(date);
        if (!day) {
            days.set(date, {bounds, open: bar.open, high: bar.high, low: bar.low, close: bar.close, volume,
                minutes: 1});
        } else {
            day.high = Math.max(day.high, bar.high);
            day.low = Math.min(day.low, bar.low);
            day.close = bar.close;
            day.volume += volume;
            day.minutes += 1;
        }
    }
    if (agg && last > -Infinity) for (const e of agg.advance(last + DAY_MS)) out[e.tf].push(e.bar);
    if (timeframes.includes(DAILY)) {
        for (const [date, d] of [...days.entries()].sort((a, b) => a[1].bounds.openMs - b[1].bounds.openMs)) {
            const expected = (d.bounds.closeMs - d.bounds.openMs) / MINUTE_MS;
            out[DAILY].push(Object.freeze({tradeDate: date, time: d.bounds.openMs, closeTime: d.bounds.closeMs,
                open: d.open, high: d.high, low: d.low, close: d.close, volume: d.volume, minutes: d.minutes,
                expectedMinutes: expected, incomplete: d.minutes < expected}));
        }
    }
    return {bars: out, outside};
}

module.exports = {OPEN_MINUTE_CT, CLOSE_MINUTE_CT, DEFAULT_TIMEFRAMES, ctOffsetMinutes, ctFields, ctToUtc, isoDate,
    parseTradeDate, tradeDate, sessionBounds, sessionBucket, buildSessionBars};
