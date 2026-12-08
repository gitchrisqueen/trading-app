/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The backtest command on Deribit dated futures (issue #410, #432): the scenario of the run-command tests, five times
 * its prices, written as two dated contracts with a roll in the warm-up. No network, no real fetch: fixtures only.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const {normaliseConfig, runFromConfig, checkRun, portableConfig, trialInput} = require('../scripts/backtest/run');
const dateddata = require('../src/backtest/dateddata');
const datedRun = require('../src/backtest/datedrun');
const sizing = require('../src/engine/sizing');
const holdout = require('../src/backtest/holdout');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {writeDatedScenario, TICK_OFFSET} = require('./fixtures/dated-scenario');

let dir;
let root;
let trialsDir;
let fixture;

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const trial = (extra) => Object.assign({family: 'test-family', purpose: 'unit test', writer: 'w', trialsDir: trialsDir,
    git: CLEAN_GIT}, extra);

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backtest-dated-'));
    root = path.join(dir, 'deribit');
    trialsDir = path.join(dir, 'trials');
    fixture = writeDatedScenario(root);
});

afterAll(() => {
    fs.rmSync(dir, {recursive: true, force: true});
});

function config(extra = {}) {
    return Object.assign({
        datedFutures: {root: root},
        from: fixture.from,
        to: fixture.to,
        timeframes: TIMEFRAMES,
        broker: {fillRule: 'trade_through', slippageTicks: 2},
        startingEquityBTC: 1,
        contextRules: 'legacy',
    }, ZONE_LINE_EXITS, extra);
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

describe('a dated-futures run', () => {
    let result;
    let requests;
    let ledger;

    beforeAll(async () => {
        result = await runFromConfig(normaliseConfig(config()), {trial: trial(), out: path.join(dir, 'runs'),
            runId: 'dated'});
        requests = readJson(path.join(result.dir, 'requests.json'));
        ledger = readJson(path.join(result.dir, 'ledger.json'));
    });

    test('the engine trades the scenario on the adjusted series: the same two fills as the perpetual run', () => {
        expect(result.manifest.summary.fills).toBe(2);
        expect(result.manifest.summary.order_requests).toBe(3);
        expect(result.manifest.config.instrument).toBe('BTC-DATED');
    });

    test('orders, fills and costs are on the held contract\'s raw prices, never an adjusted price', () => {
        // The engine's entry is 101 x 5 = 505, its stop 497.5 and its target 535: the contract trades 12.5 higher
        const orders = requests.filter(r => r.method === 'placeOrder');
        expect(orders.map(r => r.args[3])).toEqual([517.5, 510, 547.5]);
        const fills = ledger.filter(e => e.type === 'fill');
        expect(fills.map(f => f.price)).toEqual([517.5, 547.5]);
        // Every order sits on the 2.5 tick grid; none was rounded
        expect(orders.every(r => Number.isInteger(r.args[3] / 2.5))).toBe(true);
        expect(Object.keys(result.manifest.data.contracts)).toEqual(fixture.names);
    });

    test('the order is sized on raw prices (#432)', () => {
        const entry = requests.find(r => r.method === 'placeOrder');
        const spec = {inverse: true, tickSize: 2.5, tickValue: 2.5, sizeStep: 10, minSize: 10, takerFee: 0.00035,
            settlementCurrency: 'BTC', slippageTicks: 2};
        const params = Object.assign({}, require('../src/engine/params').DEFAULT_PARAMS);
        const onRaw = sizing.positionSize({spec: sizing.normalizeSizingSpec(Object.assign({contractSize: 10}, spec)),
            entry: 517.5, stop: 510, equity: 1, equityUsd: 517.5, params});
        const onAdjusted = sizing.positionSize({spec: sizing.normalizeSizingSpec(Object.assign({contractSize: 10},
            spec)), entry: 505, stop: 497.5, equity: 1, equityUsd: 505, params});
        // 5 % apart: the level ratio squared, (517.5 / 505) ^ 2
        expect([onRaw.size, onAdjusted.size]).toEqual([200, 190]);
        expect(entry.args[2]).toBe(onRaw.size);
    });

    test('the run files hold the roll before the replay, the offset and no funding', () => {
        const dated = result.manifest.dated;
        expect(dated.rolls).toEqual([]);
        expect(dated.rolls_before_replay).toBe(1);
        expect(dated.offset_at_replay_start).toBe(TICK_OFFSET);
        expect(result.manifest.summary.account.funding_btc).toBe(0);
        expect(result.manifest.summary.account.funding_modelled).toBe(false);
        expect(ledger.some(e => e.type === 'funding')).toBe(false);
        expect(ledger.filter(e => e.type === 'fill').every(e => e.contract === fixture.names[1])).toBe(true);
    });

    test('the report: one winning trade with an R multiple on the raw prices', () => {
        expect(result.trades).toHaveLength(1);
        const t = result.trades[0];
        expect(t).toMatchObject({planned_entry: 517.5, planned_stop: 510, planned_target: 547.5,
            entry_price: 517.5, exit_price: 547.5, exit_reason: 'target'});
        expect(t.r_multiple).toBeGreaterThan(0);
        const text = fs.readFileSync(path.join(result.dir, 'report.md'), 'utf8');
        expect(text).toMatch(/continuous series of Deribit dated futures/);
        expect(text).not.toMatch(/Funding was not modelled/);
    });

    test('the same config and data give the same ledger hash', async () => {
        const again = await runFromConfig(normaliseConfig(config()), {trial: trial(), out: path.join(dir, 'runs'),
            runId: 'dated-2'});
        expect(again.manifest.ledger_sha256).toBe(result.manifest.ledger_sha256);
    });
});

describe('the config', () => {
    const base = () => ({datedFutures: {}, from: '2024-01-01', to: '2024-02-01'});

    test('names the contracts folder, defaults it, and drops `data` and the instrument spec', () => {
        const c = normaliseConfig(base());
        expect(c).toMatchObject({instrument: 'BTC-DATED', venue: 'deribit', datedFutures: {root: 'data/deribit'},
            startingEquityBTC: 1, sizingMode: 'spec'});
        expect(c).not.toHaveProperty('data');
        expect(c).not.toHaveProperty('instrumentSpec');
        expect(c).not.toHaveProperty('fundingHistory');
        expect(normaliseConfig(Object.assign(base(), {datedFutures: {root: 'x'}, instrument: 'BTC-DATED'}))
            .datedFutures.root).toBe('x');
        // the daily and the hourly preset are the ordinary ones
        expect(normaliseConfig(Object.assign(base(), {timeframes: 'hourly'})).timeframes)
            .toEqual(normaliseConfig({data: {manifest: 'm'}, from: '2024-01-01', to: '2024-02-01',
                timeframes: 'hourly'}).timeframes);
        expect(normaliseConfig(base()).timeframes).toEqual({HTF: '1D', ITF: 60, LTF: 15});
    });

    test('a perpetual config is untouched by the key', () => {
        const c = normaliseConfig({data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'});
        expect(c.datedFutures).toBeUndefined();
        expect(c.instrument).toBe('BTC-PERPETUAL');
    });

    test.each([
        [{datedFutures: 'data/deribit'}, /must be an object/],
        [{datedFutures: null}, /must be an object/],
        [{datedFutures: {folder: 'x'}}, /Unknown datedFutures setting folder/],
        [{datedFutures: {root: ''}}, /must be a folder path/],
        [{datedFutures: {root: 7}}, /must be a folder path/],
        [{data: {manifest: 'm'}}, /takes no data/],
        [{instrumentSpec: 'i.json'}, /takes no instrumentSpec/],
        [{startingEquity: 2}, /takes no startingEquity/],
        [{instrument: 'BTC-PERPETUAL'}, /trades BTC-DATED/],
        [{strategy: 'tsmom'}, /zones strategy only/],
        [{strategy: 'carry'}, /zones strategy only/],
        [{fundingHistory: 'f.csv'}, /no funding/],
        [{broker: {fundingRate8h: 0.0001}}, /no funding/],
        [{slowTrendGate: 'on'}, /slowTrendGate is not supported/],
        [{fundingFilter: 'on'}, /fundingFilter is not supported/],
        [{minRiskCostMultiple: 2}, /minRiskCostMultiple is not supported/],
        [{metaLabel: 'on'}, /metaLabel is not supported/],
        [{riskSizing: {}}, /riskSizing is not supported/],
        [{sizingMode: 'legacy'}, /'spec' only/],
        [{bogus: 1}, /Unknown config key bogus/],
        [{contextRules: 'old'}, /contextRules/],
    ])('refuses %j', (extra, message) => {
        expect(() => normaliseConfig(Object.assign(base(), extra))).toThrow(message);
    });

    test('a zero funding rate is accepted: it says nothing the run does not already do', () => {
        expect(() => normaliseConfig(Object.assign(base(), {broker: {fundingRate8h: 0}}))).not.toThrow();
    });
});

describe('what a run reads, records and refuses', () => {
    test('the trial input names every contract file by contract and hashes the contract list', () => {
        const cfg = normaliseConfig(config());
        const input = trialInput(cfg, 'h'.repeat(64), 'r', {family: 'f', purpose: 'p'});
        expect(Object.keys(input.data.files)).toEqual(fixture.names.map(n => `${n}/bars.csv`));
        expect(input.data.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(input.instrument).toBe('BTC-DATED');
        expect(input.costs.instrument_spec).toMatchObject({name: 'BTC-DATED', tickSize: 2.5, takerFee: 0.00035});
        expect(input.costs.broker.fundingRate8h).toBe(0);
        // the record carries the folder as a relative path, never the machine's
        expect(input.config.datedFutures.root).toBe('deribit');
    });

    test('a contract that was not fetched is named, with the command that fetches it', () => {
        const cfg = normaliseConfig(config({datedFutures: {root: path.join(dir, 'empty')}}));
        expect(() => trialInput(cfg, 'h'.repeat(64), 'r', {family: 'f', purpose: 'p'}))
            .toThrow(/Cannot read the manifest of BTC-\d+[A-Z]{3}\d\d.*npm run fetch:deribit -- --dated --from/);
    });

    test('a corrupt contract manifest is named, not a bare syntax error', () => {
        const bad = path.join(dir, 'bad');
        fs.mkdirSync(path.join(bad, fixture.names[0], '1'), {recursive: true});
        fs.writeFileSync(path.join(bad, fixture.names[0], '1', 'manifest.json'), '{"files": ');
        expect(() => trialInput(normaliseConfig(config({datedFutures: {root: bad}})), 'h'.repeat(64), 'r',
            {family: 'f', purpose: 'p'})).toThrow(new RegExp(`manifest of ${fixture.names[0]} is not valid JSON`));
    });

    test('the folder is stored relative to the repo, to the data root, or to its own parent', () => {
        const at = (folder, dataRoot) => portableConfig(normaliseConfig(config({datedFutures: {root: folder}})),
            dataRoot).datedFutures.root;
        expect(at('data/deribit')).toBe('data/deribit');
        expect(at(path.join(__dirname, '..', 'data', 'deribit'))).toBe('data/deribit');
        expect(at('/mnt/x/market/deribit', '/mnt/x')).toBe('market/deribit');
        expect(at('/mnt/x/market/deribit')).toBe('deribit');
        expect(at('/mnt/x/market/deribit', '/elsewhere')).toBe('/mnt/x/market/deribit');
    });

    test('a portfolio check refuses it', () => {
        expect(() => checkRun(normaliseConfig(config()), {trial: trial(), out: path.join(dir, 'runs')}))
            .toThrow(/not part of a portfolio/);
    });

    test('a range that touches the holdout is refused before a manifest is opened or a folder made', async () => {
        const out = path.join(dir, 'runs-holdout');
        const cfg = normaliseConfig(config({from: '2025-11-30', to: '2025-12-02'}));
        await expect(runFromConfig(cfg, {trial: trial(), out, runId: 'h'}))
            .rejects.toMatchObject({name: 'HoldoutError', code: 'HOLDOUT_LOCKED'});
        expect(fs.existsSync(path.join(out, 'h'))).toBe(false);
    });

    test('the loader gets the root and the range, and never the test-only options (#432)', async () => {
        const spy = jest.spyOn(dateddata, 'loadDatedSeries');
        try {
            const evalDir = fs.mkdtempSync(path.join(dir, 'eval-'));
            fs.writeFileSync(path.join(evalDir, 'holdout.json'), JSON.stringify({holdoutStart: '2099-01-01T00:00:00Z',
                holdoutEnd: null, frozenAt: '2026-12-02'}));
            await runFromConfig(normaliseConfig(config()), {trial: trial(), out: path.join(dir, 'runs-spy'),
                runId: 's', evalDir: evalDir});
            expect(spy).toHaveBeenCalled();
            for (const [options] of spy.mock.calls) {
                expect(Object.keys(options).sort()).toEqual(['from', 'root', 'to']);
                expect(options).not.toHaveProperty('evalDir');
                expect(options).not.toHaveProperty('loadBarsImpl');
            }
        } finally {
            spy.mockRestore();
        }
    });

    test('an evalDir with no holdout does not open the holdout to a dated run', async () => {
        const evalDir = fs.mkdtempSync(path.join(dir, 'eval-open-'));
        fs.writeFileSync(path.join(evalDir, 'holdout.json'), JSON.stringify({holdoutStart: '2099-01-01T00:00:00Z',
            holdoutEnd: null, frozenAt: '2026-12-02'}));
        // Control: that folder would let the range through
        expect(() => holdout.assertRangeAllowed({from: '2025-11-30', to: '2025-12-02', purpose: 'research'},
            {evalDir})).not.toThrow();
        const cfg = normaliseConfig(config({from: '2025-11-30', to: '2025-12-02'}));
        await expect(runFromConfig(cfg, {trial: trial(), out: path.join(dir, 'runs-open'), runId: 'o', evalDir}))
            .rejects.toMatchObject({name: 'HoldoutError'});
    });

    test('the series the report reads is the held contract\'s own prices', () => {
        const bars = datedRun.rawBars({root, from: Date.parse(fixture.from), to: Date.parse(fixture.to)});
        expect(bars.length).toBeGreaterThan(0);
        // the new contract trades 12.5 above the scenario's engine prices (which are the perpetual scenario times 5)
        const first = fixture.scenario.bars.find(b => b.time === fixture.scenario.replayFrom);
        expect(bars.time[0]).toBe(first.time);
        expect(bars.close[0]).toBe(first.close * 5 + fixture.basis);
    });
});
