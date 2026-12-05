'use strict';

// The public systemd unit templates for the carry paper test (issue #340). The files are parsed, never installed.

const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'scripts', 'forward', 'systemd');
const read = (name) => fs.readFileSync(path.join(DIR, name), 'utf8');

/** Parses a unit file: {Section: [[key, value], ...]}. Comments and blank lines are dropped. */
function parseUnit(text) {
    const out = {};
    let section = null;
    for (const raw of text.split('\n')) {
        const line = raw.trim();
        if (line === '' || line.startsWith('#') || line.startsWith(';')) {
            continue;
        }
        const head = /^\[([A-Za-z]+)\]$/.exec(line);
        if (head) {
            section = head[1];
            out[section] = out[section] || [];
            continue;
        }
        const eq = line.indexOf('=');
        if (section === null || eq < 1) {
            throw new Error(`not a unit line: ${raw}`);
        }
        out[section].push([line.slice(0, eq), line.slice(eq + 1)]);
    }
    return out;
}
const values = (unit, section, key) => (unit[section] || []).filter((kv) => kv[0] === key).map((kv) => kv[1]);
const one = (unit, section, key) => {
    const v = values(unit, section, key);
    expect(v).toHaveLength(1);
    return v[0];
};

/** The ExecStartPre= lines, in order. */
const pres = (unit) => values(unit, 'Service', 'ExecStartPre');
const SH = "/usr/bin/env sh -c '";
/** The body of an `/usr/bin/env sh -c '...'` line as the shell gets it: systemd turns $$ into $. */
const shellBody = (line, checkout) => line.slice(SH.length, -1).replace(/\$\$/g, '$').replace(/<CHECKOUT>/g, checkout);

const FILES = ['carry-fwd-paper.service', 'carry-fwd-watch.service', 'carry-fwd-watch.timer',
    'carry-fwd-watch.service.d/10-paths.conf.example', 'README.md'];

describe('carry-fwd-paper.service', () => {
    const unit = parseUnit(read('carry-fwd-paper.service'));

    test('restarts on failure after 60 s, at most 5 starts an hour', () => {
        expect(one(unit, 'Service', 'Restart')).toBe('on-failure');
        expect(one(unit, 'Service', 'RestartSec')).toBe('60');
        expect(one(unit, 'Unit', 'StartLimitIntervalSec')).toBe('3600');
        expect(one(unit, 'Unit', 'StartLimitBurst')).toBe('5');
    });

    test('is sandboxed and writes only to the state folder', () => {
        expect(one(unit, 'Service', 'NoNewPrivileges')).toBe('yes');
        expect(one(unit, 'Service', 'ProtectSystem')).toBe('strict');
        expect(one(unit, 'Service', 'PrivateTmp')).toBe('yes');
        expect(one(unit, 'Service', 'ReadWritePaths')).toBe('<STATE_DIR>');
    });

    test('has the section 9 item 7 sandbox: home hidden, checkout read-only, state folder bound', () => {
        expect(one(unit, 'Service', 'ProtectHome')).toBe('tmpfs');
        expect(one(unit, 'Service', 'BindReadOnlyPaths')).toBe('<CHECKOUT>');
        expect(one(unit, 'Service', 'BindPaths')).toBe('<STATE_DIR>');
        expect(one(unit, 'Service', 'RestrictAddressFamilies')).toBe('AF_INET AF_INET6');
    });

    test('#352: no CapabilityBoundingSet= (a user manager fails the start with 218/CAPABILITIES), and why', () => {
        for (const name of ['carry-fwd-paper.service', 'carry-fwd-watch.service']) {
            const parsed = parseUnit(read(name));
            expect(values(parsed, 'Service', 'CapabilityBoundingSet')).toEqual([]);
            expect(read(name)).toMatch(/CapabilityBoundingSet[\s\S]*218/);
            expect(one(parsed, 'Service', 'NoNewPrivileges')).toBe('yes');
        }
    });

    test('#352: the system-call filter and the architecture are set', () => {
        for (const name of ['carry-fwd-paper.service', 'carry-fwd-watch.service']) {
            const parsed = parseUnit(read(name));
            expect(one(parsed, 'Service', 'SystemCallFilter')).toBe('@system-service');
            expect(one(parsed, 'Service', 'SystemCallArchitectures')).toBe('native');
        }
    });

    test('#352: node is started by an absolute path that the private copy fills in', () => {
        expect(one(unit, 'Service', 'ExecStart')).toBe('<NODE_PATH> scripts/forward/carry-paper.js');
        expect(read('carry-fwd-paper.service')).toMatch(/<NODE_PATH>\s+the absolute path of node/);
        expect(read('carry-fwd-watch.service')).toMatch(/<NODE_PATH>/);
    });

    test('#352: the variables the reader refuses are unset in the unit, the same list as the reader', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'forward', 'publicreader.js'), 'utf8');
        const list = /const FORBIDDEN_ENV = Object\.freeze\(\[([^\]]+)\]\)/.exec(src)[1];
        const forbidden = [...list.matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1]);
        expect(forbidden.length).toBeGreaterThan(10);
        const unset = values(unit, 'Service', 'UnsetEnvironment').join(' ').split(/\s+/).sort();
        expect(unset).toEqual([...forbidden].sort());
        // none of the four variables of section 5.1 is unset
        for (const name of values(unit, 'Service', 'Environment').map((v) => v.split('=')[0])) {
            expect(unset).not.toContain(name);
        }
    });

    test('runs the runner from the checkout', () => {
        expect(one(unit, 'Service', 'WorkingDirectory')).toBe('<CHECKOUT>');
    });

    test('#352: the template says After=network-online.target does nothing in a user manager', () => {
        expect(read('carry-fwd-paper.service')).toMatch(/network-online\.target[^\n]*\n?[^\n]*user manager/);
    });

    test('ruling 4: ExecStartPre fails the start unless git status --porcelain of the checkout is empty', () => {
        expect(pres(unit)).toHaveLength(2);
        const pre = pres(unit)[1];
        expect(pre.startsWith("/usr/bin/env sh -c '")).toBe(true);
        expect(pre.endsWith("'")).toBe(true);
        expect(pre).toContain('out=$$(git --no-optional-locks -C <CHECKOUT> status --porcelain) || {');
        expect(pre).toContain('test -z "$$out" || {');
        // systemd turns $$ into $; a lone $ would be expanded by systemd itself
        expect(pre.replace(/\$\$/g, '')).not.toContain('$');
        expect(pre.match(/ALERT \| carry-fwd \| OF4 clean checkout: /g)).toHaveLength(2);
    });

    test('ruling 4: the ExecStartPre shell passes a clean checkout, fails a dirty one or a non-repository', () => {
        const {execFileSync, spawnSync} = require('child_process');
        const os = require('os');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-units-'));
        try {
            const repo = path.join(tmp, 'checkout');
            fs.mkdirSync(repo);
            const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t',
                ...args], {stdio: 'pipe'});
            git('init', '-q');
            fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
            fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
            git('add', '.');
            git('commit', '-q', '-m', 'x');
            const pre = pres(unit)[1];
            const script = (dir) => shellBody(pre, dir);
            const runIn = (dir) => spawnSync('/bin/sh', ['-c', script(dir)], {encoding: 'utf8',
                env: {PATH: process.env.PATH, HOME: tmp}});
            expect(runIn(repo).status).toBe(0);
            fs.mkdirSync(path.join(repo, 'node_modules'));
            fs.writeFileSync(path.join(repo, 'node_modules', 'x.js'), '');
            expect(runIn(repo).status).toBe(0);
            fs.writeFileSync(path.join(repo, 'untracked.txt'), '');
            let r = runIn(repo);
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/OF4 clean checkout: the checkout has a modified or untracked file/);
            fs.rmSync(path.join(repo, 'untracked.txt'));
            fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
            expect(runIn(repo).status).toBe(1);
            r = runIn(path.join(tmp, 'not-a-repo'));
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/OF4 clean checkout: git status failed/);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    test('#352: the first ExecStartPre refuses a worktree and a core.fsmonitor, before git status can run it', () => {
        const {execFileSync, spawnSync} = require('child_process');
        const os = require('os');
        const first = pres(unit)[0];
        expect(first.startsWith(SH)).toBe(true);
        expect(first).not.toMatch(/%/);
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-units-pre-'));
        try {
            const repo = path.join(tmp, 'checkout');
            fs.mkdirSync(repo);
            const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t',
                ...args], {stdio: 'pipe'});
            git(repo, 'init', '-q');
            fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
            git(repo, 'add', '.');
            git(repo, 'commit', '-q', '-m', 'x');
            const env = {PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1'};
            const runIn = (dir) => spawnSync('/bin/sh', ['-c', shellBody(first, dir)], {encoding: 'utf8', env});
            expect(runIn(repo).status).toBe(0);
            // a worktree has a .git file, which the runner's read of the commit cannot follow in the sandbox
            const wt = path.join(tmp, 'worktree');
            git(repo, 'worktree', 'add', '-q', '-b', 'w', wt);
            let r = runIn(wt);
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/ALERT \| carry-fwd \| start condition: the checkout is not a plain clone/);
            // core.fsmonitor runs a program on every git status
            git(repo, 'config', 'core.fsmonitor', 'true');
            r = runIn(repo);
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/ALERT \| carry-fwd \| start condition: the checkout sets core.fsmonitor/);
            git(repo, 'config', 'core.fsmonitor', 'false');
            expect(runIn(repo).status).toBe(1);
            // a broken git configuration (neither "set" nor "not set") also refuses
            git(repo, 'config', '--unset', 'core.fsmonitor');
            fs.writeFileSync(path.join(repo, '.git', 'config'), '[core\n');
            r = runIn(repo);
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/start condition: git config failed/);
            fs.writeFileSync(path.join(repo, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n');
            expect(runIn(repo).status).toBe(0);
            expect(runIn(path.join(tmp, 'not-a-repo')).status).toBe(1);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });

    test('sets only the four variables section 5.1 allows', () => {
        const names = values(unit, 'Service', 'Environment').map((v) => v.split('=')[0]).sort();
        expect(names).toEqual(['CARRY_FWD_CONFIG_SHA256', 'CARRY_FWD_EXPECTED_COMMIT', 'CARRY_FWD_POINT0',
            'TRADING_KILL_SWITCH_FILE']);
    });

    test('the template and the README say the kill-switch path lies inside the state folder', () => {
        expect(read('carry-fwd-paper.service')).toMatch(/<KILL_SWITCH_FILE>[\s\S]*MUST lie inside <STATE_DIR>/);
        expect(read('README.md')).toMatch(/kill-switch path[^.]*inside the state folder/i);
    });

    test('is installable as a user unit', () => {
        expect(one(unit, 'Install', 'WantedBy')).toBe('default.target');
    });

    test('does not pass --scratch-state: that flag belongs to the rehearsal copy', () => {
        expect(one(unit, 'Service', 'ExecStart')).not.toContain('--scratch-state');
    });
});

describe('carry-fwd-watch.service and its timer', () => {
    const service = parseUnit(read('carry-fwd-watch.service'));
    const timer = parseUnit(read('carry-fwd-watch.timer'));
    const dropin = parseUnit(read('carry-fwd-watch.service.d/10-paths.conf.example'));

    test('the service is a one-shot run of the watcher, sandboxed, writing only to its status folder', () => {
        expect(one(service, 'Service', 'Type')).toBe('oneshot');
        expect(one(service, 'Service', 'WorkingDirectory')).toBe('<CHECKOUT>');
        expect(one(service, 'Service', 'ExecStart')).toBe('<NODE_PATH> scripts/forward/carry-watch.js');
        expect(one(service, 'Service', 'NoNewPrivileges')).toBe('yes');
        expect(one(service, 'Service', 'ProtectSystem')).toBe('strict');
        expect(one(service, 'Service', 'PrivateTmp')).toBe('yes');
        expect(one(service, 'Service', 'ReadWritePaths')).toBe('<WATCH_STATE_DIR>');
    });

    test('the watcher has the runner sandbox, with the ledger folder read-only and no network family', () => {
        expect(one(service, 'Service', 'ProtectHome')).toBe('tmpfs');
        expect(one(service, 'Service', 'ReadOnlyPaths')).toBe('<STATE_DIR>');
        expect(values(service, 'Service', 'BindReadOnlyPaths').sort()).toEqual(['%t/systemd', '<CHECKOUT>',
            '<STATE_DIR>']);
        expect(one(service, 'Service', 'BindPaths')).toBe('<WATCH_STATE_DIR>');
        expect(one(service, 'Service', 'RestrictAddressFamilies')).toBe('AF_UNIX');
        expect(values(service, 'Service', 'LoadCredential')).toEqual([]);
    });

    test('a hung watcher run is killed, so the timer can fire again', () => {
        expect(one(service, 'Service', 'TimeoutStartSec')).toBe('120');
    });

    test('the service itself sets no watcher variable: the drop-in does', () => {
        expect(values(service, 'Service', 'Environment')).toEqual([]);
    });

    test('the timer fires at 08:15 UTC and hourly after, and catches up after downtime', () => {
        expect(one(timer, 'Timer', 'OnCalendar')).toBe('*-*-* *:15:00 UTC');
        expect(one(timer, 'Timer', 'Persistent')).toBe('true');
        expect(one(timer, 'Timer', 'Unit')).toBe('carry-fwd-watch.service');
        expect(one(timer, 'Install', 'WantedBy')).toBe('timers.target');
    });

    test('the drop-in example and the unit say the status folder is separate from the checkout and the state folder', () => {
        expect(read('carry-fwd-watch.service.d/10-paths.conf.example')).toMatch(/outside the checkout[\s\S]*OF4/);
        expect(read('carry-fwd-watch.service')).toMatch(/outside the checkout[\s\S]*outside <STATE_DIR>/);
        expect(read('README.md')).toMatch(/must be its own folder, outside the checkout/);
    });

    test('the drop-in example sets the four watcher variables and nothing else', () => {
        const env = values(dropin, 'Service', 'Environment');
        expect(env.map((v) => v.split('=')[0]).sort()).toEqual(['CARRY_FWD_WATCH_LEDGER', 'CARRY_FWD_WATCH_SELF_UNIT',
            'CARRY_FWD_WATCH_STATUS', 'CARRY_FWD_WATCH_UNIT']);
        expect(env).toContain('CARRY_FWD_WATCH_UNIT=carry-fwd-paper.service');
        // #383 item 7: systemd names the watcher's own unit, so its own ALERT lines are archived too
        expect(env).toContain('CARRY_FWD_WATCH_SELF_UNIT=%n');
        expect(Object.keys(dropin)).toEqual(['Service']);
        expect(dropin.Service).toHaveLength(4);
    });
});

describe('every template', () => {
    test.each(FILES)('%s exists', (name) => {
        expect(fs.existsSync(path.join(DIR, name))).toBe(true);
    });

    test.each(FILES)('%s: no EnvironmentFile, and no key, host name or channel', (name) => {
        const text = read(name);
        expect(text).not.toMatch(/^\s*EnvironmentFile\s*=/im);
        expect(text).not.toMatch(/API_KEY|API_SECRET|SECRET|PASSWORD|TOKEN|1password|discord|webhook/i);
        expect(text).not.toMatch(/localhost|\.ts\.net|\b10\.\d+\.\d+\.\d+|192\.168\.|100\.\d+\.\d+\.\d+/);
    });

    test.each(FILES)('%s: every absolute path is a placeholder path or /usr/bin/env', (name) => {
        // The README names the two folders journald itself uses, the same on every host (#381): no host path
        const journal = name === 'README.md' ? JOURNAL_FOLDERS : [];
        let text = read(name).split('\n').filter((l) => !/^\s*[#;]/.test(l)).join('\n');
        const paths = [...text.matchAll(/(?:^|[\s=`("'])(\/[A-Za-z0-9_.<>\-/*~]+)/gm)].map((m) => m[1]);
        for (const p of paths) {
            expect(['/usr/bin/env', ...journal]).toContain(p);
        }
        for (const folder of journal) {
            text = text.split(folder).join('');
        }
        expect(text).not.toMatch(/\/home\/|\/Users\/|\/opt\/|\/srv\/|\/var\/|\/etc\/|\/root\/|\/mnt\/|\/tmp\/|~\//);
    });

    test('lines of the README are at most 120 characters', () => {
        for (const line of read('README.md').split('\n')) {
            expect(line.length).toBeLessThanOrEqual(120);
        }
    });

    test('no template is a live unit: the drop-in carries the .example suffix', () => {
        expect(fs.readdirSync(path.join(DIR, 'carry-fwd-watch.service.d'))).toEqual(['10-paths.conf.example']);
    });
});

describe('README', () => {
    const text = read('README.md');

    test('covers install with npm ci', () => {
        expect(text).toMatch(/npm ci/);
    });

    test('fixes the run order of the rehearsal unit, the watcher and the real unit', () => {
        const order = ['rehearsal unit', 'watcher', 'remove', 'drop-in', 'disable', 'freeze', 'real unit', 'enable'];
        const steps = (text.match(/^\d+\. .+$/gm) || []).join('\n').toLowerCase();
        let at = -1;
        for (const word of order) {
            const i = steps.indexOf(word, at + 1);
            expect({word, found: i > at}).toEqual({word, found: true});
            at = i;
        }
    });

    test('explains each inactive_reason and each failing check of the status file', () => {
        for (const word of ['stopped-by-runner', 'failed', 'start-limit-hit', 'stopped-by-operator', 'not-loaded',
            'unknown', 'unit-inactive', 'no-status-today', 'snapshot-stale', 'stood_down',
            'start-condition-failed', 'stopped-position-open', 'missed_points', 'last_missed_point',
            'carry-fwd-watch-status/1']) {
            expect(text).toContain(word);
        }
    });

    test('has the commands the operator needs: linger, enable, daemon-reload, timer start and stop', () => {
        for (const cmd of ['loginctl enable-linger', 'systemctl --user enable --now carry-fwd-paper.service', 'systemctl --user cat carry-fwd-watch.service',
            'node scripts/forward/carry-paper.js --preflight', 'loginctl show-user',
            'systemctl --user daemon-reload', 'systemctl --user enable --now carry-fwd-watch.timer',
            'systemctl --user disable --now carry-fwd-watch.timer', 'reset-failed', 'journalctl --user',
            '20-rehearsal-bind.conf']) {
            expect(text).toContain(cmd);
        }
    });

    test('tells the daily reader to treat a missing or old status file as a dead watcher', () => {
        expect(text).toMatch(/checked_at[^.]*more than 2 hours/);
        expect(text).toMatch(/not enabled until\s+step 10/);
    });

    test('says never to empty the real state folder once the real unit has started', () => {
        expect(text).toMatch(/never empty or edit the state folder/);
        expect(text).toMatch(/section 3\.3/);
    });

    test('documents the journal archive: where it lives, how to read it, and what a duplicate or a gap means (#376)', () => {
        const flat = text.replace(/\s*\n\s*/g, ' ');
        for (const word of ['journal-archive.log', 'journal_cursor', 'GAP |', '--cursor', '--since', '16 MiB',
            'never truncates', 'a line may appear twice, never zero times', 'mode 0600', 'ALERT | carry-fwd']) {
            expect(flat).toContain(word);
        }
        expect(text).toMatch(/cat <WATCH_STATE_DIR>\/journal-archive\.log/);
        expect(text).toMatch(/journal_cursor[^.]*not `null`/);
    });

    test('the watcher unit says what journalctl needs, and the sandbox adds no path or network family for it (#376)', () => {
        const unit = read('carry-fwd-watch.service');
        expect(unit).toMatch(/journalctl --user -u <runner unit>/);
        expect(unit).toMatch(/issue #376/);
        expect(unit).not.toMatch(/AF_INET/);
    });

    test('names the source of the STATUS check', () => {
        expect(text).toMatch(/decision/);
        expect(text).toMatch(/ledger/);
    });
});

/** The journal folders of journald: persistent, and volatile. */
const JOURNAL_FOLDERS = ['/var/log/journal', '/run/log/journal'];

describe('#381 README: the static boot-readiness check, the timer order and the review clarifications', () => {
    const text = read('README.md').replace(/\s+/g, ' ');
    const order = text.slice(text.indexOf('## Run order'), text.indexOf('## Recovery after start-limit-hit'));
    const steps = (read('README.md').match(/^\d+\. .+$/gm) || []).join('\n');

    test('no step reboots the host; the static check of section 6 stands in its place', () => {
        expect(order).toMatch(/never rebooted/);
        expect(text).not.toMatch(/reboot the host|after the reboot|the reboot of step/i);
        expect(steps).not.toMatch(/reboot/i);
        for (const check of ['loginctl show-user <user> -p Linger', 'Linger=yes', 'WantedBy=default.target',
            'WantedBy=timers.target', "grep -nE '^(Condition|Assert)'", 'systemd-analyze --user verify',
            'test -d /var/log/journal', 'static boot-readiness check']) {
            expect(order).toContain(check);
        }
    });

    test('the timer order is stated once: enabled in step 4, disabled in step 6, enabled in step 10 after the real '
        + 'unit starts', () => {
        expect(order).toMatch(/The watcher timer, stated once/);
        expect(order).toMatch(/Step 4 enables it, only for the watcher check on the rehearsal unit/);
        expect(order).toMatch(/Step 6 disables it again/);
        expect(order).toMatch(/Step 10 enables it for the last time, and only after the real unit has started/);
        expect(order).not.toMatch(/Do not enable the timer\./);
        const step10 = order.slice(order.indexOf('10. '));
        expect(step10.indexOf('enable --now carry-fwd-paper.service'))
            .toBeLessThan(step10.indexOf('enable --now carry-fwd-watch.timer'));
    });

    test('names the journal folder to bind, keeps the probe line out of the real unit, and notes the 90 s stop '
        + 'timeout', () => {
        expect(text).toContain('BindReadOnlyPaths=/var/log/journal');
        expect(text).toContain('BindReadOnlyPaths=/run/log/journal');
        expect(text).toMatch(/probe line must never reach the real unit/);
        expect(text).toMatch(/default stop timeout of 90 s/);
        expect(text).toMatch(/does not wait for a pending stop bar/);
        // the unit sets no stop timeout of its own, so the default holds
        expect(read('carry-fwd-paper.service')).not.toMatch(/TimeoutStopSec/);
    });
});

describe('#352 README and unit comments', () => {
    const text = read('README.md').replace(/\s+/g, ' ');

    test('recovery after start-limit-hit: reset-failed, then start, and what the watcher reports', () => {
        expect(text).toMatch(/systemctl --user reset-failed carry-fwd-paper\.service/);
        const at = text.indexOf('Recovery after start-limit-hit');
        expect(at).toBeGreaterThan(-1);
        const part = text.slice(at, at + 2500);
        expect(part).toMatch(/reset-failed carry-fwd-paper\.service[\s\S]*systemctl --user start carry-fwd-paper\.service/);
        expect(part).toMatch(/inactive_reason[^.]*start-limit-hit/);
        expect(part).toMatch(/never[^.]*stopped record|stopped record[^.]*never/i);
    });

    test('a second attempt moves the checkout to the new frozen commit before the unit starts, and resets the unit', () => {
        const at = text.indexOf('A second attempt');
        const part = text.slice(at, at + 3500);
        expect(part).toMatch(/npm ci --ignore-scripts[\s\S]*rev-parse HEAD[\s\S]*status --porcelain/);
        expect(part).toMatch(/reset-failed carry-fwd-paper\.service[\s\S]*enable --now carry-fwd-watch\.timer/);
    });

    test('a recovery or rollback also needs a journal with no OF2 or OF3 stop, which write no ledger record', () => {
        const rec = text.slice(text.indexOf('Recovery after start-limit-hit'), text.indexOf('## Rollback'));
        expect(rec).toMatch(/no stop of the runner[\s\S]*OF2 or OF3[\s\S]*new attempt/);
        expect(text).toMatch(/no `stopped` record and the journal shows no OF2 or OF3 stop/);
    });

    test('the rollback covers the watcher unit and its drop-in too', () => {
        expect(text).toMatch(/Rollback[\s\S]*carry-fwd-watch\.service\.d\/10-paths\.conf[\s\S]*\.prev/);
    });

    test('a recovery that ends in an OF1 stop is called expected, and the stopped record is named', () => {
        expect(text).toMatch(/stops itself at its next start with cause `OF1`/);
        expect(text).toMatch(/"kind":"stopped"/);
    });

    test('one-line rollback of a unit', () => {
        expect(text).toMatch(/Rollback[\s\S]*carry-fwd-paper\.service\.prev[\s\S]*daemon-reload[\s\S]*restart/);
    });

    test('the dedicated checkout is a plain clone, never a worktree, and sets no core.fsmonitor', () => {
        expect(text).toMatch(/plain clone/);
        expect(text).toMatch(/not a git worktree|never a (git )?worktree/);
        expect(text).toMatch(/core\.fsmonitor/);
        expect(read('carry-fwd-paper.service')).toMatch(/plain clone/);
    });

    test('the user journal must be persistent, and journalctl --user may need a group', () => {
        expect(text).toMatch(/persistent/);
        expect(text).toMatch(/Storage=persistent/);
        expect(text).toMatch(/systemd-journal/);
    });

    test('a second attempt re-points the drop-in, the ledger folder, the kill-switch path and the timer', () => {
        const at = text.indexOf('A second attempt');
        expect(at).toBeGreaterThan(-1);
        const part = text.slice(at, at + 2500);
        for (const word of ['10-paths.conf', 'CARRY_FWD_WATCH_LEDGER', 'BindPaths=', 'TRADING_KILL_SWITCH_FILE',
            'carry-fwd-watch.timer', 'new freeze PR', 'untouched']) {
            expect(part).toContain(word);
        }
    });

    test('After=network-online.target is documented as inert in a user manager, with the consequence', () => {
        expect(text).toMatch(/network-online\.target[^.]*user manager/);
        expect(text).toMatch(/start limit/);
    });

    test('DNS under RestrictAddressFamilies is documented, with what to add if it fails', () => {
        expect(text).toMatch(/AF_INET AF_INET6[^.]*DNS|DNS[^.]*AF_INET AF_INET6/);
        expect(text).toMatch(/AF_UNIX/);
    });

    test('the drop-in comment and the README say the same about the state folder before point 0', () => {
        const phrase = 'holds nothing until the runner writes the POINT0 line of its ledger';
        expect(text).toContain(phrase);
        expect(read('carry-fwd-watch.service.d/10-paths.conf.example').replace(/\s*\n#\s*/g, ' ')).toContain(phrase);
    });

    test('says the watcher never advises a restart after a stop', () => {
        expect(text).toMatch(/never advises (starting|a restart)/);
    });

    test('names the capability line and the missed-point fields', () => {
        expect(text).toMatch(/CapabilityBoundingSet/);
        expect(text).toMatch(/missed_points[^.]*last_missed_point/);
    });
});

describe('#383 items 2 and 3: README wording', () => {
    const text = read('README.md').replace(/\s+/g, ' ');

    test('the probe line appears at least once: a duplicate is possible after a crash, a line is never lost', () => {
        const atLeastOnce = 'at least once (a duplicate is possible after a crash; a line is never lost)';
        expect(text).not.toMatch(/exactly once/);
        expect(text).toContain(`hold the probe line ${atLeastOnce}`);
        expect(text).toContain(`step 4 still appears ${atLeastOnce}`);
    });

    test('states only the current behaviour: no history sentence', () => {
        expect(text).not.toMatch(/Before this change/);
    });
});
