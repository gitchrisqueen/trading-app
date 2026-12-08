/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Opening-gap and first-hour setups for ES and NQ (issue #424 part 424c; rules 5.1 to 5.8 of
 * docs/plans/ota-core-alignment.md, parameters P11 to P16 and P20 at their defaults). Pure functions: no data, no
 * network, no orders. Times are US Central (CT) through the session model, never a fixed UTC offset.
 *
 *   - RTH (regular trading hours) is 08:30 to 15:00 CT for ES and NQ (P20). GC has none (P14): no setup is produced.
 *   - Prior close: the close of the last 1-minute bar ending at or before the RTH close of the previous trade date
 *     that has RTH bars. An early close uses its own last bar. Open: the open of the first 1-minute bar at or after
 *     08:30 CT (P11).
 *   - Gap: open minus prior close. It counts when its size is at least `minGapAtr` (0.25, P12) times the daily
 *     ATR(14) known at the prior session's close. It does not count on a trade date whose first RTH bar starts after
 *     08:35 CT (`lateOpen`; coordinator ruling 2026-12-08): that date has no gap direction and no gap candidate.
 *   - First hour: 08:30 to 09:30 CT. Its range is known only from the bar that starts at 09:30 CT (no look-ahead).
 *
 * Calendar (issue #456). `buildSetups` takes a reconciled calendar (`reconciledCalendar` of `cmecalendar.js`: the
 * holiday and early-close table checked against the data's trade dates) and reads each date's session close from it,
 * never from the caller. Each record says how complete its RTH was and which prior close its gap used:
 *   - `priorCloseTime` is the start of the bar the prior close is read from; `priorRthMinutes` and
 *     `priorRthExpectedMinutes` count the prior day's RTH bars against the minutes its RTH should have (390 on a full
 *     day, fewer on an abbreviated one). The prior close is the true RTH close only when the two agree.
 *   - A prior day whose RTH is truncated or holed (more than `maxMissingMinutes`, default 0, short) gives no gap: `gap`
 *     and `gapDirection` are null and `gapSkipped` is 'prior-rth-incomplete'. However few minutes it lacks, a prior day
 *     without the bar of its last RTH minute (14:59 CT on a full day) gives no gap either: 'prior-close-bar-missing'
 *     (coordinator ruling 2026-12-08), because the prior close would be an earlier price. A date the calendar says
 *     traded RTH between the prior date and this one, with no RTH bars, gives 'prior-day-missing'. A late open keeps
 *     `gap` and has `lateOpen` set, as before.
 *   - A first hour that is partial (an early close before 09:30 CT, a late open, missing bars) gives no `firstHour`;
 *     `firstHourFlag` says which ('early-close', 'late-open', 'missing-bars').
 *   - `abbreviated` is true when the date's session close is before 16:00 CT; `calendarVerified` is the table's
 *     `verified` for that date (null when the date has no entry).
 *
 * The strategy reads the setups through `buildSetups` (one record per trade date), `gapCandidate` (the fade of rule
 * 5.5), `firstHourAt` (the range, gated by time) and `isFirstHourFill` (rule 5.7). Scoring, the 8-point test, the
 * resting-limit check and every order stay with the `ota` mode; nothing here places or sizes an order.
 */
'use strict';

const {ctFields, ctToUtc, tradeDate, parseTradeDate, sessionBounds, isoDate, CLOSE_MINUTE_CT} =
    require('./cmesessions');
const {isReconciledCalendar} = require('./cmecalendar');
const candles = require('../engine/candles');

const MINUTE_MS = 60000;
const DAY_MS = 86400000;
const RTH_OPEN_MINUTE_CT = 8 * 60 + 30;
const RTH_CLOSE_MINUTE_CT = 15 * 60;
const FIRST_HOUR_END_MINUTE_CT = 9 * 60 + 30;
/** Latest minute (CT) at which the first RTH bar may print for a gap setup to exist (coordinator ruling 2026-12-08). */
const LATE_OPEN_MINUTE_CT = 8 * 60 + 35;
const DEFAULT_MIN_GAP_ATR = 0.25;
const DEFAULT_ATR_PERIOD = 14;
const GAP_ROOTS = Object.freeze(['ES', 'NQ']);
const GAP = Object.freeze({UP: 'UP', DOWN: 'DOWN'});
const SIDE = Object.freeze({SELL: 'SELL', BUY: 'BUY'});
/**
 * Trends that allow a side (rule 5.5). An up trend blocks a sell, a down trend a buy; UNKNOWN blocks both. STRONGUP
 * and STRONGDOWN count as UP and DOWN (coordinator ruling 2026-12-08).
 */
const SELL_TRENDS = Object.freeze(['DOWN', 'STRONGDOWN', 'SIDEWAYS']);
const BUY_TRENDS = Object.freeze(['UP', 'STRONGUP', 'SIDEWAYS']);

/** True when gap setups exist for the root (ES, NQ). GC has no verified RTH, so it has none (P14). */
function hasGapSetups(root) {
    return GAP_ROOTS.includes(root);
}

/**
 * RTH window of a trade date, or null when the instrument has none or the session ends at or before the RTH open
 * (a holiday-short session). `closeMinuteCt` is the session close as a CT minute of the day (an early close).
 */
function rthWindow(root, date, closeMinuteCt = CLOSE_MINUTE_CT) {
    if (!hasGapSetups(root)) return null;
    sessionBounds(date, closeMinuteCt); // refuses a weekend date and a bad close
    const rthClose = Math.min(RTH_CLOSE_MINUTE_CT, closeMinuteCt);
    if (rthClose <= RTH_OPEN_MINUTE_CT) return null;
    const d = new Date(parseTradeDate(date));
    const at = (minute) => ctToUtc(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), minute);
    return {tradeDate: date, openMs: at(RTH_OPEN_MINUTE_CT), closeMs: at(rthClose),
        firstHourEndMs: at(FIRST_HOUR_END_MINUTE_CT), firstHourComplete: rthClose >= FIRST_HOUR_END_MINUTE_CT};
}

/** ATR(`period`) of the daily bars of trade dates before `date`; null with fewer than `period` of them. */
function dailyAtrBefore(dailyBars, date, period = DEFAULT_ATR_PERIOD) {
    const prior = dailyBars.filter((b) => b.tradeDate < date);
    return prior.length < period ? null : candles.getAtr(prior, period);
}

function classifyGap(gap, atr, minGapAtr) {
    if (!(atr > 0)) return null;
    const need = minGapAtr * atr;
    if (gap >= need) return GAP.UP;
    if (gap <= -need) return GAP.DOWN;
    return null;
}

/**
 * Group the 1-minute bars by trade date, keeping only those inside the RTH window of that date. The window's close
 * comes from the calendar. A bar on a trade date the calendar's data does not have, or on a date the calendar says the
 * root is closed, is refused: the calendar was reconciled against other data.
 */
function rthBarsByDate(root, minuteBars, calendar) {
    const byDate = new Map();
    let last = -Infinity;
    for (const bar of minuteBars) {
        if (!bar || !Number.isFinite(bar.time) || bar.time % MINUTE_MS !== 0 || bar.time <= last) {
            throw new RangeError('minute bars must be ascending and on a minute boundary');
        }
        last = bar.time;
        const date = tradeDate(bar.time);
        if (!date) continue;
        let day = byDate.get(date);
        if (!day) {
            if (!calendar.hasSession(date)) throw new RangeError(`trade date ${date} is not in the calendar's data`);
            if (calendar.isClosed(date)) {
                throw new RangeError(`${root} has bars on ${date}, which the calendar lists closed`);
            }
            day = {rth: rthWindow(root, date, calendar.closeMinuteCt(date)), bars: []};
            byDate.set(date, day);
        }
        if (day.rth && bar.time >= day.rth.openMs && bar.time < day.rth.closeMs) day.bars.push(bar);
    }
    return byDate;
}

/**
 * The first-hour range of a day and its flag. The range is built only from a full first hour: a partial one (the RTH
 * ends before 09:30 CT, the first bar is late, or more than `maxMissing` minutes are missing) gives null.
 */
function firstHourOf(day, maxMissing) {
    const {rth, bars} = day;
    const inHour = bars.filter((b) => b.time < rth.firstHourEndMs);
    const expected = (rth.firstHourEndMs - rth.openMs) / MINUTE_MS;
    let flag = null;
    if (!rth.firstHourComplete) flag = 'early-close';
    else if (inHour.length === 0 || inHour[0].time > rth.openMs) flag = 'late-open';
    else if (expected - inHour.length > maxMissing) flag = 'missing-bars';
    const firstHour = flag === null ? Object.freeze({
        open: inHour[0].open, close: inHour[inHour.length - 1].close,
        high: Math.max(...inHour.map((b) => b.high)), low: Math.min(...inHour.map((b) => b.low)),
        availableFromMs: rth.firstHourEndMs, minutes: inHour.length, expectedMinutes: expected
    }) : null;
    return {firstHour, flag, minutes: inHour.length};
}

/** True when the calendar has the root trading RTH on `date` (not closed, and not ending by 08:30 CT). */
function expectsRth(root, date, calendar) {
    return !calendar.isClosed(date) && rthWindow(root, date, calendar.closeMinuteCt(date)) !== null;
}

/** The weekdays strictly between two trade dates on which the calendar has RTH but the data has none. */
function missingRthBetween(root, priorDate, date, calendar, seen) {
    const out = [];
    for (let ms = parseTradeDate(priorDate) + DAY_MS; ms < parseTradeDate(date); ms += DAY_MS) {
        const d = isoDate(ms);
        const dow = new Date(ms).getUTCDay();
        if (dow !== 0 && dow !== 6 && !seen.has(d) && expectsRth(root, d, calendar)) out.push(d);
    }
    return out;
}

/**
 * One setup record per trade date that has RTH bars, ascending. `priorClose` and `gap` are null on the first
 * such date. `atr` is `atrBefore(date)`, the daily ATR known at the prior session's close, or null.
 * @param {Array<{time,open,high,low,close}>} minuteBars 1-minute bars, `time` the bar start, ascending
 * @param {{root: string, atrBefore: function(string): (number|null), calendar: Object, minGapAtr?: number,
 *   maxMissingMinutes?: number}} options `root` is 'ES' or 'NQ'; `calendar` is a `reconciledCalendar` result for the
 *   same root and data (required: the session closes come from it, and `earlyCloses` is refused);
 *   `maxMissingMinutes` (default 0; a whole number from 0) is how many RTH or first-hour minutes may lack a bar. A
 *   futures run passes the root's value from the product table (`PRODUCTS[root].maxMissingMinutes`)
 * @returns {Array<Object>} `{tradeDate, openTime, open, orderTime, priorTradeDate, priorClose, priorCloseTime,
 *   priorRthMinutes, priorRthExpectedMinutes, gap, gapSkipped, atr, gapDirection, lateOpen, rthMinutes,
 *   rthExpectedMinutes, abbreviated, closeMinuteCt, calendarVerified, firstHour, firstHourFlag, firstHourMinutes}`;
 *   `lateOpen` is true when the first RTH bar starts after 08:35 CT, which leaves `gapDirection` null; `orderTime` is
 *   when a gap market order would fill (the bar after the open bar); `firstHour` is null on a day without a full
 *   first hour; `gapSkipped` is null, 'prior-rth-incomplete', 'prior-close-bar-missing' or 'prior-day-missing' (see
 *   the file header)
 */
function buildSetups(minuteBars, {root, atrBefore, calendar, earlyCloses, minGapAtr = DEFAULT_MIN_GAP_ATR,
    maxMissingMinutes = 0} = {}) {
    if (!hasGapSetups(root)) return [];
    if (earlyCloses !== undefined) throw new TypeError('earlyCloses is not an option: the calendar gives the closes');
    if (!isReconciledCalendar(calendar) || calendar.root !== root) {
        throw new TypeError(`calendar must be a reconciledCalendar result for ${root}`);
    }
    if (typeof atrBefore !== 'function') throw new TypeError('atrBefore must be a function (date) => number|null');
    if (!Number.isInteger(maxMissingMinutes) || maxMissingMinutes < 0) {
        throw new RangeError('maxMissingMinutes must be a whole number of minutes, 0 or more');
    }
    const out = [];
    let prior = null;
    const byDate = rthBarsByDate(root, minuteBars, calendar);
    const seen = new Set([...byDate.entries()].filter(([, day]) => day.bars.length > 0).map(([date]) => date));
    for (const [date, day] of [...byDate.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (day.bars.length === 0) continue;
        const first = day.bars[0];
        const last = day.bars[day.bars.length - 1];
        const atr = atrBefore(date);
        const lateOpen = ctFields(first.time).minute > LATE_OPEN_MINUTE_CT;
        const expected = (day.rth.closeMs - day.rth.openMs) / MINUTE_MS;
        const complete = expected - day.bars.length <= maxMissingMinutes;
        // The prior-close bar is the last minute of the RTH window; a day without it has no prior close, however few
        // minutes it lacks (coordinator ruling 2026-12-08, T28).
        const closeBar = day.bars.length > 0 && last.time === day.rth.closeMs - MINUTE_MS;
        let skipped = null;
        if (prior && !prior.complete) skipped = 'prior-rth-incomplete';
        else if (prior && !prior.closeBar) skipped = 'prior-close-bar-missing';
        else if (prior && missingRthBetween(root, prior.date, date, calendar, seen).length) {
            skipped = 'prior-day-missing';
        }
        const gap = prior && !skipped ? first.open - prior.close : null;
        const hour = firstHourOf(day, maxMissingMinutes);
        const entry = calendar.entry(date);
        const closeMinute = calendar.closeMinuteCt(date);
        out.push(Object.freeze({
            tradeDate: date, openTime: first.time, open: first.open, orderTime: first.time + MINUTE_MS,
            priorTradeDate: prior ? prior.date : null, priorClose: prior ? prior.close : null,
            priorCloseTime: prior ? prior.closeTime : null, priorRthMinutes: prior ? prior.minutes : null,
            priorRthExpectedMinutes: prior ? prior.expected : null, gap, gapSkipped: skipped,
            atr: Number.isFinite(atr) ? atr : null,
            gapDirection: gap === null || lateOpen ? null : classifyGap(gap, atr, minGapAtr), lateOpen,
            rthMinutes: day.bars.length, rthExpectedMinutes: expected, abbreviated: closeMinute < CLOSE_MINUTE_CT,
            closeMinuteCt: closeMinute, calendarVerified: entry ? entry.verified : null,
            firstHour: hour.firstHour, firstHourFlag: hour.flag, firstHourMinutes: hour.minutes
        }));
        prior = {date, close: last.close, closeTime: last.time, minutes: day.bars.length, expected, complete,
            closeBar};
    }
    return out;
}

/** The first-hour range of a setup record as known when a bar starting at `barTime` opens; null before 09:30 CT. */
function firstHourAt(setup, barTime) {
    if (!setup || !setup.firstHour || !(barTime >= setup.firstHour.availableFromMs)) return null;
    return setup.firstHour;
}

/** Rule 5.7: true when a fill at `fillMs` lies at or after 08:30 and before 09:30 CT on its trade date. */
function isFirstHourFill(fillMs) {
    if (!tradeDate(fillMs)) return false;
    const {minute} = ctFields(fillMs);
    return minute >= RTH_OPEN_MINUTE_CT && minute < FIRST_HOUR_END_MINUTE_CT;
}

/**
 * Rule 5.5, the fade of a gap into a zone. A gap up whose open lies inside a supply zone is a sell candidate, a gap
 * down into demand a buy candidate. The side must be allowed by the trade matrix (`allowed.SELL` and `allowed.BUY`,
 * booleans from the caller) and the trend must not be against it: a sell needs DOWN, STRONGDOWN or SIDEWAYS, a buy
 * UP, STRONGUP or SIDEWAYS; any other trend, UNKNOWN included, gives none. Zones are `{zoneType: 'supply'|'demand',
 * proximal, distal}`; the open must lie between the two lines, ends included. Returns the first matching zone.
 * @returns {{side: string, zone: Object, orderTime: number}|null} the market order is placed after the open bar
 */
function gapCandidate(setup, {zones, trend, allowed}) {
    if (!setup || !setup.gapDirection) return null;
    const sell = setup.gapDirection === GAP.UP;
    const side = sell ? SIDE.SELL : SIDE.BUY;
    if (!allowed || allowed[side] !== true) return null;
    if (!(sell ? SELL_TRENDS : BUY_TRENDS).includes(trend)) return null;
    const type = sell ? 'supply' : 'demand';
    const zone = (zones || []).find((z) => z.zoneType === type
        && setup.open >= Math.min(z.proximal, z.distal) && setup.open <= Math.max(z.proximal, z.distal));
    return zone ? {side, zone, orderTime: setup.orderTime} : null;
}

module.exports = {RTH_OPEN_MINUTE_CT, RTH_CLOSE_MINUTE_CT, FIRST_HOUR_END_MINUTE_CT, LATE_OPEN_MINUTE_CT,
    DEFAULT_MIN_GAP_ATR, GAP, SIDE,
    hasGapSetups, rthWindow, dailyAtrBefore, buildSetups, firstHourOf, firstHourAt, isFirstHourFill, gapCandidate};
