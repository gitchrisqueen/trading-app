/*
 * scripts/ci/tested-state.sh decides which Jest run vouches for a commit. A docs-only commit has no
 * run of its own (the Jest workflow ignores it), so the newest tested commit below it stands in, but
 * only while everything in between is docs-only. A code change, including a rename of a code file
 * into docs/, must never borrow an older green run.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const script = path.join(__dirname, '..', 'scripts', 'ci', 'tested-state.sh');

let dir;
let binDir;
let statesFile;

function run(cmd, args, opts = {}) {
    const r = spawnSync(cmd, args, {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
            GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', ...(opts.env || {}) },
    });
    if (r.status !== 0 && !opts.allowFail) {
        throw new Error(`${cmd} ${args.join(' ')} failed: ${r.stderr}`);
    }
    return r;
}

function git(...args) {
    return run('git', args).stdout.trim();
}

function commit(files, message, removes = []) {
    for (const [name, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), body);
    }
    for (const name of removes) fs.rmSync(path.join(dir, name));
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
}

function tested(sha, states) {
    fs.writeFileSync(statesFile, Object.entries(states).map(([k, v]) => `${k} ${v}`).join('\n') + '\n');
    const r = run('bash', [script, sha], {
        env: { PATH: `${binDir}:${process.env.PATH}`, REPO: 'o/r', FAKE_STATES: statesFile },
    });
    return r.stdout.trim();
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tested-state-'));
    binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tested-state-bin-'));
    statesFile = path.join(binDir, 'states.txt');
    // Stand-in for `gh api .../runs?...head_sha=<sha>...`: prints the state recorded for that sha.
    fs.writeFileSync(path.join(binDir, 'gh'), [
        '#!/usr/bin/env bash',
        'for a in "$@"; do',
        '  case "$a" in *head_sha=*) sha=${a#*head_sha=}; sha=${sha%%&*};; esac',
        'done',
        'grep "^$sha " "$FAKE_STATES" | cut -d" " -f2- || true',
        '',
    ].join('\n'), { mode: 0o755 });
    git('init', '-q', '-b', 'master');
});

afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
});

describe('scripts/ci/tested-state.sh', () => {
    test('a commit with its own run is its own answer', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        expect(tested(a, { [a]: 'completed:success' })).toBe(`${a} completed:success`);
    });

    test('docs-only commits above a tested commit borrow its run', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        commit({ 'docs/x.md': 'x' }, 'docs: x');
        const c = commit({ 'README.md': 'r' }, 'docs: readme');
        expect(tested(c, { [a]: 'completed:success' })).toBe(`${a} completed:success`);
    });

    test('an empty commit changes nothing, so it borrows the run', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        git('commit', '-q', '--allow-empty', '-m', 'chore: empty');
        const e = git('rev-parse', 'HEAD');
        expect(tested(e, { [a]: 'completed:success' })).toBe(`${a} completed:success`);
    });

    test('a code change above the tested commit is not covered', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const b = commit({ 'src/b.js': '2' }, 'fix: b (no run yet)');
        expect(tested(b, { [a]: 'completed:success' })).toBe('');
    });

    test('a rename of a code file into docs/ is a code change', () => {
        const a = commit({ 'src/a.js': 'module.exports = 1;\n'.repeat(20) }, 'feat: a');
        const r = commit({ 'docs/a.md': 'module.exports = 1;\n'.repeat(20) }, 'chore: move', ['src/a.js']);
        expect(tested(r, { [a]: 'completed:success' })).toBe('');
    });

    test('a failed or running run is reported, not skipped', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        const c = commit({ 'docs/x.md': 'x' }, 'docs: x');
        expect(tested(c, { [a]: 'completed:failure' })).toBe(`${a} completed:failure`);
        expect(tested(c, { [a]: 'in_progress:' })).toBe(`${a} in_progress:`);
    });

    test('no run anywhere gives no answer', () => {
        const a = commit({ 'src/a.js': '1' }, 'feat: a');
        expect(tested(a, {})).toBe('');
    });
});
