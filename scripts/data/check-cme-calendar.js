#!/usr/bin/env node
/*
 * Checks the CME calendar table (src/backtest/cmecalendar.js) and the ES, NQ and GC specification values
 * (src/backtest/cmecontracts.js, UNIT_OF_MEASURE in cmecontinuous.js) against a converted dataset (issue #435), and
 * the roll anchors (ES and NQ last trading day, gold last trading day and first notice day) against the definitions'
 * expirations and the date of each contract's last bar (issue #499).
 *
 *   node scripts/data/check-cme-calendar.js --data data/cme [--roots ES,NQ,GC]
 *
 * It reads bars only through loadFuturesBars, only before 2025-12-01 00:00 UTC, never with an approval id, and uses
 * them only for the time a bar starts. It reads definitions.csv rows of contracts that expired before the boundary
 * and uses only tick size, point value, unit, currency and the expiration. A contract's last bar is used only for
 * the trade date it falls on. It prints dates, clock times, names and counts: no price,
 * return, range, volume or setup count, and not the path of the data. See docs/research/cme-calendar-check.md.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {loadFuturesBars, FUTURES_BOUNDARY_MS} = require('../../src/backtest/futuresguard');
const {expectedDayTable} = require('../../src/backtest/cmecalendar');
const check = require('../../src/backtest/cmecalendarcheck');
const rolls = require('../../src/backtest/cmerollcheck');
const {firstNoticeDate} = require('../../src/backtest/futuresrun');

const ROOTS = ['ES', 'NQ', 'GC'];
const BOUNDARY_ISO = new Date(FUTURES_BOUNDARY_MS).toISOString().replace('.000Z', 'Z');
const CHECK_FROM_YEAR = 2018; // holiday tables for the roll rules: the contract month's year, and the year before
const CHECK_TO_YEAR = 2025;
const LAST_TRADE_DATE = '2025-11-30'; // trade date 2025-12-01 starts on Sunday evening: not a whole session
const HELP = `Usage: node scripts/data/check-cme-calendar.js --data <dir> [--roots ES,NQ,GC]
  --data <dir>    a converted CME dataset (manifest.json, definitions.csv, <ROOT>/<CONTRACT>/)
  --roots <list>  default ${ROOTS.join(',')}
Reads bars before ${BOUNDARY_ISO} only; prints dates, times, names and counts only.
`;

function parseArgs(argv) {
    const out = {data: null, roots: ROOTS};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--help') out.help = true;
        else if (a === '--data' || a === '--roots') {
            const v = argv[++i];
            if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
            if (a === '--data') out.data = v;
            else out.roots = v.split(',');
        } else throw new Error(`unknown argument ${a}`);
    }
    if (out.roots.some((r) => !ROOTS.includes(r))) throw new Error(`--roots must be from ${ROOTS.join(',')}`);
    return out;
}

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function run(argv, write = (s) => process.stdout.write(`${s}\n`), now = () => new Date()) {
    const args = parseArgs(argv);
    if (args.help) return write(HELP);
    if (!args.data) throw new Error('--data is required');
    const dir = path.resolve(args.data);
    const manifest = fs.readFileSync(path.join(dir, 'manifest.json'));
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
            table: expectedDayTable(2018, 2025, root), fromDate: '2018-12-01',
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
    return write([check.formatReport({calendars, specs, datasetSha256: sha256(manifest),
        ranOn: now().toISOString().slice(0, 10)}), '', rolls.formatRollReport({equities, gold})].join('\n'));
}

if (require.main === module) {
    try {
        run(process.argv.slice(2));
    } catch (error) {
        process.stderr.write(`check-cme-calendar: ${error.message}\n`);
        process.exitCode = 1;
    }
}

module.exports = {run, parseArgs, LAST_TRADE_DATE};
