/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// A synthetic private records store for tests (issue #572): a temporary local git repository with no remote, mode
// 0700, outside this repository. Nothing in it is real data.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {execFileSync} = require('child_process');

const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));

/** Run git in `dir` with a fixed identity and no signing; returns its output. */
function git(dir, ...args) {
    return execFileSync('git', ['-C', dir, '-c', 'user.name=records-test', '-c', 'user.email=records@test.invalid',
        '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe']});
}

/** A fixed synthetic salt for tests (a real store's comes from `eval:futures-records -- --init`). */
const SALT = 'a1'.repeat(32);

/** Write the synthetic salt file into a store (not committed). */
function addSalt(dir) {
    fs.writeFileSync(path.join(dir, 'records.salt'), `${SALT}\n`);
    return dir;
}

/** Turn `dir` (made if missing) into a store: git init, mode 0700. Returns `dir`. */
function makeStore(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'records-store-'))) {
    fs.mkdirSync(dir, {recursive: true});
    git(dir, 'init', '-q');
    fs.chmodSync(dir, 0o700);
    return dir;
}

/** Commit everything in the store (allowing an empty commit); returns the new HEAD. */
function commitAll(dir, message = 'records') {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--allow-empty', '-m', message);
    return git(dir, 'rev-parse', 'HEAD').trim();
}

/** A scratch public repository: git init with one commit, so `ls-files` and `rev-parse` work. */
function makePublicRepo(dir = fs.mkdtempSync(path.join(os.tmpdir(), 'records-public-'))) {
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'README.md'), 'public\n');
    commitAll(dir, 'public');
    return dir;
}

module.exports = {git, makeStore, addSalt, commitAll, makePublicRepo, SALT};
