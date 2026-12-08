/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The roll-gap report of the CME continuous series (issue #539; the CME side of #431). Pure functions: no file or
 * network access, so they run on synthetic fixtures. The CLI is `scripts/data/check-cme-calendar.js --roll-gaps`; the
 * method is in docs/research/cme-calendar-check.md (results kept privately, Databento licence).
 *
 * Each roll of `cmecontinuous.js` takes its gap from ONE 1-minute close on each contract, the reference minute (the
 * last minute both contracts have a bar before the new session opens, `backadjust.js`). A thin or stale bar there
 * shifts every later adjusted price by the same amount. This module reports, per roll, how good that minute was:
 *   - when it was, and how far before the roll;
 *   - how far before the last minute of the session the roll was decided in (`minutesBeforeClose`): a liquid
 *     reference is the closing minute, so a larger number means a stale one (a weekend or a halt does not count,
 *     only the distance to the last minute that session traded);
 *   - the gap in ticks (old close minus new close, over the tick size), and the two reference bars' volumes.
 * It prints no price, return, range, zone or setup count, and none of the series' prices.
 */
'use strict';

const {sessionBounds} = require('./cmesessions');

const MINUTE_MS = 60000;
/**
 * A reference minute is stale when it is more than this many minutes before the last minute of the decision
 * session. Fixed (coordinator brief, 2026-12-08) before any count was read.
 */
const STALE_MINUTES = 5;

/**
 * One row per applied roll.
 * @param {Object} p
 * @param {string} p.root  ES, NQ or GC
 * @param {Array<{atMs, from, to, refTimeMs, gap}>} p.rolls  `series.rolls` of `continuousSeries`
 * @param {Array<{decisionDate, effectiveDate}>} p.scheduleRolls  `schedule.rolls` (matched to a roll by its open)
 * @param {number} p.tickSize  the root's tick size, from cmecontracts.js
 * @param {function(string, number): (number|null)} p.volumeAt  (contract, bar time) -> volume, null when no bar
 * @param {function(string): number} p.closeMinuteCt  decision date -> CT minute of its session close
 * @returns {Array<Object>}
 */
function rollGapRows({root, rolls, scheduleRolls, tickSize, volumeAt, closeMinuteCt}) {
    if (!(tickSize > 0)) throw new RangeError('tickSize must be above 0');
    return rolls.map((r) => {
        const s = scheduleRolls.find((x) => sessionBounds(x.effectiveDate).openMs === r.atMs && x.from === r.from);
        if (!s) throw new Error(`no scheduled roll for ${r.from} to ${r.to} at ${new Date(r.atMs).toISOString()}`);
        const lastMinuteMs = sessionBounds(s.decisionDate, closeMinuteCt(s.decisionDate)).closeMs - MINUTE_MS;
        return {root, from: r.from, to: r.to, effectiveDate: s.effectiveDate, decisionDate: s.decisionDate,
            refTimeMs: r.refTimeMs, minutesBeforeRoll: (r.atMs - r.refTimeMs) / MINUTE_MS,
            minutesBeforeClose: (lastMinuteMs - r.refTimeMs) / MINUTE_MS,
            // the reference minute's own gap, also when the settlement rule set the series' gap (issue #555)
            gapTicks: Math.round((r.minuteGap !== undefined ? r.minuteGap : r.gap) / tickSize * 1e6) / 1e6,
            fromVolume: volumeAt(r.from, r.refTimeMs), toVolume: volumeAt(r.to, r.refTimeMs)};
    });
}

const noVolume = (v) => v === null || v === undefined || !(v > 0);

/** Counts over the rows of one root (a missing bar counts as zero volume). */
function rollGapCounts(rows, staleMinutes = STALE_MINUTES) {
    const zeroVolume = rows.filter((r) => noVolume(r.fromVolume) || noVolume(r.toVolume)).length;
    return {rolls: rows.length, zeroVolume,
        stale: rows.filter((r) => r.minutesBeforeClose > staleMinutes).length,
        gapNotWholeTicks: rows.filter((r) => !Number.isInteger(r.gapTicks)).length};
}

const iso = (ms) => new Date(ms).toISOString().replace(':00.000Z', 'Z');
const num = (v) => (v === null || v === undefined ? 'none' : String(v));

/** Markdown for the rows of several roots: one table and one count line per root. */
function formatRollGapReport(reports, staleMinutes = STALE_MINUTES) {
    const out = [`Roll gaps (a reference minute is stale when it is more than ${staleMinutes} minutes before ` +
        'the last minute of the session the roll was decided in)', ''];
    for (const {root, rows} of reports) {
        const c = rollGapCounts(rows, staleMinutes);
        out.push(`${root}: ${c.rolls} rolls, ${c.zeroVolume} with a zero-volume reference bar, ${c.stale} stale, ` +
            `${c.gapNotWholeTicks} with a gap that is not a whole number of ticks`, '',
            '| Roll date | From to | Reference minute (UTC) | Minutes before the roll | Minutes before the close | ' +
            'Gap (ticks) | Old volume | New volume |', '|---|---|---|---|---|---|---|---|');
        for (const r of rows) {
            out.push(`| ${r.effectiveDate} | ${r.from} to ${r.to} | ${iso(r.refTimeMs)} | ${r.minutesBeforeRoll} | ` +
                `${r.minutesBeforeClose} | ${r.gapTicks} | ${num(r.fromVolume)} | ${num(r.toVolume)} |`);
        }
        out.push('');
    }
    return out.join('\n').trimEnd();
}

module.exports = {STALE_MINUTES, rollGapRows, rollGapCounts, formatRollGapReport};
