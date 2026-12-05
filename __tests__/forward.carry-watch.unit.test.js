'use strict';

// The carry paper test's liveness watcher (issue #340). No real systemctl, no network: the executor and the clock
// are injected, the ledger and the status file live in a temporary folder.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const watch = require('../scripts/forward/carry-watch');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const P0 = Date.UTC(2026, 11, 9, 8, 0, 0);
const NOW = Date.UTC(2026, 11, 10, 9, 15, 2);
const TODAY_POINT = Date.UTC(2026, 11, 10, 8, 0, 0);
const BEAT = Date.UTC(2026, 11, 10, 8, 1, 12);
const UNIT = 'carry-fwd-paper.service';
const SELF = 'carry-fwd-watch.service';
const SHA = (text) => crypto.createHash('sha256').update(text).digest('hex');

const tmpDirs = [];
function tmpDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-watch-'));
    tmpDirs.push(dir);
    return dir;
}
afterAll(() => {
    for (const dir of tmpDirs) {
        fs.rmSync(dir, {recursive: true, force: true});
    }
});

/** The text of `systemctl --user show` for the fields the watcher asks for. */
function showText(over = {}) {
    const v = Object.assign({LoadState: 'loaded', ActiveState: 'active', SubState: 'running', Result: 'success',
        ExecMainStatus: '0', NRestarts: '0'}, over);
    return Object.keys(v).map((k) => `${k}=${v[k]}`).join('\n') + '\n';
}

/** One JSON Lines ledger with a real hash chain. `list` holds {kind, ...fields}. */
function ledgerText(list) {
    let prev = '0'.repeat(64);
    const lines = list.map((rec, seq) => {
        const line = JSON.stringify(Object.assign({seq, kind: rec.kind, prev}, rec, {seq, prev}));
        prev = SHA(line);
        return line;
    });
    return lines.join('\n') + '\n';
}

const point0 = {kind: 'point0', atMs: P0, point0Ms: P0, point0: '2026-12-09T08:00:00Z', attemptId: 'a1',
    commit: 'a'.repeat(40), configSha256: 'b'.repeat(64), startingEquityBtc: 1, approvalId: 'ruling-279-2026-12-05',
    schema: 1};
const snap = (atMs, positionUsd = 0, extra = {}) => Object.assign({kind: 'snapshot', atMs, reason: 'daily',
    pointMs: atMs - (atMs % DAY) + 8 * HOUR, positionUsd, equityBtc: 1}, extra);
const decision = (atMs, pointMs) => ({kind: 'decision', atMs, pointMs, action: 'hold', positionBefore: 0});
const stopped = (atMs, cause, positionUsd, extra = {}) => Object.assign({kind: 'stopped', atMs, cause, positionUsd,
    closeFillSeq: null, lastSnapshotSeq: 1, note: null}, extra);

const healthy = () => [point0, snap(BEAT), decision(BEAT, TODAY_POINT)];
// Yesterday's decision, a snapshot from 07:00 today and no decision for today's point.
const MISSED = [point0, snap(TODAY_POINT - HOUR), decision(TODAY_POINT - HOUR, TODAY_POINT - DAY)];

/** Runs the watcher once. `ledger` is a record list, a raw string or null (no ledger file). */
async function run({ledger = healthy(), show = showText(), now = NOW, dir = tmpDir(), env = {}, exec, fsApi, journal,
    maxArchiveBytes} = {}) {
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    const statusPath = path.join(dir, 'status', 'watch-status.json');
    fs.mkdirSync(path.join(dir, 'status'), {recursive: true});
    if (ledger !== null) {
        fs.writeFileSync(ledgerPath, typeof ledger === 'string' ? ledger : ledgerText(ledger));
    }
    const calls = [];
    const jcalls = [];
    const stderr = [];
    const options = {
        env: Object.assign({CARRY_FWD_WATCH_UNIT: UNIT, CARRY_FWD_WATCH_LEDGER: ledgerPath,
            CARRY_FWD_WATCH_STATUS: statusPath, CARRY_FWD_WATCH_SELF_UNIT: SELF}, env),
        now: () => now,
        // systemctl answers `show`; journalctl answers the fake journal (an empty one when none is given)
        exec: exec || (async (file, args, opts) => {
            if (file === 'journalctl') {
                jcalls.push([file, args, opts]);
                return journal ? journal.answer(args) : '';
            }
            calls.push([file, args]);
            return show;
        }),
        stderr: (line) => stderr.push(line),
        fsApi: fsApi || fs
    };
    if (maxArchiveBytes !== undefined) {
        options.maxArchiveBytes = maxArchiveBytes;
    }
    const code = await watch.main(options);
    const read = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
    const archivePath = path.join(path.dirname(statusPath), 'journal-archive.log');
    return {code, calls, jcalls, stderr, dir, statusPath, ledgerPath, archivePath, status: read(statusPath),
        archive: fs.existsSync(archivePath) && fs.statSync(archivePath).isFile() ?
            fs.readFileSync(archivePath, 'utf8') : null,
        alerts: stderr.filter((l) => l.startsWith('ALERT'))};
}

describe('healthy run', () => {
    test('writes the status file of the #340 comment, field for field, and raises no ALERT', async () => {
        const r = await run();
        expect(r.code).toBe(0);
        expect(r.alerts).toEqual([]);
        expect(r.status).toEqual({
            schema: 'carry-fwd-watch-status/1',
            checked_at: '2026-12-10T09:15:02Z',
            unit: UNIT,
            unit_active: true,
            inactive_reason: null,
            systemd: {ActiveState: 'active', SubState: 'running', Result: 'success', ExecMainStatus: 0, NRestarts: 0},
            last_heartbeat: '2026-12-10T08:01:12Z',
            status_line_today: true,
            missed_points: 0,
            last_missed_point: null,
            snapshot_age_hours: 1.2,
            stopped: null,
            last_position_usd: 0,
            failing_checks: [],
            stood_down: false,
            journal_cursor: null
        });
        expect(Object.keys(r.status)).toEqual(['schema', 'checked_at', 'unit', 'unit_active', 'inactive_reason',
            'systemd', 'last_heartbeat', 'status_line_today', 'missed_points', 'last_missed_point', 'snapshot_age_hours',
            'stopped', 'last_position_usd', 'failing_checks', 'stood_down', 'journal_cursor']);
    });

    test('asks systemctl for the unit with an argument list, never through a shell', async () => {
        const r = await run();
        expect(r.calls).toEqual([['systemctl', ['--user', 'show', UNIT, '-p',
            'LoadState,ActiveState,SubState,Result,ExecMainStatus,NRestarts']]]);
    });

    test('the status file has mode 0600 and no temporary file is left behind', async () => {
        const r = await run();
        expect(fs.statSync(r.statusPath).mode & 0o777).toBe(0o600);
        expect(fs.readdirSync(path.dirname(r.statusPath)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    test('a ledger path that is a folder means <folder>/ledger.jsonl', async () => {
        const dir = tmpDir();
        fs.writeFileSync(path.join(dir, 'ledger.jsonl'), ledgerText(healthy()));
        fs.mkdirSync(path.join(dir, 'st'));
        const code = await watch.main({
            env: {CARRY_FWD_WATCH_UNIT: UNIT, CARRY_FWD_WATCH_LEDGER: dir,
                CARRY_FWD_WATCH_STATUS: path.join(dir, 'st', 's.json'), CARRY_FWD_WATCH_SELF_UNIT: SELF},
            now: () => NOW, exec: async () => showText(), stderr: () => {}
        });
        expect(code).toBe(0);
        const s = JSON.parse(fs.readFileSync(path.join(dir, 'st', 's.json'), 'utf8'));
        expect(s.status_line_today).toBe(true);
    });

    test('ledger lines that are not records are skipped: no time, not an object', async () => {
        const [first, ...rest] = ledgerText(healthy()).split('\n');
        const junk = '[1,2]\n"x"\n{"kind":"snapshot"}\n{"kind":"decision","pointMs":1}\n';
        const r = await run({ledger: first + '\n' + junk + rest.join('\n')});
        expect(r.status.failing_checks).toEqual([]);
    });

    test('ledger lines that do not parse, or a half-written last line, are skipped', async () => {
        const text = ledgerText(healthy()) + 'not json\n{"seq":9,"kind":"snap';
        const r = await run({ledger: text});
        expect(r.status.failing_checks).toEqual([]);
        expect(r.status.status_line_today).toBe(true);
    });
});

describe('inactive_reason', () => {
    const cases = [
        ['stopped-by-runner', showText({ActiveState: 'inactive', SubState: 'dead'}),
            [point0, snap(BEAT, 0), decision(BEAT, TODAY_POINT), stopped(BEAT + 1000, 'end', 0)]],
        ['failed', showText({ActiveState: 'failed', SubState: 'failed', Result: 'exit-code', ExecMainStatus: '1',
            NRestarts: '2'}), healthy()],
        ['start-limit-hit', showText({ActiveState: 'failed', SubState: 'failed', Result: 'start-limit-hit',
            ExecMainStatus: '1', NRestarts: '5'}), healthy()],
        ['stopped-by-operator', showText({ActiveState: 'inactive', SubState: 'dead'}), healthy()],
        ['not-loaded', showText({LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead'}), healthy()],
        ['unknown', showText({ActiveState: 'activating', SubState: 'auto-restart', Result: 'exit-code',
            ExecMainStatus: '1', NRestarts: '1'}), healthy()],
        // A failed ExecStartPre= leaves Result=exit-code and ExecMainStatus=0 (the main process never ran), observed
        // with a transient unit on systemd 255
        ['start-condition-failed', showText({ActiveState: 'activating', SubState: 'auto-restart',
            Result: 'exit-code', ExecMainStatus: '0', NRestarts: '3'}), healthy()]
    ];

    test.each(cases)('%s', async (reason, show, ledger) => {
        const r = await run({show, ledger});
        expect(r.status.unit_active).toBe(false);
        expect(r.status.inactive_reason).toBe(reason);
        expect(r.status.failing_checks).toContain('unit-inactive');
    });

    test('a stopped record decides before the systemd fields (#352 item 4)', async () => {
        const ledger = [point0, snap(BEAT, 0), decision(BEAT, TODAY_POINT), stopped(BEAT + 1000, 'OF3', 0)];
        const shows = [
            showText({ActiveState: 'failed', SubState: 'failed', Result: 'exit-code', ExecMainStatus: '1'}),
            showText({ActiveState: 'failed', SubState: 'failed', Result: 'start-limit-hit', ExecMainStatus: '1'}),
            showText({ActiveState: 'inactive', SubState: 'dead', Result: 'success', ExecMainStatus: '15'}),
            showText({ActiveState: 'inactive', SubState: 'dead', Result: 'success', ExecMainStatus: '0'}),
            showText({ActiveState: 'activating', SubState: 'auto-restart', Result: 'exit-code', ExecMainStatus: '0'}),
            showText({LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead'})
        ];
        for (const show of shows) {
            const r = await run({show, ledger});
            expect(r.status.inactive_reason).toBe('stopped-by-runner');
        }
    });

    test('an OF2 or OF3 stop that wrote a stopped record never reads as stopped-by-operator', async () => {
        for (const cause of ['OF2', 'OF3']) {
            const open = [point0, snap(BEAT, 500), decision(BEAT, TODAY_POINT), stopped(BEAT + 1000, cause, 500)];
            const r = await run({show: showText({ActiveState: 'inactive', SubState: 'dead', ExecMainStatus: '15'}),
                ledger: open});
            expect(r.status.inactive_reason).toBe('stopped-by-runner');
            expect(r.status.stopped.cause).toBe(cause);
        }
    });

    test('with a stopped record no ALERT text advises starting the unit again, and each names a new attempt',
        async () => {
            const open = [point0, snap(BEAT, 500), decision(BEAT, TODAY_POINT), stopped(BEAT + 1000, 'OF3', 500)];
            for (const show of [showText({ActiveState: 'inactive', SubState: 'dead'}),
                showText({ActiveState: 'failed', SubState: 'failed', Result: 'start-limit-hit'})]) {
                const r = await run({show, ledger: open, now: NOW + DAY + 2 * HOUR});
                expect(r.alerts.length).toBeGreaterThan(0);
                for (const line of r.alerts) {
                    expect(line).not.toMatch(/start the unit again|start it again|restart rules|then restart/i);
                }
                expect(r.alerts.join('\n')).toMatch(/new attempt/);
            }
        });

    test('without a stopped record the stopped-by-operator text names OF2, OF3 and a new attempt', async () => {
        const r = await run({show: showText({ActiveState: 'inactive', SubState: 'dead'})});
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toMatch(/OF2/);
        expect(r.alerts[0]).toMatch(/OF3/);
        expect(r.alerts[0]).toMatch(/new attempt/);
    });

    test('start-condition-failed needs Result exit-code and ExecMainStatus 0, and no stopped record', async () => {
        const pre = showText({ActiveState: 'failed', SubState: 'failed', Result: 'exit-code', ExecMainStatus: '0'});
        const r = await run({show: pre, ledger: [point0]});
        expect(r.status.inactive_reason).toBe('start-condition-failed');
        expect(r.status.systemd).toEqual({ActiveState: 'failed', SubState: 'failed', Result: 'exit-code',
            ExecMainStatus: 0, NRestarts: 0});
        // the runner ran and exited 1: that is `failed`, and a missing status is not a start-condition failure
        const ran = await run({show: showText({ActiveState: 'failed', SubState: 'failed', Result: 'exit-code',
            ExecMainStatus: '1'}), ledger: [point0]});
        expect(ran.status.inactive_reason).toBe('failed');
        const none = await run({show: 'ActiveState=failed\nResult=exit-code\n', ledger: [point0]});
        expect(none.status.inactive_reason).toBe('failed');
    });

    test('the start-condition-failed ALERT matches the README: the unit restarts itself, start by hand only if failed', async () => {
        const r = await run({show: showText({ActiveState: 'activating', SubState: 'auto-restart',
            Result: 'exit-code', ExecMainStatus: '0', NRestarts: '2'})});
        expect(r.alerts[0]).toMatch(/restarts itself within 60 s/);
        expect(r.alerts[0]).not.toMatch(/start the unit again/);
    });

    test('the start-condition-failed ALERT says no record was written and what to restore', async () => {
        const r = await run({show: showText({ActiveState: 'activating', SubState: 'auto-restart',
            Result: 'exit-code', ExecMainStatus: '0', NRestarts: '2'})});
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('start-condition-failed');
        expect(r.alerts[0]).toMatch(/no ledger record/);
        expect(r.alerts[0]).toMatch(/clean/);
    });

    test('the raw systemd fields are kept for unknown', async () => {
        const r = await run({show: showText({ActiveState: 'activating', SubState: 'auto-restart',
            Result: 'exit-code', ExecMainStatus: '1', NRestarts: '1'})});
        expect(r.status.systemd).toEqual({ActiveState: 'activating', SubState: 'auto-restart', Result: 'exit-code',
            ExecMainStatus: 1, NRestarts: 1});
    });

    test('a systemctl that cannot run gives unknown with empty systemd fields', async () => {
        const r = await run({exec: async () => {
            throw new Error('spawn systemctl ENOENT');
        }});
        expect(r.code).toBe(0);
        expect(r.status.unit_active).toBe(false);
        expect(r.status.inactive_reason).toBe('unknown');
        expect(r.status.systemd).toEqual({ActiveState: null, SubState: null, Result: null, ExecMainStatus: null,
            NRestarts: null});
    });

    test('an active unit has inactive_reason null even with a stopped record', async () => {
        const r = await run({ledger: [point0, snap(BEAT), decision(BEAT, TODAY_POINT), stopped(BEAT + 1, 'end', 0)]});
        expect(r.status.inactive_reason).toBeNull();
    });

    test('each inactive reason raises one ALERT that names the reason and a next action', async () => {
        for (const [reason, show, ledger] of cases.filter((c) => c[0] !== 'stopped-by-runner')) {
            const r = await run({show, ledger});
            expect(r.alerts).toHaveLength(1);
            const parts = r.alerts[0].split(' | ');
            expect(parts[0]).toBe('ALERT');
            expect(parts[1]).toBe('carry-fwd-watch');
            expect(parts[2]).toContain(reason);
            expect(parts[3].length).toBeGreaterThan(10);
            expect(parts).toHaveLength(4);
        }
    });
});

describe('the three checks', () => {
    test('no decision for today after 08:20 UTC fails no-status-today', async () => {
        const r = await run({ledger: MISSED});
        expect(r.status.status_line_today).toBe(false);
        expect(r.status.failing_checks).toEqual(['no-status-today']);
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('no-status-today');
    });

    test('through 08:20:00 UTC the missing decision is not yet a failure (the timer runs at :15)', async () => {
        const now = Date.UTC(2026, 11, 10, 8, 20, 0);
        const r = await run({now, ledger: MISSED});
        expect(r.status.status_line_today).toBe(false);
        expect(r.status.failing_checks).toEqual([]);
    });

    test('after 08:20:00 UTC it is due', async () => {
        const now = Date.UTC(2026, 11, 10, 8, 20, 1);
        const r = await run({now, ledger: MISSED});
        expect(r.status.failing_checks).toEqual(['no-status-today']);
    });

    test('a snapshot of 25 hours or more fails snapshot-stale, 24.9 hours does not', async () => {
        const fresh = await run({now: BEAT + 24.9 * HOUR - 1, ledger: [point0, snap(BEAT)]});
        expect(fresh.status.snapshot_age_hours).toBe(24.9);
        expect(fresh.status.failing_checks).not.toContain('snapshot-stale');
        const stale = await run({now: BEAT + 25 * HOUR, ledger: [point0, snap(BEAT)]});
        expect(stale.status.snapshot_age_hours).toBe(25);
        expect(stale.status.failing_checks).toContain('snapshot-stale');
    });

    test('with no ledger file no point 0 is known: only the unit is checked, and the file is written', async () => {
        const r = await run({ledger: null});
        expect(r.code).toBe(0);
        expect(r.alerts).toEqual([]);
        expect(r.status.failing_checks).toEqual([]);
        expect(r.status.status_line_today).toBe(false);
        expect(r.status.snapshot_age_hours).toBeNull();
        expect(r.status.last_heartbeat).toBeNull();
        expect(r.status.last_position_usd).toBeNull();
    });

    test('before point 0 nothing is due', async () => {
        const early = Date.UTC(2026, 11, 8, 12, 0, 0);
        const r = await run({now: early, ledger: [Object.assign({}, point0, {atMs: early - 1000})]});
        expect(r.status.failing_checks).toEqual([]);
        expect(r.status.snapshot_age_hours).toBeNull();
    });

    test('after point 0, a ledger with no snapshot fails snapshot-stale', async () => {
        const r = await run({ledger: [point0]});
        expect(r.status.failing_checks).toEqual(['no-status-today', 'snapshot-stale']);
    });

    test('a ledger that holds only its POINT0 line raises nothing before point 0, with the unit active', async () => {
        for (const now of [P0 - 6 * DAY, P0 - 1]) {
            const r = await run({now, ledger: [point0]});
            expect(r.status.failing_checks).toEqual([]);
            expect(r.status.status_line_today).toBe(false);
            expect(r.alerts).toEqual([]);
        }
    });

    test('before point 0 a dead unit still alerts, and only for the unit', async () => {
        const r = await run({now: P0 - 3 * HOUR, ledger: [point0],
            show: showText({ActiveState: 'inactive', SubState: 'dead'})});
        expect(r.status.failing_checks).toEqual(['unit-inactive']);
        expect(r.alerts).toHaveLength(1);
    });

    test('a rehearsal point 0 a week ahead never makes the checks apply, whatever the clock says today', async () => {
        const future = Object.assign({}, point0, {point0Ms: NOW + 7 * DAY});
        const r = await run({ledger: [future]});
        expect(r.status.failing_checks).toEqual([]);
    });

    test('at point 0 itself, 20 minutes of grace before an empty ledger counts as stale', async () => {
        const at = (min) => run({now: P0 + min * 60000, ledger: [point0]});
        expect((await at(1)).status.failing_checks).toEqual([]);
        expect((await at(20)).status.failing_checks).toEqual([]);
        expect((await at(21)).status.failing_checks).toEqual(['no-status-today', 'snapshot-stale']);
    });

    test('the first decision of point 0 itself is found', async () => {
        const now = P0 + 15 * 60000;
        const r = await run({now, ledger: [point0, snap(P0 + 61000), decision(P0 + 62000, P0)]});
        expect(r.status.status_line_today).toBe(true);
        expect(r.status.failing_checks).toEqual([]);
    });

    test('a POINT0 line that is not the first line, or has no usable time, is not point 0', async () => {
        const text = ledgerText([snap(BEAT)]) + ledgerText([point0]);
        expect((await run({ledger: text})).status.failing_checks).toEqual([]);
        const noTime = Object.assign({}, point0, {point0Ms: 'soon'});
        expect((await run({ledger: [noTime]})).status.failing_checks).toEqual([]);
    });

    test('the POINT0 line needs no atMs of its own', async () => {
        const bare = Object.assign({}, point0);
        delete bare.atMs;
        const r = await run({ledger: [bare, snap(BEAT), decision(BEAT, TODAY_POINT)]});
        expect(r.status.failing_checks).toEqual([]);
    });

    test('a decision alone keeps the ledger fresh: the 25 hours run from the newest decision or snapshot', async () => {
        const later = BEAT + 10 * HOUR;
        const r = await run({now: BEAT + 26 * HOUR, ledger: [point0, snap(BEAT), decision(later, TODAY_POINT)]});
        expect(r.status.failing_checks).not.toContain('snapshot-stale');
        expect(r.status.snapshot_age_hours).toBe(26);
        const old = await run({now: later + 25 * HOUR, ledger: [point0, snap(BEAT), decision(later, TODAY_POINT)]});
        expect(old.status.failing_checks).toContain('snapshot-stale');
    });

    test('a missed day alerts once: the runner records no decision for it', async () => {
        const dir = tmpDir();
        const first = await run({dir, ledger: MISSED});
        const hourly = await run({dir, ledger: MISSED, now: NOW + HOUR});
        expect(first.alerts).toHaveLength(1);
        expect(hourly.alerts).toEqual([]);
    });

    test('a held day and a trade day both have a decision record, so neither alerts', async () => {
        for (const action of ['hold', 'trade', 'skip']) {
            const d = Object.assign(decision(BEAT, TODAY_POINT), {action});
            expect((await run({ledger: [point0, snap(BEAT), d]})).status.failing_checks).toEqual([]);
        }
    });

    test('last_heartbeat is the later of the newest decision and the newest snapshot', async () => {
        const later = BEAT + 60000;
        const a = await run({ledger: [point0, snap(BEAT), decision(later, TODAY_POINT)]});
        expect(a.status.last_heartbeat).toBe('2026-12-10T08:02:12Z');
        const b = await run({ledger: [point0, decision(BEAT, TODAY_POINT), snap(later)]});
        expect(b.status.last_heartbeat).toBe('2026-12-10T08:02:12Z');
    });

    test('a skipped day still counts: the runner writes a decision record with action skip', async () => {
        const skip = Object.assign(decision(BEAT, TODAY_POINT), {action: 'skip'});
        const r = await run({ledger: [point0, snap(BEAT), skip]});
        expect(r.status.status_line_today).toBe(true);
    });

    test('a decision for another point does not count as today', async () => {
        const r = await run({ledger: [point0, snap(BEAT), decision(BEAT, TODAY_POINT + HOUR)]});
        expect(r.status.status_line_today).toBe(false);
    });
});

describe('a ledger that cannot be trusted or read', () => {
    test('a record with a future or absurd time is skipped, and the run still writes the file', async () => {
        const bad = [point0, snap(BEAT), decision(BEAT, TODAY_POINT), snap(1e300), snap(NOW + DAY),
            stopped(1e16, 'RL1', 0), decision(NOW + DAY, TODAY_POINT + DAY)];
        const r = await run({ledger: bad});
        expect(r.code).toBe(0);
        expect(r.status.failing_checks).toEqual([]);
        expect(r.status.stopped).toBeNull();
        expect(r.status.last_heartbeat).toBe('2026-12-10T08:01:12Z');
    });

    test('a point 0 that is out of range is no point 0', async () => {
        const bad = Object.assign({}, point0, {point0Ms: 1e300});
        expect((await run({ledger: [bad]})).status.failing_checks).toEqual([]);
        const neg = Object.assign({}, point0, {point0Ms: -5});
        expect((await run({ledger: [neg]})).status.failing_checks).toEqual([]);
    });

    test('a missing ledger folder is one ledger-unreadable ALERT a day, and the file is still written', async () => {
        const dir = tmpDir();
        const gone = path.join(dir, 'nowhere', 'ledger.jsonl');
        const first = await run({dir, ledger: null, env: {CARRY_FWD_WATCH_LEDGER: gone}});
        expect(first.code).toBe(0);
        expect(first.alerts).toHaveLength(1);
        expect(first.alerts[0]).toContain('ledger-unreadable');
        expect(first.status.failing_checks).toEqual([]);
        expect(JSON.parse(fs.readFileSync(`${first.statusPath}.alerts.json`, 'utf8')).keys)
            .toEqual(['ledger-unreadable:ENOENT']);
        const second = await run({dir, ledger: null, now: NOW + HOUR, env: {CARRY_FWD_WATCH_LEDGER: gone}});
        expect(second.alerts).toEqual([]);
    });

    test('no ledger file in a folder that exists is a ledger that does not exist yet: no alert', async () => {
        const r = await run({ledger: null});
        expect(r.alerts).toEqual([]);
    });

    test('an empty ledger folder (before point 0) is no fault: the one stated exception', async () => {
        const empty = tmpDir();
        const r = await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: empty}});
        expect(r.code).toBe(0);
        expect(r.alerts).toEqual([]);
        expect(r.status).not.toBeNull();
    });

    test('a read error other than no such file is an ALERT too', async () => {
        const dir = tmpDir();
        fs.writeFileSync(path.join(dir, 'ledger.jsonl'), ledgerText(healthy()));
        const fsApi = Object.assign({}, fs, {readFileSync: (p, enc) => {
            if (String(p).endsWith('ledger.jsonl')) {
                const e = new Error('denied');
                e.code = 'EACCES';
                throw e;
            }
            return fs.readFileSync(p, enc);
        }});
        const r = await run({dir, ledger: healthy(), fsApi});
        expect(r.alerts.join('\n')).toContain('ledger-unreadable: cannot read the ledger (EACCES)');
    });

    test('a throw inside a run is one ALERT and exit 1, never an exception', async () => {
        const lines = [];
        const code = await watch.main({
            env: {CARRY_FWD_WATCH_UNIT: UNIT, CARRY_FWD_WATCH_LEDGER: '/x/ledger.jsonl',
                CARRY_FWD_WATCH_STATUS: '/x/s.json', CARRY_FWD_WATCH_SELF_UNIT: SELF},
            now: () => {
                throw new Error('boom');
            },
            exec: async () => showText(), stderr: (l) => lines.push(l)
        });
        expect(code).toBe(1);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^ALERT \| carry-fwd-watch \| watcher run failed: boom \| /);
    });
});

describe('ALERT lines and their dedup', () => {
    const down = showText({ActiveState: 'inactive', SubState: 'dead'});

    test('one ALERT per distinct failure, and a second run on the same UTC day adds none', async () => {
        const dir = tmpDir();
        const bad = MISSED;
        const first = await run({dir, show: down, ledger: bad});
        expect(first.alerts).toHaveLength(2);
        expect(first.status.failing_checks).toEqual(['unit-inactive', 'no-status-today']);
        const second = await run({dir, show: down, ledger: bad, now: NOW + HOUR});
        expect(second.alerts).toEqual([]);
        expect(second.status.failing_checks).toEqual(['unit-inactive', 'no-status-today']);
    });

    test('a new failure on the same day alerts once, an old one stays quiet', async () => {
        const dir = tmpDir();
        await run({dir, show: down});
        const r = await run({dir, show: down, now: NOW + HOUR, ledger: [point0, snap(BEAT - 30 * HOUR)]});
        expect(r.alerts).toHaveLength(2);
        expect(r.alerts.join('\n')).toContain('snapshot-stale');
        expect(r.alerts.join('\n')).not.toContain('unit-inactive');
    });

    test('a change of inactive reason on the same day is a distinct failure', async () => {
        const dir = tmpDir();
        await run({dir, show: down});
        const r = await run({dir, now: NOW + HOUR, show: showText({ActiveState: 'failed', SubState: 'failed',
            Result: 'start-limit-hit', ExecMainStatus: '1'})});
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('start-limit-hit');
    });

    test('the next UTC day alerts again for a failure that persists', async () => {
        const dir = tmpDir();
        await run({dir, show: down});
        const next = Date.UTC(2026, 11, 11, 0, 15, 0);
        const r = await run({dir, show: down, now: next, ledger: healthy()});
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('unit-inactive');
    });

    test('the dedup record sits next to the status file, holds only the day and the ids, mode 0600', async () => {
        const r = await run({show: down});
        const files = fs.readdirSync(path.dirname(r.statusPath)).sort();
        const dedupName = files.find((f) => f !== path.basename(r.statusPath));
        expect(dedupName).toBeDefined();
        const dedupPath = path.join(path.dirname(r.statusPath), dedupName);
        expect(fs.statSync(dedupPath).mode & 0o777).toBe(0o600);
        const dedup = JSON.parse(fs.readFileSync(dedupPath, 'utf8'));
        expect(Object.keys(dedup).sort()).toEqual(['day', 'keys', 'schema']);
        expect(dedup.day).toBe('2026-12-10');
        expect(dedup.keys).toEqual(['unit-inactive:stopped-by-operator']);
    });

    test('an unreadable dedup record is replaced, never fatal', async () => {
        const dir = tmpDir();
        const first = await run({dir, show: down});
        const dedupName = fs.readdirSync(path.dirname(first.statusPath))
            .find((f) => f !== path.basename(first.statusPath));
        fs.writeFileSync(path.join(path.dirname(first.statusPath), dedupName), '{broken');
        const r = await run({dir, show: down});
        expect(r.code).toBe(0);
        expect(r.alerts).toHaveLength(1);
    });

    test('ALERT text is one printable-ASCII line with exactly four fields', async () => {
        const r = await run({show: down, ledger: [point0]});
        expect(r.alerts.length).toBeGreaterThan(1);
        for (const line of r.alerts) {
            expect(line).toMatch(/^ALERT \| carry-fwd-watch \| [^|\n]+ \| [^|\n]+$/);
            expect(line).toMatch(/^[\x20-\x7e]+$/);
            expect(line).not.toMatch(/:\/\/|@/);
        }
    });
});

describe('standing down', () => {
    const down = showText({ActiveState: 'inactive', SubState: 'dead'});
    const flat = [point0, snap(BEAT, 0), decision(BEAT, TODAY_POINT), stopped(BEAT + 5000, 'RL1', 0)];

    test('a stopped record with a flat position stands the watcher down: file yes, ALERT no', async () => {
        const r = await run({show: down, ledger: flat, now: NOW + 3 * DAY});
        expect(r.status.stood_down).toBe(true);
        expect(r.status.stopped).toEqual({cause: 'RL1', at: '2026-12-10T08:01:17Z'});
        expect(r.status.last_position_usd).toBe(0);
        expect(r.status.inactive_reason).toBe('stopped-by-runner');
        expect(r.alerts).toEqual([]);
        expect(r.status.checked_at).toBe('2026-12-13T09:15:02Z');
    });

    test('the check ids stay truthful while stood down', async () => {
        const r = await run({show: down, ledger: flat, now: NOW + 3 * DAY});
        expect(r.status.failing_checks).toEqual(['unit-inactive', 'no-status-today', 'snapshot-stale']);
    });

    test('the position after the stop comes from the stopped record, not the older snapshot', async () => {
        const open = [point0, snap(BEAT, -45000), decision(BEAT, TODAY_POINT), stopped(BEAT + 5000, 'operator:OF4', 0)];
        const r = await run({show: down, ledger: open});
        expect(r.status.last_position_usd).toBe(0);
        expect(r.status.stood_down).toBe(true);
    });

    test('a stopped record with a position still open does not stand down', async () => {
        const open = [point0, snap(BEAT, -45000), decision(BEAT, TODAY_POINT), stopped(BEAT + 5000, 'OF2', -45000)];
        const r = await run({show: down, ledger: open});
        expect(r.status.stood_down).toBe(false);
        expect(r.status.last_position_usd).toBe(-45000);
        expect(r.status.failing_checks).toContain('stopped-position-open');
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('stopped-position-open');
    });

    test('with no stopped record the watcher never stands down, even with a flat position', async () => {
        const r = await run({show: down});
        expect(r.status.stood_down).toBe(false);
    });

    test('an unrecognised cause in the ledger is not copied into the status file', async () => {
        const odd = [point0, snap(BEAT, 0), stopped(BEAT + 5000, 'hello world token=abc', 0)];
        const r = await run({show: down, ledger: odd});
        expect(r.status.stopped.cause).toBe('unrecognised');
        expect(JSON.stringify(r.status)).not.toContain('token');
    });

    test.each(['RL1', 'RL5', 'OF6', 'end', 'owner', 'operator:RL2', 'operator:OF3'])(
        'cause %s is kept', async (cause) => {
            const r = await run({show: down, ledger: [point0, snap(BEAT, 0), stopped(BEAT + 5000, cause, 0)]});
            expect(r.status.stopped.cause).toBe(cause);
        });
});

describe('what is written', () => {
    test('a field the ledger carries outside the schema never reaches the status file', async () => {
        const dirty = [point0,
            snap(BEAT, 0, {account_id: 'acct-1', username: 'someone', api_key: 'k', email: 'x'}),
            decision(BEAT, TODAY_POINT),
            stopped(BEAT + 1000, 'end', 0, {token: 't', client_id: 'c', note: 'free text'})];
        const r = await run({ledger: dirty, show: showText({ActiveState: 'inactive', SubState: 'dead'})});
        const text = fs.readFileSync(r.statusPath, 'utf8');
        for (const word of ['acct-1', 'someone', 'api_key', 'client_id', 'free text', 'account_id', 'username']) {
            expect(text).not.toContain(word);
        }
        expect(Object.keys(r.status.stopped)).toEqual(['cause', 'at']);
        expect(Object.keys(r.status.systemd)).toEqual(['ActiveState', 'SubState', 'Result', 'ExecMainStatus',
            'NRestarts']);
    });

    test('assertStatusSchema accepts the good object and refuses any extra or missing key, type or enum', async () => {
        const good = (await run()).status;
        expect(() => watch.assertStatusSchema(good)).not.toThrow();
        const bad = (mutate) => () => {
            const copy = JSON.parse(JSON.stringify(good));
            mutate(copy);
            watch.assertStatusSchema(copy);
        };
        expect(bad((s) => {
            s.username = 'x';
        })).toThrow(/username/);
        expect(bad((s) => {
            delete s.stood_down;
        })).toThrow(/stood_down/);
        expect(bad((s) => {
            s.systemd.MainPID = 1;
        })).toThrow(/MainPID/);
        expect(bad((s) => {
            s.stopped = {cause: 'end', at: '2026-12-10T08:00:00Z', note: 'x'};
        })).toThrow(/note/);
        expect(bad((s) => {
            s.stopped = {cause: 'end'};
        })).toThrow(/stopped/);
        expect(bad((s) => {
            s.inactive_reason = 'because';
        })).toThrow(/inactive_reason/);
        expect(bad((s) => {
            s.failing_checks = ['made-up'];
        })).toThrow(/failing_checks/);
        expect(bad((s) => {
            s.missed_points = -1;
        })).toThrow(/missed_points/);
        expect(bad((s) => {
            s.last_missed_point = '2026';
        })).toThrow(/last_missed_point/);
        expect(bad((s) => {
            delete s.last_missed_point;
        })).toThrow(/last_missed_point/);
        expect(bad((s) => {
            s.schema = 'x/2';
        })).toThrow(/schema/);
        expect(bad((s) => {
            s.unit_active = 'yes';
        })).toThrow(/unit_active/);
        expect(bad((s) => {
            s.snapshot_age_hours = Infinity;
        })).toThrow(/snapshot_age_hours/);
        expect(bad((s) => {
            s.checked_at = 'today';
        })).toThrow(/checked_at/);
        expect(bad((s) => {
            s.systemd.NRestarts = '0';
        })).toThrow(/NRestarts/);
        expect(() => watch.assertStatusSchema(null)).toThrow(/object/);
    });

    test('the write is atomic: a temp file in the same folder, mode 0600, then one rename', async () => {
        const events = [];
        const spy = Object.assign({}, fs, {
            openSync: (p, flags, mode) => {
                events.push(['open', p, flags, mode]);
                return fs.openSync(p, flags, mode);
            },
            renameSync: (from, to) => {
                events.push(['rename', from, to, fs.statSync(from).mode & 0o777]);
                return fs.renameSync(from, to);
            }
        });
        const r = await run({fsApi: spy});
        const renames = events.filter((e) => e[0] === 'rename');
        const statusRename = renames.find((e) => e[2] === r.statusPath);
        expect(statusRename).toBeDefined();
        expect(path.dirname(statusRename[1])).toBe(path.dirname(r.statusPath));
        expect(statusRename[1]).not.toBe(r.statusPath);
        expect(statusRename[3]).toBe(0o600);
        const open = events.find((e) => e[0] === 'open' && e[1] === statusRename[1]);
        expect(open[2]).toBe('wx');
        expect(open[3]).toBe(0o600);
    });

    test('a failed rename leaves the previous status file intact, removes the temp file and exits 1', async () => {
        const dir = tmpDir();
        const first = await run({dir});
        const before = fs.readFileSync(first.statusPath, 'utf8');
        const broken = Object.assign({}, fs, {
            renameSync: () => {
                throw new Error('EXDEV');
            }
        });
        const r = await run({dir, fsApi: broken, now: NOW + HOUR});
        expect(r.code).toBe(1);
        expect(fs.readFileSync(r.statusPath, 'utf8')).toBe(before);
        expect(fs.readdirSync(path.dirname(r.statusPath)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
        expect(r.stderr.join('\n')).toMatch(/ALERT \| carry-fwd-watch \| status file not written/);
    });

    test('a write that fails half way closes the file, removes the temp file and exits 1', async () => {
        const dir = tmpDir();
        const closed = [];
        const failing = Object.assign({}, fs, {
            writeSync: () => {
                throw new Error('ENOSPC');
            },
            closeSync: (fd) => {
                closed.push(fd);
                return fs.closeSync(fd);
            }
        });
        const r = await run({dir, fsApi: failing});
        expect(r.code).toBe(1);
        expect(closed).toHaveLength(2);
        expect(fs.existsSync(r.statusPath)).toBe(false);
        expect(fs.readdirSync(path.dirname(r.statusPath))).toEqual([]);
    });

    test('the run leaves the ledger byte for byte as it was', async () => {
        const dir = tmpDir();
        const text = ledgerText(healthy());
        const r = await run({dir, ledger: text});
        expect(fs.readFileSync(r.ledgerPath, 'utf8')).toBe(text);
    });
});

describe('configuration', () => {
    test.each(['CARRY_FWD_WATCH_UNIT', 'CARRY_FWD_WATCH_LEDGER', 'CARRY_FWD_WATCH_STATUS',
        'CARRY_FWD_WATCH_SELF_UNIT'])(
        'refuses to run without %s', async (name) => {
            const dir = tmpDir();
            const stderr = [];
            const env = {CARRY_FWD_WATCH_UNIT: UNIT, CARRY_FWD_WATCH_LEDGER: path.join(dir, 'ledger.jsonl'),
                CARRY_FWD_WATCH_STATUS: path.join(dir, 's.json'), CARRY_FWD_WATCH_SELF_UNIT: SELF};
            delete env[name];
            const exec = jest.fn();
            const code = await watch.main({env, now: () => NOW, exec, stderr: (l) => stderr.push(l)});
            expect(code).toBe(2);
            expect(exec).not.toHaveBeenCalled();
            expect(fs.existsSync(path.join(dir, 's.json'))).toBe(false);
            expect(stderr).toHaveLength(1);
            expect(stderr[0]).toContain(`ALERT | carry-fwd-watch | ${name} is not set`);
        });

    test.each([
        ['a unit name that could be an option', '--all'],
        ['a unit name with a space', 'carry fwd.service'],
        ['a unit name that is not a service', 'carry-fwd-paper.timer'],
        ['an empty unit name', '']
    ])('refuses %s', async (_what, unit) => {
        const exec = jest.fn();
        const r = await run({env: {CARRY_FWD_WATCH_UNIT: unit}, exec});
        expect(r.code).toBe(2);
        expect(exec).not.toHaveBeenCalled();
        const self = await run({env: {CARRY_FWD_WATCH_SELF_UNIT: unit}, exec});
        expect(self.code).toBe(2);
        expect(exec).not.toHaveBeenCalled();
    });

    test('refuses a ledger path that ends in .jsonl but is not ledger.jsonl', async () => {
        const dir = tmpDir();
        const r = await run({dir, ledger: null, env: {CARRY_FWD_WATCH_LEDGER: path.join(dir, 'ledgr.jsonl')}});
        expect(r.code).toBe(2);
        expect(r.stderr[0]).toContain('must name ledger.jsonl or its folder');
        expect(r.status).toBeNull();
    });

    test('refuses a relative status or ledger path', async () => {
        const a = await run({env: {CARRY_FWD_WATCH_STATUS: 'status.json'}});
        expect(a.code).toBe(2);
        expect(a.stderr[0]).toContain('CARRY_FWD_WATCH_STATUS must be an absolute path');
        const b = await run({env: {CARRY_FWD_WATCH_LEDGER: 'ledger.jsonl'}});
        expect(b.code).toBe(2);
    });

    test('a missing status folder is an error, not a mkdir', async () => {
        const dir = tmpDir();
        const r = await run({dir, env: {CARRY_FWD_WATCH_STATUS: path.join(dir, 'nope', 's.json')}});
        expect(r.code).toBe(1);
        expect(fs.existsSync(path.join(dir, 'nope'))).toBe(false);
    });

    test('only the four watcher variables are read from the environment', async () => {
        const seen = [];
        const env = new Proxy({CARRY_FWD_WATCH_UNIT: UNIT, DERIBIT_API_KEY: 'k', DERIBIT_API_SECRET: 's'}, {
            get(target, key) {
                seen.push(String(key));
                return target[key];
            }
        });
        const dir = tmpDir();
        env.CARRY_FWD_WATCH_LEDGER = path.join(dir, 'ledger.jsonl');
        env.CARRY_FWD_WATCH_STATUS = path.join(dir, 's.json');
        env.CARRY_FWD_WATCH_SELF_UNIT = SELF;
        await watch.main({env, now: () => NOW, exec: async () => showText(), stderr: () => {}});
        expect(new Set(seen.filter((k) => !/^(Symbol|then|toJSON)/.test(k)))).toEqual(new Set([
            'CARRY_FWD_WATCH_UNIT', 'CARRY_FWD_WATCH_LEDGER', 'CARRY_FWD_WATCH_STATUS', 'CARRY_FWD_WATCH_SELF_UNIT']));
    });
});

describe('the default executor', () => {
    test('runs execFile with an argument array, a timeout and no shell', async () => {
        const execFile = jest.fn((file, args, opts, cb) => cb(null, {stdout: 'ActiveState=active\n'}));
        const out = await watch.createExec(execFile)('systemctl', ['--user', 'show', UNIT]);
        expect(out).toBe('ActiveState=active\n');
        const [file, args, opts] = execFile.mock.calls[0];
        expect(file).toBe('systemctl');
        expect(args).toEqual(['--user', 'show', UNIT]);
        expect(opts.timeout).toBeGreaterThan(0);
        expect(opts.shell).toBeUndefined();
    });

    test('an execFile error rejects', async () => {
        const execFile = jest.fn((file, args, opts, cb) => cb(new Error('boom')));
        await expect(watch.createExec(execFile)('systemctl', [])).rejects.toThrow('boom');
    });

    test('a plain string stdout is accepted', async () => {
        const execFile = jest.fn((file, args, opts, cb) => cb(null, 'x=1\n', ''));
        await expect(watch.createExec(execFile)('systemctl', [])).resolves.toBe('x=1\n');
    });
});

describe('parseShow', () => {
    test('reads Key=Value lines, numbers for the two numeric fields, null for the rest that is missing', () => {
        expect(watch.parseShow('LoadState=loaded\nActiveState=active\nExecMainStatus=3\nNRestarts=7\n')).toEqual({
            LoadState: 'loaded', ActiveState: 'active', SubState: null, Result: null, ExecMainStatus: 3,
            NRestarts: 7
        });
    });

    test('an odd value is dropped to null, never passed through', () => {
        const p = watch.parseShow('ActiveState=active; rm -rf\nExecMainStatus=abc\nNRestarts=-1\nSubState=running\n');
        expect(p.ActiveState).toBeNull();
        expect(p.ExecMainStatus).toBeNull();
        expect(p.NRestarts).toBeNull();
        expect(p.SubState).toBe('running');
    });
});

describe('the watcher holds no key and makes no network call', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'forward', 'carry-watch.js'), 'utf8');

    test('it requires only fs, path and, lazily, child_process', () => {
        const required = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
        expect(new Set(required)).toEqual(new Set(['fs', 'path', 'child_process']));
    });

    test('no network module, no fetch, no key variable, no host path or name', () => {
        const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        for (const bad of [/\bhttps?\b/, /\bnet\b/, /\btls\b/, /\bdns\b/, /\bdgram\b/, /\bfetch\b/, /XMLHttp/,
            /API_KEY|API_SECRET|TOKEN|PASSWORD/i, /\/home\//, /\/Users\//, /\.ts\.net/, /localhost/]) {
            expect(code).not.toMatch(bad);
        }
    });

    test('lines are at most 120 characters', () => {
        for (const line of source.split('\n')) {
            expect(line.length).toBeLessThanOrEqual(120);
        }
    });
});

// ------------------------------------------------------------------ #352 hardening

const alertRec = (atMs, pointMs, code = 'read-failed') => ({kind: 'alert', atMs, code, pointMs, positionUsd: 0,
    values: [pointMs]});
const DOWN = showText({ActiveState: 'inactive', SubState: 'dead'});

describe('#352 item 1: a missed point leaves a mark in the status file', () => {
    test('a first missed decision shows as missed_points 1 and the missed point, with the unit active', async () => {
        const missedPoint = TODAY_POINT - DAY;
        const r = await run({ledger: [point0, alertRec(missedPoint + 4 * 60000, missedPoint), snap(BEAT),
            decision(BEAT, TODAY_POINT)]});
        expect(r.status.missed_points).toBe(1);
        expect(r.status.last_missed_point).toBe('2026-12-09T08:00:00Z');
        expect(r.status.failing_checks).toEqual([]);
        expect(r.alerts).toEqual([]);
    });

    test('a healthy ledger has missed_points 0 and no last_missed_point', async () => {
        const r = await run();
        expect(r.status.missed_points).toBe(0);
        expect(r.status.last_missed_point).toBeNull();
    });

    test('the same point alerted twice counts once, and the last one is the newest point', async () => {
        const a = TODAY_POINT - 3 * DAY;
        const b = TODAY_POINT - DAY;
        const r = await run({ledger: [point0, alertRec(a + 1000, a), alertRec(a + 2000, a), alertRec(b + 1000, b),
            snap(BEAT), decision(BEAT, TODAY_POINT)]});
        expect(r.status.missed_points).toBe(2);
        expect(r.status.last_missed_point).toBe('2026-12-09T08:00:00Z');
    });

    test('a read-failed alert for a point that has a decision is a failed fill, not a missed point', async () => {
        const r = await run({ledger: [point0, decision(BEAT, TODAY_POINT), alertRec(BEAT + 1000, TODAY_POINT), snap(BEAT)]});
        expect(r.status.missed_points).toBe(0);
        expect(r.status.last_missed_point).toBeNull();
    });

    test('other alert codes and a null or absurd point are not missed points', async () => {
        const r = await run({ledger: [point0, alertRec(BEAT, TODAY_POINT - DAY, 'clock-skew'),
            alertRec(BEAT, TODAY_POINT - DAY, 'skipped-day'), alertRec(BEAT, null), alertRec(BEAT, 1e300),
            snap(BEAT), decision(BEAT, TODAY_POINT)]});
        expect(r.status.missed_points).toBe(0);
    });

    test('a missed point stays in the file on the days after it, and a second one is counted', async () => {
        const a = TODAY_POINT - DAY;
        const ledger = [point0, alertRec(a + 1000, a), snap(BEAT), decision(BEAT, TODAY_POINT)];
        const dir = tmpDir();
        const one = await run({dir, ledger});
        expect(one.status.missed_points).toBe(1);
        const later = Date.UTC(2026, 11, 11, 9, 15, 2);
        const next = [...ledger, alertRec(TODAY_POINT + DAY + 1000, TODAY_POINT + DAY)];
        const two = await run({dir, ledger: next, now: later});
        expect(two.status.missed_points).toBe(2);
        expect(two.status.last_missed_point).toBe('2026-12-11T08:00:00Z');
    });
});

describe('#352 gauntlet L: the end point is not a missed day', () => {
    const P = TODAY_POINT;

    test('a failed end read at P with no decision, then a stopped record with cause end, is no missed point', async () => {
        const ledger = [point0, snap(P - 5 * HOUR), decision(P - DAY + 60000, P - DAY), alertRec(P + 4 * 60000, P),
            stopped(P + 10 * 60000, 'end', 0)];
        const r = await run({show: DOWN, ledger});
        expect(r.status.missed_points).toBe(0);
        expect(r.status.last_missed_point).toBeNull();
    });

    test('an earlier mid-test miss still counts after an end stop, and so does a miss when the cause is not end', async () => {
        const mid = P - 3 * DAY;
        const ledger = [point0, alertRec(mid + 1000, mid), alertRec(P + 4 * 60000, P), stopped(P + 10 * 60000, 'end', 0)];
        const a = await run({show: DOWN, ledger});
        expect(a.status.missed_points).toBe(1);
        expect(a.status.last_missed_point).toBe('2026-12-07T08:00:00Z');
        const of6 = [point0, alertRec(P + 4 * 60000, P), stopped(P + 10 * 60000, 'OF1', 0)];
        const b = await run({show: DOWN, ledger: of6});
        expect(b.status.missed_points).toBe(1);
    });
});

describe('#352 gauntlet H: a ledger that is not a regular file is not read', () => {
    test('a FIFO or device in place of ledger.jsonl is reported as unreadable, never read', async () => {
        const reads = [];
        const odd = Object.assign({}, fs, {
            statSync: (p, ...rest) => (String(p).endsWith('ledger.jsonl') ? {isDirectory: () => false,
                isFile: () => false, size: 0} : fs.statSync(p, ...rest)),
            readFileSync: (p, enc) => {
                reads.push(String(p));
                return fs.readFileSync(p, enc);
            }
        });
        const r = await run({fsApi: odd});
        expect(reads.filter((p) => p.endsWith('ledger.jsonl'))).toEqual([]);
        expect(r.alerts.join('\n')).toContain('ledger-unreadable: cannot read the ledger (notfile)');
    });
});

describe('#352 gauntlet E: no ALERT field is cut short', () => {
    test('every next action fits the 300-character field, with room to spare', () => {
        expect(watch.MAX_FIELD_CHARS).toBe(300);
        for (const [key, text] of Object.entries(watch.NEXT_ACTION)) {
            expect({key, length: text.length, fits: text.length <= watch.MAX_FIELD_CHARS - 10})
                .toEqual({key, length: text.length, fits: true});
        }
    });

    test('the rendered start-condition-failed ALERT ends with its last clause', async () => {
        const r = await run({show: showText({ActiveState: 'activating', SubState: 'auto-restart',
            Result: 'exit-code', ExecMainStatus: '0', NRestarts: '2'})});
        expect(r.alerts[0].endsWith('counts toward OF1')).toBe(true);
    });

    test('every reason that can be raised renders its whole next action', async () => {
        const shows = {
            'failed': showText({ActiveState: 'failed', SubState: 'failed', Result: 'exit-code', ExecMainStatus: '1'}),
            'start-limit-hit': showText({ActiveState: 'failed', SubState: 'failed', Result: 'start-limit-hit'}),
            'stopped-by-operator': DOWN,
            'not-loaded': showText({LoadState: 'not-found', ActiveState: 'inactive', SubState: 'dead'}),
            'unknown': showText({ActiveState: 'activating', SubState: 'auto-restart', Result: 'exit-code',
                ExecMainStatus: '1'})
        };
        for (const [reason, show] of Object.entries(shows)) {
            const r = await run({show});
            expect(r.alerts[0].endsWith(` | ${watch.NEXT_ACTION[reason]}`)).toBe(true);
        }
        const open = [point0, snap(BEAT, -45000), decision(BEAT, TODAY_POINT), stopped(BEAT + 5000, 'RL2', -45000)];
        const s = await run({show: DOWN, ledger: open, now: NOW + DAY});
        expect(s.alerts[0].endsWith(` | ${watch.NEXT_ACTION['stopped-position-open']}`)).toBe(true);
    });
});

describe('#352 item 2: a ledger path that is neither a file nor a ledger folder is refused', () => {
    const refuse = async (target) => {
        const r = await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: target}});
        expect(r.code).toBe(2);
        expect(r.status).toBeNull();
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toMatch(/CARRY_FWD_WATCH_LEDGER/);
        return r;
    };

    test('a mistyped name in a folder that exists (no .jsonl suffix) is refused, not "no ledger yet"', async () => {
        const dir = tmpDir();
        await refuse(path.join(dir, 'ledgr'));
        await refuse(path.join(dir, 'state'));
    });

    test('a folder that does not exist is refused', async () => {
        await refuse(path.join(tmpDir(), 'nowhere'));
    });

    test('a folder that holds something but no ledger.jsonl is refused', async () => {
        const dir = tmpDir();
        fs.writeFileSync(path.join(dir, 'kill-switch'), '');
        await refuse(dir);
    });

    test('an existing file, a folder holding ledger.jsonl and an empty folder pass', async () => {
        const dir = tmpDir();
        fs.writeFileSync(path.join(dir, 'ledger.jsonl'), ledgerText(healthy()));
        expect((await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: dir}})).code).toBe(0);
        const plain = path.join(tmpDir(), 'ledger-copy');
        fs.writeFileSync(plain, ledgerText(healthy()));
        expect((await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: plain}})).code).toBe(0);
        expect((await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: tmpDir()}})).code).toBe(0);
    });

    test('a folder whose ledger.jsonl or listing cannot be read is left to the read, not refused', async () => {
        const dir = tmpDir();
        const deny = (name) => Object.assign({}, fs, {[name]: (p, ...rest) => {
            if (name === 'statSync' && String(p).endsWith('ledger.jsonl')) {
                throw Object.assign(new Error('denied'), {code: 'EACCES'});
            }
            if (name === 'readdirSync' && String(p) === dir) {
                throw Object.assign(new Error('denied'), {code: 'EACCES'});
            }
            return fs[name](p, ...rest);
        }});
        const a = await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: dir}, fsApi: deny('statSync')});
        expect(a.code).toBe(0);
        expect(a.alerts.join('\n')).toContain('ledger-unreadable:');
        const b = await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: dir}, fsApi: deny('readdirSync')});
        expect(b.code).toBe(0);
    });

    test('ledger.jsonl that does not exist yet, in a folder that does, is still "no ledger yet"', async () => {
        const dir = tmpDir();
        const r = await run({ledger: null, env: {CARRY_FWD_WATCH_LEDGER: path.join(dir, 'ledger.jsonl')}});
        expect(r.code).toBe(0);
        expect(r.alerts).toEqual([]);
    });

    test('the README states the empty-folder exception', () => {
        const text = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'forward', 'systemd', 'README.md'), 'utf8')
            .replace(/\s+/g, ' ');
        expect(text).toMatch(/empty folder/i);
        expect(text).toMatch(/neither an existing file nor/);
    });
});

describe('#352 item 3: a stop that leaves a position open has its own check', () => {
    const open = [point0, snap(BEAT, -45000), decision(BEAT, TODAY_POINT), stopped(BEAT + 5000, 'RL2', -45000)];

    test('it reports stopped-position-open, not no-status-today, on every later day', async () => {
        for (const days of [1, 2, 5]) {
            const r = await run({show: DOWN, ledger: open, now: NOW + days * DAY});
            expect(r.status.failing_checks).toContain('stopped-position-open');
            expect(r.alerts).toHaveLength(1);
            expect(r.alerts[0]).toContain('stopped-position-open');
            expect(r.alerts[0]).not.toMatch(/no-status-today|no decision recorded|snapshot-stale/);
            expect(r.alerts[0]).toMatch(/RL2/);
            expect(r.alerts[0]).toMatch(/position is not flat/);
        }
    });

    test('it dedups once a day like the others, and alerts again the next day', async () => {
        const dir = tmpDir();
        expect((await run({dir, show: DOWN, ledger: open, now: NOW + DAY})).alerts).toHaveLength(1);
        expect((await run({dir, show: DOWN, ledger: open, now: NOW + DAY + HOUR})).alerts).toEqual([]);
        expect((await run({dir, show: DOWN, ledger: open, now: NOW + 2 * DAY})).alerts).toHaveLength(1);
    });

    test('a flat stop stands down and a running unit with no stop never reports it', async () => {
        const flat = [point0, snap(BEAT, 0), decision(BEAT, TODAY_POINT), stopped(BEAT + 5000, 'end', 0)];
        const a = await run({show: DOWN, ledger: flat, now: NOW + 2 * DAY});
        expect(a.status.failing_checks).not.toContain('stopped-position-open');
        expect(a.alerts).toEqual([]);
        const b = await run({ledger: MISSED});
        expect(b.status.failing_checks).not.toContain('stopped-position-open');
    });

    test('a missed day with no stop still alerts as no-status-today', async () => {
        const r = await run({ledger: MISSED});
        expect(r.status.failing_checks).toContain('no-status-today');
        expect(r.alerts.join('\n')).toContain('no-status-today');
    });
});

describe('#352 item 5: robustness', () => {
    test('stale temporary files of a killed run are removed at the next run, and nothing else is', async () => {
        const dir = tmpDir();
        const statusDir = path.join(dir, 'status');
        fs.mkdirSync(statusDir, {recursive: true});
        const stale = ['.watch-status.json.4242.0.tmp', '.watch-status.json.alerts.json.4242.3.tmp'];
        const keep = ['.other.json.4242.0.tmp', 'watch-status.json.4242.0.tmp', '.watch-status.json.tmp',
            'notes.txt'];
        for (const f of [...stale, ...keep]) {
            fs.writeFileSync(path.join(statusDir, f), 'x');
        }
        fs.mkdirSync(path.join(statusDir, '.watch-status.json.7.7.tmp'));
        const r = await run({dir});
        expect(r.code).toBe(0);
        const left = fs.readdirSync(statusDir).sort();
        for (const f of stale) {
            expect(left).not.toContain(f);
        }
        for (const f of [...keep, '.watch-status.json.7.7.tmp']) {
            expect(left).toContain(f);
        }
    });

    test('a failure to list or remove a stale file never stops the run', async () => {
        const broken = Object.assign({}, fs, {readdirSync: () => {
            throw new Error('EIO');
        }});
        const r = await run({fsApi: broken});
        expect(r.code).toBe(0);
        expect(r.status).not.toBeNull();
    });

    test('the ledger-unreadable dedup key carries the error code, so a new code alerts again the same day', async () => {
        const dir = tmpDir();
        fs.writeFileSync(path.join(dir, 'ledger.jsonl'), ledgerText(healthy()));
        const denied = Object.assign({}, fs, {readFileSync: (p, enc) => {
            if (String(p).endsWith('ledger.jsonl')) {
                throw Object.assign(new Error('denied'), {code: 'EACCES'});
            }
            return fs.readFileSync(p, enc);
        }});
        const io = Object.assign({}, fs, {readFileSync: (p, enc) => {
            if (String(p).endsWith('ledger.jsonl')) {
                throw Object.assign(new Error('io'), {code: 'EIO'});
            }
            return fs.readFileSync(p, enc);
        }});
        const a = await run({dir, ledger: healthy(), fsApi: denied});
        expect(a.alerts).toHaveLength(1);
        const again = await run({dir, ledger: healthy(), fsApi: denied, now: NOW + HOUR});
        expect(again.alerts).toEqual([]);
        const b = await run({dir, ledger: healthy(), fsApi: io, now: NOW + 2 * HOUR});
        expect(b.alerts).toHaveLength(1);
        expect(b.alerts[0]).toContain('(EIO)');
        const keys = JSON.parse(fs.readFileSync(`${a.statusPath}.alerts.json`, 'utf8')).keys;
        expect(keys).toEqual(['ledger-unreadable:EACCES', 'ledger-unreadable:EIO']);
    });

    test('a ledger over the size cap is not read: ledger-unreadable with the code toolarge', async () => {
        const reads = [];
        const big = Object.assign({}, fs, {
            statSync: (p, ...rest) => {
                const s = fs.statSync(p, ...rest);
                return String(p).endsWith('ledger.jsonl') ? {isDirectory: () => false, isFile: () => true,
                    size: watch.MAX_LEDGER_BYTES + 1} : s;
            },
            readFileSync: (p, enc) => {
                reads.push(String(p));
                return fs.readFileSync(p, enc);
            }
        });
        const r = await run({fsApi: big});
        expect(reads.filter((p) => p.endsWith('ledger.jsonl'))).toEqual([]);
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('ledger-unreadable: cannot read the ledger (toolarge)');
        expect(r.code).toBe(0);
        expect(watch.MAX_LEDGER_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    });

    test('the folder is fsynced after the rename, for the status file and the dedup record', async () => {
        const events = [];
        const fds = new Map();
        const spy = Object.assign({}, fs, {
            openSync: (p, flags, mode) => {
                const fd = fs.openSync(p, flags, mode);
                fds.set(fd, String(p));
                return fd;
            },
            renameSync: (from, to) => {
                events.push(`rename:${path.basename(to)}`);
                return fs.renameSync(from, to);
            },
            fsyncSync: (fd) => {
                events.push(`fsync:${path.basename(fds.get(fd))}`);
                return fs.fsyncSync(fd);
            }
        });
        const r = await run({fsApi: spy});
        const folder = path.basename(path.dirname(r.statusPath));
        const at = events.indexOf('rename:watch-status.json');
        expect(at).toBeGreaterThan(-1);
        expect(events[at + 1]).toBe(`fsync:${folder}`);
        const at2 = events.indexOf('rename:watch-status.json.alerts.json');
        expect(events[at2 + 1]).toBe(`fsync:${folder}`);
    });

    test('a folder that cannot be fsynced (EINVAL) does not fail the run, another error does', async () => {
        const mk = (code) => Object.assign({}, fs, {fsyncSync: (fd) => {
            if (fs.fstatSync(fd).isDirectory()) {
                throw Object.assign(new Error('x'), {code});
            }
            return fs.fsyncSync(fd);
        }});
        expect((await run({fsApi: mk('EINVAL')})).code).toBe(0);
        const r = await run({fsApi: mk('EIO')});
        expect(r.code).toBe(1);
        expect(r.stderr.join('\n')).toMatch(/status file not written/);
    });
});

// ------------------------------------------------------------------ #376 the journal archive

const J0 = Date.UTC(2026, 11, 10, 8, 0, 3);
const STATUS_LINE = 'STATUS | carry-fwd | flat | equity 1 BTC | position 0 USD | next 2026-12-11T08:00:00Z';
const ALERT_LINE = 'ALERT | carry-fwd | read-failed: public API 503 | the unit restarts it; check the public API';

/**
 * A fake user journal. An entry has a unit (the runner's by default) and a real-looking cursor, whose `t=` is its time
 * in hex microseconds. `answer` keeps the entries of the `-u` units, then does what `journalctl --cursor=C` does (the
 * named entry and all after it, nothing when the entry is gone) and what `--since` does (entries at or after the time).
 */
function fakeJournal(texts = []) {
    const entries = [];
    let seq = 0;
    const self = {
        entries,
        calls: [],
        failWith: null,
        add(message, ms, unit = UNIT) {
            seq += 1;
            const at = ms === undefined ? J0 + seq * 1000 : ms;
            entries.push({at, message, unit,
                cursor: `s=aa11;i=${seq.toString(16)};b=bb22;m=${(seq * 7).toString(16)};` +
                `t=${(at * 1000).toString(16)};x=cc33`});
            return self;
        },
        rotate(count) {
            entries.splice(0, count);
            return self;
        },
        answer(args) {
            self.calls.push(args);
            if (self.failWith) {
                throw self.failWith;
            }
            const cursorArg = args.find((a) => a.startsWith('--cursor='));
            const sinceArg = args.find((a) => a.startsWith('--since='));
            const units = args.filter((a, i) => args[i - 1] === '-u');
            const mine = entries.filter((e) => units.includes(e.unit));
            let list = [];
            if (cursorArg) {
                const i = mine.findIndex((e) => e.cursor === cursorArg.slice(9));
                list = i < 0 ? [] : mine.slice(i);
            } else if (sinceArg) {
                const t = Date.parse(sinceArg.slice(8).replace(' UTC', 'Z').replace(' ', 'T'));
                list = mine.filter((e) => e.at >= t);
            }
            return list.map((e) => JSON.stringify({__CURSOR: e.cursor, __REALTIME_TIMESTAMP: String(e.at * 1000),
                MESSAGE: e.message})).join('\n') + (list.length ? '\n' : '');
        }
    };
    texts.forEach((t) => self.add(t));
    return self;
}

const archiveLines = (r) => (r.archive === null ? [] : r.archive.split('\n').filter((l) => l !== ''));

describe('#376 the first run and a run that resumes from a cursor', () => {
    test('the first run asks for the runner unit with --since, through the executor, with an argument list', async () => {
        const journal = fakeJournal(['Started carry-fwd-paper.service', STATUS_LINE]);
        const r = await run({journal});
        expect(r.jcalls).toHaveLength(1);
        const [file, args, opts] = r.jcalls[0];
        expect(file).toBe('journalctl');
        expect(args).toEqual(['--user', '-u', UNIT, '-u', SELF, '--output=json', '--output-fields=MESSAGE', '--all',
            '--no-pager', '--since=2026-12-02 09:15:02 UTC']);
        expect(opts.maxBuffer).toBeGreaterThan(1 << 20);
        expect(opts.timeout).toBeGreaterThan(0);
        expect(r.code).toBe(0);
    });

    test('keeps each ALERT and STATUS line with its journal time, in order, and stores the newest cursor', async () => {
        const journal = fakeJournal();
        journal.add('Started carry-fwd-paper.service').add(STATUS_LINE).add('node: warning x').add(ALERT_LINE);
        const r = await run({journal});
        expect(archiveLines(r)).toEqual([
            `${new Date(journal.entries[1].at).toISOString()} | ${STATUS_LINE}`,
            `${new Date(journal.entries[3].at).toISOString()} | ${ALERT_LINE}`]);
        // the cursor is the newest entry's, kept or not: a quiet hour still moves it
        expect(r.status.journal_cursor).toBe(journal.entries[3].cursor);
        expect(r.alerts).toEqual([]);
    });

    test('the archive and the status file have mode 0600', async () => {
        const r = await run({journal: fakeJournal([STATUS_LINE])});
        expect(fs.statSync(r.archivePath).mode & 0o777).toBe(0o600);
        expect(fs.statSync(r.statusPath).mode & 0o777).toBe(0o600);
        expect(path.dirname(r.archivePath)).toBe(path.dirname(r.statusPath));
    });

    test('a later run resumes with --cursor, appends only what is new and never touches the earlier lines', async () => {
        const journal = fakeJournal();
        journal.add(STATUS_LINE);
        const dir = tmpDir();
        const a = await run({dir, journal});
        const before = a.archive;
        journal.add('noise').add(ALERT_LINE);
        const b = await run({dir, journal, now: NOW + HOUR});
        expect(b.jcalls[0][1]).toEqual(['--user', '-u', UNIT, '-u', SELF, '--output=json', '--output-fields=MESSAGE',
            '--all', '--no-pager', `--cursor=${journal.entries[0].cursor}`]);
        expect(b.archive.startsWith(before)).toBe(true);
        expect(archiveLines(b)).toHaveLength(2);
        expect(archiveLines(b)[1]).toContain(ALERT_LINE);
        expect(b.status.journal_cursor).toBe(journal.entries[2].cursor);
        // an hour with nothing new changes nothing
        const c = await run({dir, journal, now: NOW + 2 * HOUR});
        expect(c.archive).toBe(b.archive);
        expect(c.status.journal_cursor).toBe(b.status.journal_cursor);
        expect(c.alerts).toEqual([]);
    });

    test('only lines that start with "ALERT | carry-fwd" or "STATUS" are kept', async () => {
        const journal = fakeJournal(['  STATUS | indented', 'status | lower case', 'ALERT | other-unit | x | y',
            'prefix ALERT | carry-fwd | x | y', 'STATUS | carry-fwd | ok', 'ALERT | carry-fwd | stopped: OF2 | read it']);
        const r = await run({journal});
        expect(archiveLines(r).map((l) => l.split(' | ').slice(1).join(' | '))).toEqual(['STATUS | carry-fwd | ok',
            'ALERT | carry-fwd | stopped: OF2 | read it']);
    });

    test('a line break or control character in a message cannot split or hide an archive line', async () => {
        const journal = fakeJournal([`STATUS | a\nforged line\r\nSTATUS | b\u0007c`, `STATUS | ${'x'.repeat(9000)}`]);
        const r = await run({journal});
        const lines = archiveLines(r);
        expect(lines).toHaveLength(2);
        expect(lines[0]).toContain('STATUS | a forged line STATUS | b?c');
        expect(lines[1].length).toBeLessThan(4096 + 40);
    });

    test('a byte-array MESSAGE is decoded, and an entry with no time is archived with a marker', async () => {
        const bytes = [...Buffer.from('STATUS | bytes')];
        const text = [JSON.stringify({__CURSOR: 's=a;i=1;t=10', MESSAGE: bytes}),
            JSON.stringify({__CURSOR: 's=a;i=2;t=20', MESSAGE: 'STATUS | no time', __REALTIME_TIMESTAMP: 'x'})]
            .join('\n') + '\n';
        const r = await run({exec: async (file) => (file === 'journalctl' ? text : showText())});
        expect(archiveLines(r)).toEqual(['time-unknown | STATUS | bytes', 'time-unknown | STATUS | no time']);
        expect(r.status.journal_cursor).toBe('s=a;i=2;t=20');
    });

    test('a journal with no cursor yet and nothing in it leaves no archive and a null cursor', async () => {
        const r = await run({journal: fakeJournal()});
        expect(r.archive).toBeNull();
        expect(r.status.journal_cursor).toBeNull();
    });

    test('the runs hold no real journalctl: only the injected executor sees the call', async () => {
        const seen = [];
        const r = await run({exec: async (file, args) => {
            seen.push(file);
            return file === 'journalctl' ? '' : showText();
        }});
        expect(seen.sort()).toEqual(['journalctl', 'systemctl']);
        expect(r.code).toBe(0);
    });
});

describe('#376 a crash between the append and the cursor: a duplicate, never a loss', () => {
    test('the cursor is written only after the archive is fsynced and closed', async () => {
        const events = [];
        const fds = new Map();
        const spy = Object.assign({}, fs, {
            openSync: (p, ...rest) => {
                const fd = fs.openSync(p, ...rest);
                fds.set(fd, path.basename(String(p)));
                return fd;
            },
            fsyncSync: (fd) => {
                events.push(`fsync:${fds.get(fd)}`);
                return fs.fsyncSync(fd);
            },
            renameSync: (from, to) => {
                events.push(`rename:${path.basename(to)}`);
                return fs.renameSync(from, to);
            }
        });
        await run({fsApi: spy, journal: fakeJournal([STATUS_LINE])});
        const archiveSync = events.indexOf('fsync:journal-archive.log');
        const statusRename = events.indexOf('rename:watch-status.json');
        expect(archiveSync).toBeGreaterThan(-1);
        expect(statusRename).toBeGreaterThan(archiveSync);
    });

    test('a run killed before the status file is renamed archives its lines again next time: at most twice, none lost',
        async () => {
            const journal = fakeJournal([STATUS_LINE, 'noise', ALERT_LINE]);
            const dir = tmpDir();
            const crash = Object.assign({}, fs, {renameSync: (from, to) => {
                if (path.basename(to) === 'watch-status.json') {
                    throw Object.assign(new Error('killed'), {code: 'EIO'});
                }
                return fs.renameSync(from, to);
            }});
            const a = await run({dir, journal, fsApi: crash});
            expect(a.code).toBe(1);
            expect(a.status).toBeNull();
            expect(archiveLines(a)).toHaveLength(2);
            journal.add('STATUS | carry-fwd | later');
            const b = await run({dir, journal, now: NOW + HOUR});
            const lines = archiveLines(b).map((l) => l.split(' | ').slice(1).join(' | '));
            for (const want of [STATUS_LINE, ALERT_LINE, 'STATUS | carry-fwd | later']) {
                expect(lines).toContain(want);
            }
            // duplicates are bounded by what the one lost run had written
            expect(lines).toHaveLength(2 + 3);
            expect(b.alerts).toEqual([]);
            const c = await run({dir, journal, now: NOW + 2 * HOUR});
            expect(c.archive).toBe(b.archive);
        });

    test('a line the archive could not take leaves the cursor where it was, so the next run writes it', async () => {
        const journal = fakeJournal([STATUS_LINE]);
        const dir = tmpDir();
        const a = await run({dir, journal});
        journal.add(ALERT_LINE);
        const names = new Map();
        const fail = Object.assign({}, fs, {
            openSync: (p, ...rest) => {
                const fd = fs.openSync(p, ...rest);
                names.set(fd, path.basename(String(p)));
                return fd;
            },
            fsyncSync: (fd) => {
                if (names.get(fd) === 'journal-archive.log') {
                    throw Object.assign(new Error('disk'), {code: 'EIO'});
                }
                return fs.fsyncSync(fd);
            }
        });
        const b = await run({dir, journal, fsApi: fail, now: NOW + HOUR});
        expect(b.code).toBe(1);
        expect(b.alerts).toHaveLength(1);
        expect(b.alerts[0]).toContain('journal-archive: the archive was not written (EIO)');
        expect(b.status.journal_cursor).toBe(journal.entries[0].cursor);
        const c = await run({dir, journal, now: NOW + 2 * HOUR});
        expect(c.status.journal_cursor).toBe(journal.entries[1].cursor);
        expect(c.archive).toContain(ALERT_LINE);
    });

    test('a last line cut short by a killed write is closed before the next line is appended', async () => {
        const dir = tmpDir();
        fs.mkdirSync(path.join(dir, 'status'));
        fs.writeFileSync(path.join(dir, 'status', 'journal-archive.log'), 'earlier line\ntorn li');
        const r = await run({dir, journal: fakeJournal([STATUS_LINE])});
        const lines = archiveLines(r);
        expect(lines.slice(0, 2)).toEqual(['earlier line', 'torn li']);
        expect(lines[2]).toContain(STATUS_LINE);
    });

    test('a short write is finished, not dropped', async () => {
        const short = Object.assign({}, fs, {writeSync: (fd, buf, off, len, ...rest) => (Buffer.isBuffer(buf) ?
            fs.writeSync(fd, buf, off, Math.min(len, 7)) : fs.writeSync(fd, buf, off, len, ...rest))});
        const r = await run({fsApi: short, journal: fakeJournal([STATUS_LINE])});
        expect(archiveLines(r)).toHaveLength(1);
        expect(archiveLines(r)[0]).toContain(STATUS_LINE);
    });

    test('an archive that is a symlink or a folder is refused, not followed', async () => {
        const dir = tmpDir();
        fs.mkdirSync(path.join(dir, 'status'));
        const target = path.join(dir, 'elsewhere.txt');
        fs.writeFileSync(target, 'keep');
        fs.symlinkSync(target, path.join(dir, 'status', 'journal-archive.log'));
        const r = await run({dir, journal: fakeJournal([STATUS_LINE])});
        expect(fs.readFileSync(target, 'utf8')).toBe('keep');
        expect(r.code).toBe(1);
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('journal-archive: the archive was not written');
        expect(r.status.journal_cursor).toBeNull();
        const dir2 = tmpDir();
        fs.mkdirSync(path.join(dir2, 'status', 'journal-archive.log'), {recursive: true});
        const r2 = await run({dir: dir2, journal: fakeJournal([STATUS_LINE])});
        expect(r2.code).toBe(1);
        expect(r2.alerts[0]).toContain('journal-archive: the archive was not written');
    });

    test('a file that is not a regular file once opened is refused', async () => {
        const odd = Object.assign({}, fs, {fstatSync: (fd) => Object.assign(fs.fstatSync(fd),
            {isFile: () => false})});
        const r = await run({fsApi: odd, journal: fakeJournal([STATUS_LINE])});
        expect(r.code).toBe(1);
        expect(r.alerts[0]).toContain('(NOTFILE)');
    });
});

describe('#376 the size cap', () => {
    test('at the cap the watcher raises one ALERT, appends nothing, never truncates and keeps the cursor', async () => {
        const journal = fakeJournal([STATUS_LINE]);
        const dir = tmpDir();
        const a = await run({dir, journal});
        const size = a.archive.length;
        journal.add(ALERT_LINE).add(STATUS_LINE);
        const b = await run({dir, journal, now: NOW + HOUR, maxArchiveBytes: size + 10});
        expect(b.alerts).toHaveLength(1);
        expect(b.alerts[0]).toMatch(/^ALERT \| carry-fwd-watch \| journal-archive: the archive reached its size cap/);
        expect(b.archive).toBe(a.archive);
        expect(b.status.journal_cursor).toBe(a.status.journal_cursor);
        expect(b.code).toBe(0);
        // the same day, no second ALERT
        const c = await run({dir, journal, now: NOW + 2 * HOUR, maxArchiveBytes: size + 10});
        expect(c.alerts).toEqual([]);
        expect(c.archive).toBe(a.archive);
        // a larger cap resumes from the kept cursor: the lines of the capped hours are written, none lost
        const d = await run({dir, journal, now: NOW + 3 * HOUR});
        expect(archiveLines(d)).toHaveLength(3);
        expect(d.archive.startsWith(a.archive)).toBe(true);
    });

    test('an exact fit is allowed, one byte over is not', async () => {
        const journal = fakeJournal([STATUS_LINE]);
        const a = await run({journal});
        const exact = a.archive.length;
        const fit = await run({journal, maxArchiveBytes: exact});
        expect(fit.alerts).toEqual([]);
        expect(fit.archive).toBe(a.archive);
        const over = await run({journal, maxArchiveBytes: exact - 1});
        expect(over.alerts).toHaveLength(1);
        expect(archiveLines(over)).toEqual([]);
        expect(over.status.journal_cursor).toBeNull();
    });

    test('the cap is generous by default', () => {
        expect(watch.MAX_ARCHIVE_BYTES).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    });
});

describe('#376 a cursor that journald has rotated away', () => {
    test('one ALERT, a GAP line, and the run restarts from --since the time in the cursor', async () => {
        const journal = fakeJournal();
        journal.add(STATUS_LINE, J0).add(ALERT_LINE, J0 + 1000);
        const dir = tmpDir();
        const a = await run({dir, journal});
        journal.add('x', J0 + 2000).add('STATUS | carry-fwd | after the rotation', J0 + 3000);
        journal.rotate(2);
        const b = await run({dir, journal, now: NOW + HOUR});
        expect(b.jcalls).toHaveLength(2);
        expect(b.jcalls[0][1]).toContain(`--cursor=${a.status.journal_cursor}`);
        expect(b.jcalls[1][1]).toContain('--since=2026-12-10 08:00:04 UTC');
        expect(b.alerts).toHaveLength(1);
        expect(b.alerts[0]).toContain('journal-archive: the journal cursor is gone');
        const lines = archiveLines(b);
        expect(lines).toHaveLength(4);
        expect(lines[2]).toBe(`GAP | ${new Date(NOW + HOUR).toISOString()} | journal cursor lost, restarted from ` +
            '2026-12-10 08:00:04 UTC');
        expect(lines[3]).toContain('after the rotation');
        expect(b.status.journal_cursor).toBe(journal.entries[1].cursor);
    });

    test('a rotation that leaves nothing resets the cursor, so the GAP is written once, not every hour', async () => {
        const journal = fakeJournal();
        journal.add(STATUS_LINE, J0);
        const dir = tmpDir();
        await run({dir, journal});
        journal.rotate(1);
        const b = await run({dir, journal, now: NOW + HOUR});
        expect(b.alerts).toHaveLength(1);
        expect(archiveLines(b).filter((l) => l.startsWith('GAP |'))).toHaveLength(1);
        expect(b.status.journal_cursor).toBeNull();
        const c = await run({dir, journal, now: NOW + 2 * HOUR});
        expect(c.alerts).toEqual([]);
        expect(archiveLines(c).filter((l) => l.startsWith('GAP |'))).toHaveLength(1);
        // when the unit writes again, the first run after that archives the line
        journal.add('STATUS | carry-fwd | back', NOW + 2 * HOUR + 1000);
        const d = await run({dir, journal, now: NOW + 3 * HOUR});
        expect(archiveLines(d)[archiveLines(d).length - 1]).toContain('STATUS | carry-fwd | back');
    });

    test('a cursor in the status file that is not a journald cursor is treated as lost, never passed to journalctl',
        async () => {
            const dir = tmpDir();
            fs.mkdirSync(path.join(dir, 'status'));
            fs.writeFileSync(path.join(dir, 'status', 'watch-status.json'),
                JSON.stringify({journal_cursor: '--vacuum-size=1; touch x'}));
            const journal = fakeJournal([STATUS_LINE]);
            const r = await run({dir, journal});
            expect(r.jcalls).toHaveLength(1);
            expect(r.jcalls[0][1].join(' ')).not.toContain('vacuum');
            expect(r.jcalls[0][1]).toContain('--since=2026-12-02 09:15:02 UTC');
            expect(r.alerts).toHaveLength(1);
            expect(r.alerts[0]).toContain('journal cursor is gone');
            expect(archiveLines(r)[0]).toMatch(/^GAP \|/);
            expect(r.status.journal_cursor).toBe(journal.entries[0].cursor);
        });

    test('a stored cursor that is not valid, with journalctl failing, still leaves a status file that passes the schema',
        async () => {
            const dir = tmpDir();
            fs.mkdirSync(path.join(dir, 'status'));
            fs.writeFileSync(path.join(dir, 'status', 'watch-status.json'), JSON.stringify({journal_cursor: 'junk'}));
            const journal = fakeJournal([STATUS_LINE]);
            journal.failWith = Object.assign(new Error('x'), {code: 1});
            const r = await run({dir, journal});
            expect(r.code).toBe(0);
            expect(r.status.journal_cursor).toBeNull();
        });

    test('a cursor with no time in it restarts from the lookback', async () => {
        const dir = tmpDir();
        fs.mkdirSync(path.join(dir, 'status'));
        fs.writeFileSync(path.join(dir, 'status', 'watch-status.json'),
            JSON.stringify({journal_cursor: 's=aa;i=1'}));
        const r = await run({dir, journal: fakeJournal([STATUS_LINE])});
        expect(r.jcalls[1][1]).toContain('--since=2026-12-02 09:15:02 UTC');
        expect(archiveLines(r)[0]).toMatch(/^GAP \|/);
    });

    test('a status file that is not JSON, or has no cursor, is a first run', async () => {
        for (const text of ['{broken', JSON.stringify({journal_cursor: 5}), JSON.stringify([1])]) {
            const dir = tmpDir();
            fs.mkdirSync(path.join(dir, 'status'));
            fs.writeFileSync(path.join(dir, 'status', 'watch-status.json'), text);
            const r = await run({dir, journal: fakeJournal([STATUS_LINE])});
            expect(r.jcalls).toHaveLength(1);
            expect(r.jcalls[0][1].join(' ')).toContain('--since=');
            expect(r.alerts).toEqual([]);
        }
    });
});

describe('#376 journalctl fails or answers badly', () => {
    test('a failing journalctl is one ALERT; the status file is still written, the cursor kept and the run is exit 0',
        async () => {
            const journal = fakeJournal([STATUS_LINE]);
            const dir = tmpDir();
            const a = await run({dir, journal});
            journal.failWith = Object.assign(new Error('Failed to seek to cursor'), {code: 1});
            const b = await run({dir, journal, now: NOW + HOUR});
            expect(b.code).toBe(0);
            expect(b.alerts).toHaveLength(1);
            expect(b.alerts[0]).toMatch(/^ALERT \| carry-fwd-watch \| journal-archive: journalctl failed \(1\) \| /);
            expect(b.status.journal_cursor).toBe(a.status.journal_cursor);
            expect(b.archive).toBe(a.archive);
            const c = await run({dir, journal, now: NOW + 2 * HOUR});
            expect(c.alerts).toEqual([]);
            // it recovers, nothing lost
            journal.failWith = null;
            journal.add(ALERT_LINE);
            const d = await run({dir, journal, now: NOW + 3 * HOUR});
            expect(d.archive).toContain(ALERT_LINE);
            expect(d.alerts).toEqual([]);
        });

    test('a journalctl that cannot run (no file) is the same ALERT with its code', async () => {
        const journal = fakeJournal([STATUS_LINE]);
        journal.failWith = Object.assign(new Error('spawn journalctl ENOENT'), {code: 'ENOENT'});
        const r = await run({journal});
        expect(r.alerts[0]).toContain('journalctl failed (ENOENT)');
        expect(r.status.journal_cursor).toBeNull();
        expect(r.status.unit_active).toBe(true);
    });

    test('a failure of the second query, after a lost cursor, is also one ALERT with the cursor kept', async () => {
        const journal = fakeJournal([STATUS_LINE]);
        const dir = tmpDir();
        const a = await run({dir, journal});
        journal.rotate(1);
        let n = 0;
        const flaky = {answer: (args) => {
            n += 1;
            if (n === 2) {
                throw Object.assign(new Error('boom'), {code: 'ETIMEDOUT'});
            }
            return journal.answer(args);
        }};
        const b = await run({dir, journal: flaky, now: NOW + HOUR});
        expect(b.alerts).toHaveLength(1);
        expect(b.alerts[0]).toContain('journalctl failed (ETIMEDOUT)');
        expect(b.status.journal_cursor).toBe(a.status.journal_cursor);
    });

    test('a line that is not a journal entry is skipped with one ALERT; the others are archived', async () => {
        const good = JSON.stringify({__CURSOR: 's=a;i=1;t=10', MESSAGE: STATUS_LINE,
            __REALTIME_TIMESTAMP: '1796000000000000'});
        const text = ['garbage', '[1]', JSON.stringify({__CURSOR: 'bad cursor', MESSAGE: 'STATUS | x'}),
            JSON.stringify({__CURSOR: 's=a;i=3;t=30', MESSAGE: 5}), good].join('\n');
        const r = await run({exec: async (file) => (file === 'journalctl' ? text : showText())});
        expect(archiveLines(r)).toHaveLength(1);
        expect(r.alerts).toHaveLength(1);
        expect(r.alerts[0]).toContain('4 journal line(s) could not be read');
        expect(r.status.journal_cursor).toBe('s=a;i=1;t=10');
    });

    test('an executor that throws for every call still lets the run finish with its own ALERT', async () => {
        const r = await run({exec: async () => {
            throw new Error('nothing runs');
        }});
        expect(r.code).toBe(0);
        expect(r.alerts.some((l) => l.includes('journalctl failed'))).toBe(true);
        expect(r.status).not.toBeNull();
    });
});

describe('#376 the status file and standing down', () => {
    test('the schema allows journal_cursor, as a journald cursor or null, and nothing else new', async () => {
        const good = (await run({journal: fakeJournal([STATUS_LINE])})).status;
        expect(() => watch.assertStatusSchema(good)).not.toThrow();
        expect(() => watch.assertStatusSchema(Object.assign({}, good, {journal_cursor: null}))).not.toThrow();
        for (const bad of ['', 'x', '--all', 's=zz', 5, {}, 's=aa;'.repeat(9) + 'x=1']) {
            expect(() => watch.assertStatusSchema(Object.assign({}, good, {journal_cursor: bad})))
                .toThrow(/journal_cursor/);
        }
        const copy = Object.assign({}, good);
        delete copy.journal_cursor;
        expect(() => watch.assertStatusSchema(copy)).toThrow(/journal_cursor/);
        expect(() => watch.assertStatusSchema(Object.assign({}, good, {journal_archive: 1}))).toThrow(/unexpected/);
    });

    test('the cursor is the only journal text in the status file', async () => {
        const r = await run({journal: fakeJournal(['STATUS | secret-looking text'])});
        expect(JSON.stringify(r.status)).not.toContain('secret-looking');
    });

    test('after a stop with a flat position the watcher keeps archiving and raises no ALERT', async () => {
        const down = showText({ActiveState: 'inactive', SubState: 'dead'});
        const flat = [point0, snap(BEAT, 0), decision(BEAT, TODAY_POINT), stopped(BEAT + 5000, 'RL1', 0)];
        const journal = fakeJournal(['STATUS | carry-fwd | stopped RL1']);
        const dir = tmpDir();
        const a = await run({dir, show: down, ledger: flat, journal});
        expect(a.status.stood_down).toBe(true);
        expect(archiveLines(a)).toHaveLength(1);
        journal.failWith = Object.assign(new Error('x'), {code: 1});
        const b = await run({dir, show: down, ledger: flat, journal, now: NOW + HOUR});
        expect(b.alerts).toEqual([]);
        expect(b.status.journal_cursor).toBe(a.status.journal_cursor);
    });

    test('the journal ALERT is deduplicated with the other alerts of the day, and returns the next day', async () => {
        const journal = fakeJournal([STATUS_LINE]);
        journal.failWith = Object.assign(new Error('x'), {code: 1});
        const dir = tmpDir();
        const a = await run({dir, journal});
        const keys = JSON.parse(fs.readFileSync(`${a.statusPath}.alerts.json`, 'utf8')).keys;
        expect(keys).toEqual(['journal-failed:1']);
        const b = await run({dir, journal, now: NOW + HOUR});
        const c = await run({dir, journal, now: NOW + DAY});
        const mine = (r) => r.alerts.filter((l) => l.includes('journal-archive')).length;
        expect([mine(a), mine(b), mine(c)]).toEqual([1, 0, 1]);
    });

    test('the other checks still work beside the archive', async () => {
        const r = await run({ledger: MISSED, journal: fakeJournal([STATUS_LINE])});
        expect(r.status.failing_checks).toContain('no-status-today');
        expect(r.alerts).toHaveLength(1);
        expect(archiveLines(r)).toHaveLength(1);
    });
});

describe('#376 the default executor takes limits for journalctl', () => {
    test('options raise the timeout and the buffer; without them the systemctl limits stay', async () => {
        const execFile = jest.fn((file, args, opts, cb) => cb(null, ''));
        const exec = watch.createExec(execFile);
        await exec('systemctl', ['--user', 'show', UNIT]);
        await exec('journalctl', ['--user'], {timeout: 30000, maxBuffer: 1 << 24});
        expect(execFile.mock.calls[0][2]).toEqual({timeout: 15000, maxBuffer: 1 << 16});
        expect(execFile.mock.calls[1][2]).toEqual({timeout: 30000, maxBuffer: 1 << 24});
    });

    test('the watcher source asks journalctl for the user journal of one unit and nothing wider', () => {
        const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'forward', 'carry-watch.js'), 'utf8');
        expect(source).toContain("'--user', '-u', units[0], '-u', units[1]");
        expect(source).not.toMatch(/--follow|--vacuum|--rotate|--flush|--setup-keys|--system|--merge/);
    });
});

describe('#383 item 7 (O11 in #379): the watcher archives its own ALERT lines too, with one cursor', () => {
    const OWN_ALERT = 'ALERT | carry-fwd-watch | unit-inactive: unit carry-fwd-paper.service is not active ' +
        '(stopped-by-operator) | read the unit journal first';

    test('the watcher\'s own ALERT lines are archived; other units and other labels are not', async () => {
        const journal = fakeJournal();
        journal.add(STATUS_LINE).add(OWN_ALERT, undefined, SELF)
            .add('ALERT | carry-fwd | x | y', undefined, 'other.service')
            .add('ALERT | carry-fwdx | x | y').add('ALERT | carry-fwd-watchx | x | y', undefined, SELF)
            .add('Finished carry-fwd-watch.service', undefined, SELF);
        const r = await run({journal});
        expect(archiveLines(r).map((l) => l.split(' | ').slice(1).join(' | '))).toEqual([STATUS_LINE, OWN_ALERT]);
    });

    test('one journalctl call with both units: one cursor, the newest entry of either unit', async () => {
        const journal = fakeJournal();
        journal.add(STATUS_LINE).add(OWN_ALERT, undefined, SELF);
        const r = await run({journal});
        expect(r.jcalls).toHaveLength(1);
        expect(r.jcalls[0][1].filter((a, i, all) => all[i - 1] === '-u')).toEqual([UNIT, SELF]);
        expect(r.status.journal_cursor).toBe(journal.entries[1].cursor);
    });

    test('a resume from that cursor keeps working: only what is new, from both units, is appended', async () => {
        const journal = fakeJournal();
        journal.add(STATUS_LINE).add(OWN_ALERT, undefined, SELF);
        const dir = tmpDir();
        const a = await run({dir, journal});
        journal.add(ALERT_LINE).add(OWN_ALERT, undefined, SELF);
        const b = await run({dir, journal, now: NOW + HOUR});
        expect(b.jcalls[0][1]).toEqual(['--user', '-u', UNIT, '-u', SELF, '--output=json', '--output-fields=MESSAGE',
            '--all', '--no-pager', `--cursor=${journal.entries[1].cursor}`]);
        expect(b.archive.startsWith(a.archive)).toBe(true);
        expect(archiveLines(b).slice(2).map((l) => l.split(' | ').slice(1).join(' | '))).toEqual([ALERT_LINE,
            OWN_ALERT]);
        expect(b.status.journal_cursor).toBe(journal.entries[3].cursor);
        expect(b.alerts).toEqual([]);
    });
});
