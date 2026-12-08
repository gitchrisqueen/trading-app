/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * A walk-forward folder of a CME futures run, read the way the futures scoring reads it (issue #465): one flat fold and
 * one test run whose window edges are not trade-date closes. The synthetic ES dataset of the run tests; no real data,
 * no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const R = require('../src/backtest/riskbar-read');
const F = require('../src/backtest/futuresscore');
const {generateReport} = require('../src/backtest/report');
const {configHash} = require('../src/backtest/walkforward');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {writeCmeScenario} = require('./fixtures/cme-scenario');

const GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const iso = (ms) => new Date(ms).toISOString();

// Fold 1 is flat from Friday 2023-12-01 to Sunday 2023-12-17 00:00 UTC. Fold 2 runs to 2024-01-10 12:00 UTC, which is
// inside the session of that trade date: neither edge is a trade-date close
const EDGES = [Date.UTC(2023, 11, 1), Date.UTC(2023, 11, 17), Date.UTC(2024, 0, 10, 12)];

describe('a futures walk-forward folder read for its daily series', () => {
    let dir;
    let fixture;
    let wfDir;
    let wf;
    let report;

    beforeAll(async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-daily-'));
        fixture = writeCmeScenario(path.join(dir, 'cme'), {start: Date.UTC(2023, 6, 20)});
        const config = (from, to) => normaliseConfig(Object.assign({
            cmeFutures: {dataset: fixture.dataset, root: 'ES', feePerSideUsd: 2.30}, from: iso(from), to: iso(to),
            timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquity: 1000000,
            contextRules: 'legacy'}, ZONE_LINE_EXITS));
        wfDir = path.join(dir, 'walkforward', 'wf-daily');
        const runs = path.join(wfDir, 'runs');
        fs.mkdirSync(runs, {recursive: true});
        const result = await runFromConfig(config(EDGES[1], EDGES[2]), {out: runs, runId: 'f02-test-c01',
            trial: {family: 'fsd-daily', purpose: 'daily points test', writer: 'w1',
                trialsDir: path.join(dir, 'trials'), git: GIT}});
        report = generateReport(result.dir);
        const wfConfig = {base: config(EDGES[1], EDGES[2])};
        const folds = [{fold: 1, test_from: iso(EDGES[0]), test_to: iso(EDGES[1]), flat: true},
            {fold: 2, test_from: iso(EDGES[1]), test_to: iso(EDGES[2]), flat: false, selected: 'c01',
                test: {run_id: 'f02-test-c01'}}];
        for (const [name, value] of Object.entries({config: wfConfig, folds,
            metrics: {config_sha256: configHash(wfConfig)}, progress: {status: 'done'}})) {
            fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
        }
        wf = R.readWalkForward(wfDir, {loadHistory: () => { throw new Error('a futures run reads no BTC history'); }});
    }, 120000);

    afterAll(() => {
        console.warn.mockRestore();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    const days = (series) => series.returns.map(x => new Date(x.time).getUTCDay());

    test('the joined series has a return at each trade-date close and none on a weekend or a holiday', () => {
        const times = wf.series.returns.map(x => iso(x.time));
        expect(days(wf.series).every(d => d >= 1 && d <= 5)).toBe(true);
        expect(times.every(t => /T2[12]:00:00\.000Z$/.test(t))).toBe(true);        // 16:00 CT, daylight or standard
        expect(times).not.toContain('2023-12-25T22:00:00.000Z');                   // Christmas Day: no bar, no point
        expect(times).not.toContain('2024-01-01T22:00:00.000Z');                   // New Year's Day
        // Fold 1: 11 weekdays of 2023-12-01 to 12-15. Fold 2: 12-18 to 12-29 without Christmas (9), Jan 2 to Jan 9 (6)
        expect(wf.series.segments.map(s => s.daily_returns)).toEqual([11, 9 + 6]);
        expect(wf.series.returns).toHaveLength(26);
    });

    test('a window edge that is not a trade-date close joins: each window ends at its last close', () => {
        expect(wf.series.from_ms).toBe(EDGES[0]);
        expect(wf.series.to_ms).toBe(EDGES[2]);
        expect(wf.series.segments.map(s => iso(s.last_ms))).toEqual(['2023-12-15T22:00:00.000Z',
            '2024-01-09T22:00:00.000Z']);
        expect(wf.series.returns.some(x => x.time === EDGES[2])).toBe(false);
        expect(wf.series.segments[1].from_ms).toBe(wf.series.segments[0].to_ms);   // the windows still touch
    });

    test('the run\'s own report counts trade dates too and annualises with 252', () => {
        const dailyTimes = report.daily.returns.map(x => iso(x.time));
        expect(dailyTimes).toHaveLength(15);
        expect(dailyTimes).not.toContain('2023-12-23T00:00:00.000Z');
        expect(report.risk.sample.daily_returns).toBe(15);
        expect(report.risk.annualised_return.days_per_year).toBe(252);
    });

    test('the combined account is scored on the trade dates, not the 24-hour grid', () => {
        const cell = (key) => ({key, series: wf.series, doubled: {series: null, missing: 'not made'}, halts: []});
        const out = F.criteriaC(['es-daily', 'es-hourly', 'nq-daily', 'nq-hourly', 'gc-daily', 'gc-hourly'].map(cell));
        expect(out.metrics.sample.daily_returns).toBe(26);                          // not 40 calendar days
        expect(out.metrics.sample.days).toBeCloseTo((Date.UTC(2024, 0, 9, 22) - EDGES[0]) / 86400000, 6);
        expect(out.criteria.find(c => c.id === 'C1').detail).toBe('not defined: daily returns have no variance');
    });

    describe('a futures run is verified against its own hashes and its dataset', () => {
        const copyRun = (name) => {
            const to = path.join(dir, name);
            fs.cpSync(path.join(wfDir, 'runs', 'f02-test-c01'), to, {recursive: true});
            return to;
        };
        const edit = (file, change) => {
            const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
            change(doc);
            fs.writeFileSync(file, JSON.stringify(doc));
        };

        test('an edited ledger or a dataset that is not the run\'s is refused by name', () => {
            const none = {loadHistory: () => { throw new Error('unused'); }};
            const ledger = copyRun('edited-ledger');
            edit(path.join(ledger, 'ledger.json'), (rows) => rows.pop());
            expect(() => R.readRun(ledger, none)).toThrow(/ledger.json does not match the manifest/);
            const data = copyRun('other-dataset');
            edit(path.join(data, 'manifest.json'), (m) => { m.data.manifest_sha256 = 'f'.repeat(64); });
            expect(() => R.readRun(data, none)).toThrow(/dataset manifest does not match the run/);
            const open = copyRun('unfinished');
            edit(path.join(open, 'manifest.json'), (m) => { delete m.summary; });
            expect(() => R.readRun(open, none)).toThrow(/is not a finished run/);
            const bare = copyRun('no-hash');
            edit(path.join(bare, 'manifest.json'), (m) => { delete m.requests_sha256; });
            expect(() => R.readRun(bare, none)).toThrow(/manifest has no requests_sha256/);
            const bare2 = copyRun('no-decisions');                            // a run that predates the record
            fs.rmSync(path.join(bare2, 'decisions.json'));
            edit(path.join(bare2, 'manifest.json'), (m) => { delete m.decisions_sha256; });
            expect(R.readRun(bare2, none).run_id).toBe(wf.runs[0].run_id);
            const file = path.join(fixture.dataset, 'manifest.json');
            fs.renameSync(file, `${file}.away`);
            try {
                expect(() => R.readRun(copyRun('no-dataset'), none)).toThrow(/Cannot read the dataset manifest/);
            } finally {
                fs.renameSync(`${file}.away`, file);
            }
        });
    });
});
