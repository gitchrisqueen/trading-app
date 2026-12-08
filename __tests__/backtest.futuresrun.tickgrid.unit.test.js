/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Issue #495: on a CME futures run the engine prices every order on the held root's tick grid (ES and NQ 0.25,
 * GC 0.10), each run counts the orders the broker refused by reason, and a futures run fails on any price off the
 * grid. Synthetic fixtures only (the scenario of cme-scenario.js on ES, NQ and GC); no network and no real CME data.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const {refusalReason, refusalCounts} = require('../src/backtest/runner');
const futuresRun = require('../src/backtest/futuresrun');
const SimBroker = require('../src/backtest/simbroker');
const TradingLogic = require('../src/tradinglogic');
const exits = require('../src/engine/exits');
const {PRODUCTS} = require('../src/backtest/cmecontracts');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {writeCmeScenario, BASIS} = require('./fixtures/cme-scenario');

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
// GC's prices sit 0.1 above the scenario's and its stop is one tick past the line, so a 0.25 grid and the 0.10 grid
// give different stops (99.25 against 99.5)
const SHIFT = {ES: 0, NQ: 0, GC: 0.1};
const EXTRA = {ES: {}, NQ: {}, GC: {stopBufferTicks: 1}};

let dir;
const fixtures = {};

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'futures-tickgrid-'));
    for (const root of ['ES', 'NQ', 'GC']) {
        fixtures[root] = writeCmeScenario(path.join(dir, `cme-${root}`), {root, shift: SHIFT[root]});
    }
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

const trialsDir = () => path.join(dir, 'trials');
const trial = () => ({family: 'tick-grid', purpose: 'unit test', writer: 'w', trialsDir: trialsDir(), git: CLEAN_GIT});

function config(root, extra = {}) {
    const fx = fixtures[root];
    return normaliseConfig(Object.assign({cmeFutures: {dataset: fx.dataset, root, feePerSideUsd: 2.30},
        from: fx.from, to: fx.to, timeframes: TIMEFRAMES, broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquity: 1000000, contextRules: 'legacy', stopBufferAtr: 0}, EXTRA[root], extra));
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const records = () => fs.readFileSync(path.join(trialsDir(), 'w.jsonl'), 'utf8').split('\n').filter((l) => l !== '')
    .map((l) => JSON.parse(l));
/** Every price the broker got: placeOrder limits and stops, and editStopOrder stops. */
const brokerPrices = (requests) => requests.flatMap((r) => (r.method === 'placeOrder' ? [r.args[3]] :
    r.method === 'editStopOrder' ? [r.args[2]] : [])).filter((p) => typeof p === 'number' && p > 0);

describe.each(['ES', 'NQ', 'GC'])('a %s futures run on synthetic data', (root) => {
    let result;
    let requests;

    beforeAll(async () => {
        result = await runFromConfig(config(root), {trial: trial(), out: path.join(dir, 'runs'), runId: root});
        requests = readJson(path.join(result.dir, 'requests.json'));
    });

    test('the engine rounds with the root\'s own tick, the one the broker checks', () => {
        const tick = PRODUCTS[root].tickSize;
        expect(result.result.engine.getTickSize()).toBe(tick);
        expect(result.result.engine.tradeManager.tickSize()).toBe(tick);
        expect(futuresRun.runSpec(root).tickSize).toBe(tick);
    });

    test('every order price is on the root\'s grid, and the broker refused none', () => {
        const prices = brokerPrices(requests);
        expect(prices.length).toBeGreaterThanOrEqual(3);
        for (const p of prices) expect(SimBroker.isOnGrid(p, PRODUCTS[root].tickSize)).toBe(true);
        expect(readJson(path.join(result.dir, 'rejections.json'))).toEqual([]);
        expect(result.manifest.summary.refusals).toEqual({total: 0, by_reason: {off_grid: 0, size: 0, other: 0},
            entry_by_reason: {off_grid: 0, size: 0, other: 0}, off_grid_stop_edits: 0});
        expect(result.manifest.summary.fills).toBe(2);
    });

    test('the trial record carries the same counts', () => {
        const done = records().find((r) => r.stage === 'finished' && r.trial_id === result.manifest.trial.trial_id);
        expect(done.summary.refusals).toEqual(result.manifest.summary.refusals);
    });
});

describe('GC on its 0.10 grid', () => {
    test('the stop and target are 0.10 ticks: a 0.25 grid would have put them elsewhere', async () => {
        const result = await runFromConfig(config('GC'), {trial: trial(), out: path.join(dir, 'runs'), runId: 'gc-px'});
        const orders = readJson(path.join(result.dir, 'requests.json')).filter((r) => r.method === 'placeOrder');
        // Entry at the demand line 101.1; stop one tick (0.1) under the distal line 99.6; target 3R (4.8) above
        const size = orders[0].args[2];
        expect(orders.map((r) => r.args.slice(1, 4))).toEqual([['buy_limit', size, 101.1 + BASIS],
            ['sell_stop_market', size, 99.5 + BASIS], ['sell_limit', size, 105.9 + BASIS]]);
        expect(orders[0].args[4]).toMatch(/^S:99\.5\|E:101\.1\|T:105\.9\|/);
        // On a 0.25 grid the stop would be 99.25 (99.6 - 0.25 = 99.35, rounded down), off the 0.10 grid
        expect(exits.bufferedStop('buy', 99.6, {stopBufferTicks: 1, stopBufferAtr: 0}, 0.25, 0)).toBe(99.25);
        expect(SimBroker.isOnGrid(99.25 + BASIS, 0.1)).toBe(false);
        expect(SimBroker.isOnGrid(105.9, 0.25)).toBe(false);
    });

    test('an engine on a 0.25 grid fails the run: the off-grid stop is refused and counted', async () => {
        const spy = jest.spyOn(TradingLogic.prototype, 'getTickSize').mockReturnValue(0.25);
        // The connector rounds every order price to the root's grid (issue #521); switched off here, to prove the
        // OFF_GRID gate still catches a price that reaches the broker off the grid
        const round = jest.spyOn(futuresRun.FuturesConnector.prototype, '_onTick')
            .mockImplementation((type, price) => price);
        try {
            await expect(runFromConfig(config('GC'), {trial: trial(), out: path.join(dir, 'runs'), runId: 'gc-q'}))
                .rejects.toMatchObject({name: 'FuturesRunError', code: 'OFF_GRID', message: expect.stringMatching(
                    /^1 order price\(s\) off the GC tick grid \(0\.1\) were refused: 0 entry order\(s\), 1 other/)});
        } finally {
            spy.mockRestore();
            round.mockRestore();
        }
        const runDir = path.join(dir, 'runs', 'gc-q');
        const rejections = readJson(path.join(runDir, 'rejections.json'));
        expect(rejections).toHaveLength(1);
        expect(rejections[0].label).toMatch(/\|stop$/);
        expect(rejections[0].reason).toMatch(/price 101\.75 must be a positive multiple of tick 0\.1/);
        expect(fs.existsSync(path.join(runDir, 'manifest.json'))).toBe(false);
        expect(readJson(path.join(runDir, 'error.json')).error.message).toMatch(/off the GC tick grid/);
        const failed = records().filter((r) => r.stage === 'failed');
        expect(failed[failed.length - 1].error.message).toMatch(/OFF_GRID|off the GC tick grid/);
    });
});

describe('refusal counts', () => {
    const OFF = 'SimBroker: price 101.55 must be a positive multiple of tick 0.1';

    test('name the broker\'s reasons', () => {
        expect(refusalReason(OFF)).toBe('off_grid');
        expect(refusalReason('SimBroker: amount 7 must be a positive multiple of 10')).toBe('size');
        expect(refusalReason('SimBroker: unsupported order type x')).toBe('other');
        expect(refusalReason(undefined)).toBe('other');
    });

    test('count by reason, entries apart, and stop edits off the grid', () => {
        const counts = refusalCounts({
            rejections: [{label: 'u1|entry', reason: OFF}, {label: 'u1|stop', reason: OFF},
                {label: 'u2|entry', reason: 'SimBroker: amount 7 must be a positive multiple of 10'},
                {label: 'u3|target', reason: 'boom'}],
            requests: [{method: 'editStopOrder', args: ['SIM-1', 10, 99.25]},
                {method: 'editStopOrder', args: ['SIM-1', 10, 99.3]},
                {method: 'placeOrder', args: ['x', 'y', 1, 99.25]},
                {method: 'editStopOrder', args: ['SIM-1', 10, 'n/a']}],
            tickSize: 0.1});
        expect(counts).toEqual({total: 4, by_reason: {off_grid: 2, size: 1, other: 1},
            entry_by_reason: {off_grid: 1, size: 1, other: 0}, off_grid_stop_edits: 1});
    });

    test('a run without records or a tick counts nothing', () => {
        expect(refusalCounts({tickSize: NaN, requests: [{method: 'editStopOrder', args: ['a', 1, 99.25]}]}))
            .toEqual({total: 0, by_reason: {off_grid: 0, size: 0, other: 0},
                entry_by_reason: {off_grid: 0, size: 0, other: 0}, off_grid_stop_edits: 0});
        expect(refusalCounts({rejections: [], tickSize: 0.1}).total).toBe(0);
    });
});

describe('prices as tick decimals', () => {
    test('a whole number of 0.1 ticks is the decimal; binary-fraction ticks multiply as before', () => {
        expect(996 * 0.1).not.toBe(99.6);
        expect(exits.ticksToPrice(996, 0.1)).toBe(99.6);
        expect(exits.roundToTick(99.8 - 0.2, 0.1, 'down')).toBe(99.6);
        expect(exits.ticksToPrice(201, 0.5)).toBe(100.5);
        expect(exits.ticksToPrice(7, 5)).toBe(35);
        expect(exits.ticksToPrice(3, 1e-7)).toBe(3 * 1e-7);
    });

    test('the futures connector drops the float noise of the offset, and leaves an off-grid price alone', () => {
        expect(996 * 0.1 + 2.5).not.toBe(102.1);
        expect(futuresRun.onGrid(996 * 0.1 + 2.5, 0.1)).toBe(102.1);
        expect(futuresRun.onGrid(101.55, 0.1)).toBe(101.55);
    });
});
