#!/usr/bin/env node
/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/**
 * The liveness watcher of the carry paper test (issue #340; section 6 and section 9 item 8 of
 * docs/go-no-go/forward-test-carry-testnet.md). A systemd timer runs it at 08:15 UTC and then every hour,
 * independent of the runner. It holds no key and makes no network call: its only inputs are
 *
 *   - three environment variables, set in a drop-in of the watcher's service:
 *       CARRY_FWD_WATCH_UNIT     the runner's unit, e.g. carry-fwd-paper.service
 *       CARRY_FWD_WATCH_LEDGER   the absolute path of ledger.jsonl, or of the folder that holds it
 *       CARRY_FWD_WATCH_STATUS   the absolute path of the status file it writes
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
 * The two data checks apply only at or after the POINT0 time read from the ledger's first line. Before it, the
 * ledger holds nothing but that line (section 3.1), so only the unit is checked. With no readable POINT0 line (no
 * ledger yet, or a first line that is not one) the same holds, because no point 0 is known. A point 0 with no record
 * after it is given 20 minutes of grace before it counts as stale.
 *
 * A ledger that cannot be read (a wrong path, a folder not bound into the unit, any error but "no file yet") writes one
 * `ledger-unreadable` ALERT per day: it is an alert only, not a failing-check id. A record whose time is out of range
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
 * Exit code: 0 after a run (whatever it found), 1 when a state file could not be written, 2 on a bad configuration.
 */

const fs = require('fs');
const path = require('path');

const SCHEMA = 'carry-fwd-watch-status/1';
const DEDUP_SCHEMA = 'carry-fwd-watch-dedup/1';
const LABEL = 'carry-fwd-watch';
const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const POINT_OFFSET_MS = 8 * HOUR_MS;
const DECISION_DUE_MS = 20 * 60000;
const SNAPSHOT_MAX_AGE_MS = 25 * HOUR_MS;
const SYSTEMCTL_TIMEOUT_MS = 15000;
const FUTURE_SKEW_MS = 5 * 60000;
const MAX_TIME_MS = 8.64e15;

const ENV_UNIT = 'CARRY_FWD_WATCH_UNIT';
const ENV_LEDGER = 'CARRY_FWD_WATCH_LEDGER';
const ENV_STATUS = 'CARRY_FWD_WATCH_STATUS';
const UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,200}\.service$/;
const LEDGER_FILE = 'ledger.jsonl';

/** The properties asked of systemctl. LoadState is read only to tell a unit that is not installed. */
const SHOW_PROPERTIES = Object.freeze(['LoadState', 'ActiveState', 'SubState', 'Result', 'ExecMainStatus',
    'NRestarts']);
const STATUS_KEYS = Object.freeze(['schema', 'checked_at', 'unit', 'unit_active', 'inactive_reason', 'systemd',
    'last_heartbeat', 'status_line_today', 'snapshot_age_hours', 'stopped', 'last_position_usd', 'failing_checks',
    'stood_down']);
const SYSTEMD_KEYS = Object.freeze(['ActiveState', 'SubState', 'Result', 'ExecMainStatus', 'NRestarts']);
const STOPPED_KEYS = Object.freeze(['cause', 'at']);
const INACTIVE_REASONS = Object.freeze(['stopped-by-runner', 'failed', 'start-limit-hit', 'stopped-by-operator',
    'not-loaded', 'unknown']);
const CHECKS = Object.freeze(['unit-inactive', 'no-status-today', 'snapshot-stale']);
// Section 3.4: RL1, RL2, RL4, RL5 (RL3 and RL6 do not exist in paper mode), OF1 to OF6, end, owner, operator:<RL|OF>.
const CAUSE_PATTERN = /^(RL[1245]|OF[1-6]|end|owner|operator:(RL[1245]|OF[1-6]))$/;
const ISO_PATTERN = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

const NEXT_ACTION = Object.freeze({
    'stopped-by-runner': 'the runner stopped itself and the position is not flat: read the stopped record and the ' +
        'journal, then close the position as the pre-registration says',
    'failed': 'read the unit journal for the exit reason, then follow the stop and restart rules of the ' +
        'pre-registration',
    'start-limit-hit': 'the unit hit its restart limit: read the unit journal, report it, and follow section 3.3 of ' +
        'the pre-registration',
    'stopped-by-operator': 'the unit was stopped by hand with no stopped record: read the ledger, then stop the ' +
        'attempt properly or start the unit again',
    'not-loaded': 'the unit is not installed or its name is wrong: check CARRY_FWD_WATCH_UNIT and the installed units',
    'unknown': 'read the raw fields in the status file and the unit journal',
    'no-status-today': 'read the unit journal and the ledger for the missed decision, then follow section 3.3 of ' +
        'the pre-registration',
    'snapshot-stale': 'read the unit journal and the ledger: the runner has written no decision or snapshot for ' +
        '25 hours'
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
        .slice(0, 300);
}

function alertLine(what, next) {
    return `ALERT | ${LABEL} | ${clean(what)} | ${clean(next)}`;
}

// ------------------------------------------------------------------ the executor

/**
 * Wraps child_process.execFile as `exec(file, args) => Promise<stdout>`. An argument list, no shell, a timeout.
 * @param {Function} [execFile]
 */
function createExec(execFile) {
    const run = execFile || require('child_process').execFile;
    return (file, args) => new Promise((resolve, reject) => {
        run(file, args, {timeout: SYSTEMCTL_TIMEOUT_MS, maxBuffer: 1 << 16}, (err, stdout) => {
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
 * Reads ledger.jsonl read only and keeps the records the watcher needs. A missing file is an empty ledger. The POINT0
 * time counts only from the first line (kind `point0`, section 5.3); every other record needs a finite `atMs`.
 * @returns {{point0Ms: (number|null), snapshot: (Object|null), decisionPoints: Set<number>,
 *            decisionAtMs: (number|null), stopped: (Object|null)}}
 */
function readLedger(ledgerPath, fsApi, nowMs = Infinity) {
    let text = '';
    let unreadable = null;
    try {
        const stat = fsApi.statSync(ledgerPath);
        text = fsApi.readFileSync(stat.isDirectory() ? path.join(ledgerPath, LEDGER_FILE) : ledgerPath, 'utf8');
    } catch (err) {
        text = '';
        // No file yet is a ledger that does not exist. A missing folder, or any other failure, is a fault.
        if (!(err && err.code === 'ENOENT' && folderExists(ledgerPath, fsApi))) {
            unreadable = String((err && err.code) || 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 20) || 'error';
        }
    }
    const out = {point0Ms: null, snapshot: null, decisionPoints: new Set(), decisionAtMs: null, stopped: null,
        unreadable};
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
        }
    }
    return out;
}

// ------------------------------------------------------------------ the verdict

/**
 * Why the unit is not active, or null while it is. See the field rules of the comment on #340.
 * @param {Object} systemd   parseShow output (all null when systemctl could not run)
 * @param {boolean} hasStopped   the ledger holds a `stopped` record
 */
function deriveInactiveReason(systemd, hasStopped) {
    if (systemd.ActiveState === 'active') {
        return null;
    }
    if (systemd.LoadState === 'not-found') {
        return 'not-loaded';
    }
    if (systemd.Result === 'start-limit-hit') {
        return 'start-limit-hit';
    }
    if (systemd.ActiveState === 'failed') {
        return 'failed';
    }
    // `systemctl stop` ends a simple service with SIGTERM, which systemd counts as success: Result=success with an
    // ExecMainStatus of 15, not 0. So "exited 0 or was stopped" is Result=success on an inactive unit.
    const endedCleanly = systemd.ActiveState === 'inactive' && systemd.Result === 'success';
    if (endedCleanly && hasStopped && systemd.ExecMainStatus === 0) {
        return 'stopped-by-runner';
    }
    if (endedCleanly && !hasStopped) {
        return 'stopped-by-operator';
    }
    return 'unknown';
}

/**
 * Builds the status object from the unit's state, the ledger and the clock. Pure.
 * @returns {{status: Object, reasonLabel: (string|null)}}
 */
function buildStatus({unit, systemd, ledger, nowMs}) {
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
        snapshot_age_hours: snapshotAgeMs === null ? null : Math.round(snapshotAgeMs / HOUR_MS * 10) / 10,
        stopped,
        last_position_usd: lastPosition,
        failing_checks: failing,
        stood_down: ledger.stopped !== null && lastPosition === 0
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
}

// ------------------------------------------------------------------ files

let tempCounter = 0;

/** Atomic write: a temp file in the same folder (mode 0600, created exclusively), fsync, then one rename. */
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

// ------------------------------------------------------------------ configuration

/** @returns {{config: (Object|null), error: (string|null)}} */
function readConfig(env) {
    const unit = env[ENV_UNIT];
    const ledger = env[ENV_LEDGER];
    const status = env[ENV_STATUS];
    for (const [name, value] of [[ENV_UNIT, unit], [ENV_LEDGER, ledger], [ENV_STATUS, status]]) {
        if (typeof value !== 'string' || value === '') {
            return {config: null,
                error: alertLine(`${name} is not set`, 'set it in the drop-in of the watcher service')};
        }
    }
    if (!UNIT_PATTERN.test(unit)) {
        return {config: null,
            error: alertLine(`${ENV_UNIT} is not a unit name`, 'use the runner unit, ending in .service')};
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
    return {config: {unit, ledgerPath: ledger, statusPath: status}, error: null};
}

// ------------------------------------------------------------------ main

/**
 * One watcher run.
 * @param {Object} [options]
 * @param {Object} [options.env]       defaults to process.env; only the three CARRY_FWD_WATCH_* names are read
 * @param {function(): number} [options.now]       epoch ms
 * @param {function(string, Array<string>): Promise<string>} [options.exec]   runs a command, returns its stdout
 * @param {function(string): void} [options.stderr]   takes one line
 * @param {Object} [options.fsApi]     the fs functions used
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

async function runOnce({env = process.env, now = () => Date.now(), exec, fsApi = fs}, out) {
    const run = exec || createExec();
    const {config, error} = readConfig(env);
    if (!config) {
        out(error);
        return 2;
    }
    const nowMs = now();

    let systemd = EMPTY_SYSTEMD;
    try {
        systemd = parseShow(await run('systemctl', ['--user', 'show', config.unit, '-p', SHOW_PROPERTIES.join(',')]));
    } catch (err) {
        // systemctl could not run: the unit's state is unknown, which is reported as such
    }
    const ledger = readLedger(config.ledgerPath, fsApi, nowMs);
    const {status, inactiveReason} = buildStatus({unit: config.unit, systemd, ledger, nowMs});
    assertStatusSchema(status);

    const day = isoSecond(nowMs).slice(0, 10);
    const dedupPath = `${config.statusPath}.alerts.json`;
    const seen = readDedup(dedupPath, day, fsApi);
    if (!status.stood_down) {
        if (ledger.unreadable && !seen.includes('ledger-unreadable')) {
            seen.push('ledger-unreadable');
            out(alertLine(`ledger-unreadable: cannot read the ledger (${ledger.unreadable})`,
                'check CARRY_FWD_WATCH_LEDGER and that the ledger folder is bound into the watcher unit'));
        }
        for (const check of status.failing_checks) {
            const key = check === 'unit-inactive' ? `${check}:${inactiveReason || 'unknown'}` : check;
            if (seen.includes(key)) {
                continue;
            }
            seen.push(key);
            if (check === 'unit-inactive') {
                const reason = inactiveReason || 'unknown';
                out(alertLine(`${check}: unit ${config.unit} is not active (${reason})`, NEXT_ACTION[reason]));
            } else if (check === 'no-status-today') {
                out(alertLine(`${check}: no decision recorded for today after 08:20 UTC`, NEXT_ACTION[check]));
            } else {
                const age = status.snapshot_age_hours === null ? 'none yet' : `${status.snapshot_age_hours} hours old`;
                out(alertLine(`${check}: no decision or snapshot for 25 hours (snapshot: ${age})`,
                    NEXT_ACTION[check]));
            }
        }
    }

    let code = 0;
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
    createExec, writeAtomic, SCHEMA, SHOW_PROPERTIES, INACTIVE_REASONS, CHECKS};

/* istanbul ignore next: the command line entry */
if (require.main === module) {
    main().then((code) => {
        process.exitCode = code;
    }, () => {
        process.exitCode = 1;
    });
}
