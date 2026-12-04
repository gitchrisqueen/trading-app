/*
 * scripts/ci/wait-for-tested.sh waits for the Jest run that vouches for master HEAD. It polls while
 * the run is queued, pending, requested or in progress, releases only on completed:success, skips on
 * any other conclusion or at the time limit, and restarts once when master moves. `gh` is a fake:
 * each sha has a list of states handed out one per call (the last one repeats), and master HEAD has
 * its own list.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const script = path.join(__dirname, '..', 'scripts', 'ci', 'wait-for-tested.sh');

let dir;
let binDir;
let dataDir;

function git(...args) {
    const r = spawnSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
            GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout.trim();
}

function commit(files, message) {
    for (const [name, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), body);
    }
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
}

// states: { <sha>: ['in_progress:', 'completed:success'] }, heads: [<sha>, ...]
function setup(states, heads) {
    for (const [sha, list] of Object.entries(states)) {
        fs.writeFileSync(path.join(dataDir, `runs-${sha}`), list.join('\n') + '\n');
    }
    fs.writeFileSync(path.join(dataDir, 'heads'), heads.join('\n') + '\n');
}

function calls(name) {
    const f = path.join(dataDir, `count-${name}`);
    return fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0;
}

function wait(sha, args = ['--interval', '0', '--limit', '60']) {
    const r = spawnSync('bash', [script, ...args, sha], {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH}`, REPO: 'o/r', FAKE_DIR: dataDir },
    });
    return { out: r.stdout.trim(), err: r.stderr, status: r.status };
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-tested-'));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-tested-bin-'));
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-tested-data-'));
    // Stand-in for `gh api`. A `branches/master` call prints the next master HEAD from `heads`; a
    // `runs?...head_sha=<sha>` call prints the next state from `runs-<sha>`. Both keep a call count.
    fs.writeFileSync(path.join(binDir, 'gh'), [
        '#!/usr/bin/env bash',
        'next() {  # next <list file> <counter name>',
        '  local n=0; [ -f "$FAKE_DIR/count-$2" ] && n=$(cat "$FAKE_DIR/count-$2")',
        '  n=$((n + 1)); echo "$n" > "$FAKE_DIR/count-$2"',
        '  local total; total=$(wc -l < "$1")',
        '  [ "$n" -gt "$total" ] && n=$total',
        '  sed -n "${n}p" "$1"',
        '}',
        'url=$2',
        'case "$url" in',
        '  *branches/master*) next "$FAKE_DIR/heads" heads ;;',
        '  *head_sha=*)',
        '    sha=${url#*head_sha=}; sha=${sha%%&*}',
        '    [ -f "$FAKE_DIR/runs-$sha" ] && next "$FAKE_DIR/runs-$sha" "runs-$sha"',
        '    exit 0 ;;',
        'esac',
        '',
    ].join('\n'), { mode: 0o755 });
    git('init', '-q', '-b', 'master');
});

afterEach(() => {
    for (const d of [dir, binDir, dataDir]) fs.rmSync(d, { recursive: true, force: true });
});

describe('scripts/ci/wait-for-tested.sh', () => {
    test('a green run goes at once, with no wait', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        setup({ [a]: ['completed:success'] }, [a]);
        expect(wait(a).out).toBe(`go ${a} completed:success ${a}`);
        expect(calls(`runs-${a}`)).toBe(1);
    });

    test('polls while the run is going, then goes on success (success after 3 polls)', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        setup({ [a]: ['in_progress:', 'queued:', 'completed:success'] }, [a]);
        const r = wait(a);
        expect(r.out).toBe(`go ${a} completed:success ${a}`);
        expect(calls(`runs-${a}`)).toBe(3);
        expect(r.err).toMatch(/Polling again/);
    });

    test.each(['queued:', 'pending:', 'requested:', 'waiting:', 'in_progress:'])(
        'treats %s as still running',
        (state) => {
            const a = commit({ 'src/a.js': '1' }, 'feat: a');
            setup({ [a]: [state, 'completed:success'] }, [a]);
            expect(wait(a).out).toBe(`go ${a} completed:success ${a}`);
            expect(calls(`runs-${a}`)).toBe(2);
        },
    );

    test.each(['completed:failure', 'completed:cancelled', 'completed:skipped'])(
        'skips on %s without waiting further',
        (state) => {
            const a = commit({ 'src/a.js': '1' }, 'feat: a');
            setup({ [a]: ['in_progress:', state] }, [a]);
            expect(wait(a).out).toBe(`skip ${a} ${state}`);
            expect(calls(`runs-${a}`)).toBe(2);
        },
    );

    test('skips with a time-limit reason when the run never finishes', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        setup({ [a]: ['in_progress:'] }, [a]);
        const r = wait(a, ['--interval', '1', '--limit', '2']);
        expect(r.out).toBe(`skip ${a} time-limit:in_progress:`);
        expect(r.err).toMatch(/limit 2s/);
        expect(calls(`runs-${a}`)).toBeGreaterThanOrEqual(2);
    });

    test('a zero limit skips after the first look', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        setup({ [a]: ['queued:'] }, [a]);
        expect(wait(a, ['--interval', '0', '--limit', '0']).out).toBe(`skip ${a} time-limit:queued:`);
        expect(calls(`runs-${a}`)).toBe(1);
    });

    test('defaults are a 30 s interval and a 20 minute limit', () => {
        const text = fs.readFileSync(script, 'utf8');
        expect(text).toMatch(/^interval=30$/m);
        expect(text).toMatch(/^limit=1200$/m);
    });

    test('a commit with no run at all skips, as before', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        setup({}, [a]);
        expect(wait(a).out).toBe(`skip ${a} missing`);
    });

    test('master moving restarts the wait once on the new HEAD', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const b = commit({ 'src/b.js': '2' }, 'fix: b');
        // First look: master is already b, so the wait restarts on b.
        setup({ [a]: ['in_progress:'], [b]: ['in_progress:', 'completed:success'] }, [b]);
        const r = wait(a);
        expect(r.out).toBe(`go ${b} completed:success ${b}`);
        expect(r.err).toMatch(/Restarting once/);
        expect(calls(`runs-${a}`)).toBe(0);
    });

    test('master moving during the poll restarts on the new HEAD', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const b = commit({ 'src/b.js': '2' }, 'fix: b');
        setup({ [a]: ['in_progress:'], [b]: ['completed:success'] }, [a, b]);
        expect(wait(a).out).toBe(`go ${b} completed:success ${b}`);
    });

    test('master moving after the run succeeds does not release the old HEAD', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const b = commit({ 'src/b.js': '2' }, 'fix: b');
        // Looks at master: a before the poll, then b right after a's run succeeds, then b for good.
        setup({ [a]: ['completed:success'], [b]: ['in_progress:', 'completed:success'] }, [a, b]);
        expect(wait(a).out).toBe(`go ${b} completed:success ${b}`);
    });

    test('a second move skips instead of chasing master', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const b = commit({ 'src/b.js': '2' }, 'fix: b');
        const c = commit({ 'src/c.js': '3' }, 'fix: c');
        setup({ [a]: ['in_progress:'], [b]: ['in_progress:'], [c]: ['completed:success'] }, [a, b, c]);
        expect(wait(a).out).toBe(`skip ${b} master-moved`);
    });

    test('the restart stays inside the same overall limit', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const b = commit({ 'src/b.js': '2' }, 'fix: b');
        setup({ [a]: ['in_progress:'], [b]: ['in_progress:'] }, [a, b]);
        const r = wait(a, ['--interval', '1', '--limit', '2']);
        expect(r.out).toBe(`skip ${b} time-limit:in_progress:`);
    });

    test('a docs-only HEAD waits on the tested commit below it and releases HEAD', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const d = commit({ 'docs/x.md': 'x' }, 'docs: x');
        setup({ [a]: ['in_progress:', 'completed:success'] }, [d]);
        expect(wait(d).out).toBe(`go ${a} completed:success ${d}`);
    });

    test('a code change above the running commit is never borrowed', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const b = commit({ 'src/b.js': '2' }, 'fix: b (no run yet)');
        setup({ [a]: ['completed:success'] }, [b]);
        expect(wait(b).out).toBe(`skip ${b} missing`);
    });

    test('release.yml calls the script and releases the HEAD it judged', () => {
        const wf = fs.readFileSync(path.join(__dirname, '..', '.' + 'github', 'workflows', 'release.yml'), 'utf8');
        expect(wf).toMatch(/VERDICT=\$\(bash scripts\/ci\/wait-for-tested\.sh "\$HEAD_SHA"\)/);
        expect(wf).toMatch(/read -r DECISION JUDGED_SHA STATE FINAL_HEAD <<<"\$VERDICT"/);
        expect(wf).toMatch(/echo "source_sha=\$FINAL_HEAD" >> "\$GITHUB_OUTPUT"/);
        // The pre-check job holds the 20 minute wait; no other job's timeout changed.
        expect(wf).toMatch(/precheck:[\s\S]*?timeout-minutes: 30[\s\S]*?release:[\s\S]*?timeout-minutes: 15/);
    });

    test('rejects bad arguments', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        setup({ [a]: ['completed:success'] }, [a]);
        expect(wait(a, ['--limit', 'soon']).status).toBe(2);
        expect(wait(a, ['--nope']).status).toBe(2);
    });
});
