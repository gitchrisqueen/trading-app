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
 * The strategy reads the setups through `buildSetups` (one record per trade date), `gapCandidate` (the fade of rule
 * 5.5), `firstHourAt` (the range, gated by time) and `isFirstHourFill` (rule 5.7). Scoring, the 8-point test, the
 * resting-limit check and every order stay with the `ota` mode; nothing here places or sizes an order.
 */
'use strict';

const {ctFields, ctToUtc, tradeDate, parseTradeDate, sessionBounds, CLOSE_MINUTE_CT} = require('./cmesessions');
const candles = require('../engine/candles');

const MINUTE_MS = 60000;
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

/** Group the 1-minute bars by trade date, keeping only those inside the RTH window of that date. */
function rthBarsByDate(root, minuteBars, earlyCloses) {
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
            day = {rth: rthWindow(root, date, earlyCloses[date]), bars: []};
            byDate.set(date, day);
        }
        if (day.rth && bar.time >= day.rth.openMs && bar.time < day.rth.closeMs) day.bars.push(bar);
    }
    return byDate;
}

function firstHourOf(day) {
    const {rth, bars} = day;
    const inHour = bars.filter((b) => b.time < rth.firstHourEndMs);
    if (!rth.firstHourComplete || inHour.length === 0) return null;
    return Object.freeze({
        open: inHour[0].open, close: inHour[inHour.length - 1].close,
        high: Math.max(...inHour.map((b) => b.high)), low: Math.min(...inHour.map((b) => b.low)),
        availableFromMs: rth.firstHourEndMs, minutes: inHour.length, expectedMinutes: 60
    });
}

/**
 * One setup record per trade date that has RTH bars, ascending. `priorClose` and `gap` are null on the first
 * such date. `atr` is `atrBefore(date)`, the daily ATR known at the prior session's close, or null.
 * @param {Array<{time,open,high,low,close}>} minuteBars 1-minute bars, `time` the bar start, ascending
 * @param {{root: string, atrBefore: function(string): (number|null), earlyCloses?: Object<string, number>,
 *   minGapAtr?: number}} options `root` is 'ES' or 'NQ'; `earlyCloses` maps a trade date to its close as a CT minute
 * @returns {Array<Object>} `{tradeDate, openTime, open, orderTime, priorTradeDate, priorClose, gap, atr, gapDirection,
 *   lateOpen, firstHour}`; `lateOpen` is true when the first RTH bar starts after 08:35 CT, which leaves
 *   `gapDirection` null; `orderTime` is when a gap market order would fill (the bar after the open bar), `firstHour`
 *   is null on a day without a full first hour
 */
function buildSetups(minuteBars, {root, atrBefore, earlyCloses = {}, minGapAtr = DEFAULT_MIN_GAP_ATR} = {}) {
    if (!hasGapSetups(root)) return [];
    if (typeof atrBefore !== 'function') throw new TypeError('atrBefore must be a function (date) => number|null');
    const out = [];
    let prior = null;
    for (const [date, day] of [...rthBarsByDate(root, minuteBars, earlyCloses).entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        if (day.bars.length === 0) continue;
        const first = day.bars[0];
        const last = day.bars[day.bars.length - 1];
        const atr = atrBefore(date);
        const lateOpen = ctFields(first.time).minute > LATE_OPEN_MINUTE_CT;
        const gap = prior ? first.open - prior.close : null;
        out.push(Object.freeze({
            tradeDate: date, openTime: first.time, open: first.open, orderTime: first.time + MINUTE_MS,
            priorTradeDate: prior ? prior.date : null, priorClose: prior ? prior.close : null, gap,
            atr: Number.isFinite(atr) ? atr : null,
            gapDirection: gap === null || lateOpen ? null : classifyGap(gap, atr, minGapAtr), lateOpen,
            firstHour: firstHourOf(day)
        }));
        prior = {date, close: last.close};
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
    hasGapSetups, rthWindow, dailyAtrBefore, buildSetups, firstHourAt, isFirstHourFill, gapCandidate};
