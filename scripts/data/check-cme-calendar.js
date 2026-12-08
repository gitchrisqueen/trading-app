#!/usr/bin/env node
/*
 * Checks the CME calendar table (src/backtest/cmecalendar.js) and the ES, NQ and GC specification values
 * (src/backtest/cmecontracts.js, UNIT_OF_MEASURE in cmecontinuous.js) against a converted dataset (issue #435), and
 * the roll anchors (ES and NQ last trading day, gold last trading day and first notice day) against the definitions'
 * expirations and the date of each contract's last bar (issue #499). With `--missing-minutes` it also counts, per root,
 * the full-calendar days by their missing RTH minutes and the days without the prior-close bar, and prints the
 * `maxMissingMinutes` the rule picks (issue #513). That count reads the held contracts' bar times through `loadSeries`
 * (which reads through the guard, before the boundary) and keeps only times. With `--roll-gaps` it reports, per roll,
 * the reference minute the back-adjustment takes its gap from: its time, its distance from the roll, the gap in
 * ticks and the two reference bars' volumes (issue #539). With `--roll-settle` it compares each roll's gap with the
 * final settlement spread of the trade date the roll was decided in and prints ticks only (issue #547): settlements
 * come through `loadFuturesSettlements`, which drops every row dated 2025-12-01 or later while it reads. Since #555 the
 * series takes its roll gaps from those spreads, so the section also prints, per root, how many rolls used the
 * spread and how many fell back to the minute rule (counts only). Its per-roll differences are then 0 by
 * construction (the spread against itself): they show only that the wiring and the fallback count are right. The
 * independent check is printed after them: how many reference-minute gaps are within the root's tolerance of the
 * spread (counts only); the #547 counts in the doc, made under the minute rule, are the same comparison.
 *
 *   node scripts/data/check-cme-calendar.js --data data/cme [--roots ES,NQ,GC] [--missing-minutes] [--roll-gaps]
 *     [--roll-settle]
 *
 * It reads bars only through loadFuturesBars, only before 2025-12-01 00:00 UTC, never with an approval id. Without
 * `--roll-gaps` it uses them only for the time a bar starts; with it, it also reads the volume of the two reference
 * bars of each roll (below), and the close of each reference bar only to take the gap in ticks. It reads
 * definitions.csv rows of contracts that expired before the boundary
 * and uses only tick size, point value, unit, currency and the expiration. A contract's last bar is used only for
 * the trade date it falls on. It prints dates, clock times, names and counts: no price,
 * return, range or setup count, and not the path of the data. Volume is printed only for the two reference bars of a
 * roll (`--roll-gaps`). See docs/research/cme-calendar-check.md.
 *
 * Before it reads a bar it loads the dataset's private calendar overlay (`<data>/calendar-overlay.json`) and checks its
 * salted digest against the records hash file, with the salt of the private records store (`--records-dir`, or
 * FUTURES_RECORDS_DIR; issue #571, docs/cme-sessions.md "Private calendar overlay"); a missing or changed overlay, or
 * no usable store, stops it with its code.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {loadFuturesBars, loadFuturesSettlements, FUTURES_BOUNDARY_MS} = require('../../src/backtest/futuresguard');
const {expectedDayTable, loadCalendarOverlay} = require('../../src/backtest/cmecalendar');
const check = require('../../src/backtest/cmecalendarcheck');
const rolls = require('../../src/backtest/cmerollcheck');
const {firstNoticeDate, loadSeries} = require('../../src/backtest/futuresrun');
const {reconciledCalendar} = require('../../src/backtest/cmecalendar');
const {PRODUCTS} = require('../../src/backtest/cmecontracts');
const rollGap = require('../../src/backtest/cmerollgap');
const settle = require('../../src/backtest/cmerollsettle');
const {sessionBounds} = require('../../src/backtest/cmesessions');

const ROOTS = ['ES', 'NQ', 'GC'];
const BOUNDARY_ISO = new Date(FUTURES_BOUNDARY_MS).toISOString().replace('.000Z', 'Z');
const CHECK_FROM_YEAR = 2018; // holiday tables for the roll rules: the contract month's year, and the year before
const CHECK_TO_YEAR = 2025;
const LAST_TRADE_DATE = '2025-11-30'; // trade date 2025-12-01 starts on Sunday evening: not a whole session
const WARMUP_FROM = '2018-12-01T00:00:00Z'; // the research window's warm-up start; the counts start at WINDOW_FROM
const WINDOW_FROM = '2019-05-01';
const LAST_TRADE_DATE_RTH = '2025-11-28'; // the last whole trade date before the boundary
const HELP = `Usage: node scripts/data/check-cme-calendar.js --data <dir> [--records-dir <dir>] [--roots ES,NQ,GC]
  [--missing-minutes] [--roll-gaps] [--roll-settle]
  --data <dir>         a converted CME dataset (manifest.json, definitions.csv, <ROOT>/<CONTRACT>/)
  --records-dir <dir>  the private records store the calendar overlay is checked against (default FUTURES_RECORDS_DIR)
  --roots <list>       default ${ROOTS.join(',')}
  --missing-minutes    also count, per root, the days by missing RTH minutes and pick maxMissingMinutes
  --roll-gaps          also report, per roll, the reference minute, the gap in ticks and the two reference volumes
  --roll-settle        also compare, per roll, the gap with the final settlement spread (ticks only)
Reads bars before ${BOUNDARY_ISO} only; prints dates, times, names and counts only (and, with --roll-gaps,
each roll's gap in ticks and its two reference volumes).
`;

function parseArgs(argv) {
    const out = {data: null, recordsDir: undefined, roots: ROOTS, missingMinutes: false, rollGaps: false,
        rollSettle: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help') out.help = true;
        else if (a === '--missing-minutes') out.missingMinutes = true;
        else if (a === '--roll-gaps') out.rollGaps = true;
        else if (a === '--roll-settle') out.rollSettle = true;
        else if (a === '--data' || a === '--roots' || a === '--records-dir') {
            const v = argv[++i];
            if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
            if (a === '--data') out.data = v;
            else if (a === '--records-dir') out.recordsDir = v;
            else out.roots = v.split(',');
        } else throw new Error(`unknown argument ${a}`);
    }
    if (out.roots.some((r) => !ROOTS.includes(r))) throw new Error(`--roots must be from ${ROOTS.join(',')}`);
    return out;
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

/**
 * Missing-minute counts per root over the research window (issue #513). The series is the one a run sees (the held
 * contracts, `loadSeries` through the read guard, before 2025-12-01 00:00 UTC); only its bar times are kept.
 */
function missingMinutes({dataset, roots, load, overlay}) {
    const reports = [];
    for (const root of roots) {
        const series = load({dataset, root, from: Date.parse(WARMUP_FROM), to: FUTURES_BOUNDARY_MS});
        const times = Float64Array.from(series.time);
        const calendar = reconciledCalendar(check.sessionsOfTimes(times), root,
            {from: Date.parse(WARMUP_FROM), to: FUTURES_BOUNDARY_MS, overlay});
        reports.push(check.missingMinutesReport({root, times, calendar, fromDate: WINDOW_FROM,
            toDate: LAST_TRADE_DATE_RTH}));
    }
    return check.formatMissingReport(reports);
}

/** The volume of the bar that starts at `timeMs` in a store (binary search on its times), or null when it has none. */
function volumeIn(store, timeMs) {
    let lo = 0;
    let hi = store.length;
    while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (store.time[mid] < timeMs) lo = mid + 1;
        else hi = mid;
    }
    return lo < store.length && store.time[lo] === timeMs ? store.volume[lo] : null;
}

/**
 * Roll gaps per root over the research window (issue #539). The series is the one a run sees (`loadSeries`, through
 * the read guard, before 2025-12-01 00:00 UTC, from the warm-up start: a warm-up roll shifts every later price too).
 * Only each roll's gap in ticks, its reference time and the volumes of its two reference bars are kept: the series'
 * prices are not printed. The volumes are read from the two contracts' stores through `readStore` (the same guard).
 */
function rollGaps({dataset, roots, load, readStore, overlay}) {
    const reports = [];
    for (const root of roots) {
        const range = {from: Date.parse(WARMUP_FROM), to: FUTURES_BOUNDARY_MS};
        const series = load({dataset, root, ...range});
        const calendar = reconciledCalendar(check.sessionsOfTimes(Float64Array.from(series.time)), root,
            {...range, overlay});
        const stores = new Map();
        const volumeAt = (name, timeMs) => {
            if (!stores.has(name)) {
                stores.set(name, readStore({manifestPath: path.join(dataset, root, name, 'manifest.json'),
                    to: BOUNDARY_ISO}));
            }
            return volumeIn(stores.get(name), timeMs);
        };
        reports.push({root, rows: rollGap.rollGapRows({root, rolls: series.rolls, scheduleRolls: series.schedule.rolls,
            tickSize: PRODUCTS[root].tickSize, volumeAt, closeMinuteCt: calendar.closeMinuteCt})});
    }
    return rollGap.formatRollGapReport(reports);
}

/**
 * Roll gap against final settlement spread per root over the research window (issue #547). The series is the one a
 * run sees (`loadSeries`, through the read guard, before 2025-12-01 00:00 UTC). The settlements come from
 * `readSettlements`, which keeps no row dated 2025-12-01 or later. Only ticks reach the report.
 */
function rollSettle({dataset, roots, load, readSettlements}) {
    const settlements = settle.finalSettlementIndex(readSettlements({dataset}));
    const references = [];
    const independent = [];
    const reports = roots.map((root) => {
        const series = load({dataset, root, from: Date.parse(WARMUP_FROM), to: FUTURES_BOUNDARY_MS});
        references.push(rollReferenceLine(root, series.rollReference));
        const c = settle.minuteVsSpreadCounts(series.rolls, root, PRODUCTS[root].tickSize);
        independent.push(`${root}: ${c.settled} rolls with a settlement spread, ${c.within} with the ` +
            `reference-minute gap within ${c.tolerance} ticks of it, ${c.beyond} beyond`);
        return {root, rows: settle.rollSettleRows({root, rolls: series.rolls,
            scheduleRolls: series.schedule.rolls, tickSize: PRODUCTS[root].tickSize,
            openMsOf: (date) => sessionBounds(date).openMs, settlements})};
    });
    return [settle.formatRollSettleReport(reports), '', 'Roll reference of the series (issue #555)',
        ...references, '', BY_CONSTRUCTION, ...independent].join('\n');
}

/** Printed with --roll-settle: why its differences are 0, and where the independent check is (issue #555). */
const BY_CONSTRUCTION = 'Since #555 a roll with both settlements takes its gap from them, so the differences above ' +
    'are 0 by construction: they show only that the wiring and the fallback count are right. The independent check ' +
    'is the reference-minute gap against the spread (counts only):';

/** One count line for a series' roll reference (cmesettleref.js): rolls from the settlement spread and fallbacks. */
function rollReferenceLine(root, reference) {
    if (!reference) return `${root}: every roll uses the minute rule (no settlement reference)`;
    return `${root}: ${reference.rolls} rolls, ${reference.from_settlement} from the final settlement spread ` +
        `(published by ${reference.published_at_ct}, assumed), ${reference.fallbacks} fell back to the minute rule`;
}

function run(argv, write = (s) => process.stdout.write(`${s}\n`), now = () => new Date(), load = loadSeries,
    readStore = loadFuturesBars, readSettlements = loadFuturesSettlements) {
    const args = parseArgs(argv);
    if (args.help) return write(HELP);
    if (!args.data) throw new Error('--data is required');
    const dir = path.resolve(args.data);
    const manifest = fs.readFileSync(path.join(dir, 'manifest.json'));
    // The closes no CME notice gives: the dataset's private overlay, checked before any bar is read (#571)
    const overlay = loadCalendarOverlay(dir, {recordsDir: args.recordsDir});
    const loadChecked = (o) => load(Object.assign({recordsDir: args.recordsDir}, o));
    const definitions = check.parseDefinitions(fs.readFileSync(path.join(dir, 'definitions.csv'), 'utf8'));
    const calendars = [];
    const lastBarDates = {};
    const expired = new Set(definitions.filter((r) => r.expirationMs < FUTURES_BOUNDARY_MS).map((r) => r.symbol));
    for (const root of args.roots) {
        const lists = [];
        for (const name of fs.readdirSync(path.join(dir, root)).sort()) {
            const manifestPath = path.join(dir, root, name, 'manifest.json');
            if (!fs.existsSync(manifestPath)) continue;
            const store = loadFuturesBars({manifestPath, to: BOUNDARY_ISO});
            const sessions = check.sessionsOfTimes(store.time);
            lists.push(sessions);
            if (expired.has(name)) lastBarDates[name] = rolls.lastTradeDateOf(sessions);
        }
        calendars.push(check.calendarReport({root, sessions: check.mergeSessions(lists),
            table: expectedDayTable(2018, 2025, root, overlay), fromDate: '2018-12-01',
            toDate: LAST_TRADE_DATE}));
    }
    const specs = check.specReport({rows: definitions.filter((r) => args.roots.includes(r.root)),
        beforeMs: FUTURES_BOUNDARY_MS});
    const years = [CHECK_FROM_YEAR, CHECK_TO_YEAR];
    const rows = definitions.filter((r) => args.roots.includes(r.root));
    const equities = args.roots.filter((r) => r !== 'GC').map((root) => rolls.equityRollReport({rows, root,
        beforeMs: FUTURES_BOUNDARY_MS, lastBarDates, holidays: rolls.closedDates(root, ...years)}));
    const gold = args.roots.includes('GC') ? rolls.goldRollReport({rows, beforeMs: FUTURES_BOUNDARY_MS,
        lastBarDates, holidays: rolls.holidayDates(...years), firstNotice: firstNoticeDate}) : null;
    const sections = [check.formatReport({calendars, specs, datasetSha256: sha256(manifest),
        ranOn: now().toISOString().slice(0, 10)}), '', rolls.formatRollReport({equities, gold})];
    const common = {dataset: dir, roots: args.roots, load: loadChecked};
    if (args.missingMinutes) sections.push('', missingMinutes(Object.assign({overlay}, common)));
    if (args.rollGaps) sections.push('', rollGaps(Object.assign({readStore, overlay}, common)));
    if (args.rollSettle) sections.push('', rollSettle(Object.assign({readSettlements}, common)));
    return write(sections.join('\n'));
}

if (require.main === module) {
    try {
        run(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`check-cme-calendar: ${error.message}\n`);
        process.exitCode = 1;
    }
}

module.exports = {run, parseArgs, missingMinutes, rollGaps, rollSettle, rollReferenceLine, volumeIn,
    LAST_TRADE_DATE};
