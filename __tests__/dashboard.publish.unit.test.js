/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

/**
 * The dashboard publisher (issue #533): scripts/dashboard/publish.sh, run with --dry-run only, in a temporary plain
 * clone of a temporary repository with a local bare origin, on the synthetic exporter inputs. `gh` is a stand-in on
 * PATH that records its arguments, so nothing reaches the network. Also the unit templates and the timer windows.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {spawnSync} = require('child_process');
const fx = require('./fixtures/dashboard/inputs');
const {sha256, assertPublicSafe} = require('../src/dashboard/leak');
const {validateDashboard} = require('../src/dashboard/schema');

const ROOT = path.resolve(__dirname, '..');
const PUBLISH = path.join(ROOT, 'scripts', 'dashboard', 'publish.sh');
const EXPORT = path.join(ROOT, 'scripts', 'dashboard', 'export.js');
const SAMPLE = path.join(ROOT, 'site', 'data', 'dashboard.sample.json');
const UNITS = path.join(ROOT, 'scripts', 'dashboard', 'systemd');
const ID = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid'];

const scratch = [];
afterAll(() => scratch.forEach((dir) => fs.rmSync(dir, {recursive: true, force: true})));

function git(cwd, ...args) {
    const r = spawnSync('git', ID.concat(args), {cwd, encoding: 'utf8'});
    if (r.status !== 0) {
        throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    }
    return r.stdout.trim();
}

/**
 * A bare origin holding one commit on master: publish.sh, and an export.js stand-in (`exporter`, the body of a node
 * script; by default it runs the real exporter), and a plain clone of it. Returns the folders and the commit.
 */
function setUp(exporter = `process.exitCode = require(${JSON.stringify(EXPORT)}).run(process.argv.slice(2));`) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-publish-'));
    scratch.push(base);
    const origin = path.join(base, 'origin.git');
    const seed = path.join(base, 'seed');
    git(base, 'init', '--quiet', '--bare', '--initial-branch=master', origin);
    git(base, 'init', '--quiet', '--initial-branch=master', seed);
    fs.mkdirSync(path.join(seed, 'scripts', 'dashboard'), {recursive: true});
    fs.copyFileSync(PUBLISH, path.join(seed, 'scripts', 'dashboard', 'publish.sh'));
    fs.writeFileSync(path.join(seed, 'scripts', 'dashboard', 'export.js'), `'use strict';\n${exporter}\n`);
    git(seed, 'add', '-A');
    git(seed, 'commit', '--quiet', '-m', 'seed');
    git(seed, 'push', '--quiet', origin, 'master');
    const checkout = path.join(base, 'checkout');
    git(base, 'clone', '--quiet', origin, checkout);
    const bin = path.join(base, 'bin');
    fs.mkdirSync(bin);
    const ghLog = path.join(base, 'gh.log');
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\necho "$*" >> '${ghLog}'\n` +
        `printf '%s' '${JSON.stringify({body: fx.ISSUE_BODY})}'\n`, {mode: 0o755});
    const inputs = path.join(base, 'inputs');
    fs.mkdirSync(inputs, {mode: 0o700});
    const files = fx.writeInputs(inputs, {days: 12});
    return {base, origin, checkout, bin, ghLog, files, commit: git(seed, 'rev-parse', 'HEAD')};
}

/** Run publish.sh from the clone; `env` overrides the configuration. */
function publish(t, env = {}, args = ['--dry-run']) {
    const r = spawnSync('bash', [path.join(t.checkout, 'scripts', 'dashboard', 'publish.sh')].concat(args), {
        encoding: 'utf8',
        env: Object.assign({}, process.env, {
            PATH: `${t.bin}${path.delimiter}${process.env.PATH}`,
            DASHBOARD_REVIEWED_COMMIT: t.commit, DASHBOARD_NODE: process.execPath,
            DASHBOARD_PAPER_LEDGER: t.files.paperLedger, DASHBOARD_WATCH_STATUS: t.files.watchStatus,
            DASHBOARD_TESTNET_LOG: t.files.testnetLog, DASHBOARD_DENYLIST: t.files.denylist,
            DASHBOARD_NOW: new Date(t.files.nowMs).toISOString(), GH_TOKEN: '',
        }, env),
    });
    return {code: r.status, err: r.stderr, alerts: r.stderr.split('\n').filter((l) => l.startsWith('ALERT'))};
}

/**
 * The body of an export.js stand-in: the committed sample, changed by `edit`, the source of a function of the
 * document and the run's clock (`--now`, in ms) that may call `iso`. Written where `--out` says.
 */
const fakeExport = (edit) => `const fs = require('fs');
const arg = (k) => process.argv[process.argv.indexOf(k) + 1];
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z';
const doc = JSON.parse(fs.readFileSync(${JSON.stringify(SAMPLE)}, 'utf8'));
(${edit})(doc, Date.parse(arg('--now')));
fs.writeFileSync(arg('--out'), JSON.stringify(doc));`;
/** Sources as fresh as a healthy run leaves them, relative to the clock. */
const FRESH = 'doc.carry_paper.watcher.checked_at = iso(now - 20 * 60e3); ' +
    'doc.tests[0].last_update = iso(now - 34 * 60e3)';

/**
 * A node stand-in that answers the script's window check with the minutes of the UTC day in `minutes`, one per call
 * (0 after the last), and runs the real node for everything else.
 */
function clockStub(t, minutes) {
    const stub = path.join(t.bin, 'node-clock');
    const count = path.join(t.base, 'clock.count');
    fs.rmSync(count, {force: true});
    fs.writeFileSync(stub, [
        '#!/bin/sh',
        'case "$*" in *"% 1440"*)',
        `  n=$(( $(cat '${count}' 2>/dev/null || echo 0) + 1 )); echo $n > '${count}'`,
        `  set -- ${minutes.join(' ')}; eval "echo \\\${$n:-0}"; exit 0 ;;`,
        'esac',
        `exec '${process.execPath}' "$@"`, ''].join('\n'), {mode: 0o755});
    return stub;
}

const remoteHeads = (t) => git(t.base, 'ls-remote', '--heads', t.origin);
const localData = (t) => spawnSync('git', ['-C', t.checkout, 'rev-parse', '--verify', '--quiet',
    'refs/heads/dashboard-data'], {encoding: 'utf8'}).stdout.trim();

describe('publish.sh --dry-run (#533)', () => {
    test('builds the one-file, parentless dashboard-data branch locally and pushes nothing', () => {
        const t = setUp();
        const r = publish(t);
        expect(r.alerts).toEqual([]);
        expect(r.code).toBe(0);
        expect(r.err).toMatch(/dry run, dashboard-data built locally at [0-9a-f]{40} .*nothing pushed; the push would/);
        expect(r.err).toMatch(/lease dashboard-data at absent/);
        const data = localData(t);
        expect(data).toMatch(/^[0-9a-f]{40}$/);
        expect(git(t.checkout, 'ls-tree', '--name-only', data)).toBe('dashboard.json');
        expect(git(t.checkout, 'rev-list', '--count', data)).toBe('1');
        expect(git(t.checkout, 'log', '-1', '--format=%P', data)).toBe('');
        const doc = JSON.parse(git(t.checkout, 'cat-file', 'blob', `${data}:dashboard.json`));
        expect(validateDashboard(doc)).toEqual([]);
        expect(() => assertPublicSafe(doc)).not.toThrow();
        expect(doc.generated_at).toBe(new Date(t.files.nowMs).toISOString().replace('.000', ''));
        expect(doc.futures_t28.checklist.length).toBeGreaterThan(0);
        // Nothing reached the origin, gh was asked only for the issue, and the checkout is clean, at the commit.
        expect(remoteHeads(t)).not.toMatch(/dashboard-data/);
        expect(fs.readFileSync(t.ghLog, 'utf8')).toBe('issue view 418 -R gitchrisqueen/trading-app --json body\n');
        expect(git(t.checkout, 'status', '--porcelain')).toBe('');
        expect(git(t.checkout, 'rev-parse', 'HEAD')).toBe(t.commit);
        // A second run replaces the branch: still one commit, never a history of old data.
        expect(publish(t).code).toBe(0);
        expect(git(t.checkout, 'rev-list', '--count', localData(t))).toBe('1');
    });

    test('refuses a dirty checkout, before it fetches or exports anything', () => {
        const t = setUp();
        fs.writeFileSync(path.join(t.checkout, 'stray.txt'), 'x');
        const r = publish(t);
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual(['ALERT dashboard | the checkout has a modified or untracked file | clean it, then ' +
            'run scripts/dashboard/publish.sh --dry-run']);
        expect(fs.existsSync(t.ghLog)).toBe(false);
        expect(localData(t)).toBe('');
    });

    test('a refused export gives one ALERT line, exit 1, and no branch', () => {
        const t = setUp();
        // "carry" is in every export, so a denylist that holds it refuses the export.
        fs.writeFileSync(t.files.denylist, `${sha256('carry')}\n`);
        const r = publish(t);
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual(['ALERT dashboard | export refused (exit 1), nothing published | read the ' +
            'dashboard export line above, fix the input or the denylist, then run ' +
            'scripts/dashboard/publish.sh --dry-run']);
        expect(r.err).toMatch(/dashboard export: refused, nothing written: not public-safe: denied at/);
        expect(localData(t)).toBe('');
        // An empty denylist is a usage error of the exporter (exit 2): refused the same way.
        fs.writeFileSync(t.files.denylist, '# no terms\n');
        expect(publish(t).alerts).toEqual([expect.stringMatching(/^ALERT dashboard \| export refused \(exit 2\)/)]);
    });

    test('refuses data older than 13 hours, and publishes nothing', () => {
        const generatedAt = JSON.parse(fs.readFileSync(SAMPLE, 'utf8')).generated_at;
        // The sample's own generated_at, with sources fresh at the clock: only the clock check can refuse it.
        const t = setUp(fakeExport(`(doc, now) => { ${FRESH}; }`));
        const at = (hours) => new Date(Date.parse(generatedAt) + hours * 3600e3).toISOString();
        expect(publish(t, {DASHBOARD_NOW: at(13)}).code).toBe(0);
        const r = publish(t, {DASHBOARD_NOW: at(13 + 1 / 60)});
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual([expect.stringMatching(
            /^ALERT dashboard \| the export's generated_at is older than 13 hours \(46860 s\), nothing published \|/)]);
    });

    test('refuses a start in the 07:50-08:15 UTC decision window, before it fetches or exports anything', () => {
        const t = setUp();
        const day = Math.floor(t.files.nowMs / 864e5) * 864e5;
        ['07:50', '08:00', '08:15'].forEach((hm) => {
            const [h, m] = hm.split(':').map(Number);
            const r = publish(t, {DASHBOARD_NOW: new Date(day + (h * 60 + m) * 60e3).toISOString()});
            expect(r.code).toBe(1);
            expect(r.alerts).toEqual(['ALERT dashboard | inside the 07:50-08:15 UTC decision window (or no clock), ' +
                'nothing run | run it after 08:15 UTC; the timer runs at 08:35 and 20:35 UTC']);
        });
        expect(fs.existsSync(t.ghLog)).toBe(false);
        expect(localData(t)).toBe('');
        expect(publish(t, {DASHBOARD_NOW: new Date(day + (8 * 60 + 16) * 60e3).toISOString()}).alerts).toEqual([]);
    });

    test('checks the window by the clock at the start and again before it builds the data commit', () => {
        let t = setUp();
        let r = publish(t, {DASHBOARD_NODE: clockStub(t, [480])});
        expect(r.alerts).toEqual(['ALERT dashboard | inside the 07:50-08:15 UTC decision window (or no clock), ' +
            'nothing run | run it after 08:15 UTC; the timer runs at 08:35 and 20:35 UTC']);
        expect(fs.existsSync(t.ghLog)).toBe(false);
        // The window is checked before every other setting, on the path a real run shares with a dry run.
        r = publish(t, {DASHBOARD_NODE: clockStub(t, [480]), DASHBOARD_REVIEWED_COMMIT: '', DASHBOARD_DENYLIST: ''});
        expect(r.alerts).toEqual([expect.stringMatching(/^ALERT dashboard \| inside the 07:50-08:15 UTC decision/)]);
        // A start at 07:49 whose export ends at 08:00: refused before the data commit exists.
        t = setUp();
        r = publish(t, {DASHBOARD_NODE: clockStub(t, [469, 480])});
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual(['ALERT dashboard | inside the 07:50-08:15 UTC decision window (or no clock), ' +
            'nothing pushed | run it after 08:15 UTC; the timer runs at 08:35 and 20:35 UTC']);
        expect(fs.existsSync(t.ghLog)).toBe(true);
        expect(localData(t)).toBe('');
        expect(remoteHeads(t)).not.toMatch(/dashboard-data/);
        t = setUp();
        expect(publish(t, {DASHBOARD_NODE: clockStub(t, [469, 496])}).alerts).toEqual([]);
    });

    test('a real run meets both window checks on the same path as a dry run, before any real-run step', () => {
        // The tests never run publish.sh without --dry-run, so the order a real run follows is read from the script:
        // the run mode branches only in the lines named here, and both window checks come before them.
        const lines = fs.readFileSync(PUBLISH, 'utf8').split('\n');
        const at = (re) => lines.findIndex((l) => re.test(l));
        const all = (re) => lines.map((l, i) => (re.test(l) ? i : -1)).filter((i) => i >= 0);
        const windows = all(/^\s*in_window && \{ alert 'inside the 07:50-08:15 UTC decision window/);
        expect(windows).toHaveLength(2);
        const realOnly = at(/^\s*if \[ "\$dry" -eq 0 \]; then$/);
        const fetch = at(/^\s*g fetch --quiet --no-tags --prune origin/);
        const build = at(/^\s*# 4\. One file, no parent/);
        const pushBranch = at(/^\s*if \[ "\$dry" -eq 1 \]; then$/);
        const push = at(/push --quiet --force-with-lease=/);
        const dispatch = at(/gh workflow run pages\.yml/);
        [realOnly, fetch, build, pushBranch, push, dispatch].forEach((i) => expect(i).toBeGreaterThan(0));
        expect(windows[0]).toBeLessThan(realOnly);
        expect(realOnly).toBeLessThan(fetch);
        expect(fetch).toBeLessThan(windows[1]);
        expect(windows[1]).toBeLessThan(build);
        expect(build).toBeLessThan(pushBranch);
        expect(pushBranch).toBeLessThan(push);
        expect(push).toBeLessThan(dispatch);
        // Before the first window check the mode is read only to set it and to refuse DASHBOARD_NOW in a real run.
        const modeLines = all(/\$dry"? -eq|dry=1/).filter((i) => i < windows[0]).map((i) => lines[i].trim());
        expect(modeLines).toEqual(['[ "$#" -eq 1 ] && dry=1', '[ "$dry" -eq 1 ] || [ -z "$now" ] ||']);
        // No early exit with success sits between the checks and the push: every return before it is a refusal.
        lines.slice(0, push).filter((l) => /\breturn 0\b|\bexit 0\b/.test(l)).forEach((l) => expect(l).toBe(''));
    });

    test('refuses stale sources behind a fresh generated_at, and publishes nothing', () => {
        const t = setUp();
        // Four hours later the watcher, which runs hourly, has not written its status for 4 h 20 min.
        const later = t.files.nowMs + 4 * 3600e3;
        let r = publish(t, {DASHBOARD_NOW: new Date(later).toISOString()});
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual(['ALERT dashboard | the carry watcher status is older than 3 hours, nothing ' +
            'published | check that the carry runner and its watcher are running, then run ' +
            'scripts/dashboard/publish.sh --dry-run']);
        expect(localData(t)).toBe('');
        // A day and more later, with a fresh watcher status: the running paper test wrote no ledger record in 26 h.
        const muchLater = t.files.nowMs + 27 * 3600e3;
        fs.writeFileSync(t.files.watchStatus, JSON.stringify(fx.watchStatus(muchLater)));
        r = publish(t, {DASHBOARD_NOW: new Date(muchLater).toISOString()});
        expect(r.alerts).toEqual([expect.stringMatching(
            /^ALERT dashboard \| the carry paper ledger has no record in 26 hours, nothing published \|/)]);
        expect(localData(t)).toBe('');
    });

    test('a running paper test needs a watcher status; a stopped, ended or waiting one does not', () => {
        const nowIso = '2026-12-20T20:35:00Z';
        const run = (edit) => {
            const t = setUp(fakeExport(`(doc, now) => { doc.generated_at = iso(now); ${FRESH}; ${edit}; }`));
            const r = publish(t, {DASHBOARD_NOW: nowIso});
            return Object.assign(r, {data: localData(t)});
        };
        const unread = run('delete doc.carry_paper.watcher.checked_at');
        expect(unread.code).toBe(1);
        expect(unread.alerts).toEqual([expect.stringMatching(
            /^ALERT dashboard \| the carry watcher status is unread, nothing published \|/)]);
        expect(unread.data).toBe('');
        const missing = run("doc.tests = doc.tests.filter((c) => c.id !== 'carry-paper')");
        expect(missing.alerts).toEqual([expect.stringMatching(
            /^ALERT dashboard \| the carry paper card is missing, nothing published \|/)]);
        ['stopped', 'ended', 'waiting'].forEach((status) => {
            // The watcher and the ledger have been idle for days: the final state is still published.
            const idle = run(`doc.tests[0].status = '${status}'; doc.tests[0].last_update = iso(now - 40 * 3600e3); ` +
                'doc.carry_paper.watcher.checked_at = iso(now - 10 * 3600e3)');
            expect(idle.alerts).toEqual([]);
            expect(idle.code).toBe(0);
            expect(idle.data).toMatch(/^[0-9a-f]{40}$/);
        });
    });

    test('leases the remote dashboard-data as last fetched, pruned when it is deleted', () => {
        const t = setUp();
        const seed = path.join(t.base, 'seed');
        git(seed, 'push', '--quiet', t.origin, 'HEAD:refs/heads/dashboard-data');
        let r = publish(t);
        expect(r.code).toBe(0);
        expect(r.err).toContain(`lease dashboard-data at ${t.commit}`);
        git(seed, 'push', '--quiet', t.origin, ':refs/heads/dashboard-data');
        r = publish(t);
        expect(r.code).toBe(0);
        expect(r.err).toContain('lease dashboard-data at absent');
    });

    test('runs only a commit on origin/master', () => {
        const t = setUp();
        const r = publish(t, {DASHBOARD_REVIEWED_COMMIT: 'f'.repeat(40)});
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual(['ALERT dashboard | DASHBOARD_REVIEWED_COMMIT is not on origin/master | set a ' +
            'merged, reviewed commit']);
        expect(publish(t, {DASHBOARD_REVIEWED_COMMIT: 'HEAD'}).alerts).toEqual(
            [expect.stringMatching(/^ALERT dashboard \| DASHBOARD_REVIEWED_COMMIT is not a 40-hex commit/)]);
        expect(publish(t, {DASHBOARD_DENYLIST: ''}).alerts).toEqual(
            [expect.stringMatching(/^ALERT dashboard \| DASHBOARD_DENYLIST is not set/)]);
        expect(publish(t, {}, ['--dry-run', '--now']).code).toBe(2);
    });
});

describe('what a real run may write to (#533, ruling 292)', () => {
    // The publisher runs with a credential that can write to more than this repository, so what it can write is
    // pinned here, as text: the script takes no ref, repository or workflow from its input or environment. Update a
    // pinned literal if you only reformat its line; never loosen a check to make a new write path pass.
    const raw = fs.readFileSync(PUBLISH, 'utf8').split('\n');

    // The shell lines: every line except comments and the JavaScript inside a `node -e '...'` argument. That
    // argument opens at a line ending in -e ' and closes at the next single quote (JavaScript in a single-quoted
    // shell word cannot contain one); the text after that quote is shell again.
    const shell = [];
    const js = [];
    let inNode = false;
    raw.forEach((line) => {
        if (inNode) {
            const close = line.indexOf("'");
            if (close < 0) {
                js.push(line);
                return;
            }
            inNode = false;
            js.push(line.slice(0, close));
            shell.push(line.slice(close + 1));
            return;
        }
        if (/^\s*#/.test(line)) {
            return;
        }
        if (/-e '$/.test(line)) {
            inNode = true;
        }
        shell.push(line);
    });

    // A line's code, with quoted literal text dropped but command substitutions inside double quotes kept: an
    // alert text that mentions a push is not a push, while "$(g status ...)" is a git call.
    const bare = (line) => {
        let out = '';
        const stack = ['code'];
        for (let i = 0; i < line.length; i++) {
            const c = line[i];
            const top = stack[stack.length - 1];
            if (top === 'dq') {
                if (c === '\\') {
                    i++;
                } else if (c === '"') {
                    stack.pop();
                    out += '"';
                } else if (c === '$' && line[i + 1] === '(') {
                    stack.push(0);
                    out += '$(';
                    i++;
                }
                continue;
            }
            if (c === "'") {
                const end = line.indexOf("'", i + 1);
                out += "''";
                i = end < 0 ? line.length : end;
            } else if (c === '"') {
                stack.push('dq');
                out += '"';
            } else if (typeof top === 'number' && c === '(') {
                stack[stack.length - 1] = top + 1;
                out += c;
            } else if (typeof top === 'number' && c === ')') {
                if (top === 0) {
                    stack.pop();
                } else {
                    stack[stack.length - 1] = top - 1;
                }
                out += c;
            } else {
                out += c;
            }
        }
        return out;
    };
    const code = shell.map(bare);

    // Ways to spell or reach a command that the name scans below cannot see, on the raw shell lines outside the
    // g() wrapper: a word split by an empty quote pair or by a backslash outside single quotes, ANSI-C or locale
    // quoting, a command position that starts with a variable, and an assignment whose value is g, gh or git.
    // Command position is read on the raw line, so three existing lines whose quoted text or continuation starts
    // with a variable are allowed by their exact text.
    const knownVariableStarts = [
        'fresh "$age" || { alert "the export\'s generated_at is older than 13 hours ($age s), nothing published" \\',
        '"$data:refs/heads/dashboard-data" ||',
        'fresh "$age" || { alert "the published generated_at is older than 13 hours ($age s)" \\',
        // The shell text after each node -e argument closes: the node call's own last argument.
        '"$now")" || m=bad',
        '"$now"',
    ];
    const indirection = () => shell.filter((l) => !/^\s*g\(\) \{/.test(l)).filter((l) => {
        const unSingle = l.replace(/'[^']*'/g, "''");
        const atCommand = /(^|[;&|(]|&&|\|\|)\s*"?\$\{?[A-Za-z_]/.test(l) && !l.includes('"$node"') &&
            !knownVariableStarts.includes(l.trim());
        return /[A-Za-z0-9_](''|"")[A-Za-z0-9_]/.test(l) || /[A-Za-z0-9_]\\[A-Za-z]/.test(unSingle) ||
            /\$'|\$"/.test(l) || atCommand || /=\s*['"]?(g|gh|git)['"]?(\s|;|$)/.test(l);
    }).map((l) => l.trim());
    const hits = (re) => shell.filter((l, i) => re.test(code[i])).map((l) => l.trim());

    test('the repository is the literal gitchrisqueen/trading-app, and origin must be exactly its GitHub URL', () => {
        expect(hits(/(^|[\s;&|])(local\s+)?repo=/)).toEqual(["local repo='gitchrisqueen/trading-app'"]);
        expect(shell).toContain('            "https://github.com/$repo" | "https://github.com/$repo.git") ;;');
        const refusal = '*) alert "origin is not https://github.com/$repo" ';
        expect(shell.some((l) => l.trim().startsWith(refusal))).toBe(true);
        expect(shell.map((l) => l.trim())).toContain(
            '[ "$(g remote get-url --push origin)" = "$(g remote get-url origin)" ] ||');
    });

    test('the one push writes only refs/heads/dashboard-data, leased, through the hardened wrapper', () => {
        const pushLine = 'push --quiet --force-with-lease="refs/heads/dashboard-data:$lease" origin \\';
        expect(hits(/(^|[^A-Za-z0-9_-])push(\s|$)/)).toEqual([pushLine]);
        // A quoted subcommand is still a push: `g 'push' ...` or `g "push" ...`.
        expect(shell.filter((l) => /(^|\s)['"]push['"](\s|$)/.test(l)).map((l) => l.trim())).toEqual([]);
        const at = shell.findIndex((l) => l.trim() === 'g -c credential.helper= \\');
        expect(at).toBeGreaterThan(0);
        expect(shell[at + 1].trim()).toBe(
            "-c 'credential.helper=!f() { echo username=x-access-token; echo \"password=${GH_TOKEN}\"; }; f' \\");
        expect(shell[at + 2].trim()).toBe(pushLine);
        expect(shell[at + 3].trim()).toBe('"$data:refs/heads/dashboard-data" ||');
        expect(hits(/--(all|mirror|tags|delete|follow-tags)\b|refs\/heads\/(master|main)\b|:refs\/tags\//)).toEqual([]);
        const refs = new Set(shell.join('\n').match(/refs\/heads\/[A-Za-z0-9_./-]+/g));
        expect(refs).toEqual(new Set(['refs/heads/dashboard-data']));
    });

    test('git runs only through the g wrapper, with hooks, fsmonitor and prompts off, and only these commands', () => {
        const wrapper = shell.filter((l) => /^\s*g\(\) \{/.test(l));
        expect(wrapper).toHaveLength(1);
        expect(wrapper[0].trim()).toBe(
            'g() { GIT_TERMINAL_PROMPT=0 git -C "$root" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }');
        const outside = shell.map((l, i) => ({l, c: code[i]})).filter(({l}) => l !== wrapper[0]);
        expect(outside.filter(({c}) => /\b(curl|wget|nc|ncat|ssh|scp|socat)\b|\bgh\s+api\b|\bgit\s/.test(c))
            .map(({l}) => l.trim())).toEqual([]);
        // Every call of g, read on the raw line: its first word must be a listed bare subcommand, or the one `-c`
        // that opens the push. A quote, `$`, a backslash or any other option after g is refused.
        const allowed = ['status', 'remote', 'fetch', 'merge-base', 'checkout', 'hash-object', 'mktree',
            'commit-tree', 'update-ref', 'rev-parse', 'ls-tree', 'cat-file'];
        const firsts = [];
        outside.forEach(({l}) => {
            for (const m of l.matchAll(/(^|[^A-Za-z0-9_$-])g(\s+(\S+)|\s*$)/g)) {
                // A call that ends its command substitution or line (`g mktree)"`) loses only that closing text.
                const first = m[3] === undefined ? '' : m[3].replace(/[)";|&]+$/, '');
                firsts.push(first);
                if (first === 'remote') {
                    expect(l.slice(m.index)).toMatch(/g\s+remote\s+get-url(\s+--push)?\s+origin\)/);
                }
            }
        });
        firsts.filter((f) => f !== '-c').forEach((f) => expect(allowed).toContain(f));
        expect(indirection()).toEqual([]);
        expect(firsts.filter((f) => f === '-c')).toHaveLength(1);
        expect(firsts.length).toBeGreaterThan(10);
    });

    test('gh is called only to read #418 and to start pages.yml on master in this repository', () => {
        expect(hits(/(^|[^A-Za-z0-9_])gh(\s|$)/)).toEqual([
            'if ! gh issue view 418 -R "$repo" --json body > "$work/issue418.json"; then',
            'gh workflow run pages.yml -R "$repo" --ref master > /dev/null ||',
        ]);
        expect(indirection()).toEqual([]);
    });

    test('the credential never reaches node or a trace, and only the helper prints it, to git', () => {
        const nodeCalls = shell.filter((l) => l.includes('"$node"'));
        expect(nodeCalls.length).toBeGreaterThanOrEqual(3);
        expect(nodeCalls.filter((l) => l.includes('env -u GH_TOKEN'))).toHaveLength(nodeCalls.length);
        const exportCall = nodeCalls.filter((l) => l.includes('scripts/dashboard/export.js'));
        expect(exportCall).toHaveLength(1);
        expect(exportCall[0]).toContain('env -u GH_TOKEN -u GITHUB_TOKEN "$node"');
        // Every expansion of the token, quoted or not, is the helper's answer to git or the presence check.
        const helper = "-c 'credential.helper=!f() { echo username=x-access-token; " +
            "echo \"password=${GH_TOKEN}\"; }; f' \\";
        const presence = '[ -n "${GH_TOKEN:-}" ] || { alert \'GH_TOKEN is not set\' "set it in the EnvironmentFile, ' +
            '$again"; return 1; }';
        shell.filter((l) => /\$\{?GH_TOKEN/.test(l)).forEach((l) => expect([helper, presence]).toContain(l.trim()));
        // Indirect expansion only in the loop that checks the configuration is set.
        expect(shell.filter((l) => /\$\{!/.test(l)).map((l) => l.trim())).toEqual(
            ['[ -n "${!v:-}" ] || { alert "$v is not set" "set it in the EnvironmentFile, $again"; return 1; }']);
        // The JavaScript of the node -e arguments reads only standard input: no module, process, network or file.
        expect(js.length).toBeGreaterThan(10);
        const reach = /require\(|import\b|child_process|process\.(env|binding|kill)|\bfetch\b|https?:|\bexec|spawn/;
        const ghConfig = /\.hosts|\.config|gh\//;
        expect(js.map((l) => l.replace('require("fs").readFileSync(0, "utf8")', ''))
            .filter((l) => reach.test(l) || ghConfig.test(l)).map((l) => l.trim())).toEqual([]);
        expect(js.filter((l) => l.includes('require(')).map((l) => l.trim())).toEqual(
            ['try { d = JSON.parse(require("fs").readFileSync(0, "utf8")) || {}; } catch (e) {}']);
        // Nothing dumps the environment or runs text as code.
        const dumps = code.map((c) => c.replace(/\benv(\s+-u\s+[A-Z_]+)+/g, ''))
            .map((c, i) => ({l: shell[i], c}))
            .filter(({c}) => /(^|[^A-Za-z0-9_-])(env|printenv|export|declare|typeset|compgen)(\s|$)/.test(c) ||
                /\/proc\//.test(c) || /\b(eval|source)\b|(^|\s)\.\s|\b(bash|sh)\s+-c\b|\bxargs\b/.test(c))
            .map(({l}) => l.trim());
        expect(dumps).toEqual([]);
        const prints = shell.filter((l) => /\b(echo|printf)\b/.test(l) && /GH_TOKEN/.test(l));
        expect(prints.map((l) => l.trim())).toEqual(
            ["-c 'credential.helper=!f() { echo username=x-access-token; echo \"password=${GH_TOKEN}\"; }; f' \\"]);
        expect(raw[0]).toBe('#!/usr/bin/env bash');
        expect(raw.filter((l) => /\bset\s+-[a-zA-Z]*x|set\s+-o\s+xtrace|BASH_XTRACEFD|PS4=|bash\s+-\S*x/.test(l)))
            .toEqual([]);
    });
});

describe('the unit templates (#533)', () => {
    const read = (name) => fs.readFileSync(path.join(UNITS, name), 'utf8');
    const values = (text, key) => text.split('\n').filter((l) => l.startsWith(`${key}=`))
        .map((l) => l.slice(key.length + 1));

    test('the timer runs at 08:35 and 20:35 UTC, never in the 07:50-08:15 UTC decision window', () => {
        const timer = read('dashboard-publish.timer');
        const times = values(timer, 'OnCalendar').map((v) => {
            const m = /^\*-\*-\* (\d\d):(\d\d):00 UTC$/.exec(v);
            expect(m).not.toBeNull();
            return Number(m[1]) * 60 + Number(m[2]);
        });
        expect(times).toEqual([8 * 60 + 35, 20 * 60 + 35]);
        // A run lasts at most TimeoutStartSec= after a start that is at most AccuracySec= late.
        const service = read('dashboard-publish.service');
        const longest = Math.ceil(Number(values(service, 'TimeoutStartSec')[0]) / 60) + 1;
        expect(values(timer, 'AccuracySec')).toEqual(['1min']);
        const inWindow = (m) => m % 1440 >= 7 * 60 + 50 && m % 1440 <= 8 * 60 + 15;
        times.forEach((start) => {
            for (let m = start; m <= start + longest; m++) {
                expect(inWindow(m)).toBe(false);
            }
        });
        expect([7 * 60 + 50, 8 * 60, 8 * 60 + 15].every(inWindow)).toBe(true);
        expect(values(timer, 'Persistent')).toEqual(['false']);
        expect(values(timer, 'RandomizedDelaySec')).toEqual([]);
    });

    test('the service is sandboxed, reads the state folders read-only and holds no credential itself', () => {
        const service = read('dashboard-publish.service');
        expect(values(service, 'EnvironmentFile')).toEqual(['<ENV_FILE>']);
        expect(service).not.toMatch(/^Environment=.*(TOKEN|SECRET|KEY)/m);
        ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=tmpfs', 'PrivateTmp=yes',
            'SystemCallFilter=@system-service', 'Type=oneshot'].forEach((line) => expect(service).toContain(line));
        const readOnly = ['<PAPER_STATE_DIR>', '<WATCH_STATE_DIR>', '<SHADOW_STATE_DIR>', '<DENY_DIR>'];
        expect(values(service, 'BindReadOnlyPaths')).toEqual(readOnly);
        expect(values(service, 'ReadOnlyPaths')).toEqual([readOnly.join(' ')]);
        expect(values(service, 'ReadWritePaths')).toEqual(['<CHECKOUT>']);
        expect(values(service, 'ExecStart')).toEqual(['/usr/bin/env bash <CHECKOUT>/scripts/dashboard/publish.sh']);
        const settings = service.split('\n').filter((l) => !l.startsWith('#')).join('\n');
        expect(settings).not.toMatch(/CapabilityBoundingSet|--dry-run/);
    });
});
