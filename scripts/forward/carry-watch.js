#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The liveness watcher of the carry paper test (issue #340; section 6 and section 9 item 8 of
 * docs/go-no-go/forward-test-carry-testnet.md). A systemd timer runs it at 08:15 UTC and then every hour,
 * independent of the runner. It holds no key and makes no network call: its only inputs are
 *
 *   - four environment variables, set in a drop-in of the watcher's service:
 *       CARRY_FWD_WATCH_UNIT       the runner's unit, e.g. carry-fwd-paper.service
 *       CARRY_FWD_WATCH_LEDGER     the absolute path of ledger.jsonl, or of the folder that holds it
 *       CARRY_FWD_WATCH_STATUS     the absolute path of the status file it writes
 *       CARRY_FWD_WATCH_SELF_UNIT  the watcher's own unit, `%n` in the drop-in (systemd writes its name)
 *   - `systemctl --user show <unit>`, run through an injectable executor, and
 *   - the ledger file, read only (JSON Lines, the record format of section 5.3). The hash chain is the ledger's own
 *     concern (verifyChain); the watcher only reads the records it needs and skips a line that does not parse.
 *
 * Checks, each a failing-check id in the status file (section 6, "Liveness watcher"):
 *   unit-inactive      the unit's ActiveState is not `active`. Checked at all times.
 *   no-status-today    after 08:20 UTC, the ledger holds no `decision` record for today's 08:00 point. The `STATUS`
 *                      line of section 6 goes to the unit's journal, not to the ledger, and the watcher reads
 *                      the ledger only. Section 5.3 has the runner append one `decision` record at every point from
 *                      point 0, for a trade, a hold and a skipped day alike, by 08:03 and before the STATUS line, so
 *                      the decision record is the ledger's proof of today's STATUS. A missed day has none: that
 *                      alerts, which is intended (a missed day is OF1).
 *   snapshot-stale     the newest `decision` or `snapshot` record is 25 hours old or more.
 *   stopped-position-open   the ledger holds a `stopped` record and the position after it is not 0. It replaces the
 *                      ALERT of the two data checks above, which would read as a missed decision after a stop: the
 *                      runner has stopped, no decision is due, and the evaluation must close the position (3.4).
 * The two data checks apply only at or after the POINT0 time read from the ledger's first line. Before it, the
 * ledger holds nothing but that line (section 3.1), so only the unit is checked. With no readable POINT0 line (no
 * ledger yet, or a first line that is not one) the same holds, because no point 0 is known. A point 0 with no record
 * after it is given 20 minutes of grace before it counts as stale.
 *
 * A ledger that cannot be read (a folder not bound into the unit, a file over the size cap, any error but "no file
 * yet") writes one `ledger-unreadable:<code>` ALERT per code per day: it is an alert only, not a failing-check id. A
 * CARRY_FWD_WATCH_LEDGER that is neither an existing file nor an existing folder is refused with exit 2 (a mistyped
 * name must not read as "no ledger yet"); a path named ledger.jsonl that does not exist yet, and an empty folder, are
 * the two ways a ledger that does not exist yet is allowed before point 0. A record whose time is out of range
 * or more than 5 minutes ahead of the clock is skipped. Nothing escapes `main`: a failed run writes one ALERT and
 * exits 1.
 *
 * Every run rewrites the status file (schema carry-fwd-watch-status/1, see the comment on #340), atomically, mode
 * 0600, with only the fields of the schema. Each distinct failure also writes one
 *   ALERT | carry-fwd-watch | <what> | <next action>
 * line to standard error (the unit's journal), once per UTC day: a small dedup record next to the status file
 * remembers which were written. Once the ledger holds a `stopped` record and the last position is 0, the watcher stands
 * down: it keeps writing the status file and raises no ALERT.
 *
 * A missed decision point is a `read-failed` alert for a point that has no `decision` record. The status file counts
 * them (`missed_points`) and names the newest (`last_missed_point`), so that a first miss, which the runner survives
 * (a second one is OF1), is still visible to the daily reader.
 *
 * The journal archive (issue #376). journald keeps 7 days; the paper test runs up to 26 weeks, and section 3.4
 * relies on the runner's `ALERT | carry-fwd` and `STATUS` lines as the evidence for a stop. Every run reads the runner
 * unit's journal and the watcher's own (#383 item 7, section 6) since the last cursor, in one call through the same
 * executor (`journalctl --user -u <unit> -u <own unit> --cursor=<cursor> --output=json`, or `--since` on the first
 * run): one cursor covers both units. It keeps only the `ALERT | carry-fwd |`, `ALERT | carry-fwd-watch |` and `STATUS`
 * lines and appends them, each with its journal time, to `journal-archive.log` next to the status file (mode 0600,
 * opened for append only, never truncated). The newest cursor goes into the status file (`journal_cursor`) only after
 * the append is written and fsynced, so a crash between the two writes a line at most twice and never loses one. The
 * cursor is read back with `--cursor`, which includes the entry the cursor names: when that entry is not the first
 * one returned, journald has rotated it away. That writes a `GAP` line and one ALERT, and the run restarts from
 * `--since` the time inside the cursor. At the size cap the run raises one ALERT, appends nothing and keeps the cursor.
 * A journalctl failure raises one ALERT and keeps the cursor.
 *
 * Exit code: 0 after a run (whatever it found), 1 when a state file could not be written, 2 on a bad configuration.
 */

const fs = require('fs');
const path = require('path');

const SCHEMA = 'carry-fwd-watch-status/1';
const DEDUP_SCHEMA = 'carry-fwd-watch-dedup/1';
const LABEL = 'carry-fwd-watch';
/** `clean` cuts every ALERT field here: a next action longer than this loses its end in the journal. */
const MAX_FIELD_CHARS = 300;
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const POINT_OFFSET_MS = 8 * HOUR_MS;
const DECISION_DUE_MS = 20 * 60000;
const SNAPSHOT_MAX_AGE_MS = 25 * HOUR_MS;
const SYSTEMCTL_TIMEOUT_MS = 15000;
const FUTURE_SKEW_MS = 5 * 60000;
const MAX_TIME_MS = 8.64e15;
/** A ledger holds a few tens of kilobytes a day; one past this size is not read, and is reported as unreadable. */
const MAX_LEDGER_BYTES = 64 * 1024 * 1024;

const ENV_UNIT = 'CARRY_FWD_WATCH_UNIT';
const ENV_LEDGER = 'CARRY_FWD_WATCH_LEDGER';
const ENV_STATUS = 'CARRY_FWD_WATCH_STATUS';
const ENV_SELF_UNIT = 'CARRY_FWD_WATCH_SELF_UNIT';
const UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,200}\.service$/;
const LEDGER_FILE = 'ledger.jsonl';
const ARCHIVE_FILE = 'journal-archive.log';
/** The runner writes a few hundred bytes of ALERT and STATUS lines a day: 16 MiB is years of headroom. */
const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_ARCHIVE_LINE_CHARS = 4096;
/** The first run, and a run after a lost cursor with no time in it, ask for this much: journald holds 7 days. */
const JOURNAL_LOOKBACK_MS = 8 * DAY_MS;
const JOURNALCTL_OPTIONS = Object.freeze({timeout: 30000, maxBuffer: 16 * 1024 * 1024});
/** A journald cursor is `s=..;i=..;b=..;m=..;t=..;x=..`, all hex. It goes into an argument, so it is checked. */
const CURSOR_PATTERN = /^(?:[a-z]=[0-9a-f]{1,64};){0,7}[a-z]=[0-9a-f]{1,64}$/;
/** The runner's `ALERT | carry-fwd |` lines, the watcher's own `ALERT | carry-fwd-watch |` lines, and `STATUS`. */
const KEEP_PATTERN = /^(?:ALERT \| carry-fwd(?:-watch)? \||STATUS)/;

/** The properties asked of systemctl. LoadState is read only to tell a unit that is not installed. */
const SHOW_PROPERTIES = Object.freeze(['LoadState', 'ActiveState', 'SubState', 'Result', 'ExecMainStatus',
    'NRestarts']);
const STATUS_KEYS = Object.freeze(['schema', 'checked_at', 'unit', 'unit_active', 'inactive_reason', 'systemd',
    'last_heartbeat', 'status_line_today', 'missed_points', 'last_missed_point', 'snapshot_age_hours', 'stopped',
    'last_position_usd', 'failing_checks', 'stood_down', 'journal_cursor']);
const SYSTEMD_KEYS = Object.freeze(['ActiveState', 'SubState', 'Result', 'ExecMainStatus', 'NRestarts']);
const STOPPED_KEYS = Object.freeze(['cause', 'at']);
const INACTIVE_REASONS = Object.freeze(['stopped-by-runner', 'failed', 'start-limit-hit', 'stopped-by-operator',
    'not-loaded', 'start-condition-failed', 'unknown']);
const CHECKS = Object.freeze(['unit-inactive', 'no-status-today', 'snapshot-stale', 'stopped-position-open']);
// Section 3.4: RL1, RL2, RL4, RL5 (RL3 and RL6 do not exist in paper mode), OF1 to OF6, end, owner, operator:<RL|OF>.
const CAUSE_PATTERN = /^(RL[1245]|OF[1-6]|end|owner|operator:(RL[1245]|OF[1-6]))$/;
const ISO_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

const NEW_ATTEMPT = 'the next step is a new attempt under a new freeze PR (section 3.3), not a restart of this one';
const NEXT_ACTION = Object.freeze({
    'stopped-by-runner': 'the runner stopped (see the stopped record) and the position is not flat: read the stopped ' +
        'record and the journal, then close the position as the pre-registration says; ' + NEW_ATTEMPT,
    'failed': 'read the unit journal for the exit reason, then follow section 3.3 of the pre-registration; ' +
        'reset-failed and start only if no stop of the runner shows in the journal',
    'start-limit-hit': 'the unit hit its restart limit: read the unit journal, report it, and follow section 6 of ' +
        'the pre-registration (reset-failed, then start, see the README) unless a stop of the runner shows in the ' +
        'journal',
    'stopped-by-operator': 'the unit is inactive and the ledger has no stopped record: read the unit journal first; ' +
        'an OF2 or OF3 stop writes no record, and then ' + NEW_ATTEMPT + '; do not start the unit before the cause ' +
        'is known',
    'not-loaded': 'the unit is not installed or its name is wrong: check CARRY_FWD_WATCH_UNIT and the installed units',
    'start-condition-failed': 'a start check failed before the runner ran, so no ledger record was written: restore ' +
        'the forward frozen checkout (clean, plain clone, no core.fsmonitor); the unit restarts itself within 60 s, ' +
        'start it by hand only if it shows failed; each day without a decision counts toward OF1',
    'unknown': 'read the raw fields in the status file and the unit journal',
    'no-status-today': 'read the unit journal and the ledger for the missed decision, then follow section 3.3 of ' +
        'the pre-registration',
    'snapshot-stale': 'read the unit journal and the ledger: the runner has written no decision or snapshot for ' +
        '25 hours',
    'stopped-position-open': 'the runner stopped and left a position open: read the stopped record and the journal, ' +
        'report it, and let the evaluation close the position as section 3.4 says; ' + NEW_ATTEMPT
});

// ------------------------------------------------------------------ small helpers

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/** ISO time to the second, as in the status file: 2026-12-09T09:15:02Z. */
function isoSecond(ms) {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** One printable-ASCII line fragment with no `|`, no `://` and no `@`, at most 300 characters. */
function clean(text) {
    return String(text).replace(/[^\x20-\x7e]/g, '?').replace(/\|/g, '/').replace(/:\/\//g, ':/').replace(/@/g, '(at)')
        .slice(0, MAX_FIELD_CHARS);
}

function alertLine(what, next) {
    return `ALERT | ${LABEL} | ${clean(what)} | ${clean(next)}`;
}

// ------------------------------------------------------------------ the executor

/**
 * Wraps child_process.execFile as `exec(file, args, options) => Promise<stdout>`. An argument list, no shell, a
 * timeout; `options` may raise the timeout and the output buffer (journalctl).
 * @param {Function} [execFile]
 */
function createExec(execFile) {
    const run = execFile || require('child_process').execFile;
    return (file, args, options) => new Promise((resolve, reject) => {
        const limits = Object.assign({timeout: SYSTEMCTL_TIMEOUT_MS, maxBuffer: 1 << 16}, options);
        run(file, args, limits, (err, stdout) => {
            if (err) {
                reject(err);
                return;
            }
            resolve(typeof stdout === 'string' ? stdout : String(stdout && stdout.stdout));
        });
    });
}

/**
 * The text of `systemctl --user show` as the fields the watcher knows. Anything else is dropped; a value that is not
 * of the expected shape becomes null, so that nothing from systemctl is passed through unchecked.
 */
function parseShow(text) {
    const raw = {};
    for (const line of String(text).split('\n')) {
        const eq = line.indexOf('=');
        if (eq > 0) {
            raw[line.slice(0, eq)] = line.slice(eq + 1).trim();
        }
    }
    const word = (k) => (/^[a-z][a-z-]{0,40}$/.test(raw[k] || '') ? raw[k] : null);
    const count = (k) => (/^\d{1,9}$/.test(raw[k] || '') ? Number(raw[k]) : null);
    return {LoadState: word('LoadState'), ActiveState: word('ActiveState'), SubState: word('SubState'),
        Result: word('Result'), ExecMainStatus: count('ExecMainStatus'), NRestarts: count('NRestarts')};
}

const EMPTY_SYSTEMD = Object.freeze({LoadState: null, ActiveState: null, SubState: null, Result: null,
    ExecMainStatus: null, NRestarts: null});

// ------------------------------------------------------------------ the ledger

/** True when the parent folder of the ledger path can be read: its absence means a wrong or unbound path. */
function folderExists(ledgerPath, fsApi) {
    try {
        if (fsApi.statSync(ledgerPath).isDirectory()) {
            return true;
        }
    } catch (err) {
        // the path itself is missing: look at its parent
    }
    try {
        return fsApi.statSync(path.dirname(ledgerPath)).isDirectory();
    } catch (err) {
        return false;
    }
}

/**
 * The refusal of a ledger path that is neither an existing file, nor an existing folder that holds ledger.jsonl or is
 * empty (the pre-point-0 state), nor the not-yet-existing ledger.jsonl itself. A name that exists nowhere and is not
 * ledger.jsonl is a mistyped path: left alone it would read as "no ledger yet" for the whole attempt. Any other failure
 * is left to readLedger, which reports it as an unreadable ledger.
 * @returns {(string|null)} the ALERT line, or null when the path may be read
 */
function checkLedgerPath(ledgerPath, fsApi) {
    const refuse = (why) => alertLine(`${ENV_LEDGER} ${why}`, 'fix the drop-in: it must name ledger.jsonl or the ' +
        'folder that holds it');
    let stat;
    try {
        stat = fsApi.statSync(ledgerPath);
    } catch (err) {
        if (err && err.code === 'ENOENT' && path.basename(ledgerPath) !== LEDGER_FILE) {
            return refuse('names nothing that exists and is not ledger.jsonl');
        }
        return null;
    }
    if (!stat.isDirectory()) {
        return null;
    }
    try {
        fsApi.statSync(path.join(ledgerPath, LEDGER_FILE));
        return null;
    } catch (err) {
        if (!(err && err.code === 'ENOENT')) {
            return null;
        }
    }
    try {
        return fsApi.readdirSync(ledgerPath).length === 0 ? null : refuse('is a folder with no ledger.jsonl in it');
    } catch (err) {
        return null;
    }
}

function errorCode(err) {
    return String((err && err.code) || 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 20) || 'error';
}

/**
 * Reads ledger.jsonl read only and keeps the records the watcher needs. A missing file is an empty ledger. The POINT0
 * time counts only from the first line (kind `point0`, section 5.3); every other record needs a finite `atMs`. A file
 * over MAX_LEDGER_BYTES is not read: it is reported as unreadable with the code `toolarge`.
 * @returns {{point0Ms: (number|null), snapshot: (Object|null), decisionPoints: Set<number>,
 *            decisionAtMs: (number|null), stopped: (Object|null), missedCandidates: Set<number>,
 *            unreadable: (string|null)}}
 */
function readLedger(ledgerPath, fsApi, nowMs = Infinity) {
    let text = '';
    let unreadable = null;
    try {
        const stat = fsApi.statSync(ledgerPath);
        const file = stat.isDirectory() ? path.join(ledgerPath, LEDGER_FILE) : ledgerPath;
        const fileStat = stat.isDirectory() ? fsApi.statSync(file) : stat;
        if (typeof fileStat.isFile === 'function' && !fileStat.isFile()) {
            // a FIFO or a device would block the read until the unit's timeout
            unreadable = 'notfile';
        } else if (fileStat.size > MAX_LEDGER_BYTES) {
            unreadable = 'toolarge';
        } else {
            text = fsApi.readFileSync(file, 'utf8');
        }
    } catch (err) {
        text = '';
        // No file yet is a ledger that does not exist. A missing folder, or any other failure, is a fault.
        if (!(err && err.code === 'ENOENT' && folderExists(ledgerPath, fsApi))) {
            unreadable = errorCode(err);
        }
    }
    const out = {point0Ms: null, snapshot: null, decisionPoints: new Set(), decisionAtMs: null, stopped: null,
        missedCandidates: new Set(), unreadable};
    let first = true;
    for (const line of text.split('\n')) {
        if (line === '') {
            continue;
        }
        const isFirst = first;
        first = false;
        let rec;
        try {
            rec = JSON.parse(line);
        } catch (err) {
            continue;
        }
        if (isFirst) {
            if (isObject(rec) && rec.kind === 'point0' && Number.isInteger(rec.point0Ms) && rec.point0Ms >= 0 &&
                rec.point0Ms <= MAX_TIME_MS) {
                out.point0Ms = rec.point0Ms;
            }
            continue;
        }
        // A time that is out of range, or more than a small skew ahead of now, is not trusted: the record is skipped.
        if (!isObject(rec) || !isFiniteNumber(rec.atMs) || rec.atMs < 0 || rec.atMs > MAX_TIME_MS ||
            rec.atMs > nowMs + FUTURE_SKEW_MS) {
            continue;
        }
        if (rec.kind === 'snapshot') {
            out.snapshot = {atMs: rec.atMs, positionUsd: isFiniteNumber(rec.positionUsd) ? rec.positionUsd : null};
        } else if (rec.kind === 'decision' && isFiniteNumber(rec.pointMs)) {
            out.decisionPoints.add(rec.pointMs);
            out.decisionAtMs = Math.max(out.decisionAtMs === null ? -Infinity : out.decisionAtMs, rec.atMs);
        } else if (rec.kind === 'stopped') {
            out.stopped = {atMs: rec.atMs, cause: typeof rec.cause === 'string' ? rec.cause : '',
                positionUsd: isFiniteNumber(rec.positionUsd) ? rec.positionUsd : null};
        } else if (rec.kind === 'alert' && rec.code === 'read-failed' && isFiniteNumber(rec.pointMs) &&
            rec.pointMs >= 0 && rec.pointMs <= MAX_TIME_MS) {
            // A failed read of a point. It is a missed day only when the point has no decision (a failed fill read,
            // OF6, has one); that is settled in buildStatus, once every record has been read.
            out.missedCandidates.add(rec.pointMs);
        }
    }
    return out;
}

// ------------------------------------------------------------------ the verdict

/**
 * Why the unit is not active, or null while it is. See the field rules of the comment on #340.
 *
 * The ledger's `stopped` record decides first: a runner that stopped itself (a risk limit, OF1 to OF6, the end, the
 * kill-switch file) is `stopped-by-runner` whatever the unit's fields say afterwards (exit 0, a later `systemctl stop`
 * with signal 15, a failure of a late start), because the next step after it is never a restart.
 * @param {Object} systemd   parseShow output (all null when systemctl could not run)
 * @param {boolean} hasStopped   the ledger holds a `stopped` record
 */
function deriveInactiveReason(systemd, hasStopped) {
    if (systemd.ActiveState === 'active') {
        return null;
    }
    if (hasStopped) {
        return 'stopped-by-runner';
    }
    if (systemd.LoadState === 'not-found') {
        return 'not-loaded';
    }
    if (systemd.Result === 'start-limit-hit') {
        return 'start-limit-hit';
    }
    // A failed ExecStartPre= leaves Result=exit-code with an ExecMainStatus of 0, because the main process never ran
    // (observed with a transient unit on systemd 255, also after an earlier main process had exited 1). It writes no
    // ledger record. A runner that ran and failed has a non-zero ExecMainStatus.
    if (systemd.Result === 'exit-code' && systemd.ExecMainStatus === 0 &&
        (systemd.ActiveState === 'failed' || systemd.ActiveState === 'activating')) {
        return 'start-condition-failed';
    }
    if (systemd.ActiveState === 'failed') {
        return 'failed';
    }
    // `systemctl stop` ends a simple service with SIGTERM, which systemd counts as success: Result=success with an
    // ExecMainStatus of 15, not 0. So "exited 0 or was stopped" is Result=success on an inactive unit.
    if (systemd.ActiveState === 'inactive' && systemd.Result === 'success') {
        return 'stopped-by-operator';
    }
    return 'unknown';
}

/** The 08:00 UTC point at or before a time. */
function pointAtOrBefore(ms) {
    const p = Math.floor(ms / DAY_MS) * DAY_MS + POINT_OFFSET_MS;
    return p <= ms ? p : p - DAY_MS;
}

/**
 * Builds the status object from the unit's state, the ledger and the clock. Pure.
 * @returns {{status: Object, reasonLabel: (string|null)}}
 */
function buildStatus({unit, systemd, ledger, nowMs, journalCursor = null}) {
    const unitActive = systemd.ActiveState === 'active';
    const inactiveReason = deriveInactiveReason(systemd, ledger.stopped !== null);
    const todayPoint = Math.floor(nowMs / DAY_MS) * DAY_MS + POINT_OFFSET_MS;
    // Before point 0, or with no POINT0 line to read, the data checks do not apply (section 6).
    const started = ledger.point0Ms !== null && nowMs >= ledger.point0Ms;
    const statusToday = ledger.decisionPoints.has(todayPoint);
    // Strictly after 08:20 on a day that is point 0 or later.
    const statusDue = started && todayPoint >= ledger.point0Ms && nowMs > todayPoint + DECISION_DUE_MS;

    const snapshotAgeMs = ledger.snapshot ? nowMs - ledger.snapshot.atMs : null;
    const heartbeatMs = Math.max(ledger.decisionAtMs === null ? -Infinity : ledger.decisionAtMs,
        ledger.snapshot ? ledger.snapshot.atMs : -Infinity);
    let snapshotStale = false;
    if (started) {
        snapshotStale = Number.isFinite(heartbeatMs) ? nowMs - heartbeatMs >= SNAPSHOT_MAX_AGE_MS :
            nowMs > ledger.point0Ms + DECISION_DUE_MS;
    }

    // A missed point: a failed read of a point that has no decision (the runner never catches a missed day up)
    // The end point P has no decision by design: a failed read at P is followed by the `stopped` record with cause
    // `end`, and the runner never counts P as a missed day. So after an end stop, the point of the stop's day and
    // any later one are not missed points.
    const endPoint = ledger.stopped && ledger.stopped.cause === 'end' ?
        pointAtOrBefore(ledger.stopped.atMs) : Infinity;
    const missed = [...ledger.missedCandidates]
        .filter((pointMs) => !ledger.decisionPoints.has(pointMs) && pointMs < endPoint).sort((a, b) => a - b);

    const failing = [];
    if (!unitActive) {
        failing.push('unit-inactive');
    }
    if (statusDue && !statusToday) {
        failing.push('no-status-today');
    }
    if (snapshotStale) {
        failing.push('snapshot-stale');
    }

    const beats = Number.isFinite(heartbeatMs) ? [heartbeatMs] : [];
    let lastPosition = ledger.snapshot ? ledger.snapshot.positionUsd : null;
    if (ledger.stopped && ledger.stopped.positionUsd !== null) {
        lastPosition = ledger.stopped.positionUsd;
    }
    if (ledger.stopped && lastPosition !== 0) {
        failing.push('stopped-position-open');
    }
    const stopped = ledger.stopped ? {cause: CAUSE_PATTERN.test(ledger.stopped.cause) ? ledger.stopped.cause :
        'unrecognised', at: isoSecond(ledger.stopped.atMs)} : null;

    const status = {
        schema: SCHEMA,
        checked_at: isoSecond(nowMs),
        unit,
        unit_active: unitActive,
        inactive_reason: inactiveReason,
        systemd: {ActiveState: systemd.ActiveState, SubState: systemd.SubState, Result: systemd.Result,
            ExecMainStatus: systemd.ExecMainStatus, NRestarts: systemd.NRestarts},
        last_heartbeat: beats.length ? isoSecond(Math.max(...beats)) : null,
        status_line_today: statusToday,
        missed_points: missed.length,
        last_missed_point: missed.length ? isoSecond(missed[missed.length - 1]) : null,
        snapshot_age_hours: snapshotAgeMs === null ? null : Math.round(snapshotAgeMs / HOUR_MS * 10) / 10,
        stopped,
        last_position_usd: lastPosition,
        failing_checks: failing,
        stood_down: ledger.stopped !== null && lastPosition === 0,
        journal_cursor: journalCursor
    };
    return {status, inactiveReason};
}

/** Throws unless `s` has exactly the fields, types and values of carry-fwd-watch-status/1. */
function assertStatusSchema(s) {
    if (!isObject(s)) {
        throw new Error('status must be an object');
    }
    const exact = (obj, keys, where) => {
        for (const k of Object.keys(obj)) {
            if (!keys.includes(k)) {
                throw new Error(`${where}: unexpected field "${k}"`);
            }
        }
        for (const k of keys) {
            if (!(k in obj)) {
                throw new Error(`${where}: missing field "${k}"`);
            }
        }
    };
    const must = (ok, where) => {
        if (!ok) {
            throw new Error(`${where}: wrong type or value`);
        }
    };
    const orNull = (v, test) => v === null || test(v);
    const iso = (v) => typeof v === 'string' && ISO_PATTERN.test(v);
    exact(s, STATUS_KEYS, 'status');
    must(s.schema === SCHEMA, 'schema');
    must(iso(s.checked_at), 'checked_at');
    must(typeof s.unit === 'string' && UNIT_PATTERN.test(s.unit), 'unit');
    must(typeof s.unit_active === 'boolean', 'unit_active');
    must(orNull(s.inactive_reason, (v) => INACTIVE_REASONS.includes(v)), 'inactive_reason');
    must(isObject(s.systemd), 'systemd');
    exact(s.systemd, SYSTEMD_KEYS, 'systemd');
    for (const k of ['ActiveState', 'SubState', 'Result']) {
        must(orNull(s.systemd[k], (v) => typeof v === 'string' && /^[a-z][a-z-]{0,40}$/.test(v)), k);
    }
    for (const k of ['ExecMainStatus', 'NRestarts']) {
        must(orNull(s.systemd[k], (v) => Number.isInteger(v) && v >= 0), k);
    }
    must(orNull(s.last_heartbeat, iso), 'last_heartbeat');
    must(typeof s.status_line_today === 'boolean', 'status_line_today');
    must(Number.isInteger(s.missed_points) && s.missed_points >= 0, 'missed_points');
    must(orNull(s.last_missed_point, iso), 'last_missed_point');
    must(orNull(s.snapshot_age_hours, (v) => isFiniteNumber(v) && v >= 0), 'snapshot_age_hours');
    if (s.stopped !== null) {
        must(isObject(s.stopped), 'stopped');
        exact(s.stopped, STOPPED_KEYS, 'stopped');
        must(CAUSE_PATTERN.test(s.stopped.cause) || s.stopped.cause === 'unrecognised', 'stopped.cause');
        must(iso(s.stopped.at), 'stopped.at');
    }
    must(orNull(s.last_position_usd, isFiniteNumber), 'last_position_usd');
    must(Array.isArray(s.failing_checks) && s.failing_checks.every((c) => CHECKS.includes(c)), 'failing_checks');
    must(typeof s.stood_down === 'boolean', 'stood_down');
    must(orNull(s.journal_cursor, (v) => typeof v === 'string' && CURSOR_PATTERN.test(v)), 'journal_cursor');
}

// ------------------------------------------------------------------ files

let tempCounter = 0;

/**
 * fsync of a folder, so that a rename in it survives a crash. A file system that cannot sync a folder (EINVAL, ENOTSUP)
 * is no fault; any other error is.
 */
function syncFolder(folder, fsApi) {
    let fd = null;
    try {
        fd = fsApi.openSync(folder, 'r');
        fsApi.fsyncSync(fd);
    } catch (err) {
        if (!(err && (err.code === 'EINVAL' || err.code === 'ENOTSUP'))) {
            throw err;
        }
    } finally {
        if (fd !== null) {
            fsApi.closeSync(fd);
        }
    }
}

/**
 * Removes the temporary files a killed run left in the status folder: `.<name>.<pid>.<n>.tmp` for the status file and
 * for its dedup record, regular files only. Never fatal.
 */
function removeStaleTemps(statusPath, fsApi) {
    const base = path.basename(statusPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^\\.${base}(\\.alerts\\.json)?\\.\\d+\\.\\d+\\.tmp$`);
    try {
        const folder = path.dirname(statusPath);
        for (const name of fsApi.readdirSync(folder)) {
            if (!pattern.test(name)) {
                continue;
            }
            try {
                if (fsApi.lstatSync(path.join(folder, name)).isFile()) {
                    fsApi.unlinkSync(path.join(folder, name));
                }
            } catch (err) {
                // gone already, or not ours to remove: leave it
            }
        }
    } catch (err) {
        // the folder cannot be listed: writing the status file reports that
    }
}

/** Atomic write: a temp file in the same folder (mode 0600, created exclusively), fsync, one rename, then fsync of the
 * folder. */
function writeAtomic(filePath, text, fsApi) {
    const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.${tempCounter++}.tmp`);
    let fd = null;
    try {
        fd = fsApi.openSync(tmp, 'wx', 0o600);
        fsApi.writeSync(fd, text);
        fsApi.fsyncSync(fd);
        fsApi.closeSync(fd);
        fd = null;
        fsApi.renameSync(tmp, filePath);
        syncFolder(path.dirname(filePath), fsApi);
    } catch (err) {
        if (fd !== null) {
            try {
                fsApi.closeSync(fd);
            } catch (closeErr) {
                // the original error is the one worth reporting
            }
        }
        try {
            fsApi.unlinkSync(tmp);
        } catch (unlinkErr) {
            // nothing was created, or it is already gone
        }
        throw err;
    }
}

function readDedup(dedupPath, day, fsApi) {
    try {
        const rec = JSON.parse(fsApi.readFileSync(dedupPath, 'utf8'));
        if (isObject(rec) && rec.schema === DEDUP_SCHEMA && rec.day === day && Array.isArray(rec.keys)) {
            return rec.keys.filter((k) => typeof k === 'string');
        }
    } catch (err) {
        // missing or unreadable: start the day afresh
    }
    return [];
}

// ------------------------------------------------------------------ the journal archive

/** The journald time inside a cursor (`t=<hex microseconds>`) in ms, or null. */
function cursorTimeMs(cursor) {
    const m = /(?:^|;)t=([0-9a-f]+)(?:;|$)/.exec(String(cursor));
    const ms = m ? Math.floor(parseInt(m[1], 16) / 1000) : NaN;
    return Number.isFinite(ms) && ms >= 0 && ms <= MAX_TIME_MS ? ms : null;
}

/** `2026-12-10 09:15:02 UTC`, the form of `journalctl --since`, cut down to the second. */
function sinceText(ms) {
    return `${isoSecond(ms).replace('T', ' ').replace('Z', '')} UTC`;
}

/** One journalctl call over the runner's unit and the watcher's own, so that one cursor covers both. */
function journalArgs(units, cursor, sinceMs) {
    const base = ['--user', '-u', units[0], '-u', units[1], '--output=json', '--output-fields=MESSAGE', '--all',
        '--no-pager'];
    return cursor === null ? [...base, `--since=${sinceText(sinceMs)}`] : [...base, `--cursor=${cursor}`];
}

/** One printable line: line breaks become spaces, other control characters `?`, at most MAX_ARCHIVE_LINE_CHARS. */
function archiveText(message) {
    return message.replace(/[\r\n]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, '?').slice(0, MAX_ARCHIVE_LINE_CHARS);
}

/**
 * The entries of `journalctl --output=json`: {cursor, ms, message}. A line that is not a JSON object with a valid
 * cursor and a text or byte-array MESSAGE is counted in `bad` and left out.
 */
function parseJournal(text) {
    const entries = [];
    let bad = 0;
    for (const line of String(text).split('\n')) {
        if (line.trim() === '') {
            continue;
        }
        let rec = null;
        try {
            rec = JSON.parse(line);
        } catch (err) {
            // counted below
        }
        const message = isObject(rec) ? (Array.isArray(rec.MESSAGE) ? Buffer.from(rec.MESSAGE).toString('utf8') :
            rec.MESSAGE) : null;
        if (typeof message !== 'string' || typeof rec.__CURSOR !== 'string' || !CURSOR_PATTERN.test(rec.__CURSOR)) {
            bad += 1;
            continue;
        }
        const us = /^\d{10,17}$/.test(String(rec.__REALTIME_TIMESTAMP)) ? Number(rec.__REALTIME_TIMESTAMP) : null;
        entries.push({cursor: rec.__CURSOR, ms: us === null ? null : Math.floor(us / 1000), message});
    }
    return {entries, bad};
}

/**
 * Appends text to the archive: opened for append only (O_APPEND, no truncate, no symlink), mode 0600, fsynced. A last
 * line left without its newline by a killed run is closed first. Returns false, writing nothing, when the file would
 * pass the cap.
 */
function appendArchive(file, text, cap, fsApi) {
    const {O_RDWR, O_APPEND, O_CREAT, O_NOFOLLOW} = fs.constants;
    const fd = fsApi.openSync(file, O_RDWR | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600);
    try {
        const stat = fsApi.fstatSync(fd);
        if (!stat.isFile()) {
            throw Object.assign(new Error('not a regular file'), {code: 'NOTFILE'});
        }
        fsApi.fchmodSync(fd, 0o600);
        let data = Buffer.from(text, 'utf8');
        if (stat.size > 0) {
            const last = Buffer.alloc(1);
            fsApi.readSync(fd, last, 0, 1, stat.size - 1);
            if (last[0] !== 0x0a) {
                data = Buffer.concat([Buffer.from('\n'), data]);
            }
        }
        if (stat.size + data.length > cap) {
            return false;
        }
        for (let done = 0; done < data.length;) {
            done += fsApi.writeSync(fd, data, done, data.length - done);
        }
        fsApi.fsyncSync(fd);
    } finally {
        fsApi.closeSync(fd);
    }
    syncFolder(path.dirname(file), fsApi);
    return true;
}

/** The cursor of the previous run, from the status file: a string, or null (no file, not JSON, no field). */
function readStoredCursor(statusPath, fsApi) {
    try {
        const rec = JSON.parse(fsApi.readFileSync(statusPath, 'utf8'));
        return isObject(rec) && typeof rec.journal_cursor === 'string' ? rec.journal_cursor : null;
    } catch (err) {
        return null;
    }
}

/**
 * Reads the runner unit's and the watcher's own journal since the stored cursor and appends their ALERT lines and the
 * STATUS lines to the archive.
 * Never throws. The cursor it returns is the one the status file may record: it moves only after the append has been
 * fsynced, and stays where it was when the run raised an alert instead.
 * @returns {Promise<{cursor: (string|null), alerts: Array<{key: string, line: string}>, writeFailed: boolean}>}
 */
async function archiveJournal({run, config, fsApi, nowMs, maxBytes}) {
    const stored = readStoredCursor(config.statusPath, fsApi);
    const alerts = [];
    const alert = (key, what, next) => alerts.push({key, line: alertLine(what, next)});
    // A stored cursor that is not a journald cursor is never written back: it would fail the status schema
    const result = {cursor: stored !== null && CURSOR_PATTERN.test(stored) ? stored : null, alerts,
        writeFailed: false};
    let writing = false;
    try {
        const archivePath = path.join(path.dirname(config.statusPath), ARCHIVE_FILE);
        const lookbackMs = nowMs - JOURNAL_LOOKBACK_MS;
        let cursor = stored;
        let gapSince = null;
        if (stored !== null && !CURSOR_PATTERN.test(stored)) {
            cursor = null;
            gapSince = lookbackMs;
        }
        const units = [config.unit, config.selfUnit];
        let parsed = parseJournal(await run('journalctl', journalArgs(units, cursor, lookbackMs), JOURNALCTL_OPTIONS));
        let entries = parsed.entries;
        if (cursor !== null) {
            if (entries.length > 0 && entries[0].cursor === cursor) {
                entries = entries.slice(1);
            } else {
                // `--cursor` returns the entry it names. Without it, journald has rotated the entry away.
                gapSince = cursorTimeMs(cursor) === null ? lookbackMs : cursorTimeMs(cursor);
                parsed = parseJournal(await run('journalctl', journalArgs(units, null, gapSince),
                    JOURNALCTL_OPTIONS));
                entries = parsed.entries;
            }
        }
        const lines = [];
        if (gapSince !== null) {
            lines.push(`GAP | ${new Date(nowMs).toISOString()} | journal cursor lost, restarted from ` +
                `${sinceText(gapSince)}`);
            alert('journal-cursor-lost', 'journal-archive: the journal cursor is gone (rotated away)',
                'a GAP line is in the archive; read the unit journal for the missing time');
        }
        for (const e of entries.filter((x) => KEEP_PATTERN.test(x.message))) {
            lines.push(`${e.ms === null ? 'time-unknown' : new Date(e.ms).toISOString()} | ${archiveText(e.message)}`);
        }
        if (parsed.bad > 0) {
            alert('journal-unreadable-lines', `journal-archive: ${parsed.bad} journal line(s) could not be read`,
                'they are skipped; read the unit journal by hand for that time');
        }
        const next = entries.length > 0 ? entries[entries.length - 1].cursor : (gapSince !== null ? null : cursor);
        writing = true;
        if (lines.length > 0 && !appendArchive(archivePath, `${lines.join('\n')}\n`, maxBytes, fsApi)) {
            // The cursor stays: the lines are archived once the cap is lifted, if the journal still holds them.
            alerts.length = 0;
            alert('journal-archive-cap', `journal-archive: the archive reached its size cap (${maxBytes} bytes)`,
                'no line is appended and the cursor is kept; move the archive aside by hand, it is never truncated');
            return result;
        }
        result.cursor = next;
    } catch (err) {
        const code = errorCode(err);
        if (writing) {
            result.writeFailed = true;
            alert(`journal-archive-write:${code}`, `journal-archive: the archive was not written (${code})`,
                'check that the status folder is writable and that journal-archive.log is a plain file');
        } else {
            alert(`journal-failed:${code}`, `journal-archive: journalctl failed (${code})`,
                'run journalctl --user -u on the runner unit by hand; the cursor is kept, so no line is lost');
        }
    }
    return result;
}

// ------------------------------------------------------------------ configuration

/** @returns {{config: (Object|null), error: (string|null)}} */
function readConfig(env) {
    const unit = env[ENV_UNIT];
    const ledger = env[ENV_LEDGER];
    const status = env[ENV_STATUS];
    const selfUnit = env[ENV_SELF_UNIT];
    for (const [name, value] of [[ENV_UNIT, unit], [ENV_LEDGER, ledger], [ENV_STATUS, status],
        [ENV_SELF_UNIT, selfUnit]]) {
        if (typeof value !== 'string' || value === '') {
            return {config: null,
                error: alertLine(`${name} is not set`, 'set it in the drop-in of the watcher service')};
        }
    }
    if (!UNIT_PATTERN.test(unit)) {
        return {config: null,
            error: alertLine(`${ENV_UNIT} is not a unit name`, 'use the runner unit, ending in .service')};
    }
    if (!UNIT_PATTERN.test(selfUnit)) {
        return {config: null,
            error: alertLine(`${ENV_SELF_UNIT} is not a unit name`,
                'set it to %n in the drop-in of the watcher service')};
    }
    if (/\.jsonl$/.test(ledger) && path.basename(ledger) !== LEDGER_FILE) {
        return {config: null,
            error: alertLine(`${ENV_LEDGER} must name ${LEDGER_FILE} or its folder`, 'fix the drop-in')};
    }
    for (const [name, value] of [[ENV_LEDGER, ledger], [ENV_STATUS, status]]) {
        if (!path.isAbsolute(value)) {
            return {config: null, error: alertLine(`${name} must be an absolute path`, 'fix the drop-in')};
        }
    }
    return {config: {unit, selfUnit, ledgerPath: ledger, statusPath: status}, error: null};
}

// ------------------------------------------------------------------ main

/**
 * One watcher run.
 * @param {Object} [options]
 * @param {Object} [options.env]       defaults to process.env; only the four CARRY_FWD_WATCH_* names are read
 * @param {function(): number} [options.now]       epoch ms
 * @param {function(string, Array<string>): Promise<string>} [options.exec]   runs a command, returns its stdout
 * @param {function(string): void} [options.stderr]   takes one line
 * @param {Object} [options.fsApi]     the fs functions used
 * @param {number} [options.maxArchiveBytes]   the size cap of the journal archive
 * @returns {Promise<number>} the exit code
 */
async function main(options = {}) {
    const out = options.stderr || ((line) => process.stderr.write(`${line}\n`));
    try {
        return await runOnce(options, out);
    } catch (err) {
        // Nothing escapes: a run that cannot finish says so in one line and exits 1.
        out(alertLine(`watcher run failed: ${err && err.message}`, 'read the watcher journal and the ledger'));
        return 1;
    }
}

async function runOnce({env = process.env, now = () => Date.now(), exec, fsApi = fs,
    maxArchiveBytes = MAX_ARCHIVE_BYTES}, out) {
    const run = exec || createExec();
    const {config, error} = readConfig(env);
    if (!config) {
        out(error);
        return 2;
    }
    const nowMs = now();
    const pathError = checkLedgerPath(config.ledgerPath, fsApi);
    if (pathError) {
        out(pathError);
        return 2;
    }
    removeStaleTemps(config.statusPath, fsApi);

    let systemd = EMPTY_SYSTEMD;
    try {
        systemd = parseShow(await run('systemctl', ['--user', 'show', config.unit, '-p', SHOW_PROPERTIES.join(',')]));
    } catch (err) {
        // systemctl could not run: the unit's state is unknown, which is reported as such
    }
    const ledger = readLedger(config.ledgerPath, fsApi, nowMs);
    const journal = await archiveJournal({run, config, fsApi, nowMs, maxBytes: maxArchiveBytes});
    const {status, inactiveReason} = buildStatus({unit: config.unit, systemd, ledger, nowMs,
        journalCursor: journal.cursor});
    assertStatusSchema(status);

    const day = isoSecond(nowMs).slice(0, 10);
    const dedupPath = `${config.statusPath}.alerts.json`;
    const seen = readDedup(dedupPath, day, fsApi);
    if (!status.stood_down) {
        const unreadableKey = `ledger-unreadable:${ledger.unreadable}`;
        if (ledger.unreadable && !seen.includes(unreadableKey)) {
            seen.push(unreadableKey);
            out(alertLine(`ledger-unreadable: cannot read the ledger (${ledger.unreadable})`,
                'check CARRY_FWD_WATCH_LEDGER and that the ledger folder is bound into the watcher unit'));
        }
        for (const a of journal.alerts) {
            if (!seen.includes(a.key)) {
                seen.push(a.key);
                out(a.line);
            }
        }
        // A stop with a position open has its own check: the unit state and the two data checks that follow from the
        // stop would only repeat it, and no-status-today would read as a missed decision
        const stoppedOpen = status.failing_checks.includes('stopped-position-open');
        const alerting = status.failing_checks.filter((check) => !(stoppedOpen && (check === 'no-status-today' ||
            check === 'snapshot-stale' || (check === 'unit-inactive' && inactiveReason === 'stopped-by-runner'))));
        for (const check of alerting) {
            const key = check === 'unit-inactive' ? `${check}:${inactiveReason || 'unknown'}` : check;
            if (seen.includes(key)) {
                continue;
            }
            seen.push(key);
            if (check === 'unit-inactive') {
                const reason = inactiveReason || 'unknown';
                out(alertLine(`${check}: unit ${config.unit} is not active (${reason})`, NEXT_ACTION[reason]));
            } else if (check === 'stopped-position-open') {
                out(alertLine(`${check}: the runner stopped (${status.stopped.cause}) and the position is not flat ` +
                    `(${status.last_position_usd} USD)`, NEXT_ACTION[check]));
            } else if (check === 'no-status-today') {
                out(alertLine(`${check}: no decision recorded for today after 08:20 UTC`, NEXT_ACTION[check]));
            } else {
                const age = status.snapshot_age_hours === null ? 'none yet' : `${status.snapshot_age_hours} hours old`;
                out(alertLine(`${check}: no decision or snapshot for 25 hours (snapshot: ${age})`,
                    NEXT_ACTION[check]));
            }
        }
    }

    let code = journal.writeFailed ? 1 : 0;
    try {
        writeAtomic(config.statusPath, `${JSON.stringify(status, null, 2)}\n`, fsApi);
    } catch (err) {
        out(alertLine(`status file not written: ${err.message}`, 'check that its folder exists and is writable'));
        code = 1;
    }
    try {
        writeAtomic(dedupPath, `${JSON.stringify({schema: DEDUP_SCHEMA, day, keys: seen})}\n`, fsApi);
    } catch (err) {
        out(alertLine(`alert record not written: ${err.message}`, 'check that the status folder is writable'));
        code = 1;
    }
    return code;
}

module.exports = {main, buildStatus, deriveInactiveReason, assertStatusSchema, parseShow, readLedger, readConfig,
    createExec, writeAtomic, MAX_LEDGER_BYTES, MAX_ARCHIVE_BYTES, ARCHIVE_FILE, NEXT_ACTION, MAX_FIELD_CHARS, SCHEMA,
    SHOW_PROPERTIES, INACTIVE_REASONS, CHECKS};

/* istanbul ignore next: the command line entry */
if (require.main === module) {
    main().then((code) => {
        process.exitCode = code;
    }, () => {
        process.exitCode = 1;
    });
}
