/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const sim = require('./fixtures/forward/carry-sim');
const repro = require('../src/forward/reproduce');
const cli = require('../scripts/forward/carry-evaluate');
const reproducer = require('../scripts/forward/carry-reproduce');
const run = require('../scripts/backtest/run');
const {hashJson} = require('../src/backtest/runner');

const ROOT = path.resolve(__dirname, '..');
const {DAY} = sim;
const scratch = [];

afterAll(() => scratch.forEach((dir) => fs.rmSync(dir, {recursive: true, force: true})));

const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carry-repro-test-'));
    scratch.push(dir);
    return dir;
};

const committedRun = () => {
    const name = fs.readdirSync(reproducer.RUNS_DIR).find((n) => fs.existsSync(path.join(reproducer.RUNS_DIR, n,
        'fills.json')) && JSON.parse(fs.readFileSync(path.join(reproducer.RUNS_DIR, n, 'manifest.json'), 'utf8'))
        .config_sha256 === hashJson(run.normaliseConfig(JSON.parse(fs.readFileSync(reproducer.CONFIG_FILE, 'utf8')))));
    return path.join(reproducer.RUNS_DIR, name);
};
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('the comparison, on the committed G2 outputs', () => {
    const dir = committedRun();
    const fills = json(path.join(dir, 'fills.json'));
    const points = json(path.join(dir, 'judged-daily.json')).points;

    test('the committed files are 42 fills and a daily series, and each equals itself', () => {
        expect(fills).toHaveLength(42);
        expect(points.length).toBeGreaterThan(2000);
        const same = repro.compareRows(JSON.parse(JSON.stringify(fills)), fills);
        expect(same).toEqual({equal: true, actualRows: 42, expectedRows: 42, differing: 0, first: null});
        expect(repro.compareRows(points, points).equal).toBe(true);
        expect(repro.describe('fills', same)).toBe('fills: 42 rows, all equal to the committed file');
    });

    test('a planted mismatch in one field is found, with its row, field and count', () => {
        const planted = JSON.parse(JSON.stringify(fills));
        planted[17].price += 0.5;
        planted[30].fee *= 1.000000001;
        const result = repro.compareRows(planted, fills);
        expect(result).toMatchObject({equal: false, differing: 2, actualRows: 42, expectedRows: 42});
        expect(result.first).toEqual({index: 17, field: '.price', actual: planted[17], expected: fills[17]});
        const line = repro.describe('fills', result);
        expect(line).toMatch(/^fills: MISMATCH, 2 of 42 rows differ \(this run 42, committed 42\); first at row 17, /);
        expect(line).toContain('field .price');
    });

    test('a changed time in the series, a missing row, an extra row and a changed key are each a mismatch', () => {
        const moved = points.map((p, i) => (i === 100 ? {time: p.time, r: p.r + 1e-12} : p));
        expect(repro.compareRows(moved, points)).toMatchObject({differing: 1, first: {index: 100, field: '.r'}});
        const shorter = points.slice(0, -1);
        expect(repro.compareRows(shorter, points)).toMatchObject({differing: 1, actualRows: points.length - 1,
            first: {index: points.length - 1, field: '(row missing)', actual: undefined}});
        const longer = points.concat([{time: 'x', r: 0}]);
        expect(repro.compareRows(longer, points).first.field).toBe('(row missing)');
        const renamed = fills.map((f, i) => (i === 3 ? Object.assign({}, f, {extra: 1}) : f));
        expect(repro.compareRows(renamed, fills).first).toMatchObject({index: 3, field: '.extra'});
        const lacking = fills.map((f, i) => (i === 3 ? {...f, fee: undefined} : f)).map((f) => JSON.parse(
            JSON.stringify(f)));
        expect(repro.compareRows(lacking, fills).first).toMatchObject({index: 3, field: '.fee'});
        expect(repro.describe('x', repro.compareRows(shorter, points)))
            .toMatch(/committed 2010\); first at row 2009, /);
    });

    test('firstDifference names a nested path, and tells types, arrays and objects apart', () => {
        expect(repro.firstDifference({a: [1, {b: 2}]}, {a: [1, {b: 2}]})).toBeNull();
        expect(repro.firstDifference({a: [1, {b: 2}]}, {a: [1, {b: 3}]})).toBe('.a[1].b');
        expect(repro.firstDifference([1], {0: 1})).toBe('(value)');
        expect(repro.firstDifference({a: null}, {a: {}})).toBe('.a');
        expect(repro.firstDifference(1, '1')).toBe('(value)');
        expect(repro.firstDifference(NaN, NaN)).toBeNull();
    });

    test('a long row is cut in the printed line', () => {
        const long = {text: 'x'.repeat(1000)};
        const line = repro.describe('x', repro.compareRows([long], [{text: 'y'}]));
        expect(line.length).toBeLessThan(800);
        expect(line).toContain('...');
    });
});

describe('finding the committed run', () => {
    test('the real G2 carry config selects the one committed run by its hash', () => {
        const config = run.normaliseConfig(json(reproducer.CONFIG_FILE));
        const found = reproducer.findCommittedRun(reproducer.RUNS_DIR, hashJson(config));
        expect(fs.existsSync(path.join(found, 'fills.json'))).toBe(true);
        expect(fs.existsSync(path.join(found, 'judged-daily.json'))).toBe(true);
    });

    test('no match, and two matches, are errors', () => {
        const dir = tmp();
        expect(() => reproducer.findCommittedRun(dir, 'a'.repeat(64))).toThrow(/0 committed runs hold the config hash/);
        for (const name of ['one', 'two']) {
            fs.mkdirSync(path.join(dir, name));
            fs.writeFileSync(path.join(dir, name, 'manifest.json'), JSON.stringify({config_sha256: 'b'.repeat(64)}));
        }
        fs.mkdirSync(path.join(dir, 'no-manifest'));
        expect(() => reproducer.findCommittedRun(dir, 'b'.repeat(64))).toThrow(/2 committed runs hold the config hash/);
    });
});

describe('the whole check on synthetic research data', () => {
    const FROM = Date.UTC(2023, 3, 10, 8);
    const rate = (h) => {
        const d = (h - FROM) / DAY;
        return d > 1 && d < 8 ? 0.00002 : d >= 8 ? -0.00002 : 0;
    };

    /** A run config on synthetic files, and a runs folder whose "committed" outputs are written from a first run. */
    async function setup() {
        const dir = tmp();
        const data = sim.makeData({startMs: Date.UTC(2023, 3, 1), endMs: Date.UTC(2023, 3, 28, 8), price: sim.wave,
            rate});
        const files = sim.writeDataFiles(dir, data);
        const raw = Object.assign(json(reproducer.CONFIG_FILE), {data: {manifest: files.manifest},
            fundingHistory: files.funding, from: '2023-04-10T08:00:00Z', to: '2023-04-28T08:00:00Z'});
        const runsDir = path.join(dir, 'runs');
        const committed = path.join(runsDir, 'committed');
        fs.mkdirSync(committed, {recursive: true});
        const hash = hashJson(run.normaliseConfig(raw));
        const write = (name, value) => fs.writeFileSync(path.join(committed, name), JSON.stringify(value));
        write('manifest.json', {run_id: 'committed', config_sha256: hash, ledger_sha256: '0'.repeat(64),
            data: {manifest_sha256: '1'.repeat(64), funding: {sha256: '2'.repeat(64)}}});
        write('fills.json', []);
        write('judged-daily.json', {run_id: 'committed', ledger_sha256: '0'.repeat(64), points: []});
        return {raw, runsDir, committed, write};
    }

    // The reproducer makes its scratch folder under os.tmpdir() at call time. Jest gives tests a copy of process.env,
    // so setting TMPDIR here would not reach os.tmpdir(); point os.tmpdir() at a folder of our own instead. That makes
    // the "left nothing behind" count independent of other runs that share the machine's tmpdir.
    afterEach(() => jest.restoreAllMocks());
    const ownTmpdir = () => {
        const dir = tmp();
        jest.spyOn(os, 'tmpdir').mockReturnValue(dir);
        return dir;
    };

    test('a first run has nothing to match; its outputs are then reproduced, and a planted change is not', async () => {
        const s = await setup();
        const own = ownTmpdir();
        const first = await reproducer.reproduce({config: s.raw, runsDir: s.runsDir});
        expect(first.ok).toBe(false);
        expect(first.actual.fills.length).toBeGreaterThanOrEqual(2);
        expect(first.actual.series).toHaveLength(18);
        expect(first.lines[0]).toMatch(/^fills: MISMATCH, \d+ of \d+ rows differ/);
        // The committed outputs are now what that run made: the same config and data reproduce them exactly
        s.write('fills.json', first.actual.fills);
        s.write('judged-daily.json', {run_id: 'committed', ledger_sha256: first.ledgerSha256.thisRun,
            points: first.actual.series});
        const second = await reproducer.reproduce({config: s.raw, runsDir: s.runsDir});
        expect(second.ok).toBe(true);
        expect(second.lines[0]).toBe(`fills: ${first.actual.fills.length} rows, all equal to the committed file`);
        expect(second.lines[1]).toBe('hedged-day series: 18 rows, all equal to the committed file');
        expect(second.lines.join('\n'))
            .toMatch(/ledger sha256 [0-9a-f]{64} differs from the committed 0{64} \(reported/);
        expect(second.lines.join('\n')).toMatch(/data manifest sha256 DIFFERS from the committed run's/);
        expect(second.lines.join('\n')).toMatch(/funding file sha256 DIFFERS from the committed run's/);
        // A planted change in one committed fill is found, at its row, with the count
        const planted = JSON.parse(JSON.stringify(first.actual.fills));
        planted[1].price += 1;
        s.write('fills.json', planted);
        const third = await reproducer.reproduce({config: s.raw, runsDir: s.runsDir});
        expect(third.ok).toBe(false);
        expect(third.fills).toMatchObject({differing: 1, first: {index: 1, field: '.price'}});
        expect(third.series.equal).toBe(true);
        // A planted change in one committed day of the series alone is found too
        s.write('fills.json', first.actual.fills);
        const bent = first.actual.series.map((p, i) => (i === 5 ? {time: p.time, r: p.r + 0.001} : p));
        s.write('judged-daily.json', {run_id: 'committed', ledger_sha256: first.ledgerSha256.thisRun, points: bent});
        const fourth = await reproducer.reproduce({config: s.raw, runsDir: s.runsDir});
        expect(fourth.ok).toBe(false);
        expect(fourth.series).toMatchObject({differing: 1, first: {index: 5, field: '.r'}});
        expect(fourth.fills.equal).toBe(true);
        const files = fs.readdirSync(own).filter((n) => n.startsWith('carry-reproduce-'));
        expect(files).toEqual([]);
    }, 240000);

    test('missing research data is one clear error that names the fetch command', async () => {
        const s = await setup();
        const raw = Object.assign({}, s.raw, {fundingHistory: path.join(tmp(), 'no-funding.csv')});
        await expect(reproducer.reproduce({config: raw, runsDir: s.runsDir})).rejects.toThrow(
            /research data are missing: run from the repository root.*fetch:deribit -- --instrument BTC-PERPETUAL/);
    });

    test('--reproduce through the command: 0 when equal, 1 with the first differing row printed', async () => {
        const s = await setup();
        const first = await reproducer.reproduce({config: s.raw, runsDir: s.runsDir});
        s.write('fills.json', first.actual.fills);
        s.write('judged-daily.json', {run_id: 'committed', ledger_sha256: '0'.repeat(64), points: first.actual.series});
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            await expect(cli.main(['--reproduce'], {reproduce: {config: s.raw, runsDir: s.runsDir}})).resolves.toBe(0);
            expect(log.mock.calls.pop()[0]).toBe('[carry-evaluate] reproduce: REPRODUCED');
            const planted = JSON.parse(JSON.stringify(first.actual.fills));
            planted[0].amount += 10;
            s.write('fills.json', planted);
            await expect(cli.main(['--reproduce'], {reproduce: {config: s.raw, runsDir: s.runsDir}})).resolves.toBe(1);
            const printed = log.mock.calls.map((c) => c[0]);
            expect(printed.pop()).toBe('[carry-evaluate] reproduce: NOT REPRODUCED');
            expect(printed.find((l) => l.includes('reproduce: fills: MISMATCH, 1 of '))).toMatch(
                /first at row 0, field \.amount: this run .*"amount":/);
        } finally {
            log.mockRestore();
        }
    }, 240000);
});

describe('the --reproduce argument', () => {
    test('it takes no other argument, and --help describes it', () => {
        expect(cli.parseArgs(['--reproduce'])).toEqual({reproduce: true});
        for (const extra of [['--out', 'o'], ['--ledger', 'l'], ['--approval-id', 'x'], ['--kill-switch', 'k']]) {
            expect(() => cli.parseArgs(['--reproduce', ...extra])).toThrow(/--reproduce takes no other argument/);
        }
        expect(cli.helpText()).toMatch(/--reproduce \(alone\)[\s\S]*first differing row/);
        expect(cli.usage()).toContain('--reproduce');
    });

    test('it reads the research data only and has no network or order path', () => {
        for (const file of ['scripts/forward/carry-reproduce.js', 'src/forward/reproduce.js']) {
            const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
            expect(source).not.toMatch(/process\.env|private\/|API_KEY|SECRET|TOKEN|fetch\(|https?\.request/i);
            expect(source).not.toMatch(/purpose: 'forward'|purpose: 'gonogo'/);
        }
    });
});
