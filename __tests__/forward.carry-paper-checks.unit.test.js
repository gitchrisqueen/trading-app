/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner's start checks and CLI (scripts/forward/carry-paper.js, issue #338), as sections 5.1, 5.3
 * and 6 of docs/go-no-go/forward-test-carry-testnet.md fix them: the order of the checks (frozen commit, config and
 * lockfile hashes, CARRY_FWD_POINT0, the public host, the exchange clock, the ledger created or opened), one ALERT
 * line and a non-zero exit per refusal, `--preflight` (no ledger call and no write on the attempt's folder), and
 * `--scratch-state` (the ledger created or opened there, and never a decision). Doubles built to section 5.3 only
 * (__mocks__/carryPaperDoubles.js): no network, no real ledger.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runner = require('../scripts/forward/carry-paper');
const checks = require('../scripts/forward/carry-paper-checks');
const interfaces = require('../scripts/forward/carry-paper-interfaces');
const modules = require('../scripts/forward/carry-paper-modules');
const D = require('../__mocks__/carryPaperDoubles');

const MINUTE = 60000;
const HOUR = 3600000;
const DAY = 24 * HOUR;
const COMMIT = 'a'.repeat(40);
const POINT0 = '2026-12-09T08:00:00Z';
const P0 = Date.parse(POINT0);
// 2026-12-05 08:03 UTC: before point 0; the runner's clock is injected
const NOW = Date.UTC(2026, 11, 5, 8, 3);
const CONFIG_PATH = runner.CONFIG_PATH;
const CONFIG_BYTES = fs.readFileSync(CONFIG_PATH);
const LOCK = Buffer.from('a lockfile');
const LOCK_SHA = crypto.createHash('sha256').update(LOCK).digest('hex');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

let tmp;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-paper-'));
});
afterEach(() => {
    fs.rmSync(tmp, {recursive: true, force: true});
});

/** A copy of the committed config with `edit` applied and the test lockfile's hash; returns its path and sha256. */
function configCopy(edit = (c) => c, name = 'config.json') {
    const c = JSON.parse(CONFIG_BYTES.toString('utf8'));
    c.packageLockSha256 = LOCK_SHA;
    const bytes = JSON.stringify(edit(c), null, 2);
    const p = path.join(tmp, name);
    fs.writeFileSync(p, bytes);
    return {path: p, sha: sha256(bytes)};
}

/**
 * A run of main() with every dependency injected; returns the exit code, the output lines and the doubles.
 * `readerOptions` go to fakeReader (it shares the run's clock); `reader` replaces it.
 */
async function run({argv = ['--preflight'], env = {}, config, readerOptions = {}, reader, store, paper,
    head = COMMIT, now = NOW, horizon, lock = LOCK, dirEntries = {}, existing = [], hooks, ledgerModule,
    paperAccount, readerDep} = {}) {
    const out = [];
    const err = [];
    const cfg = config || configCopy();
    const clock = D.fakeClock(now, {horizonMs: horizon === undefined ? now + 1 : horizon});
    const r = reader || D.fakeReader(Object.assign({clock, rowRate: () => 0.00001, barPrice: () => 10000},
        readerOptions));
    const s = store || D.fakeLedgerStore();
    const p = paper || D.fakePaperAccount();
    let code;
    try {
        code = await runner.main({
            argv,
            env: Object.assign({CARRY_FWD_EXPECTED_COMMIT: COMMIT, CARRY_FWD_CONFIG_SHA256: cfg.sha,
                CARRY_FWD_POINT0: POINT0, TRADING_KILL_SWITCH_FILE: KILL_SWITCH(tmp)}, env),
            deps: {
                configPath: cfg.path,
                packageLock: typeof lock === 'function' ? lock : () => lock,
                homeDir: tmp,
                gitHead: typeof head === 'function' ? head : () => head,
                clock,
                reader: readerDep || (() => r),
                ledgerModule: ledgerModule || (() => s),
                paperAccount: paperAccount || (() => p),
                files: {ledgerExists: (dir) => s.exists(dir), dirEntries: (dir) => dirEntries[dir] || [],
                    exists: (file) => existing.includes(file)},
                hooks,
                stdout: (line) => out.push(line),
                stderr: (line) => err.push(line),
                rethrow: (e) => e.name === 'HorizonReached',
            },
        });
    } catch (e) {
        if (e.name !== 'HorizonReached') {
            throw e;
        }
        code = 'horizon';
    }
    return {code, out, err, reader: r, store: s, paper: p, clock};
}

const alerts = (lines) => lines.filter(l => l.startsWith('ALERT | carry-fwd | '));
const STATE = (t) => path.join(t, 'carry-fwd', 'carry-paper-a1');
const KILL_SWITCH = (t) => path.join(STATE(t), 'kill-switch');

describe('the runner config', () => {
    test('is a committed JSON file whose keys are fixed; the market host is www.deribit.com', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        expect(config.marketHost).toBe('www.deribit.com');
        expect(Object.keys(config).sort()).toEqual(['attemptId', 'instrument', 'killSwitchFile', 'label',
            'marketHost', 'packageLockSha256', 'reader', 'rules', 'stateDir', 'strategyConfig', 'timings',
            'version'].sort());
        expect(config.version).toBe(3);
        expect(config.instrument).toBe('BTC-PERPETUAL');
        expect(config.strategyConfig).toBe('backtests/go-no-go/g2-carry.run.json');
    });

    test('holds the timings of section 1.5 and the reader limits of section 5.3', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        expect(config.timings).toEqual({firstTryMs: 5000, retryEveryMs: 10000, decisionLastTryMs: 110000,
            decisionDeadlineMs: 120000, recordWithinMs: 60000, fillFirstTryMs: 70000, fillLastTryMs: 1790000,
            fillDeadlineMs: 1800000, clockToleranceMs: 5000, killSwitchCheckMs: 300000, restartReadMs: 300000});
        expect(config.reader).toEqual({timeoutMs: 10000, maxResponseBytes: 5000000, maxBarsPerCall: 5000,
            maxRows: 20000});
        expect(config.packageLockSha256).toMatch(/^[0-9a-f]{64}$/);
    });

    test('holds no host path: state folder and kill switch are relative, inside the home folder', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        for (const key of ['stateDir', 'killSwitchFile']) {
            expect(path.isAbsolute(config[key])).toBe(false);
            expect(config[key].split(/[\\/]/)).not.toContain('..');
        }
        expect(CONFIG_BYTES.toString('utf8')).not.toMatch(/\/home\/|\/Users\/|~\//);
        // the committed kill-switch path lies inside the committed state folder
        expect(path.relative(path.resolve('/', config.stateDir), path.resolve('/', config.killSwitchFile)))
            .toBe('kill-switch');
    });

    test('a config with an unknown key, a bad path, id, hash or timing is refused', () => {
        const bad = (edit) => () => runner.loadConfig(configCopy(edit).path);
        expect(bad(c => Object.assign(c, {extra: 1}))).toThrow(/unknown key extra/);
        expect(bad(c => Object.assign(c, {stateDir: '/var/x'}))).toThrow(/relative/);
        expect(bad(c => Object.assign(c, {killSwitchFile: '../x'}))).toThrow(/relative/);
        // the kill-switch path lies inside the state folder: the unit binds only that folder (ProtectHome=tmpfs)
        expect(bad(c => Object.assign(c, {killSwitchFile: 'carry-fwd/carry-paper-a1.kill-switch'})))
            .toThrow(/killSwitchFile must lie inside stateDir/);
        expect(bad(c => Object.assign(c, {killSwitchFile: 'carry-fwd/carry-paper-a1'})))
            .toThrow(/killSwitchFile must lie inside stateDir/);
        expect(bad(c => Object.assign(c, {killSwitchFile: 'carry-fwd/carry-paper-a1x/kill-switch'})))
            .toThrow(/killSwitchFile must lie inside stateDir/);
        expect(bad(c => Object.assign(c, {stateDir: ''}))).toThrow(/stateDir/);
        expect(bad(c => {
            delete c.version;
            return c;
        })).toThrow(/missing key version/);
        expect(bad(c => Object.assign(c, {version: 2}))).toThrow(/version must be 3/);
        expect(bad(c => Object.assign(c, {label: ''}))).toThrow(/label/);
        expect(bad(c => Object.assign(c, {attemptId: 'A1/x'}))).toThrow(/attemptId/);
        expect(bad(c => Object.assign(c, {packageLockSha256: 'x'}))).toThrow(/packageLockSha256/);
        expect(bad(c => Object.assign(c, {timings: null}))).toThrow(/timings must be an object/);
        expect(bad(c => Object.assign(c, {reader: []}))).toThrow(/reader must be an object/);
        expect(bad(c => Object.assign(c.timings, {extra: 1}) && c)).toThrow(/timings has an unknown key extra/);
        expect(bad(c => Object.assign(c.timings, {firstTryMs: -1}) && c)).toThrow(/firstTryMs/);
        expect(bad(c => Object.assign(c.reader, {timeoutMs: 1.5}) && c)).toThrow(/reader\.timeoutMs/);
        fs.writeFileSync(path.join(tmp, 'bad.json'), '{');
        expect(() => runner.loadConfig(path.join(tmp, 'bad.json'))).toThrow(/not valid JSON/);
        fs.writeFileSync(path.join(tmp, 'arr.json'), '[]');
        expect(() => runner.loadConfig(path.join(tmp, 'arr.json'))).toThrow(/object/);
    });

    test.each([
        [{decisionLastTryMs: 115000}, /decisionLastTryMs \+ reader.timeoutMs <= decisionDeadlineMs/],
        [{decisionDeadlineMs: 130000, decisionLastTryMs: 110000}, /recordWithinMs <= 08:03:00/],
        [{firstTryMs: 120000}, /firstTryMs < decisionLastTryMs/],
        [{fillFirstTryMs: 1790000}, /fillFirstTryMs < fillLastTryMs/],
        [{fillLastTryMs: 1795000}, /fillLastTryMs \+ reader.timeoutMs <= fillDeadlineMs/],
        [{retryEveryMs: 5000}, /retryEveryMs >= reader.timeoutMs/],
    ])('timings %p break the order of section 1.5', (change, why) => {
        expect(() => runner.loadConfig(configCopy(c => Object.assign(c.timings, change) && c).path)).toThrow(why);
    });

    test('a reader row limit below one bar read is refused', () => {
        expect(() => runner.loadConfig(configCopy(c => Object.assign(c.reader, {maxRows: 10000}) && c).path))
            .toThrow(/one bar read stays under reader\.maxRows/);
        expect(() => runner.loadConfig(configCopy(c => {
            c.reader.maxRowsPerRead = c.reader.maxRows;
            delete c.reader.maxRows;
            return c;
        }).path)).toThrow(/reader has an unknown key maxRowsPerRead/);
    });

    test('holds the runner constants of ruling 5, and refuses any other value', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        expect(config.rules).toEqual({restartReadFailExitCode: 1, restartSnapshotPointMs: null,
            peakSnapshotReasons: ['daily', 'end'], lateStartMissAlert: 'read-failed'});
        expect(config.rules).toBe(runner.RULES);
        expect(config.timings.restartReadMs).toBe(300000);
        const bad = (edit) => () => runner.loadConfig(configCopy(edit).path);
        expect(bad(c => Object.assign(c, {rules: []}))).toThrow(/rules must be an object/);
        expect(bad(c => Object.assign(c.rules, {extra: 1}) && c)).toThrow(/rules has an unknown key extra/);
        expect(bad(c => Object.assign(c.rules, {restartSnapshotPointMs: 0}) && c))
            .toThrow(/rules\.restartSnapshotPointMs must be null/);
        expect(bad(c => Object.assign(c.rules, {peakSnapshotReasons: ['daily', 'end', 'restart']}) && c))
            .toThrow(/peakSnapshotReasons/);
        expect(bad(c => {
            delete c.rules.lateStartMissAlert;
            return c;
        })).toThrow(/lateStartMissAlert must be "read-failed"/);
        expect(bad(c => Object.assign(c.rules, {restartReadFailExitCode: 0}) && c)).toThrow(/restartReadFailExitCode/);
    });

    test('the reader limits must equal the reader module\'s exported constants, or the runner will not start', () => {
        const reader = require('../src/forward/publicreader');
        const config = runner.loadConfig(CONFIG_PATH);
        expect(runner.READER_CONSTANTS).toEqual({timeoutMs: 'DEFAULT_TIMEOUT_MS',
            maxResponseBytes: 'MAX_RESPONSE_BYTES', maxBarsPerCall: 'MAX_BARS_PER_CALL', maxRows: 'MAX_ROWS'});
        expect(() => runner.checkReaderLimits(config.reader, reader)).not.toThrow();
        for (const key of Object.keys(runner.READER_CONSTANTS)) {
            const changed = Object.assign({}, config.reader, {[key]: config.reader[key] - 1});
            expect(() => runner.checkReaderLimits(changed, reader)).toThrow(new RegExp(`reader\\.${key} is`));
        }
    });

    test('the reader is built with the host, the timeout and the three limits only', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        const seen = [];
        const fake = Object.assign({}, require('../src/forward/publicreader'), {
            createPublicReader: (options) => seen.push(options) && {}});
        runner.buildReader(config, fake);
        expect(seen).toEqual([{host: 'www.deribit.com', timeoutMs: 10000, maxResponseBytes: 5000000, maxRows: 20000,
            maxBarsPerCall: 5000}]);
        expect(() => runner.buildReader(Object.assign({}, config, {reader: Object.assign({}, config.reader,
            {maxRows: 1})}), fake)).toThrow(/reader\.maxRows is 1/);
        // the default dependency builds the real reader from the committed config
        expect(Object.keys(runner.DEFAULT_DEPS.reader(config)).sort()).toEqual(['fundingRows', 'minuteBar',
            'minuteBars', 'rpc', 'serverTime']);
    });

    test('a config whose reader limit differs from the reader\'s refuses the start with one modules ALERT line',
        async () => {
            const r = await run({argv: ['--preflight'], readerDep: runner.DEFAULT_DEPS.reader,
                config: configCopy(c => Object.assign(c.reader, {maxRows: 15000}) && c)});
            expect(r.code).toBe(1);
            expect(alerts(r.err)).toEqual([expect.stringMatching(
                /^ALERT \| carry-fwd \| modules: config reader\.maxRows is 15000, the reader's MAX_ROWS is 20000 \|/)]);
        });
});

describe('argument parsing', () => {
    test('--preflight and --scratch-state <dir>; anything else is refused', () => {
        expect(runner.parseArgs([])).toEqual({preflight: false, scratchState: null});
        expect(runner.parseArgs(['--preflight', '--scratch-state', '/s'])).toEqual({preflight: true,
            scratchState: '/s'});
        expect(runner.parseArgs(['--scratch-state=/s'])).toEqual({preflight: false, scratchState: '/s'});
        expect(() => runner.parseArgs(['--scratch-state'])).toThrow(/needs a folder/);
        expect(() => runner.parseArgs(['--scratch-state', '--preflight'])).toThrow(/needs a folder/);
        expect(() => runner.parseArgs(['--scratch-state='])).toThrow(/needs a folder/);
        expect(() => runner.parseArgs(['--smoke'])).toThrow(/unknown argument --smoke/);
        expect(() => runner.parseArgs(['--preflight', '--preflight'])).toThrow(/twice/);
    });

    test('a refused argument is one ALERT line and a non-zero exit', async () => {
        const r = await run({argv: ['--live']});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| arguments: unknown argument --live \| /);
        expect(r.reader.calls).toEqual([]);
    });
});

describe('check a: frozen commit, config hash and lockfile hash (OF4)', () => {
    test('a missing or different commit is refused before anything else', async () => {
        for (const env of [{CARRY_FWD_EXPECTED_COMMIT: ''}, {CARRY_FWD_EXPECTED_COMMIT: 'b'.repeat(40)}]) {
            const r = await run({env});
            expect(r.code).not.toBe(0);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| OF4 commit/);
            expect(r.reader.calls).toEqual([]);
            expect(r.store.calls).toEqual([]);
        }
    });

    test('an unreadable checkout head is refused', async () => {
        const r = await run({head: () => {
            throw new Error('no HEAD');
        }});
        // not OF4: a HEAD that cannot be read is no value that differs (ruling on #381)
        expect(r.code).toBe(1);
        expect(r.err[0]).toMatch(
            /^ALERT \| carry-fwd \| commit unreadable: the checkout's HEAD cannot be read \(no HEAD\)/);
    });

    test('a missing or different config sha256 is refused', async () => {
        for (const env of [{CARRY_FWD_CONFIG_SHA256: undefined}, {CARRY_FWD_CONFIG_SHA256: '0'.repeat(64)}]) {
            const r = await run({env});
            expect(r.code).not.toBe(0);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| OF4 config sha256/);
            expect(r.reader.calls).toEqual([]);
        }
    });

    test('a missing config file, or one that is not valid, is one ALERT line', async () => {
        let r = await run({config: {path: path.join(tmp, 'absent.json'), sha: '0'.repeat(64)}});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| config: /);
        const p = path.join(tmp, 'config.json');
        fs.writeFileSync(p, '[]');
        r = await run({config: {path: p, sha: sha256('[]')}});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| config: .*JSON object/);
        expect(r.reader.calls).toEqual([]);
    });

    test('the sha256 is of the config file\'s bytes: one changed byte is refused', async () => {
        const c = configCopy();
        fs.appendFileSync(c.path, ' ');
        const r = await run({config: c});
        expect(r.err[0]).toMatch(/OF4 config sha256/);
    });

    test('package-lock.json\'s sha256 must equal the config\'s', async () => {
        let r = await run({lock: Buffer.from('another lockfile')});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| OF4 package-lock: .* not [0-9a-f]{64}/);
        r = await run({lock: () => {
            throw new Error('ENOENT');
        }});
        // an unreadable lockfile is not a mismatch (ruling on #381): one ALERT line, exit 1
        expect(r.code).toBe(1);
        expect(r.err[0]).toMatch(/package-lock unreadable: package-lock\.json cannot be read \(ENOENT\)/);
        expect(r.reader.calls).toEqual([]);
    });

    test('compares the head read from the checkout itself, case-insensitively for hex only', () => {
        const sha = '1'.repeat(64);
        expect(checks.checkFrozen({expectedCommit: COMMIT, head: COMMIT.toUpperCase(), expectedSha: sha,
            configSha: sha}).ok).toBe(true);
        expect(checks.checkFrozen({expectedCommit: 'zz', head: 'zz', expectedSha: sha, configSha: sha}).ok)
            .toBe(false);
        // A head that is not a string (the runner reads it as unreadable before this, #383) is never a match
        expect(checks.checkFrozen({expectedCommit: COMMIT, head: undefined, expectedSha: sha, configSha: sha}))
            .toMatchObject({ok: false, which: 'commit',
                reason: `the checkout is at an unreadable head, not ${COMMIT}`});
    });
});

describe('check b: CARRY_FWD_POINT0', () => {
    test.each([
        [undefined, /unset/],
        ['', /unset/],
        ['2026-12-09T08:30:00Z', /exactly 08:00:00 UTC/],
        ['2026-12-09T08:00:01Z', /exactly 08:00:00 UTC/],
        ['2026-12-08T08:00:00Z', /before 2026-12-09T08:00:00Z/],
        ['2026-12-09T08:00:00+00:00', /ISO UTC time/],
        ['2026-12-09 08:00:00Z', /ISO UTC time/],
        ['2026-02-30T08:00:00Z', /ISO UTC time/],
        ['tomorrow', /ISO UTC time/],
    ])('%s is refused', async (value, why) => {
        const r = await run({env: {CARRY_FWD_POINT0: value}});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| point 0: /);
        expect(r.err[0]).toMatch(why);
        expect(r.reader.calls).toEqual([]);
    });

    test.each(['2026-12-09T08:00:00Z', '2026-12-09T08:00:00.000Z', '2027-03-01T08:00:00Z'])('%s is accepted',
        (value) => {
            expect(checks.checkPoint0(value)).toEqual({ok: true, ms: Date.parse(value)});
        });
});

describe('check c: the public host is exactly www.deribit.com', () => {
    test.each(['www.deribit.com.evil.io', 'test.deribit.com', 'WWW.DERIBIT.COM', 'www.Deribit.com',
        'www.deribit.com:443', 'www.deribit.com:8443', 'www.deribit.com.', 'https://www.deribit.com', 'deribit.com',
        ' www.deribit.com', 'www.deribit.com/', 'evil.io/www.deribit.com', 'www.deribit.com@evil.io',
        'www.deribit.com.example', 'www.deribit.com@x', '', null, 7])('%p is refused', (host) => {
        const r = checks.checkHost(host);
        expect(r.ok).toBe(false);
        expect(r.reason).toMatch(/must be exactly www\.deribit\.com/);
    });

    test('www.deribit.com is accepted', () => {
        expect(checks.checkHost('www.deribit.com')).toEqual({ok: true});
    });

    test.each(['test.deribit.com', 'www.deribit.com.example', 'www.deribit.com.', 'WWW.DERIBIT.COM',
        'www.deribit.com:443', 'www.deribit.com@x'])(
        'a config naming %p, with its own hash, is refused at start before any read', async (host) => {
            const r = await run({config: configCopy(c => Object.assign(c, {marketHost: host}))});
            expect(r.code).not.toBe(0);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| host: /);
            expect(r.reader.calls).toEqual([]);
        });
});

describe('check d: the exchange clock, through the reader, within 5 s', () => {
    test('5 s off either way passes; more is refused with one ALERT', async () => {
        for (const off of [5000, -5000, 0]) {
            const r = await run({readerOptions: {skewMs: off}});
            expect(alerts(r.err)).toEqual([]);
            expect(r.code).toBe(0);
        }
        for (const off of [5001, -5001, 60000]) {
            const r = await run({readerOptions: {skewMs: off}});
            expect(r.code).not.toBe(0);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| clock: /);
            expect(r.store.calls).toEqual([]);
        }
    });

    test('an unreachable clock or a bad answer is refused', async () => {
        let r = await run({readerOptions: {onCall: () => {
            throw new D.PublicReadError('ECONNRESET', true);
        }}});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| clock: .*ECONNRESET/);
        const clock = D.fakeClock(NOW);
        const bad = D.fakeReader({clock});
        bad.serverTime = async () => ({ms: 'noon'});
        r = await run({reader: bad});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| clock: /);
    });

    test('a reader that is missing, or misses a call of section 5.3, is refused', async () => {
        let r = await run({reader: {serverTime() {}}});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| modules: the public data reader has no fundingRows\(\)/);
        const out = [];
        const code = await runner.main({argv: ['--preflight'], env: {CARRY_FWD_EXPECTED_COMMIT: COMMIT,
            CARRY_FWD_CONFIG_SHA256: configCopy().sha, CARRY_FWD_POINT0: POINT0,
            TRADING_KILL_SWITCH_FILE: KILL_SWITCH(tmp)},
        deps: {configPath: path.join(tmp, 'config.json'), packageLock: () => LOCK, gitHead: () => COMMIT,
            homeDir: tmp, stdout: () => {}, stderr: (l) => out.push(l), reader: () => {
                throw new Error('the reader module has not landed (#343)');
            }}});
        expect(code).not.toBe(0);
        expect(out[0]).toMatch(/modules: the reader module has not landed \(#343\)/);
        r = await run();
        expect(r.code).toBe(0);
    });

    test('measures against the midpoint of the request', () => {
        expect(checks.checkClock({serverMs: 1000, before: 0, after: 2000, toleranceMs: 0}).ok).toBe(true);
        expect(checks.checkClock({serverMs: 1000, before: 0, after: 2000, toleranceMs: 0}).offsetMs).toBe(0);
    });
});

describe('check e: the ledger, created at the first start and opened after', () => {
    test('a first start (no ledger) creates it with the POINT0 line of section 5.3', async () => {
        const scratch = path.join(tmp, 'scratch');
        const r = await run({argv: ['--preflight', '--scratch-state', scratch]});
        expect(r.code).toBe(0);
        expect(r.store.calls.filter(c => /Ledger$/.test(c.method))).toEqual([{method: 'createLedger', dir: scratch}]);
        const [line] = r.store.folders.get(scratch);
        expect(line).toEqual({seq: 0, kind: 'point0', prev: '0'.repeat(64), point0Ms: P0, point0: POINT0,
            attemptId: 'carry-paper-a1', commit: COMMIT, configSha256: configCopy().sha, startingEquityBtc: 1,
            approvalId: 'ruling-279-2026-12-05', schema: 1});
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| ledger \| ok \| created, scratch state/.test(l)))
            .toBe(true);
    });

    test('a later start opens it; a second run with another valid point 0 is refused', async () => {
        const scratch = path.join(tmp, 'scratch');
        const store = D.fakeLedgerStore();
        expect((await run({argv: ['--preflight', '--scratch-state', scratch], store})).code).toBe(0);
        let r = await run({argv: ['--preflight', '--scratch-state', scratch], store});
        expect(r.code).toBe(0);
        expect(r.out.some(l => /ledger \| ok \| opened, scratch state/.test(l))).toBe(true);
        r = await run({argv: ['--preflight', '--scratch-state', scratch], store,
            env: {CARRY_FWD_POINT0: '2026-12-10T08:00:00Z'}});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        // openLedger itself refuses: the runner passes this start's POINT0 line as expectedPoint0
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: the POINT0 line differs from the expected value/);
        const opened = store.calls.filter(c => c.method === 'openLedger');
        expect(opened[opened.length - 1].expectedPoint0).toMatchObject({point0: '2026-12-10T08:00:00Z',
            point0Ms: Date.parse('2026-12-10T08:00:00Z'), attemptId: 'carry-paper-a1', commit: COMMIT,
            startingEquityBtc: 1, approvalId: interfaces.APPROVAL_ID, schema: 1});
        expect(store.folders.get(scratch)).toHaveLength(1);
    });

    test('a ledger of another commit or config is another attempt\'s: refused', async () => {
        const scratch = path.join(tmp, 'scratch');
        const store = D.fakeLedgerStore();
        await run({argv: ['--preflight', '--scratch-state', scratch], store});
        store.folders.get(scratch)[0].commit = 'c'.repeat(40);
        const r = await run({argv: ['--preflight', '--scratch-state', scratch], store});
        expect(r.err[0]).toMatch(/ledger: the POINT0 line differs from the expected value/);
        // the runner's own check e still refuses it when a ledger module opens it anyway
        const lax = Object.assign({}, store, {openLedger: ({dir}) => store.ledger(dir)});
        const again = await run({argv: ['--preflight', '--scratch-state', scratch], store, ledgerModule: () => lax});
        expect(again.err[0]).toMatch(/ledger: the ledger's POINT0 line has commit/);
    });

    test('a broken chain, a first line that is not POINT0, or a ledger that cannot open is refused', async () => {
        const scratch = path.join(tmp, 'scratch');
        const store = D.fakeLedgerStore();
        await run({argv: ['--preflight', '--scratch-state', scratch], store});
        store.ledger(scratch).append('alert', {code: 'restart', pointMs: null, positionUsd: 0, values: [], atMs: 1});
        store.folders.get(scratch)[1].prev = 'f'.repeat(64);
        let r = await run({argv: ['--preflight', '--scratch-state', scratch], store});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: the hash chain does not verify at seq 1/);
        expect(checks.checkLedger({chain: {ok: true}, firstLine: {kind: 'alert'}, expected: {}}).reason)
            .toMatch(/not a POINT0 line/);
        expect(checks.checkLedger({chain: null, firstLine: null, expected: {}}).reason).toMatch(/does not verify$/);
        r = await run({argv: ['--preflight', '--scratch-state', scratch], ledgerModule: () => ({
            createLedger() {
                throw new Error('ledger.jsonl exists');
            },
            openLedger() {
                throw new Error('a symlink');
            }})});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: ledger.jsonl exists/);
    });

    test('a ledger module or ledger missing part of section 5.3 is refused before anything is written',
        async () => {
            const scratch = path.join(tmp, 'scratch');
            let r = await run({argv: ['--preflight', '--scratch-state', scratch],
                ledgerModule: () => ({createLedger() {}})});
            expect(r.err[0]).toMatch(/modules: the ledger module has no openLedger\(\)/);
            const store = D.fakeLedgerStore();
            const partial = {createLedger: (o) => {
                const l = store.createLedger(o);
                delete l.records;
                return l;
            }, openLedger: store.openLedger};
            r = await run({argv: ['--preflight', '--scratch-state', scratch], ledgerModule: () => partial});
            expect(r.err[0]).toMatch(/ledger: the ledger has no records\(\)/);
        });

    test('a run (not a preflight) also needs the paper-account module, loaded before the ledger is created',
        async () => {
            const r = await run({argv: [], paperAccount: () => {
                throw new Error('the paperAccount module src/forward/paperaccount.js has not landed (#345)');
            }});
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| modules: .*paperaccount\.js has not landed \(#345\)/);
            expect(r.store.calls).toEqual([]);
            const half = await run({argv: [], paperAccount: () => ({newAccount() {}})});
            expect(half.err[0]).toMatch(/the paper-account module has no applyFill\(\)/);
        });
});

describe('the kill-switch path: TRADING_KILL_SWITCH_FILE equals the config\'s (section 3.4)', () => {
    test('unset, relative or another path is refused with one ALERT line, before point 0 is checked', async () => {
        for (const value of [undefined, 'carry-fwd/carry-paper-a1/kill-switch', path.join(tmp, 'other'),
            `${KILL_SWITCH(tmp)}.x`]) {
            const r = await run({env: {TRADING_KILL_SWITCH_FILE: value, CARRY_FWD_POINT0: 'x'}});
            expect(r.code).toBe(1);
            expect(alerts(r.err)).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| kill-switch path: /)]);
            expect(r.reader.calls).toEqual([]);
        }
    });

    test('the same path, normalised, passes; with --scratch-state the check is skipped', async () => {
        const same = path.join(tmp, 'carry-fwd', '.', 'carry-paper-a1', 'kill-switch');
        expect((await run({env: {TRADING_KILL_SWITCH_FILE: same}})).code).toBe(0);
        for (const value of [undefined, path.join(tmp, 'other')]) {
            const r = await run({argv: ['--preflight', '--scratch-state', path.join(tmp, 's')],
                env: {TRADING_KILL_SWITCH_FILE: value}});
            expect(r.code).toBe(0);
        }
    });
});

describe('OF2 at start (ruling 9): a restart on a ledger whose chain does not verify', () => {
    async function brokenStore() {
        const store = D.fakeLedgerStore();
        await run({argv: ['--preflight', '--scratch-state', STATE(tmp)], store});
        store.ledger(STATE(tmp)).append('alert', {code: 'restart', pointMs: null, positionUsd: 0, values: [],
            atMs: 1});
        store.folders.get(STATE(tmp))[1].prev = 'f'.repeat(64);
        return store;
    }

    test('one OF2 ALERT line and exit 0: no record can be appended, and a restart cannot mend it', async () => {
        const store = await brokenStore();
        const r = await run({argv: [], store, now: P0 + DAY});
        expect(r.code).toBe(0);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| OF2: /)]);
        expect(store.folders.get(STATE(tmp))).toHaveLength(2);
    });

    test('the ledger module\'s own BAD_CHAIN error at open is OF2 too; another error is a refusal', async () => {
        const store = await brokenStore();
        const failing = (code) => () => ({createLedger: store.createLedger, openLedger() {
            throw Object.assign(new Error('ledger chain check failed'), {name: 'LedgerError', code});
        }});
        let r = await run({argv: [], store, now: P0 + DAY, ledgerModule: failing('BAD_CHAIN')});
        expect(r.code).toBe(0);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/OF2: /)]);
        r = await run({argv: [], store, now: P0 + DAY, ledgerModule: failing('POINT0_MISMATCH')});
        expect(r.code).toBe(1);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| ledger: /)]);
    });

    test('a preflight on that ledger is a refusal, as before', async () => {
        const store = await brokenStore();
        const r = await run({argv: ['--preflight', '--scratch-state', STATE(tmp)], store});
        expect(r.code).toBe(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: /);
    });
});

describe('readFirstLine: the kill-switch file\'s first line, from its first 256 bytes', () => {
    test('reads the first line; a missing file throws', () => {
        const f = path.join(tmp, 'ks');
        fs.writeFileSync(f, 'operator:RL2\nmore\n');
        expect(runner.readFirstLine(f)).toBe('operator:RL2');
        fs.writeFileSync(f, `${'x'.repeat(300)}`);
        expect(runner.readFirstLine(f)).toHaveLength(256);
        expect(() => runner.readFirstLine(path.join(tmp, 'absent'))).toThrow(/ENOENT/);
    });
});

describe('the order of the checks', () => {
    test('a, b, c, d, e: with every check failing, only the first is reported', async () => {
        const bad = configCopy(c => Object.assign(c, {marketHost: 'test.deribit.com'}));
        const all = {env: {CARRY_FWD_EXPECTED_COMMIT: 'b'.repeat(40), CARRY_FWD_POINT0: 'x',
            CARRY_FWD_CONFIG_SHA256: '0'.repeat(64)}, config: bad, lock: Buffer.from('x'),
        readerOptions: {skewMs: 60000}, ledgerModule: () => ({})};
        expect((await run(all)).err[0]).toMatch(/OF4 commit/);
        all.env.CARRY_FWD_EXPECTED_COMMIT = COMMIT;
        expect((await run(all)).err[0]).toMatch(/OF4 config sha256/);
        all.env.CARRY_FWD_CONFIG_SHA256 = bad.sha;
        expect((await run(all)).err[0]).toMatch(/OF4 package-lock/);
        all.lock = LOCK;
        expect((await run(all)).err[0]).toMatch(/point 0/);
        all.env.CARRY_FWD_POINT0 = POINT0;
        expect((await run(all)).err[0]).toMatch(/host/);
        all.config = configCopy();
        all.env.CARRY_FWD_CONFIG_SHA256 = all.config.sha;
        expect((await run(all)).err[0]).toMatch(/clock/);
        all.readerOptions = {};
        all.argv = ['--preflight', '--scratch-state', path.join(tmp, 's')];
        expect((await run(all)).err[0]).toMatch(/ledger module/);
    });

    test('the checks list names them in that order', () => {
        expect(checks.START_CHECKS).toEqual(['frozen', 'point0', 'host', 'clock', 'ledger']);
    });
});

describe('--preflight on the attempt\'s own state folder', () => {
    test('runs every check, calls no ledger call, reads public data, prints the results and exits 0', async () => {
        const r = await run({argv: ['--preflight']});
        expect(r.code).toBe(0);
        expect(alerts(r.err)).toEqual([]);
        expect(r.out.filter(l => /^PREFLIGHT \| carry-fwd \| (frozen|point0|host|clock|ledger) \| ok/.test(l)))
            .toHaveLength(5);
        expect(r.out.some(l => /ledger \| ok \| state folder empty, no kill-switch file: a start would create/
            .test(l))).toBe(true);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| funding \| ok \| 168 of 168 rows/.test(l))).toBe(true);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| bar \| ok \| open 10000, close 10000 at /.test(l)))
            .toBe(true);
        expect(r.store.calls).toEqual([]);
        expect(r.paper.calls).toEqual([]);
        expect(r.reader.calls.map(c => c.method)).toEqual(['serverTime', 'fundingRows', 'minuteBars']);
        const point = Date.UTC(2026, 11, 5, 8);
        expect(r.reader.calls[1]).toMatchObject({fromMs: point - 7 * DAY, toMs: point});
        expect(r.reader.calls[2]).toMatchObject({fromMs: NOW - 10 * MINUTE, toMs: NOW});
        expect(fs.readdirSync(tmp)).toEqual(['config.json']);
    });

    test('is refused when the state folder is not empty or the kill-switch path exists', async () => {
        let r = await run({dirEntries: {[STATE(tmp)]: ['ledger.jsonl']}});
        expect(r.code).not.toBe(0);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| state: the attempt's state folder is not empty \(1/);
        r = await run({existing: [path.join(tmp, 'carry-fwd', 'carry-paper-a1', 'kill-switch')]});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| state: the attempt's kill-switch path exists/);
        expect(r.store.calls).toEqual([]);
        r = await run({dirEntries: new Proxy({}, {get: () => {
            throw new Error('EACCES');
        }})});
        expect(r.err[0]).toMatch(/state: EACCES/);
    });

    test('a public read that fails is one ALERT line and a non-zero exit', async () => {
        const r = await run({readerOptions: {onCall: (m) => {
            if (m === 'fundingRows') {
                throw new D.PublicReadError('HTTP 502', true);
            }
        }}});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| preflight read: HTTP 502/);
    });

    test('under 90% of the funding rows, or no 1-minute bar, is reported and fails the preflight', async () => {
        let r = await run({readerOptions: {rowRate: (t) => (t % (5 * HOUR) === 0 ? null : 0.00001)}});
        expect(r.code).not.toBe(0);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| funding \| fail \| 134 of 168 rows/.test(l))).toBe(true);
        r = await run({readerOptions: {barPrice: () => null}});
        expect(r.code).not.toBe(0);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| bar \| fail \| no 1-minute bar/.test(l))).toBe(true);
    });
});

describe('--scratch-state <dir>', () => {
    test('replaces the state folder and the kill-switch path', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        const scratch = path.join(tmp, 'scratch');
        expect(runner.resolveState(config, {homeDir: tmp, scratchState: null})).toEqual({
            stateDir: STATE(tmp), killSwitchFile: path.join(tmp, 'carry-fwd', 'carry-paper-a1', 'kill-switch'),
            scratch: false});
        expect(runner.resolveState(config, {homeDir: tmp, scratchState: scratch})).toEqual({
            stateDir: scratch, killSwitchFile: path.join(scratch, 'kill-switch'), scratch: true});
        expect(runner.resolveState(config, {homeDir: tmp, scratchState: 'rel'}).stateDir)
            .toBe(path.resolve('rel'));
    });

    test('with the scratch kill-switch file present, the preflight reports it and exits 0', async () => {
        const scratch = path.join(tmp, 'scratch');
        const r = await run({argv: ['--preflight', '--scratch-state', scratch],
            existing: [path.join(scratch, 'kill-switch')]});
        expect(r.code).toBe(0);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| kill-switch \| present/.test(l))).toBe(true);
        expect(r.reader.calls.map(c => c.method)).toEqual(['serverTime']);
        // errata 2: no ledger is created when the kill-switch file is there first
        expect(r.store.calls).toEqual([]);
        // a scratch ledger that exists already: it is opened, and the kill switch is reported
        const store = D.fakeLedgerStore();
        expect((await run({argv: ['--preflight', '--scratch-state', scratch], store})).code).toBe(0);
        const again = await run({argv: ['--preflight', '--scratch-state', scratch], store,
            existing: [path.join(scratch, 'kill-switch')]});
        expect(again.code).toBe(0);
        expect(again.out).toContain('PREFLIGHT | carry-fwd | kill-switch | present | the runner would stop');
        expect(store.folders.get(scratch).map(l => l.kind)).toEqual(['point0']);
    });

    test('with it, the runner never records a decision or a paper fill, in any mode', () => {
        const store = D.fakeLedgerStore();
        const l = store.createLedger({dir: 's', point0: {point0Ms: P0, point0: POINT0, attemptId: 'a', commit: COMMIT,
            configSha256: '1'.repeat(64), startingEquityBtc: 1, approvalId: D.APPROVAL_ID, schema: 1}});
        const g = interfaces.guardScratchLedger(l);
        expect(() => g.append('decision', {})).toThrow(/scratch state: the runner never records a decision/);
        expect(() => g.append('paperFill', {})).toThrow(/scratch state/);
        g.append('alert', {code: 'restart', pointMs: null, positionUsd: 0, values: [], atMs: 1});
        expect(l.lines.map(x => x.kind)).toEqual(['point0', 'alert']);
        expect(g.firstLine()).toEqual(l.firstLine());
        expect(g.last('alert')).toEqual(l.last('alert'));
        expect(g.records('alert')).toEqual(l.records('alert'));
        expect(g.verifyChain()).toEqual(l.verifyChain());
    });

    test('a scratch run (the rehearsal unit) starts, passes its checks and waits, past its point 0, deciding '
        + 'nothing', async () => {
        const scratch = path.join(tmp, 'scratch');
        let seen;
        const polls = [];
        const r = await run({argv: ['--scratch-state', scratch], now: P0 - DAY, horizon: P0 + 3 * DAY,
            hooks: {poll: ({run: api}) => {
                polls.push(api.exNow());
                return null;
            }}});
        seen = r.store.folders.get(scratch);
        expect(r.code).toBe('horizon');
        expect(seen.map(l => l.kind)).toEqual(['point0']);
        expect(r.reader.calls.map(c => c.method)).toEqual(['serverTime']);
        expect(polls.length).toBeGreaterThan(4 * 24 * 12 - 2);
    });

    test('the scratch ledger handed to the run is the guarded one', async () => {
        const scratch = path.join(tmp, 'scratch');
        let seen;
        const c = configCopy();
        const clock = D.fakeClock(NOW);
        const store = D.fakeLedgerStore();
        const code = await runner.main({argv: ['--preflight', '--scratch-state', scratch],
            env: {CARRY_FWD_EXPECTED_COMMIT: COMMIT, CARRY_FWD_CONFIG_SHA256: c.sha, CARRY_FWD_POINT0: POINT0},
            deps: {configPath: c.path, packageLock: () => LOCK, homeDir: tmp, gitHead: () => COMMIT, clock,
                reader: () => D.fakeReader({clock, rowRate: () => 0.00001, barPrice: () => 1}),
                ledgerModule: () => store, files: {ledgerExists: store.exists, exists: () => false},
                stdout: () => {}, stderr: () => {}, onLedger: (ledger) => {
                    seen = ledger;
                }}});
        expect(code).toBe(0);
        expect(() => seen.append('decision', {})).toThrow(/scratch state/);
    });
});

describe('a start that finds the attempt over', () => {
    test('a stopped record at start: one ALERT line and exit 0, nothing read or written', async () => {
        const store = D.fakeLedgerStore();
        await run({argv: ['--preflight', '--scratch-state', STATE(tmp)], store});
        store.ledger(STATE(tmp)).append('stopped', {cause: 'OF6', positionUsd: 0, closeFillSeq: null,
            lastSnapshotSeq: null, atMs: 1});
        const r = await run({argv: [], store, now: P0 + DAY});
        expect(r.code).toBe(0);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/stopped: the ledger holds a stopped record \(cause OF6/),
        ]);
        expect(store.folders.get(STATE(tmp))).toHaveLength(2);
        expect(r.reader.calls.map(c => c.method)).toEqual(['serverTime']);
    });

    test('the kill-switch file at start with no ledger: an ALERT line, exit 0, nothing written, hook or no hook',
        async () => {
            const ks = KILL_SWITCH(tmp);
            for (const hooks of [undefined, {killSwitchAtStart: () => 7}]) {
                const r = await run({argv: [], existing: [ks], hooks});
                expect(r.code).toBe(0);
                expect(alerts(r.err)).toEqual([expect.stringMatching(
                    /kill switch: the kill-switch file exists at start, and there is no ledger/)]);
                expect(r.store.folders.has(STATE(tmp))).toBe(false);
                expect(r.store.calls).toEqual([]);
            }
        });

    /** A ledger made by a first start at `now`, run until `horizon`; returns its store. */
    async function ledgerFrom(now, horizon) {
        const store = D.fakeLedgerStore();
        await run({argv: [], store, now, horizon});
        return store;
    }

    test('before point 0, with a ledger: only `stopped` after the POINT0 line, the cause mapped through section '
        + '3.4, a null lastSnapshotSeq; the ALERT line on standard error only', async () => {
        const ks = KILL_SWITCH(tmp);
        fs.mkdirSync(path.dirname(ks), {recursive: true});
        for (const [first, cause, code] of [['operator:RL2', 'operator:RL2', 'RL2'], ['owner', 'owner', 'owner'],
            ['operator:RL3', 'owner', 'owner'], ['operator:RL6', 'owner', 'owner'], ['stop it', 'owner', 'owner'],
            ['', 'owner', 'owner'], ['operator:OF4', 'operator:OF4', 'OF4']]) {
            const store = await ledgerFrom(P0 - 2 * DAY, P0 - DAY);
            fs.writeFileSync(ks, `${first}\n`);
            const r = await run({argv: [], store, existing: [ks], now: P0 - HOUR, horizon: P0 + DAY});
            expect(r.code).toBe(0);
            const lines = store.folders.get(STATE(tmp));
            expect(lines.map(l => l.kind)).toEqual(['point0', 'stopped']);
            expect(lines[1]).toMatchObject({cause, positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: null,
                atMs: P0 - HOUR});
            expect(alerts(r.err)).toEqual([expect.stringMatching(new RegExp(`^ALERT \\| carry-fwd \\| ${code}: `))]);
            expect(r.reader.calls.map(c => c.method)).toEqual(['serverTime']);
        }
    });

    test('before point 0, an unreadable kill-switch file is the owner line too', async () => {
        const store = await ledgerFrom(P0 - 2 * DAY, P0 - DAY);
        // `existing` says the file is there; the real read finds none: unreadable
        const r = await run({argv: [], store, existing: [KILL_SWITCH(tmp)], now: P0 - HOUR, horizon: P0 + DAY});
        expect(store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0', 'stopped']);
        expect(store.folders.get(STATE(tmp))[1]).toMatchObject({cause: 'owner'});
        expect(alerts(r.err)).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| owner: /)]);
    });

    test('at or after point 0, with a ledger: the whole stop of section 3.2 on the rebuilt account: the alert, '
        + 'the close at the stop bar, the stop snapshot, then stopped; no restart records (section 3.1)', async () => {
        const ks = KILL_SWITCH(tmp);
        const store = await ledgerFrom(P0 - MINUTE, P0 + HOUR);
        expect(store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0', 'snapshot', 'decision',
            'paperFill']);
        fs.mkdirSync(path.dirname(ks), {recursive: true});
        fs.writeFileSync(ks, 'operator:RL1\n');
        const r = await run({argv: [], store, existing: [ks], now: P0 + 5 * HOUR, horizon: P0 + DAY});
        expect(r.code).toBe(0);
        const lines = store.folders.get(STATE(tmp));
        expect(lines.map(l => l.kind).slice(4)).toEqual(['alert', 'paperFill', 'snapshot', 'stopped']);
        const [rl1, close, stopSnap, stopped] = lines.slice(4);
        expect(rl1).toMatchObject({code: 'RL1'});
        expect(close).toMatchObject({cause: 'stop', side: 'buy', positionAfter: 0, barMs: P0 + 5 * HOUR});
        expect(stopSnap).toMatchObject({reason: 'stop', pointMs: P0 + 5 * HOUR, positionUsd: 0});
        expect(stopped).toMatchObject({cause: 'operator:RL1', positionUsd: 0, closeFillSeq: close.seq,
            lastSnapshotSeq: stopSnap.seq});
    });

    test('a given hook may take the start; with no hook, an ALERT line and nothing written', async () => {
        const ks = KILL_SWITCH(tmp);
        const store = await ledgerFrom(P0 - 2 * DAY, P0 - DAY);
        let r = await run({argv: [], store, existing: [ks], hooks: {killSwitchAtStart: () => 7}});
        expect(r.code).toBe(7);
        r = await run({argv: [], store, existing: [ks], hooks: {poll: () => null}});
        expect(r.code).toBe(0);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/kill switch: the kill-switch file exists at start \|/)]);
        expect(store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0']);
    });

    test('an unknown hook is refused', async () => {
        const r = await run({argv: [], hooks: {onWhatever: () => null}});
        expect(r.code).toBe(1);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/unexpected error: Error: unknown hook onWhatever/)]);
        expect(() => interfaces.assertHooks({poll: 1})).toThrow(/must be a function/);
        expect(interfaces.assertHooks(undefined)).toEqual({});
    });
});

describe('a real start: the daily loop runs', () => {
    test('before point 0 it creates the ledger with its POINT0 line, writes nothing else and waits', async () => {
        const r = await run({argv: [], now: P0 - 2 * DAY, horizon: P0 - 1});
        expect(r.code).toBe('horizon');
        expect(r.store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0']);
        expect(r.reader.calls.map(c => c.method)).toEqual(['serverTime']);
    });

    test('at point 0 it snapshots, decides and books the paper fill', async () => {
        const r = await run({argv: [], now: P0 - MINUTE, horizon: P0 + HOUR});
        expect(r.code).toBe('horizon');
        expect(r.store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0', 'snapshot', 'decision',
            'paperFill']);
        expect(r.out.some(l => /^STATUS \| carry-fwd \| short \| equity 1 BTC \| trade$/.test(l))).toBe(true);
    });
});

describe('OF4 at every daily point, wired in main()', () => {
    test.each([
        ['the commit', {head: (n) => (n > 1 ? 'c'.repeat(40) : COMMIT)}, /^ALERT \| carry-fwd \| OF4 commit: /],
        ['package-lock.json', {lock: (n) => Buffer.from(n > 1 ? 'another lockfile' : 'a lockfile')},
            /^ALERT \| carry-fwd \| OF4 package-lock: package-lock.json's sha256 is /],
    ])('%s changed after the start: OF4 at point 0, before any read', async (name, change, line) => {
        let heads = 0;
        let locks = 0;
        const r = await run({argv: [], now: P0 - MINUTE, horizon: P0 + HOUR,
            head: () => (change.head ? change.head(++heads) : COMMIT),
            lock: () => (change.lock ? change.lock(++locks) : LOCK)});
        expect(r.code).toBe(0);
        expect(r.store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0', 'alert', 'stopped']);
        expect(r.store.folders.get(STATE(tmp))[1]).toMatchObject({code: 'OF4', pointMs: P0});
        expect(alerts(r.err)[0]).toMatch(line);
    });

    test('the config changed on disk after the start: OF4 config sha256', async () => {
        const cfg = configCopy();
        let heads = 0;
        const r = await run({argv: [], now: P0 - MINUTE, horizon: P0 + HOUR, config: cfg, head: () => {
            if (++heads === 2) {
                fs.writeFileSync(cfg.path, '{}');
            }
            return COMMIT;
        }});
        expect(alerts(r.err)[0]).toMatch(/^ALERT \| carry-fwd \| OF4 config sha256: /);
        const gone = configCopy(undefined, 'gone.json');
        heads = 0;
        const r2 = await run({argv: [], now: P0 - MINUTE, horizon: P0 + HOUR, config: gone, head: () => {
            if (++heads === 2) {
                fs.rmSync(gone.path);
            }
            return COMMIT;
        }});
        expect(alerts(r2.err)[0]).toMatch(/OF4 config sha256: the runner config's sha256 is unreadable \(ENOENT\)/);
    });
});

describe('the default dependencies', () => {
    test('the reader, ledger and paper-account modules are lane B\'s: loaded from carry-paper-modules.js', () => {
        expect(modules.MODULE_PATHS).toEqual({reader: 'src/forward/publicreader.js', ledger: 'src/forward/ledger.js',
            paperAccount: 'src/forward/paperaccount.js'});
        const config = runner.loadConfig(CONFIG_PATH);
        for (const [name, load] of [['reader', () => runner.DEFAULT_DEPS.reader(config)],
            ['ledger', runner.DEFAULT_DEPS.ledgerModule], ['paperAccount', runner.DEFAULT_DEPS.paperAccount]]) {
            if (fs.existsSync(path.join(__dirname, '..', modules.MODULE_PATHS[name]))) {
                expect(load()).toBeTruthy();
            } else {
                expect(load).toThrow(new RegExp(`has not landed \\(${modules.MODULE_ISSUES[name]}\\)`));
            }
        }
    });

    test('the git head is read from the checkout\'s files, with no child process', () => {
        expect(runner.DEFAULT_DEPS.gitHead()).toMatch(/^[0-9a-f]{40}$/);
    });

    test('readGitHead follows a .git file, a ref, the common dir and packed refs', () => {
        const repo = path.join(tmp, 'repo');
        const gitdir = path.join(tmp, 'gd');
        const common = path.join(tmp, 'common');
        fs.mkdirSync(repo);
        fs.mkdirSync(gitdir);
        fs.mkdirSync(path.join(common, 'refs', 'heads'), {recursive: true});
        fs.writeFileSync(path.join(repo, '.git'), `gitdir: ${gitdir}\n`);
        fs.writeFileSync(path.join(gitdir, 'commondir'), `${common}\n`);
        fs.writeFileSync(path.join(gitdir, 'HEAD'), 'ref: refs/heads/x\n');
        fs.writeFileSync(path.join(common, 'packed-refs'), `# pack-refs\n${'c'.repeat(40)} refs/heads/x\n`);
        expect(runner.readGitHead(repo)).toBe('c'.repeat(40));
        fs.writeFileSync(path.join(common, 'refs', 'heads', 'x'), `${'d'.repeat(40)}\n`);
        expect(runner.readGitHead(repo)).toBe('d'.repeat(40));
        fs.writeFileSync(path.join(gitdir, 'HEAD'), `${'e'.repeat(40)}\n`);
        expect(runner.readGitHead(repo)).toBe('e'.repeat(40));
        fs.writeFileSync(path.join(gitdir, 'HEAD'), 'ref: refs/heads/missing\n');
        expect(() => runner.readGitHead(repo)).toThrow(/refs\/heads\/missing/);
        fs.writeFileSync(path.join(repo, '.git'), 'nothing here\n');
        expect(() => runner.readGitHead(repo)).toThrow(/names no gitdir/);
    });

    test('the files: the ledger file, the folder entries and a path that exists', () => {
        const f = runner.DEFAULT_DEPS.files;
        expect(f.ledgerExists(tmp)).toBe(false);
        fs.writeFileSync(path.join(tmp, runner.LEDGER_FILE), '');
        expect(f.ledgerExists(tmp)).toBe(true);
        expect(f.dirEntries(tmp)).toEqual(['ledger.jsonl']);
        expect(f.dirEntries(path.join(tmp, 'absent'))).toEqual([]);
        expect(f.exists(path.join(tmp, 'absent'))).toBe(false);
        // a read error other than "no such file" counts as existing (section 3.4)
        expect(f.exists(`${path.join(tmp, runner.LEDGER_FILE)}/x`)).toBe(true);
        expect(runner.PACKAGE_LOCK_PATH).toBe(path.join(__dirname, '..', 'package-lock.json'));
        expect(runner.DEFAULT_DEPS.packageLock().length).toBeGreaterThan(0);
    });

    test('the clock is the host\'s, and its sleep waits until a time', async () => {
        const c = runner.DEFAULT_DEPS.clock;
        expect(Math.abs(c.now() - Date.now())).toBeLessThan(1000);
        const t0 = Date.now();
        await c.sleepUntil(t0 + 20);
        expect(Date.now()).toBeGreaterThanOrEqual(t0 + 15);
        await c.sleepUntil(t0 - 1000);
    });
});

describe('check e on its own: the runner refuses what a ledger module let through', () => {
    const expected = {point0Ms: P0, point0: POINT0, attemptId: 'carry-paper-a1', commit: COMMIT,
        configSha256: 'b'.repeat(64)};
    const chain = {ok: true, lines: 1, headSha256: 'c'.repeat(64), firstBadSeq: null};

    test('a first line that is not POINT0, or of another point 0, is refused', () => {
        expect(checks.checkLedger({chain, firstLine: {kind: 'alert'}, expected}))
            .toEqual({ok: false, reason: 'the ledger\'s first line is not a POINT0 line'});
        expect(checks.checkLedger({chain, firstLine: null, expected}).ok).toBe(false);
        const other = Object.assign({kind: 'point0'}, expected, {point0Ms: P0 + DAY, point0: '2026-12-10T08:00:00Z'});
        expect(checks.checkLedger({chain, firstLine: other, expected}).reason)
            .toMatch(/^point 0 2026-12-09T08:00:00Z differs from the ledger's POINT0 line/);
        expect(checks.checkLedger({chain, firstLine: Object.assign({kind: 'point0'}, expected), expected}))
            .toEqual({ok: true});
    });
});

describe('a data-build module missing from the checkout', () => {
    test.each([['reader', 'readerModule', '../src/forward/publicreader'],
        ['ledger', 'ledgerModule', '../src/forward/ledger'],
        ['paperAccount', 'paperAccountModule', '../src/forward/paperaccount']])(
        'the %s module: loading it throws MODULE_NOT_LANDED with its path and issue', (name, fn, request) => {
            jest.isolateModules(() => {
                jest.doMock(request, () => {
                    throw new Error('Cannot find module\nsecond line');
                });
                const m = require('../scripts/forward/carry-paper-modules');
                let err;
                try {
                    m[fn]();
                } catch (e) {
                    err = e;
                }
                expect(err.code).toBe('MODULE_NOT_LANDED');
                expect(err.message).toBe(`the ${name} module ${m.MODULE_PATHS[name]} has not landed ` +
                    `(${m.MODULE_ISSUES[name]}): Cannot find module`);
                jest.dontMock(request);
            });
        });
});

describe('the injected interfaces', () => {
    test('each assert names the missing call', () => {
        const store = D.fakeLedgerStore();
        expect(() => interfaces.assertReader(D.fakeReader({clock: D.fakeClock(0)}))).not.toThrow();
        expect(() => interfaces.assertReader({serverTime() {}})).toThrow(/fundingRows/);
        expect(() => interfaces.assertReader(null)).toThrow(/reader/);
        expect(() => interfaces.assertReader(() => null)).toThrow(/has no serverTime/);
        expect(() => interfaces.assertLedgerModule(store)).not.toThrow();
        expect(() => interfaces.assertPaperAccount(D.fakePaperAccount())).not.toThrow();
        expect(() => interfaces.assertLedger({append() {}})).toThrow(/firstLine/);
    });

    test('only a PublicReadError marked retriable is retried', () => {
        expect(interfaces.isRetriable(new D.PublicReadError('x', true))).toBe(true);
        expect(interfaces.isRetriable(new D.PublicReadError('x', false))).toBe(false);
        expect(interfaces.isRetriable(Object.assign(new Error('x'), {retriable: true}))).toBe(false);
        expect(interfaces.isRetriable(null)).toBe(false);
    });
});

/** A ledger made by a first real start at `now`, run until `horizon`; returns its store. */
async function ledgerAt(now, horizon) {
    const store = D.fakeLedgerStore();
    await run({argv: [], store, now, horizon});
    return store;
}

const kindsAt = (store) => store.folders.get(STATE(tmp)).map(l => l.kind);

describe('#371 item 2: one top-level handler for an unexpected error', () => {
    test('an unexpected rejection becomes one ALERT line and a non-zero exit; nothing is written', async () => {
        const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
        const before = kindsAt(store);
        const r = await run({argv: [], store, now: P0 + DAY - MINUTE, horizon: P0 + 2 * DAY, hooks: {
            checkLimits: () => {
                throw new TypeError('a bug in a hook');
            }}});
        expect(r.code).toBe(1);
        expect(alerts(r.err).filter(l => /unexpected error/.test(l))).toEqual([
            'ALERT | carry-fwd | unexpected error: TypeError: a bug in a hook | the unit restarts the runner; ' +
            'report the error to the owner']);
        // the restart's snapshot and alert were written before the hook threw on that snapshot; nothing after them
        expect(kindsAt(store)).toEqual([...before, 'snapshot', 'alert']);
    });

    test('a ledger refusal stops as OF2: the ALERT lines, the alert record and stopped, no close; exit 0',
        async () => {
            const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
            const real = store.openLedger;
            // the ledger refuses the next decision record, as the real ledger refuses a record off its allowlist
            store.openLedger = (args) => {
                const l = real(args);
                const append = l.append;
                l.append = (kind, record) => {
                    if (kind === 'decision') {
                        throw Object.assign(new Error('decision: a field is outside the allowlist'),
                            {name: 'LedgerError', code: 'BAD_RECORD'});
                    }
                    return append(kind, record);
                };
                return l;
            };
            const r = await run({argv: [], store, now: P0 + DAY - MINUTE, horizon: P0 + 2 * DAY});
            expect(r.code).toBe(0);
            expect(alerts(r.err)[alerts(r.err).length - 2]).toBe('ALERT | carry-fwd | unexpected error: ' +
                'LedgerError BAD_RECORD: decision: a field is outside the allowlist | the attempt stops as OF2 ' +
                '(section 3.3)');
            expect(alerts(r.err).pop()).toMatch(/^ALERT \| carry-fwd \| OF2: /);
            const lines = store.folders.get(STATE(tmp));
            // the restart's snapshot and alert, the day's snapshot, then the stop
            expect(lines.map(l => l.kind).slice(4)).toEqual(['snapshot', 'alert', 'snapshot', 'alert', 'stopped']);
            expect(lines[6]).toMatchObject({reason: 'daily', pointMs: P0 + DAY});
            expect(lines[7]).toMatchObject({code: 'OF2'});
            // the account in memory is not trusted after a refusal: no close; stopped keeps the ledger's position
            expect(lines[8]).toMatchObject({cause: 'OF2', positionUsd: -10000, closeFillSeq: null,
                lastSnapshotSeq: lines[6].seq});
        });

    test('a full disk (a filesystem failure, not a refusal) exits 1, writes no stopped, and says the unit restarts '
        + 'the runner', async () => {
        const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
        const real = store.openLedger;
        store.openLedger = (args) => {
            const l = real(args);
            const append = l.append;
            l.append = (kind, record) => {
                if (kind === 'decision') {
                    throw Object.assign(new Error('filesystem error ENOSPC'), {name: 'LedgerError', code: 'IO'});
                }
                return append(kind, record);
            };
            return l;
        };
        const r = await run({argv: [], store, now: P0 + DAY - MINUTE, horizon: P0 + 2 * DAY});
        expect(r.code).toBe(1);
        expect(kindsAt(store).filter(k => k === 'stopped')).toEqual([]);
        expect(alerts(r.err).pop()).toBe('ALERT | carry-fwd | unexpected error: LedgerError IO: filesystem error ' +
            'ENOSPC | the unit restarts the runner; report the error to the owner');
    });

    test('a refusal after the stopped line writes nothing more; exit 0', async () => {
        const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
        const r = await run({argv: [], store, now: P0 + DAY - MINUTE, horizon: P0 + 2 * DAY, hooks: {
            checkLimits: ({run: x}) => {
                x.append('stopped', {cause: 'owner', positionUsd: -10000, closeFillSeq: null,
                    lastSnapshotSeq: x.lastSnapshotSeq()});
                throw Object.assign(new Error('the ledger holds its stopped line; nothing can follow it'),
                    {name: 'LedgerError', code: 'STOPPED'});
            }}});
        expect(r.code).toBe(0);
        // the restart's snapshot and alert, then the hook's stopped; nothing after it
        expect(kindsAt(store).slice(4)).toEqual(['snapshot', 'alert', 'stopped']);
        expect(alerts(r.err).filter(l => /unexpected error/.test(l))).toHaveLength(1);
    });

    test('a ledger error at start, outside the attempt, is OF2 at start: exit 0, nothing written', async () => {
        const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
        const real = store.openLedger;
        store.openLedger = (args) => Object.assign(real(args), {last: () => {
            throw Object.assign(new Error('the last line has no newline'), {name: 'LedgerError', code: 'BAD_CHAIN'});
        }});
        const r = await run({argv: [], store, now: P0 + DAY - MINUTE, horizon: P0 + 2 * DAY});
        expect(r.code).toBe(0);
        expect(alerts(r.err)).toEqual([
            'ALERT | carry-fwd | unexpected error: LedgerError BAD_CHAIN: the last line has no newline | the ' +
            'attempt stops as OF2 (section 3.3)']);
        expect(kindsAt(store)).toEqual(['point0', 'snapshot', 'decision', 'paperFill']);
    });

    test('a ledger that cannot say whether it holds stopped: the unexpected error exits 1', async () => {
        const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
        const real = store.openLedger;
        let thrown = false;
        store.openLedger = (args) => {
            const l = real(args);
            const last = l.last;
            l.last = (kind) => {
                if (thrown) {
                    throw new Error('EIO');
                }
                return last(kind);
            };
            return l;
        };
        const r = await run({argv: [], store, now: P0 + DAY - MINUTE, horizon: P0 + 2 * DAY, hooks: {
            checkLimits: () => {
                thrown = true;
                throw new TypeError('a bug in a hook');
            }}});
        expect(r.code).toBe(1);
        expect(runner.DEFAULT_DEPS.rethrow(new Error('x'))).toBe(false);
    });

    test('the command-line entry goes through the handler: main() never rejects', () => {
        const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'forward', 'carry-paper.js'), 'utf8');
        const entry = src.slice(src.indexOf('if (require.main === module)'));
        expect(entry).toMatch(/\.catch\(/);
    });
});

describe('#371 item 6: every start refusal and its exit code (Restart=on-failure never restarts a stop)', () => {
    const ks = () => KILL_SWITCH(tmp);
    /** name, the run's options (made in the test, as tmp is per test), the exit code, the first ALERT line. */
    const TABLE = [
        // refusals that are not stops: exit 1, so the unit starts the runner again once the cause is fixed
        ['an unknown argument', () => ({argv: ['--now']}), 1, /^ALERT \| carry-fwd \| arguments: /],
        ['a config that is not valid', () => {
            const p = path.join(tmp, 'config.json');
            fs.writeFileSync(p, '[]');
            return {argv: [], config: {path: p, sha: sha256('[]')}};
        }, 1, /^ALERT \| carry-fwd \| config: /],
        ['CARRY_FWD_EXPECTED_COMMIT unset', () => ({argv: [], env: {CARRY_FWD_EXPECTED_COMMIT: undefined}}), 1,
            /^ALERT \| carry-fwd \| OF4 commit: CARRY_FWD_EXPECTED_COMMIT is unset/],
        ['CARRY_FWD_CONFIG_SHA256 unset', () => ({argv: [], env: {CARRY_FWD_CONFIG_SHA256: undefined}}), 1,
            /^ALERT \| carry-fwd \| OF4 config sha256: CARRY_FWD_CONFIG_SHA256 is unset/],
        ['TRADING_KILL_SWITCH_FILE unset', () => ({argv: [], env: {TRADING_KILL_SWITCH_FILE: undefined}}), 1,
            /^ALERT \| carry-fwd \| kill-switch path: /],
        ['CARRY_FWD_POINT0 missing', () => ({argv: [], env: {CARRY_FWD_POINT0: undefined}}), 1,
            /^ALERT \| carry-fwd \| point 0: /],
        ['a host that is not www.deribit.com', () => {
            const c = configCopy(x => Object.assign(x, {marketHost: 'test.deribit.com'}));
            return {argv: [], config: c};
        }, 1, /^ALERT \| carry-fwd \| host: /],
        ['a reader without a call of section 5.3', () => ({argv: [], reader: {serverTime: () => ({ms: NOW})}}), 1,
            /^ALERT \| carry-fwd \| modules: /],
        ['the exchange clock 6 s away', () => ({argv: [], readerOptions: {skewMs: 6000}}), 1,
            /^ALERT \| carry-fwd \| clock: /],
        ['a ledger of another point 0', async () => {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            return {argv: [], store, env: {CARRY_FWD_POINT0: '2026-12-10T08:00:00Z'}};
        }, 1, /^ALERT \| carry-fwd \| ledger: /],
        ['a preflight with a changed commit (OF4 found by hand, no stop)', () => ({head: 'c'.repeat(40)}), 1,
            /^ALERT \| carry-fwd \| OF4 commit: /],
        ['the restart reads not complete by 300 s (ruling 5)', async () => {
            const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
            return {argv: [], store, now: P0 + 5 * HOUR, horizon: P0 + DAY, readerOptions: {onCall: (m) => {
                if (m !== 'serverTime') {
                    throw new D.PublicReadError('HTTP 503', true);
                }
            }}};
        }, 1, /^ALERT \| carry-fwd \| restart: the restart reads did not complete/],
        // stops: exit 0
        ['OF4: the checkout at another commit', () => ({argv: [], head: 'c'.repeat(40)}), 0,
            /^ALERT \| carry-fwd \| OF4 commit: the checkout is at c{40}/],
        ['OF4: the config\'s sha256 changed', () => ({argv: [], env: {CARRY_FWD_CONFIG_SHA256: '0'.repeat(64)}}), 0,
            /^ALERT \| carry-fwd \| OF4 config sha256: the runner config's sha256 is /],
        ['OF4: package-lock.json changed', () => ({argv: [], lock: Buffer.from('another lockfile')}), 0,
            /^ALERT \| carry-fwd \| OF4 package-lock: /],
        ['OF2: a ledger whose chain does not verify (ruling 9)', async () => {
            const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
            store.folders.get(STATE(tmp))[2].prev = 'f'.repeat(64);
            return {argv: [], store, now: P0 + DAY};
        }, 0, /^ALERT \| carry-fwd \| OF2: /],
        ['a stopped record', async () => {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            store.ledger(STATE(tmp)).append('stopped', {cause: 'owner', positionUsd: 0, closeFillSeq: null,
                lastSnapshotSeq: null, atMs: P0 - DAY});
            return {argv: [], store};
        }, 0, /^ALERT \| carry-fwd \| stopped: /],
        ['the kill-switch file with no ledger (errata 2)', () => ({argv: [], existing: [ks()]}), 0,
            /^ALERT \| carry-fwd \| kill switch: the kill-switch file exists at start, and there is no ledger/],
        ['the kill-switch file with a ledger, before point 0', async () => {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            fs.mkdirSync(path.dirname(ks()), {recursive: true});
            fs.writeFileSync(ks(), 'owner\n');
            return {argv: [], store, existing: [ks()], now: P0 - HOUR, horizon: P0 + DAY};
        }, 0, /^ALERT \| carry-fwd \| owner: /],
        ['OF3 at the restart check', async () => {
            const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
            store.folders.get(STATE(tmp))[1].positionUsd = -500;
            // the chain no longer verifies with the edited line: rebuild the prev of the next lines
            const lines = store.folders.get(STATE(tmp));
            for (let i = 2; i < lines.length; i++) {
                lines[i].prev = sha256(JSON.stringify(lines[i - 1]));
            }
            return {argv: [], store, now: P0 + 5 * HOUR, horizon: P0 + DAY};
        }, 0, /^ALERT \| carry-fwd \| OF3: /],
    ];

    test.each(TABLE.map(([name, setup, code, first]) => ({name, setup, code, first})))('$name: exit $code',
        async ({setup, code, first}) => {
            const r = await run(await setup());
            expect(r.code).toBe(code);
            expect(alerts(r.err)[0]).toMatch(first);
        });

});

describe('#371 item 7: an OF4 mismatch at start is a stop (sections 3.1 and 3.3, errata 1 item 18)', () => {
    test('before point 0, with a ledger: only `stopped` after the POINT0 line, cause OF4, a null lastSnapshotSeq; '
        + 'exit 0', async () => {
        for (const change of [{head: 'c'.repeat(40)}, {lock: Buffer.from('another lockfile')}]) {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            const r = await run(Object.assign({argv: [], store, now: P0 - HOUR, horizon: P0 + DAY}, change));
            expect(r.code).toBe(0);
            const lines = store.folders.get(STATE(tmp));
            expect(lines.map(l => l.kind)).toEqual(['point0', 'stopped']);
            expect(lines[1]).toMatchObject({cause: 'OF4', positionUsd: 0, closeFillSeq: null, lastSnapshotSeq: null,
                atMs: P0 - HOUR});
            expect(alerts(r.err)[0]).toMatch(/^ALERT \| carry-fwd \| OF4 (commit|package-lock): /);
            expect(alerts(r.err)[1]).toMatch(/^ALERT \| carry-fwd \| OF4: frozen state changed .* \((1|3)\) \| /);
            // no read at all, not even the clock check (#381 item 2); nothing decided
            expect(r.reader.calls).toEqual([]);
        }
    });

    test('with no ledger: an ALERT line, nothing written, no ledger created; exit 0', async () => {
        const r = await run({argv: [], head: 'c'.repeat(40), now: P0 - HOUR, horizon: P0 + DAY});
        expect(r.code).toBe(0);
        expect(r.store.folders.has(STATE(tmp))).toBe(false);
        expect(r.store.calls.filter(c => /Ledger$/.test(c.method))).toEqual([]);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| OF4 commit: /)]);
    });

    test('the config changed: the ledger is the one whose POINT0 line holds the expected commit and sha256',
        async () => {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            const r = await run({argv: [], store, now: P0 - HOUR, horizon: P0 + DAY,
                env: {CARRY_FWD_CONFIG_SHA256: '0'.repeat(64)}});
            expect(r.code).toBe(0);
            // the POINT0 line names the config the attempt started with; a ledger of another config is not opened
            expect(store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0']);
            expect(alerts(r.err)[1]).toMatch(/^ALERT \| carry-fwd \| ledger: /);
        });

    test('at or after point 0, with a ledger: a stop before the restart check (ruling 8): the alert, no close, '
        + 'stopped with the last fill\'s position', async () => {
        const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
        const r = await run({argv: [], store, head: 'c'.repeat(40), now: P0 + 5 * HOUR, horizon: P0 + DAY});
        expect(r.code).toBe(0);
        const lines = store.folders.get(STATE(tmp));
        expect(lines.map(l => l.kind).slice(4)).toEqual(['alert', 'stopped']);
        expect(lines[4]).toMatchObject({code: 'OF4', pointMs: null, values: [1]});
        expect(lines[5]).toMatchObject({cause: 'OF4', positionUsd: -10000, closeFillSeq: null,
            lastSnapshotSeq: lines[1].seq, atMs: P0 + 5 * HOUR});
        expect(r.reader.calls).toEqual([]);
    });

    test('a ledger that already holds stopped gets no write', async () => {
        const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
        store.ledger(STATE(tmp)).append('stopped', {cause: 'owner', positionUsd: 0, closeFillSeq: null,
            lastSnapshotSeq: null, atMs: P0 - DAY});
        const r = await run({argv: [], store, head: 'c'.repeat(40), now: P0 - HOUR});
        expect(r.code).toBe(0);
        expect(store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0', 'stopped']);
    });
});

describe('#381 item 2: an OF4 stop at start is recorded before any network read', () => {
    /** An exchange that cannot be reached: every call of the reader fails. */
    const unreachable = {onCall: () => {
        throw new D.PublicReadError('connect ECONNREFUSED', true);
    }};

    test.each([
        ['the commit', {head: 'c'.repeat(40)}, 1],
        ['package-lock.json', {lock: Buffer.from('another lockfile')}, 3],
        ['the config sha256', {env: {CARRY_FWD_CONFIG_SHA256: '0'.repeat(64)}}, 2],
    ])('before point 0, %s differs and the exchange is unreachable: stopped OF4, no read, exit 0',
        async (name, change, value) => {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            const r = await run(Object.assign({argv: [], store, now: P0 - HOUR, horizon: P0 + DAY,
                readerOptions: unreachable}, change));
            expect(r.code).toBe(0);
            expect(r.reader.calls).toEqual([]);
            const lines = store.folders.get(STATE(tmp));
            if (value === 2) {
                // a changed config opens no ledger of the expected config: nothing is written (#371 item 7)
                expect(lines.map(l => l.kind)).toEqual(['point0']);
                return;
            }
            expect(lines.map(l => l.kind)).toEqual(['point0', 'stopped']);
            expect(lines[1]).toMatchObject({cause: 'OF4', atMs: P0 - HOUR});
            expect(alerts(r.err).some(l => l.includes(`OF4: frozen state changed`) && l.includes(`(${value})`)))
                .toBe(true);
        });

    test('after point 0: the OF4 alert and stopped, with no close and no read, while the exchange is unreachable',
        async () => {
            const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
            const r = await run({argv: [], store, head: 'c'.repeat(40), now: P0 + 5 * HOUR, horizon: P0 + DAY,
                readerOptions: unreachable});
            expect(r.code).toBe(0);
            expect(r.reader.calls).toEqual([]);
            const lines = store.folders.get(STATE(tmp));
            expect(lines.map(l => l.kind).slice(4)).toEqual(['alert', 'stopped']);
            expect(lines[4]).toMatchObject({code: 'OF4', values: [1]});
            expect(lines[5]).toMatchObject({cause: 'OF4', positionUsd: -10000, closeFillSeq: null,
                atMs: P0 + 5 * HOUR});
            expect(alerts(r.err).filter(l => /\| clock: /.test(l))).toEqual([]);
        });

    test('without OF4 the clock is still read at start, and an unreachable exchange is a refusal, exit 1',
        async () => {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            const r = await run({argv: [], store, now: P0 - HOUR, horizon: P0 + DAY, readerOptions: unreachable});
            expect(r.code).toBe(1);
            expect(r.reader.calls.map(c => c.method)).toEqual(['serverTime']);
            expect(alerts(r.err)).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| clock: /)]);
            expect(store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0']);
        });
});

describe('#381 item 3 (ruling on #381): an unreadable HEAD or lockfile at a real start exits 1; a mismatch is OF4',
    () => {
        const unreadable = () => {
            const e = new Error('EIO: i/o error, read');
            e.code = 'EIO';
            throw e;
        };

        test.each([
            ['the checkout\'s HEAD', {head: unreadable},
                /^ALERT \| carry-fwd \| commit unreadable: the checkout's HEAD cannot be read /],
            ['package-lock.json', {lock: unreadable},
                /^ALERT \| carry-fwd \| package-lock unreadable: package-lock\.json cannot be read /],
        ])('%s unreadable, with a ledger: one ALERT line, exit 1, nothing written, no read', async (name, change,
            line) => {
            for (const [from, now] of [[P0 - 2 * DAY, P0 - HOUR], [P0 - MINUTE, P0 + 5 * HOUR]]) {
                const store = await ledgerAt(from, from === P0 - MINUTE ? P0 + HOUR : P0 - DAY);
                const linesBefore = store.folders.get(STATE(tmp)).length;
                const appends = store.calls.filter(c => c.method === 'append').length;
                const r = await run(Object.assign({argv: [], store, now, horizon: now + DAY}, change));
                expect(r.code).toBe(1);
                expect(alerts(r.err)).toEqual([expect.stringMatching(line)]);
                expect(alerts(r.err)[0]).toMatch(/the unit starts the runner again/);
                expect(store.folders.get(STATE(tmp))).toHaveLength(linesBefore);
                expect(store.calls.filter(c => c.method === 'append')).toHaveLength(appends);
                expect(r.reader.calls).toEqual([]);
            }
        });

        test.each([
            ['the checkout\'s HEAD', {head: unreadable}],
            ['package-lock.json', {lock: unreadable}],
        ])('%s unreadable with no ledger: exit 1, no ledger created', async (name, change) => {
            const r = await run(Object.assign({argv: [], now: P0 - HOUR, horizon: P0 + DAY}, change));
            expect(r.code).toBe(1);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.store.folders.has(STATE(tmp))).toBe(false);
            expect(r.store.calls.filter(c => /Ledger$/.test(c.method))).toEqual([]);
        });

        test('a HEAD that reads fine but differs is still the OF4 stop, exit 0 (the mismatch case)', async () => {
            const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
            const r = await run({argv: [], store, head: 'c'.repeat(40), now: P0 - HOUR, horizon: P0 + DAY});
            expect(r.code).toBe(0);
            expect(store.folders.get(STATE(tmp)).map(l => l.kind)).toEqual(['point0', 'stopped']);
        });

        test('a mismatch already found makes an unreadable lockfile irrelevant: the OF4 stop of the commit',
            async () => {
                const store = await ledgerAt(P0 - 2 * DAY, P0 - DAY);
                const r = await run({argv: [], store, head: 'c'.repeat(40), lock: unreadable, now: P0 - HOUR,
                    horizon: P0 + DAY});
                expect(r.code).toBe(0);
                expect(store.folders.get(STATE(tmp))[1]).toMatchObject({kind: 'stopped', cause: 'OF4'});
            });
    });

describe('#383 item 1 (ruling A): an unreadable HEAD or lockfile at a daily check exits 1; a mismatch is OF4', () => {
    // Readable at the start (call 1), then `bad` from the daily check on
    const after = (good, bad) => (n) => {
        if (n > 1) {
            return bad();
        }
        return good;
    };
    const unreadable = () => {
        const e = new Error('EIO: i/o\nerror\u0007 | read');
        e.code = 'EIO';
        throw e;
    };

    test.each([
        ['the checkout\'s HEAD', 'head', COMMIT, new RegExp('^ALERT \\| carry-fwd \\| commit unreadable: ' +
            'the checkout\'s HEAD cannot be read \\(EIO: i/o\\) \\| not a stop: ')],
        ['package-lock.json', 'lock', LOCK, new RegExp('^ALERT \\| carry-fwd \\| package-lock unreadable: ' +
            'package-lock\\.json cannot be read \\(EIO: i/o\\) \\| not a stop: ')],
    ])('%s unreadable at point 0 and at a later daily point: one ALERT line, exit 1, nothing written', async (name,
        dep, good, line) => {
        // Read 1 is the start check, read 2 point 0's daily check, read 3 the next day's
        for (const [readable, horizon, kinds] of [[1, P0 + HOUR, ['point0']],
            [2, P0 + DAY + HOUR, ['point0', 'snapshot', 'decision', 'paperFill']]]) {
            let n = 0;
            const r = await run({argv: [], now: P0 - MINUTE, horizon, [dep]: () => (++n > readable ? unreadable() :
                good)});
            expect(r.code).toBe(1);
            expect(alerts(r.err)).toEqual([expect.stringMatching(line)]);
            expect(alerts(r.err)[0]).toMatch(/the unit starts the runner again$/);
            expect(kindsAt(r.store)).toEqual(kinds);
        }
    });

    test('the restart decides: still unreadable exits 1, a value that reads but differs stops as OF4', async () => {
        const store = await ledgerAt(P0 - MINUTE, P0 + HOUR);
        const before = kindsAt(store);
        const at = P0 + DAY - MINUTE;
        const still = await run({argv: [], store, now: at, horizon: at + HOUR, head: unreadable});
        expect(still.code).toBe(1);
        expect(kindsAt(store)).toEqual(before);
        const differs = await run({argv: [], store, now: at, horizon: at + HOUR, head: 'c'.repeat(40)});
        expect(differs.code).toBe(0);
        expect(alerts(differs.err)[0]).toMatch(/^ALERT \| carry-fwd \| OF4 commit: /);
        expect(kindsAt(store)).toEqual([...before, 'alert', 'stopped']);
    });

    test('a value that reads but differs at the daily check itself still stops as OF4', async () => {
        let n = 0;
        const r = await run({argv: [], now: P0 - MINUTE, horizon: P0 + HOUR,
            head: () => after(COMMIT, () => 'c'.repeat(40))(++n)});
        expect(r.code).toBe(0);
        expect(kindsAt(r.store)).toEqual(['point0', 'alert', 'stopped']);
    });
});

describe('#383 item 4: the config and clock ALERT lines are sanitised', () => {
    const clean = (line) => {
        expect(line).not.toMatch(/[^\x20-\x7e]/);
        expect(line.split(' | ')).toHaveLength(4);
    };

    test('a config error with a newline, a control character and `|` prints as one clean line', async () => {
        const cfg = configCopy(c => Object.assign(c, {'bad\u0007|key\nsecond line': 1}));
        const r = await run({argv: [], config: cfg});
        expect(r.code).toBe(1);
        expect(alerts(r.err)).toHaveLength(1);
        expect(alerts(r.err)[0]).toMatch(/^ALERT \| carry-fwd \| config: .* has an unknown key bad\?\?key \| /);
        clean(alerts(r.err)[0]);
    });

    test('a clock read error with a newline, a control character and `|` prints as one clean line', async () => {
        const reader = D.fakeReader({clock: D.fakeClock(NOW), onCall: () => {
            throw new Error('timeout\u001b[31m | x\nsecond line');
        }});
        const r = await run({argv: [], reader});
        expect(r.code).toBe(1);
        expect(alerts(r.err)).toEqual([expect.stringMatching(/^ALERT \| carry-fwd \| clock: timeout\?\[31m \? x \| /)]);
        clean(alerts(r.err)[0]);
    });
});
