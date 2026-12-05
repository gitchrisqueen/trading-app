/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * What the carry paper runner (scripts/forward/carry-paper.js, issue #338) is given, in one place. The shapes are
 * section 5.3 of docs/go-no-go/forward-test-carry-testnet.md as merged (b74351b), with the details the data build
 * settled when it merged: the reader `src/forward/publicreader.js` (#343, PR #347), the ledger `src/forward/ledger.js`
 * and the paper-account module `src/forward/paperaccount.js` (#345, PRs #348 and #350). The runner only calls them;
 * it never reimplements them. scripts/forward/carry-paper-modules.js loads them.
 *
 * The runner's own seams for #339 (risk limits, the kill switch and the stop procedure) are HOOK_NAMES below.
 */

/**
 * The public data reader (section 5.3, #343). Every method reads; none can send an order. A failed call throws a
 * PublicReadError whose `retriable` is a boolean. The runner retries; the reader never does.
 * @typedef {Object} Reader
 * @property {function(): Promise<{ms: number}>} serverTime                         `public/get_time`
 * @property {function({fromMs: number, toMs: number}): Promise<Array<FundingRow>>} fundingRows
 *           hourly rows with `fromMs < time_ms <= toMs`, oldest first (`public/get_funding_rate_history`). The
 *           runner calls it with `fromMs = T - 7 d`, `toMs = T`: the frozen rule's window, 168 rows. A row in the
 *           window off the hour or with a non-finite rate throws a non-retriable PublicReadError (`bad-shape`)
 * @property {function({fromMs: number, toMs: number}): Promise<Array<MinuteBar>>} minuteBars
 *           the bars that start in `[fromMs, toMs)`, oldest first (`public/get_tradingview_chart_data`, resolution 1)
 * @property {function(number): Promise<(MinuteBar|null)>} minuteBar  the bar that starts at `ms`, or null
 */

/**
 * @typedef {Object} FundingRow
 * @property {number} time_ms      the END of the hour the row covers
 * @property {number} interest_1h
 * @property {number} interest_8h
 */

/**
 * @typedef {Object} MinuteBar
 * @property {number} time_ms      the bar's start
 * @property {number} open
 * @property {number} close
 */

/**
 * The ledger (section 5.3, #345): one hash-chained `ledger.jsonl` per attempt. Every line is one flat JSON object
 * with `seq`, `kind`, `prev` and the kind's fields.
 * @typedef {Object} Ledger
 * @property {function(string, Object): Object} append  `(kind, record)`: one of LEDGER_KINDS; returns the line
 * @property {function(): Object} firstLine              the POINT0 line (seq 0, kind `point0`)
 * @property {function(string): (Object|null)} last     the newest line of that kind
 * @property {function(): {ok: boolean, lines: number, headSha256: string, firstBadSeq: (number|null)}} verifyChain
 * @property {function(string): Array<Object>} records  every line of that kind, oldest first
 */

/**
 * The ledger module: `createLedger({dir, point0})` writes the POINT0 line and fails if `ledger.jsonl` exists;
 * `openLedger({dir, expectedPoint0})` opens an existing one, verifies its chain and requires its POINT0 line to equal
 * `expectedPoint0` (the runner always passes it). Nothing can be appended after the `stopped` line.
 * @typedef {Object} LedgerModule
 */

/**
 * The paper-account module (section 5.3, #345, `src/forward/paperaccount.js`): pure, no I/O.
 * @typedef {Object} PaperAccount
 * @property {function(number): Object} newAccount
 * @property {function(Object, {side: string, amountUsd: number, bar: MinuteBar, cause: string}):
 *           {account: Object, fill: Object}} applyFill
 * @property {function(Object, {fundingRows: Array, bars: Array, toMs: number}): Object} advance
 * @property {function(Object, {markPrice: number, markBarMs: number, peaks: (Object|null)}): Object} snapshotOf
 *           every `snapshot` value, `equityUsd`, the peaks and the drawdowns included; `peaks` are the running
 *           peaks (`{peakEquityUsd, peakEquityBtc}`, null before the first)
 * @property {function({point0: Object, paperFills: Array, fundingRows: Array, bars: Array, endMs: number}):
 *           {account: Object, series: Array, fills: Array}} rebuild
 */

/** The kinds the runner appends (section 5.3). `point0` is line 0 and only `createLedger` writes it. */
const LEDGER_KINDS = Object.freeze(['decision', 'paperFill', 'snapshot', 'alert', 'stopped']);

/** Kinds a `--scratch-state` run may never append: it never records a decision (section 6). */
const SCRATCH_REFUSED_KINDS = Object.freeze(['decision', 'paperFill']);

/** The literal approval id of the POINT0 line (section 5.3). */
const APPROVAL_ID = 'ruling-279-2026-12-05';

/** The alert codes of section 5.3. */
const ALERT_CODES = Object.freeze(['read-failed', 'skipped-day', 'late-row', 'missing-bar', 'clock-skew',
    'restart', 'RL1', 'RL2', 'RL4', 'RL5', 'OF1', 'OF2', 'OF3', 'OF4', 'OF5', 'OF6']);

const READER_METHODS = Object.freeze(['serverTime', 'fundingRows', 'minuteBars', 'minuteBar']);
const LEDGER_METHODS = Object.freeze(['append', 'firstLine', 'last', 'verifyChain', 'records']);
const LEDGER_MODULE_EXPORTS = Object.freeze(['createLedger', 'openLedger']);
const PAPER_ACCOUNT_EXPORTS = Object.freeze(['newAccount', 'applyFill', 'advance', 'snapshotOf', 'rebuild']);

/**
 * The runner's seams for #339, built by scripts/forward/carry-paper-limits.js (`createHooks`). Each is optional; with
 * none, the loop's defaults change nothing.
 * - `checkLimits({after, line, account, run})`: called after every `decision`, `paperFill` and `snapshot` line.
 *   #339 checks RL1, RL2 and RL4 after a decision and a snapshot, RL5 after a snapshot (section 3.2), nothing after
 *   a fill, and OF2 after a snapshot. Returns null, or the cause that stops the attempt (`RL1`, ...), or
 *   `{cause, values}`.
 * - `poll({run})`: called at least every `killSwitchCheckMs` while the runner waits, and once after the start (the
 *   kill-switch file, section 3.4). Returns null, a cause or `{cause, values}`.
 * - `killSwitchAtStart({ledger, state})`: the kill-switch file exists at a start that has a ledger. Returns the exit
 *   code, or null to start the attempt so that its first poll stops it (#339 returns null).
 * - `stop(run, {cause, pointMs, values})`: the stop procedure (section 3.2). Returns the exit code. The loop's
 *   default is the branch of section 3.2 where the closing bar is not read: an `alert` (when the cause is an alert
 *   code) and the `stopped` record with a null `closeFillSeq` and the open position.
 */
const HOOK_NAMES = Object.freeze(['checkLimits', 'poll', 'killSwitchAtStart', 'stop']);

function assertShape(obj, methods, what) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
        throw new Error(`${what} must be an object with ${methods.join(', ')}`);
    }
    for (const m of methods) {
        if (typeof obj[m] !== 'function') {
            throw new Error(`${what} has no ${m}()`);
        }
    }
    return obj;
}

/** @returns {Reader} */
const assertReader = (reader) => assertShape(reader, READER_METHODS, 'the public data reader');
/** @returns {Ledger} */
const assertLedger = (ledger) => assertShape(ledger, LEDGER_METHODS, 'the ledger');
/** @returns {LedgerModule} */
const assertLedgerModule = (mod) => assertShape(mod, LEDGER_MODULE_EXPORTS, 'the ledger module');
/** @returns {PaperAccount} */
const assertPaperAccount = (mod) => assertShape(mod, PAPER_ACCOUNT_EXPORTS, 'the paper-account module');

function assertHooks(hooks) {
    for (const key of Object.keys(hooks || {})) {
        if (!HOOK_NAMES.includes(key)) {
            throw new Error(`unknown hook ${key}`);
        }
        if (hooks[key] !== undefined && typeof hooks[key] !== 'function') {
            throw new Error(`hook ${key} must be a function`);
        }
    }
    return hooks || {};
}

/**
 * Whether a failed read may be tried again. Section 5.3: a failed call throws a PublicReadError with a boolean
 * `retriable`. Anything else (a bug, a malformed reply the reader did not classify) is not retried. This is the one
 * place that decides: an error it does not accept ends the read at once (a missed day for a decision read, OF6 for a
 * fill read, exit 1 for the restart reads). The reader's non-retriable `bad-shape` is one such error (coordinator
 * ruling, 2026-12-05).
 */
function isRetriable(err) {
    return Boolean(err) && err.name === 'PublicReadError' && err.retriable === true;
}

/**
 * The ledger a `--scratch-state` run gets: the same ledger, except that a decision or a paper fill is refused.
 * @param {Ledger} ledger
 * @returns {Ledger}
 */
function guardScratchLedger(ledger) {
    return {
        append(kind, record) {
            if (SCRATCH_REFUSED_KINDS.includes(kind)) {
                throw new Error(`scratch state: the runner never records a decision (refused a ${kind} line)`);
            }
            return ledger.append(kind, record);
        },
        firstLine: () => ledger.firstLine(),
        last: (kind) => ledger.last(kind),
        verifyChain: () => ledger.verifyChain(),
        records: (kind) => ledger.records(kind),
    };
}

module.exports = {LEDGER_KINDS, SCRATCH_REFUSED_KINDS, APPROVAL_ID, ALERT_CODES, READER_METHODS, LEDGER_METHODS,
    LEDGER_MODULE_EXPORTS, PAPER_ACCOUNT_EXPORTS, HOOK_NAMES, assertReader, assertLedger, assertLedgerModule,
    assertPaperAccount, assertHooks, isRetriable, guardScratchLedger};
