/*
 * The futures access log check command, scripts/eval/futures-log-status.js (issue #459): whether the log verifies,
 * and with --against <ref> whether it extends the copy that ref's public hash file names in the private records store
 * (issue #572). Synthetic log lines and temporary git repositories only; no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const cli = require('../scripts/eval/futures-log-status');
const guard = require('../src/backtest/futuresguard');
const records = require('../src/backtest/recordsstore');
const {git, makeStore, addSalt, commitAll, makePublicRepo} = require('./fixtures/records-store');

const GENESIS = '0'.repeat(64);
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** `n` hash-chained lines in the futures log format. */
function logText(n) {
    let prev = GENESIS;
    let out = '';
    for (let i = 1; i <= n; i++) {
        const line = JSON.stringify({seq: i, time: '2026-12-09T10:00:00.000Z', approvalId: 'fut-go-1',
            from: '2025-11-30T00:00:00.000Z', to: null, boundary: '2025-12-01T00:00:00.000Z', commit: 'b'.repeat(40),
            prev});
        out += `${line}\n`;
        prev = sha256(line);
    }
    return out;
}

let dir;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-log-cli-'));
});

afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function runCli(argv, options = {}) {
    const out = [];
    const code = cli.run(argv, (line) => out.push(line), Object.assign({evalDir: dir}, options));
    return {code, out};
}

describe('futures-log-status', () => {
    test('a missing log verifies with 0 lines, exit 0', () => {
        const {code, out} = runCli([]);
        expect(code).toBe(0);
        expect(out).toEqual(expect.arrayContaining(['verifies:            yes', 'lines:               0',
            `log head:            ${GENESIS}`]));
    });

    test('a good log verifies; a broken one exits 1 and names the line', () => {
        fs.writeFileSync(path.join(dir, guard.LOG_FILE), logText(3));
        expect(runCli([]).code).toBe(0);
        const lines = logText(3).trim().split('\n');
        fs.writeFileSync(path.join(dir, guard.LOG_FILE), `${lines[0]}\n${lines[2]}\n`);
        const {code, out} = runCli([]);
        expect(code).toBe(1);
        expect(out).toContain('verifies:            NO (line 2 is malformed or out of sequence)');
    });

    test('--against: a log that extends the committed copy passes, and the copy\'s size is printed', () => {
        fs.writeFileSync(path.join(dir, guard.LOG_FILE), logText(3));
        const refs = [];
        const {code, out} = runCli(['--against', 'origin/master'], {readReference: (ref) => {
            refs.push(ref);
            return logText(2);
        }});
        expect(code).toBe(0);
        expect(refs).toEqual(['origin/master']);
        expect(out).toContain('compared against:    origin/master (2 published lines)');
        const one = runCli(['--against', 'x'], {readReference: () => logText(1)});
        expect(one.out).toContain('compared against:    x (1 published line)');
    });

    test('--against: lines cut off the end, or a deleted log, exit 1', () => {
        fs.writeFileSync(path.join(dir, guard.LOG_FILE), logText(1));
        const cut = runCli(['--against', 'origin/master'], {readReference: () => logText(2)});
        expect(cut.code).toBe(1);
        expect(cut.out).toContain('verifies:            NO (log has fewer lines than the reference copy)');
        fs.unlinkSync(path.join(dir, guard.LOG_FILE));
        const gone = runCli(['--against', 'origin/master'], {readReference: () => logText(2)});
        expect(gone.code).toBe(1);
    });

    test('--against a ref with no futures log yet is an empty copy: 0 published lines, any log extends it', () => {
        fs.writeFileSync(path.join(dir, guard.LOG_FILE), logText(2));
        const {code, out} = runCli(['--against', 'origin/master'], {readReference: () => ''});
        expect(code).toBe(0);
        expect(out).toContain('compared against:    origin/master (0 published lines)');
    });

    test('an unknown argument, or --against with no ref, is refused', () => {
        expect(() => runCli(['--bogus'])).toThrow('Unexpected argument: --bogus');
        expect(() => runCli(['--against'])).toThrow('Unexpected argument: --against');
    });

    test('a broken log prints how many lines verified before the bad one, not a line count', () => {
        const lines = logText(3).trim().split('\n');
        fs.writeFileSync(path.join(dir, guard.LOG_FILE), `${lines[0]}\n${lines[2]}\n`);
        expect(runCli([]).out).toContain('lines verified:      1 (before the bad line)');
    });

    describe('--expect-lines and --expect-head: values recorded outside the repo', () => {
        const headOf = (text) => sha256(text.trim().split('\n').pop());

        test('the recorded count and head pass', () => {
            fs.writeFileSync(path.join(dir, guard.LOG_FILE), logText(2));
            const {code, out} = runCli(['--expect-lines', '2', '--expect-head', headOf(logText(2))]);
            expect(code).toBe(0);
            expect(out).toContain('expected values:     yes');
            expect(runCli(['--expect-lines', '0']).code).toBe(1);
        });

        test('an uncommitted line cut off the end fails against the recorded count and head', () => {
            const head = headOf(logText(2));
            fs.writeFileSync(path.join(dir, guard.LOG_FILE), logText(1));
            const both = runCli(['--expect-lines', '2', '--expect-head', head]);
            expect(both.code).toBe(1);
            expect(both.out).toContain('expected values:     NO (the log holds 1 lines, 2 expected; the log head is ' +
                'not the expected one)');
            expect(runCli(['--expect-head', head]).code).toBe(1);
            fs.unlinkSync(path.join(dir, guard.LOG_FILE));
            expect(runCli(['--expect-lines', '2']).code).toBe(1);
        });

        test('with a log that does not verify, the expected values are not checked and the exit is 1', () => {
            const lines = logText(2).trim().split('\n');
            fs.writeFileSync(path.join(dir, guard.LOG_FILE), `${lines[1]}\n`);
            const {code, out} = runCli(['--expect-lines', '1']);
            expect(code).toBe(1);
            expect(out).toContain('expected values:     not checked (the log does not verify)');
        });

        test('a malformed count or head is refused', () => {
            for (const argv of [['--expect-lines', '-1'], ['--expect-lines', '01'], ['--expect-lines', 'x'],
                ['--expect-lines'], ['--expect-head', 'abc'], ['--expect-head', 'A'.repeat(64)], ['--expect-head']]) {
                expect(() => runCli(argv)).toThrow(`Unexpected argument: ${argv[0]}`);
            }
        });
    });
});

describe('the records store (issue #572)', () => {
    let store;
    let pub;

    beforeEach(() => {
        store = makeStore();
        pub = makePublicRepo();
    });

    afterEach(() => {
        fs.rmSync(store, {recursive: true, force: true});
        fs.rmSync(pub, {recursive: true, force: true});
    });

    const env = () => ({[records.RECORDS_ENV]: store});

    test('with no evalDir the log is read from <records-dir>/eval, named by --records-dir or the variable', () => {
        fs.mkdirSync(path.join(store, 'eval'));
        fs.writeFileSync(path.join(store, 'eval', guard.LOG_FILE), logText(2));
        const lines = [];
        expect(cli.run(['--records-dir', store], (l) => lines.push(l), {repoRoot: pub, env: {}})).toBe(0);
        expect(lines).toEqual(expect.arrayContaining(['futures access log:  <records-dir>/eval/futures-access.jsonl',
            'lines:               2']));
        expect(lines.join('\n')).not.toContain(store);
        expect(cli.run([], () => {}, {repoRoot: pub, env: env()})).toBe(0);
    });

    test('no store, or one that fails the shape check, throws with its code', () => {
        expect(() => cli.run([], () => {}, {repoRoot: pub, env: {}}))
            .toThrow(expect.objectContaining({code: 'RECORDS_DIR_MISSING'}));
        fs.chmodSync(store, 0o755);
        expect(() => cli.run([], () => {}, {repoRoot: pub, env: env()}))
            .toThrow(expect.objectContaining({code: 'RECORDS_DIR_MODE'}));
    });
});

describe('readReference', () => {
    let store;
    let pub;
    const LOG = 'eval/futures-access.jsonl';
    const pubGit = () => (args) => git(pub, ...args);
    const storeGit = () => (args) => git(store, ...args);

    /** Commit `text` as the store's log, then publish the store's hashes in the public repository. */
    function publish(text) {
        fs.mkdirSync(path.join(store, 'eval'), {recursive: true});
        fs.writeFileSync(path.join(store, LOG), text);
        commitAll(store, 'log');
        const hashes = records.computeHashes(records.checkClean(store, {repoRoot: pub}));
        fs.mkdirSync(path.join(pub, 'eval'), {recursive: true});
        fs.writeFileSync(path.join(pub, records.HASH_FILE), records.renderHashFile(hashes));
        commitAll(pub, 'hashes');
        return hashes;
    }

    beforeEach(() => {
        store = addSalt(makeStore());
        pub = makePublicRepo();
    });

    afterEach(() => {
        fs.rmSync(store, {recursive: true, force: true});
        fs.rmSync(pub, {recursive: true, force: true});
    });

    test('returns the log at the store commit the ref\'s hash file names, which has the listed sha256', () => {
        publish(logText(2));
        // A line added to the store after publishing is not part of the published copy
        fs.writeFileSync(path.join(store, LOG), logText(3));
        commitAll(store, 'later');
        expect(cli.readReference('HEAD', pubGit(), storeGit())).toBe(logText(2));
    });

    test('a ref with no hash file, or a hash file that lists no log, is an empty copy', () => {
        expect(cli.readReference('HEAD', pubGit(), storeGit())).toBe('');
        fs.writeFileSync(path.join(store, 'note.txt'), 'x\n');
        commitAll(store, 'note');
        const hashes = records.computeHashes(records.checkClean(store, {repoRoot: pub}));
        fs.mkdirSync(path.join(pub, 'eval'), {recursive: true});
        fs.writeFileSync(path.join(pub, records.HASH_FILE), records.renderHashFile(hashes));
        commitAll(pub, 'hashes');
        expect(cli.readReference('HEAD', pubGit(), storeGit())).toBe('');
    });

    test('a store that lacks the named commit, or a copy with another sha256, throws', () => {
        const hashes = publish(logText(2));
        const other = makeStore();
        try {
            expect(() => cli.readReference('HEAD', pubGit(), (args) => git(other, ...args)))
                .toThrow(`The records store does not hold the commit ${hashes.head} that HEAD names`);
        } finally {
            fs.rmSync(other, {recursive: true, force: true});
        }
        const forged = records.renderHashFile({head: hashes.head, entries: new Map([[LOG, 'e'.repeat(64)]])});
        fs.writeFileSync(path.join(pub, records.HASH_FILE), forged);
        commitAll(pub, 'forged');
        expect(() => cli.readReference('HEAD', pubGit(), storeGit()))
            .toThrow(`The log at the records store commit ${hashes.head} does not have the digest HEAD lists`);
    });

    test('an unknown ref or a bad name throws; a git error while listing the tree throws', () => {
        expect(() => cli.readReference('origin/nope', pubGit(), storeGit())).toThrow('Unknown git ref: origin/nope');
        expect(() => cli.readReference('-x', pubGit(), storeGit())).toThrow('Invalid git ref: -x');
        expect(() => cli.readReference('a b', pubGit(), storeGit())).toThrow('Invalid git ref');
        const broken = (args) => {
            if (args[0] === 'ls-tree') throw new Error('fatal: bad tree object');
            return 'c'.repeat(40);
        };
        expect(() => cli.readReference('origin/master', broken, storeGit())).toThrow('bad tree object');
    });

    test('with real git: HEAD reads (a string), and a ref that does not exist throws', () => {
        expect(typeof cli.readReference('HEAD')).toBe('string');
        expect(() => cli.readReference('no-such-ref-for-the-futures-log-test')).toThrow('Unknown git ref');
    });
});
