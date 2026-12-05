/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The carry paper runner's start checks and CLI (scripts/forward/carry-paper.js, issue #338): the order of the
 * checks (frozen commit and config hash, CARRY_FWD_POINT0, the public host, the exchange clock, the ledger's hash
 * chain), one ALERT line and a non-zero exit per refusal, `--preflight`, and `--scratch-state`, under which no
 * decision is ever recorded. Test doubles only (__mocks__/carryPaperDoubles.js): no network, no real ledger.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runner = require('../scripts/forward/carry-paper');
const checks = require('../scripts/forward/carry-paper-checks');
const {guardScratchLedger, assertLedger, assertMarketData} = require('../scripts/forward/carry-paper-interfaces');
const {fakeMarket, fakeLedger} = require('../__mocks__/carryPaperDoubles');

const HOUR = 3600000;
const DAY = 24 * HOUR;
const COMMIT = 'a'.repeat(40);
const POINT0 = '2026-12-09T08:00:00Z';
// 2020-06-02 08:03 UTC: a recorded day (before 2025-12-01); the runner's clock is injected
const NOW = Date.UTC(2020, 5, 2, 8, 3);
const CONFIG_PATH = path.join(__dirname, '..', 'scripts', 'forward', 'carry-paper.config.json');
const CONFIG_BYTES = fs.readFileSync(CONFIG_PATH);
const CONFIG_SHA = crypto.createHash('sha256').update(CONFIG_BYTES).digest('hex');

let tmp;
beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-paper-'));
});
afterEach(() => {
    fs.rmSync(tmp, {recursive: true, force: true});
});

function hourly(from, to, rate) {
    const rows = [];
    for (let t = from + HOUR; t <= to; t += HOUR) {
        rows.push({time_ms: t, interest_1h: rate});
    }
    return rows;
}

/** A run of main() with every dependency injected; returns the exit code, the output lines and the doubles. */
async function run({argv = ['--preflight'], env = {}, market, ledger, configPath = CONFIG_PATH, head = COMMIT,
    now = NOW, openLedger} = {}) {
    const out = [];
    const err = [];
    const opened = [];
    const decisionNow = Date.UTC(2020, 5, 2, 8);
    const m = market || fakeMarket({serverTime: now, fundingRows: hourly(decisionNow - 8 * DAY, decisionNow, 0.00001),
        minuteCloses: {[decisionNow - 60000]: 10125.5}});
    const l = ledger || fakeLedger();
    const code = await runner.main({
        argv,
        env: Object.assign({CARRY_FWD_EXPECTED_COMMIT: COMMIT, CARRY_FWD_CONFIG_SHA256: CONFIG_SHA,
            CARRY_FWD_POINT0: POINT0}, env),
        deps: {
            configPath,
            homeDir: tmp,
            gitHead: typeof head === 'function' ? head : () => head,
            now: () => now,
            market: () => m,
            openLedger: openLedger || ((dir, options) => {
                opened.push({dir, options});
                return l;
            }),
            stdout: (line) => out.push(line),
            stderr: (line) => err.push(line),
        },
    });
    return {code, out, err, market: m, ledger: l, opened};
}

const alerts = (lines) => lines.filter(l => l.startsWith('ALERT | carry-fwd | '));

describe('the runner config', () => {
    test('is a committed JSON file whose keys are fixed; the market host is www.deribit.com', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        expect(config.marketHost).toBe('www.deribit.com');
        expect(Object.keys(config).sort()).toEqual(['attemptId', 'instrument', 'killSwitchFile', 'label',
            'marketHost', 'stateDir', 'strategyConfig', 'timings', 'version'].sort());
        expect(config.instrument).toBe('BTC-PERPETUAL');
        expect(config.strategyConfig).toBe('backtests/go-no-go/g2-carry.run.json');
        expect(config.timings).toEqual({decisionUtc: '08:00:00', fundingWaitUntilUtc: '08:02:00',
            decisionDeadlineUtc: '08:03:00', clockToleranceMs: 5000, checkIntervalMs: 300000});
    });

    test('holds no host path: state folder and kill switch are relative, inside the home folder', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        for (const key of ['stateDir', 'killSwitchFile']) {
            expect(path.isAbsolute(config[key])).toBe(false);
            expect(config[key].split(/[\\/]/)).not.toContain('..');
        }
        expect(CONFIG_BYTES.toString('utf8')).not.toMatch(/\/home\/|\/Users\/|~\//);
    });

    test('a config with an unknown key, an absolute or escaping path, or a bad timing is refused', () => {
        const base = JSON.parse(CONFIG_BYTES.toString('utf8'));
        const write = (obj) => {
            const p = path.join(tmp, 'c.json');
            fs.writeFileSync(p, JSON.stringify(obj));
            return p;
        };
        expect(() => runner.loadConfig(write(Object.assign({}, base, {extra: 1})))).toThrow(/unknown key extra/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {stateDir: '/var/x'})))).toThrow(/relative/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {killSwitchFile: '../x'})))).toThrow(/relative/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {stateDir: ''})))).toThrow(/stateDir/);
        const {version, ...noVersion} = base;
        expect(version).toBe(1);
        expect(() => runner.loadConfig(write(noVersion))).toThrow(/missing key version/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {timings: Object.assign({}, base.timings,
            {clockToleranceMs: -1})})))).toThrow(/clockToleranceMs/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {timings: Object.assign({}, base.timings,
            {decisionUtc: '8:00'})})))).toThrow(/decisionUtc/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {timings: {}})))).toThrow(/timings/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {version: 2})))).toThrow(/version must be 1/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {label: ''})))).toThrow(/label/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {timings: null})))).toThrow(/timings/);
        expect(() => runner.loadConfig(write(Object.assign({}, base, {timings: Object.assign({}, base.timings,
            {extra: 1})})))).toThrow(/timings has an unknown key extra/);
        fs.writeFileSync(path.join(tmp, 'bad.json'), '{');
        expect(() => runner.loadConfig(path.join(tmp, 'bad.json'))).toThrow(/not valid JSON/);
        expect(() => runner.loadConfig(write([]))).toThrow(/object/);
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
        expect(r.market.calls).toEqual([]);
    });
});

describe('check a: frozen commit and config hash (OF4)', () => {
    test('a missing or different commit is refused before anything else', async () => {
        for (const env of [{CARRY_FWD_EXPECTED_COMMIT: ''}, {CARRY_FWD_EXPECTED_COMMIT: 'b'.repeat(40)}]) {
            const r = await run({env});
            expect(r.code).not.toBe(0);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| OF4 commit/);
            expect(r.market.calls).toEqual([]);
            expect(r.opened).toEqual([]);
        }
    });

    test('an unreadable checkout head is refused', async () => {
        const r = await run({head: () => {
            throw new Error('no HEAD');
        }});
        expect(r.err[0]).toMatch(/OF4 commit/);
    });

    test('a missing or different config sha256 is refused', async () => {
        for (const env of [{CARRY_FWD_CONFIG_SHA256: undefined}, {CARRY_FWD_CONFIG_SHA256: '0'.repeat(64)}]) {
            const r = await run({env});
            expect(r.code).not.toBe(0);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| OF4 config sha256/);
            expect(r.market.calls).toEqual([]);
        }
    });

    test('a missing config file, or one that is not valid, is one ALERT line', async () => {
        let r = await run({configPath: path.join(tmp, 'absent.json')});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| config: /);
        const p = path.join(tmp, 'config.json');
        fs.writeFileSync(p, '[]');
        const sha = crypto.createHash('sha256').update('[]').digest('hex');
        r = await run({configPath: p, env: {CARRY_FWD_CONFIG_SHA256: sha}});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| config: .*JSON object/);
        expect(r.market.calls).toEqual([]);
    });

    test('the sha256 is of the config file\'s bytes: one changed byte is refused', async () => {
        const p = path.join(tmp, 'config.json');
        fs.writeFileSync(p, CONFIG_BYTES.toString('utf8').replace('"version": 1', '"version":1'));
        const r = await run({configPath: p});
        expect(r.err[0]).toMatch(/OF4 config sha256/);
    });

    test('compares the head read from the checkout itself, case-insensitively for hex only', () => {
        expect(checks.checkFrozen({expectedCommit: COMMIT, head: COMMIT.toUpperCase(), expectedSha: CONFIG_SHA,
            configSha: CONFIG_SHA}).ok).toBe(true);
        expect(checks.checkFrozen({expectedCommit: 'zz', head: 'zz', expectedSha: CONFIG_SHA,
            configSha: CONFIG_SHA}).ok).toBe(false);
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
        expect(r.market.calls).toEqual([]);
    });

    test.each(['2026-12-09T08:00:00Z', '2026-12-09T08:00:00.000Z', '2027-03-01T08:00:00Z'])('%s is accepted',
        (value) => {
            expect(checks.checkPoint0(value)).toEqual({ok: true, ms: Date.parse(value)});
        });
});

describe('check c: the public host is exactly www.deribit.com', () => {
    test.each(['www.deribit.com.evil.io', 'test.deribit.com', 'WWW.DERIBIT.COM', 'www.Deribit.com',
        'www.deribit.com:443', 'www.deribit.com:8443', 'www.deribit.com.', 'https://www.deribit.com', 'deribit.com',
        ' www.deribit.com', 'www.deribit.com/', 'evil.io/www.deribit.com', 'www.deribit.com@evil.io', '', null, 7])(
        '%p is refused', (host) => {
            const r = checks.checkHost(host);
            expect(r.ok).toBe(false);
            expect(r.reason).toMatch(/must be exactly www\.deribit\.com/);
        });

    test('www.deribit.com is accepted', () => {
        expect(checks.checkHost('www.deribit.com')).toEqual({ok: true});
    });

    test('a config naming another host is refused at start with one ALERT, before any network read', async () => {
        const p = path.join(tmp, 'config.json');
        const bytes = CONFIG_BYTES.toString('utf8').replace('"www.deribit.com"', '"test.deribit.com"');
        fs.writeFileSync(p, bytes);
        const sha = crypto.createHash('sha256').update(bytes).digest('hex');
        const r = await run({configPath: p, env: {CARRY_FWD_CONFIG_SHA256: sha}});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| host: /);
        expect(r.market.calls).toEqual([]);
    });
});

describe('check d: the exchange clock, within 5 s', () => {
    test('5 s off either way passes; more is refused with one ALERT', async () => {
        for (const off of [5000, -5000, 0]) {
            const r = await run({market: fakeMarket({serverTime: NOW + off, fundingRows: hourly(NOW - 8 * DAY, NOW,
                0.00001)})});
            expect(alerts(r.err)).toEqual([]);
            expect(r.code).toBe(0);
        }
        for (const off of [5001, -5001, 60000]) {
            const r = await run({market: fakeMarket({serverTime: NOW + off})});
            expect(r.code).not.toBe(0);
            expect(alerts(r.err)).toHaveLength(1);
            expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| clock: /);
            expect(r.opened).toEqual([]);
        }
    });

    test('an unreachable clock or a bad answer is refused', async () => {
        const down = fakeMarket();
        down.getServerTime = async () => {
            throw new Error('ECONNRESET');
        };
        let r = await run({market: down});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| clock: .*ECONNRESET/);
        const bad = fakeMarket();
        bad.getServerTime = async () => 'noon';
        r = await run({market: bad});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| clock: /);
    });

    test('measures against the midpoint of the request', () => {
        expect(checks.checkClock({serverMs: 1000, before: 0, after: 2000, toleranceMs: 0}).ok).toBe(true);
        expect(checks.checkClock({serverMs: 1000, before: 0, after: 2000, toleranceMs: 0}).offsetMs).toBe(0);
    });
});

describe('check e: the ledger\'s hash chain, through the injected ledger', () => {
    test('a broken chain is refused with one ALERT', async () => {
        const r = await run({ledger: fakeLedger({broken: true})});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: .*line 2/);
    });

    test('a ledger that cannot be opened is refused', async () => {
        const r = await run({openLedger: () => {
            throw new Error('no ledger');
        }});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: .*no ledger/);
    });

    test('a ledger missing part of the interface is refused', async () => {
        const l = fakeLedger();
        delete l.verifyChain;
        const r = await run({ledger: l});
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: .*verifyChain/);
    });

    test('a restart with another point 0 than the ledger\'s first line is refused', async () => {
        const l = fakeLedger({lines: [{kind: 'start', record: {point0: '2026-12-10T08:00:00Z'}}]});
        const r = await run({ledger: l});
        expect(r.code).not.toBe(0);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| ledger: .*point 0 2026-12-09T08:00:00Z differs from the /);
        const same = fakeLedger({lines: [{kind: 'start', record: {point0: POINT0}}]});
        expect((await run({ledger: same})).code).toBe(0);
    });
});

describe('the order of the checks', () => {
    test('a, b, c, d, e: with every check failing, only the first is reported', async () => {
        const p = path.join(tmp, 'config.json');
        fs.writeFileSync(p, CONFIG_BYTES.toString('utf8').replace('"www.deribit.com"', '"test.deribit.com"'));
        const all = {env: {CARRY_FWD_EXPECTED_COMMIT: 'b'.repeat(40), CARRY_FWD_POINT0: 'x'}, configPath: p,
            market: fakeMarket({serverTime: 0}), ledger: fakeLedger({broken: true})};
        expect((await run(all)).err[0]).toMatch(/OF4 commit/);
        all.env.CARRY_FWD_EXPECTED_COMMIT = COMMIT;
        expect((await run(all)).err[0]).toMatch(/OF4 config sha256/);
        const sha = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        all.env.CARRY_FWD_CONFIG_SHA256 = sha;
        expect((await run(all)).err[0]).toMatch(/point 0/);
        all.env.CARRY_FWD_POINT0 = POINT0;
        expect((await run(all)).err[0]).toMatch(/host/);
        all.configPath = CONFIG_PATH;
        all.env.CARRY_FWD_CONFIG_SHA256 = CONFIG_SHA;
        expect((await run(all)).err[0]).toMatch(/clock/);
        all.market = undefined;
        expect((await run(all)).err[0]).toMatch(/ledger/);
    });

    test('the checks list names them in that order', () => {
        expect(checks.START_CHECKS).toEqual(['frozen', 'point0', 'host', 'clock', 'ledger']);
    });
});

describe('--preflight', () => {
    test('runs every check, reads public data, prints the results and exits 0, writing nothing', async () => {
        const r = await run({argv: ['--preflight']});
        expect(r.code).toBe(0);
        expect(alerts(r.err)).toEqual([]);
        expect(r.out.filter(l => /^PREFLIGHT \| carry-fwd \| (frozen|point0|host|clock|ledger) \| ok/.test(l)))
            .toHaveLength(5);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| funding \| ok \| 168 rows/.test(l))).toBe(true);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| price \| ok \| 10125\.5/.test(l))).toBe(true);
        expect(r.ledger.calls.filter(c => c.method === 'append')).toEqual([]);
        expect(r.opened).toEqual([{dir: path.join(tmp, 'carry-fwd', 'carry-paper-a1'), options: {readOnly: true}}]);
        const methods = r.market.calls.map(c => c.method);
        expect(methods).toEqual(['getServerTime', 'getFundingRows', 'getMinuteClose']);
        // the last decision point at or before now: 2020-06-02 08:00, its 07:59 bar, 7 days of rows
        const decisionNow = Date.UTC(2020, 5, 2, 8);
        expect(r.market.calls[1]).toEqual({method: 'getFundingRows', instrument: 'BTC-PERPETUAL',
            fromExclusive: decisionNow - 7 * DAY, toInclusive: decisionNow});
        expect(r.market.calls[2]).toEqual({method: 'getMinuteClose', instrument: 'BTC-PERPETUAL',
            minuteOpenMs: decisionNow - 60000});
        expect(fs.readdirSync(tmp)).toEqual([]);
    });

    test('a public read that fails is one ALERT line and a non-zero exit', async () => {
        const m = fakeMarket({serverTime: NOW});
        m.getFundingRows = async () => {
            throw new Error('HTTP 502');
        };
        const r = await run({market: m});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| preflight read: .*HTTP 502/);
    });

    test('a missing 07:59 close is reported, not invented', async () => {
        const r = await run({market: fakeMarket({serverTime: NOW, fundingRows: hourly(NOW - 8 * DAY, NOW, 0)})});
        expect(r.code).toBe(0);
        expect(r.out.some(l => /^PREFLIGHT \| carry-fwd \| price \| missing/.test(l))).toBe(true);
    });
});

describe('--scratch-state <dir>', () => {
    test('replaces the state folder and the kill-switch path', () => {
        const config = runner.loadConfig(CONFIG_PATH);
        const scratch = path.join(tmp, 'scratch');
        expect(runner.resolveState(config, {homeDir: tmp, scratchState: null})).toEqual({
            stateDir: path.join(tmp, 'carry-fwd', 'carry-paper-a1'),
            killSwitchFile: path.join(tmp, 'carry-fwd', 'carry-paper-a1.kill-switch'), scratch: false});
        expect(runner.resolveState(config, {homeDir: tmp, scratchState: scratch})).toEqual({
            stateDir: scratch, killSwitchFile: path.join(scratch, 'kill-switch'), scratch: true});
        expect(runner.resolveState(config, {homeDir: tmp, scratchState: 'rel'}).stateDir)
            .toBe(path.resolve('rel'));
    });

    test('the preflight opens the scratch ledger, not the attempt\'s', async () => {
        const scratch = path.join(tmp, 'scratch');
        const r = await run({argv: ['--preflight', '--scratch-state', scratch]});
        expect(r.code).toBe(0);
        expect(r.opened).toEqual([{dir: scratch, options: {readOnly: false}}]);
        expect(r.out.some(l => /scratch state/.test(l))).toBe(true);
    });

    test('with it, the runner never records a decision or a paper fill, in any mode', () => {
        const l = fakeLedger();
        const g = guardScratchLedger(l);
        expect(() => g.append('decision', {})).toThrow(/scratch state: the runner never records a decision/);
        expect(() => g.append('paperFill', {})).toThrow(/scratch state/);
        g.append('alert', {what: 'x'});
        g.append('snapshot', {equity: 1});
        expect(l.lines.map(x => x.kind)).toEqual(['alert', 'snapshot']);
        expect(g.firstLine()).toEqual(l.firstLine());
        expect(g.last('alert')).toEqual(l.last('alert'));
        expect(g.verifyChain()).toEqual({ok: true});
    });

    test('the scratch ledger handed to the run is the guarded one', async () => {
        const scratch = path.join(tmp, 'scratch');
        const l = fakeLedger();
        let seen;
        const code = await runner.main({argv: ['--preflight', '--scratch-state', scratch],
            env: {CARRY_FWD_EXPECTED_COMMIT: COMMIT, CARRY_FWD_CONFIG_SHA256: CONFIG_SHA, CARRY_FWD_POINT0: POINT0},
            deps: {configPath: CONFIG_PATH, homeDir: tmp, gitHead: () => COMMIT, now: () => NOW,
                market: () => fakeMarket({serverTime: NOW}), openLedger: () => l, stdout: () => {}, stderr: () => {},
                onLedger: (ledger) => {
                    seen = ledger;
                }}});
        expect(code).toBe(0);
        expect(() => seen.append('decision', {})).toThrow(/scratch state/);
    });
});

describe('the daily run waits on the #336 amendment', () => {
    test('without --preflight the checks run, then the daily loop refuses: one ALERT, non-zero', async () => {
        const r = await run({argv: []});
        expect(r.code).not.toBe(0);
        expect(alerts(r.err)).toHaveLength(1);
        expect(r.err[0]).toMatch(/^ALERT \| carry-fwd \| daily run: set by the #336 amendment \| /);
        expect(r.ledger.calls.filter(c => c.method === 'append')).toEqual([]);
    });
});

describe('the default dependencies', () => {
    test('the real ledger is lane B\'s: until it lands, the default refuses', () => {
        expect(() => runner.DEFAULT_DEPS.openLedger('/x', {readOnly: true})).toThrow(/forward ledger/);
    });

    test('the git head is read from the checkout\'s files, with no child process', () => {
        const head = runner.DEFAULT_DEPS.gitHead();
        expect(head).toMatch(/^[0-9a-f]{40}$/);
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

    test('the default market-data client is the public one for the config\'s host; building it reads nothing', () => {
        const client = runner.DEFAULT_DEPS.market(runner.loadConfig(CONFIG_PATH));
        expect(Object.keys(client).sort()).toEqual(['call', 'getFundingRows', 'getMinuteClose', 'getServerTime']);
        expect(() => runner.DEFAULT_DEPS.market({marketHost: 'test.deribit.com'})).toThrow(/exactly www\.deribit/);
        expect(Math.abs(runner.DEFAULT_DEPS.now() - Date.now())).toBeLessThan(1000);
    });

    test('decisionPointAtOrBefore: the latest 08:00:00 UTC at or before a time', () => {
        const at8 = Date.UTC(2020, 5, 2, 8);
        expect(runner.decisionPointAtOrBefore(at8)).toBe(at8);
        expect(runner.decisionPointAtOrBefore(at8 - 1)).toBe(at8 - DAY);
        expect(runner.decisionPointAtOrBefore(at8 + DAY - 1)).toBe(at8);
    });
});

describe('the injected interfaces', () => {
    test('assertLedger and assertMarketData name the missing method', () => {
        expect(() => assertLedger(fakeLedger())).not.toThrow();
        expect(() => assertLedger({append() {}})).toThrow(/firstLine/);
        expect(() => assertLedger(null)).toThrow(/ledger/);
        expect(() => assertMarketData(fakeMarket())).not.toThrow();
        expect(() => assertMarketData({getServerTime() {}})).toThrow(/getFundingRows/);
    });
});
