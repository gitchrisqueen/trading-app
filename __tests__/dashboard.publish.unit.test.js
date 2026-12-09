/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

/**
 * The dashboard publisher (issue #533): scripts/dashboard/publish.sh, its three stages (fetch, export, push), in a
 * temporary plain clone of a temporary repository with a local bare origin, on the synthetic exporter inputs. `gh` is
 * a stand-in that records its arguments, so nothing reaches the network. A real (non-dry) run is tested only against
 * the temporary origin, through the test seam DASHBOARD_TEST_ORIGIN. Also the unit templates and the timer windows.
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
const REPO = 'gitchrisqueen/trading-app';
const ISSUE_LINE = `issue view 418 -R ${REPO} --json body`;
const PAGES_LINE = `workflow run pages.yml -R ${REPO} --ref master`;
const LIST_LINE = `run list -R ${REPO} --workflow pages.yml --event workflow_dispatch --branch master ` +
    '--json databaseId,createdAt';
const viewLine = (id) => `run view ${id} -R ${REPO} --json status,conclusion`;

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
 * A gh stand-in that records its arguments. It answers the #418 body, counts pages.yml dispatches (the
 * GH_STUB_DISPATCH_FAIL-th attempt fails, when set), and lists the dispatch runs newest first: two old runs, 100 and
 * 90, that succeeded, then 100 + n for the n-th dispatch, which shows only after GH_STUB_LAG further lists (never, for
 * GH_STUB_LAG=never), and, once a dispatch has run, a run started by someone else, GH_STUB_EXTRA, if set. `run view`
 * answers the n-th dispatch's run from the n-th word of GH_STUB_OUTCOMES (comma separated, default success):
 * success, failure or cancelled have completed; anything else is still in progress.
 */
function ghStub(base, ghLog) {
    const n = path.join(base, 'gh.dispatches');
    const since = path.join(base, 'gh.since');
    const tries = path.join(base, 'gh.tries');
    return `#!/bin/sh
echo "$*" >> '${ghLog}'
n=$(cat '${n}' 2>/dev/null || echo 0)
case "$1 $2" in
    'issue view') printf '%s' '${JSON.stringify({body: fx.ISSUE_BODY})}' ;;
    'workflow run')
        a=$(( $(cat '${tries}' 2>/dev/null || echo 0) + 1 )); echo "$a" > '${tries}'
        [ "\${GH_STUB_DISPATCH_FAIL:-}" = "$a" ] && exit 1
        echo $((n + 1)) > '${n}'; echo 0 > '${since}' ;;
    'run list')
        s=$(( $(cat '${since}' 2>/dev/null || echo 0) + 1 )); echo "$s" > '${since}'
        [ "\${GH_STUB_LAG:-0}" != never ] || n=0
        [ "$n" -eq 0 ] || [ "$s" -gt "\${GH_STUB_LAG:-0}" ] || n=$((n - 1))
        out='{"createdAt":"2026-12-09T08:00:00Z","databaseId":100},{"createdAt":"2026-12-08T20:00:00Z","databaseId":90}'
        [ -z "\${GH_STUB_EXTRA:-}" ] || [ "$n" -eq 0 ] ||
            out="{\\"createdAt\\":\\"2026-12-09T20:01:00Z\\",\\"databaseId\\":$GH_STUB_EXTRA},$out"
        while [ "$n" -gt 0 ]; do out="{\\"createdAt\\":\\"2026-12-09T20:00:00Z\\",\\"databaseId\\":$((100 + n))},$out"
            n=$((n - 1)); done
        printf '[%s]\\n' "$out" ;;
    'run view')
        k=$(($3 - 100)); o=success
        [ "$k" -le 0 ] || o=$(echo "\${GH_STUB_OUTCOMES:-success}" | cut -d, -f"$k")
        case "$o" in
            success | failure | cancelled) printf '{"conclusion":"%s","status":"completed"}\\n' "$o" ;;
            *) printf '{"conclusion":"","status":"in_progress"}\\n' ;;
        esac ;;
esac
`;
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
    fs.writeFileSync(path.join(bin, 'gh'), ghStub(base, ghLog), {mode: 0o755});
    // sleep returns at once and records its argument, so the Pages wait is counted, not waited.
    fs.writeFileSync(path.join(bin, 'sleep'), `#!/bin/sh\necho "$*" >> '${path.join(base, 'sleep.log')}'\n`,
        {mode: 0o755});
    const inputs = path.join(base, 'inputs');
    fs.mkdirSync(inputs, {mode: 0o700});
    const files = fx.writeInputs(inputs, {days: 12});
    const state = path.join(base, 'state');
    return {base, origin, seed, checkout, bin, ghLog, files, state, commit: git(seed, 'rev-parse', 'HEAD')};
}

/** Run one stage from the clone; `env` overrides the configuration (a value of undefined removes it). */
function stage(t, name, env = {}, args = ['--dry-run']) {
    const inherited = Object.assign({}, process.env);
    delete inherited.INVOCATION_ID;
    // The export refuses any variable whose name holds TOKEN, so none comes from the test runner's environment.
    Object.keys(inherited).filter((k) => /token/i.test(k) || k === 'DASHBOARD_EXPORT_ISOLATION')
        .forEach((k) => delete inherited[k]);
    const full = Object.assign(inherited, {
        PATH: `${t.bin}${path.delimiter}${process.env.PATH}`,
        DASHBOARD_REVIEWED_COMMIT: t.commit, DASHBOARD_NODE: process.execPath, DASHBOARD_STATE_DIR: t.state,
        DASHBOARD_PAPER_LEDGER: t.files.paperLedger, DASHBOARD_WATCH_STATUS: t.files.watchStatus,
        DASHBOARD_TESTNET_LOG: t.files.testnetLog, DASHBOARD_DENYLIST: t.files.denylist,
        DASHBOARD_NOW: new Date(t.files.nowMs).toISOString(), GH_TOKEN: '', GITHUB_TOKEN: '',
    }, env);
    Object.keys(env).filter((k) => env[k] === undefined).forEach((k) => delete full[k]);
    const r = spawnSync('bash', [path.join(t.checkout, 'scripts', 'dashboard', 'publish.sh'), '--stage', name]
        .concat(args), {encoding: 'utf8', env: full});
    return {code: r.status, err: r.stderr, alerts: r.stderr.split('\n').filter((l) => l.startsWith('ALERT'))};
}

/** The three stages in order, as the units chain them; stops at the first failure, like OnSuccess=. */
function publish(t, env = {}) {
    let r;
    for (const name of ['fetch', 'export', 'push']) {
        r = Object.assign(stage(t, name, env), {stage: name});
        if (r.code !== 0) {
            break;
        }
    }
    return r;
}

/** A `date` stand-in on PATH that prints `hhmm` (or fails, for null), for the clock path without DASHBOARD_NOW. */
function clockAt(t, hhmm) {
    fs.writeFileSync(path.join(t.bin, 'date'), hhmm === null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho ${hhmm}\n`,
        {mode: 0o755});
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

const remoteRefs = (t) => git(t.base, 'ls-remote', t.origin);
const localData = (t) => spawnSync('git', ['-C', t.checkout, 'rev-parse', '--verify', '--quiet',
    'refs/heads/dashboard-data'], {encoding: 'utf8'}).stdout.trim();
const outFile = (t) => path.join(t.state, 'out', 'dashboard.json');
const ghCalls = (t) => (fs.existsSync(t.ghLog) ? fs.readFileSync(t.ghLog, 'utf8') : '');
const alertOf = (what, next) => `ALERT dashboard | ${what} | ${next}`;
const again = (name) => `then run scripts/dashboard/publish.sh --stage ${name} --dry-run`;
const WINDOW = alertOf('inside the 07:50-08:15 UTC decision window (or no clock), nothing run',
    'run it after 08:15 UTC; the timer runs at 08:35 and 20:35 UTC');

describe('publish.sh, its three stages with --dry-run (#533)', () => {
    test('fetch, export, push: builds the one-file, parentless dashboard-data branch locally, pushes nothing', () => {
        const t = setUp();
        const r = publish(t);
        expect(r.alerts).toEqual([]);
        expect([r.stage, r.code]).toEqual(['push', 0]);
        expect(r.err).toMatch(/dry run, dashboard-data built locally at [0-9a-f]{40} .*nothing pushed; the push would/);
        expect(r.err).toMatch(/lease dashboard-data at absent/);
        expect(fs.readFileSync(path.join(t.state, 'in', 'fetched'), 'utf8')).toBe(`${t.commit}\n`);
        expect(fs.statSync(path.join(t.state, 'in')).mode & 0o777).toBe(0o700);
        const data = localData(t);
        expect(data).toMatch(/^[0-9a-f]{40}$/);
        expect(git(t.checkout, 'ls-tree', '--name-only', data)).toBe('dashboard.json');
        expect(git(t.checkout, 'rev-list', '--count', data)).toBe('1');
        expect(git(t.checkout, 'log', '-1', '--format=%P', data)).toBe('');
        const doc = JSON.parse(git(t.checkout, 'cat-file', 'blob', `${data}:dashboard.json`));
        expect(git(t.checkout, 'cat-file', 'blob', `${data}:dashboard.json`)).toBe(
            fs.readFileSync(outFile(t), 'utf8').trim());
        expect(validateDashboard(doc)).toEqual([]);
        expect(() => assertPublicSafe(doc)).not.toThrow();
        expect(doc.generated_at).toBe(new Date(t.files.nowMs).toISOString().replace('.000', ''));
        expect(doc.futures_t28.checklist.length).toBeGreaterThan(0);
        // Nothing reached the origin, gh was asked only for the issue, and the checkout is clean, at the commit.
        expect(remoteRefs(t)).not.toMatch(/dashboard-data/);
        expect(ghCalls(t)).toBe(`${ISSUE_LINE}\n`);
        expect(git(t.checkout, 'status', '--porcelain')).toBe('');
        expect(git(t.checkout, 'rev-parse', 'HEAD')).toBe(t.commit);
        // A second run replaces the branch (still one commit, never a history of old data) and empties in/ and out/.
        fs.writeFileSync(path.join(t.state, 'out', 'stray'), 'x');
        expect(publish(t).code).toBe(0);
        expect(fs.readdirSync(path.join(t.state, 'out'))).toEqual(['dashboard.json']);
        expect(git(t.checkout, 'rev-list', '--count', localData(t))).toBe('1');
    });

    test('refuses a dirty checkout, before it fetches or exports anything; push refuses it too', () => {
        const t = setUp();
        expect(publish(t).code).toBe(0);
        fs.writeFileSync(path.join(t.checkout, 'stray.txt'), 'x');
        fs.rmSync(t.ghLog);
        const dirty = (name) => alertOf('the checkout has a modified or untracked file', `clean it, ${again(name)}`);
        const r = stage(t, 'fetch');
        expect([r.code, r.alerts]).toEqual([1, [dirty('fetch')]]);
        expect(ghCalls(t)).toBe('');
        // The fetch emptied out/ before it refused: nothing from the earlier run can be pushed.
        expect(fs.existsSync(outFile(t))).toBe(false);
        expect(stage(t, 'push').alerts).toEqual([dirty('push')]);
    });

    test('a refused export gives one ALERT line, exit 1, no out/dashboard.json, and the push then refuses', () => {
        const t = setUp();
        expect(stage(t, 'fetch').code).toBe(0);
        // "carry" is in every export, so a denylist that holds it refuses the export.
        fs.writeFileSync(t.files.denylist, `${sha256('carry')}\n`);
        const r = stage(t, 'export');
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual([alertOf('export refused (exit 1), nothing published', 'read the dashboard export ' +
            `line above, fix the input or the denylist, ${again('export')}`)]);
        expect(r.err).toMatch(/dashboard export: refused, nothing written: not public-safe: denied at/);
        expect(fs.readdirSync(path.join(t.state, 'out'))).toEqual([]);
        const p = stage(t, 'push');
        expect([p.code, p.alerts]).toEqual([1, [alertOf("out/dashboard.json is missing or older than this run's " +
            'fetch, nothing pushed', `run the fetch and export stages, ${again('push')}`)]]);
        expect(localData(t)).toBe('');
        // An empty denylist is a usage error of the exporter (exit 2): refused the same way.
        fs.writeFileSync(t.files.denylist, '# no terms\n');
        expect(stage(t, 'export').alerts).toEqual(
            [expect.stringMatching(/^ALERT dashboard \| export refused \(exit 2\)/)]);
    });

    test('refuses data older than 13 hours, and writes no out/dashboard.json', () => {
        const generatedAt = JSON.parse(fs.readFileSync(SAMPLE, 'utf8')).generated_at;
        // The sample's own generated_at, with sources fresh at the clock: only the clock check can refuse it.
        const t = setUp(fakeExport(`(doc, now) => { ${FRESH}; }`));
        const at = (hours) => new Date(Date.parse(generatedAt) + hours * 3600e3).toISOString();
        expect(stage(t, 'fetch').code).toBe(0);
        expect(stage(t, 'export', {DASHBOARD_NOW: at(13)}).code).toBe(0);
        const r = stage(t, 'export', {DASHBOARD_NOW: at(13 + 1 / 60)});
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual([expect.stringMatching(
            /^ALERT dashboard \| the export's generated_at is older than 13 hours \(46860 s\), nothing published \|/)]);
        expect(fs.readdirSync(path.join(t.state, 'out'))).toEqual([]);
    });

    test('every stage refuses a start in the 07:50-08:15 UTC decision window, before anything else', () => {
        const t = setUp();
        const day = Math.floor(t.files.nowMs / 864e5) * 864e5;
        const at = (h, m) => new Date(day + (h * 60 + m) * 60e3).toISOString();
        ['fetch', 'export', 'push'].forEach((name) => {
            [[7, 50], [8, 0], [8, 15]].forEach(([h, m]) => {
                // Even with no other setting: the window is the first check after the arguments.
                const r = stage(t, name, {DASHBOARD_NOW: at(h, m), DASHBOARD_REVIEWED_COMMIT: undefined});
                expect([r.code, r.alerts]).toEqual([1, [WINDOW]]);
            });
            expect(stage(t, name, {DASHBOARD_NOW: at(8, 16), DASHBOARD_REVIEWED_COMMIT: ''}).alerts).toEqual(
                [expect.stringMatching(/^ALERT dashboard \| DASHBOARD_REVIEWED_COMMIT is not a 40-hex commit/)]);
        });
        expect(ghCalls(t)).toBe('');
        expect(fs.existsSync(t.state)).toBe(false);
    });

    test('reads the window from date -u without DASHBOARD_NOW, and fails closed when it cannot', () => {
        const t = setUp();
        ['0750', '0800', '0815', null, 'xx'].forEach((hhmm) => {
            clockAt(t, hhmm);
            ['fetch', 'export', 'push'].forEach((name) => {
                const r = stage(t, name, {DASHBOARD_NOW: undefined});
                expect([r.code, r.alerts]).toEqual([1, [WINDOW]]);
            });
        });
        expect(ghCalls(t)).toBe('');
        clockAt(t, '0816');
        expect(stage(t, 'fetch', {DASHBOARD_NOW: undefined}).code).toBe(0);
        clockAt(t, '0749');
        expect(stage(t, 'fetch', {DASHBOARD_NOW: undefined}).code).toBe(0);
    });

    test('refuses stale sources behind a fresh generated_at, and writes no out/dashboard.json', () => {
        const t = setUp();
        expect(stage(t, 'fetch').code).toBe(0);
        // Four hours later the watcher, which runs hourly, has not written its status for 4 h 20 min.
        const later = t.files.nowMs + 4 * 3600e3;
        let r = stage(t, 'export', {DASHBOARD_NOW: new Date(later).toISOString()});
        expect(r.code).toBe(1);
        expect(r.alerts).toEqual([alertOf('the carry watcher status is older than 3 hours, nothing published',
            `check that the carry runner and its watcher are running, ${again('export')}`)]);
        expect(fs.readdirSync(path.join(t.state, 'out'))).toEqual([]);
        // A day and more later, with a fresh watcher status: the running paper test wrote no ledger record in 26 h.
        const muchLater = t.files.nowMs + 27 * 3600e3;
        fs.writeFileSync(t.files.watchStatus, JSON.stringify(fx.watchStatus(muchLater)));
        r = stage(t, 'export', {DASHBOARD_NOW: new Date(muchLater).toISOString()});
        expect(r.alerts).toEqual([expect.stringMatching(
            /^ALERT dashboard \| the carry paper ledger has no record in 26 hours, nothing published \|/)]);
        expect(fs.existsSync(outFile(t))).toBe(false);
    });

    test('a running paper test needs a watcher status; a stopped, ended or waiting one does not', () => {
        const nowIso = '2026-12-20T20:35:00Z';
        const run = (edit) => {
            const t = setUp(fakeExport(`(doc, now) => { doc.generated_at = iso(now); ${FRESH}; ${edit}; }`));
            const r = publish(t, {DASHBOARD_NOW: nowIso});
            return Object.assign(r, {data: localData(t)});
        };
        const unread = run('delete doc.carry_paper.watcher.checked_at');
        expect([unread.stage, unread.code]).toEqual(['export', 1]);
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
            expect([idle.stage, idle.code]).toEqual(['push', 0]);
            expect(idle.data).toMatch(/^[0-9a-f]{40}$/);
        });
    });

    test('leases the remote dashboard-data as last fetched, pruned when it is deleted', () => {
        const t = setUp();
        git(t.seed, 'push', '--quiet', t.origin, 'HEAD:refs/heads/dashboard-data');
        let r = publish(t);
        expect(r.code).toBe(0);
        expect(r.err).toContain(`lease dashboard-data at ${t.commit}`);
        git(t.seed, 'push', '--quiet', t.origin, ':refs/heads/dashboard-data');
        r = publish(t);
        expect(r.code).toBe(0);
        expect(r.err).toContain('lease dashboard-data at absent');
    });

    test('runs only a commit on origin/master, and checks its settings', () => {
        const t = setUp();
        const r = stage(t, 'fetch', {DASHBOARD_REVIEWED_COMMIT: 'f'.repeat(40)});
        expect([r.code, r.alerts]).toEqual([1, [alertOf('DASHBOARD_REVIEWED_COMMIT is not on origin/master',
            'set a merged, reviewed commit')]]);
        expect(ghCalls(t)).toBe('');
        expect(stage(t, 'fetch', {DASHBOARD_REVIEWED_COMMIT: 'HEAD'}).alerts).toEqual(
            [expect.stringMatching(/^ALERT dashboard \| DASHBOARD_REVIEWED_COMMIT is not a 40-hex commit/)]);
        expect(stage(t, 'export', {DASHBOARD_DENYLIST: ''}).alerts).toEqual(
            [expect.stringMatching(/^ALERT dashboard \| DASHBOARD_DENYLIST is not set/)]);
        expect(stage(t, 'fetch', {DASHBOARD_STATE_DIR: 'state'}).alerts).toEqual(
            [expect.stringMatching(/^ALERT dashboard \| DASHBOARD_STATE_DIR is not an absolute path/)]);
        // The fetch and push stages need none of the export's inputs.
        expect(stage(t, 'fetch', {DASHBOARD_DENYLIST: undefined, DASHBOARD_PAPER_LEDGER: undefined}).code).toBe(0);
        ['', '--now', 'export'].forEach((a) => expect(stage(t, 'fetch', {}, ['--dry-run', a]).code).toBe(2));
        const bad = spawnSync('bash', [path.join(t.checkout, 'scripts', 'dashboard', 'publish.sh'), '--dry-run'],
            {encoding: 'utf8'});
        expect(bad.status).toBe(2);
        expect(bad.stderr).toBe('usage: scripts/dashboard/publish.sh --stage fetch|export|push [--dry-run]\n');
        expect(stage(t, 'all').code).toBe(2);
    });
});

describe('the push stage refuses what this run did not export (#533)', () => {
    test('a missing or stale out/dashboard.json, an old fetch, or a moved checkout stops it', () => {
        const t = setUp();
        expect(stage(t, 'fetch').code).toBe(0);
        const stale = alertOf("out/dashboard.json is missing or older than this run's fetch, nothing pushed",
            `run the fetch and export stages, ${again('push')}`);
        expect(stage(t, 'push').alerts).toEqual([stale]);
        expect(stage(t, 'export').code).toBe(0);
        // Written before this run's fetch: an export from an earlier run.
        const old = new Date(Date.now() - 120e3);
        fs.utimesSync(outFile(t), old, old);
        expect(stage(t, 'push').alerts).toEqual([stale]);
        // A fetch more than an hour old, with an export after it.
        const older = new Date(Date.now() - 61 * 60e3);
        fs.utimesSync(path.join(t.state, 'in', 'fetched'), older, older);
        fs.utimesSync(outFile(t), new Date(), new Date());
        expect(stage(t, 'push').alerts).toEqual([alertOf("this run's fetch is more than an hour old, nothing pushed",
            `run the fetch and export stages, ${again('push')}`)]);
        // The checkout no longer at the reviewed commit (or in/fetched for another commit).
        fs.utimesSync(path.join(t.state, 'in', 'fetched'), new Date(), new Date());
        fs.utimesSync(outFile(t), new Date(Date.now() + 1000), new Date(Date.now() + 1000));
        git(t.checkout, 'checkout', '--quiet', '--detach', 'HEAD');
        fs.writeFileSync(path.join(t.state, 'in', 'fetched'), `${'e'.repeat(40)}\n`);
        expect(stage(t, 'push').alerts).toEqual([alertOf(
            'the checkout or in/fetched is not at DASHBOARD_REVIEWED_COMMIT, nothing run',
            `run the fetch stage, ${again('push')}`)]);
        expect(localData(t)).toBe('');
    });

    test('a .git/config key outside the allowlist ([filter], [include], a URL rewrite) stops fetch and push', () => {
        const t = setUp();
        expect(publish(t).code).toBe(0);
        const cfg = path.join(t.checkout, '.git', 'config');
        const clean = fs.readFileSync(cfg, 'utf8');
        const refusal = alertOf("the checkout's .git/config holds a key outside the allowlist, nothing run",
            'clone the repository afresh');
        ['[filter "x"]\n\tclean = sh -c true\n', '[include]\n\tpath = /tmp/x\n', '[url "/tmp/x"]\n\tinsteadOf = o\n',
            '[core]\n\tsshCommand = true\n', '[remote "origin"]\n\tpushurl = /tmp/x\n', '[http]\n\tproxy = x\n',
            '[credential]\n\thelper = store\n'].forEach((planted) => {
            fs.writeFileSync(cfg, clean + planted);
            fs.rmSync(t.ghLog, {force: true});
            expect(stage(t, 'push').alerts).toEqual([refusal]);
            expect(stage(t, 'fetch').alerts).toEqual([refusal]);
            expect(ghCalls(t)).toBe('');
        });
        fs.writeFileSync(cfg, clean);
        expect(publish(t).code).toBe(0);
    });
});

describe('a real (non-dry) run, against a temporary origin only (#533, #557)', () => {
    // The origin check accepts DASHBOARD_TEST_ORIGIN instead of GitHub only outside systemd (no INVOCATION_ID).
    const real = (t, extra = {}) => Object.assign({DASHBOARD_TEST_ORIGIN: t.origin, GH_TOKEN: 'test-token',
        DASHBOARD_NOW: undefined}, extra);

    test('the push stage writes exactly one new ref, refs/heads/dashboard-data, then starts pages.yml', () => {
        const t = setUp();
        clockAt(t, '1200');
        const before = remoteRefs(t);
        expect(stage(t, 'fetch', real(t), []).code).toBe(0);
        // The export cannot run for real here: the clone is writable (see the next test). Its dry run is the same
        // code without that check.
        expect(stage(t, 'export').code).toBe(0);
        const r = stage(t, 'push', real(t), []);
        expect(r.alerts).toEqual([]);
        expect(r.code).toBe(0);
        const after = remoteRefs(t);
        const added = after.split('\n').filter((l) => !before.split('\n').includes(l));
        expect(added).toHaveLength(1);
        expect(added[0]).toMatch(/^[0-9a-f]{40}\trefs\/heads\/dashboard-data$/);
        expect(before.split('\n').every((l) => after.split('\n').includes(l))).toBe(true);
        const pushed = added[0].split('\t')[0];
        expect(git(t.base, '--git-dir', t.origin, 'rev-parse', `${pushed}:dashboard.json`)).toBe(
            git(t.base, 'hash-object', outFile(t)));
        expect(git(t.base, '--git-dir', t.origin, 'rev-list', '--count', pushed)).toBe('1');
        expect(r.err).toContain(`on dashboard-data at ${pushed}`);
        // The newest run before the dispatch, the dispatch, then that run found by id and read until it succeeded.
        expect(ghCalls(t)).toBe(`${ISSUE_LINE}\n${LIST_LINE}\n${PAGES_LINE}\n${LIST_LINE}\n${viewLine(101)}\n`);
        expect(r.err).toContain('dashboard: Pages run 101 deployed');
    });

    test('the export refuses a real run where it can write the checkout: its sandbox is not in force', () => {
        const t = setUp();
        clockAt(t, '1200');
        expect(stage(t, 'fetch', real(t), []).code).toBe(0);
        const noSandbox = alertOf("the export can write the checkout or in/, or reach its user's other files and " +
            'processes, nothing run', 'it is isolated from the bus and network only: run it under its own account as ' +
            'site/README.md says');
        // Each sign alone refuses: only the checkout, only its .git or only in/ writable (with a home that has no
        // .config and a process table with no other process), a visible home .config, and another process whose
        // environment or root is readable (with all three read only). DASHBOARD_TEST_PROC stands in for /proc.
        const home = path.join(t.base, 'home');
        fs.mkdirSync(home);
        const noProc = path.join(t.base, 'proc-empty');
        fs.mkdirSync(noProc);
        const oneProc = path.join(t.base, 'proc-one');
        fs.mkdirSync(path.join(oneProc, '4242'), {recursive: true});
        const isolated = {GH_TOKEN: '', HOME: home, DASHBOARD_TEST_PROC: noProc};
        const readOnly = [t.checkout, path.join(t.checkout, '.git'), path.join(t.state, 'in')];
        const lock = (paths) => readOnly.forEach((p) => fs.chmodSync(p, paths.includes(p) ? 0o555 : 0o755));
        try {
            readOnly.forEach((writable) => {
                lock(readOnly.filter((p) => p !== writable));
                const r = stage(t, 'export', real(t, isolated), []);
                expect([r.code, r.alerts]).toEqual([1, [noSandbox]]);
            });
            lock(readOnly);
            // Another process with a readable environment, then one with only a readable root.
            fs.writeFileSync(path.join(oneProc, '4242', 'environ'), '');
            expect(stage(t, 'export', real(t, {...isolated, DASHBOARD_TEST_PROC: oneProc}), []).alerts)
                .toEqual([noSandbox]);
            fs.rmSync(path.join(oneProc, '4242', 'environ'));
            fs.mkdirSync(path.join(oneProc, '4242', 'root'));
            expect(stage(t, 'export', real(t, {...isolated, DASHBOARD_TEST_PROC: oneProc}), []).alerts)
                .toEqual([noSandbox]);
            // The real /proc: this test's own process is another process of the same user.
            expect(stage(t, 'export', real(t, {...isolated, DASHBOARD_TEST_PROC: undefined}), []).alerts)
                .toEqual([noSandbox]);
            // The test seam fails closed inside systemd.
            expect(stage(t, 'export', real(t, {...isolated, INVOCATION_ID: 'x'}), []).alerts).toEqual([noSandbox]);
            fs.mkdirSync(path.join(home, '.config'));
            expect(stage(t, 'export', real(t, isolated), []).alerts).toEqual([noSandbox]);
        } finally {
            lock([]);
        }
        expect(fs.readdirSync(path.join(t.state, 'out'))).toEqual([]);
        // A token in the export stage's environment is refused too.
        expect(stage(t, 'export', {GITHUB_TOKEN: 'x'}).alerts).toEqual([alertOf(
            'a GitHub token is set in the export stage, nothing run', 'remove the token source from the export unit')]);
    });

    test('the export stage runs no git, so a clone owned by another account (git refuses it) still exports', () => {
        const t = setUp();
        expect(stage(t, 'fetch').code).toBe(0);
        // A git that refuses everything, as git does for a repository owned by another account.
        const noGit = path.join(t.base, 'nogit');
        fs.mkdirSync(noGit);
        const marker = path.join(t.base, 'git-called');
        fs.writeFileSync(path.join(noGit, 'git'), `#!/bin/sh\ntouch '${marker}'\n` +
            "echo 'fatal: detected dubious ownership in repository' >&2\nexit 128\n", {mode: 0o755});
        const r = stage(t, 'export', {PATH: `${noGit}${path.delimiter}${t.bin}${path.delimiter}${process.env.PATH}`});
        expect([r.code, r.alerts]).toEqual([0, []]);
        expect(fs.existsSync(outFile(t))).toBe(true);
        expect(fs.existsSync(marker)).toBe(false);
        // HEAD moved away from the reviewed commit is still caught without git.
        fs.writeFileSync(path.join(t.checkout, '.git', 'HEAD'), 'ref: refs/heads/master\n');
        expect(stage(t, 'export').alerts).toEqual([alertOf(
            'the checkout or in/fetched is not at DASHBOARD_REVIEWED_COMMIT, nothing run',
            `run the fetch stage, ${again('export')}`)]);
    });

    test('a symlink for out/dashboard.json or out/ is never pushed, and the export never leaves one', () => {
        const t = setUp();
        clockAt(t, '1200');
        const refused = alertOf("out/dashboard.json is missing or older than this run's fetch, nothing pushed",
            `run the fetch and export stages, ${again('push')}`);
        const out = path.join(t.state, 'out');
        // The file a hostile export would point at: newer than this run's fetch, readable by the push stage.
        const target = path.join(t.state, 'in', 'issue418.json');
        [() => {
            fs.rmSync(outFile(t));
            fs.symlinkSync(target, outFile(t));
        }, () => {
            const elsewhere = path.join(t.base, 'elsewhere');
            fs.mkdirSync(elsewhere);
            fs.copyFileSync(target, path.join(elsewhere, 'dashboard.json'));
            fs.rmSync(out, {recursive: true});
            fs.symlinkSync(elsewhere, out);
        }].forEach((plant) => {
            expect(stage(t, 'fetch', real(t), []).code).toBe(0);
            expect(stage(t, 'export').code).toBe(0);
            plant();
            const later = new Date(Date.now() + 5000);
            fs.utimesSync(target, later, later);
            fs.rmSync(t.ghLog, {force: true});
            const r = stage(t, 'push', real(t), []);
            expect([r.code, r.alerts]).toEqual([1, [refused]]);
            expect(remoteRefs(t)).not.toMatch(/dashboard-data/);
            expect(ghCalls(t)).toBe('');
            if (fs.lstatSync(out).isSymbolicLink()) {
                fs.rmSync(out);
                fs.rmSync(path.join(t.base, 'elsewhere'), {recursive: true});
            }
        });
        // An exporter that writes a symlink at --out: the export refuses and leaves nothing in out/.
        const s = setUp(`require('fs').symlinkSync(${JSON.stringify(SAMPLE)}, ` +
            "process.argv[process.argv.indexOf('--out') + 1]);");
        expect(stage(s, 'fetch').code).toBe(0);
        const r = stage(s, 'export');
        expect([r.code, r.alerts]).toEqual([1, [alertOf('the export wrote a symlink or not a regular file, nothing ' +
            'published', `check out/, ${again('export')}`)]]);
        expect(fs.readdirSync(path.join(s.state, 'out'))).toEqual([]);
    });

    test('refuses another origin, the test seam inside systemd, a separate push URL, or no token', () => {
        const t = setUp();
        clockAt(t, '1200');
        const origin = (url) => alertOf(`origin is not ${url}`, 'clone the repository afresh');
        expect(stage(t, 'fetch', real(t, {DASHBOARD_TEST_ORIGIN: undefined}), []).alerts).toEqual(
            [origin(`https://github.com/${REPO}`)]);
        expect(stage(t, 'fetch', real(t, {INVOCATION_ID: 'x'}), []).alerts).toEqual([alertOf(
            'DASHBOARD_TEST_ORIGIN is set in a systemd unit, nothing run', 'remove it from the EnvironmentFile')]);
        expect(stage(t, 'fetch', real(t, {DASHBOARD_TEST_ORIGIN: `${t.origin}x`}), []).alerts).toEqual(
            [origin(`${t.origin}x`)]);
        expect(stage(t, 'fetch', real(t, {GH_TOKEN: ''}), []).alerts).toEqual([alertOf('GH_TOKEN is not set',
            `check the unit's token source, ${again('fetch')}`)]);
        expect(stage(t, 'fetch', real(t, {DASHBOARD_NOW: '2026-12-20T12:00:00Z'}), []).alerts).toEqual(
            [alertOf('DASHBOARD_NOW is set outside --dry-run', 'remove it from the environment')]);
        git(t.checkout, 'remote', 'set-url', '--push', 'origin', `${t.origin}x`);
        expect(stage(t, 'fetch', real(t), []).alerts).toEqual([expect.stringMatching(
            /^ALERT dashboard \| the checkout's \.git\/config holds a key outside the allowlist/)]);
        expect(ghCalls(t)).toBe('');
        expect(remoteRefs(t)).not.toMatch(/dashboard-data/);
    });
});

describe('the push stage waits for its Pages run, and dispatches one fresh run at most (#533)', () => {
    /** Fetch (real), export (dry: the clone is writable), then a real push with the gh stand-in's scenario `env`. */
    const realPush = (env = {}) => {
        const t = setUp();
        clockAt(t, '1200');
        const real = Object.assign({DASHBOARD_TEST_ORIGIN: t.origin, GH_TOKEN: 'test-token', DASHBOARD_NOW: undefined},
            env);
        expect(stage(t, 'fetch', real, []).code).toBe(0);
        expect(stage(t, 'export').code).toBe(0);
        const r = stage(t, 'push', real, []);
        const calls = ghCalls(t).split('\n').filter((l) => l && l !== ISSUE_LINE);
        const sleepLog = path.join(t.base, 'sleep.log');
        const sleeps = fs.existsSync(sleepLog) ? fs.readFileSync(sleepLog, 'utf8').trim().split('\n') : [];
        return Object.assign(r, {t, calls, sleeps,
            dispatches: calls.filter((l) => l === PAGES_LINE).length,
            views: calls.filter((l) => l.startsWith('run view ')).map((l) => Number(l.split(' ')[2]))});
    };
    const twice = (a, b) => alertOf(`the Pages deploy failed twice (runs ${a}, ${b}), the data branch is pushed but ` +
        'the site may be stale', 'read both runs in Actions, Pages, then start one by hand: Run workflow on master');
    const published = /^dashboard: published dashboard\.json \(blob [0-9a-f]{40}\) on dashboard-data at [0-9a-f]{40}$/m;

    test('success the first time: one dispatch, its run read once, then the published line', () => {
        const r = realPush();
        expect(r.alerts).toEqual([]);
        expect(r.code).toBe(0);
        expect(r.dispatches).toBe(1);
        expect(r.views).toEqual([101]);
        expect(r.sleeps).toEqual(['15']);
        expect(r.err).toMatch(published);
        expect(remoteRefs(r.t)).toMatch(/\trefs\/heads\/dashboard-data$/m);
    });

    test.each(['failure', 'cancelled'])('the first run ends %s, the second succeeds: exactly two dispatches', (end) => {
        const r = realPush({GH_STUB_OUTCOMES: `${end},success`});
        expect(r.alerts).toEqual([]);
        expect(r.code).toBe(0);
        expect(r.dispatches).toBe(2);
        expect(r.views).toEqual([101, 102]);
        expect(r.err).toContain('dashboard: Pages run 101 did not deploy; starting one fresh run');
        expect(r.err).toContain('dashboard: Pages run 102 deployed');
        expect(r.err).toMatch(published);
    });

    test('both runs fail: one ALERT naming both, exit 1, exactly two dispatches, never a rerun', () => {
        const r = realPush({GH_STUB_OUTCOMES: 'failure,failure'});
        expect(r.alerts).toEqual([twice(101, 102)]);
        expect(r.code).toBe(1);
        expect(r.dispatches).toBe(2);
        expect(r.views).toEqual([101, 102]);
        expect(r.calls.filter((l) => !/^run (list|view) /.test(l) && l !== PAGES_LINE)).toEqual([]);
        expect(r.err).not.toMatch(published);
    });

    test('a run that does not finish is left after 40 polls 15 s apart; two that never finish end in the ALERT', () => {
        const one = realPush({GH_STUB_OUTCOMES: 'pending,success'});
        expect(one.alerts).toEqual([]);
        expect(one.code).toBe(0);
        expect(one.dispatches).toBe(2);
        expect(one.views).toEqual(Array(40).fill(101).concat([102]));
        expect(one.sleeps).toEqual(Array(41).fill('15'));
        const both = realPush({GH_STUB_OUTCOMES: 'pending,pending'});
        expect(both.alerts).toEqual([twice(101, 102)]);
        expect(both.code).toBe(1);
        expect(both.dispatches).toBe(2);
        expect(both.sleeps).toEqual(Array(80).fill('15'));
        // A run that never shows in the list is not found: the same bound, named "none".
        const unseen = realPush({GH_STUB_LAG: 'never'});
        expect(unseen.alerts).toEqual([twice('none', 'none')]);
        expect(unseen.dispatches).toBe(2);
        expect(unseen.views).toEqual([]);
        expect(unseen.sleeps).toHaveLength(80);
    });

    test('the run waited for is newer than the newest run listed before its dispatch, never an older one', () => {
        // The new run shows only on the fourth list after its dispatch; until then the newest listed is old run 100,
        // which succeeded. The second dispatch's baseline is the first run, 101, so it is never taken for the second.
        const r = realPush({GH_STUB_LAG: '3', GH_STUB_OUTCOMES: 'failure,success'});
        expect(r.alerts).toEqual([]);
        expect(r.code).toBe(0);
        expect(r.views).toEqual([101, 102]);
        expect(r.calls.slice(0, 7)).toEqual([LIST_LINE, PAGES_LINE, LIST_LINE, LIST_LINE, LIST_LINE, LIST_LINE,
            viewLine(101)]);
        expect(r.sleeps).toHaveLength(8);
        // Two new runs (another dispatch landed too, 150, which never finishes): the first one after the baseline.
        const two = realPush({GH_STUB_EXTRA: '150', GH_STUB_OUTCOMES: 'success,pending'});
        expect(two.calls.slice(0, 3)).toEqual([LIST_LINE, PAGES_LINE, LIST_LINE]);
        expect(two.views).toEqual([101]);
        expect(two.code).toBe(0);
    });

    test('a dispatch that does not start counts as a failed run, and gets the one fresh dispatch', () => {
        const once = realPush({GH_STUB_DISPATCH_FAIL: '1'});
        expect(once.alerts).toEqual([]);
        expect(once.code).toBe(0);
        expect(once.calls.filter((l) => l === PAGES_LINE)).toHaveLength(2);
        expect(once.views).toEqual([101]);
        expect(once.err).toContain('dashboard: Pages run none did not deploy; starting one fresh run');
    });

    test('--dry-run lists, starts and waits for nothing', () => {
        const t = setUp();
        expect(publish(t).code).toBe(0);
        expect(ghCalls(t)).toBe(`${ISSUE_LINE}\n`);
        expect(fs.existsSync(path.join(t.base, 'sleep.log'))).toBe(false);
    });
});

describe('the acknowledged-risk switch of the export self-check (ruling 297)', () => {
    const SWITCH = 'not-in-force-accepted-ruling-297';
    const WARN = "WARN dashboard | export isolation is not in force (ruling 297): it runs with its user's files and " +
        'processes visible';
    const NO_SANDBOX = alertOf("the export can write the checkout or in/, or reach its user's other files and " +
        'processes, nothing run', 'it is isolated from the bus and network only: run it under its own account as ' +
        'site/README.md says');
    const TOKEN_SET = alertOf('a GitHub token is set in the export stage, nothing run',
        'remove the token source from the export unit');
    const usage = (name) => alertOf(`DASHBOARD_EXPORT_ISOLATION is set in the ${name} stage, nothing run`,
        `set it only in the export unit's own EnvironmentFile, ${again(name)}`);
    const BAD_VALUE = alertOf('DASHBOARD_EXPORT_ISOLATION is not the value ruling 297 names, nothing run',
        `set it to ${SWITCH} in the export unit's own EnvironmentFile, or remove it, ${again('export')}`);
    // A real export: no DASHBOARD_NOW and no token. The stand-in exporter marks its start on standard error and dates
    // the sources by the real clock, since a real run passes no --now.
    const realExport = (t, extra = {}) => stage(t, 'export', Object.assign({DASHBOARD_NOW: undefined}, extra), []);
    const marked = () => setUp(fakeExport(`(doc, now) => { doc.generated_at = iso(now); ${FRESH}; }`)
        .replace("Date.parse(arg('--now'))", "(process.argv.includes('--now') ? Date.parse(arg('--now')) : Date.now())")
        .replace(/^/, "process.stderr.write('exporter started\\n');\n"));
    const fetched = (t) => {
        clockAt(t, '1200');
        expect(stage(t, 'fetch', {DASHBOARD_TEST_ORIGIN: t.origin, GH_TOKEN: 'test-token', DASHBOARD_NOW: undefined},
            []).code).toBe(0);
        return t;
    };
    const warnings = (r) => r.err.split('\n').filter((l) => /^WARN\b|ruling 297/.test(l));

    test('unset (or empty), a real export where the sandbox is not in force still refuses, as before', () => {
        const t = fetched(marked());
        [{}, {DASHBOARD_EXPORT_ISOLATION: ''}].forEach((env) => {
            const r = realExport(t, env);
            expect([r.code, r.alerts, warnings(r)]).toEqual([1, [NO_SANDBOX], []]);
            expect(r.err).not.toContain('exporter started');
        });
        expect(fs.readdirSync(path.join(t.state, 'out'))).toEqual([]);
    });

    test('the exact value: one WARN line before the exporter starts, then the real export runs', () => {
        const t = fetched(marked());
        // The checkout is writable and the real /proc shows this test's process: both refuse without the switch.
        const r = realExport(t, {DASHBOARD_EXPORT_ISOLATION: SWITCH});
        expect([r.code, r.alerts, warnings(r)]).toEqual([0, [], [WARN]]);
        const lines = r.err.split('\n');
        expect(lines.indexOf(WARN)).toBeLessThan(lines.indexOf('exporter started'));
        expect(lines.indexOf(WARN)).toBeGreaterThanOrEqual(0);
        expect(fs.existsSync(outFile(t))).toBe(true);
        // Every run, the dry run too, and the line never names a path.
        const d = stage(t, 'export', {DASHBOARD_EXPORT_ISOLATION: SWITCH});
        expect([d.code, d.alerts, warnings(d)]).toEqual([0, [], [WARN]]);
        expect(WARN).not.toMatch(/\/|ALERT/);
    });

    test('any other non-empty value is a usage error: one ALERT, exit 2, no export', () => {
        const t = fetched(marked());
        [`${SWITCH} `, 'not-in-force-accepted', 'yes', '1', SWITCH.toUpperCase()].forEach((value) => {
            [[], ['--dry-run']].forEach((args) => {
                const r = stage(t, 'export', {DASHBOARD_EXPORT_ISOLATION: value, DASHBOARD_NOW: args.length ?
                    new Date(t.files.nowMs).toISOString() : undefined}, args);
                expect([r.code, r.alerts, warnings(r).filter((l) => l.startsWith('WARN'))])
                    .toEqual([2, [BAD_VALUE], []]);
                expect(r.err).not.toContain('exporter started');
            });
        });
        expect(fs.readdirSync(path.join(t.state, 'out'))).toEqual([]);
    });

    test('the switch never lets a token through: GH_TOKEN, GITHUB_TOKEN or any *TOKEN* variable still refuses', () => {
        const t = fetched(marked());
        const named = (name) => alertOf(`${name} is set in the export stage, nothing run`,
            `remove it from the export unit's environment, ${again('export')}`);
        [[{GH_TOKEN: 'x'}, TOKEN_SET], [{GITHUB_TOKEN: 'x'}, TOKEN_SET], [{NPM_TOKEN: 'x'}, named('NPM_TOKEN')],
            [{my_Token_file: 'x'}, named('my_Token_file')]].forEach(([env, alert]) => {
            [true, false].forEach((withSwitch) => {
                const sw = withSwitch ? {DASHBOARD_EXPORT_ISOLATION: SWITCH} : {};
                const r = realExport(t, Object.assign({}, sw, env));
                expect([r.code, r.alerts, warnings(r)]).toEqual([1, [alert], []]);
                expect(r.err).not.toContain('exporter started');
                // The dry run refuses it too.
                expect(stage(t, 'export', Object.assign({}, sw, env)).alerts).toEqual([alert]);
            });
        });
        // An empty one holds nothing, and is no refusal.
        expect(realExport(t, {DASHBOARD_EXPORT_ISOLATION: SWITCH, NPM_TOKEN: '', GH_TOKEN: ''}).code).toBe(0);
        // The refusal names the variable, never its value.
        const r = realExport(t, {DASHBOARD_EXPORT_ISOLATION: SWITCH, SOME_TOKEN: 'value-not-printed'});
        expect(r.err).not.toContain('value-not-printed');
    });

    test('the fetch and push stages refuse the switch as a usage error, whatever its value, before anything runs',
        () => {
        const t = fetched(marked());
        expect(stage(t, 'export').code).toBe(0);
        fs.rmSync(t.ghLog, {force: true});
        const before = remoteRefs(t);
        ['fetch', 'push'].forEach((name) => {
            [SWITCH, 'yes'].forEach((value) => {
                [[], ['--dry-run']].forEach((args) => {
                    const env = {DASHBOARD_EXPORT_ISOLATION: value, DASHBOARD_TEST_ORIGIN: t.origin,
                        GH_TOKEN: args.length ? '' : 'test-token', DASHBOARD_NOW: args.length ?
                            new Date(t.files.nowMs).toISOString() : undefined};
                    const r = stage(t, name, env, args);
                    expect([r.code, r.alerts, warnings(r).filter((l) => l.startsWith('WARN'))])
                        .toEqual([2, [usage(name)], []]);
                });
            });
        });
        expect(ghCalls(t)).toBe('');
        expect(localData(t)).toBe('');
        expect(remoteRefs(t)).toBe(before);
        expect(fs.existsSync(outFile(t))).toBe(true);
    });
});

describe('what a real run may write to, and where the credential and node may be (#533, ruling 292)', () => {
    // The publisher runs with a credential that can write to more than this repository, so what it can write is
    // pinned here, as text: the script takes no ref, repository or workflow from its input or environment. Update a
    // pinned literal if you only reformat its line; never loosen a check to make a new write path pass.
    const raw = fs.readFileSync(PUBLISH, 'utf8').split('\n');

    // The shell lines: every line except comments and the JavaScript inside a `node -e '...'` argument. That
    // argument opens at a line ending in -e ' and closes at the next single quote (JavaScript in a single-quoted
    // shell word cannot contain one); the text after that quote is shell again. `fn` is the top-level function
    // each shell line is in.
    const shell = [];
    const js = [];
    const fnOf = [];
    let inNode = false;
    let fn = '';
    raw.forEach((line) => {
        const open = /^([a-z_]+)\(\) \{$/.exec(line);
        if (open) {
            fn = open[1];
        }
        if (inNode) {
            const close = line.indexOf("'");
            if (close < 0) {
                js.push(line);
                return;
            }
            inNode = false;
            js.push(line.slice(0, close));
            shell.push(line.slice(close + 1));
            fnOf.push(fn);
            return;
        }
        if (/^\s*#/.test(line)) {
            return;
        }
        if (/-e '$/.test(line)) {
            inNode = true;
        }
        shell.push(line);
        fnOf.push(fn);
        if (line === '}') {
            fn = '';
        }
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

    // The wrappers, pinned exactly. g never has the credential; gt, which runs only the push, does. Both run git with
    // no system or global configuration, no hook, no fsmonitor, no prompt and no redirect.
    const WRAPPERS = [
        'g() { env -u GH_TOKEN -u GITHUB_TOKEN GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 ' +
            'GIT_CONFIG_GLOBAL=/dev/null \\',
        'git -C "$root" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c http.followRedirects=false "$@"; }',
        'gt() { GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \\',
        'git -C "$root" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c http.followRedirects=false "$@"; }',
        'gh() { GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 command "$gh_bin" "$@"; }',
    ];
    const isWrapper = (l) => WRAPPERS.includes(l.trim());

    // Ways to spell or reach a command that the name scans below cannot see, on the raw shell lines outside the
    // wrappers: a word split by an empty quote pair or by a backslash outside single quotes, ANSI-C or locale
    // quoting, a command position that starts with a variable, and an assignment whose value is g, gt, gh or git.
    // Command position is read on the raw line, so lines whose quoted text or continuation starts with a variable
    // are allowed by their exact text.
    const knownVariableStarts = [
        '"$data:refs/heads/dashboard-data" ||',
        'alert "the export\'s generated_at is older than 13 hours ($age s), nothing published" "check the clock, ' +
            '$again"',
        // The shell text after the node -e argument closes: the node call's own last argument.
        '"$now"',
    ];
    const indirection = () => shell.filter((l) => !isWrapper(l)).filter((l) => {
        const unSingle = l.replace(/'[^']*'/g, "''");
        const atCommand = /(^|[;&|(]|&&|\|\|)\s*"?\$\{?[A-Za-z_]/.test(l) && !l.includes('"$node"') &&
            !knownVariableStarts.includes(l.trim());
        return /[A-Za-z0-9_](''|"")[A-Za-z0-9_]/.test(l) || /[A-Za-z0-9_]\\[A-Za-z]/.test(unSingle) ||
            /\$'|\$"/.test(l) || atCommand || /=\s*['"]?(g|gt|gh|git)['"]?(\s|;|$)/.test(l);
    }).map((l) => l.trim());
    const hits = (re) => shell.filter((l, i) => re.test(code[i])).map((l) => l.trim());
    const where = (re) => shell.map((l, i) => (re.test(code[i]) ? fnOf[i] : null)).filter((f) => f !== null);

    test('the stages are functions, and the window check runs first, before any stage and either mode', () => {
        expect(raw.filter((l) => /^[a-z_]+\(\) \{$/.test(l))).toEqual(
            ['main() {', 'stage_fetch() {', 'stage_export() {', 'stage_push() {']);
        expect(raw[raw.length - 2]).toBe('main "$@"; exit $?');
        const at = (re) => shell.findIndex((l) => re.test(l));
        const windowCheck = shell.map((l, i) => (/^\s*in_window && \{/.test(l) ? i : -1)).filter((i) => i >= 0);
        expect(windowCheck).toHaveLength(1);
        expect(shell[windowCheck[0]].trim()).toBe("in_window && { alert 'inside the 07:50-08:15 UTC decision window " +
            "(or no clock), nothing run' \\");
        // Only the DASHBOARD_NOW refusal reads the mode before it; every other step comes after it.
        const before = shell.slice(0, windowCheck[0]).filter((l) => /\$dry\b|\bdry=1|(^|[\s;&|{(])(g|gt|gh)\s|"\$node"/
            .test(l)).filter((l) => !isWrapper(l));
        expect(before.map((l) => l.trim())).toEqual(['[ "$#" -eq 1 ] && dry=1',
            '[ "$dry" -eq 1 ] || [ -z "$now" ] ||']);
        expect(at(/^\s*case "\$stage" in$/)).toBeGreaterThan(windowCheck[0]);
        // The clock is date -u, never node, and it fails closed.
        expect(shell.filter((l) => /\bdate\b/.test(code[shell.indexOf(l)])).map((l) => l.trim())).toEqual(
            ['hm="$(date -u ${now:+-d "$now"} +%H%M)" || hm=bad']);
        expect(shell.map((l) => l.trim())).toContain('[[ "$hm" =~ ^[0-9]{4}$ ]] || return 0');
    });

    test('node runs only in the export stage, with no token in its environment', () => {
        // Every node call, and every mention of node in shell code, is inside stage_export.
        const nodeWords = shell.map((l, i) => ({l: l.trim(), f: fnOf[i]})).filter(({l}) => /\bnode\b/.test(l));
        expect(nodeWords.filter(({f}) => f !== 'stage_export').map(({l}) => l)).toEqual(
            ['local commit="${DASHBOARD_REVIEWED_COMMIT:-}" state="${DASHBOARD_STATE_DIR:-}" ' +
                'node="${DASHBOARD_NODE:-node}" v']);
        const nodeCalls = shell.filter((l) => l.includes('"$node"'));
        expect(nodeCalls).toHaveLength(2);
        nodeCalls.forEach((l) => expect(fnOf[shell.indexOf(l)]).toBe('stage_export'));
        nodeCalls.forEach((l) => expect(l).toContain('env -u GH_TOKEN -u GITHUB_TOKEN "$node"'));
        expect(nodeCalls.filter((l) => l.includes('scripts/dashboard/export.js'))).toHaveLength(1);
        expect(js.length).toBeGreaterThan(10);
        // The export refuses a token in its environment.
        expect(shell.map((l) => l.trim())).toContain(
            '[ -z "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ] || { alert \'a GitHub token is set in the export stage, nothing ' +
            'run\' \\');
    });

    test('the repository is the literal gitchrisqueen/trading-app, and origin must be exactly its GitHub URL', () => {
        expect(hits(/(^|[\s;&|])(local\s+)?repo=/)).toEqual(["local repo='gitchrisqueen/trading-app'"]);
        const t = shell.map((l) => l.trim());
        expect(t).toContain('local want="https://github.com/$repo" url');
        expect(t).toContain('[ "$url" = "$want" ] || [ "$url" = "$want.git" ] ||');
        expect(t).toContain('[ "$(g remote get-url --push origin)" = "$url" ] ||');
        // The test seam: only outside systemd, and only where the line above would set want.
        const seam = t.indexOf('if [ -n "${DASHBOARD_TEST_ORIGIN:-}" ]; then');
        expect(t.slice(seam, seam + 5)).toEqual(['if [ -n "${DASHBOARD_TEST_ORIGIN:-}" ]; then',
            '[ -z "${INVOCATION_ID:-}" ] || { alert \'DASHBOARD_TEST_ORIGIN is set in a systemd unit, nothing run\' \\',
            "'remove it from the EnvironmentFile'; return 1; }", 'want="$DASHBOARD_TEST_ORIGIN"', 'fi']);
        expect(shell.filter((l) => /DASHBOARD_TEST_ORIGIN/.test(l))).toHaveLength(3);
        expect(hits(/(^|[\s;&|])want=/)).toEqual(['local want="https://github.com/$repo" url',
            'want="$DASHBOARD_TEST_ORIGIN"']);
    });

    test('the one push, in the push stage, writes only refs/heads/dashboard-data, leased, through gt', () => {
        const pushLine = 'push --quiet --force-with-lease="refs/heads/dashboard-data:$lease" origin \\';
        expect(hits(/(^|[^A-Za-z0-9_-])push(\s|$)/)).toEqual([pushLine]);
        expect(where(/(^|[^A-Za-z0-9_-])push(\s|$)/)).toEqual(['stage_push']);
        // A quoted subcommand is still a push: `g 'push' ...` or `g "push" ...`.
        expect(shell.filter((l) => /(^|\s)['"]push['"](\s|$)/.test(l)).map((l) => l.trim())).toEqual([]);
        const at = shell.findIndex((l) => l.trim() === 'gt -c credential.helper= \\');
        expect(at).toBeGreaterThan(0);
        expect(shell[at + 1].trim()).toBe(
            "-c 'credential.helper=!f() { echo username=x-access-token; echo \"password=${GH_TOKEN}\"; }; f' \\");
        expect(shell[at + 2].trim()).toBe(pushLine);
        expect(shell[at + 3].trim()).toBe('"$data:refs/heads/dashboard-data" ||');
        // gt runs once, there.
        expect(shell.filter((l) => /(^|[^A-Za-z0-9_$-])gt(\s|$)/.test(l)).map((l) => l.trim()))
            .toEqual(['gt -c credential.helper= \\']);
        expect(hits(/--(all|mirror|tags|delete|follow-tags)\b|refs\/heads\/(master|main)\b|:refs\/tags\//)).toEqual([]);
        const refs = new Set(shell.join('\n').match(/refs\/heads\/[A-Za-z0-9_./-]+/g));
        expect(refs).toEqual(new Set(['refs/heads/dashboard-data']));
        // The pushed blob is checked by git against the fetched branch, before the workflow starts.
        const t = shell.map((l) => l.trim());
        expect(t).toContain('[ "$(g rev-parse --verify --quiet "$published:dashboard.json")" = "$blob" ] ||');
        // Only a regular file, not reached through a symlink, is pushed or left by the export.
        const regular = t.indexOf('[ ! -L "$out" ] && [ ! -L "$out/dashboard.json" ] && ' +
            '[ -f "$out/dashboard.json" ] &&');
        expect(regular).toBeGreaterThan(0);
        expect(t[regular + 1]).toBe('[ "$out/dashboard.json" -nt "$in/fetched" ] ||');
        const candidateLine = '[ ! -L "$out" ] && [ ! -L "$candidate" ] && [ -f "$candidate" ] || ' +
            '{ rm -f -- "$candidate"';
        expect(t).toContain(candidateLine);
        expect(t.indexOf(candidateLine)).toBeLessThan(t.indexOf('mv -f -- "$candidate" "$out/dashboard.json" ||'));
        expect(t).toContain('[ -e "${HOME:-/}/.config" ] || reaches_others; }; then');
        // The export stage runs no git: fetched_ok reads HEAD as a file.
        const fetched = t.indexOf('fetched_ok() {');
        expect(t.slice(fetched, fetched + 3)).toEqual(['fetched_ok() {', "local head='' mark=''",
            '[ -f "$root/.git/HEAD" ] && read -r head < "$root/.git/HEAD"']);
        expect(where(/(^|[^A-Za-z0-9_$-])(g|gt)\s/).filter((f) => f === 'stage_export')).toEqual([]);
        const reach = t.indexOf('reaches_others() {');
        expect(t.slice(reach, reach + 13)).toEqual(['reaches_others() {', 'local procfs=/proc p',
            'if [ -n "${DASHBOARD_TEST_PROC:-}" ]; then', '[ -z "${INVOCATION_ID:-}" ] || return 0',
            'procfs="$DASHBOARD_TEST_PROC"', 'fi', 'for p in "$procfs"/[0-9]*; do',
            '[ "${p##*/}" != "$BASHPID" ] || continue',
            '{ [ -r "$p/environ" ] || [ -r "$p/root" ]; } && return 0', 'done', 'return 1', '}',
            'if [ "$dry" -eq 0 ] && { [ -w "$root" ] || [ -w "$root/.git" ] || [ -w "$in" ] ||']);
        expect(t.indexOf('published=FETCH_HEAD')).toBeLessThan(
            t.indexOf('gh workflow run pages.yml -R "$repo" --ref master > /dev/null || { echo none; return 1; }'));
    });

    test('git runs only through g and gt, with no outside configuration, and only these commands', () => {
        const defs = shell.map((l) => l.trim()).filter((l) => /^(g|gt|gh)\(\) \{/.test(l));
        expect(defs).toEqual([WRAPPERS[0], WRAPPERS[2], WRAPPERS[4]]);
        const i = shell.findIndex((l) => l.trim() === WRAPPERS[0]);
        expect(shell.slice(i, i + 4).map((l) => l.trim())).toEqual(WRAPPERS.slice(0, 4));
        expect(shell.map((l) => l.trim())).toContain('local gh_bin="${DASHBOARD_GH:-gh}"');
        const outside = shell.map((l, k) => ({l, c: code[k]})).filter(({l}) => !isWrapper(l));
        expect(outside.filter(({c}) => /\b(curl|wget|nc|ncat|ssh|scp|socat)\b|\bgh\s+api\b|\bgit\s/.test(c))
            .map(({l}) => l.trim())).toEqual([]);
        // Every call of g, read on the raw line: its first word must be a listed bare subcommand. A quote, `$`, a
        // backslash or any option after g is refused.
        const allowed = ['status', 'remote', 'config', 'fetch', 'merge-base', 'checkout', 'rev-parse', 'hash-object',
            'mktree', 'commit-tree', 'update-ref', 'ls-tree'];
        const firsts = [];
        outside.forEach(({l}) => {
            for (const m of l.matchAll(/(^|[^A-Za-z0-9_$-])g(\s+(\S+)|\s*$)/g)) {
                // A call that ends its command substitution or line (`g mktree)"`) loses only that closing text.
                const first = m[3] === undefined ? '' : m[3].replace(/[)";|&]{1,4}$/, '');
                firsts.push(first);
                if (first === 'remote') {
                    expect(l.slice(m.index)).toMatch(/g\s+remote\s+get-url(\s+--push)?\s+origin\)/);
                }
                if (first === 'config') {
                    expect(l.slice(m.index)).toMatch(/g config --local --name-only --list\)/);
                }
            }
        });
        firsts.forEach((f) => expect(allowed).toContain(f));
        expect(firsts.length).toBeGreaterThan(10);
        expect(indirection()).toEqual([]);
        // The .git/config allowlist, exactly.
        const t = shell.map((l) => l.trim());
        const c = t.indexOf('case "$k" in');
        expect(t.slice(c, c + 7)).toEqual(['case "$k" in',
            'core.repositoryformatversion | core.filemode | core.bare | core.logallrefupdates | core.ignorecase) ;;',
            'core.precomposeunicode | core.symlinks | remote.origin.url | remote.origin.fetch) ;;',
            'branch.*.remote | branch.*.merge) ;;',
            '*) alert "the checkout\'s .git/config holds a key outside the allowlist, nothing run" \\',
            "'clone the repository afresh'; return 1 ;;", 'esac']);
        // git takes nothing from the environment either.
        expect(t).toContain('unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY ' +
            'GIT_ALTERNATE_OBJECT_DIRECTORIES \\');
    });

    test('gh only reads #418 in the fetch stage, and in the push stage starts pages.yml on master and reads its runs',
        () => {
            const list = 'list="$(gh run list -R "$repo" --workflow pages.yml --event workflow_dispatch ' +
                '--branch master \\';
            expect(hits(/(^|[^A-Za-z0-9_])gh(\s|$)/)).toEqual([
                'if ! gh issue view 418 -R "$repo" --json body > "$in/issue418.json"; then',
                list,
                'gh workflow run pages.yml -R "$repo" --ref master > /dev/null || { echo none; return 1; }',
                'view="$(gh run view "$run" -R "$repo" --json status,conclusion)" || continue',
            ]);
            const t = shell.map((l) => l.trim());
            expect(t[t.indexOf(list) + 1]).toBe('--json databaseId,createdAt)" || return 1');
            expect(where(/(^|[^A-Za-z0-9_])gh(\s|$)/)).toEqual(
                ['stage_fetch', 'stage_push', 'stage_push', 'stage_push']);
            // A failed run is never rerun (a rerun of a failed deploy finds two artifacts), and gh never calls the API.
            expect(hits(/\brerun\b|\bgh\s+api\b|\bapi\s/)).toEqual([]);
            // The run id is only ever digits read from the list, and the wait is bounded: 40 polls, 15 s apart.
            expect(t).toContain("local list id_re='\"databaseId\":([0-9]{1,19})'");
            expect(hits(/(^|[\s;&|])sleep\s/)).toEqual(['sleep 15']);
            expect(t).toContain('for ((i = 0; i < 40; i++)); do');
            expect(hits(/\bwhile\b|\buntil\b/)).toEqual(['while [[ "$list" =~ $id_re ]]; do']);
            expect(indirection()).toEqual([]);
        });

    test('the credential reaches only the push, and nothing prints, dumps or traces it', () => {
        // Every expansion of the token, quoted or not, is the helper's answer to git, the presence check, or the
        // export's refusal of a token.
        const allowedLines = [
            "-c 'credential.helper=!f() { echo username=x-access-token; echo \"password=${GH_TOKEN}\"; }; f' \\",
            '[ -n "${GH_TOKEN:-}" ] || { alert \'GH_TOKEN is not set\' "check the unit\'s token source, $again"; ' +
                'return 1; }',
            '[ -z "${GH_TOKEN:-}${GITHUB_TOKEN:-}" ] || { alert \'a GitHub token is set in the export stage, nothing ' +
                'run\' \\',
        ];
        shell.filter((l) => /\$\{?GH_TOKEN/.test(l)).forEach((l) => expect(allowedLines).toContain(l.trim()));
        expect(shell.filter((l) => /\$\{?GH_TOKEN/.test(l))).toHaveLength(3);
        // Indirect expansion only in the loop that checks the configuration is set, and in the export's refusal of
        // a variable whose name holds TOKEN, which tests the value and prints only the name (ruling 297).
        expect(shell.filter((l) => /\$\{!/.test(l)).map((l) => l.trim())).toEqual(
            ['[ -n "${!v:-}" ] || { alert "$v is not set" "set it in the EnvironmentFile, $again"; return 1; }',
                '[[ "${name^^}" != *TOKEN* ]] || [ -z "${!name:-}" ] || { alert "$name is set in the export stage, ' +
                'nothing run" \\']);
        const fnsOf = (re) => shell.map((l, i) => (re.test(l) ? fnOf[i] : null)).filter((f) => f !== null);
        expect(fnsOf(/\$\{!name/)).toEqual(['stage_export']);
        // The JavaScript of the node -e argument reads only standard input: no module, process, network or file.
        const reach = /require\(|import\b|child_process|process\.(env|binding|kill)|\bfetch\b|https?:|\bexec|spawn/;
        const ghConfig = /\.hosts|\.config|gh\//;
        expect(js.map((l) => l.replace('require("fs").readFileSync(0, "utf8")', ''))
            .filter((l) => reach.test(l) || ghConfig.test(l)).map((l) => l.trim())).toEqual([]);
        expect(js.filter((l) => l.includes('require(')).map((l) => l.trim())).toEqual(
            ['try { d = JSON.parse(require("fs").readFileSync(0, "utf8")) || {}; } catch (e) {}']);
        // Nothing dumps the environment or runs text as code.
        // `env -u NAME [-u NAME ...]` only removes names from a child's environment: drop it before the scan.
        const stripEnvU = (c) => {
            let out = c;
            for (let m = /\benv -u [A-Z_]{1,32}/.exec(out); m; m = /\benv -u [A-Z_]{1,32}/.exec(out)) {
                let rest = out.slice(m.index + m[0].length);
                while (/^ -u [A-Z_]{1,32}/.test(rest)) {
                    rest = rest.replace(/^ -u [A-Z_]{1,32}/, '');
                }
                out = out.slice(0, m.index) + rest;
            }
            return out;
        };
        // compgen -e lists the exported names only, never a value: once, in the export's TOKEN refusal (ruling 297).
        const listNames = 'names="$(compgen -e)" || { alert \'the environment could not be listed, nothing run\' ' +
            '"check bash, $again"';
        expect(shell.filter((l) => /compgen/.test(l)).map((l) => l.trim())).toEqual([listNames]);
        expect(fnsOf(/compgen/)).toEqual(['stage_export']);
        const dumps = code.map(stripEnvU)
            .map((c, i) => ({l: shell[i], c}))
            .filter(({l}) => l.trim() !== listNames)
            .filter(({c}) => /(^|[^A-Za-z0-9_-])(env|printenv|export|declare|typeset|compgen)(\s|$)/.test(c) ||
                /(^|[;&|]\s*|^\s*)set\s*($|[;&|>])/.test(c) ||
                /\/proc\//.test(c) || /\b(eval|source)\b|(^|\s)\.\s|\b(bash|sh)\s+-c\b|\bxargs\b/.test(c))
            .map(({l}) => l.trim());
        expect(dumps).toEqual([]);
        const prints = shell.filter((l) => /\b(echo|printf)\b/.test(l) && /GH_TOKEN/.test(l));
        expect(prints.map((l) => l.trim())).toEqual([allowedLines[0]]);
        expect(raw[0]).toBe('#!/usr/bin/env bash');
        expect(raw.filter((l) => /\bset\s+-[a-zA-Z]*x|set\s+-o\s+xtrace|BASH_XTRACEFD|PS4=|bash\s+-\S*x/.test(l)))
            .toEqual([]);
    });
});

describe('the unit templates (#533)', () => {
    const read = (name) => fs.readFileSync(path.join(UNITS, name), 'utf8');
    // Settings, with comment lines dropped and backslash continuations joined as systemd joins them.
    const settings = (name) => read(name).split('\n').filter((l) => !l.startsWith('#')).join('\n')
        .replace(/\\\n/g, ' ');
    const values = (name, key) => settings(name).split('\n').filter((l) => l.startsWith(`${key}=`))
        .map((l) => l.slice(key.length + 1));
    const STAGES = ['fetch', 'export', 'push'].map((s) => `dashboard-publish-${s}.service`);
    const [FETCH, EXPORT_UNIT, PUSH] = STAGES;

    test('exactly three stage services and the timer', () => {
        expect(fs.readdirSync(UNITS).sort()).toEqual(STAGES.concat('dashboard-publish.timer').sort());
    });

    test('the timer starts the fetch stage at 08:35 and 20:35 UTC; the chain never reaches the decision window', () => {
        const timer = 'dashboard-publish.timer';
        const times = values(timer, 'OnCalendar').map((v) => {
            const m = /^\*-\*-\* (\d\d):(\d\d):00 UTC$/.exec(v);
            expect(m).not.toBeNull();
            return Number(m[1]) * 60 + Number(m[2]);
        });
        expect(times).toEqual([8 * 60 + 35, 20 * 60 + 35]);
        expect(values(timer, 'Unit')).toEqual([FETCH]);
        // The chain lasts at most the sum of its stages' TimeoutStartSec= after a start at most AccuracySec= late.
        const longest = Math.ceil(STAGES.map((s) => Number(values(s, 'TimeoutStartSec')[0]))
            .reduce((a, b) => a + b, 0) / 60) + 1;
        expect(longest).toBe(41);
        // The push stage's limit covers its two Pages waits (publish.sh: 40 polls 15 s apart, each) with room to spare.
        expect(Number(values(PUSH, 'TimeoutStartSec')[0])).toBeGreaterThanOrEqual(2 * 40 * 15 + 300);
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

    test('fetch starts export, export starts push, each only on success; only export runs node', () => {
        expect(values(FETCH, 'OnSuccess')).toEqual([EXPORT_UNIT]);
        expect(values(EXPORT_UNIT, 'OnSuccess')).toEqual([PUSH]);
        expect(values(PUSH, 'OnSuccess')).toEqual([]);
        STAGES.forEach((s) => {
            expect(values(s, 'Type')).toEqual(['oneshot']);
            expect(values(s, 'OnFailure')).toEqual(['<FAILURE_UNIT>']);
            expect(settings(s)).not.toMatch(/--dry-run|DASHBOARD_NODE|DASHBOARD_TEST_ORIGIN/);
        });
        expect(values(EXPORT_UNIT, 'ExecStart')).toEqual(
            ['/bin/bash <CHECKOUT>/scripts/dashboard/publish.sh --stage export']);
        ['fetch', 'push'].forEach((s, i) => {
            const exec = values([FETCH, PUSH][i], 'ExecStart');
            expect(exec).toHaveLength(1);
            expect(exec[0].endsWith(`exec /bin/bash <CHECKOUT>/scripts/dashboard/publish.sh --stage ${s}' <GH_HOSTS>`))
                .toBe(true);
            expect(exec[0]).not.toMatch(/node|NODE|\bgh\b/);
        });
    });

    test('the token stages: the token from <TOKEN_SOURCE> only, no AF_UNIX, no bus, no other process', () => {
        [FETCH, PUSH].forEach((s) => {
            const text = settings(s);
            expect(text.split('\n').filter((l) => l === '<TOKEN_SOURCE>')).toHaveLength(1);
            expect(values(s, 'EnvironmentFile')).toEqual(['<ENV_FILE>']);
            expect(text).not.toMatch(/^Environment=.*(TOKEN|SECRET|KEY)/m);
            expect(values(s, 'RestrictAddressFamilies')).toEqual(['AF_INET AF_INET6']);
            expect(values(s, 'InaccessiblePaths')).toEqual(['-%t/bus -/run/dbus']);
            expect(values(s, 'Environment')).toEqual(['PATH=/usr/bin:/bin', 'DASHBOARD_GH=<GH_PATH>',
                'GH_CONFIG_DIR=/tmp/gh-config', 'GH_NO_UPDATE_NOTIFIER=1', 'GH_PROMPT_DISABLED=1']);
            // The wrapper reads the token with gh, by its absolute path, only when the source gave none.
            const exec = values(s, 'ExecStart')[0];
            expect(exec).toContain('if [ -z "$${GH_TOKEN:-}" ] && [ -f "$$0" ]; then');
            expect(exec).toContain('GH_TOKEN="$$(GH_CONFIG_DIR="$${0%%/*}" <GH_PATH> auth token)" || GH_TOKEN=; fi;');
            expect(exec).toMatch(/^\/bin\/sh -c '/);
            expect(values(s, 'UnsetEnvironment')).toEqual(
                ['GITHUB_TOKEN NODE_OPTIONS GIT_SSL_NO_VERIFY GIT_CONFIG_GLOBAL GIT_CONFIG_PARAMETERS']);
        });
        expect(values(FETCH, 'BindReadOnlyPaths')).toEqual(['<GH_PREFIX>']);
        expect(values(PUSH, 'BindReadOnlyPaths')).toEqual(['<STATE_DIR>', '<GH_PREFIX>']);
        expect(values(FETCH, 'BindPaths')).toEqual(['<CHECKOUT>', '<STATE_DIR>']);
        expect(values(FETCH, 'ReadWritePaths')).toEqual(['<CHECKOUT> <STATE_DIR>']);
        expect(values(PUSH, 'BindPaths')).toEqual(['<CHECKOUT>']);
        expect(values(PUSH, 'ReadWritePaths')).toEqual(['<CHECKOUT>']);
        expect(values(PUSH, 'ReadOnlyPaths')).toEqual(['<STATE_DIR>']);
    });

    test('the export stage: no token, no gh, no network, the checkout and in/ read only, out/ the only write', () => {
        const text = settings(EXPORT_UNIT).split('\n').filter((l) => !l.startsWith('UnsetEnvironment=')).join('\n');
        expect(text).not.toMatch(/TOKEN_SOURCE|GH_|hosts|gh auth|\bgh\b|TOKEN/);
        expect(values(EXPORT_UNIT, 'EnvironmentFile')).toEqual(['<ENV_FILE>']);
        expect(values(EXPORT_UNIT, 'Environment')).toEqual(['PATH=/usr/bin:/bin']);
        expect(values(EXPORT_UNIT, 'PrivateNetwork')).toEqual(['yes']);
        expect(values(EXPORT_UNIT, 'RestrictAddressFamilies')).toEqual(['none']);
        expect(values(EXPORT_UNIT, 'IPAddressDeny')).toEqual(['any']);
        expect(values(EXPORT_UNIT, 'InaccessiblePaths')).toEqual(['-%t/bus -/run/dbus']);
        expect(values(EXPORT_UNIT, 'BindPaths')).toEqual(['<STATE_DIR>/out']);
        expect(values(EXPORT_UNIT, 'ReadWritePaths')).toEqual(['<STATE_DIR>/out']);
        const readOnly = ['<CHECKOUT>', '<STATE_DIR>', '<PAPER_STATE_DIR>', '<WATCH_STATE_DIR>', '<SHADOW_STATE_DIR>',
            '<DENY_DIR>'];
        expect(values(EXPORT_UNIT, 'BindReadOnlyPaths')).toEqual(readOnly.concat('<NODE_PREFIX>'));
        expect(values(EXPORT_UNIT, 'ReadOnlyPaths')).toEqual([readOnly.join(' ')]);
        expect(values(EXPORT_UNIT, 'UnsetEnvironment')).toEqual(
            ['GH_TOKEN GITHUB_TOKEN NODE_OPTIONS NODE_TLS_REJECT_UNAUTHORIZED NODE_EXTRA_CA_CERTS']);
    });

    test('only the export template carries the ruling 297 switch, as one commented EnvironmentFile line', () => {
        const lines = read(EXPORT_UNIT).split('\n');
        expect(lines.filter((l) => /EXPORT_ENV_FILE>$/.test(l) && /EnvironmentFile=/.test(l)))
            .toEqual(['#EnvironmentFile=<EXPORT_ENV_FILE>']);
        const comments = lines.filter((l) => l.startsWith('#')).join('\n');
        expect(comments).toContain('DASHBOARD_EXPORT_ISOLATION=not-in-force-accepted-ruling-297');
        expect(comments).toMatch(/ruling 297/i);
        // Not a setting: the template as shipped refuses, as before, until the owner uncomments the line.
        expect(settings(EXPORT_UNIT)).not.toMatch(/EXPORT_ENV_FILE|DASHBOARD_EXPORT_ISOLATION|ruling/);
        [FETCH, PUSH, 'dashboard-publish.timer'].forEach((s) => expect(read(s)).not.toMatch(
            /EXPORT_ENV_FILE|DASHBOARD_EXPORT_ISOLATION|not-in-force|ruling 297/i));
    });

    test('site/README.md documents the switch, and the futures test shows only its verdict (ruling 293)', () => {
        const readme = fs.readFileSync(path.join(ROOT, 'site', 'README.md'), 'utf8');
        const flat = readme.replace(/\s+/g, ' ');
        expect(flat).toContain('and the futures test uses licensed market data, so its numbers stay private; when it ' +
            'ends, the page shows only the verdict: passed or failed.');
        expect(flat).not.toContain('shows no result before its results pull request merges');
        expect(readme).toContain('DASHBOARD_EXPORT_ISOLATION=not-in-force-accepted-ruling-297');
        expect(readme).toContain('`<EXPORT_ENV_FILE>`');
        expect(flat).toContain('WARN dashboard | export isolation is not in force (ruling 297): it runs with its ' +
            "user's files and processes visible");
    });

    test('every stage carries the same hardening, and none a setting that fails a user manager start', () => {
        const common = ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=tmpfs', 'PrivateTmp=yes',
            'ProtectProc=invisible', 'ProcSubset=pid', 'ProtectKernelTunables=yes', 'ProtectControlGroups=yes',
            'RestrictNamespaces=yes', 'RestrictRealtime=yes', 'RestrictSUIDSGID=yes', 'LockPersonality=yes',
            'UMask=0077', 'SystemCallFilter=@system-service', 'SystemCallArchitectures=native',
            'WorkingDirectory=<CHECKOUT>'];
        STAGES.forEach((s) => {
            const lines = settings(s).split('\n');
            common.forEach((c) => expect(lines).toContain(c));
            // Each of these fails the start with 218/CAPABILITIES in a user manager (scripts/forward/systemd).
            expect(settings(s)).not.toMatch(
                /^(CapabilityBoundingSet|PrivateDevices|ProtectKernelModules|ProtectKernelLogs|ProtectClock)=/m);
            expect(values(s, 'ExecStart')[0]).not.toMatch(/DASHBOARD_TEST_ORIGIN|--dry-run/);
        });
    });
});
