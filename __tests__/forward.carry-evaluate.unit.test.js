/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sim = require('./fixtures/forward/carry-sim');
const ledgerLib = require('../src/forward/ledger');
const ev = require('../src/forward/evaluate');
const cli = require('../scripts/forward/carry-evaluate');
const holdout = require('../src/backtest/holdout');
const pa = require('../src/forward/paperaccount');
const loop = require('../scripts/forward/carry-paper-loop');

const ROOT = path.resolve(__dirname, '..');
const APPROVAL = 'ruling-279-2026-12-05';
const {DAY, MIN, POINT0_MS: P0} = sim;
const POINT0 = {point0Ms: P0, point0: new Date(P0).toISOString(), attemptId: 'a1', commit: 'a'.repeat(40),
    configSha256: 'b'.repeat(64), startingEquityBtc: 1, approvalId: APPROVAL, schema: 1};
const scratch = [];

afterAll(() => scratch.forEach((dir) => fs.rmSync(dir, {recursive: true, force: true})));

const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-eval-test-'));
    scratch.push(dir);
    return dir;
};

const trip = (h) => {
    const d = (h - P0) / DAY;
    return d > 1 && d < 12 ? 0.00002 : d >= 12 ? -0.00002 : 0;
};
const always = (h) => (h > 0 ? 0.00002 : 0);
const never = () => 0;

/**
 * The synthetic attempts are short: their end is the day they stop, not the frozen 56 to 182 days of section 3.1. This
 * rule (the seam `endRule`) makes that day the end point P; the tests of the real rule call the functions directly.
 */
const ruleOf = (endMs) => ({minDays: (endMs - P0) / DAY, capDays: (endMs - P0) / DAY});

/** A runner's whole attempt: public data, a real ledger folder, and what C would be (the same rule, same data). */
function attempt({days = 20, rate = trip, price = sim.wave, simOptions = {}} = {}) {
    const data = sim.makeData({startMs: P0 - 8 * DAY, endMs: P0 + days * DAY, price, rate});
    const dir = path.join(tmp(), 'state');
    const led = ledgerLib.createLedger({dir, point0: POINT0});
    const out = sim.simulate(Object.assign({append: (k, r) => led.append(k, r), data, days}, simOptions));
    return {dir, data, c: out.c, endMs: out.endMs, endRule: ruleOf(out.endMs)};
}

/** The same attempt as records in memory (for the checks that take records), without a ledger file. */
function inMemory({days = 20, rate = trip, price = sim.wave, simOptions = {}} = {}) {
    const data = sim.makeData({startMs: P0 - 8 * DAY, endMs: P0 + days * DAY, price, rate});
    const led = sim.memoryLedger();
    const out = sim.simulate(Object.assign({append: led.append, data, days}, simOptions));
    return {records: led.records, data, c: out.c, endMs: out.endMs, endRule: ruleOf(out.endMs)};
}

const evaluate = (a, extra = {}) => ev.evaluate(Object.assign({point0: POINT0, records: a.records, data: a.data,
    c: a.c, endRule: a.endRule}, extra));

/**
 * The E4 tests insert records between two seqs with a fractional seq. A real ledger's seqs are integers (E4 refuses
 * an alert whose seq is not one), so the records are renumbered 1, 2, 3... in seq order, keeping every
 * `...Seq` reference (decisionSeq, closingFillSeq, lastSnapshotSeq) pointing at its record.
 */
function renumbered(b) {
    const kinds = Object.keys(b.records).filter((k) => Array.isArray(b.records[k]));
    const all = [].concat(...kinds.map((k) => b.records[k])).filter((r) => r && Number.isFinite(r.seq));
    const sorted = Array.from(new Set(all.map((r) => r.seq))).sort((x, y) => x - y);
    const map = new Map(sorted.map((seq, i) => [seq, i + 1]));
    const out = {};
    for (const k of kinds) {
        out[k] = b.records[k].map((r) => {
            const copy = Object.assign({}, r);
            if (map.has(r.seq)) {
                copy.seq = map.get(r.seq);
            }
            for (const key of Object.keys(copy).filter((x) => /Seq$/.test(x) && map.has(copy[x]))) {
                copy[key] = map.get(copy[key]);
            }
            return copy;
        });
    }
    return Object.assign({}, b, {records: out});
}
const e4 = (b) => evaluate(renumbered(b)).criteria.E4;

const block = (lines) => ['# The forward test', '', '<!-- forward-freeze:start -->', ...lines,
    '<!-- forward-freeze:end -->', ''].join('\n');
const FREEZE = block([`- Forward frozen commit: \`${'a'.repeat(40)}\``,
    `- Forward-read approval id (O2): \`${APPROVAL}\``]);
const UNFILLED = block(['**FORWARD FREEZE BLOCK: not yet filled.**']);

/** The command with the guard's freeze document (filled, unless the test names another) next to its eval folder. */
const runCli = (args, deps = {}) => cli.runEvaluation(args, Object.assign({forwardFreezeDoc: path.join(deps.evalDir ||
    '/nonexistent', 'forward-test.md')}, deps));

function guardDir() {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'forward-test.md'), FREEZE);
    fs.writeFileSync(path.join(dir, 'holdout.json'), JSON.stringify({holdoutStart: '2025-12-01T00:00:00.000Z',
        holdoutEnd: null, frozenAt: '2026-12-02'}));
    return dir;
}

const guardLines = (dir) => {
    const file = path.join(dir, 'holdout-access.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
};

/** Run the command on an attempt with stub data and a stub C. */
async function runCommand(a, {killSwitch, approvalId = APPROVAL, deps = {}, out = path.join(tmp(), 'out')} = {}) {
    const evalDir = guardDir();
    const args = {ledger: a.dir, approvalId, out, killSwitch};
    const done = await runCli(args, Object.assign({now: () => new Date('2027-02-01T00:00:00Z'), evalDir,
        commitSha: 'c'.repeat(40), loadData: () => a.data, runC: async () => a.c, endRule: a.endRule}, deps));
    return Object.assign(done, {out, evalDir});
}

describe('the verdict, through the command', () => {
    test('a faithful runner passes, with one guarded read and the files written', async () => {
        const trialsBefore = fs.existsSync(path.join(ROOT, 'eval', 'trials')) ?
            fs.readdirSync(path.join(ROOT, 'eval', 'trials')).sort() : null;
        const a = attempt();
        const done = await runCommand(a);
        const r = done.result;
        expect(r.verdict.result).toBe('Passes');
        expect(Object.keys(r.criteria)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5', 'E1', 'E2', 'E3', 'E4']);
        Object.values(r.criteria).forEach((c) => expect(c.pass).toBe(true));
        expect(r.series.A).toBe('removed (paper mode)');
        expect(r.attempt).toMatchObject({cause: 'end', days: 20, roundTripComplete: true, stateChangeFills: 2});
        const lines = guardLines(done.evalDir);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({purpose: 'forward', approvalId: APPROVAL, outcome: 'allowed',
            from: new Date(P0 - 8 * DAY).toISOString(), to: new Date(a.endMs + MIN).toISOString()});
        expect(r.inputs.guard).toMatchObject({approvalId: APPROVAL, purpose: 'forward', readCount: 1});
        expect(JSON.parse(fs.readFileSync(path.join(done.out, 'result.json'), 'utf8'))).toEqual(r);
        expect(fs.readFileSync(path.join(done.out, 'report.md'), 'utf8')).toMatch(/\| F1 \| holds \|/);
        const trialsAfter = fs.existsSync(path.join(ROOT, 'eval', 'trials')) ?
            fs.readdirSync(path.join(ROOT, 'eval', 'trials')).sort() : null;
        expect(trialsAfter).toEqual(trialsBefore);
    });

    test('the same inputs give the same result.json byte for byte', async () => {
        const a = attempt({days: 16});
        const first = await runCommand(a);
        const second = await runCommand(a);
        expect(fs.readFileSync(path.join(second.out, 'result.json'), 'utf8'))
            .toBe(fs.readFileSync(path.join(first.out, 'result.json'), 'utf8'));
        expect(fs.readFileSync(path.join(second.out, 'report.md'), 'utf8'))
            .toBe(fs.readFileSync(path.join(first.out, 'report.md'), 'utf8'));
    });

    test('an income below the costs fails F4 alone, and the verdict is Fails', () => {
        const brief = (h) => {
            const d = (h - P0) / DAY;
            return d > 2 && d < 5 ? 0.00002 : d >= 5 ? -0.00002 : 0;
        };
        const r = evaluate(inMemory({rate: brief}));
        expect(r.criteria.F4.pass).toBe(false);
        expect(r.criteria.F4.netUsd).toBeLessThan(0);
        ['F1', 'F2', 'F3', 'F5', 'E1', 'E2', 'E3', 'E4'].forEach((k) => expect(r.criteria[k].pass).toBe(true));
        expect(r.verdict.result).toBe('Fails');
        expect(r.verdict.sentence).toMatch(/failed its forward paper test \(F4 -\d+\.\d\d USD\)/);
    });

    test('no entry in the window is "Too few to tell", and an entry 14 days before P is judged', () => {
        const few = evaluate(inMemory({days: 20, rate: never}));
        expect(few.verdict.result).toBe('Too few to tell');
        expect(few.verdict.sentence).toMatch(/\(0 entries in 20 days\)/);
        const early = evaluate(inMemory({days: 20, rate: always}));
        expect(early.attempt.roundTripComplete).toBe(false);
        expect(early.verdict.result).toBe('Passes');
        const late = evaluate(inMemory({days: 20, rate: (h) => ((h - P0) / DAY > 9 ? 0.00002 : 0)}));
        expect(late.attempt.entries).toBe(1);
        expect(late.verdict.result).toBe('Too few to tell');
    });

    test('F5 failing alone on a rally that the rule replayed also suffers is a market-path fail', () => {
        const rally = (t) => 30000 + Math.min(Math.max((t - P0 - 4 * DAY) / (14 * DAY), 0), 1) * 40000;
        const r = evaluate(inMemory({days: 24, rate: always, price: rally}));
        expect(r.criteria.F5).toMatchObject({pass: false, marketPath: true});
        expect(r.criteria.F5.btc).toBeGreaterThan(30);
        ['F1', 'F2', 'F3', 'F4', 'E1', 'E2', 'E3', 'E4'].forEach((k) => expect(r.criteria[k].pass).toBe(true));
        expect(r.verdict.result).toBe('Fails on market path');
        expect(r.verdict.sentence).toMatch(/fell \d+\.\d\d% in BTC/);
    });

    test('a stop by a risk limit is that verdict, and the open position is closed by the evaluation', async () => {
        const a = attempt({days: 12, rate: always, simOptions: {stop: {cause: 'RL5', afterDays: 10}}});
        const done = await runCommand(a);
        expect(done.result.verdict.result).toBe('Stopped by a risk limit');
        expect(done.result.verdict.sentence).toMatch(/\(RL5, /);
        expect(done.result.attempt.endedBy).toBe('closed by the evaluation at the stopped record');
        expect(done.result.fills.map((f) => f.cause)).toEqual(['rebalance', 'stop']);
    });

    test('an operational stop and a dead runner are Incomplete; the dead one takes the kill-switch cause', async () => {
        const stop = {cause: 'OF3', afterDays: 8};
        const op = await runCommand(attempt({days: 12, rate: always, simOptions: {stop}}));
        expect(op.result.verdict.result).toBe('Incomplete');
        expect(op.result.verdict.sentence).toMatch(/\(OF3\)/);
        const dead = attempt({days: 12, rate: always, simOptions: {stop: {cause: null, afterDays: 9}}});
        const file = path.join(tmp(), 'kill');
        fs.writeFileSync(file, 'operator:OF2\nwritten by the operator\n');
        const done = await runCommand(dead, {killSwitch: file});
        expect(done.result.verdict.result).toBe('Incomplete');
        expect(done.result.attempt).toMatchObject({cause: 'operator:OF2',
            endedBy: 'runner dead: closed by the evaluation', end: new Date(P0 + 9 * DAY).toISOString()});
        expect(done.result.fills.pop()).toMatchObject({cause: 'stop', side: 'buy', barMs: P0 + 9 * DAY});
        const owner = await runCommand(dead);
        expect(owner.result.attempt.cause).toBe('owner');
    });

    test('a broken chain is Incomplete and makes no guarded read', async () => {
        const a = attempt({days: 6});
        const file = path.join(a.dir, 'ledger.jsonl');
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"retries":0', '"retries":1'));
        const done = await runCommand(a);
        expect(done.result.verdict.result).toBe('Incomplete');
        expect(done.result.verdict.sentence).toMatch(/ledger chain does not verify/);
        expect(done.result.criteria).toBeNull();
        expect(guardLines(done.evalDir)).toEqual([]);
    });

    test('a computation that fails after the read is Incomplete; the stack goes to stderr only', async () => {
        const a = attempt({days: 6});
        const err = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const done = await runCommand(a, {deps: {runC: async () => {
                throw new TypeError('the backtest failed');
            }}});
            expect(done.result.verdict.result).toBe('Incomplete');
            expect(done.result.verdict.sentence).toMatch(/could not be computed: the backtest failed/);
            expect(done.result.inputs.guard.readCount).toBe(1);
            expect(done.result.inputs.error).toEqual({name: 'TypeError', message: 'the backtest failed'});
            expect(JSON.stringify(done.result)).not.toMatch(/\bat |\.js:\d+/);
            expect(err.mock.calls[0][0]).toMatch(/TypeError: the backtest failed\n\s+at /);
            expect(guardLines(done.evalDir)).toHaveLength(1);
        } finally {
            err.mockRestore();
        }
    });

    test('a provisional Incomplete result names the spent read before the work starts', async () => {
        const a = attempt({days: 20});
        const out = path.join(tmp(), 'out');
        let seen = null;
        const done = await runCommand(a, {out, deps: {runC: async () => {
            seen = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
            return a.c;
        }}});
        expect(seen.verdict.result).toBe('Incomplete');
        expect(seen.verdict.sentence).toMatch(/the read is spent/);
        expect(seen.inputs.guard).toMatchObject({approvalId: APPROVAL, purpose: 'forward', readCount: 1});
        expect(done.result.verdict.result).toBe('Passes');
        expect(JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')).verdict.result).toBe('Passes');
    });

    test('a result that cannot be written is reported on stderr with the guard record, and raised', async () => {
        const a = attempt({days: 6});
        const out = path.join(tmp(), 'out');
        const err = jest.spyOn(console, 'error').mockImplementation(() => {});
        try {
            await expect(runCommand(a, {out, deps: {runC: async () => {
                fs.chmodSync(path.join(out, 'result.json'), 0o400);
                return a.c;
            }}})).rejects.toThrow(/EACCES/);
            expect(err.mock.calls.pop()[0]).toMatch(/could not be written; .*"approvalId":"ruling-279-2026-12-05"/);
            expect(JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')).verdict.result)
                .toBe('Incomplete');
        } finally {
            err.mockRestore();
        }
    });

    test('a forward read is refused, and logged as refused, until the freeze block is filled', async () => {
        const a = attempt({days: 6});
        const evalDir = guardDir();
        fs.writeFileSync(path.join(evalDir, 'forward-test.md'), UNFILLED);
        const out = path.join(tmp(), 'out');
        await expect(runCli({ledger: a.dir, approvalId: APPROVAL, out}, {evalDir, commitSha: 'c'.repeat(40),
            loadData: () => a.data, runC: async () => a.c, endRule: a.endRule})).rejects
            .toMatchObject({code: 'FORWARD_NOT_FROZEN'});
        expect(guardLines(evalDir)).toMatchObject([{outcome: 'refused', refusal: 'FORWARD_NOT_FROZEN'}]);
        expect(fs.existsSync(path.join(out, 'result.json'))).toBe(false);
    });

    test('the grant lets the loaders read inside the logged range only, and closes after the command', async () => {
        const a = attempt({days: 6});
        const evalDir = guardDir();
        const inside = [];
        const outside = [];
        const loadData = (config, fromMs, toMs, dir) => {
            inside.push(holdout.assertRangeAllowed({from: fromMs, to: toMs}, {evalDir: dir}));
            try {
                holdout.assertRangeAllowed({from: fromMs, to: toMs + MIN}, {evalDir: dir});
            } catch (error) {
                outside.push(error.code);
            }
            return a.data;
        };
        await runCli({ledger: a.dir, approvalId: APPROVAL, out: path.join(tmp(), 'out')},
            {now: () => new Date('2027-02-01T00:00:00Z'), evalDir, commitSha: 'c'.repeat(40), loadData,
                runC: async () => a.c, endRule: a.endRule});
        expect(inside).toMatchObject([{allowed: true, granted: true}]);
        expect(outside).toEqual(['HOLDOUT_LOCKED']);
        expect(() => holdout.assertRangeAllowed({from: P0, to: P0 + DAY}, {evalDir})).toThrow(
            expect.objectContaining({code: 'HOLDOUT_LOCKED'}));
    });

    describe('the bars are read only inside the open forward grant', () => {
        const config = {data: {manifest: '/nonexistent/manifest.json'}, fundingHistory: '/nonexistent/funding.csv'};
        const FROM = P0 - 8 * DAY;
        const TO = P0 + 6 * DAY;
        const withGrant = (evalDir, work) => holdout.withForwardRead({from: FROM, to: TO, approvalId: APPROVAL},
            {now: new Date('2027-02-01T00:00:00Z'), evalDir, commitSha: 'c'.repeat(40),
                forwardFreezeDoc: path.join(evalDir, 'forward-test.md')}, async () => work());

        test('a range wider than the grant is refused by the guard, before any file is opened', async () => {
            const evalDir = guardDir();
            await withGrant(evalDir, () => {
                expect(() => cli.loadData(config, FROM - MIN, TO, evalDir)).toThrow(
                    expect.objectContaining({code: 'HOLDOUT_LOCKED'}));
                expect(() => cli.loadData(config, FROM, TO + MIN, evalDir)).toThrow(
                    expect.objectContaining({code: 'HOLDOUT_LOCKED'}));
            });
        });

        test('a range the guard would allow as research but the grant does not cover is refused by name', async () => {
            const evalDir = guardDir();
            const research = {from: Date.parse('2025-11-01T00:00:00Z'), to: Date.parse('2025-11-02T00:00:00Z')};
            await withGrant(evalDir, () => {
                expect(holdout.assertRangeAllowed(Object.assign({purpose: 'research'}, research), {evalDir}).granted)
                    .toBeUndefined();
                expect(() => cli.loadData(config, research.from, research.to, evalDir)).toThrow(
                    expect.objectContaining({name: 'ForwardReadError', code: 'BARS_OUTSIDE_GRANT'}));
            });
        });

        test('with no grant open, the bars are refused by name or by the guard, never read', () => {
            const evalDir = guardDir();
            expect(() => cli.loadData(config, FROM, TO, evalDir)).toThrow(
                expect.objectContaining({code: 'HOLDOUT_LOCKED'}));
            expect(() => cli.loadData(config, Date.parse('2025-11-01T00:00:00Z'), Date.parse('2025-11-02T00:00:00Z'),
                evalDir)).toThrow(expect.objectContaining({code: 'BARS_OUTSIDE_GRANT'}));
        });
    });

    test('a second read with the same approval id is refused by the guard', async () => {
        const a = attempt({days: 6});
        const evalDir = guardDir();
        const run = () => runCli({ledger: a.dir, approvalId: APPROVAL, out: path.join(tmp(), 'out')},
            {now: () => new Date('2027-02-01T00:00:00Z'), evalDir, commitSha: 'c'.repeat(40),
                loadData: () => a.data, runC: async () => a.c, endRule: a.endRule});
        await run();
        await expect(run()).rejects.toMatchObject({code: 'APPROVAL_REUSED'});
        // The spent id is terminal: another id is refused before the guard, and the log keeps its one line
        await expect(runCli({ledger: a.dir, approvalId: 'ruling-280-2026-12-06',
            out: path.join(tmp(), 'out')}, {evalDir, loadData: () => a.data, runC: async () => a.c}))
            .rejects.toThrow(/not the one in the ledger/);
        expect(guardLines(evalDir)).toHaveLength(2);
    });
});

describe('refusals that spend nothing', () => {
    test('an approval id that is not the ledger\'s, an --out inside eval/trials, or a result that exists', async () => {
        const a = attempt({days: 6});
        const evalDir = guardDir();
        const base = {now: () => new Date('2027-02-01T00:00:00Z'), evalDir, loadData: () => a.data,
            runC: async () => a.c};
        await expect(runCli({ledger: a.dir, approvalId: 'ruling-1', out: path.join(tmp(), 'o')}, base))
            .rejects.toThrow(/not the one in the ledger/);
        const inTrials = path.join(ROOT, 'eval', 'trials', 'evaluation-test-never-written');
        await expect(runCli({ledger: a.dir, approvalId: APPROVAL, out: inTrials}, base))
            .rejects.toThrow(/inside eval\/trials/);
        expect(fs.existsSync(inTrials)).toBe(false);
        const out = path.join(tmp(), 'o');
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, 'result.json'), '{}');
        await expect(runCli({ledger: a.dir, approvalId: APPROVAL, out}, base))
            .rejects.toThrow(/already holds a result.json/);
        expect(guardLines(evalDir)).toEqual([]);
    });

    test('data that do not reach the end of the window are refused before the guard', async () => {
        const a = attempt({days: 6});
        const evalDir = guardDir();
        const dir = tmp();
        const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'backtests/go-no-go/g2-carry.run.json'), 'utf8'));
        const args = {ledger: a.dir, approvalId: APPROVAL, out: path.join(tmp(), 'o')};
        const deps = {evalDir, commitSha: 'c'.repeat(40), endRule: a.endRule, rawConfig: Object.assign(raw, {
            data: {manifest: path.join(dir, 'missing.json')}, fundingHistory: path.join(dir, 'funding.csv')})};
        await expect(runCli(args, deps)).rejects.toThrow(/manifest cannot be read/);
        fs.writeFileSync(path.join(dir, 'missing.json'), JSON.stringify({files: {'x.csv': {to_ms: P0}}}));
        const fetchTo = new Date(P0 + 6 * DAY + 3600000).toISOString();
        await expect(runCli(args, deps)).rejects.toThrow(new RegExp(
            `do not reach the bar.*fetch-deribit-history.js --instrument BTC-PERPETUAL --to ${fetchTo}`));
        fs.writeFileSync(path.join(dir, 'missing.json'), JSON.stringify({files: {'x.csv': {to_ms: P0 + 9 * DAY}}}));
        await expect(runCli(args, deps)).rejects.toThrow(/funding file cannot be read/);
        expect(guardLines(evalDir)).toEqual([]);
    });

    test('the arguments are checked, and there is no threshold, seed or tolerance option', () => {
        expect(cli.parseArgs(['--ledger', 'l', '--approval-id', 'x', '--out', 'o', '--kill-switch', 'k']))
            .toEqual({ledger: 'l', approvalId: 'x', out: 'o', killSwitch: 'k'});
        expect(cli.parseArgs(['--help'])).toEqual({help: true});
        expect(() => cli.parseArgs(['--ledger', 'l', '--out', 'o'])).toThrow(/--approval-id is required/);
        expect(() => cli.parseArgs(['--ledger'])).toThrow(/--ledger needs a value/);
        for (const flag of ['--tau', '--seed', '--tolerance', '--threshold', '--reproduce']) {
            expect(() => cli.parseArgs(['--ledger', 'l', '--approval-id', 'x', '--out', 'o', flag, '1']))
                .toThrow(/Unknown argument/);
        }
    });
});

describe('the command line and its edges', () => {
    test('--help prints the usage, and a run prints its verdict', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await expect(cli.main(['--help'])).resolves.toBe(0);
            expect(log).toHaveBeenLastCalledWith(cli.helpText());
            const help = log.mock.calls[0][0];
            expect(help.startsWith(cli.usage())).toBe(true);
            for (const code of ['FORWARD_TOO_EARLY', 'LOG_BROKEN', 'NO_CONFIG', 'NO_COMMIT', 'BAD_RANGE',
                'APPROVAL_REUSED', 'LOG_LOCKED', 'READ_OPEN']) {
                expect(help).toContain(code);
            }
            // BAD_RANGE is not a logged refusal; LOG_LOCKED and READ_OPEN say what the operator does
            expect(help).not.toMatch(/NO_APPROVAL,\s+BAD_RANGE,/);
            expect(help).toMatch(/BAD_RANGE is\s+refused before anything is logged/);
            expect(help).toMatch(/LOG_LOCKED[^]*holdout-access\.jsonl\.lock[^]*trash/);
            expect(help).toMatch(/READ_OPEN[^]*already open/);
            expect(help).toMatch(/commit that merged the freeze PR[^]*FORWARD_NOT_FROZEN[^]*git status --porcelain/);
            const a = attempt({days: 6});
            const evalDir = guardDir();
            const out = path.join(tmp(), 'out');
            await expect(cli.main(['--ledger', a.dir, '--approval-id', APPROVAL, '--out', out],
                {evalDir, forwardFreezeDoc: path.join(evalDir, 'forward-test.md'), commitSha: 'c'.repeat(40),
                    loadData: () => a.data, runC: async () => a.c, endRule: a.endRule})).resolves.toBe(0);
            expect(log.mock.calls.pop()[0]).toMatch(/^\[carry-evaluate\] Too few to tell: /);
            expect(guardLines(evalDir)).toHaveLength(1);
        } finally {
            log.mockRestore();
        }
    });

    test('a kill-switch file that is missing or unreadable gives the owner cause', async () => {
        const dead = attempt({days: 12, rate: never, simOptions: {stop: {cause: null, afterDays: 9}}});
        const missing = await runCommand(dead, {killSwitch: path.join(tmp(), 'no-such-file')});
        expect(missing.result.attempt.cause).toBe('owner');
        const unreadable = await runCommand(dead, {killSwitch: tmp()});
        expect(unreadable.result.attempt.cause).toBe('owner');
    });

    test('a ledger folder that cannot be opened is a refusal, not an Incomplete result', async () => {
        const args = {ledger: path.join(tmp(), 'no-ledger'), approvalId: APPROVAL, out: path.join(tmp(), 'o')};
        await expect(runCli(args, {evalDir: guardDir()})).rejects.toMatchObject({code: 'BAD_DIR'});
    });
});

describe('F1 to F5 at their boundaries', () => {
    const series = (r, d) => ({returnUsdPct: r, returnBtcPct: r, maxDrawdownUsdPct: d, maxDrawdownBtcPct: d});

    test('F2: B within tau of C, tau = 0.25 + 0.65 points a state-change fill', () => {
        const tau0 = 0.25;
        const tau2 = 0.25 + 0.65 * 2;
        expect(ev.checkReturns(series(tau0, 1), series(0, 1), 0).F2).toMatchObject({pass: true, tau: tau0});
        expect(ev.checkReturns(series(tau0 + 1e-9, 1), series(0, 1), 0).F2.pass).toBe(false);
        expect(ev.checkReturns(series(-tau2, 1), series(0, 1), 2).F2).toMatchObject({pass: true, tau: tau2});
        expect(ev.checkReturns(series(-tau2 - 1e-9, 1), series(0, 1), 2).F2.pass).toBe(false);
        const split = {returnUsdPct: 0, returnBtcPct: tau0 + 1e-9, maxDrawdownUsdPct: 1, maxDrawdownBtcPct: 1};
        expect(ev.checkReturns(split, series(0, 1), 0).F2.pass).toBe(false);
    });

    test('F3: B\'s drawdown at most C\'s plus tau, in each currency', () => {
        expect(ev.checkReturns(series(0, 10.25), series(0, 10), 0).F3.pass).toBe(true);
        expect(ev.checkReturns(series(0, 10.25 + 1e-9), series(0, 10), 0).F3.pass).toBe(false);
        const btcOnly = {returnUsdPct: 0, returnBtcPct: 0, maxDrawdownUsdPct: 10, maxDrawdownBtcPct: 10.25 + 1e-9};
        expect(ev.checkReturns(btcOnly, series(0, 10), 0).F3.pass).toBe(false);
    });

    test('F4: a net income of exactly 0 passes, below 0 fails', () => {
        expect(ev.checkF4(0).pass).toBe(true);
        expect(ev.checkF4(-1e-9).pass).toBe(false);
    });

    test('F5: 30% passes in each currency, above it fails, and the market-path flag follows C', () => {
        expect(ev.checkF5(series(0, 30), series(0, 0)).pass).toBe(true);
        expect(ev.checkF5(series(0, 30.0001), series(0, 0)).pass).toBe(false);
        const usdOnly = {returnUsdPct: 0, returnBtcPct: 0, maxDrawdownUsdPct: 30.0001, maxDrawdownBtcPct: 5};
        expect(ev.checkF5(usdOnly, series(0, 0)).pass).toBe(false);
        expect(ev.checkF5(usdOnly, {maxDrawdownUsdPct: 30.0001, maxDrawdownBtcPct: 0}).marketPath).toBe(true);
        expect(ev.checkF5(usdOnly, {maxDrawdownUsdPct: 30, maxDrawdownBtcPct: 99}).marketPath).toBe(false);
    });

    test('F1 (a): a direction, rowsUsed or annualised funding that the rows do not give is an exception', () => {
        const a = inMemory();
        const base = a.records.decision.find((d) => d.action === 'trade');
        const run = (patch) => ev.checkF1({decision: [Object.assign({}, base, patch)]}, {decisions: []}, a.data, P0,
            a.endMs);
        expect(run({}).pass).toBe(true);
        expect(run({direction: base.direction === -1 ? 0 : -1}).exceptions).toHaveLength(1);
        expect(run({rowsUsed: base.rowsUsed - 1}).pass).toBe(false);
        expect(run({annualisedFunding: base.annualisedFunding + 1e-6}).pass).toBe(false);
        expect(run({action: 'skip'}).pass).toBe(false);
        const rows = base.fundingRows.slice(0, 100);
        const skipped = run({fundingRows: rows, rowsUsed: 100, coverage: 100 / 168, annualisedFunding: null,
            direction: null, action: 'skip', reason: 'coverage'});
        expect(skipped.pass).toBe(true);
        expect(run({fundingRows: rows, rowsUsed: 100, coverage: 100 / 168}).pass).toBe(false);
    });

    test('F1 (b): one differing point passes when it is a missed decision or differing rows, two fail', () => {
        const a = inMemory();
        const flatDay = a.c.decisions.findIndex((d) => d.time === P0);
        const flipped = (index) => a.c.decisions.map((d, i) => (i === index ? Object.assign({}, d, {action: 'trade',
            current_position: 0, target_position: -5000}) : d));
        const check = (records, decisions, data = a.data) => ev.checkF1(records, {decisions}, data, P0, a.endMs);
        const unexplained = check(a.records, flipped(flatDay));
        expect(unexplained.differences).toMatchObject([{pointMs: P0, cause: 'unexplained'}]);
        expect(unexplained.pass).toBe(false);
        const missing = Object.assign({}, a.records, {decision: a.records.decision.filter((d) =>
            d.pointMs !== P0)});
        const missed = check(missing, flipped(flatDay));
        expect(missed.differences).toMatchObject([{cause: 'missed'}]);
        expect(missed.pass).toBe(true);
        const thin = {bars: a.data.bars, fundingRows: a.data.fundingRows.filter((r) => r.time_ms !== P0)};
        const rowsDiffer = check(a.records, flipped(flatDay), thin);
        expect(rowsDiffer.differences[0].cause).toBe('rows-differ');
        expect(rowsDiffer.differences[0].loggedRows).toHaveLength(168);
        expect(rowsDiffer.differences[0].finalRows).toHaveLength(167);
        expect(rowsDiffer.pass).toBe(true);
        const two = flipped(flatDay);
        two[flatDay + 1] = Object.assign({}, two[flatDay + 1], {action: 'trade', current_position: 0,
            target_position: -5000});
        const both = Object.assign({}, a.records, {decision: a.records.decision.filter((d) =>
            d.pointMs !== P0 && d.pointMs !== P0 + DAY)});
        expect(check(both, two).differences).toHaveLength(2);
        expect(check(both, two).pass).toBe(false);
    });
});

describe('E1 to E4', () => {
    test('E1: one missed decision is allowed, two fail, and a late record counts as missed', () => {
        const one = evaluate(inMemory({simOptions: {skipDecisions: new Set([3])}}));
        expect(one.criteria.E1).toEqual({pass: true, missed: [P0 + 3 * DAY]});
        expect(one.verdict.result).toBe('Passes');
        const two = evaluate(inMemory({simOptions: {skipDecisions: new Set([3, 4])}}));
        expect(two.criteria.E1.pass).toBe(false);
        expect(two.verdict.result).toBe('Fails execution');
        expect(two.verdict.sentence).toMatch(/failed its checks \(E1 2 exceptions\)/);
        const a = inMemory();
        a.records.decision[2].atMs = a.records.decision[2].pointMs + 180000;
        expect(evaluate(a).criteria.E1.pass).toBe(true);
        a.records.decision[2].atMs += 1;
        a.records.decision[5].atMs = a.records.decision[5].pointMs - 1;
        expect(evaluate(a).criteria.E1.missed).toEqual([a.records.decision[2].pointMs, a.records.decision[5].pointMs]);
    });

    test('E2: a fill whose amount, decision or closing shape is off is an exception', () => {
        const amount = inMemory();
        amount.records.paperFill[0].amount += 20;
        expect(evaluate(amount).criteria.E2.pass).toBe(false);
        const near = inMemory();
        near.records.paperFill[0].amount += 10;
        expect(evaluate(near).criteria.E2.exceptions).toEqual([]);
        const orphan = inMemory();
        orphan.records.paperFill[0].decisionSeq = null;
        expect(evaluate(orphan).criteria.E2.exceptions.map((x) => x.cause))
            .toEqual(['rebalance', 'trade decision without a fill']);
        const unfilled = inMemory();
        unfilled.records.paperFill.shift();
        expect(evaluate(unfilled).criteria.E2.exceptions.map((x) => x.cause))
            .toEqual(['rebalance', 'trade decision without a fill']);
        const closing = inMemory({days: 20, rate: always});
        closing.records.paperFill[1].side = 'sell';
        expect(evaluate(closing).criteria.E2.pass).toBe(false);
        const wrongBar = inMemory({days: 20, rate: always});
        wrongBar.records.snapshot.filter((s) => s.reason === 'end')[0].pointMs += DAY;
        expect(evaluate(wrongBar).criteria.E2.pass).toBe(false);
    });

    test('E3: the runner\'s equity within 0.01% of the rebuild, and every fill\'s price, fee and profit equal', () => {
        const scaled = (x) => {
            const a = inMemory();
            const s = a.records.snapshot.filter((p) => p.reason === 'daily')[10];
            s.equityBtc *= 1 + x;
            s.equityUsd *= 1 + x;
            return evaluate(a).criteria.E3;
        };
        expect(scaled(0.00009).pass).toBe(true);
        expect(scaled(0.00011).pass).toBe(false);
        const priced = inMemory();
        priced.records.paperFill[0].fillPrice += 0.01;
        expect(evaluate(priced).criteria.E3.exceptions).toMatchObject([{what: 'fill price, fee or realised profit'}]);
        const missing = inMemory();
        missing.records.snapshot.splice(8, 1);
        expect(evaluate(missing).criteria.E3.exceptions).toMatchObject([{what: 'no snapshot'}]);
    });

    test('E4: a restart needs its alert, with the rebuilt position equal to the last snapshot', () => {
        const a = inMemory({days: 20, rate: always});
        const daily = a.records.snapshot.filter((s) => s.reason === 'daily')[8];
        const restart = (positionUsd, withSnapshot = true) => {
            const b = inMemory({days: 20, rate: always});
            const prior = b.records.snapshot.filter((s) => s.reason === 'daily')[8];
            b.records.alert.push({seq: prior.seq + 0.5, kind: 'alert', atMs: 1, code: 'restart', pointMs: prior.pointMs,
                positionUsd, values: []});
            if (withSnapshot) {
                b.records.snapshot.push(Object.assign({}, prior, {seq: prior.seq + 0.6, reason: 'restart'}));
            }
            return e4(b);
        };
        expect(daily.positionUsd).toBeLessThan(0);
        expect(restart(daily.positionUsd)).toMatchObject({pass: true, restarts: 1});
        expect(restart(daily.positionUsd + 10).pass).toBe(true);
        expect(restart(daily.positionUsd + 20).pass).toBe(false);
        expect(restart(null).pass).toBe(false);
        expect(restart(daily.positionUsd, false).pass).toBe(false);
    });

    describe('E4 under errata 2: the alert holds the whole-ledger position', () => {
        // A restart just after a paper fill that was recorded after the last snapshot (the 08:00 snapshot precedes its
        // own day's fill). The OF3-rule position (fills before that snapshot) equals the snapshot; the alert carries
        // the position after the fill.
        const afterFill = (alertPosition, tamper) => {
            const b = inMemory({days: 20, rate: always});
            const fill = b.records.paperFill[0];
            const prior = b.records.snapshot.filter((s) => s.reason === 'daily' && s.seq < fill.seq).pop();
            if (tamper) {
                tamper(b, prior, fill);
            }
            b.records.alert.push({seq: fill.seq + 0.5, kind: 'alert', atMs: 1, code: 'restart', pointMs: prior.pointMs,
                positionUsd: alertPosition === undefined ? fill.positionAfter : alertPosition, values: []});
            b.records.snapshot.push(Object.assign({}, prior, {seq: fill.seq + 0.6, reason: 'restart',
                positionUsd: fill.positionAfter}));
            return {r: e4(b), fill, prior};
        };

        test('a paper fill after the last snapshot, then a restart: the post-fill alert position passes', () => {
            const {r, fill, prior} = afterFill();
            expect(Math.abs(fill.positionAfter - prior.positionUsd)).toBeGreaterThan(10);
            expect(r).toMatchObject({pass: true, exceptions: [], restarts: 1});
        });

        test('a snapshot that differs from the OF3-rule position is flagged', () => {
            const {r} = afterFill(undefined, (b, prior) => {
                prior.positionUsd += 25;
            });
            expect(r.pass).toBe(false);
            expect(r.exceptions.map((x) => x.what)).toEqual(['rebuilt position differs from the last snapshot']);
        });

        test('an alert position that differs from the whole-ledger position is flagged', () => {
            const {r, fill, prior} = afterFill(0);
            expect(r.pass).toBe(false);
            expect(r.exceptions.map((x) => x.what))
                .toEqual(['restart alert position differs from the whole-ledger position']);
            // The old rule (alert equals the last snapshot) would have passed this alert.
            expect(Math.abs(prior.positionUsd - 0)).toBeLessThanOrEqual(10);
            expect(Math.abs(fill.positionAfter - 0)).toBeGreaterThan(10);
        });

        test('an alert position that is null, missing or not a finite number is flagged (fail closed)', () => {
            [null, undefined, NaN, Infinity, '5'].forEach((bad) => {
                const b = inMemory({days: 20, rate: always});
                const fill = b.records.paperFill[0];
                const prior = b.records.snapshot.filter((s) => s.reason === 'daily' && s.seq < fill.seq).pop();
                const alert = {seq: fill.seq + 0.5, kind: 'alert', atMs: 1, code: 'restart', pointMs: prior.pointMs,
                    values: []};
                if (bad !== undefined) {
                    alert.positionUsd = bad;
                }
                b.records.alert.push(alert);
                b.records.snapshot.push(Object.assign({}, prior, {seq: fill.seq + 0.6, reason: 'restart'}));
                const r = e4(b);
                expect(r.pass).toBe(false);
                expect(r.exceptions.map((x) => x.what))
                    .toEqual(['restart alert position differs from the whole-ledger position']);
            });
        });

        test('a snapshot position that is not a finite number is flagged (fail closed)', () => {
            const {r} = afterFill(undefined, (b, prior) => {
                prior.positionUsd = undefined;
            });
            expect(r.pass).toBe(false);
            expect(r.exceptions.map((x) => x.what)).toEqual(['rebuilt position differs from the last snapshot']);
        });

        test('a restart before any non-restart snapshot: OF3 position against 0, alert against the ledger', () => {
            const run = (alertPosition) => {
                const b = inMemory({days: 20, rate: always});
                const first = Math.min(...b.records.snapshot.map((s) => s.seq),
                    ...b.records.paperFill.map((f) => f.seq));
                b.records.alert.push({seq: first - 0.5, kind: 'alert', atMs: 1, code: 'restart', pointMs: null,
                    positionUsd: alertPosition, values: []});
                b.records.snapshot.push(Object.assign({}, b.records.snapshot[0], {seq: first - 0.4,
                    reason: 'restart', positionUsd: 0}));
                return e4(b);
            };
            expect(run(0)).toMatchObject({pass: true, exceptions: [], restarts: 1});
            expect(run(50).exceptions.map((x) => x.what))
                .toEqual(['restart alert position differs from the whole-ledger position']);
        });

        test('a flat ledger (expected 0): a coercible bad value is flagged, exactly 10 off passes', () => {
            const flat = (alertPosition, snapshotPosition) => {
                const b = inMemory({days: 20, rate: always});
                const first = b.records.snapshot.find((s) => s.reason === 'daily');
                expect(b.records.paperFill.every((f) => f.seq > first.seq)).toBe(true);
                if (snapshotPosition !== undefined) {
                    first.positionUsd = snapshotPosition;
                }
                b.records.alert.push({seq: first.seq + 0.1, kind: 'alert', atMs: 1, code: 'restart',
                    pointMs: first.pointMs, positionUsd: alertPosition, values: []});
                b.records.snapshot.push(Object.assign({}, first, {seq: first.seq + 0.2, reason: 'restart'}));
                return e4(b);
            };
            expect(flat(0)).toMatchObject({pass: true, exceptions: []});
            [null, '0', '', undefined].forEach((bad) => {
                expect(flat(bad).exceptions.map((x) => x.what))
                    .toEqual(['restart alert position differs from the whole-ledger position']);
            });
            [null, '0', ''].forEach((bad) => {
                expect(flat(0, bad).exceptions.map((x) => x.what))
                    .toEqual(['rebuilt position differs from the last snapshot']);
            });
            expect(flat(10).pass).toBe(true);
            expect(flat(10.01).pass).toBe(false);
            expect(flat(0, 10).pass).toBe(true);
            expect(flat(0, 10.01).pass).toBe(false);
        });

        test('two restarts with a later fill between them: each alert against its own ledger position', () => {
            const b = inMemory({days: 20, rate: always});
            const [f0, f1] = b.records.paperFill;
            const snaps = b.records.snapshot.filter((s) => s.reason === 'daily');
            const priorOf = (f) => snaps.filter((s) => s.seq < f.seq).pop();
            [f0, f1].forEach((f, i) => {
                b.records.alert.push({seq: f.seq + 0.5, kind: 'alert', atMs: 1, code: 'restart',
                    pointMs: priorOf(f).pointMs, positionUsd: f.positionAfter, values: []});
                b.records.snapshot.push(Object.assign({}, priorOf(f), {seq: f.seq + 0.6 + i / 100,
                    reason: 'restart', positionUsd: f.positionAfter}));
            });
            expect(e4(b)).toMatchObject({pass: true, exceptions: [], restarts: 2});
        });

        test('a restart alert whose seq is not an integer is an exception, never compared against 0', () => {
            [undefined, null, '7', NaN, 1.5].forEach((bad) => {
                const b = inMemory({days: 20, rate: always});
                const prior = b.records.snapshot.filter((s) => s.reason === 'daily')[8];
                // positionUsd 0 would pass the whole-ledger comparison if a bad seq were read as "before every fill"
                const alert = {kind: 'alert', atMs: 1, code: 'restart', pointMs: prior.pointMs, positionUsd: 0,
                    values: []};
                if (bad !== undefined) {
                    alert.seq = bad;
                }
                b.records.alert.push(alert);
                b.records.snapshot.push(Object.assign({}, prior, {seq: prior.seq + 0.6, reason: 'restart'}));
                // not renumbered: the bad seq is the point of the test
                const r = evaluate(b).criteria.E4;
                expect(r.pass).toBe(false);
                expect(r.exceptions.map((x) => x.what)).toEqual(['restart alert without an integer seq']);
            });
        });

        test('the tolerance is 10 USD: 9.99 off passes, 10.01 off fails, for both comparisons', () => {
            const {fill} = afterFill();
            expect(afterFill(fill.positionAfter + 9.99).r.pass).toBe(true);
            expect(afterFill(fill.positionAfter - 9.99).r.pass).toBe(true);
            expect(afterFill(fill.positionAfter + 10.01).r.pass).toBe(false);
            expect(afterFill(undefined, (b, prior) => {
                prior.positionUsd += 9.99;
            }).r.pass).toBe(true);
            expect(afterFill(undefined, (b, prior) => {
                prior.positionUsd += 10.01;
            }).r.pass).toBe(false);
        });
    });
});

describe('how an attempt ended', () => {
    const point0 = {point0Ms: P0};
    const snap = (extra) => Object.assign({seq: 1, pointMs: P0, reason: 'daily', positionUsd: 0, equityBtc: 1,
        markPrice: 30000, drawdownUsd: 0, drawdownBtc: 0}, extra);
    const records = (extra) => Object.assign({decision: [], paperFill: [], snapshot: [snap({})], alert: [],
        stopped: []}, extra);
    const decisions = (n) => Array.from({length: n}, (_, i) => ({pointMs: P0 + i * DAY, atMs: P0 + i * DAY + 1000}));

    test('a dead runner takes the first RL or OF condition at its last snapshot, else the kill-switch line', () => {
        const dead = (extra, line) => ev.resolveEnd(point0, records(extra), line);
        expect(dead({decision: decisions(1)}).cause).toBe('owner');
        // operator:RL3, operator:RL6 and other numbers are owner lines (section 3.4), as the runner treats them
        for (const line of ['operator:RL3', 'operator:RL6', 'operator:RL12', 'operator:RL0']) {
            expect(dead({decision: decisions(1)}, line).cause).toBe('owner');
            expect(dead({snapshot: [snap({drawdownBtc: 0.36})], decision: decisions(1)}, line).cause).toBe('RL5');
        }
        for (const line of ['operator:RL1', 'operator:RL2', 'operator:RL4', 'operator:RL5', 'operator:OF1',
            'operator:OF6']) {
            expect(dead({decision: decisions(1)}, line).cause).toBe(line);
        }
        expect(dead({decision: decisions(1)}, 'operator:OF9').cause).toBe('owner');
        expect(dead({decision: decisions(1)}, 'free text').cause).toBe('owner');
        expect(dead({snapshot: [snap({drawdownBtc: 0.36})], decision: decisions(1)}, 'owner').cause).toBe('RL5');
        expect(dead({snapshot: [snap({drawdownBtc: 0.36})], decision: decisions(1)}, 'operator:OF3').cause)
            .toBe('operator:OF3');
        expect(dead({snapshot: [snap({pointMs: P0 + 2 * DAY})], decision: []}, 'operator:RL2').cause)
            .toBe('operator:RL2');
        expect(dead({snapshot: [snap({drawdownUsd: 0.35})], decision: decisions(1)}).cause).toBe('owner');
        expect(dead({snapshot: [snap({positionUsd: 100})], decision: decisions(1)}).cause).toBe('RL2');
        // RL1 is two daily points in a row: two snapshots of one point are one point (#396)
        const over = (s, day = s - 1) => snap({seq: s, pointMs: P0 + day * DAY, positionUsd: -34000, equityBtc: 1,
            markPrice: 30000});
        expect(dead({snapshot: [over(1), over(2)], decision: decisions(1)}).cause).toBe('RL1');
        expect(dead({snapshot: [over(1)], decision: decisions(1)}).cause).toBe('owner');
        expect(dead({snapshot: [over(1, 0), over(2, 0)], decision: decisions(1)}).cause).toBe('owner');
        const twice = [{cause: 'rebalance', pointMs: P0, positionAfter: -100}, {cause: 'rebalance', pointMs: P0,
            positionAfter: -200}];
        expect(dead({paperFill: twice, decision: decisions(1)}).cause).toBe('RL4');
        expect(dead({snapshot: [snap({pointMs: P0 + 2 * DAY})], decision: []}).cause).toBe('OF1');
        expect(dead({decision: decisions(1)}).endMs).toBe(P0 + DAY);
    });

    test('a stopped record names the end: a closing fill, the record\'s time, or the last snapshot', () => {
        const fill = {seq: 5, cause: 'stop', barMs: P0 + 3 * DAY + 123 * MIN, positionAfter: 0};
        const closed = ev.resolveEnd(point0, records({paperFill: [fill], stopped: [{cause: 'RL2', closeFillSeq: 5,
            positionUsd: 0, atMs: 1}]}), null);
        expect(closed).toMatchObject({cause: 'RL2', endMs: fill.barMs, closing: null});
        expect(() => ev.resolveEnd(point0, records({stopped: [{cause: 'RL2', closeFillSeq: 9, positionUsd: 0,
            atMs: 1}]}), null)).toThrow(/closing fill that is not in the ledger/);
        const open = ev.resolveEnd(point0, records({stopped: [{cause: 'OF5', closeFillSeq: null, positionUsd: -500,
            atMs: P0 + 61000}]}), null);
        expect(open).toMatchObject({endMs: P0 + 2 * MIN, closing: {side: 'buy', amount: 500}});
        const longPosition = ev.resolveEnd(point0, records({stopped: [{cause: 'RL2', closeFillSeq: null,
            positionUsd: 500, atMs: P0}]}), null);
        expect(longPosition.closing).toEqual({side: 'sell', amount: 500});
        const flat = ev.resolveEnd(point0, records({snapshot: [snap({}), snap({reason: 'end', pointMs: P0 + DAY})],
            stopped: [{cause: 'end', closeFillSeq: null, positionUsd: 0, atMs: 1}]}), null, {minDays: 1, capDays: 1});
        expect(flat).toMatchObject({endMs: P0 + DAY, closing: null});
        expect(ev.resolveEnd(point0, records({snapshot: [], stopped: [{cause: 'OF4', closeFillSeq: null,
            positionUsd: 0, atMs: 1}]}), null).endMs).toBe(P0);
    });

    test('a computation that cannot be done is an EvaluationError, and a missing bar says so', () => {
        const a = inMemory({days: 6});
        a.data = {bars: a.data.bars.filter((b) => b.time_ms < P0 + 5 * DAY), fundingRows: a.data.fundingRows};
        expect(() => evaluate(a)).toThrow(ev.EvaluationError);
        expect(() => evaluate(a)).toThrow(/accounts could not be rebuilt/);
    });
});

describe('the report and the series', () => {
    test('the report holds the sentence, the criteria and the series, with A marked removed', () => {
        const r = evaluate(inMemory({days: 16}));
        const md = ev.renderReport(r);
        expect(md).toContain(r.verdict.sentence);
        expect(md).toMatch(/\| A \| removed \(paper mode\) \|/);
        expect(md).toMatch(/\| F4 \| holds \| net /);
        expect(r.series.hedged.B.points).toHaveLength(16);
        expect(r.series.hedged.B.shortDays).toBeGreaterThan(0);
        expect(r.series.B.points[0]).toMatchObject({equityBtc: 1, positionUsd: 0});
        expect(r.series.B.daysShort + r.series.B.daysFlat).toBe(17);
        expect(r.fillLag.maxMs).toBe(30000);
        const incomplete = ev.renderReport(ev.incompleteResult(null, 'x'));
        expect(incomplete).toMatch(/^# Carry paper forward test: Incomplete/);
        expect(incomplete).not.toMatch(/\| F1 \|/);
    });

    test('the income counts funding, fees and slippage in USD', () => {
        const income = evaluate(inMemory()).criteria.F4.income;
        expect(income.fundingUsd).toBeGreaterThan(0);
        expect(income.feesUsd).toBeGreaterThan(0);
        expect(income.slippageUsd).toBeGreaterThan(0);
        expect(income.netUsd).toBeCloseTo(income.fundingUsd - income.feesUsd - income.slippageUsd, 9);
    });

    test('the drawdown and state-change helpers', () => {
        expect(ev.maxDrawdownPct([1, 2, 1.5, 3, 1.5])).toBe(50);
        expect(ev.maxDrawdownPct([1, 1.1])).toBe(0);
        expect(ev.stateChanges([{positionAfter: -10}, {positionAfter: -20}, {positionAfter: 0}])).toBe(2);
    });

    test('the stop sentence names the quantity that tripped each limit', () => {
        const base = {decision: [], paperFill: [], alert: [], stopped: []};
        const snap = (extra) => ({positionUsd: 0, equityBtc: 2, markPrice: 30000, drawdownUsd: 0, drawdownBtc: 0,
            ...extra});
        expect(ev.limitValue('RL1', {...base, snapshot: [snap({positionUsd: -66000})]}))
            .toBe('1.10 times equity short');
        expect(ev.limitValue('operator:RL2', {...base, snapshot: [snap({positionUsd: 250})]})).toBe('250.00 USD long');
        expect(ev.limitValue('RL5', {...base, snapshot: [snap({drawdownUsd: 0.36})]}))
            .toBe('36.00% drawdown in USD');
        expect(ev.limitValue('RL5', {...base, snapshot: [snap({drawdownUsd: 0.1, drawdownBtc: 0.4})]}))
            .toBe('40.00% drawdown in BTC');
        const two = [{cause: 'rebalance', pointMs: 1}, {cause: 'rebalance', pointMs: 1}, {cause: 'end', pointMs: 1}];
        expect(ev.limitValue('RL4', {...base, snapshot: [], paperFill: two})).toBe('2 paper fills in one day');
        expect(ev.limitValue('RL4', {...base, snapshot: []})).toBe('0 paper fills in one day');
        expect(ev.limitValue('RL5', {...base, snapshot: []})).toBe('no snapshot');
    });

    test('a kill-switch line that names an operational cause stays Incomplete although RL5 holds', async () => {
        const dead = attempt({days: 12, rate: always, simOptions: {stop: {cause: null, afterDays: 9}}});
        const file = path.join(tmp(), 'kill');
        fs.writeFileSync(file, 'operator:OF3\n');
        const done = await runCommand(dead, {killSwitch: file});
        expect(done.result.attempt.cause).toBe('operator:OF3');
        expect(done.result.verdict.result).toBe('Incomplete');
    });

    test('sentences for the other rows name their values', () => {
        const facts = {days: 10, point0Ms: P0, endMs: P0 + 10 * DAY, entries: 1, limitValue: '41.50% drawdown in USD',
            b: {returnUsdPct: 1, returnBtcPct: 2, maxDrawdownUsdPct: 3, maxDrawdownBtcPct: 4},
            c: {returnUsdPct: 1, returnBtcPct: 2, maxDrawdownUsdPct: 3, maxDrawdownBtcPct: 4}};
        expect(ev.verdictOf({cause: 'operator:RL4', crit: null, facts}).sentence)
            .toMatch(/\(RL4, 41.50% drawdown in USD, 2026-12-19T08:00:00.000Z\)/);
        expect(ev.verdictOf({cause: 'incomplete', crit: null, facts: {reason: 'why'}}).result).toBe('Incomplete');
    });
});

describe('the whole command on real data files', () => {
    test('C from the backtest, B from the ledger, and the same verdict as the stand-in runner', async () => {
        const a = attempt({days: 20});
        const dir = tmp();
        const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'backtests/go-no-go/g2-carry.run.json'), 'utf8'));
        const csv = ['time_ms,open,high,low,close,volume'].concat(a.data.bars.map((b) => [b.time_ms, b.open,
            Math.max(b.open, b.close) + 1, Math.min(b.open, b.close) - 1, b.close, 1].join(','))).join('\n') + '\n';
        fs.writeFileSync(path.join(dir, '2026-12.csv'), csv);
        fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({version: 1, instrument: 'BTC-PERPETUAL',
            resolution: '1', files: {'2026-12.csv': {rows: a.data.bars.length, expected: a.data.bars.length, gaps: 0,
                sha256: crypto.createHash('sha256').update(csv).digest('hex'), from_ms: a.data.bars[0].time_ms,
                to_ms: a.data.bars[a.data.bars.length - 1].time_ms}}, first_bar_ms: a.data.bars[0].time_ms}));
        fs.writeFileSync(path.join(dir, 'funding.csv'), ['time_ms,interest_8h,interest_1h,index_price,' +
            'prev_index_price'].concat(a.data.fundingRows.map((r) => [r.time_ms, 8 * r.interest_1h, r.interest_1h,
            30000, 30000].join(','))).join('\n') + '\n');
        const config = Object.assign(raw, {data: {manifest: path.join(dir, 'manifest.json')},
            fundingHistory: path.join(dir, 'funding.csv')});
        const evalDir = guardDir();
        const mkdtemp = jest.spyOn(fs, 'mkdtempSync');
        const done = await runCli({ledger: a.dir, approvalId: APPROVAL, out: path.join(tmp(), 'out')},
            {now: () => new Date('2027-02-01T00:00:00Z'), evalDir, commitSha: 'c'.repeat(40), rawConfig: config,
                endRule: a.endRule});
        expect(done.result.verdict.result).toBe('Passes');
        expect(done.result.criteria.F1.differences).toEqual([]);
        expect(done.result.series.B.returnBtcPct).toBeCloseTo(done.result.series.C.returnBtcPct, 9);
        expect(guardLines(evalDir)).toHaveLength(1);
        expect(guardLines(evalDir)[0]).toMatchObject({purpose: 'forward', approvalId: APPROVAL, outcome: 'allowed'});
        // No scratch holdout config: the loaders' research reads were let through by the grant, inside the range
        expect(mkdtemp.mock.calls.map(([prefix]) => path.basename(String(prefix)))).not.toContain('carry-eval-');
        mkdtemp.mockRestore();
        const stub = await runCommand(a);
        expect(done.result.series.C.returnUsdPct).toBeCloseTo(stub.result.series.C.returnUsdPct, 9);
    }, 120000);
});

describe('the evaluation never places an order', () => {
    function graph(file, seen = new Set()) {
        if (seen.has(file)) {
            return seen;
        }
        seen.add(file);
        const text = fs.readFileSync(file, 'utf8');
        const REQUIRE = /require\(\s*['"]([^'"]+)['"]\s*\)/g;
        for (let m = REQUIRE.exec(text); m; m = REQUIRE.exec(text)) {
            const resolved = require.resolve(m[1], {paths: [path.dirname(file)]});
            if (path.isAbsolute(resolved) && !resolved.includes('node_modules')) {
                graph(resolved, seen);
            } else {
                seen.add(m[1]);
            }
        }
        return seen;
    }

    test('the transitive require graph holds no exchange client, no socket client and no live gate', () => {
        const seen = [...graph(path.join(ROOT, 'scripts/forward/carry-evaluate.js'))].map((f) =>
            f.replace(ROOT + path.sep, ''));
        expect(seen).toEqual(expect.arrayContaining(['scripts/backtest/run.js', 'src/forward/evaluate.js',
            'src/forward/paperaccount.js', 'src/forward/ledger.js', 'src/backtest/holdout.js',
            'scripts/forward/carry-reproduce.js', 'src/forward/reproduce.js']));
        for (const banned of ['src/deribit.js', 'src/app.js', 'src/engine/livegate.js',
            'deribit-v2-ws-gitchrisqueen', 'ws']) {
            expect(seen).not.toContain(banned);
        }
        expect(seen.filter((f) => /deribit\.js$|livegate|connector\.js$/.test(f))).toEqual(
            ['src/backtest/historicalconnector.js']);
    });

    test('neither file reads a key, a secret or a token from the environment', () => {
        for (const file of ['scripts/forward/carry-evaluate.js', 'src/forward/evaluate.js']) {
            const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
            expect(source).not.toMatch(/process\.env|private\/|API_KEY|SECRET|TOKEN|fetch\(|https?\.request/i);
        }
    });
});

// ---------------------------------------------------------------------------------------------------- #384

describe('the end point P of section 3.1 (ruling B)', () => {
    const fill = (day, side, amount, positionAfter, extra = {}) => Object.assign({cause: 'rebalance', side, amount,
        positionAfter, barMs: P0 + day * DAY}, extra);
    const entry = (day) => fill(day, 'sell', 500, -500);
    const exit = (day, extra) => fill(day, 'buy', 500, 0, extra);

    /** The runner's `isEnd` (scripts/forward/carry-paper-loop.js), with its own fillKind, scanned from point 0. */
    function runnerP(fills) {
        const isEnd = (T) => {
            if (T >= P0 + loop.CAP_DAYS * DAY) {
                return true;
            }
            if (T < P0 + loop.MIN_DAYS * DAY) {
                return false;
            }
            let entered = false;
            for (const f of fills) {
                if (f.cause !== 'rebalance' || f.barMs >= T) {
                    continue;
                }
                const k = loop.fillKind(f);
                if (k === 'entry') {
                    entered = true;
                } else if (k === 'exit' && entered) {
                    return true;
                }
            }
            return false;
        };
        let T = P0;
        while (!isEnd(T)) {
            T += DAY;
        }
        return T;
    }

    const cases = {
        'no fill': [],
        'an entry and no exit': [entry(3)],
        'a round trip well before day 56': [entry(3), exit(10)],
        'a round trip complete on day 55': [entry(3), exit(55)],
        'an exit on the bar of day 56 is not strictly before it': [entry(3), exit(56)],
        'an exit one minute before day 56': [entry(3), exit(56, {barMs: P0 + 56 * DAY - MIN})],
        'an exit on day 70': [entry(3), exit(70)],
        'an exit one minute after day 70': [entry(60), exit(70, {barMs: P0 + 70 * DAY + MIN})],
        'a round trip completing at the cap': [entry(3), exit(182)],
        'an exit after the cap': [entry(3), exit(190)],
        'a stop or end fill is no exit': [entry(3), exit(10, {cause: 'stop'}), exit(12, {cause: 'end'})],
        'two round trips: the first one counts': [entry(3), exit(60), entry(61), exit(70)],
    };

    test('the constants are the runner\'s, and the evaluator\'s P is the runner\'s on the same fills', () => {
        expect(ev.END_RULE).toEqual({minDays: loop.MIN_DAYS, capDays: loop.CAP_DAYS});
        expect([loop.MIN_DAYS, loop.CAP_DAYS]).toEqual([56, 182]);
        for (const [name, fills] of Object.entries(cases)) {
            expect([name, ev.endPointOf(P0, fills)]).toEqual([name, runnerP(fills)]);
        }
    });

    test('P is the first daily point at least 56 days after point 0 with a round trip complete strictly before it',
        () => {
            expect(ev.endPointOf(P0, [])).toBe(P0 + 182 * DAY);
            expect(ev.endPointOf(P0, [entry(3)])).toBe(P0 + 182 * DAY);
            expect(ev.endPointOf(P0, [entry(3), exit(10)])).toBe(P0 + 56 * DAY);
            expect(ev.endPointOf(P0, [entry(3), exit(56)])).toBe(P0 + 57 * DAY);
            expect(ev.endPointOf(P0, [entry(3), exit(56, {barMs: P0 + 56 * DAY - MIN})])).toBe(P0 + 56 * DAY);
            expect(ev.endPointOf(P0, [entry(3), exit(190)])).toBe(P0 + 182 * DAY);
            expect(ev.endPointOf(P0, [entry(3), exit(10)], {minDays: 20, capDays: 20})).toBe(P0 + 20 * DAY);
        });

    const point0 = {point0Ms: P0};
    const longRun = [Object.assign({seq: 2}, entry(3)), Object.assign({seq: 3}, exit(10))];
    const base = {decision: [], paperFill: longRun, snapshot: [], alert: [], stopped: []};

    test('an end stop closes at P whatever time the record carries, with or without a restart late after P', () => {
        const P = P0 + 56 * DAY;
        const stop = (extra) => Object.assign({cause: 'end', closeFillSeq: null, positionUsd: -500, atMs: P + 45 * MIN},
            extra);
        for (const atMs of [P + 2 * MIN, P + 29 * MIN, P + 45 * MIN, P + 3 * DAY]) {
            expect(ev.resolveEnd(point0, Object.assign({}, base, {stopped: [stop({atMs})]}), null))
                .toMatchObject({cause: 'end', endMs: P, closing: {side: 'buy', amount: 500}});
        }
        const flat = ev.resolveEnd(point0, Object.assign({}, base, {stopped: [stop({positionUsd: 0})]}), null);
        expect(flat).toMatchObject({endMs: P, closing: null, how: 'flat when stopped'});
        const withFill = Object.assign({}, base, {paperFill: longRun.concat([{seq: 4, cause: 'end', barMs: P,
            positionAfter: 0}]), stopped: [stop({closeFillSeq: 4})]});
        expect(ev.resolveEnd(point0, withFill, null)).toMatchObject({endMs: P, closing: null,
            how: 'closing fill in the ledger'});
        expect(() => ev.resolveEnd(point0, Object.assign({}, base, {stopped: [stop({closeFillSeq: 9})]}), null))
            .toThrow(/closing fill that is not in the ledger/);
    });

    test('an end stop with no round trip closes at point 0 plus 182 days', () => {
        const r = ev.resolveEnd(point0, Object.assign({}, base, {paperFill: [Object.assign({seq: 2}, entry(3))],
            stopped: [{cause: 'end', closeFillSeq: null, positionUsd: -500, atMs: P0 + 183 * DAY}]}), null);
        expect(r.endMs).toBe(P0 + 182 * DAY);
    });

    test('through the evaluation: B and C close at P although the record is a restart late', () => {
        const a = inMemory({days: 20, rate: always, simOptions: {stop: {cause: 'end', afterDays: 20}}});
        expect(a.records.stopped[0].atMs).toBe(P0 + 19 * DAY + 10 * MIN);
        const r = evaluate(a);
        expect(r.attempt).toMatchObject({cause: 'end', end: new Date(P0 + 20 * DAY).toISOString(),
            endedBy: 'closed by the evaluation at the end point'});
        expect(r.fills.pop()).toMatchObject({cause: 'stop', side: 'buy', barMs: P0 + 20 * DAY});
        expect(r.series.C.points.pop().pointMs).toBe(P0 + 20 * DAY);
    });
});

describe('the stop bar of the trip (J3)', () => {
    const point0 = {point0Ms: P0};
    const alert = (code, atMs) => ({seq: 1, code, atMs, pointMs: null, positionUsd: -500, values: []});
    const rec = (alerts, cause, atMs) => ({decision: [], paperFill: [], snapshot: [], alert: alerts,
        stopped: [{cause, closeFillSeq: null, positionUsd: -500, atMs}]});
    const trip = P0 + 3 * DAY + 5 * MIN + 1;

    test('a stop whose bar read failed closes at the trip alert\'s bar, not at the record 30 minutes later', () => {
        const r = ev.resolveEnd(point0, rec([alert('RL2', trip), alert('read-failed', trip + 29 * MIN)], 'RL2',
            trip + 30 * MIN), null);
        expect(r).toMatchObject({endMs: P0 + 3 * DAY + 6 * MIN, closing: {side: 'buy', amount: 500}});
        expect(ev.stopBarStart(P0 + 5 * MIN)).toBe(P0 + 5 * MIN);
        expect(ev.stopBarStart(P0 + 5 * MIN + 1)).toBe(P0 + 6 * MIN);
    });

    test('a kill-switch stop names its code in the alert; an alert of another code is not the trip', () => {
        const alerts = [alert('OF3', trip - DAY), alert('RL5', trip), alert('read-failed', trip + 20 * MIN)];
        expect(ev.resolveEnd(point0, rec(alerts, 'operator:RL5', trip + 30 * MIN), null).endMs)
            .toBe(P0 + 3 * DAY + 6 * MIN);
        expect(ev.tripMsOf(rec(alerts, 'operator:RL5', trip + 30 * MIN))).toBe(trip);
        expect(ev.tripMsOf(rec(alerts, 'RL1', 1))).toBeNull();
    });

    test('an owner stop has no trip alert: the record\'s own time, rounded up, stands', () => {
        const r = ev.resolveEnd(point0, rec([alert('read-failed', trip + 20 * MIN)], 'owner', trip + 30 * MIN + 1),
            null);
        expect(r.endMs).toBe(P0 + 3 * DAY + 36 * MIN);
        expect(ev.tripMsOf({stopped: [], alert: []})).toBeNull();
    });
});

describe('a restart snapshot is not the last snapshot (J6)', () => {
    const point0 = {point0Ms: P0};
    const snap = (extra) => Object.assign({seq: 1, pointMs: P0 + 4 * DAY, reason: 'daily', positionUsd: 0,
        equityBtc: 1, markPrice: 30000, drawdownUsd: 0, drawdownBtc: 0}, extra);
    const restart = snap({seq: 2, reason: 'restart', pointMs: null});
    const rec = (extra) => Object.assign({decision: Array.from({length: 5}, (_, i) => ({pointMs: P0 + i * DAY,
        atMs: P0 + i * DAY + 1000})), paperFill: [], snapshot: [snap({}), restart], alert: [], stopped: []}, extra);

    test('a dead runner closes at the 08:00 point after the last daily snapshot', () => {
        expect(ev.resolveEnd(point0, rec(), null).endMs).toBe(P0 + 5 * DAY);
        expect(ev.resolveEnd(point0, rec({snapshot: [restart]}), null).endMs).toBe(P0 + DAY);
    });

    test('a flat stop takes E from the last daily or end snapshot, never from a restart one', () => {
        const stopped = [{cause: 'OF4', closeFillSeq: null, positionUsd: 0, atMs: P0 + 5 * DAY}];
        expect(ev.resolveEnd(point0, rec({stopped}), null).endMs).toBe(P0 + 4 * DAY);
        expect(ev.resolveEnd(point0, rec({stopped, snapshot: [restart]}), null).endMs).toBe(P0);
    });

    test('through the evaluation: a ledger that ends on a restart snapshot gets a real date and a verdict', () => {
        const a = inMemory({days: 12, rate: always, simOptions: {stop: {cause: null, afterDays: 9}}});
        const last = a.records.snapshot[a.records.snapshot.length - 1];
        a.records.snapshot.push(Object.assign({}, last, {seq: last.seq + 1, reason: 'restart', pointMs: null}));
        const r = evaluate(a);
        expect(r.attempt.end).toBe(new Date(P0 + 9 * DAY).toISOString());
        expect(r.verdict.result).toBe('Incomplete');
        expect(r.verdict.sentence).not.toMatch(/could not/);
        expect(r.fills.pop()).toMatchObject({cause: 'stop', barMs: P0 + 9 * DAY});
    });
});

describe('F4 values each bar\'s funding at that bar\'s own open (J10)', () => {
    // A price that moves a lot inside every hour, so that the hour's mean open and each bar's own open differ
    const jagged = (t) => 30000 + 1500 * Math.sin(t / MIN * 0.9) + 20 * Math.sin(t / (3 * DAY));
    const HR = 3600000;

    /**
     * Funding in USD without any price: a bar's funding in BTC is -sign x rate x |size| / open / 480 and its USD value
     * at its own open is -sign x rate x |size| / 480. An hour with no row of its own takes the last earlier rate.
     */
    function closedForm(data, endMs, result) {
        const fills = result.fills.map((f) => ({from: f.barMs + MIN, size: f.side === 'sell' ? -f.amount : f.amount}));
        const bars = new Set(data.bars.map((b) => b.time_ms));
        const rows = new Map(data.fundingRows.map((r) => [r.time_ms, r.interest_1h]));
        let carried = 0;
        let total = 0;
        for (let h = P0; h + HR <= endMs; h += HR) {
            carried = rows.has(h) ? rows.get(h) : carried;
            const rate8h = 8 * (rows.has(h + HR) ? rows.get(h + HR) : carried);
            for (let t = h; t < h + HR; t += MIN) {
                const size = bars.has(t) ? fills.filter((f) => f.from <= t).reduce((x, f) => x + f.size, 0) : 0;
                total += -Math.sign(size) * rate8h * Math.abs(size) / 480;
            }
        }
        return total;
    }

    test('the funding USD is the sum over bars, whatever the opens inside the hour', () => {
        const a = inMemory({days: 20, rate: always, price: jagged});
        const r = evaluate(a);
        const {income} = r.criteria.F4;
        expect(income.fundingUsd).toBeGreaterThan(0);
        expect(income.fundingUsd).toBeCloseTo(closedForm(a.data, a.endMs, r), 6);
        // The old value, each hour's BTC funding at the hour's mean open, is measurably different on this price
        const built = pa.rebuild({point0: {point0Ms: P0, startingEquityBtc: 1}, paperFills: r.fills.map((f) => ({
            side: f.side, amount: f.amount, barMs: f.barMs, cause: f.cause})), fundingRows: a.data.fundingRows,
        bars: a.data.bars, endMs: a.endMs});
        let acc = Object.assign(pa.newAccount(1), {fundingThroughMs: P0, segments: built.account.segments});
        let old = 0;
        for (let h = P0; h + HR <= a.endMs; h += HR) {
            const slice = a.data.bars.filter((b) => b.time_ms >= h && b.time_ms < h + HR);
            const before = acc.fundingBtcCum;
            acc = pa.advance(acc, {fundingRows: a.data.fundingRows, bars: slice, toMs: h + HR});
            old += (acc.fundingBtcCum - before) * slice.reduce((x, b) => x + b.open, 0) / slice.length;
        }
        expect(Math.abs(old - income.fundingUsd)).toBeGreaterThan(1e-4);
    });

    test('hours with no funding row of their own are charged at the carried rate, bar by bar', () => {
        const holes = inMemory({days: 20, rate: always, price: jagged});
        holes.data.fundingRows = holes.data.fundingRows.filter((r) => (r.time_ms / HR) % 7 !== 0);
        const r = evaluate(holes);
        expect(r.criteria.F4.income.fundingUsd).toBeCloseTo(closedForm(holes.data, holes.endMs, r), 6);
    });
});

describe('a stop in E2 and E3 (J11, J13)', () => {
    const TRIP = P0 + 9 * DAY + 5 * MIN + 1;
    const STOP_BAR = P0 + 9 * DAY + 6 * MIN;

    /** A runner's stop with a trip alert, the closing fill and the stop snapshot, as the runner writes them. */
    function stopped({tripAlert = true, barMs = STOP_BAR, tamper} = {}) {
        const a = inMemory({days: 20, rate: always, simOptions: {stop: {cause: 'RL5', afterDays: 10}}});
        const {records, data} = a;
        let seq = Math.max(...records.snapshot.concat(records.paperFill, records.stopped).map((r) => r.seq));
        const position = records.paperFill[records.paperFill.length - 1].positionAfter;
        const fills = records.paperFill.map((f) => ({side: f.side, amount: f.amount, barMs: f.barMs,
            cause: f.cause})).concat([{side: 'buy', amount: -position, barMs, cause: 'stop'}]);
        const built = pa.rebuild({point0: POINT0, paperFills: fills, fundingRows: data.fundingRows, bars: data.bars,
            endMs: barMs});
        const bar = data.bars.find((b) => b.time_ms === barMs);
        const f = built.fills[built.fills.length - 1];
        const lastDaily = records.snapshot.filter((s) => s.reason === 'daily').pop();
        const s = pa.snapshotOf(built.account, {markPrice: bar.close, markBarMs: barMs,
            peaks: {peakEquityUsd: lastDaily.peakEquityUsd, peakEquityBtc: lastDaily.peakEquityBtc}});
        const fillLine = {seq: ++seq, kind: 'paperFill', atMs: barMs + 70000, cause: 'stop', pointMs: null,
            decisionSeq: null, barMs, laterBar: false, side: 'buy', amount: -position, open: f.open,
            fillPrice: f.fillPrice, slippageTicks: 2, tickSize: 0.5, feeRate: 0.00035, feeBtc: f.feeBtc,
            realizedBtc: f.realizedBtc, positionAfter: 0, averagePriceAfter: null, retries: 0};
        const snapLine = Object.assign({seq: ++seq, kind: 'snapshot', atMs: barMs + 71000, reason: 'stop',
            pointMs: barMs}, s);
        records.paperFill.push(fillLine);
        records.snapshot.push(snapLine);
        if (tripAlert) {
            records.alert.push({seq: ++seq, kind: 'alert', atMs: TRIP, code: 'RL5', pointMs: P0 + 9 * DAY,
                positionUsd: position, values: []});
        }
        Object.assign(records.stopped[0], {atMs: barMs + 72000, positionUsd: 0, closeFillSeq: fillLine.seq,
            lastSnapshotSeq: snapLine.seq});
        if (tamper) {
            tamper({fillLine, snapLine, records});
        }
        return a;
    }

    test('a stop at the trip\'s bar, with its snapshot, passes E2 and E3', () => {
        const r = evaluate(stopped());
        expect(r.criteria.E2).toMatchObject({pass: true, exceptions: []});
        expect(r.criteria.E3).toMatchObject({pass: true, exceptions: []});
        expect(r.criteria.E3.points.pop()).toMatchObject({pointMs: STOP_BAR});
        expect(r.verdict.result).toBe('Stopped by a risk limit');
    });

    test('E3 compares a stop snapshot with the rebuild: equity, the mark bar and the point', () => {
        const scale = (key, x) => ({snapLine}) => {
            snapLine[key] *= x;
        };
        const bad = [{pointMs: STOP_BAR, what: 'snapshot equity'}];
        expect(evaluate(stopped({tamper: scale('equityBtc', 1.0002)})).criteria.E3.exceptions).toEqual(bad);
        expect(evaluate(stopped({tamper: scale('equityUsd', 1.001)})).criteria.E3.exceptions).toEqual(bad);
        const markBar = ({snapLine}) => {
            snapLine.markBarMs = P0 - 100 * DAY;
        };
        expect(evaluate(stopped({tamper: markBar})).criteria.E3.exceptions).toEqual(bad);
        const point = ({snapLine}) => {
            snapLine.pointMs += MIN;
        };
        expect(evaluate(stopped({tamper: point})).criteria.E3.pass).toBe(false);
    });

    test('a restart snapshot stays out of E3, as it has no point', () => {
        const a = stopped({tamper: ({records}) => {
            const last = records.snapshot[records.snapshot.length - 1];
            records.snapshot.push(Object.assign({}, last, {seq: last.seq + 1, reason: 'restart', pointMs: null,
                equityBtc: 5, equityUsd: 5}));
        }});
        expect(evaluate(a).criteria.E3.pass).toBe(true);
    });

    test('E2: a stop fill must be at the first bar at or after the trip time rounded up', () => {
        const late = evaluate(stopped({barMs: STOP_BAR + MIN}));
        expect(late.criteria.E2.exceptions).toEqual([{seq: expect.any(Number), cause: 'stop'}]);
        expect(evaluate(stopped({barMs: STOP_BAR - MIN})).criteria.E2.exceptions).toHaveLength(1);
    });

    test('E2: an owner stop has no trip time; a coded stop whose trip alert is missing is an exception', () => {
        const owner = (barMs) => stopped({tripAlert: false, barMs, tamper: ({records}) => {
            records.stopped[0].cause = 'owner';
        }});
        expect(evaluate(owner(STOP_BAR + MIN)).criteria.E2.pass).toBe(true);
        // A fill on a bar that does not exist cannot be rebuilt: the evaluation cannot compute
        const gone = owner(STOP_BAR + MIN);
        gone.data.bars = gone.data.bars.filter((b) => b.time_ms !== STOP_BAR + MIN);
        expect(() => evaluate(gone)).toThrow(ev.EvaluationError);
        const noAlert = evaluate(stopped({tripAlert: false}));
        expect(noAlert.criteria.E2.exceptions).toEqual([{seq: expect.any(Number), cause: 'stop'}]);
        const kill = evaluate(stopped({tripAlert: false, tamper: ({records}) => {
            records.stopped[0].cause = 'operator:RL5';
        }}));
        expect(kill.criteria.E2.pass).toBe(false);
    });

    test('E2: a stop fill at a later bar passes only when no bar starts at the stop bar', () => {
        const a = stopped({barMs: STOP_BAR + MIN});
        a.data.bars = a.data.bars.filter((b) => b.time_ms !== STOP_BAR);
        expect(evaluate(a).criteria.E2.exceptions).toEqual([]);
    });

    test('E2: an end fill must be at the bar starting at P, and the end snapshot at P', () => {
        const a = inMemory({days: 20, rate: always});
        const endFill = a.records.paperFill.find((f) => f.cause === 'end');
        expect(evaluate(a).criteria.E2).toMatchObject({pass: true});
        endFill.barMs -= MIN;
        expect(evaluate(a).criteria.E2.exceptions).toEqual([{seq: endFill.seq, cause: 'end'}]);
        endFill.barMs += MIN;
        a.records.snapshot.find((s) => s.reason === 'end').pointMs -= DAY;
        expect(evaluate(a).criteria.E2.exceptions).toEqual([{seq: endFill.seq, cause: 'end'}]);
    });

    test('E2: P comes from the fills and the frozen days, not from where the ledger ends', () => {
        const a = inMemory({days: 20, rate: always});
        // By the frozen rule P is the 182-day cap, far past this ledger's 20 days of data
        expect(() => ev.evaluate({point0: POINT0, records: a.records, data: a.data, c: a.c}))
            .toThrow(ev.EvaluationError);
    });
});

describe('two daily snapshots for one point: a restart between a daily snapshot and its decision (#396)', () => {
    /**
     * The ledger the runner writes when it restarts between point T's daily snapshot and its decision: the daily
     * snapshot, the `restart` alert, the `restart` snapshot, a second daily snapshot of T, then the decision. The
     * second snapshot is the first one's copy with the changes `tamper` makes.
     */
    function withRestartAt(a, pointMs, tamper = {}) {
        const first = a.records.snapshot.find((x) => x.reason === 'daily' && x.pointMs === pointMs);
        const position = a.records.paperFill.filter((f) => f.seq < first.seq).pop();
        const alert = {seq: first.seq + 0.1, kind: 'alert', atMs: first.atMs + 60000, code: 'restart', pointMs: null,
            positionUsd: position ? position.positionAfter : 0, values: []};
        const restart = Object.assign({}, first, {seq: first.seq + 0.2, reason: 'restart', pointMs: null});
        const second = Object.assign({}, first, {seq: first.seq + 0.3}, tamper);
        const at = a.records.snapshot.indexOf(first) + 1;
        const snapshot = a.records.snapshot.slice(0, at).concat([restart, second], a.records.snapshot.slice(at));
        const alerts = a.records.alert.concat([alert]).sort((x, y) => x.seq - y.seq);
        return renumbered(Object.assign({}, a, {records: Object.assign({}, a.records, {snapshot, alert: alerts})}));
    }
    // Everything the restart is not: the verdict, the criteria but E4, the series and the fills
    const sameButE4 = (r) => Object.assign({}, r, {criteria: Object.assign({}, r.criteria, {E4: null})});
    const dailyOf = (a, n) => a.records.snapshot.filter((x) => x.reason === 'daily')[n].pointMs;

    describe.each([['point 0, flat', () => P0], ['a later point, short', (a) => dailyOf(a, 6)],
        ['the last daily point', (a) => dailyOf(a, 17)]])('a restart at %s', (name, pointOf) => {
        const control = inMemory({days: 20});
        const pointMs = pointOf(control);
        const restarted = withRestartAt(control, pointMs);
        const firstOf = (a) => a.records.snapshot.find((x) => x.pointMs === pointMs);

        test('the ledger holds the shape the runner writes', () => {
            const kinds = restarted.records.snapshot.filter((x) => x.pointMs === pointMs || x.reason === 'restart');
            expect(kinds.map((x) => x.reason)).toEqual(['daily', 'restart', 'daily']);
            expect(kinds[0].positionUsd).toBe(kinds[2].positionUsd);
            if (name.endsWith('short')) {
                expect(kinds[0].positionUsd).toBeLessThan(0);
            }
        });

        test('the verdict and every criterion are those of the same attempt without the restart', () => {
            const want = evaluate(control);
            const got = evaluate(restarted);
            expect(want.verdict.result).toBe('Passes');
            expect(got.verdict).toEqual(want.verdict);
            expect(sameButE4(got)).toEqual(sameButE4(want));
            expect(got.criteria.E3.points).toHaveLength(want.criteria.E3.points.length);
            expect(got.criteria.E3.exceptions).toEqual([]);
            expect(got.criteria.E4).toMatchObject({pass: true, exceptions: [], restarts: 1});
            Object.values(got.criteria).forEach((c) => expect(c.pass).toBe(true));
        });

        test('a second snapshot that agrees within rounding passes, one that does not is an E3 exception', () => {
            const {equityBtc, positionUsd} = firstOf(control);
            const run = (tamper) => evaluate(withRestartAt(control, pointMs, tamper)).criteria.E3;
            expect(run({equityBtc: equityBtc * (1 + 5e-5)}).pass).toBe(true);
            const bad = run({equityBtc: equityBtc * (1 + 3e-4)});
            expect(bad.pass).toBe(false);
            expect(bad.exceptions).toContainEqual({pointMs, what: 'two snapshots of one point disagree'});
            const moved = run({positionUsd: positionUsd - 1});
            expect(moved.pass).toBe(false);
            expect(moved.exceptions).toContainEqual({pointMs, what: 'two snapshots of one point disagree'});
        });
    });

    test('a pair that agrees with each other but not with the rebuild is an E3 exception', () => {
        const control = inMemory({days: 20});
        const pointMs = P0 + 3 * DAY;
        const first = control.records.snapshot.find((x) => x.reason === 'daily' && x.pointMs === pointMs);
        const off = {equityBtc: first.equityBtc * 1.01, equityUsd: first.equityUsd * 1.01};
        const a = withRestartAt(control, pointMs, off);
        Object.assign(a.records.snapshot.find((x) => x.pointMs === pointMs), off);
        const e3 = evaluate(a).criteria.E3;
        expect(e3.pass).toBe(false);
        expect(e3.exceptions.every((x) => x.what === 'snapshot equity')).toBe(true);
    });

    test('RL1 of a dead runner counts points, not snapshots: one over-hedged point and a restart is not RL1', () => {
        const point0 = {point0Ms: P0};
        const snap = (seq, day, reason = 'daily') => ({seq, pointMs: reason === 'restart' ? null : P0 + day * DAY,
            reason, positionUsd: -34000, equityBtc: 1, markPrice: 30000, drawdownUsd: 0, drawdownBtc: 0});
        const dead = (snapshot) => ev.resolveEnd(point0, {decision: [{pointMs: P0, atMs: P0 + 1000}], paperFill: [],
            snapshot, alert: [], stopped: []}, null).cause;
        expect(dead([snap(1, 0), snap(2, 0, 'restart'), snap(3, 0)])).toBe('owner');
        expect(dead([snap(1, 0), snap(2, 0, 'restart')])).toBe('owner');
        expect(dead([snap(1, 0), snap(2, 0, 'restart'), snap(3, 0), snap(4, 1)])).toBe('RL1');
        expect(dead([snap(1, 0), snap(2, 1), snap(3, 1, 'restart'), snap(4, 1)])).toBe('RL1');
    });
});
