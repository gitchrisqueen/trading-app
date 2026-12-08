/*
 * The futures access log check command, scripts/eval/futures-log-status.js (issue #459): whether the log verifies,
 * and with --against <ref> whether it extends the copy committed on that ref. Synthetic log lines only; no network.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const cli = require('../scripts/eval/futures-log-status');
const guard = require('../src/backtest/futuresguard');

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
        expect(out).toContain('compared against:    origin/master (2 committed lines)');
        const one = runCli(['--against', 'x'], {readReference: () => logText(1)});
        expect(one.out).toContain('compared against:    x (1 committed line)');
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

    test('--against a ref with no futures log yet is an empty copy: 0 committed lines, any log extends it', () => {
        fs.writeFileSync(path.join(dir, guard.LOG_FILE), logText(2));
        const {code, out} = runCli(['--against', 'origin/master'], {readReference: () => ''});
        expect(code).toBe(0);
        expect(out).toContain('compared against:    origin/master (0 committed lines)');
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

describe('readReference', () => {
    const LOG = 'eval/futures-access.jsonl';
    const fakeGit = (files, {broken = false} = {}) => (args) => {
        if (args[0] === 'rev-parse') {
            if (args[3] !== 'origin/master^{commit}') throw new Error('unknown');
            return 'c'.repeat(40);
        }
        if (args[0] === 'ls-tree') {
            if (broken) throw new Error('fatal: bad tree object');
            expect(args).toEqual(['ls-tree', '--name-only', 'origin/master^{commit}', '--', LOG]);
            return `origin/master:${LOG}` in files ? `${LOG}\n` : '';
        }
        return files[args[1]];
    };

    test('returns the committed log of the ref', () => {
        const text = logText(2);
        expect(cli.readReference('origin/master', fakeGit({'origin/master:eval/futures-access.jsonl': text})))
            .toBe(text);
    });

    test('a ref without the file is an empty copy; an unknown ref or a bad name throws', () => {
        expect(cli.readReference('origin/master', fakeGit({}))).toBe('');
        expect(() => cli.readReference('origin/nope', fakeGit({}))).toThrow('Unknown git ref: origin/nope');
        expect(() => cli.readReference('-x', fakeGit({}))).toThrow('Invalid git ref: -x');
        expect(() => cli.readReference('a b', fakeGit({}))).toThrow('Invalid git ref');
    });

    test('a git error while listing the tree throws: it is never read as an empty copy', () => {
        expect(() => cli.readReference('origin/master', fakeGit({}, {broken: true}))).toThrow('bad tree object');
    });

    test('with real git: HEAD reads (a string), and a ref that does not exist throws', () => {
        expect(typeof cli.readReference('HEAD')).toBe('string');
        expect(() => cli.readReference('no-such-ref-for-the-futures-log-test')).toThrow('Unknown git ref');
    });
});
