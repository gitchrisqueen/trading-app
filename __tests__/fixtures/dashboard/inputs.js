/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * Synthetic inputs of the dashboard exporter (issue #531): a real carry paper ledger written by the evaluation tests'
 * runner stand-in on synthetic prices and funding, a watcher status file, a testnet order log and an issue #418 body.
 * Every value is made up; none comes from a running test.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const sim = require('../forward/carry-sim');
const ledgerLib = require('../../../src/forward/ledger');
const {sha256} = require('../../../src/dashboard/leak');

const {DAY, MIN, POINT0_MS: P0} = sim;
const POINT0 = {point0Ms: P0, point0: new Date(P0).toISOString(), attemptId: 'a1', commit: 'a'.repeat(40),
    configSha256: 'b'.repeat(64), startingEquityBtc: 1, approvalId: ledgerLib.APPROVAL_ID, schema: 1};
/** Funding that makes the rule go short after day 2 and stay short. */
const rate = (h) => ((h - P0) / DAY > 2 ? 0.00002 : 0);

const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z';

/** The watcher's status file (carry-fwd-watch-status/1), healthy, as of `nowMs`. */
function watchStatus(nowMs, extra = {}) {
    return Object.assign({schema: 'carry-fwd-watch-status/1', checked_at: iso(nowMs - 20 * MIN),
        unit: 'carry-fwd-paper.service', unit_active: true, inactive_reason: null,
        systemd: {ActiveState: 'active', SubState: 'running', Result: 'success', ExecMainStatus: 0, NRestarts: 0},
        last_heartbeat: iso(nowMs - 35 * MIN), status_line_today: true, missed_points: 0, last_missed_point: null,
        snapshot_age_hours: 0.6, stopped: null, last_position_usd: -300, failing_checks: [], stood_down: false,
        journal_cursor: null}, extra);
}

/** The carry shadow's order log lines for `days` days from point 0: a sell on day 3, holds after it. */
function orderLog(days) {
    const lines = [];
    for (let d = 0; d < days; d++) {
        const p = P0 + d * DAY;
        const trade = d === 3;
        if (trade) {
            lines.push({atMs: p + 70000, account: 'carry', kind: 'order_sent', source: 'call', action: 'place',
                instrument: 'BTC-PERPETUAL', label: 'carry-shadow', side: 'sell', type: 'market', amount: 120});
            lines.push({atMs: p + 71000, account: 'carry', kind: 'fill', source: 'channel', instrument: 'BTC-PERPETUAL',
                label: 'carry-shadow', side: 'sell', type: 'market', amount: 120, state: 'filled', filled_amount: 120,
                average_price: 30000});
        }
        lines.push({atMs: p + 100000, account: 'carry', kind: 'status', source: 'carry-shadow', mode: 'orders',
            point_ms: p, outcome: trade ? 'filled' : 'hold', position: d >= 3 ? -120 : 0, target: d >= 3 ? -120 : 0,
            equity_btc: 0.004});
    }
    return lines;
}

const ISSUE_BODY = ['Intro line.', '', '## Sub-issues', '- [x] #419 T28a: rules spec (docs)',
    '- [ ] #420 T28b: **pre-registration** of the `futures` test', '- [ ] #425 T28g: run the test'].join('\n');

/**
 * Write the four inputs under `dir` (a fresh 0700 folder) for an attempt with `days` daily decisions, still running,
 * read at 08:35 UTC on the day of its last decision.
 * @returns {{paperLedger: string, watchStatus: string, testnetLog: string, issue418: string, denylist: string,
 *          nowMs: number}}
 */
function writeInputs(dir, {days = 12} = {}) {
    const nowMs = P0 + (days - 1) * DAY + 35 * MIN;
    const state = path.join(dir, 'paper');
    const led = ledgerLib.createLedger({dir: state, point0: POINT0});
    const data = sim.makeData({startMs: P0 - 8 * DAY, endMs: P0 + days * DAY, price: sim.wave, rate});
    sim.simulate({append: (k, r) => led.append(k, r), data, days, stop: {cause: null, afterDays: days}});
    const files = {paperLedger: path.join(state, 'ledger.jsonl'), watchStatus: path.join(dir, 'watch.json'),
        testnetLog: path.join(dir, 'orders.jsonl'), issue418: path.join(dir, 'issue418.json'),
        denylist: path.join(dir, 'deny.sha256'), nowMs};
    fs.writeFileSync(files.watchStatus, JSON.stringify(watchStatus(nowMs)));
    fs.writeFileSync(files.testnetLog, orderLog(days).map((l) => JSON.stringify(l) + '\n').join(''));
    fs.writeFileSync(files.issue418, JSON.stringify({body: ISSUE_BODY}));
    // One made-up term: the exporter refuses a denylist with none.
    fs.writeFileSync(files.denylist, `# synthetic denylist\n${sha256('opsbrain')}\n`);
    return files;
}

/** The exporter's arguments for `files`, writing to `out`. */
const argsFor = (files, out) => ['--paper-ledger', files.paperLedger, '--watch-status', files.watchStatus,
    '--testnet-log', files.testnetLog, '--issue418-json', files.issue418, '--denylist', files.denylist,
    '--out', out, '--now', new Date(files.nowMs).toISOString()];

module.exports = {writeInputs, argsFor, watchStatus, orderLog, POINT0, ISSUE_BODY, P0, DAY, MIN};
