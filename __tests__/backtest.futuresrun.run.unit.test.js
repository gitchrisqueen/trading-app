/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The backtest command on a CME futures root (issue #458): the scenario of the run-command tests written as two ES
 * contracts with a roll in the warm-up. Synthetic fixtures only; no network and no real CME data.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {normaliseConfig, runFromConfig, checkRun, portableConfig, trialInput, resolveCosts} =
    require('../scripts/backtest/run');
const futuresRun = require('../src/backtest/futuresrun');
const sizing = require('../src/engine/sizing');
const {DEFAULT_PARAMS} = require('../src/engine/params');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {writeCmeScenario, BASIS} = require('./fixtures/cme-scenario');

let dir;
let fixture;
let trialsDir;

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const trial = (extra) => Object.assign({family: 'test-family', purpose: 'unit test', writer: 'w', trialsDir: trialsDir,
    git: CLEAN_GIT}, extra);

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-cme-'));
    trialsDir = path.join(dir, 'trials');
    fixture = writeCmeScenario(path.join(dir, 'cme'));
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function config(extra = {}) {
    return Object.assign({
        cmeFutures: {dataset: fixture.dataset, root: 'ES', feePerSideUsd: 2.30},
        from: fixture.from,
        to: fixture.to,
        timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquity: 1000000,
        contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra);
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('a CME futures run', () => {
    let result;
    let requests;
    let ledger;

    beforeAll(async () => {
        result = await runFromConfig(normaliseConfig(config()), {trial: trial(), out: path.join(dir, 'runs'),
            runId: 'es'});
        requests = readJson(path.join(result.dir, 'requests.json'));
        ledger = readJson(path.join(result.dir, 'ledger.json'));
    });

    test('the engine trades the scenario on the adjusted series: the same two fills as the perpetual run', () => {
        expect(result.manifest.summary.fills).toBe(2);
        expect(result.manifest.summary.order_requests).toBe(3);
        expect(result.manifest.config.instrument).toBe('ES-DATED');
        expect(result.manifest.config.venue).toBe('cme');
    });

    test('orders and fills are on the held contract\'s raw prices, on the 0.25 tick grid', () => {
        const orders = requests.filter(r => r.method === 'placeOrder');
        expect(orders.map(r => r.args[3])).toEqual([101 + BASIS, 99.5 + BASIS, 107 + BASIS]);
        const fills = ledger.filter(e => e.type === 'fill');
        expect(fills.map(f => f.price)).toEqual([101 + BASIS, 107 + BASIS]);
        expect(fills.every(f => f.contract === 'ESH4')).toBe(true);
    });

    test('the size is whole contracts, sized on raw prices in USD with the fee per contract in the risk', () => {
        const entry = requests.find(r => r.method === 'placeOrder');
        const size = entry.args[2];
        expect(size % 50).toBe(0);
        const spec = sizing.normalizeSizingSpec({inverse: false, tickSize: 0.25, contractSize: 50,
            settlementCurrency: 'USD', takerFee: 2.30 / (50 * ledger.find(e => e.type === 'fill').price),
            slippageTicks: 2});
        const r = sizing.positionSize({spec, entry: 101 + BASIS, stop: 99.5 + BASIS, equity: 1000000,
            equityUsd: 1000000, params: DEFAULT_PARAMS});
        // the fee rate is taken at the last close, so it may differ from this one by a contract at most
        expect(Math.abs(size - r.size)).toBeLessThanOrEqual(50);
        expect(size / 50).toBeGreaterThan(90);
    });

    test('every fill pays the fee per contract per side, in USD; P&L is units times the price change', () => {
        const fills = ledger.filter(e => e.type === 'fill');
        for (const f of fills) expect(f.fee).toBeCloseTo(2.30 * f.amount / 50, 9);
        expect(fills[1].realized_pnl).toBeCloseTo(fills[1].amount * (107 - 101), 6);
        expect(ledger.filter(e => e.currency && e.currency !== 'USD')).toEqual([]);
    });

    test('the manifest holds the roll before the replay, the offset, and the dataset manifest sha256', () => {
        const f = result.manifest.futures;
        expect(f.rolls).toEqual([]);
        expect(f.rolls_before_replay).toBe(1);
        expect(f.offset_at_replay_start).toBe(-BASIS);
        expect(f.schedule_rolls).toMatchObject([{from: 'ESZ3', to: 'ESH4', reason: 'volume',
            decisionDate: '2023-12-06', effectiveDate: '2023-12-07'}]);
        expect(result.manifest.data.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(Object.keys(result.manifest.data.files).sort()).toEqual(['ES/ESH4/manifest.json',
            'ES/ESZ3/manifest.json', 'definitions.csv', 'settlements.csv']);
    });

    test('the manifest counts the roll reference: the fixture has no settlement, so its one roll falls back', () => {
        expect(result.manifest.futures.roll_reference).toEqual({rule: 'final-settlement-spread', root: 'ES',
            published_at_ct: '15:30 CT', rolls: 1, from_settlement: 0, fallbacks: 1,
            fallback_rolls: [{decision_date: '2023-12-06', effective_date: '2023-12-07', from: 'ESZ3', to: 'ESH4',
                missing: ['ESZ3', 'ESH4']}]});
    });

    test('the report: one winning trade, R on raw prices, the futures caveat', () => {
        expect(result.trades).toHaveLength(1);
        expect(result.trades[0]).toMatchObject({planned_entry: 101 + BASIS, planned_stop: 99.5 + BASIS,
            planned_target: 107 + BASIS, exit_reason: 'target'});
        expect(result.trades[0].r_multiple).toBeGreaterThan(3);
        // Rule 5.7 (P15 record): the entry filled in the evening (CT), not in the first RTH hour
        const csv = fs.readFileSync(path.join(result.dir, 'tradelog.csv'), 'utf8').trim().split('\n');
        expect(csv[0].endsWith(',first_hour')).toBe(true);
        expect(csv[1].endsWith(',false')).toBe(true);
        const text = fs.readFileSync(path.join(result.dir, 'report.md'), 'utf8');
        expect(text).toMatch(/continuous series of CME ES futures/);
        expect(text).toMatch(/2\.30 USD per contract per side/);
    });

    test('the same config and data give the same ledger hash', async () => {
        const again = await runFromConfig(normaliseConfig(config()), {trial: trial(), out: path.join(dir, 'runs'),
            runId: 'es-2'});
        expect(again.manifest.ledger_sha256).toBe(result.manifest.ledger_sha256);
    });
});

describe('the config', () => {
    const base = () => ({cmeFutures: {dataset: 'data/cme', root: 'NQ', feePerSideUsd: 2.30}, from: '2024-01-01',
        to: '2024-02-01', broker: {slippageTicks: 2}, startingEquity: 1000000});

    test('names the dataset, the root and the fee; the instrument, venue and USD equity follow', () => {
        const c = normaliseConfig(base());
        expect(c).toMatchObject({instrument: 'NQ-DATED', venue: 'cme', startingEquity: 1000000, sizingMode: 'spec',
            cmeFutures: {dataset: 'data/cme', root: 'NQ', feePerSideUsd: 2.30}});
        for (const key of ['data', 'startingEquityBTC', 'instrumentSpec', 'datedFutures']) {
            expect(c).not.toHaveProperty(key);
        }
        const costs = resolveCosts(c);
        expect(costs.broker).toMatchObject({feePerSideUsd: 2.30, slippageTicks: 2});
        expect(costs).toMatchObject({startingEquity: 1000000, settlementCurrency: 'USD',
            instrument_spec: {name: 'NQ-DATED', inverse: false, contractSize: 20}});
    });

    test('the costs and the equity are stated, never defaulted', () => {
        const without = (fn) => {
            const raw = base();
            fn(raw);
            return () => normaliseConfig(raw);
        };
        expect(without(r => delete r.cmeFutures.feePerSideUsd)).toThrow(/feePerSideUsd/);
        expect(without(r => delete r.broker.slippageTicks)).toThrow(/slippageTicks/);
        expect(without(r => delete r.startingEquity)).toThrow(/startingEquity/);
        expect(without(r => {
            r.cmeFutures.feePerSideUsd = -1;
        })).toThrow(/feePerSideUsd/);
    });

    test('refuses what a futures series cannot mean', () => {
        const bad = (extra, pattern) => expect(() => normaliseConfig(Object.assign(base(), extra))).toThrow(pattern);
        bad({cmeFutures: {dataset: 'd', root: 'CL', feePerSideUsd: 1}}, /root must be one of/);
        bad({cmeFutures: {dataset: 'd', root: 'ES', feePerSideUsd: 1, approvalId: 'x'}}, /Unknown cmeFutures/);
        bad({cmeFutures: {root: 'ES', feePerSideUsd: 1}}, /dataset/);
        bad({cmeFutures: 'ES'}, /must be an object/);
        bad({data: {manifest: 'x'}}, /takes no data/);
        bad({startingEquityBTC: 1}, /takes no startingEquityBTC/);
        bad({instrument: 'ES-DATED'}, /trades NQ-DATED/);
        bad({venue: 'deribit'}, /venue cme/);
        bad({strategy: 'tsmom'}, /zones strategy only/);
        bad({broker: {slippageTicks: 2, takerFee: 0.0005}}, /no broker.takerFee/);
        bad({slowTrendGate: 'on'}, /not supported on a futures series/);
        bad({sizingMode: 'legacy'}, /sizingMode 'spec' only/);
        bad({bogus: 1}, /Unknown config key bogus/);
        expect(() => normaliseConfig({venue: 'cme', data: {manifest: 'x'}, from: '2024-01-01', to: '2024-02-01'}))
            .toThrow(/needs cmeFutures/);
    });

    test('ota keys need the ota score mode, checked at load', () => {
        expect(() => normaliseConfig(Object.assign(base(), {otaTimeMaxBars: 3}))).toThrow(/needs scoreMode 'ota'/);
    });

    test('the trial record keeps the dataset path portable and the run is not part of a portfolio', () => {
        const c = normaliseConfig(config());
        expect(portableConfig(c, dir).cmeFutures.dataset).toBe('cme');
        const input = trialInput(c, 'h', 'r', {family: 'f', purpose: 'p'});
        expect(input).toMatchObject({instrument: 'ES-DATED', venue: 'cme'});
        expect(input.data.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(() => checkRun(c, {trial: trial()})).toThrow(/not part of a portfolio/);
    });

    test('a range into the futures holdout is refused before any read', async () => {
        const c = normaliseConfig(config({to: '2025-12-02'}));
        await expect(runFromConfig(c, {trial: trial(), out: path.join(dir, 'runs'), runId: 'late'}))
            .rejects.toMatchObject({code: 'HOLDOUT'});
        expect(fs.existsSync(path.join(dir, 'runs', 'late'))).toBe(false);
    });
});
