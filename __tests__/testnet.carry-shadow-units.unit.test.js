'use strict';

// The public systemd unit template and README of the carry shadow (issue #407). The files are parsed, never installed.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'scripts', 'testnet', 'systemd');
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

const UNIT = 'carry-shadow.service';
const VARIABLES = ['CARRY_SHADOW_ORDER_HOST', 'CARRY_SHADOW_MARKET_HOST', 'CARRY_SHADOW_CLIENT_ID',
    'CARRY_SHADOW_CLIENT_SECRET', 'CARRY_SHADOW_ACCOUNT', 'CARRY_SHADOW_LOG', 'CARRY_SHADOW_KILL_FILE'];

describe('carry-shadow.service', () => {
    const unit = parseUnit(read(UNIT));

    test('restarts on failure only: the kill switch exits 0 and must not restart', () => {
        expect(one(unit, 'Service', 'Restart')).toBe('on-failure');
        expect(one(unit, 'Service', 'RestartSec')).toBe('60');
        expect(one(unit, 'Unit', 'StartLimitIntervalSec')).toBe('3600');
        expect(one(unit, 'Unit', 'StartLimitBurst')).toBe('5');
        expect(read(UNIT)).not.toMatch(/Restart=always/);
        expect(read(UNIT)).not.toMatch(/Restart=(no|on-success|on-abnormal|on-abort|on-watchdog)\b/);
    });

    test('is sandboxed and writes only to the state folder', () => {
        expect(one(unit, 'Service', 'NoNewPrivileges')).toBe('yes');
        expect(one(unit, 'Service', 'ProtectSystem')).toBe('strict');
        expect(one(unit, 'Service', 'PrivateTmp')).toBe('yes');
        expect(one(unit, 'Service', 'ReadWritePaths')).toBe('<STATE_DIR>');
        expect(one(unit, 'Service', 'SystemCallFilter')).toBe('@system-service');
        expect(one(unit, 'Service', 'SystemCallArchitectures')).toBe('native');
        expect(one(unit, 'Service', 'RestrictAddressFamilies')).toBe('AF_INET AF_INET6');
    });

    test('hides the home folder: the checkout is bound read-only and the state folder read-write', () => {
        expect(one(unit, 'Service', 'ProtectHome')).toBe('tmpfs');
        expect(one(unit, 'Service', 'BindReadOnlyPaths')).toBe('<CHECKOUT>');
        expect(one(unit, 'Service', 'BindPaths')).toBe('<STATE_DIR>');
        expect(one(unit, 'Service', 'WorkingDirectory')).toBe('<CHECKOUT>');
    });

    test('has no CapabilityBoundingSet= (a user manager fails the start with 218/CAPABILITIES)', () => {
        expect(values(unit, 'Service', 'CapabilityBoundingSet')).toEqual([]);
    });

    test('starts node by an absolute path, in the order mode, from the dedicated clone', () => {
        expect(one(unit, 'Service', 'ExecStart')).toBe('<NODE_PATH> scripts/testnet/carry-shadow.js --orders');
        expect(read(UNIT)).toMatch(/<NODE_PATH>\s+the absolute path of node/);
    });

    test('the key is only in the EnvironmentFile: a placeholder, and no Environment= line', () => {
        expect(one(unit, 'Service', 'EnvironmentFile')).toBe('<ENV_FILE>');
        expect(values(unit, 'Service', 'Environment')).toEqual([]);
        expect(values(unit, 'Service', 'PassEnvironment')).toEqual([]);
        expect(read(UNIT)).toMatch(/CARRY_SHADOW_CLIENT_ID/);
        expect(read(UNIT)).toMatch(/CARRY_SHADOW_CLIENT_SECRET/);
    });

    test('the variables the test-network client refuses are unset, the same list as the client', () => {
        const src = fs.readFileSync(path.join(ROOT, 'src', 'testnet', 'testnetclient.js'), 'utf8');
        const list = /const FORBIDDEN_ENV = Object\.freeze\(\[([^\]]+)\]\)/.exec(src)[1];
        const forbidden = [...list.matchAll(/'([A-Za-z_]+)'/g)].map((m) => m[1]);
        expect(forbidden.length).toBeGreaterThan(10);
        const unset = values(unit, 'Service', 'UnsetEnvironment').join(' ').split(/\s+/).sort();
        expect(unset).toEqual([...forbidden].sort());
    });

    test('refuses a checkout that is not a plain clone, sets core.fsmonitor, or is not clean', () => {
        const pre = values(unit, 'Service', 'ExecStartPre');
        expect(pre).toHaveLength(2);
        // the fsmonitor refusal comes first: git status would run the program, with the key in its environment
        expect(pre[0]).toMatch(/test -d <CHECKOUT>\/\.git/);
        expect(pre[0]).toMatch(/git -C <CHECKOUT> config --get core\.fsmonitor/);
        expect(pre[0]).toMatch(/\$\$rc -eq 0/);
        expect(pre[0]).toMatch(/\$\$rc -ne 1/);
        expect(pre[1]).toMatch(/git --no-optional-locks -C <CHECKOUT> status --porcelain/);
        for (const line of pre) {
            expect(line).toMatch(/ALERT carry-shadow \|/);
        }
    });

    describe('the first ExecStartPre against real git folders', () => {
        const {execFileSync, spawnSync} = require('child_process');
        const os = require('os');
        const git = (cwd, ...args) => execFileSync('git', args, {cwd, stdio: 'pipe'});
        let dir;
        beforeEach(() => {
            dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-pre-'));
            git(dir, 'init', '-q');
        });
        afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));

        /** Runs the line's shell body as systemd would after it turns $$ into $; returns {status, stderr}. */
        const runPre = (line) => {
            const body = line.slice("/usr/bin/env sh -c '".length, -1).replace(/\$\$/g, '$')
                .replace(/<CHECKOUT>/g, dir);
            const r = spawnSync('sh', ['-c', body], {encoding: 'utf8'});
            return {status: r.status, stderr: r.stderr};
        };
        const pre = values(parseUnit(read(UNIT)), 'Service', 'ExecStartPre');

        test('passes a plain clone with no core.fsmonitor', () => {
            expect(runPre(pre[0]).status).toBe(0);
        });

        test('refuses a checkout that sets core.fsmonitor, even to false', () => {
            git(dir, 'config', 'core.fsmonitor', 'false');
            const r = runPre(pre[0]);
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/^ALERT carry-shadow \| start condition: the checkout sets core\.fsmonitor/);
        });

        test('refuses a folder with no .git folder', () => {
            fs.rmSync(path.join(dir, '.git'), {recursive: true});
            expect(runPre(pre[0]).status).toBe(1);
        });

        test('the clean-checkout line refuses an untracked file', () => {
            expect(runPre(pre[1]).status).toBe(0);
            fs.writeFileSync(path.join(dir, 'stray'), 'x');
            const r = runPre(pre[1]);
            expect(r.status).toBe(1);
            expect(r.stderr).toMatch(/modified or untracked file/);
        });
    });

    test('installs under default.target', () => {
        expect(one(unit, 'Install', 'WantedBy')).toBe('default.target');
    });
});

describe('public files hold no host specifics', () => {
    const hostsAllowed = new Set(['test.deribit.com', 'www.deribit.com']);

    test.each([UNIT, 'README.md'])('%s: no absolute host path, private address or account name', (name) => {
        const text = read(name);
        // a leading slash that is not part of a relative doc link, /usr/bin/env, /dev/null or a placeholder
        const paths = [...text.matchAll(/(?<![\w.<>:-])\/(home|Users|root|opt|var|srv|mnt|run|etc|tmp)\b[^\s`'"]*/g)];
        expect(paths.map((m) => m[0])).toEqual([]);
        expect(text).not.toMatch(/\b(?:10|192\.168|100)\.\d+\.\d+(?:\.\d+)?\b/);
        expect(text).not.toMatch(/\.ts\.net|\.local\b|~\//);
    });

    test.each([UNIT, 'README.md'])('%s: names no host other than the two Deribit hosts', (name) => {
        const hosts = [...read(name).matchAll(/\b[a-z0-9][a-z0-9.-]*\.(?:com|net|org|io|dev|ai)\b/g)]
            .map((m) => m[0]);
        for (const h of hosts) {
            expect(hostsAllowed.has(h)).toBe(true);
        }
    });

    test('the unit holds no key-looking value', () => {
        expect(read(UNIT)).not.toMatch(/(?:SECRET|CLIENT_ID)=\S/);
    });
});

describe('README.md', () => {
    const text = read('README.md');

    test('says the shadow is unjudged, tests the order path, and keeps live trading off', () => {
        expect(text).toMatch(/UNJUDGED/);
        expect(text).toMatch(/order path/);
        expect(text).toMatch(/0\.054/);
        expect(text).toMatch(/[Ll]ive trading (stays|is) off/);
    });

    test('lists every environment variable and says none has a default', () => {
        for (const name of VARIABLES) {
            expect(text).toContain(name);
        }
        expect(text).toMatch(/none[^.]*default/i);
    });

    test('covers install, rehearsal, start, stop, kill switch and rollback', () => {
        for (const heading of [/^## Install/m, /^## Rehearsal/m, /^## Start/m, /^## Stop/m, /^## Kill switch/m,
            /^## Rollback/m, /^## Leaked key/m, /^## Order log/m]) {
            expect(text).toMatch(heading);
        }
        expect(text).toMatch(/--preflight/);
        expect(text).toMatch(/--dry-run/);
        expect(text).toMatch(/systemd-run --user --collect/);
    });

    test('says who reads ALERT and STATUS, where it is recorded, and how to check journal retention', () => {
        expect(text).toMatch(/ALERT/);
        expect(text).toMatch(/STATUS/);
        expect(text).toMatch(/operator's daily read/);
        expect(text).toMatch(/the operator's own log/);
        expect(text).toMatch(/MaxRetentionSec=/);
        expect(text).toMatch(/journalctl --user --disk-usage/);
        expect(text).toContain("journalctl --user -u carry-shadow.service --since '-25h' --no-pager | grep -E " +
            "'ALERT carry-shadow|STATUS carry-shadow|\\[OrderLog\\] ALERT'");
    });

    test('has the leaked-key plan and the rotation rule', () => {
        expect(text).toMatch(/secret manager writes the new EnvironmentFile \(mode 0600\) without printing a value/);
        expect(text).not.toMatch(/coordinator|1Password|agent-secret|7 days/);
        expect(text).toMatch(/only while the unit is stopped/);
        expect(text).toMatch(/partial last line/);
    });

    test('both rehearsal probes carry every sandbox directive of the unit, and the same unset list', () => {
        const probes = text.split('```')
            .filter((b) => b.startsWith('bash') && b.includes('systemd-run --user --collect'));
        expect(probes).toHaveLength(2);
        const unit = parseUnit(read(UNIT));
        const unset = values(unit, 'Service', 'UnsetEnvironment')[0];
        for (const probe of probes) {
            for (const key of ['NoNewPrivileges', 'ProtectSystem', 'ProtectHome', 'PrivateTmp',
                'RestrictAddressFamilies', 'SystemCallFilter', 'SystemCallArchitectures',
                'BindReadOnlyPaths', 'BindPaths', 'ReadWritePaths']) {
                expect(probe).toContain(`${key}=`);
            }
            expect(probe).toContain(`UnsetEnvironment=${unset}`);
        }
    });

    test('the unit file has every placeholder the README explains', () => {
        const placeholders = new Set([...read(UNIT).matchAll(/<[A-Z_]+>/g)].map((m) => m[0]));
        expect(placeholders.size).toBeGreaterThanOrEqual(5);
        for (const p of placeholders) {
            expect(text).toContain(p);
        }
    });
});
