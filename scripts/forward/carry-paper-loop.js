/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The carry paper runner's daily loop (issue #338), as sections 1.4, 1.5 and 3.1 of
 * docs/go-no-go/forward-test-carry-testnet.md fix it (merged b74351b). Every time below is by the exchange's clock
 * and is an offset from the daily point T, 08:00:00 UTC; the values come from the runner config's `timings`.
 *
 *   T + 5 s        the first try of the decision read; then one try every 10 s, and one final try at T + 1:50, or
 *                  when the request still open then returns (ruling 3 on #338, errata 4). A grid try starts no request
 *                  after T + 1:45, so the final try starts by T + 1:55; one request at a time. A response that
 *                  completes after T + 2:00 is not used (#371). The funding rows are read as
 *                  `fundingRows({fromMs: T - 7 d, toMs: T})` (the reader's window is `fromMs < time_ms <= toMs`, the
 *                  frozen rule's), reaching further back only for hours the account has not yet charged.
 *                  Every try reads `serverTime()` first: a host clock more than 5 s from it fails that try.
 *                  The runner decides at the first read holding both the row stamped T and the bar starting
 *                  T - 1 min (the 07:59 close). Holding the bar but not the row at the last try, it decides at
 *                  T + 2:00 on the rows held. Without the bar: no decision, no snapshot, an `alert` read-failed,
 *                  a missed day.
 *   then           the paper account is advanced to T, the `snapshot` is written, then the `decision`, within
 *                  60 s of the read that made it.
 *   T + 1:10       for a trade, the first try of the fill read (or the decision, if later); one try every 10 s,
 *                  the last starting by T + 29:50. The fill is booked at the open of the bar starting T (or of the
 *                  first later bar, when a later bar is returned and T's is not) through the paper-account module.
 *                  Not read by T + 30:00: `alert` read-failed, and the attempt stops as OF6.
 *
 * Before point 0 the runner writes nothing (the POINT0 line is the ledger module's, written once at the first
 * start). At point 0 it checks the fixed start (OF5) through the ledger and the paper-account module. At P (section
 * 3.1, "End") it takes the `end` snapshot, closes a short with one paper fill, cause `end`, and writes `stopped`.
 *
 * The account is never computed here: every fill, fee, funding amount, equity, peak and drawdown comes from the
 * paper-account module (section 5.3). The runner chooses only which snapshots move the running peaks (ruling 5:
 * daily and end). The risk limits, the kill-switch file and the stop procedure are #339's
 * (scripts/forward/carry-paper-limits.js), reached through the hooks named in
 * scripts/forward/carry-paper-interfaces.js.
 * A hook that stops the attempt returns a cause, or `{cause, values}`. The account is "known" from the start, or, on a
 * restart, once the rebuild has passed the restart check (OF3): a stop before then makes no close (section 3.2).
 *
 * Every ALERT line goes to standard error, in the form of section 6:
 *   ALERT | carry-fwd | <code>: <what> (<values>) | <next action>     from a fixed template chosen by code
 *
 * A read that throws an error `isRetriable` (carry-paper-interfaces.js) does not accept ends that read at once: a
 * decision read is then a missed day (OF1), a fill read OF6, the restart reads an exit 1. That covers the reader's
 * non-retriable `bad-shape` (a funding row off the hour or with a non-finite rate), as the coordinator ruled.
 *
 * Nothing is appended after the `stopped` line: `append` refuses it (the ledger refuses it too). An append that the
 * ledger refuses as CHANGED (the file is not as this handle left it: a second writer or tampering) is OF2: its handle
 * can take no record, so the runner writes one ALERT line and exits 0 with no `stopped` record (section 3.3).
 *
 * OF4 at every daily point: before each daily point's reads (and P's), `ctx.frozenCheck()` re-reads the checkout's
 * commit, the config's sha256 and package-lock.json's sha256; a change stops the attempt as OF4 (section 5.1). A HEAD
 * or lockfile that cannot be read is not a change (ruling (A) on #383): one ALERT line, nothing written, exit 1.
 *
 * The end point P on a restart: P is never counted as a missed day, the loop never steps past P, and a restart after
 * P's `end` snapshot resumes the end procedure (no second snapshot, no second end fill) and writes `stopped`.
 * The end close is booked only after P's `end` snapshot (#381): when the decision read at P holds no 07:59 close (a
 * restart after P's decision window, or a failed read), the end snapshot is taken from a read of P's data until
 * P + 29:50, marked as the evaluation's rebuild marks a point; with no end snapshot there is no end fill.
 */

const core = require('./carry-paper-core');
const checks = require('./carry-paper-checks');
const {FROZEN_VALUE} = checks;
const {ALERT_CODES, APPROVAL_ID, isRetriable} = require('./carry-paper-interfaces');

const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const POINT_OFFSET_MS = 8 * HOUR_MS;
const LOOKBACK_MS = core.PARAMS.lookbackDays * DAY_MS;
/** One bar read covers at most 10 days (14,400 bars), under the reader's 20,000-row limit for one read. */
const BAR_CHUNK_MS = 10 * DAY_MS;
/** Section 3.1: the test ends at the first point P at least 56 days after point 0 after a round trip; cap 182. */
const MIN_DAYS = 56;
const CAP_DAYS = 182;
/** OF1: two missed decisions in total stop the attempt (section 3.3). */
const MAX_MISSED = 2;
/** OF3: the rebuilt position may differ from the last snapshot's by at most this many USD (section 3.3). */
const RECONCILE_USD = 10;

/** Section 1.5: amounts and positions are whole 10 USD contracts. */
const CONTRACT_USD = 10;

const RL_NEXT = 'none: the attempt is over and a risk-limit stop is never retried (sections 3.3 and 7)';
const OF_NEXT = 'the attempt is over: a new attempt needs a reviewed fix and a new freeze PR (section 3.3)';

/**
 * The fixed text of each ALERT line: what happened, and the next action (sections 5.3 and 6). Only `values` vary.
 * Keyed by the `alert` record's code, and `owner` for a kill-switch stop with no condition holding (no record).
 */
const ALERT_TEXT = Object.freeze({
    'read-failed': ['a public read failed by its deadline', 'check the main market public API'],
    'skipped-day': ['funding known for under 90% of the hours: day skipped, position kept', 'none'],
    'late-row': ['a funding row arrived after the decision; the decision stands', 'none'],
    'missing-bar': ['the bar was absent: the first later bar was used for the fill', 'none'],
    'clock-skew': ['the host clock is more than 5 s from the exchange clock', 'fix the host clock (NTP)'],
    'restart': ['the runner restarted; the paper account was rebuilt from the ledger', 'check why it restarted'],
    'RL1': ['over-hedge: the paper short is above 1.10 x equity x price at two daily points in a row (short USD, ' +
        'equity BTC, price USD)', RL_NEXT],
    'RL2': ['wrong side: the paper position is long (USD)', RL_NEXT],
    'RL4': ['runaway fills: more than 1 paper fill in a day, or more traded than the decision plus 10 USD (day, ' +
        'fills, traded USD, decision USD)', RL_NEXT],
    'RL5': ['drawdown: the daily equity is more than 35% below its peak (USD, BTC)', RL_NEXT],
    'OF1': ['2 daily decisions missed (missed days)', OF_NEXT],
    'OF2': ['ledger break: the hash chain or a record does not verify (seq)', OF_NEXT],
    'OF3': ['reconcile failure: the rebuilt position differs from the last snapshot by more than 10 USD (rebuilt, ' +
        'recorded)', OF_NEXT],
    'OF4': ['frozen state changed (1 commit, 2 config sha256, 3 package-lock sha256)', OF_NEXT],
    'OF5': ['start state or venue: the paper account is not at its fixed start at point 0', OF_NEXT],
    'OF6': ['fill not read: a trade decision has no paper fill by 08:30', OF_NEXT],
    'owner': ['the kill-switch file stops the attempt; no limit holds', 'none: leave the kill-switch file in place ' +
        '(section 3.4)'],
});
const STOP_TEXT = ['the attempt stops', 'read the ledger; see sections 3.2 to 3.4'];

/** One ALERT line of section 6 for `code`. */
function alertLine(code, values = []) {
    const [what, next] = ALERT_TEXT[code] || STOP_TEXT;
    const v = values.length ? ` (${values.join(', ')})` : '';
    return `ALERT | carry-fwd | ${code}: ${what}${v} | ${next}`;
}

/**
 * The one ALERT line for an error nobody expected (#371): its name (an identifier, else `Error`), its code when it
 * has one, and the first line of its message in printable ASCII (anything else, `|` included, becomes `?`), cut to
 * 200 characters, then the next action.
 */
function unexpectedErrorLine(err, next) {
    const e = err || {};
    const name = typeof e.name === 'string' && /^[A-Za-z_$][\w$]{0,40}$/.test(e.name) ? e.name : 'Error';
    const code = typeof e.code === 'string' && /^[A-Z_]{1,32}$/.test(e.code) ? ` ${e.code}` : '';
    const message = String(e.message === undefined ? err : e.message).split(/[\r\n]/)[0].slice(0, 200)
        .replace(/[^\x20-\x7e]|\|/g, '?');
    return `ALERT | carry-fwd | unexpected error: ${name}${code}: ${message} | ${next}`;
}

/** The next action of an unexpected error: a ledger refusal stops as OF2; anything else exits 1. */
const UNEXPECTED_NEXT = Object.freeze({
    ledger: 'the attempt stops as OF2 (section 3.3)',
    other: 'the unit restarts the runner; report the error to the owner',
});

/**
 * The ledger's refusals (src/forward/ledger.js): a record or kind it will not take, a chain or POINT0 line that does
 * not verify, a write after `stopped`, a file another writer changed. Each is OF2. A filesystem failure (`IO`,
 * `BAD_FILE`, `BAD_DIR`, `SHORT_WRITE`, `EXISTS`, `EMPTY`) is not: it may pass (a full disk), and a restart reopens the
 * ledger and verifies its chain, which finds a torn line as OF2 at start (ruling 9).
 */
const LEDGER_REFUSALS = Object.freeze(['BAD_RECORD', 'BAD_KIND', 'BAD_CHAIN', 'STOPPED', 'CHANGED', 'POINT0_MISMATCH']);

/** A ledger refusal: OF2 (section 3.3). */
function isLedgerRefusal(err) {
    return Boolean(err) && err.name === 'LedgerError' && LEDGER_REFUSALS.includes(err.code);
}

/** A hook's stop: a cause string, or `{cause, values}`; anything falsy is no stop. */
function asTrip(r) {
    if (!r) {
        return null;
    }
    return typeof r === 'string' ? {cause: r, values: []} : {cause: r.cause, values: r.values || []};
}

/** The daily point (08:00:00 UTC) at or before `ms`. */
function pointAtOrBefore(ms) {
    return Math.floor((ms - POINT_OFFSET_MS) / DAY_MS) * DAY_MS + POINT_OFFSET_MS;
}

/**
 * `entry` when a `paperFill` line opened a short from flat; `exit` when it closed a short to flat. The amount and the
 * position after are whole 10 USD contracts (section 1.5), so the comparisons with zero are exact; anything else
 * throws, so a fill that is not whole fails loudly instead of being misread.
 */
function fillKind(line) {
    for (const v of [line.amount, line.positionAfter]) {
        if (!Number.isSafeInteger(v) || v % CONTRACT_USD !== 0) {
            throw new Error(`a paperFill amount or position is not whole 10 USD contracts (${v})`);
        }
    }
    const signed = line.side === 'buy' ? line.amount : -line.amount;
    const before = line.positionAfter - signed;
    if (before === 0 && line.positionAfter < 0) {
        return 'entry';
    }
    return before < 0 && line.positionAfter === 0 ? 'exit' : 'other';
}

/**
 * Run one attempt from its start until it stops. Returns the process exit code: 0 after any stop of its own (a
 * risk limit, an operational failure, the end), so a unit with Restart=on-failure never restarts a stopped test.
 *
 * @param {Object} ctx
 * @param {Object} ctx.config        the parsed runner config (timings)
 * @param {Object} ctx.reader        the public data reader (section 5.3)
 * @param {Object} ctx.ledger        the opened or created ledger (section 5.3)
 * @param {Object} ctx.paper         the paper-account module (section 5.3)
 * @param {{now: function(): number, sleepUntil: function(number): Promise}} ctx.clock  the host clock
 * @param {number} [ctx.offsetMs]    the exchange clock minus the host clock, from the start check
 * @param {boolean} ctx.restart      the ledger was opened (not created) at this start
 * @param {boolean} [ctx.scratch]    `--scratch-state`: start, read nothing more, record no decision, wait
 * @param {Object} [ctx.hooks]       #339's seams (carry-paper-interfaces.js, HOOK_NAMES)
 * @param {function(): (null|{which: string, reason: string})} [ctx.frozenCheck]  OF4 at every daily point
 * @param {{cause: string, values: Array<number>}} [ctx.stopAtStart]  a stop the start checks found (OF4 at start):
 *                                   the attempt stops at once, with no close
 * @param {function(string): void} ctx.stdout
 * @param {function(string): void} ctx.stderr
 * @returns {Promise<number>}
 */
async function runAttempt(ctx) {
    const {config, reader, ledger, paper, clock} = ctx;
    const t = config.timings;
    const hooks = ctx.hooks || {};
    const first = ledger.firstLine();
    if (!first || first.kind !== 'point0' || first.approvalId !== APPROVAL_ID) {
        throw new Error('the ledger\'s first line is not a POINT0 line');
    }
    const point0Ms = first.point0Ms;
    const rules = config.rules;
    const S = {
        offsetMs: ctx.offsetMs || 0,
        account: paper.newAccount(first.startingEquityBtc),
        fills: [],
        decided: new Set(),
        missed: new Set(),
        lateRowWatch: new Set(),
        peaks: null,
        stopped: false,
        // False on a restart until the rebuilt account has passed the restart check (OF3)
        accountKnown: !(ctx.restart && ledger.last('snapshot')),
    };

    // ---------------------------------------------------------------- small helpers

    const exNow = () => clock.now() + S.offsetMs;
    /** `atMs`: the record's exchange time, now unless given (a trip alert carries its trip time, #387). */
    const append = (kind, record, atMs = exNow()) => {
        if (S.stopped) {
            throw new Error(`the attempt has stopped: refused a ${kind} line after the stopped line`);
        }
        const line = ledger.append(kind, Object.assign(record, {atMs: Math.round(atMs)}));
        S.stopped = kind === 'stopped';
        return line;
    };
    const run = {
        append,
        alert,
        exNow,
        account: () => S.account,
        positionUsd: () => S.account.positionUsd,
        lastSnapshotSeq: () => {
            const s = ledger.last('snapshot');
            return s ? s.seq : null;
        },
        ledger,
        paper,
        reader,
        config,
        stderr: (line) => ctx.stderr(line),
        accountKnown: () => S.accountKnown,
        /** Sleep until exchange time `exMs`, with no poll: the stop procedure's own reads. */
        sleepUntil: (exMs) => clock.sleepUntil(exMs - S.offsetMs),
        bookFill: (fill) => bookFill(fill),
        snapshot: (reason, pointMs, bar) => snapshot(reason, pointMs, bar),
        /** The bars that start in [fromMs, toMs), read in chunks the reader can return in one read. */
        readBars: (fromMs, toMs) => readBars(fromMs, toMs),
        /** Charge funding up to `toMs` through the paper-account module, as a daily point does (#371). */
        advance: ({fundingRows, bars, toMs}) => {
            S.account = paper.advance(S.account, {fundingRows, bars, toMs});
        },
    };

    function alert(code, {pointMs = null, positionUsd = null, values = [], atMs} = {}) {
        ctx.stderr(alertLine(code, values));
        return append('alert', {code, pointMs, positionUsd, values}, atMs);
    }

    /** The stop: `trip` is a cause, or a hook's `{cause, values}`. */
    async function stop(trip, {pointMs = null, values = []} = {}) {
        let cause = trip;
        if (trip && typeof trip === 'object') {
            cause = trip.cause;
            values = trip.values;
        }
        if (hooks.stop) {
            return hooks.stop(run, {cause, pointMs, values});
        }
        // Until #339: the branch of section 3.2 where the closing bar is not read. The evaluation closes the
        // position (section 3.4, step 3).
        if (ALERT_CODES.includes(cause)) {
            alert(cause, {pointMs, values});
        }
        append('stopped', {cause, positionUsd: S.account.positionUsd, closeFillSeq: null,
            lastSnapshotSeq: run.lastSnapshotSeq()});
        return 0;
    }

    /** #339's seam: limits after a decision, a paper fill or a snapshot. Returns `{cause, values}`, or null. */
    function limits(after, line) {
        return hooks.checkLimits ? asTrip(hooks.checkLimits({after, line, account: S.account, run})) : null;
    }

    /** #339's poll (the kill-switch file). Returns `{cause, values}`, or null. */
    async function pollNow() {
        return hooks.poll ? asTrip(await hooks.poll({run})) : null;
    }

    /** Wait until exchange time `exMs`, waking at least every killSwitchCheckMs for #339's poll. */
    async function waitUntil(exMs) {
        for (;;) {
            const target = Math.min(exMs - S.offsetMs, clock.now() + t.killSwitchCheckMs);
            await clock.sleepUntil(target);
            const cause = await pollNow();
            if (cause) {
                return cause;
            }
            if (clock.now() >= exMs - S.offsetMs) {
                return null;
            }
        }
    }

    /**
     * The bars that start in [fromMs, toMs), read in chunks the reader can return in one read. With `mayRequest`, every
     * chunk's call is gated by it (#383 item 6): when it refuses a chunk, the read is unusable and gives null.
     */
    async function readBars(fromMs, toMs, mayRequest) {
        const out = [];
        for (let f = fromMs; f < toMs; f += BAR_CHUNK_MS) {
            if (mayRequest && !mayRequest()) {
                return null;
            }
            const part = await reader.minuteBars({fromMs: f, toMs: Math.min(f + BAR_CHUNK_MS, toMs)});
            for (const b of part) {
                out.push(b);
            }
        }
        return out;
    }

    // ---------------------------------------------------------------- the reads of section 1.5

    /** `fromMs`, or the first hour the account has not charged yet when that is earlier. */
    function withUncharged(fromMs) {
        const ftm = S.account.fundingThroughMs;
        return ftm === null ? fromMs : Math.min(fromMs, ftm);
    }

    /**
     * The decision read for point T. Returns {stop} when a hook stopped the wait, {ok: false} when the 07:59 close
     * was not held at the deadline, or the read the decision is made on.
     */
    async function decisionRead(T) {
        const lastTry = T + t.decisionLastTryMs;
        const deadline = T + t.decisionDeadlineMs;
        // The frozen rule's 7 days, and any hour not yet charged before them
        const rowsFrom = withUncharged(T - LOOKBACK_MS);
        const barsFrom = withUncharged(T - DAY_MS);
        // The 10 s grid from T + 5 s (errata #351): a slot already passed while a try was open is skipped
        const firstAt = T + t.firstTryMs;
        const nextSlot = (afterMs) => firstAt + Math.max(0, Math.floor((afterMs - firstAt) / t.retryEveryMs) + 1) *
            t.retryEveryMs;
        // The last grid slot before the final try (08:01:45). A grid try starts no request after it, so a request
        // still open at T + 1:50 ends by that slot plus the reader's timeout, and the final try starts between
        // T + 1:50 and T + 1:55 (errata 4; ruling (B) on #371: one request at a time)
        const lastGridSlot = firstAt + Math.floor((lastTry - 1 - firstAt) / t.retryEveryMs) * t.retryEveryMs;
        let next = firstAt;
        let tries = 0;
        let held = null;
        let skewAlerted = false;
        let finalDone = false;
        while (!finalDone) {
            const cause = await waitUntil(next);
            if (cause) {
                return {stop: cause};
            }
            if (tries === 0 && exNow() > lastTry) {
                // A start after T + 1:50: no try starts this late
                break;
            }
            // Ruling 3: one final try at T + 1:50. It is late only when the try before it was still in a request
            // then; the runner makes one request at a time, so it starts when that request returns
            const isFinal = next >= lastTry || exNow() >= lastTry;
            if (!isFinal && exNow() > lastGridSlot) {
                // A grid slot woken after the last grid slot makes no request: the final try is next
                next = lastTry;
                continue;
            }
            finalDone = isFinal;
            tries++;
            // A grid try starts no request after the last grid slot, and the final try none after the deadline
            const mayRequest = () => exNow() <= (isFinal ? deadline : lastGridSlot);
            try {
                const before = clock.now();
                const server = await reader.serverTime();
                const c = checks.checkClock({serverMs: server && server.ms, before, after: clock.now(),
                    toleranceMs: t.clockToleranceMs});
                if (!c.ok) {
                    if (!skewAlerted && Number.isFinite(c.offsetMs)) {
                        alert('clock-skew', {pointMs: T, values: [c.offsetMs]});
                        skewAlerted = true;
                    }
                } else if (mayRequest()) {
                    S.offsetMs = c.offsetMs;
                    const rows = await reader.fundingRows({fromMs: rowsFrom, toMs: T});
                    // Every bars call, one per chunk after a data gap, is gated as the first is (O8 in #379, #383
                    // item 6): a chunk whose turn comes after the cut-off makes the whole read unusable
                    const bars = await readBars(barsFrom, T, mayRequest);
                    // The deadline binds what is held (section 1.5, errata 4): a response that completes after
                    // T + 2:00, by the exchange clock of the checks, is not held at T + 2:00 and is not used. Calls
                    // run one at a time, so the last chunk's completion bounds every earlier one's
                    if (bars && exNow() <= deadline) {
                        held = {rows, bars, retries: tries - 1, clockSkewMs: c.offsetMs, readAtMs: exNow(),
                            close: bars.find(b => b.time_ms === T - MINUTE_MS) || null,
                            rowT: rows.some(r => r.time_ms === T)};
                        if (held.close && held.rowT) {
                            return Object.assign({ok: true}, held);
                        }
                    }
                }
            } catch (err) {
                if (err && err.name === 'LedgerError') {
                    // The clock-skew alert's append, not a read (#390): a refusal stops as OF2 and a filesystem
                    // failure exits 1, through the top-level handler (#371 item 2)
                    throw err;
                }
                if (!isRetriable(err)) {
                    break;
                }
            }
            next = Math.min(nextSlot(exNow()), lastTry);
        }
        if (!held || !held.close) {
            return {ok: false, tries};
        }
        // The 07:59 close is held and the row stamped T is not: decide at the deadline on the rows held
        const cause = await waitUntil(deadline);
        if (cause) {
            return {stop: cause};
        }
        return Object.assign({ok: true}, held, {retries: tries - 1, readAtMs: exNow()});
    }

    /** The fill read for the bar starting T, from exchange time `firstMs` until T + fillLastTryMs. */
    async function fillRead(T, firstMs) {
        let next = firstMs;
        let tries = 0;
        while (next <= T + t.fillLastTryMs) {
            const cause = await waitUntil(next);
            if (cause) {
                return {stop: cause};
            }
            const started = exNow();
            tries++;
            try {
                const bars = await reader.minuteBars({fromMs: T, toMs: T + t.fillDeadlineMs});
                // An empty reply is never absence: T's bar is absent only when a later bar is returned and it is not
                if (bars.length) {
                    return {ok: true, bar: bars[0], laterBar: bars[0].time_ms !== T, retries: tries - 1};
                }
            } catch (err) {
                if (!isRetriable(err)) {
                    break;
                }
            }
            next = Math.max(next, started) + t.retryEveryMs;
        }
        return {ok: false};
    }

    // ---------------------------------------------------------------- the records

    /**
     * A `snapshot` line: every value is `snapshotOf`'s, measured against the running peaks. Only a daily or an end
     * snapshot moves the running peaks (ruling 5).
     */
    function snapshot(reason, pointMs, bar) {
        const s = paper.snapshotOf(S.account, {markPrice: bar.close, markBarMs: bar.time_ms, peaks: S.peaks});
        if (rules.peakSnapshotReasons.includes(reason)) {
            S.peaks = {peakEquityUsd: s.peakEquityUsd, peakEquityBtc: s.peakEquityBtc};
        }
        return append('snapshot', {reason, pointMs, markBarMs: s.markBarMs, markPrice: s.markPrice,
            balanceBtc: s.balanceBtc, equityBtc: s.equityBtc, equityUsd: s.equityUsd, unrealizedBtc: s.unrealizedBtc,
            positionUsd: s.positionUsd, averagePrice: s.averagePrice, realizedBtcCum: s.realizedBtcCum,
            feesBtcCum: s.feesBtcCum, fundingBtcCum: s.fundingBtcCum, fundingThroughMs: s.fundingThroughMs,
            pendingFundingHours: s.pendingFundingHours, peakEquityUsd: s.peakEquityUsd,
            peakEquityBtc: s.peakEquityBtc, drawdownUsd: s.drawdownUsd, drawdownBtc: s.drawdownBtc});
    }

    /** Book a paper fill read for point T; returns the `paperFill` line. */
    function bookFill({cause, pointMs, decisionSeq, side, amountUsd, read}) {
        const r = paper.applyFill(S.account, {side, amountUsd, bar: read.bar, cause});
        S.account = r.account;
        const f = r.fill;
        if (read.laterBar) {
            alert('missing-bar', {pointMs, values: [read.bar.time_ms]});
        }
        const line = append('paperFill', {cause, pointMs, decisionSeq, barMs: read.bar.time_ms,
            laterBar: read.laterBar, side: f.side, amount: f.amount, open: f.open, fillPrice: f.fillPrice,
            slippageTicks: f.slippageTicks, tickSize: f.tickSize, feeRate: f.feeRate, feeBtc: f.feeBtc,
            realizedBtc: f.realizedBtc, positionAfter: f.positionAfter, averagePriceAfter: f.averagePriceAfter,
            retries: read.retries});
        S.fills.push(line);
        return line;
    }

    /** The paper fill of a trade decision of point T. Returns an exit code when the attempt stops, else null. */
    async function fillDecision(T, decision) {
        const read = await fillRead(T, Math.max(T + t.fillFirstTryMs, exNow()));
        if (read.stop) {
            return stop(read.stop, {pointMs: T});
        }
        if (!read.ok) {
            alert('read-failed', {pointMs: T, values: [T]});
            return stop('OF6', {pointMs: T});
        }
        const line = bookFill({cause: 'rebalance', pointMs: T, decisionSeq: decision.seq, side: decision.side,
            amountUsd: decision.orderAmount, read});
        const cause = limits('paperFill', line);
        return cause ? stop(cause, {pointMs: T}) : null;
    }

    async function missDay(T) {
        S.missed.add(T);
        alert('read-failed', {pointMs: T, values: [T]});
        return S.missed.size >= MAX_MISSED ? stop('OF1', {pointMs: T, values: [S.missed.size]}) : null;
    }

    // ---------------------------------------------------------------- one daily point

    /**
     * OF4 now: re-check the frozen state; a change stops the attempt as OF4. A HEAD or package-lock.json that cannot be
     * read (`{unreadable}`, ruling (A) on #383) is not a stop: its ALERT line, nothing written, exit 1, so the unit
     * starts the runner again and the start check decides. Returns an exit code, or null.
     */
    async function frozenNow(T) {
        const f = ctx.frozenCheck ? ctx.frozenCheck() : null;
        if (!f) {
            return null;
        }
        if (f.unreadable) {
            ctx.stderr(f.unreadable);
            return 1;
        }
        ctx.stderr(`ALERT | carry-fwd | OF4 ${f.which}: ${f.reason} | ${STOP_TEXT[1]}`);
        return stop('OF4', {pointMs: T, values: FROZEN_VALUE[f.which] ? [FROZEN_VALUE[f.which]] : []});
    }

    /** OF4 at a daily point: wait for it, then re-check the frozen state. Returns an exit code, or null. */
    async function frozenAt(T) {
        const cause = await waitUntil(T);
        if (cause) {
            return stop(cause, {pointMs: T});
        }
        return frozenNow(T);
    }

    async function dailyPoint(T) {
        // A daily snapshot of point 0 is written only after its OF5 ledger check passed: a restart inside point 0's
        // window after it resumes the decision and does not repeat the check (#390)
        const point0Recorded = T === point0Ms && ledger.records('snapshot')
            .some(s => s.reason === 'daily' && s.pointMs === point0Ms);
        if (T === point0Ms && !point0Recorded) {
            // OF5, ledger part (ruling 2): before any record of point 0, the ledger holds only its POINT0 line. A
            // restart inside point 0's window counts the clock-skew alerts of point 0's own tries as its own (#371)
            const chain = ledger.verifyChain();
            const own = ledger.records('alert').filter(a => a.code === 'clock-skew' && a.pointMs === point0Ms).length;
            if (!chain.ok || chain.lines - own !== 1) {
                return stop('OF5', {pointMs: T, values: [chain.lines]});
            }
        }
        const frozen = await frozenAt(T);
        if (frozen !== null) {
            return frozen;
        }
        const read = await decisionRead(T);
        if (read.stop) {
            return stop(read.stop, {pointMs: T});
        }
        if (!read.ok) {
            return missDay(T);
        }
        for (const p of [...S.lateRowWatch]) {
            if (read.rows.some(r => r.time_ms === p)) {
                alert('late-row', {pointMs: p, values: [p]});
                S.lateRowWatch.delete(p);
            }
        }
        S.account = paper.advance(S.account, {fundingRows: read.rows, bars: read.bars, toMs: T});
        if (T === point0Ms) {
            // OF5, account part, through the paper-account module: no position, equity exactly 1 BTC
            const s = paper.snapshotOf(S.account, {markPrice: read.close.close, markBarMs: read.close.time_ms});
            if (s.positionUsd !== 0 || s.equityBtc !== first.startingEquityBtc) {
                return stop('OF5', {pointMs: T, values: [s.positionUsd, s.equityBtc]});
            }
        }
        const snap = snapshot('daily', T, read.close);
        let cause = limits('snapshot', snap);
        if (cause) {
            return stop(cause, {pointMs: T});
        }
        const window = read.rows.filter(r => r.time_ms > T - LOOKBACK_MS && r.time_ms <= T)
            .map(r => ({time_ms: r.time_ms, interest_1h: r.interest_1h}));
        const d = core.decide({now: T, fundingRows: window, equity: snap.equityBtc, price: read.close.close,
            position: snap.positionUsd});
        const decision = append('decision', core.decisionRecord(d, {barMs: read.close.time_ms,
            balanceBtc: snap.balanceBtc, retries: read.retries, clockSkewMs: read.clockSkewMs,
            atMs: Math.round(exNow())}));
        S.decided.add(T);
        if (!read.rowT) {
            S.lateRowWatch.add(T);
        }
        if (decision.action === 'skip') {
            alert('skipped-day', {pointMs: T, values: [decision.rowsUsed, decision.coverage]});
        }
        ctx.stdout(`STATUS | carry-fwd | ${decision.target < 0 ? 'short' : 'flat'} | equity ${decision.equityBtc} ` +
            `BTC | ${decision.action}`);
        cause = limits('decision', decision);
        if (cause) {
            return stop(cause, {pointMs: T});
        }
        return decision.action === 'trade' ? fillDecision(T, decision) : null;
    }

    /** True when point T is the end point P of section 3.1. */
    function isEnd(T) {
        if (T >= point0Ms + CAP_DAYS * DAY_MS) {
            return true;
        }
        if (T < point0Ms + MIN_DAYS * DAY_MS) {
            return false;
        }
        let entered = false;
        for (const f of S.fills) {
            if (f.cause !== 'rebalance' || f.barMs >= T) {
                continue;
            }
            const k = fillKind(f);
            if (k === 'entry') {
                entered = true;
            } else if (k === 'exit' && entered) {
                return true;
            }
        }
        return false;
    }

    /** The end point P as the fills known now fix it: the first daily point at which `isEnd` holds. */
    function firstEnd() {
        let T = point0Ms;
        while (!isEnd(T)) {
            T += DAY_MS;
        }
        return T;
    }

    /**
     * The end snapshot's read at P when the decision read holds no 07:59 close (#381): a start after P's decision
     * window, or a read that failed by 08:02:00. P makes no decision, so its snapshot is not bound to the decision
     * window; it is bound to the end fill, which comes after it. One try at once, then one every 10 s, the last
     * starting by the fill read's last try (P + 29:50). The mark is the 07:59 close, or the latest bar in the day
     * before P when that bar is absent, as the evaluation's rebuild marks a point (src/forward/paperaccount.js,
     * `rebuild`).
     * Returns {stop} when a hook stopped the wait, {ok: false} when nothing could be marked, or the read.
     */
    async function endRead(P) {
        const rowsFrom = withUncharged(P - LOOKBACK_MS);
        const barsFrom = withUncharged(P - DAY_MS);
        let next = exNow();
        while (next <= P + t.fillLastTryMs) {
            const cause = await waitUntil(next);
            if (cause) {
                return {stop: cause};
            }
            const started = exNow();
            try {
                const rows = await reader.fundingRows({fromMs: rowsFrom, toMs: P});
                const bars = await readBars(barsFrom, P);
                // The bars start in [barsFrom, P), in time order: the last one is the latest before P
                const last = bars[bars.length - 1];
                const close = last && last.time_ms >= P - DAY_MS ? last : null;
                if (close) {
                    return {ok: true, rows, bars, close};
                }
            } catch (err) {
                if (!isRetriable(err)) {
                    break;
                }
            }
            next = Math.max(next, started) + t.retryEveryMs;
        }
        return {ok: false};
    }

    /**
     * Point P: the `end` snapshot, no decision, the end close of a short, then `stopped`. The end close is booked only
     * after P's end snapshot (#381; E2 flags an end fill with no end snapshot at its bar): with no end snapshot, the
     * stopped record keeps the open position and the evaluation closes it (section 3.4).
     */
    async function endPoint(P, {resume = false} = {}) {
        // A restart after P's end snapshot resumes here: the snapshot is in the ledger
        let snapped = resume;
        if (!resume) {
            const frozen = await frozenAt(P);
            if (frozen !== null) {
                return frozen;
            }
            let read = await decisionRead(P);
            if (read.stop) {
                return stop(read.stop, {pointMs: P});
            }
            if (!read.ok) {
                read = await endRead(P);
                if (read.stop) {
                    return stop(read.stop, {pointMs: P});
                }
            }
            if (read.ok) {
                S.account = paper.advance(S.account, {fundingRows: read.rows, bars: read.bars, toMs: P});
                // The end snapshot is a snapshot: the limits of section 3.2 run after it, as after any other
                const trip = limits('snapshot', snapshot('end', P, read.close));
                snapped = true;
                if (trip) {
                    return stop(trip, {pointMs: P});
                }
            } else {
                alert('read-failed', {pointMs: P, values: [P]});
            }
        }
        // A restart after the end close was booked: the rebuilt account holds it, and it is not booked again
        const booked = S.fills.find(f => f.cause === 'end');
        let closeFillSeq = booked ? booked.seq : null;
        if (!booked && snapped && S.account.positionUsd < 0) {
            const fill = await fillRead(P, Math.max(P + t.fillFirstTryMs, exNow()));
            if (fill.stop) {
                return stop(fill.stop, {pointMs: P});
            }
            if (fill.ok) {
                closeFillSeq = bookFill({cause: 'end', pointMs: P, decisionSeq: null, side: 'buy',
                    amountUsd: -S.account.positionUsd, read: fill}).seq;
            } else {
                alert('read-failed', {pointMs: P, values: [P]});
            }
        }
        append('stopped', {cause: 'end', positionUsd: S.account.positionUsd, closeFillSeq,
            lastSnapshotSeq: run.lastSnapshotSeq()});
        return 0;
    }

    // ---------------------------------------------------------------- start: restart and missed days

    /** After point 0, on a restart: rebuild the account from the ledger and check it against the last snapshot. */
    async function rebuildAtRestart() {
        const fills = ledger.records('paperFill');
        const lastSnap = ledger.last('snapshot');
        const deadline = exNow() + t.restartReadMs;
        let data = null;
        let next = exNow();
        let firstTry = true;
        while (!data && next <= deadline) {
            // The first try is at once, with no poll, so that a kill switch found at start stops a rebuilt account
            const cause = firstTry ? null : await waitUntil(next);
            firstTry = false;
            if (cause) {
                return {stop: cause};
            }
            const started = exNow();
            try {
                const endMs = Math.floor(exNow() / MINUTE_MS) * MINUTE_MS;
                const rows = await reader.fundingRows({fromMs: point0Ms - LOOKBACK_MS, toMs: endMs});
                // From a day before point 0: the rebuild marks point 0 at its 07:59 close, or at the latest bar in
                // the day before it when that bar is absent
                const bars = await readBars(point0Ms - DAY_MS, endMs);
                data = {rows, bars, endMs};
            } catch (err) {
                if (!isRetriable(err)) {
                    break;
                }
            }
            next = Math.max(next, started) + t.retryEveryMs;
        }
        if (!data || !data.bars.length) {
            return {fail: 'the restart reads did not complete'};
        }
        const rebuildFrom = (paperFills) => paper.rebuild({point0: first, paperFills, fundingRows: data.rows,
            bars: data.bars, endMs: data.endMs}).account;
        let before;
        try {
            S.account = rebuildFrom(fills);
            // OF3 compares like with like (ruling 1): the position rebuilt from the fills written before that snapshot
            before = lastSnap ? rebuildFrom(fills.filter(f => f.seq < lastSnap.seq)) : null;
        } catch (err) {
            // The public data cannot rebuild the account (a whole day without a bar): nothing is written
            return {fail: `the account cannot be rebuilt from the public data (${err.message})`};
        }
        S.fills = fills.slice();
        if (lastSnap) {
            const pos = before.positionUsd;
            if (Math.abs(pos - lastSnap.positionUsd) > RECONCILE_USD) {
                return {cause: 'OF3', values: [pos, lastSnap.positionUsd]};
            }
        }
        // The restart check has passed: a stop from here closes the rebuilt position (section 3.2)
        S.accountKnown = true;
        const peakSnap = ledger.records('snapshot').filter(x => rules.peakSnapshotReasons.includes(x.reason)).pop();
        S.peaks = peakSnap ? {peakEquityUsd: peakSnap.peakEquityUsd, peakEquityBtc: peakSnap.peakEquityBtc} : null;
        // The start's poll, on the rebuilt account: a stop at a start writes no `restart` alert and no restart
        // snapshot (section 3.1); the stop closes the rebuilt position
        const atStart = await pollNow();
        if (atStart) {
            return {stop: atStart};
        }
        const mark = data.bars[data.bars.length - 1];
        const snap = snapshot('restart', rules.restartSnapshotPointMs, mark);
        alert('restart', {positionUsd: S.account.positionUsd, values: [S.account.positionUsd]});
        return {snap};
    }

    /**
     * The start: one poll at once (the kill-switch file found at a start), then, after point 0, the restart rebuild
     * and the missed days. On a restart with a snapshot the poll runs inside the rebuild, after the restart check and
     * before the restart records, so that a stop at a start writes neither (section 3.1). Returns an exit code, or
     * null to go on to the daily points.
     */
    async function start() {
        const now = exNow();
        const rebuild = now >= point0Ms && ctx.restart && ledger.last('snapshot');
        if (!rebuild) {
            const atStart = await pollNow();
            if (atStart) {
                return stop(atStart);
            }
        }
        if (now < point0Ms) {
            return null;
        }
        // A restart rebuilds and reconciles once the account has a record. With only the POINT0 line (and perhaps
        // alerts) there is nothing to rebuild, and a restart inside point 0's window must leave the ledger as OF5
        // requires it
        if (rebuild) {
            const r = await rebuildAtRestart();
            if (r.stop) {
                return stop(r.stop);
            }
            if (r.fail) {
                // Ruling 5: nothing is written; the unit restarts the runner
                ctx.stderr(`ALERT | carry-fwd | restart: ${r.fail} | the unit restarts it; check the public API`);
                return rules.restartReadFailExitCode;
            }
            if (r.cause) {
                return stop(r.cause, {values: r.values});
            }
            const cause = limits('snapshot', r.snap);
            if (cause) {
                return stop(cause);
            }
        }
        S.fills = ledger.records('paperFill');
        // A restart after P's end snapshot: finish the end procedure, nothing else. OF4 is checked first, as at P
        // itself (#371): the end close is a write like any other
        const endSnap = ledger.records('snapshot').find(s => s.reason === 'end');
        if (endSnap) {
            const frozen = await frozenNow(endSnap.pointMs);
            return frozen !== null ? frozen : endPoint(endSnap.pointMs, {resume: true});
        }
        for (const d of ledger.records('decision')) {
            S.decided.add(d.pointMs);
        }
        const recordedMiss = new Set(ledger.records('alert').filter(a => a.code === 'read-failed')
            .map(a => a.pointMs));
        for (let T = point0Ms; T <= pointAtOrBefore(now) && !isEnd(T); T += DAY_MS) {
            if (S.decided.has(T)) {
                continue;
            }
            if (recordedMiss.has(T)) {
                // A day already recorded as missed stays missed: it is never caught up later in the day, even by a
                // restart inside its window (section 3.3, OF1)
                S.missed.add(T);
                continue;
            }
            if (now <= T + t.decisionLastTryMs) {
                continue;
            }
            S.missed.add(T);
            // Ruling 5: a day missed because the runner started late is a read-failed alert
            alert(rules.lateStartMissAlert, {pointMs: T, values: [T]});
        }
        if (S.missed.size >= MAX_MISSED) {
            return stop('OF1', {values: [S.missed.size]});
        }
        // A trade decision with no fill: complete it by the same read until T + 30:00, else OF6
        const last = ledger.last('decision');
        if (last && last.action === 'trade' && !S.fills.some(f => f.decisionSeq === last.seq)) {
            if (now < last.pointMs + t.fillDeadlineMs) {
                return fillDecision(last.pointMs, last);
            }
            alert('read-failed', {pointMs: last.pointMs, values: [last.pointMs]});
            return stop('OF6', {pointMs: last.pointMs});
        }
        return null;
    }

    // ---------------------------------------------------------------- the attempt

    async function attempt() {
        if (ctx.scratch) {
            // `--scratch-state`: it starts, has run its start checks and read public data, and waits. No decision.
            for (let cause = await pollNow(); ; cause = await waitUntil(exNow() + t.killSwitchCheckMs)) {
                if (cause) {
                    return stop(cause);
                }
            }
        }
        const started = await start();
        if (started !== null) {
            return started;
        }
        // A restart after P (no `end` snapshot yet) still ends the test at P, never at a later point
        let T = Math.min(Math.max(point0Ms, pointAtOrBefore(exNow())), firstEnd());
        // Never past the end point P: a late start on P's day still ends the test there
        while (!isEnd(T) && (S.decided.has(T) || S.missed.has(T) || exNow() > T + t.decisionLastTryMs)) {
            T += DAY_MS;
        }
        for (;;) {
            if (isEnd(T)) {
                return endPoint(T);
            }
            const code = await dailyPoint(T);
            if (code !== null) {
                return code;
            }
            T += DAY_MS;
        }
    }

    /**
     * A ledger refusal (#371): the attempt stops as OF2. The account in memory may be ahead of the ledger (the refused
     * record was not written), so the stop makes no close and `stopped` keeps the ledger's position, as a stop before
     * the restart check does (ruling 8). Nothing is written after `stopped`, and nothing when the ledger cannot say.
     */
    async function stopAfterRefusal() {
        let noWrite = S.stopped;
        try {
            noWrite = noWrite || Boolean(ledger.last('stopped'));
        } catch (e) {
            noWrite = true;
        }
        if (noWrite) {
            return 0;
        }
        S.accountKnown = false;
        try {
            return await stop('OF2');
        } catch (e) {
            // The ledger refused the stop's records too: the unexpected-error line already names OF2
            return 0;
        }
    }

    try {
        if (ctx.stopAtStart) {
            // A stop the start checks found (OF4 at start, #371): before the restart check, so no close (ruling 8);
            // before point 0 only `stopped` (section 3.3, errata 1)
            S.accountKnown = false;
            return await stop(ctx.stopAtStart.cause, {values: ctx.stopAtStart.values || []});
        }
        return await attempt();
    } catch (err) {
        if (isLedgerRefusal(err) && err.code === 'CHANGED') {
            // OF2: the ledger changed under this handle, which can take no record (section 3.3)
            ctx.stderr(alertLine('OF2', []));
            return 0;
        }
        if (isLedgerRefusal(err)) {
            ctx.stderr(unexpectedErrorLine(err, UNEXPECTED_NEXT.ledger));
            return stopAfterRefusal();
        }
        throw err;
    }
}

module.exports = {runAttempt, pointAtOrBefore, fillKind, alertLine, unexpectedErrorLine, isLedgerRefusal,
    LEDGER_REFUSALS,
    UNEXPECTED_NEXT, BAR_CHUNK_MS, MIN_DAYS, CAP_DAYS, MAX_MISSED, RECONCILE_USD, ALERT_TEXT, CONTRACT_USD};
