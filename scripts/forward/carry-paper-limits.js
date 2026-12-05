/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry paper runner's risk limits, kill switch and stop procedure (issue #339), as sections 3.2, 3.3, 3.4, 5.3, 6
 * and 7 of docs/go-no-go/forward-test-carry-testnet.md fix them (with errata 1 and 2, PRs #361 and #365), and as the
 * coordinator's nine rulings on #339 settle them. The runner reaches them through its four hooks
 * (scripts/forward/carry-paper-interfaces.js, HOOK_NAMES), built by `createHooks`.
 *
 * Risk limits (section 3.2; RL3 is removed in paper mode, RL6 is the kill switch of section 3.4):
 *   RL1  the paper short above 1.10 x equity x mark price, at two daily points in a row (counted once per point)
 *   RL2  any long paper position
 *   RL4  more than 1 paper fill on one day, or more traded in a day than the decision's amount plus 10 USD; the stop
 *        and end closes are exempt
 *   RL5  the whole-account drawdown of the daily equity above 35% in USD or in BTC
 * Check times (section 3.2): RL1, RL2 and RL4 after every decision and every snapshot, RL5 after every snapshot.
 * Nothing is checked after a paper fill; the stop snapshot is written while stopping and is not checked.
 *
 * Operational stop this module adds (section 3.3), after every snapshot:
 *   OF2  the ledger's chain does not verify, or a `paperFill` (cause `rebalance`) has no `trade` decision at its point.
 *        A stray fill over 10 USD is RL4 first (ruling 2).
 * OF4 at the daily points is the runner's (`ctx.frozenCheck`); `frozenCheck` here only lets the kill switch find it.
 *
 * The kill switch (section 3.4): `poll` looks for the file at every wake of the runner (at least every 5 minutes),
 * and once at start, after a restart's rebuild. Its first line gives the cause: `operator:RL1`, `RL2`, `RL4`, `RL5`
 * or `operator:OF1` to `OF6` is recorded as written, and its `alert` code is the condition (`operator:RL1` writes
 * code `RL1`). `owner`, `operator:RL3`, `operator:RL6` (ruling 5), any other text, an empty file or an unreadable one
 * give the RL or OF condition that holds on the check made now, whoever wrote the file, else `owner`.
 *
 * The stop (section 3.2), at or after point 0, in this order: one ALERT line and the `alert` record (an `owner` stop
 * has the ALERT line only, ruling 4); with an open position, one paper fill, cause `stop`, at the open of the first
 * bar that starts at or after the trip time rounded up to the next whole minute (ruling 6: a trip at 08:05:00.000
 * uses the 08:05 bar, one at 08:05:00.001 the 08:06 bar), worsened by 2 ticks, at the taker fee, booked by the
 * paper-account module through the runner (no arithmetic here) on the account advanced through the paper-account
 * module to that bar (funding up to the stop bar, #371), then the `stop` snapshot, whose `pointMs` is the open
 * time of that bar (errata 2); then the `stopped` record, whose `lastSnapshotSeq` is the newest snapshot's seq; exit
 * 0. While it waits for that bar, one `ALERT | carry-fwd | stop pending | ...` line says so (#371). That bar not read
 * within 30 minutes of the trip: a `read-failed` alert and `stopped` with a null `closeFillSeq`
 * and the open position. A stop during the restart check (before the rebuilt account has passed OF3) makes no close:
 * `stopped` keeps the last fill's `positionAfter` (ruling 8). A broken chain (OF2) cannot take a record: one ALERT
 * line, exit 0.
 *
 * Before point 0 (only a kill-switch stop can happen then; ruling 7 and the errata 2 correction): the ALERT line on
 * standard error, and only the `stopped` record after the POINT0 line, with the mapped cause and a null
 * `lastSnapshotSeq`. No `alert` record, no snapshot, no close. A kill-switch file at a start with no ledger is the
 * runner's: an ALERT line, nothing written (scripts/forward/carry-paper.js).
 */

const {pointAtOrBefore, alertLine} = require('./carry-paper-loop');
const {isRetriable} = require('./carry-paper-interfaces');
const {FROZEN_VALUE} = require('./carry-paper-checks');

const MINUTE_MS = 60000;

/** RL1: the short may be at most this many times equity x mark price. */
const RL1_FACTOR = 1.10;
/** RL1: the number of daily points in a row that trips it. */
const RL1_IN_A_ROW = 2;
/** RL4: the USD traded in a day may exceed the decision's amount by at most this. */
const RL4_SLACK_USD = 10;
/** RL5: the drawdown fraction, in USD or in BTC, above which it trips. */
const RL5_DRAWDOWN = 0.35;

const RISK_LIMITS = Object.freeze(['RL1', 'RL2', 'RL4', 'RL5']);
const OF_CODES = Object.freeze(['OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6']);
/** Which limits run after which line (section 3.2). */
const CHECKS = Object.freeze({decision: ['RL1', 'RL2', 'RL4'], snapshot: ['RL1', 'RL2', 'RL4', 'RL5']});
/** Every `cause` a `stopped` record may hold (sections 3.4 and 5.3). */
const STOP_CAUSES = Object.freeze([...RISK_LIMITS, ...OF_CODES, 'end', 'owner',
    ...[...RISK_LIMITS, ...OF_CODES].map(c => `operator:${c}`)]);
/** The daily points of the judged series (section 2): the drawdown of RL5 is theirs. */
const DAILY_REASONS = Object.freeze(['daily', 'end']);

/** Section 7: the row a `stopped` cause selects. `end` is judged on the criteria (rows 3 to 7). */
function verdictRow(cause) {
    if (!STOP_CAUSES.includes(cause)) {
        throw new Error(`${JSON.stringify(cause)} is not a stop cause (section 3.4)`);
    }
    if (cause === 'end') {
        return 'judged on the criteria';
    }
    const condition = cause.replace(/^operator:/, '');
    return RISK_LIMITS.includes(condition) ? 'Stopped by a risk limit' : 'Incomplete';
}

/** The kill-switch file's first line (section 3.4): `{operator: cause}` as written, or `{owner: true}`. */
function parseKillSwitch(firstLine) {
    const text = typeof firstLine === 'string' ? firstLine.trim() : '';
    const m = /^operator:(RL[0-9]+|OF[0-9]+)$/.exec(text);
    if (m && (RISK_LIMITS.includes(m[1]) || OF_CODES.includes(m[1]))) {
        return {operator: text};
    }
    return {owner: true};
}

/** The position, equity and price a check reads from a `snapshot` or `decision` line. */
function positionOf(line) {
    if (line.kind === 'decision') {
        // A decision leaves the account at its target when it trades, else where it was
        return {position: line.action === 'trade' ? line.target : line.positionBefore, before: line.positionBefore,
            equityBtc: line.equityBtc, price: line.price};
    }
    return {position: line.positionUsd, before: line.positionUsd, equityBtc: line.equityBtc, price: line.markPrice};
}

/** RL1's condition on one line. */
function overHedged(line) {
    const p = positionOf(line);
    return p.position < 0 && -p.position > RL1_FACTOR * p.equityBtc * p.price;
}

/** RL2's condition on one line: the position long, before or after a decision. Returns the long amount, or null. */
function longPosition(line) {
    const p = positionOf(line);
    if (p.before > 0) {
        return p.before;
    }
    return p.position > 0 ? p.position : null;
}

/** RL4 over the ledger: the first day with more than 1 rebalance fill or more traded than its decision plus 10 USD. */
function runawayFills(ledger) {
    const days = new Map();
    for (const f of ledger.records('paperFill')) {
        if (f.cause !== 'rebalance') {
            continue;
        }
        const day = pointAtOrBefore(f.barMs);
        const d = days.get(day) || {fills: 0, traded: 0};
        d.fills += 1;
        d.traded += f.amount;
        days.set(day, d);
    }
    if (!days.size) {
        return null;
    }
    const decisions = new Map(ledger.records('decision').map(d => [d.pointMs, d]));
    for (const day of [...days.keys()].sort((a, b) => a - b)) {
        const d = days.get(day);
        const decision = decisions.get(day);
        const amount = decision && decision.action === 'trade' ? decision.orderAmount : 0;
        if (d.fills > 1 || d.traded > amount + RL4_SLACK_USD) {
            return {cause: 'RL4', values: [day, d.fills, d.traded, amount]};
        }
    }
    return null;
}

/**
 * OF2 over the ledger: the chain first (a broken chain takes no record: `writable` false), then a `rebalance` fill
 * with no `trade` decision at its point.
 */
function checkIntegrity(ledger) {
    const chain = ledger.verifyChain();
    if (!chain || chain.ok !== true) {
        return {cause: 'OF2', values: chain && Number.isInteger(chain.firstBadSeq) ? [chain.firstBadSeq] : [],
            writable: false};
    }
    const trades = new Set(ledger.records('decision').filter(d => d.action === 'trade').map(d => d.pointMs));
    for (const f of ledger.records('paperFill')) {
        if (f.cause === 'rebalance' && !trades.has(f.pointMs)) {
            return {cause: 'OF2', values: [f.seq], writable: true};
        }
    }
    return null;
}

/**
 * The risk limits' state: RL1's count of daily points in a row and the last daily snapshot (RL5). Both are replayed
 * from the ledger's snapshots and decisions at creation, so a restart neither forgets nor double-counts a point.
 *
 * RL1 counts once per daily point (J4 in #379, item 5 of #383; coordinator ruling 1 on #339). A point's position is
 * the one its decision leaves, or, when the point has no decision (the end point P, or a restart after the daily
 * snapshot and before the decision), its daily or end snapshot's. A trip needs two consecutive daily points over the
 * limit. RL1 is judged at a decision and at an end snapshot, the last record of a point; a daily snapshot only opens
 * its point, since its decision follows. Restart and stop snapshots are not points: they neither advance nor reset the
 * count, and RL1 is not judged on them. A day missed with no record is not a point either.
 * @param {{ledger: (Object|null)}} options
 */
function createLimits({ledger}) {
    // `point`: the newest point's pointMs and its line (the decision, else the latest daily or end snapshot);
    // `before`: the over-limit points in a row up to the point before it
    const S = {point: null, before: 0, lastLine: null, lastDaily: null};

    /** The over-limit points in a row up to and including the newest point. */
    const inARow = () => (S.point && overHedged(S.point.line) ? S.before + 1 : 0);

    function remember(line) {
        S.lastLine = line;
        const atPoint = line.kind === 'decision' || (line.kind === 'snapshot' && DAILY_REASONS.includes(line.reason));
        if (line.kind === 'snapshot' && DAILY_REASONS.includes(line.reason)) {
            S.lastDaily = line;
        }
        if (!atPoint) {
            return;
        }
        if (!S.point || S.point.pointMs !== line.pointMs) {
            S.before = inARow();
            S.point = {pointMs: line.pointMs, line};
        } else if (line.kind === 'decision' || S.point.line.kind !== 'decision') {
            // The decision decides its point; a later snapshot of the same point (a restart retried it) replaces one
            S.point.line = line;
        }
    }

    if (ledger) {
        const lines = [...ledger.records('snapshot').filter(s => s.reason !== 'stop'), ...ledger.records('decision')]
            .sort((a, b) => a.seq - b.seq);
        lines.forEach(remember);
    }

    /** The limits of `which` on `line`; RL1 on the newest point when `rl1` gives its count. */
    function evaluate(line, which, rl1) {
        for (const rl of which) {
            if (rl === 'RL1' && rl1 && rl1.count >= RL1_IN_A_ROW) {
                const p = positionOf(rl1.line);
                return {cause: 'RL1', values: [p.position, p.equityBtc, p.price]};
            }
            if (rl === 'RL2') {
                const long = longPosition(line);
                if (long !== null) {
                    return {cause: 'RL2', values: [long]};
                }
            }
            if (rl === 'RL4' && ledger) {
                const r = runawayFills(ledger);
                if (r) {
                    return r;
                }
            }
            if (rl === 'RL5' && S.lastDaily && (S.lastDaily.drawdownUsd > RL5_DRAWDOWN ||
                S.lastDaily.drawdownBtc > RL5_DRAWDOWN)) {
                return {cause: 'RL5', values: [S.lastDaily.drawdownUsd, S.lastDaily.drawdownBtc]};
            }
        }
        return null;
    }

    return {
        /** One check after a `decision` or `snapshot` line (section 3.2). Returns `{cause, values}` or null. */
        check({after, line}) {
            const which = CHECKS[after];
            if (!which) {
                return null;
            }
            remember(line);
            const closesPoint = line.kind === 'decision' || (line.kind === 'snapshot' && line.reason === 'end');
            return evaluate(line, which, closesPoint ? {line: S.point.line, count: inARow()} : null);
        },
        /**
         * The RL condition that holds now, the account unchanged (section 3.4). RL1 holds only on its own rule: two
         * consecutive daily points over the limit, counted per point (J4, #383); one point over is not RL1 (#390).
         */
        conditionNow() {
            if (!S.lastLine) {
                return null;
            }
            return evaluate(S.lastLine, CHECKS.snapshot, S.point ? {line: S.point.line, count: inARow()} : null);
        },
    };
}

/** The position the ledger holds: the newest paper fill's `positionAfter` (no fill: flat). */
function ledgerPosition(ledger) {
    const f = ledger.last('paperFill');
    return f ? f.positionAfter : 0;
}

/** The alert code of a stop cause: the condition itself; `owner` has none (no free text, section 5.3). */
function alertCodeOf(cause) {
    const condition = cause.replace(/^operator:/, '');
    return RISK_LIMITS.includes(condition) || OF_CODES.includes(condition) ? condition : null;
}

/** Ruling 6: the stop bar starts at the trip time rounded up to the next whole minute (at or after the trip). */
function stopBarStart(tripMs) {
    return Math.ceil(tripMs / MINUTE_MS) * MINUTE_MS;
}

/**
 * The read of the stop bar (`stopBarStart`): tried at that bar's start plus `fillFirstTryMs` (as the 08:00 bar is at
 * 08:01:10), then every `retryEveryMs`, the last try starting by the trip plus `fillLastTryMs` (30 minutes less
 * 10 s). An empty reply is never absence: a later bar is used only when it is returned and the first is not.
 *
 * Each try also reads what charging funding up to that bar needs (#371): the bars from the first bar not yet charged
 * (`fundingThroughMs`) and the funding rows after it, so the close is booked on an account advanced to the stop bar,
 * as the daily path advances to T before its fill and as the rebuild advances to every fill's bar (E3).
 */
async function readStopBar(run, tripMs) {
    const t = run.config.timings;
    const startMs = stopBarStart(tripMs);
    const ftm = run.account().fundingThroughMs;
    const fromMs = ftm === null ? startMs : Math.min(ftm, startMs);
    let next = startMs + t.fillFirstTryMs;
    let tries = 0;
    while (next <= tripMs + t.fillLastTryMs) {
        await run.sleepUntil(next);
        const started = run.exNow();
        tries++;
        try {
            const bars = await run.readBars(fromMs, tripMs + t.fillDeadlineMs);
            const bar = bars.find(b => b.time_ms >= startMs);
            if (bar) {
                const rows = await run.reader.fundingRows({fromMs, toMs: Math.floor(run.exNow() / MINUTE_MS) *
                    MINUTE_MS});
                return {ok: true, bar, laterBar: bar.time_ms !== startMs, retries: tries - 1, startMs, rows, bars};
            }
        } catch (err) {
            if (!isRetriable(err)) {
                break;
            }
        }
        next = Math.max(next, started) + t.retryEveryMs;
    }
    return {ok: false, startMs};
}

/**
 * The runner's four hooks for #339.
 * @param {Object} options
 * @param {Object} options.ledger          the attempt's ledger (null in unit tests of the hooks alone)
 * @param {string} options.killSwitchFile  the absolute kill-switch path (section 3.4)
 * @param {{exists: function(string): boolean, readFirstLine: function(string): string}} options.files
 * @param {function(): ({which: string}|null)} options.frozenCheck  the runner's OF4 check, for the kill switch
 * @param {Object} [options.limits]        a `createLimits` result (tests); by default one over `ledger`
 */
function createHooks({ledger, killSwitchFile, files, frozenCheck, limits}) {
    const lim = limits || createLimits({ledger});

    /** OF2 over the ledger; with `frozen`, OF4 too (the kill switch's check made now). */
    function ofCondition({frozen}) {
        if (ledger) {
            const i = checkIntegrity(ledger);
            if (i) {
                return {cause: 'OF2', values: i.values};
            }
        }
        const f = frozen && frozenCheck ? frozenCheck() : null;
        // A HEAD or lockfile that cannot be read is not OF4 (ruling (A) on #383): the next daily check exits 1 on it
        return f && !f.unreadable ? {cause: 'OF4', values: FROZEN_VALUE[f.which] ? [FROZEN_VALUE[f.which]] : []} : null;
    }

    function killSwitchLine() {
        let present;
        try {
            present = files.exists(killSwitchFile);
        } catch (err) {
            present = true;
        }
        if (!present) {
            return undefined;
        }
        try {
            return files.readFirstLine(killSwitchFile);
        } catch (err) {
            return null;
        }
    }

    return {
        checkLimits({after, line}) {
            const rl = lim.check({after, line});
            if (rl) {
                return rl;
            }
            return after === 'snapshot' ? ofCondition({frozen: false}) : null;
        },

        async poll() {
            const first = killSwitchLine();
            if (first === undefined) {
                return null;
            }
            const k = parseKillSwitch(first);
            if (k.operator) {
                return {cause: k.operator, values: []};
            }
            // The condition decides, not who acted (section 3.4)
            return lim.conditionNow() || ofCondition({frozen: true}) || {cause: 'owner', values: []};
        },

        /** The file at start: the attempt starts as usual and its first poll, after the restart rebuild, stops it. */
        async killSwitchAtStart() {
            return null;
        },

        async stop(run, {cause, pointMs = null, values = []}) {
            // The trip time, taken before anything is written: the stop bar is chosen from it (ruling 6). Whole
            // milliseconds, and the trip alert's atMs is this same value, so the evaluation finds the same bar (#387)
            const tripMs = Math.round(run.exNow());
            const code = alertCodeOf(cause);
            if (code === 'OF2') {
                // OF2 or `operator:OF2`: a chain that does not verify can take no record
                const i = checkIntegrity(run.ledger);
                if (i && !i.writable) {
                    run.stderr(alertLine('OF2', i.values));
                    return 0;
                }
            }
            if (tripMs < run.ledger.firstLine().point0Ms) {
                // Before point 0 (ruling 7, errata 2): the ALERT line, and only the `stopped` record
                run.stderr(code ? alertLine(code, values) : alertLine('owner'));
                run.append('stopped', {cause, positionUsd: run.positionUsd(), closeFillSeq: null,
                    lastSnapshotSeq: run.lastSnapshotSeq()});
                return 0;
            }
            if (code) {
                run.alert(code, {pointMs, values, atMs: tripMs});
            } else {
                run.stderr(alertLine('owner'));
            }
            let closeFillSeq = null;
            let positionUsd;
            if (run.accountKnown()) {
                if (run.positionUsd() !== 0) {
                    // The wait for the stop bar can last up to 30 minutes: say so once, when it starts (#371)
                    run.stderr(`ALERT | carry-fwd | stop pending | waiting for the stop bar (cause ${cause}) | ` +
                        'do not stop the unit');
                    const read = await readStopBar(run, tripMs);
                    if (read.ok) {
                        // Funding up to the stop bar, through the paper-account module, before the close (#371)
                        run.advance({fundingRows: read.rows, bars: read.bars, toMs: read.bar.time_ms});
                        const pos = run.positionUsd();
                        closeFillSeq = run.bookFill({cause: 'stop', pointMs: null, decisionSeq: null,
                            side: pos < 0 ? 'buy' : 'sell', amountUsd: Math.abs(pos), read}).seq;
                        // Errata 2: the stop snapshot's pointMs is the open time of the bar used for the close
                        run.snapshot('stop', read.bar.time_ms, read.bar);
                    } else {
                        run.alert('read-failed', {pointMs, values: [read.startMs]});
                    }
                }
                positionUsd = run.positionUsd();
            } else {
                // Stopped during the restart check: the ledger's position stays open, and the evaluation closes it
                // (sections 3.2 and 3.4, ruling 8)
                positionUsd = ledgerPosition(run.ledger);
            }
            run.append('stopped', {cause, positionUsd, closeFillSeq, lastSnapshotSeq: run.lastSnapshotSeq()});
            return 0;
        },
    };
}

module.exports = {RL1_FACTOR, RL1_IN_A_ROW, RL4_SLACK_USD, RL5_DRAWDOWN, RISK_LIMITS, CHECKS, STOP_CAUSES, FROZEN_VALUE,
    verdictRow, parseKillSwitch, overHedged, checkIntegrity, stopBarStart, readStopBar, createLimits, createHooks};
