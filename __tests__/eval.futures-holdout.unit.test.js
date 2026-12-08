/*
 * The futures holdout command line, scripts/eval/futures-holdout.js (issue #441): its arguments, its exit codes and the
 * re-run cause path. The read itself is tested in backtest.futuresholdout.run.unit.test.js. Synthetic fixtures only.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const cli = require('../scripts/eval/futures-holdout');
const holdout = require('../src/backtest/futuresholdout');
const {makeSetup, logLines} = require('./fixtures/futures-holdout-setup');
const {writeSyntheticOverlay} = require('./fixtures/calendar-overlay');

let dir;
let s;

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-holdout-cli-'));
    const dataset = path.join(dir, 'cme');
    fs.mkdirSync(dataset);
    fs.writeFileSync(path.join(dataset, 'manifest.json'), '{}');
    writeSyntheticOverlay(dataset);
    s = makeSetup(dataset, holdout.HOLDOUT_WINDOW, {sets: {'es-daily': null, 'es-hourly': null, 'nq-daily': null,
        'nq-hourly': null, 'gc-daily': null, 'gc-hourly': null}});
});

afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true});
    fs.rmSync(s.dir, {recursive: true, force: true});
});

describe('arguments', () => {
    test('exactly one of --sets and --log-rerun-cause, each with a value', () => {
        expect(cli.parseArgs(['--sets', 'x.json'])).toEqual({sets: 'x.json'});
        expect(cli.parseArgs(['--sets', 'x.json', '--score', 's.json'])).toEqual({sets: 'x.json', score: 's.json'});
        expect(() => cli.parseArgs(['--log-rerun-cause', 'a', '--score', 's.json'])).toThrow(/usage/);
        expect(() => cli.parseArgs(['--score', 's.json'])).toThrow(/usage/);
        expect(cli.parseArgs(['--log-rerun-cause', 'a reboot'])).toEqual({cause: 'a reboot'});
        expect(() => cli.parseArgs([])).toThrow(/usage/);
        expect(() => cli.parseArgs(['--sets', 'a', '--log-rerun-cause', 'b'])).toThrow(/usage/);
        expect(() => cli.parseArgs(['--sets'])).toThrow('Missing value for --sets');
        expect(() => cli.parseArgs(['--approval-id', 'x'])).toThrow('Unexpected argument: --approval-id');
        expect(cli.parseArgs(['--check-freeze'])).toEqual({checkFreeze: true});
        expect(() => cli.parseArgs(['--check-freeze', '--sets', 'x'])).toThrow('Unexpected argument: --check-freeze');
    });

    test('--check-freeze: 0 and a summary for a readable block; 1 and the code for one the read would refuse',
        async () => {
            expect(await cli.main(['--check-freeze'], s.options)).toBe(0);
            expect(s.printed.pop()).toMatch(new RegExp(`^freeze block readable: approval id ${holdout.APPROVAL_ID}, ` +
                'frozen commit f{40}, dataset manifest.json sha256 [0-9a-f]{64}, 6 config lines$'));
            fs.writeFileSync(s.paths.docPath, fs.readFileSync(s.paths.docPath, 'utf8')
                .replace(/^- Config `[^`]*gc-hourly[^\n]*\n/m, ''));
            expect(await cli.main(['--check-freeze'], s.options)).toBe(1);
            expect(s.printed.pop()).toMatch(/FREEZE_INCOMPLETE: .*fsd-gc-hourly/);
            expect(logLines(s.paths.evalDir)).toEqual([]);
        });

    test('a bad argument prints the usage and exits 1', async () => {
        const printed = [];
        expect(await cli.main(['--bogus', '1'], {print: (m) => printed.push(m)})).toBe(1);
        expect(printed[0]).toMatch(/^Unexpected argument: --bogus/);
    });
});

describe('exit codes', () => {
    test('0 when the command finishes (here: no cell has a set, so nothing is read)', async () => {
        const options = Object.assign({}, s.options);
        delete options.sets;
        delete options.score;
        expect(await cli.main(['--sets', s.paths.sets, '--score', s.paths.score], options)).toBe(0);
        expect(s.printed.some((m) => m.includes('## Pooled: not run'))).toBe(true);
    });

    test('1 for a refusal before the read, with its code', async () => {
        s.state.status = ' M src/app.js\n';
        expect(await cli.main(['--sets', s.paths.sets, '--score', s.paths.score], s.options)).toBe(1);
        expect(s.printed.pop()).toMatch(/^\[futures-holdout\] FuturesHoldoutError TREE_DIRTY: The tree is not clean/);
    });

    test('1 without --score: the out-of-sample gate refuses, nothing is logged (issue #525)', async () => {
        expect(await cli.main(['--sets', s.paths.sets], s.options)).toBe(1);
        expect(s.printed.pop()).toMatch(/^\[futures-holdout\] FuturesHoldoutError SCORE_MISSING: Name the committed/);
        s.writeScore({verdicts: {a8: 'fail'}});
        expect(await cli.main(['--sets', s.paths.sets, '--score', s.paths.score], s.options)).toBe(1);
        expect(s.printed.pop()).toMatch(/SCORE_A8_FAILED/);
        expect(logLines(s.paths.evalDir)).toEqual([]);
    });

    test('--log-rerun-cause: refused with exit 1 when there was no read; nothing is logged', async () => {
        expect(await cli.main(['--log-rerun-cause', 'the host rebooted'], s.options)).toBe(1);
        expect(s.printed.pop()).toMatch(/NO_READ/);
        expect(logLines(s.paths.evalDir)).toEqual([]);
    });

    test('--log-rerun-cause after an interrupted first attempt: logged, exit 0', async () => {
        s.writeSets({'es-daily': 'c01', 'es-hourly': null, 'nq-daily': null, 'nq-hourly': null, 'gc-daily': null,
            'gc-hourly': null});
        const killed = Object.assign({}, s.options, {deps: Object.assign({}, s.options.deps, {
            dataStartMs: () => 0,
            replayInMemory: async () => {
                s.proc.emit('SIGTERM', 'SIGTERM');
                throw new Error('going away');
            }})});
        delete killed.sets;
        delete killed.score;
        expect(await cli.main(['--sets', s.paths.sets, '--score', s.paths.score], killed)).toBe(2);
        expect(await cli.main(['--log-rerun-cause', 'the host rebooted'], s.options)).toBe(0);
        expect(s.printed.pop()).toBe('Logged the re-run cause for fsd-holdout-a2: access log line 2. Record it in ' +
            'the Decision-Log before the re-run.');
        expect(logLines(s.paths.evalDir)).toHaveLength(2);
    });
});
