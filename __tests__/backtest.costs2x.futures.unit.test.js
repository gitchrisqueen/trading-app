/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * The doubled-cost re-run of a CME futures walk-forward (issue #473; docs/go-no-go/preregistration-futures.md,
 * section 5): the doubled config (fee per contract and slippage ticks doubled, nothing else changed), the check that a
 * doubled run is exactly that, the output file, and a synthetic ES walk-forward folder taken through the real doubled-
 * cost command and the futures scoring. Synthetic fixtures only; no network, no real CME data.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const costs2x = require('../src/backtest/costs2x');
const score = require('../src/backtest/score');
const baselines = require('../src/backtest/baselines');
const F = require('../src/backtest/futuresscore');
const {twinMismatch} = require('../src/backtest/riskbar-read');
const {configHash, windowPurpose} = require('../src/backtest/walkforward');
const {normaliseConfig, runFromConfig} = require('../scripts/backtest/run');
const costsCommand = require('../scripts/backtest/walkforward-costs2x');
const {TIMEFRAMES} = require('./fixtures/backtest-scenario');
const {makeStore} = require('./fixtures/records-store');
const {ZONE_LINE_EXITS} = require('./fixtures/harness');
const {writeCmeScenario} = require('./fixtures/cme-scenario');

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const MINUTE = 60000;
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const futures = (root, fee, ticks, extra = {}) => Object.assign({instrument: `${root}-DATED`, venue: 'cme',
    cmeFutures: {dataset: 'data/cme', root, feePerSideUsd: fee},
    broker: {fillRule: 'trade_through', sameBarMode: 'pessimistic', restingGapFill: 'limit', slippageTicks: ticks},
    startingEquity: 1000000, timeframes: 'daily', family: 'fsd', purpose: 'x'}, extra);

describe('the doubled config of a futures run', () => {
    test.each([['ES', 2.30, 4.60], ['NQ', 2.30, 4.60], ['GC', 2.55, 5.10]])(
        '%s: %s USD and 2 ticks become %s USD and 4 ticks, and nothing else changes', (root, fee, doubled) => {
            const base = futures(root, fee, 2);
            const out = costs2x.doubledConfig(base);
            expect(out.costs).toEqual({feePerSideUsd: doubled, slippageTicks: 4});
            expect(out.config.cmeFutures).toEqual({dataset: 'data/cme', root, feePerSideUsd: doubled});
            expect(out.config.broker).toEqual(Object.assign({}, base.broker, {slippageTicks: 4}));
            const rest = (c) => Object.assign({}, c, {cmeFutures: undefined, broker: undefined});
            expect(rest(out.config)).toEqual(rest(base));
            expect(base.cmeFutures.feePerSideUsd).toBe(fee);                    // the base config is not touched
        });

    test('the doubled config is the one the check accepts, and the check names what is wrong', () => {
        const base = futures('ES', 2.30, 2);
        const good = costs2x.doubledConfig(base).config;
        expect(costs2x.doubledCostsCheck(base, good)).toMatchObject({ok: true, detail: null});
        const feeOnly = Object.assign({}, good, {broker: base.broker});
        expect(costs2x.doubledCostsCheck(base, feeOnly).detail).toMatch(/slippageTicks is 2, expected 4/);
        const slipOnly = Object.assign({}, good, {cmeFutures: base.cmeFutures});
        expect(costs2x.doubledCostsCheck(base, slipOnly).detail).toMatch(/feePerSideUsd is 2.3, expected 4.6/);
        const other = Object.assign({}, good, {from: '2020-01-01'});
        expect(costs2x.doubledCostsCheck(base, other).detail).toMatch(/more than its costs/);
        const root = Object.assign({}, good, {cmeFutures: Object.assign({}, good.cmeFutures, {dataset: 'elsewhere'})});
        expect(costs2x.doubledCostsCheck(base, root).ok).toBe(false);
        const fill = Object.assign({}, good, {broker: Object.assign({}, good.broker, {fillRule: 'touch'})});
        expect(costs2x.doubledCostsCheck(base, fill).detail).toMatch(/fillRule differs/);
        expect(score.costsDoubledCheck(base, base, 1, 1).ok).toBe(true);
    });

    test('a futures config with no stated fee or slippage is refused by name', () => {
        const noFee = futures('ES', 2.30, 2);
        delete noFee.cmeFutures.feePerSideUsd;
        expect(() => costs2x.doubledConfig(noFee)).toThrow(/cmeFutures.feePerSideUsd/);
        expect(() => costs2x.doubledConfig(futures('ES', 2.30, undefined))).toThrow(/broker.slippageTicks/);
    });

    test('a BTC config is doubled as before: maker, taker and slippage, no futures key', () => {
        const btc = {instrument: 'BTC-PERPETUAL', venue: 'deribit', broker: {makerFee: 0.0001, takerFee: 0.0003,
            slippageTicks: 2}};
        const out = costs2x.doubledConfig(btc);
        expect(out.costs).toEqual({makerFee: 0.0002, takerFee: 0.0006, slippageTicks: 4});
        expect(out.config.cmeFutures).toBeUndefined();
        expect(costs2x.doubledCostsCheck(btc, out.config).ok).toBe(true);
    });

    test('the twin of a single futures run is checked the same way (the risk-based bar)', () => {
        const base = futures('GC', 2.55, 2);
        expect(twinMismatch(base, costs2x.doubledConfig(base).config)).toBeNull();
        expect(twinMismatch(base, base)).toMatch(/feePerSideUsd is 2.55, not twice 2.55/);
        const slip = Object.assign({}, costs2x.doubledConfig(base).config, {cmeFutures: base.cmeFutures});
        expect(twinMismatch(base, slip)).toMatch(/feePerSideUsd/);
        const other = Object.assign({}, costs2x.doubledConfig(base).config, {startingEquity: 5});
        expect(twinMismatch(base, other)).toMatch(/differs from the run's in more than/);
    });
});

describe('the doubled-cost output file of a futures walk-forward', () => {
    const source = {id: 'wf', config_sha256: 'a'.repeat(64), folds_sha256: 'b'.repeat(64)};
    const flat = {fold: 1, testFrom: '2021-01-01T00:00:00.000Z', testTo: '2021-04-01T00:00:00.000Z', selected: null,
        sourceRunId: null, doubled: null};

    test('records the doubled fee and slippage, and funding_doubled false', () => {
        const file = costs2x.buildFile({id: 'c', writer: 'w', walkForward: source,
            costs: {feePerSideUsd: 4.6, slippageTicks: 4}, folds: [costs2x.foldEntry(flat)]});
        expect(file.costs).toEqual({feePerSideUsd: 4.6, slippageTicks: 4, funding_doubled: false});
        expect(costs2x.parseFile(JSON.stringify(file)).costs.feePerSideUsd).toBe(4.6);
    });

    test('a BTC file keeps its maker, taker and slippage', () => {
        const file = costs2x.buildFile({id: 'c', writer: 'w', walkForward: source,
            costs: {makerFee: 0.0002, takerFee: 0.0006, slippageTicks: 4}, folds: [costs2x.foldEntry(flat)]});
        expect(file.costs).toEqual({makerFee: 0.0002, takerFee: 0.0006, slippageTicks: 4, funding_doubled: false});
        expect(Object.keys(costs2x.parseFile(JSON.stringify(file)).costs)).not.toContain('feePerSideUsd');
    });

    test('a file with neither kind of cost, or a non-number one, is refused', () => {
        const make = (costs) => JSON.stringify(costs2x.buildFile({id: 'c', writer: 'w', walkForward: source, costs,
            folds: [costs2x.foldEntry(flat)]}));
        expect(() => costs2x.parseFile(make({feePerSideUsd: 'x', slippageTicks: 4}))).toThrow(/needs numeric/);
        expect(() => costs2x.parseFile(make({feePerSideUsd: 4.6}))).toThrow(/needs numeric/);
        expect(() => costs2x.parseFile(make({slippageTicks: 4}))).toThrow(/needs numeric/);
    });

    test('a walk-forward whose every fold was flat: all_flat, every fold flat, no fee or slippage named', () => {
        const folds = [costs2x.foldEntry(flat), costs2x.foldEntry(Object.assign({}, flat, {fold: 2,
            testFrom: '2021-04-01T00:00:00.000Z', testTo: '2021-07-01T00:00:00.000Z'}))];
        const file = costs2x.buildFile({id: 'c', writer: 'w', walkForward: source, costs: null, folds});
        expect(file).toMatchObject({all_flat: true, costs: {funding_doubled: false}, status: 'done'});
        expect(Object.keys(file)).toEqual(['kind', 'version', 'id', 'writer', 'status', 'walkforward', 'all_flat',
            'costs', 'folds']);
        expect(costs2x.parseFile(JSON.stringify(file)).folds.every(f => f.flat && f.run_id === null)).toBe(true);
        // A file with a traded fold has no all_flat field at all
        expect(Object.keys(costs2x.buildFile({id: 'c', writer: 'w', walkForward: source,
            costs: {feePerSideUsd: 4.6, slippageTicks: 4}, folds}))).not.toContain('all_flat');
    });

    test('an all_flat file that lists a traded fold, names a cost, or holds another all_flat value is refused', () => {
        const traded = {fold: 1, test_from: '2021-01-01T00:00:00.000Z', test_to: '2021-04-01T00:00:00.000Z',
            flat: false, selected: 'c01', source_run_id: 'f01-test-c01', run_id: 'f01-test-c01-costs2x',
            trial_id: 'tr_0000000000000001', ledger_sha256: 'c'.repeat(64)};
        const file = costs2x.buildFile({id: 'c', writer: 'w', walkForward: source, costs: null,
            folds: [costs2x.foldEntry(flat)]});
        const edit = (change) => {
            const doc = JSON.parse(JSON.stringify(file));
            change(doc);
            return JSON.stringify(doc);
        };
        expect(() => costs2x.parseFile(edit(d => { d.folds = [traded]; })))
            .toThrow(/says all_flat but lists a fold that is not flat/);
        expect(() => costs2x.parseFile(edit(d => { d.costs.feePerSideUsd = 4.6; })))
            .toThrow(/is all_flat and must name no fee or slippage/);
        expect(() => costs2x.parseFile(edit(d => { d.all_flat = false; })))
            .toThrow(/all_flat, when present, must be true/);
        expect(() => costs2x.parseFile(edit(d => { d.costs.funding_doubled = true; })))
            .toThrow(/funding_doubled must be false/);
        // Without all_flat, the file needs its costs as before
        expect(() => costs2x.parseFile(edit(d => { delete d.all_flat; }))).toThrow(/needs numeric/);
    });
});

describe('a futures walk-forward through the doubled-cost command and the futures scoring', () => {
    let dir;
    let fixture;
    let trialsDir;
    let wfDir;
    let logFile;
    let scenarioEnd;
    let printed;

    const iso = (ms) => new Date(ms).toISOString();
    const config = (from, to) => normaliseConfig(Object.assign({cmeFutures: {dataset: fixture.dataset, root: 'ES',
        feePerSideUsd: 2.30}, from: iso(from), to: iso(to), timeframes: TIMEFRAMES,
    broker: {fillRule: 'trade_through', sameBarMode: 'pessimistic', restingGapFill: 'limit', slippageTicks: 2},
    startingEquity: 1000000, contextRules: 'legacy'}, ZONE_LINE_EXITS));
    const trialFor = (purpose) => ({family: 'fsd-es-int', purpose, writer: 'w1', trialsDir, git: CLEAN_GIT});

    beforeAll(async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        // A synthetic private records store (issue #572): the fsd- trials and outputs live there
        dir = makeStore(fs.mkdtempSync(path.join(os.tmpdir(), 'costs2x-futures-')));
        trialsDir = path.join(dir, 'trials');
        fixture = writeCmeScenario(path.join(dir, 'cme'), {closeDates: ['2024-01-10']});
        const replayFrom = fixture.scenario.replayFrom;
        // The test window runs past the scenario's trade date close (16:00 CT, 22:00 UTC), so it holds a daily point
        scenarioEnd = Date.UTC(2024, 0, 10, 23);
        const split = replayFrom + 2 * MINUTE;
        wfDir = path.join(dir, 'walkforward', 'wf-fut');
        const runs = path.join(wfDir, 'runs');
        fs.mkdirSync(runs, {recursive: true});
        const purpose = (role) => windowPurpose({candidates: [{}]}, 'abcdef012345'.padEnd(64, '0'), 'wf-fut', 1, 1,
            role, 'c01');
        await runFromConfig(config(replayFrom, split), {out: runs, runId: 'f01-train-c01',
            trial: trialFor(purpose('train'))});
        await runFromConfig(config(split, scenarioEnd), {out: runs, runId: 'f01-test-c01',
            trial: trialFor(purpose('test'))});
        const wfConfig = {base: config(split, scenarioEnd)};
        const folds = [{fold: 1, test_from: iso(split), test_to: iso(scenarioEnd), flat: false, selected: 'c01',
            test: {run_id: 'f01-test-c01'}}];
        for (const [name, value] of Object.entries({config: wfConfig, folds,
            metrics: {config_sha256: configHash(wfConfig)}, progress: {status: 'done'}})) {
            fs.writeFileSync(path.join(wfDir, `${name}.json`), JSON.stringify(value, null, 2) + '\n');
        }
        logFile = path.join(dir, 'walkforward.log');
        fs.writeFileSync(logFile, '[walkforward] fold 1/1 train c01\n[walkforward] fold 1/1 test with c01\n');
        printed = [];
        expect(await costsCommand.main([wfDir, '--id', 'c2x', '--writer', 'w2', '--records-dir', dir],
            {trial: {trialsDir, git: CLEAN_GIT}, print: (m) => printed.push(m)})).toBe(0);
    }, 180000);

    afterAll(() => {
        console.warn.mockRestore();
        fs.rmSync(dir, {recursive: true, force: true});
    });

    const doubledDir = () => path.join(wfDir, 'costs2x', 'c2x');

    test('the command doubles the fee and the slippage, says so, and records them in costs2x.json', () => {
        expect(printed.join('\n')).toMatch(/Fee and slippage doubled: 4.6 USD per contract per side, 4 ticks/);
        const file = readJson(path.join(doubledDir(), 'costs2x.json'));
        expect(file.costs).toEqual({feePerSideUsd: 4.6, slippageTicks: 4, funding_doubled: false});
        expect(file.folds[0]).toMatchObject({flat: false, selected: 'c01', source_run_id: 'f01-test-c01',
            run_id: 'f01-test-c01-costs2x'});
    });

    test('the doubled run is the test run with only the fee and the slippage doubled', () => {
        const a = readJson(path.join(wfDir, 'runs', 'f01-test-c01', 'manifest.json'));
        const b = readJson(path.join(doubledDir(), 'runs', 'f01-test-c01-costs2x', 'manifest.json'));
        expect(b.config.cmeFutures).toEqual(Object.assign({}, a.config.cmeFutures, {feePerSideUsd: 4.6}));
        expect(b.config.broker).toEqual(Object.assign({}, a.config.broker, {slippageTicks: 4}));
        expect(costs2x.doubledCostsCheck(a.config, b.config).ok).toBe(true);
        const fills = readJson(path.join(doubledDir(), 'runs', 'f01-test-c01-costs2x', 'ledger.json'))
            .filter(e => e.type === 'fill');
        for (const f of fills) expect(f.fee).toBeCloseTo(4.6 * f.amount / 50, 9);
        const base = readJson(path.join(wfDir, 'runs', 'f01-test-c01', 'ledger.json'))
            .filter(e => e.type === 'fill');
        expect(fills).toHaveLength(base.length);
        expect(fills[0].price).toBeCloseTo(base[0].price, 9);        // a resting entry fills at its limit: no slippage
    });

    test('a doubled run whose fee was not doubled fails the check the scoring reads', () => {
        const a = readJson(path.join(wfDir, 'runs', 'f01-test-c01', 'manifest.json'));
        expect(costs2x.doubledCostsCheck(a.config, a.config)).toMatchObject({ok: false});
    });

    test('the baselines of the test run are made on its futures settings', () => {
        const doc = baselines.computeBaselines(path.join(wfDir, 'runs', 'f01-test-c01'), {seeds: 10});
        expect(doc.settings).toMatchObject({linear: true, feePerSideUsd: 2.30, slippageTicks: 2});
        const dbl = baselines.computeBaselines(path.join(doubledDir(), 'runs', 'f01-test-c01-costs2x'), {seeds: 10});
        expect(dbl.settings).toMatchObject({linear: true, feePerSideUsd: 4.6, slippageTicks: 4});
    });

    test('the six cells score through the futures scoring and the doubled costs are accepted', () => {
        const KEYS = F.CELLS.map(c => c.key);
        const specs = KEYS.map(cell => ({cell, walkForward: wfDir, costs2x: doubledDir(), log: logFile}));
        const r = F.scoreFuturesCells(specs, {trialsDir, reference: null, seeds: 20});
        expect(r.pooled.checks).toEqual([]);                  // the doubled-cost config check held in every cell
        expect(r.status).not.toBe('input_error');
        const a6 = r.pooled.criteria.find(c => c.id === 'A6');
        const a7 = r.pooled.criteria.find(c => c.id === 'A7');
        expect(a6.detail || '').not.toMatch(/not computable/);
        expect(a7.value).not.toBeNull();
        expect(a7.detail).toMatch(/the baselines use 20 random seeds/);
        expect(r.pooled.criteria.map(c => c.id)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'B1', 'B2',
            'B3', 'C1', 'C2', 'C3', 'C4']);
        expect(r.inputs['es-daily']).toMatchObject({costs2x_id: 'c2x', costs2x_writer: 'w2'});
    }, 240000);
});
