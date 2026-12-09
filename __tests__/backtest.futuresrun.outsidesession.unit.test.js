/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The futures run drops and counts every 1-minute bar that belongs to no session (issue #593): no trade date (the
 * daily break, the weekend), or a trade date the reconciled calendar has the root closed all day (a holiday full
 * close). Synthetic fixtures only; no real CME data and no network.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const futuresRun = require('../src/backtest/futuresrun');
const {ctToUtc, tradeDate, sessionBounds} = require('../src/backtest/cmesessions');
const {expectedDayTable} = require('../src/backtest/cmecalendar');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const holdout = require('../src/backtest/futuresholdout');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {writeCmeScenario} = require('./fixtures/cme-scenario');
const {writeHoldoutScenario} = require('./fixtures/cme-holdout-scenario');
const {makeSetup} = require('./fixtures/futures-holdout-setup');

const MIN = 60000;
const ct = (y, m, d, h, min = 0) => ctToUtc(y, m, d, h * 60 + min);
// Wednesday 2023-11-15: 16:00 and 16:59 CT are inside the daily break
const BREAK_OPEN = ct(2023, 10, 15, 16);
const BREAK_LAST = ct(2023, 10, 15, 16, 59);
// Saturday 2023-11-18, 12:00 CT: the weekend
const WEEKEND = ct(2023, 10, 18, 12);
// Monday 2023-12-25, 10:00 CT: Christmas Day, a full close for ES in the calendar table. It has a trade date
const HOLIDAY = ct(2023, 11, 25, 10);
// Friday 2023-11-24, the day after Thanksgiving, an early close for ES: 13:00 CT is after it, with a trade date
const AFTER_EARLY_CLOSE = ct(2023, 10, 24, 13);
const OUTSIDE = [BREAK_OPEN, BREAK_LAST, WEEKEND, HOLIDAY];
const GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};

let dir;
let plain;
let dirty;

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-outside-'));
    const start = Date.UTC(2023, 8, 1);
    plain = writeCmeScenario(path.join(dir, 'plain'), {start});
    // ESZ3 is the held contract in November, ESH4 from 2023-12-07: each minute goes on the contract held then
    const held = (time) => ({symbol: time < Date.UTC(2023, 11, 7) ? 'ESZ3' : 'ESH4', time});
    dirty = writeCmeScenario(path.join(dir, 'dirty'), {start, extraBars: OUTSIDE.concat([AFTER_EARLY_CLOSE])
        .map(held)});
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

const range = (fixture) => ({dataset: fixture.dataset, root: 'ES', from: Date.UTC(2023, 8, 1),
    to: Date.parse(fixture.to)});

describe('the synthetic minutes', () => {
    test('the break and weekend minutes have no trade date; the holiday and early-close minutes have one', () => {
        expect([BREAK_OPEN, BREAK_LAST, WEEKEND].map(tradeDate)).toEqual([null, null, null]);
        expect(tradeDate(HOLIDAY)).toBe('2023-12-25');
        expect(tradeDate(AFTER_EARLY_CLOSE)).toBe('2023-11-24');
        const table = expectedDayTable(2023, 2023, 'ES');
        expect(table.find((e) => e.date === '2023-12-25')).toMatchObject({kind: 'holiday', open: []});
        expect(table.find((e) => e.date === '2023-11-24')).toMatchObject({kind: 'early'});
        expect(AFTER_EARLY_CLOSE).toBeGreaterThanOrEqual(ct(2023, 10, 24, 12, 15));
    });
});

describe('the series the engine reads', () => {
    test('a bar that belongs to no session is dropped and counted; nothing is dropped from clean data', () => {
        const s = futuresRun.loadSeries(range(dirty));
        expect(s.outsideSessionDropped).toBe(OUTSIDE.length);
        const times = new Set(s.time);
        for (const t of OUTSIDE) expect(times.has(t)).toBe(false);
        expect([...s.time].filter((t) => tradeDate(t) === null)).toEqual([]);
        expect(futuresRun.loadSeries(range(plain)).outsideSessionDropped).toBe(0);
    });

    test('a minute after an early close keeps its trade date and is not dropped (behaviour unchanged)', () => {
        const s = futuresRun.loadSeries(range(dirty));
        expect([...s.time]).toContain(AFTER_EARLY_CLOSE);
    });

    test('a range whose only bars lie on a holiday full close has no session to replay', () => {
        // Christmas Day 2023 only: its trade date exists, so the read sees a session, and the drop empties it
        const only = writeCmeScenario(path.join(dir, 'only'), {start: Date.UTC(2024, 0, 9)});
        const r = {dataset: only.dataset, root: 'ES', from: ct(2023, 11, 24, 17), to: ct(2023, 11, 25, 16)};
        jest.isolateModules(() => {
            jest.doMock('../src/backtest/futuresguard', () => {
                const real = jest.requireActual('../src/backtest/futuresguard');
                return Object.assign({}, real, {loadFuturesBars: () => {
                    const t = Float64Array.from([HOLIDAY]);
                    const one = Float64Array.from([100]);
                    return {length: 1, time: t, open: one, high: one, low: one, close: one, volume: one};
                }});
            });
            expect(() => require('../src/backtest/futuresrun').loadSeries(r))
                .toThrow(expect.objectContaining({code: 'NO_DATA', message: expect.stringMatching(/of a session/)}));
        });
    });
});

describe('the connector of every timeframe', () => {
    test('the daily bucket does not throw, and no 1D, 60, 15 or 5-minute bar holds a dropped minute', () => {
        const replayFrom = dirty.scenario.replayFrom;
        const {connector} = futuresRun.prepare({dataset: dirty.dataset, root: 'ES', loadFrom: Date.UTC(2023, 8, 1),
            replayFrom, replayTo: Date.parse(dirty.to), timeframes: ['1D', 60, 15, 5],
            broker: {fillRule: 'trade_through', slippageTicks: 2}, feePerSideUsd: 2.30, equityUsd: 1000000});
        for (const tf of [60, 15, 5]) {
            const bars = connector._aggregator.getBars(tf, Date.UTC(2023, 8, 1), replayFrom, replayFrom);
            expect(bars.length).toBeGreaterThan(0);
            for (const b of bars) {
                for (let t = b.time; t < b.time + tf * MIN; t += MIN) expect(OUTSIDE).not.toContain(t);
            }
            // The 16:00 CT hour of 2023-11-15 holds no bar at all
            expect(bars.filter((b) => b.time >= BREAK_OPEN && b.time <= BREAK_LAST)).toEqual([]);
        }
        const daily = connector._aggregator.getBars(1440, Date.UTC(2023, 8, 1), replayFrom, replayFrom);
        expect(daily.map((b) => b.time)).not.toContain(sessionBounds('2023-12-25').openMs);
        expect(daily.map((b) => b.time)).toContain(sessionBounds('2023-11-24').openMs);
    });
});

describe('a daily-preset run', () => {
    const config = (fixture) => normaliseConfig(Object.assign({
        cmeFutures: {dataset: fixture.dataset, root: 'ES', feePerSideUsd: 2.30}, from: fixture.from, to: fixture.to,
        timeframes: 'daily', broker: {fillRule: 'trade_through', slippageTicks: 2}, startingEquity: 1000000,
        contextRules: 'legacy'}, ZONE_LINE_EXITS));
    const trial = () => ({family: 'test-family', purpose: 'unit test', writer: 'w',
        trialsDir: path.join(dir, 'trials'), git: GIT});

    test('runs over data with break, weekend and holiday bars; the manifest counts them for the root', async () => {
        const result = await runFromConfig(config(dirty), {trial: trial(), out: path.join(dir, 'runs'),
            runId: 'daily-dirty'});
        expect(result.manifest.config.timeframes.HTF).toBe('1D');
        expect(result.manifest.futures).toMatchObject({root: 'ES', outside_session_dropped: OUTSIDE.length});
        const saved = JSON.parse(fs.readFileSync(path.join(result.dir, 'manifest.json'), 'utf8'));
        expect(saved.futures.outside_session_dropped).toBe(OUTSIDE.length);
    }, 60000);

    test('the count is zero when nothing is dropped', async () => {
        const result = await runFromConfig(config(plain), {trial: trial(), out: path.join(dir, 'runs'),
            runId: 'daily-plain'});
        expect(result.manifest.futures.outside_session_dropped).toBe(0);
    }, 60000);
});

describe('the holdout command', () => {
    let root;
    let s;

    beforeAll(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-outside-holdout-'));
    });

    afterAll(() => {
        fs.rmSync(root, {recursive: true, force: true});
        if (s) fs.rmSync(s.dir, {recursive: true, force: true});
    });

    test('drops and counts the same minutes in the holdout window (no window-specific rule)', async () => {
        // Monday 2025-12-01, after the boundary: 16:00 and 16:59 CT are inside the break, before the replayed trade
        const extra = [ctToUtc(2025, 11, 1, 16 * 60), ctToUtc(2025, 11, 1, 16 * 60 + 59)];
        const fixture = writeHoldoutScenario(path.join(root, 'cme'), {extraBars: extra});
        s = makeSetup(fixture.dataset, fixture.window);
        await holdout.runFuturesHoldout(s.options);
        const [attempt] = holdout.ATTEMPTS;
        for (const key of ['es-daily', 'es-hourly']) {
            const manifest = JSON.parse(fs.readFileSync(path.join(s.paths.out, attempt, key, 'manifest.json'),
                'utf8'));
            expect(manifest.futures).toMatchObject({root: 'ES', outside_session_dropped: extra.length});
        }
    }, 120000);
});
