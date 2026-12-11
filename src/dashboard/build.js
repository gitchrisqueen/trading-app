/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The public dashboard's data (issue #531; schema `trading-app-dashboard/1`, the contract in #530; docs/dashboard.md).
 * `buildDashboard` turns what the exporter read into one `dashboard.json` object. Pure: no I/O, no clock, no network.
 *
 * Each input is `{value}` when it was read, or `{missing: true}` / `{error: <code>}` when it was not; every such input
 * becomes an explained empty state, never a crash. The carry paper figures come from the ledger's records through the
 * merged paper-account module (src/forward/paperaccount.js), imported, never copied: every paper fill is booked again
 * with `applyFill` and every snapshot is valued again with `snapshotOf`, at the snapshot's own mark and funding. A
 * snapshot whose recomputed equity differs from the one the runner logged is reported (`ledger_check`). Nothing here
 * judges the test: it shows no pass or fail, and no early verdict (section 5.2 of the pre-registration). The one
 * verdict it carries is the futures test's word, from the reviewed constant in src/dashboard/t28verdict.js.
 */

'use strict';

const pa = require('../forward/paperaccount');
const carry = require('../strategies/carry');
const {findLeaks} = require('./leak');
const {checklistLines, labelOf} = require('./t28titles');
const {T28_VERDICT, verdictWord} = require('./t28verdict');

const SCHEMA = 'trading-app-dashboard/1';
const DAY_MS = 86400000;
const HOUR_MS = 3600000;
const POINT_OFFSET_MS = 8 * HOUR_MS;
/** Section 3.1 of docs/go-no-go/forward-test-carry-testnet.md: at least 56 days, capped at 182. */
const MIN_DAYS = 56;
const CAP_DAYS = 182;
/** The exports run at 08:35 and 20:35 UTC (#530), after the 07:50-08:15 decision window. */
const EXPORT_TIMES_MS = [8 * HOUR_MS + 35 * 60000, 20 * HOUR_MS + 35 * 60000];
const PAPER_NOTE = 'Judged once at the end; no early stop for success.';
const TESTNET_NOTE = 'Tests the order path, not the strategy.';
/** Ruling on licensed market data: T28 numbers stay private; the page shows only the final verdict word. */
const T28_NOTE = 'This test uses licensed market data, so its numbers stay private. When it ends, this page shows ' +
    'only the verdict: passed or failed.';
/** Once the T28 verdict is set: the only line about the test besides the verdict word. */
const T28_ENDED_NOTE = 'This test uses licensed market data, so its numbers stay private.';
/** Once the T28 verdict is set, an unfinished step shows as this, never as its label. */
const T28_NOT_RUN = 'Not run: the test ended';
/** carry-shadow STATUS outcomes that are fine (docs/carry-shadow.md); any other outcome needs a look. */
const QUIET_OUTCOMES = ['filled', 'hold', 'skip'];
const ORDER_STATES = {fill: 'filled', order_refused: 'refused', cancel: 'cancelled'};
const MAX_ORDERS = 50;
const REPO = 'https://github.com/gitchrisqueen/trading-app';
const PAST_RESULTS = Object.freeze([
    {title: 'Futures supply-and-demand test (T28): failed',
        summary: 'The last supply/demand test, on futures, failed; supply/demand work has stopped. Numbers stay ' +
            'private under the data licence.',
        link: `${REPO}/blob/master/docs/reports/2026-12-10-t28-futures-results.md`},
    {title: 'Go/no-go verdict (backtest, 2026-12-05)',
        summary: 'The documented supply-and-demand strategy was not shown to be profitable: it made no trades out of ' +
            'sample. The funding-carry benchmark passed out of sample and on the holdout year, which is a reason to ' +
            'run the forward test, not to trade real money.',
        link: `${REPO}/blob/master/docs/reports/2026-12-05-go-no-go-verdict.md`},
    {title: 'Carry forward test pre-registration',
        summary: 'The rules, length, stop limits and pass bar of the carry paper test, fixed before it started.',
        link: `${REPO}/blob/master/docs/go-no-go/forward-test-carry-testnet.md`},
]);

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 19) + 'Z' : null);
const day = (ms) => new Date(ms).toISOString().slice(0, 10);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const nextPoint = (ms) => Math.floor((ms - POINT_OFFSET_MS) / DAY_MS) * DAY_MS + POINT_OFFSET_MS + DAY_MS;
const unread = (input, what) => (input.missing ? `The ${what} does not exist yet.` :
    `The ${what} could not be read (${input.error}).`);

/** The next scheduled export after `nowMs`. */
function nextUpdate(nowMs) {
    const start = Math.floor(nowMs / DAY_MS) * DAY_MS;
    const times = EXPORT_TIMES_MS.map((t) => start + t).concat(start + DAY_MS + EXPORT_TIMES_MS[0]);
    return times.find((t) => t > nowMs);
}

/** Free text (an exchange reason, a checklist label): one plain line, or withheld when it holds a leak. */
function safeText(text, max, denyHashes = []) {
    const line = String(text).replace(/`|\*\*/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
    return findLeaks(line, {denyHashes}).length ? '(withheld)' : line;
}

/** The carry paper section and its overview card from the ledger records and the watcher status. */
function carryPaper(ledger, watch, nowMs, clean) {
    const card = {id: 'carry-paper', title: 'Carry paper test', judged: true, status: 'unknown', status_note: '',
        last_update: null, next_event: null};
    const watcher = watch.value ? {unit_active: watch.value.unit_active, inactive_reason: watch.value.inactive_reason,
        last_heartbeat: watch.value.last_heartbeat, stopped: watch.value.stopped,
        checked_at: watch.value.checked_at, failing_checks: watch.value.failing_checks.slice()} :
        {unit_active: null, inactive_reason: null, last_heartbeat: null, stopped: null, checked_at: null,
            failing_checks: [], note: unread(watch, 'watcher status file')};
    const section = {point0: null, min_days: MIN_DAYS, earliest_end: null, cap: null, days_run: 0, days_decided: 0,
        days_missed: 0, signal: {annualised: null, entry_threshold: carry.resolveParams({}).entryThresholdAnnualised,
            exit_threshold: carry.resolveParams({}).exitThresholdAnnualised, coverage: null},
        position: {state: 'flat', usd: 0}, equity: [], totals: {fills: 0, funding_btc: 0, fees_btc: 0}, watcher,
        ledger_check: 'not run', note: PAPER_NOTE};
    if (!ledger.value) {
        card.status_note = unread(ledger, 'paper ledger');
        return {card, section};
    }
    const {point0, lines} = ledger.value;
    const of = (kind) => lines.filter((l) => l.kind === kind);
    const p0 = point0.point0Ms;
    Object.assign(section, {point0: iso(p0), earliest_end: day(p0 + MIN_DAYS * DAY_MS),
        cap: day(p0 + CAP_DAYS * DAY_MS)});
    const stopped = of('stopped')[0] || null;
    const until = stopped ? Math.min(stopped.atMs, nowMs) : nowMs;
    section.days_run = Math.max(0, Math.floor((until - p0) / DAY_MS));
    const decisions = of('decision');
    const decided = new Set(decisions.map((d) => d.pointMs));
    section.days_decided = decided.size;
    section.days_missed = new Set(of('alert').filter((a) => a.code === 'read-failed' && a.pointMs !== null &&
        !decided.has(a.pointMs)).map((a) => a.pointMs)).size;
    const last = decisions[decisions.length - 1];
    if (last) {
        Object.assign(section.signal, {annualised: num(last.annualisedFunding), coverage: num(last.coverage),
            at: iso(last.pointMs)});
    }
    // Book every fill again and value every snapshot again, both with the paper-account module, in ledger order.
    let account = pa.newAccount(point0.startingEquityBtc);
    let mismatches = 0;
    try {
        for (const line of lines) {
            if (line.kind === 'paperFill') {
                account = pa.applyFill(account, {side: line.side, amountUsd: line.amount, cause: line.cause,
                    bar: {time_ms: line.barMs, open: line.open}}).account;
            } else if (line.kind === 'snapshot') {
                const valued = pa.snapshotOf(Object.assign({}, account, {fundingBtcCum: line.fundingBtcCum}),
                    {markPrice: line.markPrice, markBarMs: line.markBarMs});
                if (Math.abs(valued.equityBtc - line.equityBtc) > 1e-9 || valued.positionUsd !== line.positionUsd) {
                    mismatches += 1;
                }
                section.equity.push({t: iso(line.pointMs === null ? line.atMs : line.pointMs), btc: valued.equityBtc,
                    usd: valued.equityUsd});
                section.totals.funding_btc = line.fundingBtcCum;
            }
        }
        section.ledger_check = mismatches ? `${mismatches} snapshot(s) differ from the paper-account module` :
            section.equity.length ? 'agrees' : 'no snapshot yet';
        section.position = {state: account.positionUsd < 0 ? 'short' : 'flat', usd: account.positionUsd};
        section.totals.fees_btc = account.feesBtcCum;
    } catch (err) {
        section.ledger_check = `could not be recomputed: ${clean(err.message, 120)}`;
        section.position = {state: null, usd: null};
        section.totals.fees_btc = null;
    }
    section.totals.fills = of('paperFill').length;
    card.last_update = iso(Math.max(...lines.filter((l) => num(l.atMs) !== null).map((l) => l.atMs), -Infinity));
    if (stopped) {
        card.status = stopped.cause === 'end' ? 'ended' : 'stopped';
        card.status_note = stopped.cause === 'end' ?
            'The test reached its end point; the evaluation gives the verdict.' :
            `The runner stopped (cause ${stopped.cause}); the attempt is over and is not judged here.`;
    } else if (nowMs < p0) {
        Object.assign(card, {status: 'waiting',
            status_note: 'The test starts at point 0; no decision is made before it.',
            next_event: {at: iso(p0), what: 'point 0, the first daily decision'}});
    } else {
        const failing = watcher.failing_checks.length ?
            `Running; the watcher reports a failing check (${watcher.failing_checks.join(', ')}).` : null;
        Object.assign(card, {status: 'running',
            status_note: failing || 'Running; one decision a day at 08:00 UTC, judged only at the end.',
            next_event: {at: iso(nextPoint(nowMs)), what: 'next daily decision'}});
    }
    return {card, section};
}

/** The carry testnet account from its order log: the newest STATUS line, the orders, and the lines that need a look. */
function carryTestnet(log, nowMs, clean) {
    const card = {id: 'carry-testnet', title: 'Carry testnet account', judged: false, status: 'unknown',
        status_note: '', last_update: null, next_event: null};
    const section = {unjudged: true, note: TESTNET_NOTE, last_status: null, orders: [], alerts_24h: 0};
    if (!log.value) {
        card.status_note = unread(log, 'testnet order log');
        return {card, section};
    }
    const lines = log.value.filter((l) => num(l.atMs) !== null);
    const status = lines.filter((l) => l.kind === 'status').pop();
    if (status) {
        section.last_status = {at: iso(status.atMs), point: iso(status.point_ms), mode: clean(status.mode, 20),
            outcome: clean(status.outcome, 20), position_usd: num(status.position), target_usd: num(status.target),
            equity_btc: num(status.equity_btc)};
    }
    section.orders = lines.filter((l) => ORDER_STATES[l.kind]).slice(-MAX_ORDERS).map((l) => ({at: iso(l.atMs),
        side: l.side === 'buy' || l.side === 'sell' ? l.side : null,
        amount_usd: num(l.kind === 'fill' ? l.filled_amount : l.amount), state: ORDER_STATES[l.kind],
        reason: l.reason === undefined || l.reason === null ? null : clean(l.reason, 120)}));
    section.alerts_24h = lines.filter((l) => l.atMs > nowMs - DAY_MS && (l.kind === 'order_refused' ||
        (l.kind === 'status' && !QUIET_OUTCOMES.includes(l.outcome)))).length;
    card.last_update = lines.length ? iso(lines[lines.length - 1].atMs) : null;
    if (!status) {
        card.status = 'waiting';
        card.status_note = 'No daily STATUS line is logged yet.';
    } else if (nowMs - status.atMs > 26 * HOUR_MS) {
        card.status_note = 'No daily STATUS line in the last 26 hours.';
    } else {
        card.status = 'running';
        card.status_note = `Last daily outcome: ${section.last_status.outcome}. Unjudged: it tests the order path.`;
    }
    if (card.status !== 'unknown') {
        card.next_event = {at: iso(nextPoint(nowMs)), what: 'next daily decision'};
    }
    return {card, section};
}

/**
 * The #418 checklist (`- [ ]` and `- [x]` lines of the issue body), each line shown only as its curated label
 * (src/dashboard/t28titles.js) and its done state. T28 results are never read. With a verdict word (`passed` or
 * `failed`, already checked), the card is `ended` and says only that and the word, and an unfinished step shows as
 * not run, never by its label.
 */
function futuresT28(issue, clean, word) {
    const card = {id: 'futures-t28', title: 'Futures supply-and-demand test (T28)', judged: true, status: 'unknown',
        status_note: '', last_update: null, next_event: null};
    const section = {issue: 418, checklist: [], verdict: word, results_published: word !== null,
        note: word === null ? T28_NOTE : T28_ENDED_NOTE};
    if (!issue.value) {
        card.status_note = unread(issue, 'issue 418 file');
    } else {
        section.checklist = checklistLines(issue.value.body || '').map((l) => ({
            item: word !== null && !l.done ? T28_NOT_RUN : clean(labelOf(l.text), 400), done: l.done}));
        const done = section.checklist.filter((c) => c.done).length;
        card.status = 'waiting';
        card.status_note = `${done} of ${section.checklist.length} checklist items done; the test runs after its ` +
            'freeze.';
    }
    if (word !== null) {
        Object.assign(card, {status: 'ended', status_note: `The test has ended. Verdict: ${word}.`});
    }
    return {card, section};
}

/**
 * @param {{nowMs: number, paperLedger: Object, watchStatus: Object, testnetLog: Object, issue418: Object,
 *        t28Verdict: Object}} input
 *        `paperLedger.value` is `{point0, lines}` (the POINT0 record and every record, in ledger order),
 *        `watchStatus.value` a carry-fwd-watch-status/1 object, `testnetLog.value` the order-log lines,
 *        `issue418.value` `{body}`. `denyHashes`: free text holding a denied term is withheld (src/dashboard/leak.js).
 *        `t28Verdict` defaults to the committed constant (src/dashboard/t28verdict.js); the tests pass others.
 * @returns {Object} the dashboard.json object
 * @throws when the T28 verdict word is not null, `passed` or `failed`
 */
function buildDashboard({nowMs, paperLedger, watchStatus, testnetLog, issue418, denyHashes = [],
    t28Verdict = T28_VERDICT}) {
    const word = verdictWord(t28Verdict);
    const clean = (text, max) => safeText(text, max, denyHashes);
    const paper = carryPaper(paperLedger, watchStatus, nowMs, clean);
    const testnet = carryTestnet(testnetLog, nowMs, clean);
    const t28 = futuresT28(issue418, clean, word);
    return {schema: SCHEMA, generated_at: iso(nowMs), next_update: iso(nextUpdate(nowMs)),
        tests: [paper.card, testnet.card, t28.card], carry_paper: paper.section, carry_testnet: testnet.section,
        futures_t28: t28.section, past_results: PAST_RESULTS.map((r) => Object.assign({}, r))};
}

module.exports = {buildDashboard, nextUpdate, safeText, SCHEMA, MIN_DAYS, CAP_DAYS, PAPER_NOTE, TESTNET_NOTE, T28_NOTE,
    T28_ENDED_NOTE, T28_NOT_RUN};
