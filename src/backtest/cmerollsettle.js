/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Roll gap against final settlement spread (issue #547, a freeze prerequisite after the roll-gap report of #539).
 * Pure functions: no file or network access, so they run on synthetic fixtures. The CLI is
 * `scripts/data/check-cme-calendar.js --roll-settle`; the method is in
 * docs/research/cme-calendar-check.md (results kept privately, Databento licence).
 *
 * Under #547 each roll of `cmecontinuous.js` took its gap from ONE 1-minute close on each contract (the reference
 * minute); since #555 the series takes it from the final settlement spread below, so this check shows 0 on every roll
 * that has both settlements BY CONSTRUCTION: it then proves only the wiring and the fallback count. The independent
 * minute-against-spread agreement is `minuteVsSpreadCounts` (and the #547 table, made under the minute rule).
 * The exchange publishes one final settlement per contract and trade date. For the
 * trade date of the session the roll was decided in, this module compares the two:
 *   - the minute gap in ticks is the report of #539: OLD close minus NEW close, over the tick size;
 *   - the settlement spread in ticks is on the same side: OLD final settlement minus NEW final settlement, over the
 *     tick size (the coordinator's "new minus old" was aligned to the gap's sign);
 *   - the difference is gap minus spread, and a roll passes when its absolute value is at most the root's tolerance.
 * Settlement time differs from the reference minute (GC settles at 12:30 CT, 1:30 pm ET, ES and NQ at 15:00 CT; the
 * reference minute is the session's last minute, about 3.5 hours later for GC and about 1 hour later for ES and NQ),
 * so some difference is expected and none is adjusted for.
 * A roll with no final settlement for either contract on that trade date is "no settlement" and does not pass.
 * A trade date at or after 2025-12-01 is refused. The rows hold ticks only: no settlement price, no other price.
 */
'use strict';

/** Largest allowed |gap - spread| in ticks per root. Fixed by the coordinator ruling of 2026-12-08. */
const TOLERANCE_TICKS = Object.freeze({GC: 10, ES: 4, NQ: 4});
/** First trade date of the futures holdout (the day of FUTURES_BOUNDARY_MS, 2025-12-01 00:00 UTC). */
const BOUNDARY_DAY = '2025-12-01';
const STATUS = Object.freeze({PASS: 'pass', FAIL: 'fail', NONE: 'no settlement'});

const round6 = (v) => Math.round(v * 1e6) / 1e6;

/**
 * Index of the FINAL settlements: `symbol|date` to price. A row without the final flag (stat_flags bit 0) is ignored.
 * A row at or after the boundary is refused: the reader never returns one.
 * @param {Array<{symbol, sessionDate, price, flags}>} rows
 * @returns {Map<string, number>}
 */
function finalSettlementIndex(rows) {
    const index = new Map();
    for (const r of rows) {
        if (!(r.sessionDate < BOUNDARY_DAY)) {
            throw new RangeError(`a settlement row dated ${r.sessionDate} is at or after ${BOUNDARY_DAY}`);
        }
        if ((r.flags & 1) !== 1) continue;
        index.set(`${r.symbol}|${r.sessionDate}`, r.price);
    }
    return index;
}

/**
 * One row per applied roll.
 * @param {Object} p
 * @param {string} p.root  ES, NQ or GC
 * @param {Array<{atMs, from, to, gap}>} p.rolls  `series.rolls` of `continuousSeries` (gap = old close - new close)
 * @param {Array<{decisionDate, effectiveDate, from}>} p.scheduleRolls  matched to a roll by its open (`atMs`)
 * @param {number} p.tickSize  the root's tick size
 * @param {function(string): number} p.openMsOf  effective date -> the new session's open, epoch ms
 * @param {Map<string, number>} p.settlements  from finalSettlementIndex
 * @returns {Array<{root, effectiveDate, decisionDate, gapTicks, spreadTicks, diffTicks, status}>}
 */
function rollSettleRows({root, rolls, scheduleRolls, tickSize, openMsOf, settlements}) {
    if (!(tickSize > 0)) throw new RangeError('tickSize must be above 0');
    const tolerance = TOLERANCE_TICKS[root];
    if (tolerance === undefined) throw new RangeError(`no tolerance for root ${root}`);
    return rolls.map((r) => {
        const s = scheduleRolls.find((x) => openMsOf(x.effectiveDate) === r.atMs && x.from === r.from);
        if (!s) throw new Error(`no scheduled roll for ${r.from} to ${r.to} at ${new Date(r.atMs).toISOString()}`);
        if (!(s.decisionDate < BOUNDARY_DAY)) {
            throw new RangeError(`the roll decided on ${s.decisionDate} is at or after ${BOUNDARY_DAY}`);
        }
        const gapTicks = round6(r.gap / tickSize);
        const oldPrice = settlements.get(`${r.from}|${s.decisionDate}`);
        const newPrice = settlements.get(`${r.to}|${s.decisionDate}`);
        const base = {root, effectiveDate: s.effectiveDate, decisionDate: s.decisionDate, gapTicks};
        if (oldPrice === undefined || newPrice === undefined) {
            return {...base, spreadTicks: null, diffTicks: null, status: STATUS.NONE};
        }
        const spreadTicks = round6((oldPrice - newPrice) / tickSize);
        const diffTicks = round6(gapTicks - spreadTicks);
        return {...base, spreadTicks, diffTicks, status: Math.abs(diffTicks) <= tolerance ? STATUS.PASS : STATUS.FAIL};
    });
}

const median = (sorted) => {
    const n = sorted.length;
    if (n === 0) return null;
    return n % 2 === 1 ? sorted[(n - 1) / 2] : round6((sorted[n / 2 - 1] + sorted[n / 2]) / 2);
};

/**
 * Counts over the rows of one root. `maxAbsDiff` and `medianAbsDiff` are over the rolls that have both settlements,
 * of the absolute difference in ticks. `pass` is true only when every roll passes (a missing settlement does not).
 */
function rollSettleCounts(rows, root) {
    const abs = rows.filter((r) => r.diffTicks !== null).map((r) => Math.abs(r.diffTicks)).sort((a, b) => a - b);
    const count = (status) => rows.filter((r) => r.status === status).length;
    return {root, tolerance: TOLERANCE_TICKS[root], rolls: rows.length, passed: count(STATUS.PASS),
        failed: count(STATUS.FAIL), noSettlement: count(STATUS.NONE),
        maxAbsDiff: abs.length > 0 ? abs[abs.length - 1] : null, medianAbsDiff: median(abs),
        pass: rows.length > 0 && count(STATUS.PASS) === rows.length};
}

/**
 * Since #555 a roll that has both settlements takes its gap from them, so `rollSettleRows` compares the spread with
 * itself (0 by construction). The independent check of #547 lives on here: over the rolls whose gap came from the
 * settlements (`gapSource: 'given'`, `minuteGap` kept), how many reference-minute gaps are within the root's tolerance
 * of the spread. Counts only.
 * @returns {{root, tolerance, settled: number, within: number, beyond: number}}
 */
function minuteVsSpreadCounts(rolls, root, tickSize) {
    if (!(tickSize > 0)) throw new RangeError('tickSize must be above 0');
    const tolerance = TOLERANCE_TICKS[root];
    if (tolerance === undefined) throw new RangeError(`no tolerance for root ${root}`);
    const settled = rolls.filter((r) => r.gapSource === 'given' && Number.isFinite(r.minuteGap));
    const within = settled.filter((r) => Math.abs(round6((r.minuteGap - r.gap) / tickSize)) <= tolerance).length;
    return {root, tolerance, settled: settled.length, within, beyond: settled.length - within};
}

const num = (v) => (v === null ? 'none' : String(v));

/** Markdown for the rows of several roots: one count line and one table per root. */
function formatRollSettleReport(reports) {
    const out = ['Roll gap against final settlement spread (gap = old close minus new close over the tick size; ' +
        'spread = old final settlement minus new final settlement over the tick size; difference = gap minus ' +
        'spread; all in ticks)', ''];
    for (const {root, rows} of reports) {
        const c = rollSettleCounts(rows, root);
        out.push(`${root}: ${c.rolls} rolls, tolerance ${c.tolerance} ticks, ${c.passed} pass, ${c.failed} fail, ` +
            `${c.noSettlement} with no settlement, max |difference| ${num(c.maxAbsDiff)}, median |difference| ` +
            `${num(c.medianAbsDiff)}, ${c.pass ? 'PASS' : 'NOT PASSED'}`, '',
            '| Root | Roll date | Trade date | Gap (ticks) | Settlement spread (ticks) | Difference (ticks) | Result |',
            '|---|---|---|---|---|---|---|');
        for (const r of rows) {
            out.push(`| ${r.root} | ${r.effectiveDate} | ${r.decisionDate} | ${r.gapTicks} | ${num(r.spreadTicks)} | ` +
                `${num(r.diffTicks)} | ${r.status} |`);
        }
        out.push('');
    }
    return out.join('\n').trimEnd();
}

module.exports = {TOLERANCE_TICKS, BOUNDARY_DAY, STATUS, finalSettlementIndex, rollSettleRows, rollSettleCounts,
    minuteVsSpreadCounts, formatRollSettleReport};
