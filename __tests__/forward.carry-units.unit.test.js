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

    test('has the section 9 item 7 sandbox: home hidden, checkout read-only, state folder bound, no capability', () => {
        expect(one(unit, 'Service', 'ProtectHome')).toBe('tmpfs');
        expect(one(unit, 'Service', 'BindReadOnlyPaths')).toBe('<CHECKOUT>');
        expect(one(unit, 'Service', 'BindPaths')).toBe('<STATE_DIR>');
        expect(one(unit, 'Service', 'RestrictAddressFamilies')).toBe('AF_INET AF_INET6');
        expect(one(unit, 'Service', 'CapabilityBoundingSet')).toBe('');
    });

    test('runs the runner from the checkout', () => {
        expect(one(unit, 'Service', 'WorkingDirectory')).toBe('<CHECKOUT>');
        expect(one(unit, 'Service', 'ExecStart')).toBe('/usr/bin/env node scripts/forward/carry-paper.js');
    });

    test('ruling 4: ExecStartPre fails the start unless git status --porcelain of the checkout is empty', () => {
        const pre = one(unit, 'Service', 'ExecStartPre');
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
            const pre = one(unit, 'Service', 'ExecStartPre');
            const script = (dir) => pre.slice("/usr/bin/env sh -c '".length, -1).replace(/\$\$/g, '$')
                .replace(/<CHECKOUT>/g, dir);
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
        expect(one(service, 'Service', 'ExecStart')).toBe('/usr/bin/env node scripts/forward/carry-watch.js');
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
        expect(one(service, 'Service', 'CapabilityBoundingSet')).toBe('');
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

    test('the drop-in example sets the three watcher variables and nothing else', () => {
        const env = values(dropin, 'Service', 'Environment');
        expect(env.map((v) => v.split('=')[0]).sort()).toEqual(['CARRY_FWD_WATCH_LEDGER', 'CARRY_FWD_WATCH_STATUS',
            'CARRY_FWD_WATCH_UNIT']);
        expect(env).toContain('CARRY_FWD_WATCH_UNIT=carry-fwd-paper.service');
        expect(Object.keys(dropin)).toEqual(['Service']);
        expect(dropin.Service).toHaveLength(3);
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
        const text = read(name).split('\n').filter((l) => !/^\s*[#;]/.test(l)).join('\n');
        const paths = [...text.matchAll(/(?:^|[\s=`("'])(\/[A-Za-z0-9_.<>\-/*~]+)/gm)].map((m) => m[1]);
        for (const p of paths) {
            expect(p).toBe('/usr/bin/env');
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

    test('names the source of the STATUS check', () => {
        expect(text).toMatch(/decision/);
        expect(text).toMatch(/ledger/);
    });
});
