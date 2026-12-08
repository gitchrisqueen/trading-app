/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * What a futures run does with the opening-gap setups (issue #481): they are built only for an `ota` replay, and the
 * run manifest counts every setup the engine was offered, took and refused. Synthetic dataset only; no real CME data,
 * no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const futuresRun = require('../src/backtest/futuresrun');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {writeCmeScenario} = require('./fixtures/cme-scenario');

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
let dir;
let fixture;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-gapstats-'));
    fixture = writeCmeScenario(path.join(dir, 'cme'), {rth: true, start: Date.UTC(2023, 6, 20)});
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

const range = () => ({dataset: fixture.dataset, root: 'ES', from: fixture.need - 4 * 86400000,
    to: Date.parse(fixture.to)});

describe('the setups are built only when asked for', () => {
    test('a load builds none by default, and the setups of the series when asked', () => {
        expect(futuresRun.loadSeries(range()).gapSetups.size).toBe(0);
        const asked = futuresRun.loadSeries(Object.assign(range(), {setups: true}));
        expect(asked.gapSetups.size).toBeGreaterThan(0);
        // The builder takes only a reconciled calendar (issue #456)
        expect(() => futuresRun.gapSetups(asked, 'ES')).toThrow(/reconciledCalendar/);
    });

    /** Run `use(futuresRun)` on a copy of the module whose setup builder counts its calls. */
    function builds(use) {
        let calls = 0;
        jest.isolateModules(() => {
            jest.doMock('../src/backtest/cmesetups', () => {
                const real = jest.requireActual('../src/backtest/cmesetups');
                return Object.assign({}, real, {buildSetups: (...args) => {
                    calls++;
                    return real.buildSetups(...args);
                }});
            });
            use(require('../src/backtest/futuresrun'));
        });
        return calls;
    }

    test('the report\'s load and a plain load build none; an ota load builds them once', () => {
        const r = range();
        expect(builds((run) => run.rawBars({dataset: fixture.dataset, root: 'ES', loadFrom: r.from,
            from: Date.parse(fixture.from), to: Date.parse(fixture.to)}))).toBe(0);
        expect(builds((run) => run.loadSeries(r))).toBe(0);
        expect(builds((run) => run.loadSeries(Object.assign({setups: true}, r)))).toBe(1);
    });
});

describe('the run manifest counts the setups of an ota run', () => {
    const config = (extra = {}) => normaliseConfig(Object.assign({
        // Three weeks of regular sessions, ending inside the session of the scenario's own trade date
        cmeFutures: {dataset: fixture.dataset, root: 'ES', feePerSideUsd: 2.30}, from: '2023-12-18T00:00:00.000Z',
        to: '2024-01-10T12:00:00.000Z',
        timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquity: 1000000,
    }, extra));
    const trial = () => ({family: 'test-family', purpose: 'unit test', writer: 'w', trialsDir: path.join(dir, 'trials'),
        git: CLEAN_GIT});

    test('an ota run says what it was offered, and every setup is counted once', async () => {
        const result = await runFromConfig(config({scoreMode: 'ota'}), {trial: trial(), out: path.join(dir, 'ota'),
            runId: 'ota'});
        const stats = result.manifest.futures.gap_setups;
        const refused = Object.values(stats.refused).reduce((a, b) => a + b, 0);
        expect(stats.offered).toBeGreaterThan(0);
        expect(stats.offered).toBe(stats.no_gap + stats.taken + stats.failed + refused);
        expect(stats.failed).toBe(0);
        expect(Object.keys(stats.refused)).toEqual(['no_candidate', 'no_trade_order', 'score_or_reward_risk',
            'not_queued', 'market_entry']);
    }, 120000);

    test('a run that is not ota has no gap count', async () => {
        const result = await runFromConfig(config(), {trial: trial(), out: path.join(dir, 'plain'),
            runId: 'plain'});
        expect(result.manifest.futures.gap_setups).toBeUndefined();
    }, 120000);
});
