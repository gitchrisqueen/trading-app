/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The private records store (issue #572, rulings 292 and 293): its checks, the public hash file, and the commands that
 * must keep the futures test's records out of the public tree (the read guard's access log, the trial ledger, the
 * walk-forward, the doubled-cost run, the score, the records command). Temporary git repositories and synthetic
 * files only; no market data and no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const records = require('../src/backtest/recordsstore');
const guard = require('../src/backtest/futuresguard');
const trials = require('../src/backtest/trials');
const recordsCli = require('../scripts/eval/futures-records');
const scoreCli = require('../scripts/eval/futures-score');
const wfCli = require('../scripts/backtest/walkforward');
const costsCli = require('../scripts/backtest/walkforward-costs2x');
const {git, makeStore, addSalt, commitAll, makePublicRepo, SALT} = require('./fixtures/records-store');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const REPO_ROOT = path.resolve(__dirname, '..');
const made = [];

afterAll(() => {
    for (const dir of made) fs.rmSync(dir, {recursive: true, force: true});
});

const keep = (dir) => {
    made.push(dir);
    return dir;
};
const codeOf = (fn) => {
    try {
        fn();
    } catch (error) {
        return error.code || error.message;
    }
    return 'ok';
};
const write = (dir, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), {recursive: true});
    fs.writeFileSync(path.join(dir, rel), text);
};

describe('where the store comes from', () => {
    test('--records-dir first, then the variable, else RECORDS_DIR_MISSING', () => {
        expect(records.resolveRecordsDir('a', {[records.RECORDS_ENV]: 'b'})).toBe(path.resolve('a'));
        expect(records.resolveRecordsDir(undefined, {[records.RECORDS_ENV]: 'b'})).toBe(path.resolve('b'));
        expect(codeOf(() => records.resolveRecordsDir('', {}))).toBe('RECORDS_DIR_MISSING');
        expect(codeOf(() => records.resolveRecordsDir(undefined, undefined))).toBe('RECORDS_DIR_MISSING');
    });

    test('fsd- names are private; others are not', () => {
        expect(records.isPrivateName('fsd-es-daily')).toBe(true);
        expect(records.isPrivateName('fsd-es-daily-costs2x')).toBe(true);
        expect(records.isPrivateName('gng-g2-carry')).toBe(false);
        expect(records.isPrivateName(undefined)).toBe(false);
    });
});

describe('the shape of the store', () => {
    let pub;
    beforeAll(() => {
        pub = keep(makePublicRepo());
    });

    test('a git repository, mode 0700, no remote, outside the public tree passes', () => {
        const store = keep(makeStore());
        const shape = records.checkShape(store, {repoRoot: pub});
        expect(shape.root).toBe(fs.realpathSync(store));
    });

    test('each failure has its own code', () => {
        expect(codeOf(() => records.checkShape(path.join(pub, 'none'), {repoRoot: pub}))).toBe('RECORDS_DIR_MISSING');
        expect(codeOf(() => records.checkShape(path.join(pub, 'README.md'), {repoRoot: pub})))
            .toBe('RECORDS_DIR_MISSING');
        const store = keep(makeStore());
        fs.chmodSync(store, 0o755);
        expect(codeOf(() => records.checkShape(store, {repoRoot: pub}))).toBe('RECORDS_DIR_MODE');
        fs.chmodSync(store, 0o700);
        // Inside the public tree, and holding it
        const inside = makeStore(path.join(pub, 'records'));
        expect(codeOf(() => records.checkShape(inside, {repoRoot: pub}))).toBe('RECORDS_DIR_INSIDE_REPO');
        fs.rmSync(inside, {recursive: true, force: true});
        const outer = keep(makeStore());
        expect(codeOf(() => records.checkShape(outer, {repoRoot: path.join(outer, 'repo')})))
            .toBe('RECORDS_DIR_INSIDE_REPO');
        // A folder whose name only starts with two dots is inside; a real sibling is not
        const dotted = makeStore(path.join(pub, '..records'));
        expect(codeOf(() => records.checkShape(dotted, {repoRoot: pub}))).toBe('RECORDS_DIR_INSIDE_REPO');
        fs.rmSync(dotted, {recursive: true, force: true});
        expect(records.isInside(pub, path.join(pub, '..x', 'y'))).toBe(true);
        expect(records.isInside(pub, path.join(pub, '..', 'sibling'))).toBe(false);
        const sibling = makeStore(path.join(path.dirname(pub), `${path.basename(pub)}-sibling`));
        keep(sibling);
        expect(records.checkShape(sibling, {repoRoot: pub}).root).toBe(fs.realpathSync(sibling));
        // Not git, or a folder inside a git repository rather than its top
        const plain = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-plain-')));
        fs.chmodSync(plain, 0o700);
        expect(codeOf(() => records.checkShape(plain, {repoRoot: pub}))).toBe('RECORDS_NOT_GIT');
        const sub = path.join(store, 'sub');
        fs.mkdirSync(sub, {mode: 0o700});
        fs.chmodSync(sub, 0o700);
        expect(codeOf(() => records.checkShape(sub, {repoRoot: pub}))).toBe('RECORDS_NOT_GIT');
        git(store, 'remote', 'add', 'origin', 'https://example.invalid/records.git');
        expect(codeOf(() => records.checkShape(store, {repoRoot: pub}))).toBe('RECORDS_HAS_REMOTE');
    });

    test('a clean store needs a commit and nothing untracked, modified or ignored', () => {
        const store = keep(makeStore());
        expect(codeOf(() => records.checkClean(store, {repoRoot: pub}))).toBe('RECORDS_NO_COMMIT');
        write(store, 'a.json', '{}\n');
        commitAll(store);
        expect(records.checkClean(store, {repoRoot: pub}).head).toMatch(/^[0-9a-f]{40}$/);
        write(store, 'a.json', '{"x": 1}\n');
        expect(codeOf(() => records.checkClean(store, {repoRoot: pub}))).toBe('RECORDS_DIRTY');
        commitAll(store);
        write(store, '.gitignore', 'tmp/\n');
        commitAll(store);
        write(store, 'tmp/x', 'x\n');
        expect(codeOf(() => records.checkClean(store, {repoRoot: pub}))).toBe('RECORDS_DIRTY');
        fs.rmSync(path.join(store, 'tmp'), {recursive: true});
        // A lock a killed command left: the message names it and says to trash it, not to commit it
        write(store, 'eval/futures-holdout/.holdout.lock', '');
        let message = '';
        try {
            records.checkClean(store, {repoRoot: pub});
        } catch (error) {
            message = `${error.code} ${error.message}`;
        }
        expect(message).toMatch(/^RECORDS_DIRTY .*\(1 paths: eval\/futures-holdout\/\.holdout\.lock\)\. A lock file /);
        expect(message).toMatch(/Confirm none runs, then trash the lock; never commit it\./);
    });
});

describe('the public hash file', () => {
    let pub;
    let store;
    const gitPub = (args) => git(pub, ...args);

    beforeEach(() => {
        pub = keep(makePublicRepo());
        store = keep(addSalt(makeStore()));
        write(store, 'eval/futures-access.jsonl', 'line\n');
        write(store, 'fsd-scores/s/futures-score.json', '{"kind": "futures_score"}\n');
        write(store, 'walkforward/fsd-es-daily-a1/runs/f01-test-c01/manifest.json', '{}\n');
        write(store, 'walkforward/fsd-es-daily-a1/metrics.json', '{"m": 1}\n');
        write(store, 'fsd-logs/es-daily-a1.log', 'log\n');
        commitAll(store);
    });

    const publish = () => {
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--write'], (m) => out.push(m), {repoRoot: pub,
            git: gitPub})).toBe(0);
        commitAll(pub, 'hashes');
        return out;
    };

    test('lists the store head, each record, and each bulk folder as one digest; no folder content is named', () => {
        const out = publish();
        const text = fs.readFileSync(path.join(pub, records.HASH_FILE), 'utf8');
        const head = git(store, 'rev-parse', 'HEAD').trim();
        const lines = (dir) => git(store, 'ls-files', dir).trim().split('\n').sort()
            .map((rel) => `${records.saltedDigest(SALT, fs.readFileSync(path.join(store, rel)))}  ${rel}\n`).join('');
        expect(text).toBe([records.HASH_FILE_HEADER, `store-head ${head}`,
            `${records.saltedDigest(SALT, 'line\n')}  eval/futures-access.jsonl`,
            `${sha256(lines('fsd-logs/'))}  fsd-logs/`,
            `${records.saltedDigest(SALT, '{"kind": "futures_score"}\n')}  fsd-scores/s/futures-score.json`,
            `${sha256(lines('walkforward/'))}  walkforward/`].join('\n') + '\n');
        expect(text).not.toMatch(/fsd-es-daily|f01-test|metrics|records\.salt/);
        expect(text).not.toContain(SALT);
        // A salted digest is not the plain sha256 of the record
        expect(text).not.toContain(sha256('line\n'));
        expect(records.saltedDigest(SALT, 'line\n')).toBe(sha256(`${SALT}\nline\n`));
        expect(out[0]).toBe(`Wrote ${records.HASH_FILE}: store head ${head}, 4 entries. Commit it in a PR to publish ` +
            'the hashes.');
        expect(records.parseHashFile(text)).toEqual({head, entries: records.computeHashes(records.checkClean(store,
            {repoRoot: pub})).entries});
        // Only the hash file changed in the public tree
        expect(git(pub, 'status', '--porcelain')).toBe('');
        expect(git(pub, 'show', '--name-only', '--format=', 'HEAD').trim()).toBe(records.HASH_FILE);
    });

    test('verifyStore passes as published and refuses every difference with its own code', () => {
        publish();
        const verify = () => codeOf(() => records.verifyStore(store, {repoRoot: pub, git: gitPub}));
        expect(verify()).toBe('ok');
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--check'], (m) => out.push(m), {repoRoot: pub,
            git: gitPub})).toBe(0);
        expect(out[0]).toMatch(/^The records store matches eval\/futures-records\.sha256: store head [0-9a-f]{40}, 4 /);
        // A file inside a bulk folder changes its digest
        write(store, 'walkforward/fsd-es-daily-a1/metrics.json', '{"m": 2}\n');
        expect(verify()).toBe('RECORDS_DIRTY');
        commitAll(store);
        expect(verify()).toBe('RECORDS_HEAD_MISMATCH');
        const file = path.join(pub, records.HASH_FILE);
        const head = git(store, 'rev-parse', 'HEAD').trim();
        const published = fs.readFileSync(file, 'utf8');
        fs.writeFileSync(file, published.replace(/store-head [0-9a-f]{40}/, `store-head ${head}`));
        expect(verify()).toBe('RECORDS_HASH_MISMATCH');
        // A listed record the store lacks; a record the file does not list
        fs.writeFileSync(file, `${records.HASH_FILE_HEADER}\nstore-head ${head}\n${'a'.repeat(64)}  gone.json\n`);
        expect(verify()).toBe('RECORDS_HASH_MISMATCH');
        fs.writeFileSync(file, `store-head ${head}\n`);
        expect(verify()).toBe('RECORDS_UNLISTED');
        // A hash file that is missing, not committed, or not in the format
        fs.rmSync(file);
        expect(verify()).toBe('RECORDS_HASH_FILE_MISSING');
        fs.writeFileSync(file, `store-head ${head}\n`);
        git(pub, 'rm', '-q', '--cached', records.HASH_FILE);
        expect(verify()).toBe('RECORDS_HASH_FILE_MISSING');
        const out2 = [];
        expect(recordsCli.run(['--records-dir', store, '--check'], (m) => out2.push(m), {repoRoot: pub,
            git: gitPub})).toBe(1);
        expect(out2[0]).toMatch(/^\[futures-records\] RECORDS_HASH_FILE_MISSING: /);
    });

    test('parseHashFile refuses anything but comments, one store head and "<64 hex>  <path>" lines', () => {
        const head = `store-head ${'b'.repeat(40)}\n`;
        const bad = (text) => codeOf(() => records.parseHashFile(text));
        expect(bad('no newline')).toBe('RECORDS_HASH_FILE_INVALID');
        expect(bad('# only a comment\n')).toBe('RECORDS_HASH_FILE_INVALID');
        expect(bad(head + head)).toBe('RECORDS_HASH_FILE_INVALID');
        expect(bad(`${head}${'a'.repeat(64)}  x\n${'a'.repeat(64)}  x\n`)).toBe('RECORDS_HASH_FILE_INVALID');
        expect(bad(`${head}${'a'.repeat(64)}  ../x\n`)).toBe('RECORDS_HASH_FILE_INVALID');
        expect(bad(`${head}${'a'.repeat(64)} x\n`)).toBe('RECORDS_HASH_FILE_INVALID');
        expect(bad(`${head}value 1.5\n`)).toBe('RECORDS_HASH_FILE_INVALID');
        expect(records.parseHashFile(`# c\n${head}`).entries.size).toBe(0);
    });

    test('a store with no committed, valid salt cannot be published (RECORDS_NO_SALT)', () => {
        const bare = keep(makeStore());
        write(bare, 'a.json', '{}\n');
        commitAll(bare);
        const hashOf = (dir) => codeOf(() => records.computeHashes(records.checkClean(dir, {repoRoot: pub})));
        expect(hashOf(bare)).toBe('RECORDS_NO_SALT');
        write(bare, 'records.salt', 'short\n');
        commitAll(bare);
        expect(hashOf(bare)).toBe('RECORDS_NO_SALT');
        expect(codeOf(() => records.parseSalt(null))).toBe('RECORDS_NO_SALT');
    });

    test('--init writes a random 256-bit salt, mode 0600, once', () => {
        const fresh = keep(makeStore());
        const out = [];
        expect(recordsCli.run(['--records-dir', fresh, '--init'], (m) => out.push(m), {repoRoot: pub,
            git: gitPub})).toBe(0);
        const text = fs.readFileSync(path.join(fresh, 'records.salt'), 'utf8');
        expect(text).toMatch(/^[0-9a-f]{64}\n$/);
        expect(fs.statSync(path.join(fresh, 'records.salt')).mode & 0o777).toBe(0o600);
        expect(out[0]).toMatch(/^Wrote records\.salt in the records store: commit it there/);
        expect(recordsCli.run(['--records-dir', fresh, '--init'], (m) => out.push(m), {repoRoot: pub,
            git: gitPub})).toBe(1);
        expect(out[1]).toMatch(/^\[futures-records\] RECORDS_SALT_EXISTS: /);
        expect(fs.readFileSync(path.join(fresh, 'records.salt'), 'utf8')).toBe(text);
        const other = keep(makeStore());
        recordsCli.run(['--records-dir', other, '--init'], () => {}, {repoRoot: pub, git: gitPub});
        expect(fs.readFileSync(path.join(other, 'records.salt'), 'utf8')).not.toBe(text);
    });

    test('a tracked symbolic link, or a store that is not clean, cannot be published', () => {
        fs.symlinkSync('/etc/hostname', path.join(store, 'link'));
        commitAll(store);
        expect(codeOf(() => records.computeHashes(records.checkClean(store, {repoRoot: pub}))))
            .toBe('RECORDS_BAD_FILE');
        write(store, 'loose.txt', 'x\n');
        const out = [];
        expect(recordsCli.run(['--records-dir', store, '--write'], (m) => out.push(m), {repoRoot: pub,
            git: gitPub})).toBe(1);
        expect(out[0]).toMatch(/^\[futures-records\] RECORDS_DIRTY: /);
        expect(fs.existsSync(path.join(pub, records.HASH_FILE))).toBe(false);
    });

    test('the command refuses a bad argument list', () => {
        const out = [];
        expect(recordsCli.run([], (m) => out.push(m))).toBe(1);
        expect(recordsCli.run(['--write', '--check'], (m) => out.push(m))).toBe(1);
        expect(recordsCli.run(['--bogus'], (m) => out.push(m))).toBe(1);
        expect(out[2]).toMatch(/^Unexpected argument: --bogus/);
        expect(recordsCli.parseArgs(['--records-dir', 'r', '--check'])).toEqual({recordsDir: 'r', mode: 'check'});
    });

    test('a record path tracked by the public repository is refused (PUBLIC_RECORD)', () => {
        expect(codeOf(() => records.assertNoPublicRecords(gitPub))).toBe('ok');
        write(pub, 'eval/futures-holdout/fsd-holdout-a1.record.json', '{}\n');
        git(pub, 'add', '-f', 'eval/futures-holdout');
        expect(codeOf(() => records.assertNoPublicRecords(gitPub))).toBe('PUBLIC_RECORD');
    });
});

describe('the read guard writes its access log only to the store', () => {
    const B = guard.FUTURES_BOUNDARY_MS;
    const SHA = 'a'.repeat(40);
    let docPath;

    beforeAll(() => {
        const dir = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-guard-')));
        docPath = path.join(dir, 'prereg.md');
        fs.writeFileSync(docPath, '# F\n<!-- futures-freeze:start -->\n- Futures-read approval id: `fut-go-1`\n' +
            `- Futures frozen commit: \`${SHA}\`\n<!-- futures-freeze:end -->\n`);
    });

    test('with recordsDir the line goes to <records-dir>/eval/futures-access.jsonl', () => {
        const store = keep(makeStore());
        const line = guard.assertFuturesRead({from: B - 60000, to: B + 60000, approvalId: 'fut-go-1'},
            {docPath, recordsDir: store, commitSha: SHA});
        expect(line.seq).toBe(1);
        const text = fs.readFileSync(path.join(store, 'eval', guard.LOG_FILE), 'utf8');
        expect(JSON.parse(text)).toMatchObject({seq: 1, approvalId: 'fut-go-1'});
        expect(guard.logDirFor({recordsDir: store})).toBe(path.join(fs.realpathSync(store), 'eval'));
    });

    test('with no store and no test folder the read is refused and nothing is written (NO_RECORDS_DIR)', () => {
        expect(codeOf(() => guard.assertFuturesRead({from: B - 60000, to: B + 60000, approvalId: 'fut-go-1'},
            {docPath, commitSha: SHA}))).toBe('NO_RECORDS_DIR');
        expect(codeOf(() => guard.logRerunCause({approvalId: 'fut-go-1', attempt: 'a2', cause: 'x'},
            {docPath, commitSha: SHA}))).toBe('NO_RECORDS_DIR');
        expect(codeOf(() => guard.logEmissionBegin({approvalId: 'fut-go-1', attempt: 'a1',
            recordSha256: 'c'.repeat(64)}, {docPath, commitSha: SHA}))).toBe('NO_RECORDS_DIR');
        expect(fs.existsSync(path.join(REPO_ROOT, 'eval', guard.LOG_FILE))).toBe(false);
        // A read that ends at the boundary needs no id and logs nothing, so it needs no store either
        expect(guard.assertFuturesRead({from: B - 60000, to: B})).toBeNull();
    });

    test('outside a Jest run the variable names the store; an empty one, or none, is refused', () => {
        const store = keep(makeStore());
        const saved = {worker: process.env.JEST_WORKER_ID, dir: process.env[records.RECORDS_ENV]};
        try {
            delete process.env.JEST_WORKER_ID;
            process.env[records.RECORDS_ENV] = store;
            expect(guard.logDirFor({evalDir: '/ignored/outside/jest'})).toBe(path.join(fs.realpathSync(store), 'eval'));
            process.env[records.RECORDS_ENV] = '';
            expect(codeOf(() => guard.logDirFor({}))).toBe('NO_RECORDS_DIR');
        } finally {
            process.env.JEST_WORKER_ID = saved.worker;
            if (saved.dir === undefined) delete process.env[records.RECORDS_ENV];
            else process.env[records.RECORDS_ENV] = saved.dir;
        }
        // Inside Jest the variable is ignored
        process.env[records.RECORDS_ENV] = store;
        try {
            expect(codeOf(() => guard.logDirFor({}))).toBe('NO_RECORDS_DIR');
        } finally {
            if (saved.dir === undefined) delete process.env[records.RECORDS_ENV];
            else process.env[records.RECORDS_ENV] = saved.dir;
        }
    });

    test('a store whose eval folder cannot be made refuses with LOG_IO', () => {
        const store = keep(makeStore());
        fs.writeFileSync(path.join(store, 'eval'), 'not a folder\n');
        expect(codeOf(() => guard.logDirFor({recordsDir: store}))).toBe('LOG_IO');
    });

    test('a store that fails the shape check refuses with its code and nothing is written', () => {
        const store = keep(makeStore());
        fs.chmodSync(store, 0o755);
        expect(codeOf(() => guard.assertFuturesRead({from: B - 60000, to: B + 60000, approvalId: 'fut-go-1'},
            {docPath, recordsDir: store, commitSha: SHA}))).toBe('RECORDS_DIR_MODE');
        expect(fs.existsSync(path.join(store, 'eval'))).toBe(false);
        expect(codeOf(() => guard.logDirFor({recordsDir: REPO_ROOT}))).toBe('RECORDS_DIR_MODE');
    });
});

describe('the trial ledger keeps fsd- trials out of the repository', () => {
    const GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

    test('a CME futures run is private whatever its family or writer is named', () => {
        const inRepo = path.join(REPO_ROOT, 'eval', 'trials');
        expect(codeOf(() => trials.preflight({family: 'x', config: {cmeFutures: {root: 'ES'}}}, {trialsDir: inRepo,
            writer: 'w', git: GIT}))).toBe('PRIVATE_LEDGER');
        expect(records.isFuturesConfig({base: {cmeFutures: {}}})).toBe(true);
        expect(records.isFuturesConfig({candidates: [{overrides: {cmeFutures: {}}}]})).toBe(true);
        expect(records.isFuturesConfig({base: {data: {}}, candidates: [{}, null]})).toBe(false);
        expect(records.isFuturesConfig(null)).toBe(false);
    });

    test('an fsd- family or writer may not write into a ledger folder inside the repository (PRIVATE_LEDGER)', () => {
        const inRepo = path.join(REPO_ROOT, 'eval', 'trials');
        expect(codeOf(() => trials.preflight({family: 'fsd-es-daily'}, {trialsDir: inRepo, writer: 'w', git: GIT})))
            .toBe('PRIVATE_LEDGER');
        expect(codeOf(() => trials.preflight({family: 'x'}, {trialsDir: inRepo, writer: 'fsd-es-daily',
            git: GIT}))).toBe('PRIVATE_LEDGER');
        expect(codeOf(() => trials.preflight({family: 'fsd-es-daily'}, {writer: 'w', git: GIT})))
            .toBe('PRIVATE_LEDGER');
        const store = keep(makeStore());
        expect(trials.preflight({family: 'fsd-es-daily'}, {trialsDir: path.join(store, 'eval', 'trials'),
            writer: 'fsd-es-daily', git: GIT}).writer).toBe('fsd-es-daily');
    });

    test('several ledger folders read as one; a file name in two of them is an error', () => {
        const a = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-a-')));
        const b = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-b-')));
        const input = (runId) => ({family: 'fam', purpose: 'p', runId, config: {}, configHash: 'c'.repeat(64),
            paramHash: 'd'.repeat(64), params: {}, instrument: 'X', venue: 'v', from: '2024-01-01T00:00:00.000Z',
            to: '2024-02-01T00:00:00.000Z', timeframes: {HTF: '1D', ITF: 60, LTF: 15}, timeframePreset: 'daily',
            costs: {}, data: {manifest_sha256: 'e'.repeat(64), files: {}}});
        const one = trials.startTrial(input('r1'), {trialsDir: a, writer: 'wa', git: GIT,
            time: '2024-03-01T00:00:00.000Z'});
        trials.startTrial(input('r2'), {trialsDir: b, writer: 'wb', git: GIT, time: '2024-03-02T00:00:00.000Z'});
        const view = trials.loadLedgers([a, b]);
        expect(view.ok).toBe(true);
        expect(view.files.map((f) => f.writer)).toEqual(['wa', 'wb']);
        expect(view.records[0].trial_id).toBe(one.trialId);
        expect(view.trialsDir).toEqual([a, b]);
        fs.copyFileSync(path.join(a, 'wa.jsonl'), path.join(b, 'wa.jsonl'));
        expect(trials.loadLedgers([a, b]).error).toMatch(/wa\.jsonl: in two ledger folders/);
    });
});

describe('the commands that write the futures test\'s records need the store', () => {
    const pubRoot = () => keep(makePublicRepo());

    test('the walk-forward of an fsd- family: no store refuses, a store sends the outputs and trials there', () => {
        const store = keep(makeStore());
        expect(codeOf(() => records.storeForRun({isPrivate: true, env: {}, repoRoot: REPO_ROOT})))
            .toBe('RECORDS_DIR_MISSING');
        const run = records.storeForRun({isPrivate: true, env: {[records.RECORDS_ENV]: store}, repoRoot: REPO_ROOT});
        expect(run.paths.walkforward).toBe(path.join(fs.realpathSync(store), 'walkforward'));
        expect(run.paths.trialsDir).toBe(path.join(fs.realpathSync(store), 'eval', 'trials'));
        expect(records.storeForRun({isPrivate: false, env: {[records.RECORDS_ENV]: store}, repoRoot: REPO_ROOT}))
            .toBeNull();
        expect(codeOf(() => records.storeForRun({isPrivate: false, recordsDir: store, repoRoot: REPO_ROOT})))
            .toBe('RECORDS_NOT_PRIVATE');
        expect(codeOf(() => records.assertInStore(run.root, REPO_ROOT, 'x'))).toBe('OUTSIDE_RECORDS');
        expect(codeOf(() => records.assertInStore(run.root, path.join(store, 'a', 'b'), 'x'))).toBe('ok');
    });

    test('walkforward.js refuses an fsd- config with no store, or --out outside it, before writing', async () => {
        const dir = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-wf-')));
        const config = path.join(dir, 'wf.json');
        fs.writeFileSync(config, JSON.stringify({family: 'fsd-es-daily', base: {data: {manifest: 'm.json'},
            instrument: 'BTC-PERPETUAL', timeframes: 'daily'}, from: '2024-01-01', to: '2025-01-01', mode: 'rolling',
        trainMonths: 6, testMonths: 3, candidates: [{}]}));
        const quiet = {print: () => {}, env: {}};
        await expect(wfCli.main([config, '--id', 'x'], quiet)).rejects
            .toMatchObject({code: 'RECORDS_DIR_MISSING'});
        const store = keep(makeStore());
        await expect(wfCli.main([config, '--id', 'x', '--records-dir', store, '--out', path.join(dir, 'out')],
            quiet)).rejects.toMatchObject({code: 'OUTSIDE_RECORDS'});
        expect(fs.existsSync(path.join(dir, 'out'))).toBe(false);
        expect(fs.readdirSync(store)).toEqual(['.git']);
        // A CME futures config with another family and writer needs the store too
        const futures = path.join(dir, 'futures.json');
        fs.writeFileSync(futures, JSON.stringify({family: 'other', base: {cmeFutures: {dataset: 'data/cme',
            root: 'ES', feePerSideUsd: 2.3}, timeframes: 'daily', broker: {slippageTicks: 2},
        startingEquity: 1000000}, from: '2024-01-01', to: '2025-01-01', mode: 'rolling', trainMonths: 6, testMonths: 3,
        candidates: [{}]}));
        await expect(wfCli.main([futures, '--id', 'y', '--writer', 'w'], quiet)).rejects
            .toMatchObject({code: 'RECORDS_DIR_MISSING'});
        expect(fs.existsSync(path.join(dir, 'walkforward'))).toBe(false);
    });

    test('the doubled-cost run reads the store\'s ledger when named; a folder outside it is refused', async () => {
        const store = keep(makeStore());
        const wfDir = path.join(store, 'walkforward', 'btc-wf');
        write(wfDir, 'config.json', '{"family": "gng-g2"}\n');
        // Named, the store's ledger is the one read (it is empty here); outside the store the folder is refused
        await expect(costsCli.main([wfDir, '--id', 'c2x', '--writer', 'w', '--records-dir', store],
            {print: () => {}, env: {}})).rejects.toThrow('Walk-forward btc-wf is not in the ledger');
        await expect(costsCli.main([path.join(os.tmpdir(), 'wf'), '--id', 'c2x', '--writer', 'w', '--records-dir',
            store], {print: () => {}, env: {}})).rejects.toMatchObject({code: 'OUTSIDE_RECORDS'});
        // A folder whose config is a CME futures walk-forward needs the store, whatever the writer
        const futuresWf = keep(fs.mkdtempSync(path.join(os.tmpdir(), 'records-cmewf-')));
        write(futuresWf, 'config.json', '{"family": "other", "base": {"cmeFutures": {"root": "ES"}}}\n');
        await expect(costsCli.main([futuresWf, '--id', 'c2x', '--writer', 'w'], {print: () => {}, env: {}}))
            .rejects.toMatchObject({code: 'RECORDS_DIR_MISSING'});
        await expect(costsCli.main([path.join(os.tmpdir(), 'nowhere'), '--id', 'c2x', '--writer', 'fsd-x'],
            {print: () => {}, env: {}})).rejects.toMatchObject({code: 'RECORDS_DIR_MISSING'});
    });

    test('the score command: no store, an output or an input outside it is refused before anything is read', () => {
        const store = keep(makeStore());
        const pub = pubRoot();
        const cells = ['es:daily', 'es:hourly', 'nq:daily', 'nq:hourly', 'gc:daily', 'gc:hourly'].flatMap((c) =>
            ['--cell', c, '--walkforward', path.join(store, 'wf'), '--costs2x', path.join(store, 'c'), '--log',
                path.join(store, 'l')]);
        const run = (argv) => codeOf(() => scoreCli.main(['--id', 's1', '--writer', 'fsd-score', ...argv, ...cells],
            () => {}, {repoRoot: pub, env: {}}));
        expect(run([])).toBe('RECORDS_DIR_MISSING');
        expect(run(['--records-dir', store, '--out', path.join(pub, 'fsd-scores')])).toBe('OUTSIDE_RECORDS');
        const outside = cells.slice();
        outside[outside.indexOf(path.join(store, 'l'))] = path.join(pub, 'l');
        expect(codeOf(() => scoreCli.main(['--id', 's1', '--writer', 'w', '--records-dir', store, ...outside],
            () => {}, {repoRoot: pub, env: {}}))).toBe('OUTSIDE_RECORDS');
        expect(fs.readdirSync(store)).toEqual(['.git']);
        expect(git(pub, 'status', '--porcelain')).toBe('');
    });
});
