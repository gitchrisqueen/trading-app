/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Stitched walk-forward scoring (issue #173, docs/eval-leaderboard.md, pre-registration section 4A): the doubled-cost
 * config and its re-derivation, the random entry stitched by seed for both entry models, the halts read from the
 * log, and the walk-forward score card that carries the doubled-cost trades and the baselines and that the leaderboard
 * binds to the ledger. Synthetic fixtures only: no market data, no holdout read.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const baselines = require('../src/backtest/baselines');
const costs2x = require('../src/backtest/costs2x');
const lb = require('../src/backtest/leaderboard');
const sc = require('../src/backtest/scorecard');
const riskReader = require('../src/backtest/riskbar-read');
const score = require('../src/backtest/score');
const st = require('../src/backtest/stitchedscore');
const trials = require('../src/backtest/trials');
const wft = require('../src/backtest/walkforward-trials');
const cardCli = require('../scripts/eval/card');
const fx = require('./fixtures/leaderboard');

const HOLDOUT_MS = Date.parse('2025-12-01T00:00:00.000Z');
const BASE = {instrument: 'BTC-PERPETUAL', venue: 'deribit', from: '2020-01-01T08:00:00.000Z',
    to: '2020-04-01T08:00:00.000Z', timeframes: {HTF: '1D'}, startingEquityBTC: 1, broker: {fillRule: 'trade_through',
        slippageTicks: 2, makerFee: 0.00015, takerFee: 0.00035, fundingRate8h: 0.0001}};

describe('the doubled-cost config', () => {
    test('fees and slippage are doubled, funding and everything else are not', () => {
        const d = costs2x.doubledConfig(BASE);
        expect(d.costs).toEqual({makerFee: 0.0003, takerFee: 0.0007, slippageTicks: 4});
        expect(d.config.broker).toEqual({fillRule: 'trade_through', slippageTicks: 4, makerFee: 0.0003,
            takerFee: 0.0007, fundingRate8h: 0.0001});
        expect(d.config).toMatchObject({from: BASE.from, to: BASE.to, instrument: 'BTC-PERPETUAL'});
        expect(BASE.broker.slippageTicks).toBe(2);                 // the base config is not changed
        expect(costs2x.doubledCostsCheck(BASE, d.config)).toMatchObject({ok: true});
    });

    test('a fee the config leaves to the instrument is written out, so the doubled config states what ran', () => {
        const d = costs2x.doubledConfig(Object.assign({}, BASE, {broker: {}}));
        expect(d.costs.slippageTicks).toBe(4);                      // the default 2 ticks, doubled
        expect(d.costs.makerFee).toBeGreaterThan(0);
        expect(d.config.broker.makerFee).toBe(d.costs.makerFee);
    });

    test('a config the baselines cannot read is refused with the reason', () => {
        expect(() => costs2x.doubledConfig(Object.assign({}, BASE, {venue: 'nowhere'}))).toThrow(/cannot be resolved/);
    });

    test.each([
        ['funding doubled too', (c) => { c.broker.fundingRate8h = 0.0002; },
            /fundingRate8h is 0.0002, expected 0.0001/],
        ['slippage not doubled', (c) => { c.broker.slippageTicks = 2; }, /slippageTicks is 2, expected 4/],
        ['the taker fee tripled', (c) => { c.broker.takerFee = 0.00105; }, /takerFee is 0.00105/],
        ['another fill rule', (c) => { c.broker.fillRule = 'touch'; }, /fillRule differs/],
        ['another window', (c) => { c.to = '2020-05-01T08:00:00.000Z'; }, /more than its costs/],
        ['another instrument setting', (c) => { c.timeframes = {HTF: '1H'}; }, /more than its costs/],
    ])('the re-derivation refuses %s', (label, change, detail) => {
        const second = costs2x.doubledConfig(BASE).config;
        change(second);
        const check = costs2x.doubledCostsCheck(BASE, second);
        expect(check.ok).toBe(false);
        expect(check.detail).toMatch(detail);
    });

    test('the family is its own, and a family too long for the ledger is refused', () => {
        expect(costs2x.costs2xFamily('gng-g1-zones-spec')).toBe('gng-g1-zones-spec-costs2x');
        expect(() => costs2x.costs2xFamily('f'.repeat(60))).toThrow(/too long/);
    });

    test('the purpose names the walk-forward, fold and candidate and parses back; a walk-forward\'s does not',
        () => {
        const input = {id: 'wf1', config12: 'abcdef012345', folds: 22, fold: 7, candidate: 'c03'};
        const purpose = costs2x.costs2xPurpose(input);
        expect(costs2x.parseCosts2xPurpose(purpose)).toEqual({id: 'wf1', config12: 'abcdef012345', fold: 7,
            folds: 22, candidate: 'c03'});
        // never read as a walk-forward trial, so a doubled run is never a training or test window of one
        expect(wft.parsePurpose(purpose)).toBeNull();
        expect(costs2x.parseCosts2xPurpose(costs2x.costs2xPurpose(Object.assign({}, input, {fold: 23}))))
            .toBeNull();
        expect(costs2x.parseCosts2xPurpose(costs2x.costs2xPurpose(Object.assign({}, input, {fold: 0}))))
            .toBeNull();
        expect(costs2x.parseCosts2xPurpose('costs2x of something else')).toBeNull();
        expect(costs2x.parseCosts2xPurpose(7)).toBeNull();
    });
});

describe('the doubled-cost output file', () => {
    const doubled = {run_id: 'f01-test-c01-costs2x', trial_id: 'tr_0123456789abcdef', ledger_sha256: 'a'.repeat(64)};
    const traded = costs2x.foldEntry({fold: 1, testFrom: '2020-05-01T08:00:00.000Z', testTo: '2020-08-01T08:00:00.000Z',
        selected: 'c01', sourceRunId: 'f01-test-c01', doubled});
    const flat = costs2x.foldEntry({fold: 2, testFrom: '2020-08-01T08:00:00.000Z', testTo: '2020-11-01T08:00:00.000Z',
        selected: null, sourceRunId: null, doubled: null});
    const build = () => costs2x.buildFile({id: 'gng-x-costs2x-a1', writer: 'gng-x-costs2x', costs: {makerFee: 0.0003,
        takerFee: 0.0007, slippageTicks: 4},
    walkForward: {id: 'wf1', config_sha256: 'a'.repeat(64), folds_sha256: 'b'.repeat(64)},
    folds: [{...traded}, {...flat}]});

    test('a traded fold names its test run and doubled run, a flat fold none, and the file reads back', () => {
        expect(traded).toMatchObject({flat: false, selected: 'c01', source_run_id: 'f01-test-c01', ...doubled});
        expect(flat).toMatchObject({flat: true, selected: null, source_run_id: null, run_id: null, trial_id: null,
            ledger_sha256: null});
        const file = build();
        expect(file.costs).toEqual({makerFee: 0.0003, takerFee: 0.0007, slippageTicks: 4, funding_doubled: false});
        expect(costs2x.parseFile(JSON.stringify(file))).toEqual(file);
    });

    test.each([
        ['another kind', (f) => { f.kind = 'wrong'; }, /not a version 1/],
        ['another version', (f) => { f.version = 2; }, /not a version 1/],
        ['a running status', (f) => { f.status = 'running'; }, /status must be done/],
        ['a numeric id', (f) => { f.id = 123; }, /no valid id or writer/],
        ['an unsafe id', (f) => { f.id = '../x'; }, /no valid id or writer/],
        ['no writer', (f) => { f.writer = ''; }, /no valid id or writer/],
        ['a numeric writer', (f) => { f.writer = 123; }, /no valid id or writer/],
        ['no walk-forward', (f) => { f.walkforward = null; }, /does not name its walk-forward/],
        ['a bad source id', (f) => { f.walkforward.id = '..'; }, /does not name its walk-forward/],
        ['a config hash array', (f) => { f.walkforward.config_sha256 = [f.walkforward.config_sha256]; },
            /does not name its walk-forward/],
        ['a bad config hash', (f) => { f.walkforward.config_sha256 = 'xyz'; }, /does not name its walk-forward/],
        ['a bad folds hash', (f) => { f.walkforward.folds_sha256 = 'xyz'; }, /does not name its walk-forward/],
        ['no costs', (f) => { f.costs = null; }, /funding_doubled must be false/],
        ['doubled funding', (f) => { f.costs.funding_doubled = true; }, /funding_doubled must be false/],
        ['an invalid fee', (f) => { f.costs.makerFee = '0.01'; }, /needs numeric makerFee/],
        ['no fold list', (f) => { f.folds = null; }, /must list folds/],
        ['an empty fold list', (f) => { f.folds = []; }, /must list folds/],
        ['a null fold', (f) => { f.folds[0] = null; }, /fold 1 is malformed/],
        ['a fold out of order', (f) => { f.folds[0].fold = 2; }, /fold 1 is malformed/],
        ['a bad start time', (f) => { f.folds[0].test_from = 'May'; }, /fold 1 is malformed/],
        ['a bad end time', (f) => { f.folds[0].test_to = 'May'; }, /fold 1 is malformed/],
        ['no flat flag', (f) => { delete f.folds[0].flat; }, /fold 1 is malformed/],
        ['a flat fold that holds a run', (f) => { f.folds[1].run_id = 'x'; }, /flat and must hold no run/],
        ...[['selected', 'bad'], ['source_run_id', '..'], ['run_id', '..'], ['trial_id', 'bad'],
            ['ledger_sha256', 'bad']].map(([key, value]) =>
            [`a bad ${key}`, (f) => { f.folds[0][key] = value; }, /does not name its test run and doubled run/]),
    ])('refused: %s', (label, change, message) => {
        const file = build();
        change(file);
        expect(() => costs2x.parseFile(JSON.stringify(file))).toThrow(message);
    });

    test('refused: not JSON', () => {
        expect(() => costs2x.parseFile('{')).toThrow(/not valid JSON/);
        expect(() => costs2x.parseFile('null')).toThrow(/not a version 1/);
    });
});

// ---------------------------------------------------------------------------------------------------------
// The stitched random entry
// ---------------------------------------------------------------------------------------------------------

const MINUTE = 60000;
const TICK = 0.5;

/** `n` 1-minute bars of a seeded walk around 10,000 (moves of up to 10 points, wicks up to 5). */
function makeBars(startMs, n, seed) {
    const {seededRandom} = require('../src/backtest/metrics');
    const r = seededRandom(seed);
    const bars = {time: [], open: [], high: [], low: [], close: [], length: n};
    let price = 10000;
    const tick = (x) => Math.round(x / TICK) * TICK;
    for (let i = 0; i < n; i++) {
        const open = price;
        const close = tick(open + (r() - 0.5) * 20);
        bars.time.push(startMs + i * MINUTE);
        bars.open.push(open);
        bars.close.push(close);
        bars.high.push(tick(Math.max(open, close) + r() * 5));
        bars.low.push(tick(Math.min(open, close) - r() * 5));
        price = close;
    }
    return bars;
}

const SETTINGS = baselines.costSettings({instrument: 'BTC-PERPETUAL', venue: 'deribit', broker: BASE.broker});
const trade = (side, r, extra = {}) => Object.assign({side, r_multiple: r, planned_entry: 10000,
    planned_stop: side === 'long' ? 9995 : 10005, planned_target: side === 'long' ? 10005 : 9995, open_at_end: false,
    holding_minutes: 30, entry_ms: 1, exit_ms: 2}, extra);

const rounded = (value) => JSON.parse(JSON.stringify(value, (k, v) => (typeof v === 'number' ?
    Number(v.toPrecision(9)) : v)));

describe('the random entry stitched by seed', () => {
    test('seed s is the total R over the total trades of seed s in every test run, not a mean of run means', () => {
        const perRun = [
            [{sumR: 3, n: 1}, {sumR: 0, n: 0}, {sumR: -1, n: 1}, {sumR: 0, n: 0}],
            [{sumR: 1, n: 3}, {sumR: 3, n: 1}, {sumR: 0, n: 0}, {sumR: 0, n: 0}],
        ];
        // seed 0: (3 + 1) / (1 + 3) = 1 (run means 3 and 1/3 would average to 1.667); seed 1: 3 / 1; seed 2: -1 / 1;
        // seed 3 placed no closed trade anywhere: no value, counted
        expect(st.stitchSeeds(perRun)).toEqual({values: [1, 3, -1], seeds_without_value: 1});
        expect(st.stitchSeeds([])).toEqual({values: [], seeds_without_value: 0});
    });

    const foldA = () => ({fold: 1, bars: makeBars(Date.UTC(2020, 0, 1), 600, 11), settings: SETTINGS,
        trades: [trade('long', 1), trade('short', -1), trade('long', 2)]});
    const foldB = () => ({fold: 2, bars: makeBars(Date.UTC(2020, 3, 1), 500, 12), settings: SETTINGS,
        trades: [trade('short', 0.5), trade('long', 1.5)]});

    test('both entry models, hand-stitched seed by seed over two test runs', () => {
        const folds = [foldA(), foldB()];
        const out = st.stitchedRandomEntry(folds, 4);
        const seeds = baselines.deriveSeeds(1, 4);
        for (const model of st.MODELS) {
            const expected = seeds.map((seed) => {
                let sumR = 0;
                let n = 0;
                for (const f of folds) {
                    const profile = baselines.strategyProfile(f.trades);
                    const ctx = baselines.buildContext({bars: f.bars, settings: f.settings,
                        maxHoldMinutes: profile.maxHoldMinutes, entryFill: model.entryFill});
                    for (const t of baselines.generateSeedTrades(ctx, profile, seed).trades) {
                        if (t.openAtEnd) continue;
                        sumR += t.r;
                        n++;
                    }
                }
                return n > 0 ? sumR / n : null;
            }).filter(v => v !== null);
            const block = out[model.key];
            expect(expected.length).toBeGreaterThan(0);
            expect(block).toMatchObject({entry_fill: model.entryFill, master_seed: 1, seeds_count: 4,
                seeds_with_value: expected.length, seeds_without_value: 4 - expected.length});
            // the same sums in another order differ in the last bit: compare to 9 significant digits
            expect(rounded(block.expectancy_r.distribution))
                .toEqual(rounded(baselines.summariseDistribution(expected)));
        }
        // the two models differ: the entry-cost bound pays no entry cost, so its trades are better
        expect(out.entry_cost_bound.expectancy_r.distribution.mean)
            .toBeGreaterThan(out.random_entry.expectancy_r.distribution.mean);
    });

    test('deterministic: the same folds give the same figures, and a different fold set gives different ones', () => {
        const a = st.stitchedRandomEntry([foldA(), foldB()], 4);
        expect(JSON.stringify(st.stitchedRandomEntry([foldA(), foldB()], 4))).toBe(JSON.stringify(a));
        expect(JSON.stringify(st.stitchedRandomEntry([foldA()], 4))).not.toBe(JSON.stringify(a));
    });

    test('a test run with no trade to match adds nothing, and the default is 1,000 seeds from master seed 1', () => {
        const empty = {fold: 3, bars: makeBars(Date.UTC(2020, 6, 1), 100, 13), settings: SETTINGS, trades: []};
        expect(st.randomEntryOfRun(Object.assign({entryFill: 'market', seeds: [1]}, empty))).toBeNull();
        expect(JSON.stringify(st.stitchedRandomEntry([foldA(), empty], 3)))
            .toBe(JSON.stringify(st.stitchedRandomEntry([foldA()], 3)));
        const one = st.stitchedRandomEntry([{fold: 1, bars: makeBars(Date.UTC(2020, 0, 1), 200, 14),
            settings: SETTINGS, trades: [trade('long', 1)]}]);
        expect(one.random_entry).toMatchObject({seeds_count: 1000, master_seed: 1});
        expect(st.SEEDS).toBe(1000);
        expect(st.MASTER_SEED).toBe(1);
    });
});

describe('the halts in a walk-forward log', () => {
    const risk = (limit, action) => `[TradingLogic.js] RISK LIMIT | ${limit} | measured: 15.2% | threshold: 15.0% | ` +
        `action: ${action}`;
    const LOG = [
        '[walkforward] fold 1/3 train c01', risk('drawdown', 'halt (entries refused, resting entries cancelled)'),
        '[walkforward] fold 1/3 test with c01', risk('daily-loss', 'pause entries until 2020-01-02T08:00:00.000Z'),
        '[walkforward] fold 2/3 no selectable candidate: flat',
        '[walkforward] fold 3/3 train c01', '[walkforward] fold 3/3 test with c01',
        risk('handler-errors', 'halt (entries refused, resting entries cancelled)'),
    ].join('\n');

    test('a halt belongs to the window of the nearest fold line; pauses are not halts', () => {
        expect(st.parseHalts(LOG)).toEqual([{fold: 1, role: 'train', limit: 'drawdown'},
            {fold: 3, role: 'test', limit: 'handler-errors'}]);
        expect(st.testHalts(LOG)).toEqual([{fold: 3, limit: 'handler-errors'}]);
        expect(st.testHalts('')).toEqual([]);
    });

    test('a halt in a flat window is a window of its own, never a test window', () => {
        const log = ['[walkforward] fold 2/3 no selectable candidate: flat',
            risk('kill-switch', 'halt (x)')].join('\n');
        expect(st.parseHalts(log)).toEqual([{fold: 2, role: 'flat', limit: 'kill-switch'}]);
        expect(st.testHalts(log)).toEqual([]);
    });

    test('a stuck-handler halt anywhere is an infrastructure stop, not a result to score', () => {
        const log = ['[walkforward] fold 1/3 train c01', risk('stuck-handler', 'halt (x)')].join('\n');
        expect(() => st.testHalts(log)).toThrow(/infrastructure stop/);
    });

    test('a halt before any fold line cannot be placed and the log is refused', () => {
        expect(() => st.testHalts(risk('drawdown', 'halt (x)'))).toThrow(/before any fold line/);
    });
});

// ---------------------------------------------------------------------------------------------------------
// The walk-forward card with the doubled-cost run and the baselines
// ---------------------------------------------------------------------------------------------------------

let root;
let counter = 0;

beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stitched-'));
});

afterAll(() => {
    fs.rmSync(root, {recursive: true, force: true});
});

function fresh(options = {costs2x: true}) {
    counter++;
    const dir = path.join(root, `case-${counter}`);
    fs.mkdirSync(dir, {recursive: true});
    const built = fx.buildLedger(dir, options);
    return Object.assign({dir}, built, {rows: fx.rowsByRun(built.trialsDir)});
}

let shared = null;
const sharedLedger = () => {
    if (!shared) shared = fresh();
    return Object.assign({}, shared);
};

const mean = (trades) => trades.reduce((s, t) => s + t.r_multiple, 0) / trades.length;

/** The stitched evidence a card carries, as `stitchedEvidence` builds it, from the fixture ledger. */
function evidence(f, o = {}) {
    const t = [f.rows.get('f01-test-c01'), f.rows.get('f02-test-c01')];
    const d = [f.rows.get('f01-test-c01-costs2x'), f.rows.get('f02-test-c01-costs2x')];
    const own = f.trades.t1.concat(f.trades.t2);
    return {
        costs2x: {id: 'costs2x-a1', family: 'wf-test-costs2x', folds: [1, 2].map(k => ({fold: k,
            trial_id: d[k - 1].trial_id, run_id: d[k - 1].run_id, trades: sc.toCardTrades(f.trades[`d${k}`])}))},
        baselines: Object.assign({id: 'score-a1', sha256: fx.sha256('stitched-baselines'), seeds_count: 1000,
            master_seed: 1, strategy_trades: 60, strategy_expectancy_r: mean(own), random_entry_p95: 0.05,
            random_entry_p95_ci95: [0.04, 0.06], entry_cost_bound_p95: 0.1, entry_cost_bound_p95_ci95: [0.09, 0.11],
            folds: [1, 2].map(k => ({fold: k, trial_id: t[k - 1].trial_id, run_id: t[k - 1].run_id,
                ledger_sha256: t[k - 1].ledger_sha256, trades: 30}))}, o.baselines),
        halts: o.halts || {log_sha256: fx.sha256('log'), test_halts: []},
        writer_checks: (o.checks || lb.WF_REQUIRED_WRITER_CHECKS).map(name => ({name, ok: o.failing !== name})),
    };
}

function wfCard(f, ev) {
    const wf = wft.groupWalkForwards(trials.summaryTable(trials.buildTrials(trials.loadLedgers(f.trialsDir))))
        .find(w => w.id === 'wf1');
    const tests = wf.rows.filter(r => r.walk_forward.role === 'test');
    return sc.buildWalkForwardCard({wf, folds: tests.map(row => ({fold: row.walk_forward.fold, row,
        trades: row.run_id === 'f01-test-c01' ? f.trades.t1 : f.trades.t2})), evidence: ev});
}

const reseal = (card) => {
    const c = JSON.parse(JSON.stringify(card));
    c.card_sha256 = lb.cardHash(c);
    return c;
};
const asFile = (card) => ({file: sc.cardFileName(card), text: JSON.stringify(lb.sortKeys(card), null, 2) + '\n'});

function board(f, file) {
    return lb.buildLeaderboard({view: trials.loadLedgers(f.trialsDir), cards: [file], holdoutStartMs: HOLDOUT_MS,
        holdoutStart: '2025-12-01T00:00:00.000Z'});
}

const entryOf = (b) => b.entries.find(e => e.kind === 'walk_forward');
const floorOf = (e, name) => e.score.floors.find(x => x.name === name);

describe('a walk-forward card that carries the doubled-cost run and the baselines', () => {
    test('verifies against the ledger, and the two floors read its evidence', () => {
        const f = sharedLedger();
        const e = entryOf(board(f, asFile(wfCard(f, evidence(f)))));
        expect(e.card.status).toBe('verified');
        expect(e.score.checks_failed).toEqual([]);
        expect(floorOf(e, 'costs_doubled')).toMatchObject({pass: true, comparison: '>='});
        expect(floorOf(e, 'costs_doubled').value).toBeGreaterThan(0);
        const a7 = floorOf(e, 'random_entry_baseline');
        expect(a7).toMatchObject({pass: true, threshold: 0.05, threshold_entry_cost_bound: 0.1});
        expect(a7.value).toBeCloseTo(mean(f.trades.t1.concat(f.trades.t2)), 9);
        // the weak floors of 60 trades still fail: the card does not make a result promotable by itself
        expect(floorOf(e, 'min_trades').pass).toBe(false);
    });

    test('without the evidence both floors fail closed; with it they pass: the flip needs the evidence', () => {
        const f = sharedLedger();
        const without = entryOf(board(f, asFile(wfCard(f))));
        expect(floorOf(without, 'costs_doubled')).toMatchObject({pass: false});
        expect(floorOf(without, 'random_entry_baseline')).toMatchObject({pass: false});
        const costsOnly = entryOf(board(f, asFile(wfCard(f, {costs2x: evidence(f).costs2x}))));
        expect(floorOf(costsOnly, 'costs_doubled').pass).toBe(true);
        expect(floorOf(costsOnly, 'random_entry_baseline').pass).toBe(false);
        expect(costsOnly.score.checks_failed).toEqual(expect.arrayContaining(['writer_halt_log_read']));
        const ev = evidence(f);
        const baselinesOnly = entryOf(board(f, asFile(wfCard(f, {baselines: ev.baselines, halts: ev.halts,
            writer_checks: ev.writer_checks}))));
        expect(floorOf(baselinesOnly, 'costs_doubled').pass).toBe(false);
        expect(floorOf(baselinesOnly, 'random_entry_baseline').pass).toBe(true);
    });

    test.each([
        ['the primary model 95th percentile above the strategy', {random_entry_p95: 0.9}, 'primary'],
        ['the entry-cost bound 95th percentile above the strategy', {entry_cost_bound_p95: 0.9}, 'bound'],
        ['no entry-cost bound percentile', {entry_cost_bound_p95: null}, 'no bound'],
        ['no primary percentile', {random_entry_p95: null}, 'no primary'],
        ['fewer than 1,000 seeds', {seeds_count: 999}, 'seeds'],
        ['a chosen master seed', {master_seed: 7}, 'seed'],
        ['a strategy figure that is not the scored sample', {strategy_expectancy_r: 0.99}, 'sample'],
    ])('A7 fails for %s', (label, change) => {
        const f = sharedLedger();
        const e = entryOf(board(f, asFile(wfCard(f, evidence(f, {baselines: change})))));
        expect(e.card.status).toBe('verified');
        expect(floorOf(e, 'random_entry_baseline').pass).toBe(false);
    });

    test('A6 fails when the doubled-cost score is below 0, and the other floors do not move', () => {
        const losing = fresh({costs2x: true, costs2xMean: -1.5});
        const e = entryOf(board(losing, asFile(wfCard(losing, evidence(losing)))));
        expect(e.card.status).toBe('verified');
        expect(floorOf(e, 'costs_doubled')).toMatchObject({pass: false});
        expect(floorOf(e, 'costs_doubled').value).toBeLessThan(0);
        expect(floorOf(e, 'random_entry_baseline').pass).toBe(true);
    });

    test('doubled-cost R values that are not the ledger\'s are refused, so a losing run cannot pass as a win', () => {
        const f = sharedLedger();
        const card = JSON.parse(JSON.stringify(wfCard(f, evidence(f))));
        card.costs2x.folds.forEach((x) => { x.trades = x.trades.map(t => [t[0], t[1], t[2] + 3]); });
        const b = board(f, asFile(reseal(card)));
        expect(b.refused_cards[0].reason).toMatch(/doubled-cost trades of fold 1 do not match the ledger/);
    });

    test('the writer\'s checks are required, present and passed', () => {
        const f = sharedLedger();
        const missing = lb.WF_REQUIRED_WRITER_CHECKS.filter(n => n !== 'halt_log_read');
        let e = entryOf(board(f, asFile(wfCard(f, evidence(f, {checks: missing})))));
        expect(e.score.checks_failed).toEqual(['writer_halt_log_read']);
        e = entryOf(board(f, asFile(wfCard(f, evidence(f, {failing: 'costs2x_bars_loaded'})))));
        expect(e.score.checks_failed).toEqual(['writer_costs2x_bars_loaded']);
        e = entryOf(board(f, asFile(wfCard(f, evidence(f, {checks: lb.WF_REQUIRED_WRITER_CHECKS.concat(['extra'])})))));
        expect(e.score.checks_failed).toEqual([]);
        e = entryOf(board(f, asFile(wfCard(f, evidence(f, {checks: lb.WF_REQUIRED_WRITER_CHECKS.concat(['extra']),
            failing: 'extra'})))));
        expect(e.score.checks_failed).toEqual(['writer_extra']);
        const bad = wfCard(f, evidence(f));
        bad.writer_checks = [{name: 5}];
        expect(board(f, asFile(reseal(bad))).refused_cards[0].reason).toMatch(/writer_checks is not a list/);
    });

    test('a halt in a test window fails the drawdown floor with its limit and fold', () => {
        const f = sharedLedger();
        const halts = {log_sha256: fx.sha256('log'), test_halts: [{fold: 2, limit: 'drawdown'}]};
        const e = entryOf(board(f, asFile(wfCard(f, evidence(f, {halts})))));
        expect(e.card.status).toBe('verified');
        expect(floorOf(e, 'max_drawdown').pass).toBe(false);
        const noHalt = entryOf(board(f, asFile(wfCard(f, evidence(f)))));
        expect(floorOf(noHalt, 'max_drawdown').value).toBe(floorOf(e, 'max_drawdown').value);
    });

    test('the doubled-cost config is re-derived: funding doubled, another commit and other data fail', () => {
        const cases = [
            [{costs2xBroker: Object.assign({}, fx.DOUBLED)}, /fundingRate8h is 0.0002, expected 0.0001/],
            [{costs2xBroker: Object.assign({}, fx.WF_DOUBLED, {slippageTicks: 1})}, /slippageTicks is 1, expected 2/],
            [{costs2xGit: {commit: 'b'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [],
                dirty_sha256: null}}, /another code commit/],
            [{costs2xDataSha: fx.sha256('other data')}, /the data hashes differ/],
        ];
        for (const [options, detail] of cases) {
            const f = fresh(Object.assign({costs2x: true}, options));
            const e = entryOf(board(f, asFile(wfCard(f, evidence(f)))));
            expect(e.card.status).toBe('verified');
            expect(e.score.checks_failed).toEqual(['costs2x_config_rederived']);
            expect(e.promotion.promoted).toBe(false);
            const detailText = lb.verifyCard(sc.cardFileName(wfCard(f, evidence(f))), asFile(wfCard(f, evidence(f)))
                .text, ctxOf(f));
            expect(detailText.scored.checks.find(c => c.name === 'costs2x_config_rederived').detail).toMatch(detail);
        }
    });

    const refusals = [
        ['a doubled-cost family that is not the walk-forward\'s', (c) => { c.costs2x.family = 'wf-test'; },
            /does not name the walk-forward's doubled-cost family/],
        ['costs2x with no folds list', (c) => { c.costs2x.folds = null; }, /does not name the walk-forward's/],
        ['a doubled-cost fold missing', (c) => { c.costs2x.folds.pop(); }, /costs2x has 1 fold\(s\); the ledger has 2/],
        ['a doubled-cost fold named twice', (c) => { c.costs2x.folds[1] = c.costs2x.folds[0]; },
            /costs2x fold 1 is not a fold of walk-forward wf1 that traded, listed once/],
        ['a doubled-cost fold the walk-forward does not have', (c) => { c.costs2x.folds[1].fold = 9; },
            /costs2x fold 9 is not a fold/],
        ['a fold that is not an object', (c) => { c.costs2x.folds[1] = 5; }, /costs2x fold 5 is not a fold/],
        ['a doubled-cost trial the ledger does not hold', (c) => {
            c.costs2x.folds[0].trial_id = 'tr_' + '0'.repeat(16);
        },
            /fold 1 is not a finished trial of wf-test-costs2x with that run id/],
        ['a trial of another family as the doubled run', (c, f) => {
            c.costs2x.folds[0].trial_id = f.rows.get('f01-train-c01').trial_id;
            c.costs2x.folds[0].run_id = 'f01-train-c01';
        }, /fold 1 is not a finished trial of wf-test-costs2x/],
        ['a doubled-cost run id that is not the ledger\'s', (c) => { c.costs2x.folds[0].run_id = 'other'; },
            /fold 1 is not a finished trial of wf-test-costs2x with that run id/],
        ['the doubled trial of another fold', (c) => {
            const [a, b] = c.costs2x.folds;
            [a.trial_id, b.trial_id] = [b.trial_id, a.trial_id];
            [a.run_id, b.run_id] = [b.run_id, a.run_id];
        }, /not recorded for this walk-forward, fold and selected candidate/],
        ['doubled-cost trades that are not the ledger\'s', (c) => { c.costs2x.folds[0].trades[0][2] += 1; },
            /the doubled-cost trades of fold 1 do not match the ledger's record/],
        ['doubled-cost trades that are not a list', (c) => { c.costs2x.folds[0].trades = 'x'; },
            /costs2x.folds\[1\].trades is not a list of trades/],
        ['baselines without a hash', (c) => { delete c.baselines.sha256; }, /not a stitched random-entry record/],
        ['baselines with no folds list', (c) => { c.baselines.folds = 5; }, /not a stitched random-entry record/],
        ['a baselines fold missing', (c) => { c.baselines.folds.pop(); },
            /baselines has 1 fold\(s\); the ledger has 2/],
        ['a baselines fold that is not an object', (c) => { c.baselines.folds[1] = 5; },
            /baselines fold 5 was not made from its test trial/],
        ['a baselines fold named twice', (c) => { c.baselines.folds[1] = c.baselines.folds[0]; },
            /baselines fold 1 was not made from its test trial/],
        ['baselines made from another test trial', (c, f) => {
            c.baselines.folds[0].trial_id = f.rows.get('f02-test-c01').trial_id;
        }, /baselines fold 1 was not made from its test trial/],
        ['baselines made from another trade ledger', (c) => { c.baselines.folds[0].ledger_sha256 = 'a'.repeat(64); },
            /baselines fold 1 was not made from its test trial/],
        ['baselines with another run id', (c) => { c.baselines.folds[1].run_id = 'x'; },
            /baselines fold 2 was not made from its test trial/],
        ['baselines that matched another trade count', (c) => { c.baselines.folds[0].trades = 29; },
            /baselines fold 1 matched 29 trade\(s\); the card's trades for that fold give 30/],
        ['a baselines figure that is not a number', (c) => { c.baselines.random_entry_p95 = '0.05'; },
            /figure that is not a number or null/],
        ['a baselines interval that is not numbers', (c) => { c.baselines.entry_cost_bound_p95_ci95 = ['a']; },
            /figure that is not a number or null/],
        ['halts that are not a list', (c) => { c.halts.test_halts = 'none'; }, /halts is not/],
        ['halts without the log hash', (c) => { c.halts.log_sha256 = 'x'; }, /halts is not/],
        ['a stuck-handler halt on a card', (c) => { c.halts.test_halts = [{fold: 1, limit: 'stuck-handler'}]; },
            /halts is not/],
    ];

    test.each(refusals)('refused: %s', (label, change, reason) => {
        const f = sharedLedger();
        const card = JSON.parse(JSON.stringify(wfCard(f, evidence(f))));
        change(card, f);
        const file = asFile(reseal(card));
        const b = board(f, file);
        expect(b.refused_cards).toEqual([{file: file.file, reason: expect.stringMatching(reason)}]);
        expect(b.entries.some(e => e.card.status === 'verified')).toBe(false);
        expect(b.entries.every(e => !e.promotion.promoted)).toBe(true);
    });

    test('a hand-edited card is refused by its hash', () => {
        const f = sharedLedger();
        const card = JSON.parse(JSON.stringify(wfCard(f, evidence(f))));
        card.baselines.random_entry_p95 = -1;
        expect(board(f, asFile(card)).refused_cards[0].reason).toMatch(/edited by hand/);
    });

    test('a failed doubled-cost trial cannot be the fold\'s doubled run', () => {
        const f = fresh({costs2x: true});
        fx.writeTrial(f.trialsDir, {i: 40, family: 'wf-test-costs2x', key: 'c01', runId: 'f02-test-c01-costs2x-again',
            from: '2021-04-01T08:00:00.000Z', to: '2021-07-01T08:00:00.000Z', broker: fx.WF_DOUBLED, trades: null,
            purpose: costs2x.costs2xPurpose({id: 'wf1', config12: 'abcdef012345', folds: 2, fold: 2,
                candidate: 'c01'})});
        const rows = fx.rowsByRun(f.trialsDir);
        const card = JSON.parse(JSON.stringify(wfCard(f, evidence(f))));
        card.costs2x.folds[1].trial_id = rows.get('f02-test-c01-costs2x-again').trial_id;
        card.costs2x.folds[1].run_id = 'f02-test-c01-costs2x-again';
        const b = board(f, asFile(reseal(card)));
        expect(b.refused_cards[0].reason).toMatch(/fold 2 is not a finished trial of wf-test-costs2x/);
    });
});

/** The verification context of a ledger folder, as buildLeaderboard makes it. */
function ctxOf(f) {
    const view = trials.loadLedgers(f.trialsDir);
    const list = trials.buildTrials(view);
    const rows = trials.summaryTable(list);
    const walkForwards = wft.groupWalkForwards(rows);
    const walkForwardTrials = new Set();
    for (const w of walkForwards) for (const r of w.rows) walkForwardTrials.add(r.trial_id);
    return {trialsById: new Map(list.map(t => [t.trial_id, t])), rowsById: new Map(rows.map(r => [r.trial_id, r])),
        walkForwards, walkForwardTrials, holdoutStartMs: HOLDOUT_MS};
}

// ---------------------------------------------------------------------------------------------------------
// Writing the card from the two command folders
// ---------------------------------------------------------------------------------------------------------

describe('the card writer reads the two command folders', () => {
    beforeEach(() => {
        // These fixtures exercise card assembly without run files. The command integration tests use the real reader.
        jest.spyOn(riskReader, 'readWalkForward').mockReturnValue({});
        jest.spyOn(riskReader, 'readWalkForwardCosts2x').mockReturnValue({missing: null});
    });

    afterEach(() => jest.restoreAllMocks());
    const FOLDS = [{fold: 1, from: '2021-01-01T08:00:00.000Z', to: '2021-04-01T08:00:00.000Z'},
        {fold: 2, from: '2021-04-01T08:00:00.000Z', to: '2021-07-01T08:00:00.000Z'}];

    /** costs2x/ and score/ folders for the fixture walk-forward, as the two commands leave them. */
    function folders(f, o = {}) {
        counter++;
        const base = path.join(root, `folders-${counter}`);
        const wfDir = path.join(base, 'wf1');
        const c2Dir = path.join(wfDir, 'costs2x', 'costs2x-a1');
        const scDir = path.join(base, 'score');
        fs.mkdirSync(c2Dir, {recursive: true});
        fs.mkdirSync(scDir, {recursive: true});
        const folds = FOLDS.map((w) => {
            const test = f.rows.get(`f0${w.fold}-test-c01`);
            const d = f.rows.get(`f0${w.fold}-test-c01-costs2x`);
            return costs2x.foldEntry({fold: w.fold, testFrom: w.from, testTo: w.to, selected: 'c01',
                sourceRunId: test.run_id, doubled: {run_id: d.run_id,
                    trial_id: d.trial_id, ledger_sha256: d.ledger_sha256}});
        });
        const c2Text = JSON.stringify(costs2x.buildFile({id: 'costs2x-a1', writer: 'w-costs2x', costs: {
            makerFee: 0.0002, takerFee: 0.0006, slippageTicks: 2}, walkForward: {id: 'wf1',
            config_sha256: 'a'.repeat(64), folds_sha256: 'b'.repeat(64)}, folds}));
        fs.writeFileSync(path.join(c2Dir, 'costs2x.json'), o.c2Text || c2Text);
        const ev = evidence(f);
        const b = ev.baselines;
        const model = (p95) => ({expectancy_r: {distribution: {p95, p95_ci95: [p95 - 0.01, p95 + 0.01]}}});
        const baselinesText = JSON.stringify({version: 1, id: 'score-a1', seeds_count: 1000, master_seed: 1,
            strategy: {trades: b.strategy_trades, expectancy_r: b.strategy_expectancy_r}, folds: b.folds,
            random_entry: model(0.05), entry_cost_bound: model(0.1)});
        fs.writeFileSync(path.join(scDir, 'stitched-baselines.json'), baselinesText);
        const inputs = Object.assign({walk_forward_id: 'wf1', walk_forward_family: 'wf-test',
            walk_forward_config12: 'abcdef012345', baselines_sha256: fx.sha256(baselinesText),
            costs2x_sha256: fx.sha256(o.c2Text || c2Text), log_sha256: fx.sha256('log'), test_halts: []}, o.inputs);
        fs.writeFileSync(path.join(scDir, 'score.json'), o.scoreText || JSON.stringify({kind: 'walk_forward_stitched',
            inputs, checks: lb.WF_REQUIRED_WRITER_CHECKS.map(name => ({name, ok: true, detail: null})),
            ...o.scoreExtra}));
        return {c2Dir, scDir, wfDir};
    }

    const loader = (f) => (dir) => ({trades: {'f01-test-c01': f.trades.t1, 'f02-test-c01': f.trades.t2,
        'f01-test-c01-costs2x': f.trades.d1, 'f02-test-c01-costs2x': f.trades.d2}[path.basename(dir)],
    check: {name: 'bars_loaded', ok: true, detail: null}});

    const read = (f, dirs, extra) => sc.readWalkForwardCard(dirs.wfDir, Object.assign({
        trialsDir: f.trialsDir, loadTrades: loader(f), config12: 'abcdef012345', scoreDir: dirs.scDir,
        costs2xDir: dirs.c2Dir}, extra));

    test('the card carries the doubled-cost trades, the figures, the halts and the checks, and verifies', () => {
        const f = sharedLedger();
        const card = read(f, folders(f));
        expect(card.costs2x).toMatchObject({id: 'costs2x-a1', family: 'wf-test-costs2x'});
        expect(card.costs2x.folds.map(x => [x.fold, x.run_id, x.trades.length])).toEqual([
            [1, 'f01-test-c01-costs2x', 30], [2, 'f02-test-c01-costs2x', 30]]);
        expect(card.baselines).toMatchObject({seeds_count: 1000, master_seed: 1, strategy_trades: 60,
            random_entry_p95: 0.05, entry_cost_bound_p95: 0.1});
        expect(card.baselines.folds.map(x => [x.fold, x.trades])).toEqual([[1, 30], [2, 30]]);
        expect(card.halts).toEqual({log_sha256: fx.sha256('log'), test_halts: []});
        expect(card.writer_checks.map(c => c.name)).toEqual(lb.WF_REQUIRED_WRITER_CHECKS.slice().sort());
        const halted = read(f, folders(f, {inputs: {test_halts: [{fold: 2, limit: 'drawdown', role: 'test'}]}}));
        expect(halted.halts.test_halts).toEqual([{fold: 2, limit: 'drawdown'}]);
        const e = entryOf(board(f, asFile(card)));
        expect(e.card.status).toBe('verified');
        expect(e.score.checks_failed).toEqual([]);
        expect(floorOf(e, 'costs_doubled').pass).toBe(true);
        expect(floorOf(e, 'random_entry_baseline').pass).toBe(true);
    });

    test('the card command takes --score and --costs2x together and writes the same card', () => {
        const f = sharedLedger();
        const dirs = folders(f);
        const cards = path.join(root, `cli-${++counter}`);
        const lines = [];
        expect(cardCli.run(['--walkforward', dirs.wfDir, '--cards', cards, '--trials', f.trialsDir,
            '--config', 'abcdef012345', '--score', dirs.scDir, '--costs2x', dirs.c2Dir], (l) => lines.push(l),
        {loadTrades: loader(f)})).toBe(0);
        expect(lines[0]).toMatch(/^Wrote eval\/cards\/wf_[0-9a-f]{16}\.json/);
        const written = JSON.parse(fs.readFileSync(path.join(cards, fs.readdirSync(cards)[0]), 'utf8'));
        expect(written.costs2x.family).toBe('wf-test-costs2x');
        for (const argv of [['--walkforward', 'w', '--score', 's'], ['--walkforward', 'w', '--costs2x', 'c'],
            ['r', '--score', 's', '--costs2x', 'c']]) {
            expect(() => cardCli.parseArgs(argv)).toThrow(/--score and --costs2x go together and need --walkforward/);
        }
    });

    test('only one of the two folders is refused', () => {
        const f = sharedLedger();
        const dirs = folders(f);
        expect(() => read(f, {scDir: dirs.scDir, wfDir: dirs.wfDir})).toThrow(/--score and --costs2x go together/);
        expect(() => read(f, {c2Dir: dirs.c2Dir, wfDir: dirs.wfDir})).toThrow(/--score and --costs2x go together/);
    });

    test.each([
        ['score.json of another walk-forward', {inputs: {walk_forward_id: 'wf2'}}, null,
            /not made from this walk-forward/],
        ['score.json of another family', {inputs: {walk_forward_family: 'other'}}, null,
            /not made from this walk-forward/],
        ['score.json of another config', {inputs: {walk_forward_config12: '0'.repeat(12)}}, null,
            /not made from this walk-forward/],
        ['score.json of another kind', {scoreExtra: {kind: 'run'}}, null, /not made from this walk-forward/],
        ['a score.json that is JSON null', {scoreText: 'null'}, null, /not made from this walk-forward/],
        ['a score.json with no inputs', {scoreText: '{"kind": "walk_forward_stitched"}'}, null,
            /not made from this walk-forward/],
        ['baselines changed after scoring', {inputs: {baselines_sha256: 'x'}}, null,
            /stitched-baselines.json changed since score.json/],
        ['costs2x.json changed after scoring', {inputs: {costs2x_sha256: 'x'}}, null,
            /costs2x.json changed since score.json/],
    ])('refused: %s', (label, o, unused, message) => {
        const f = sharedLedger();
        expect(() => read(f, folders(f, o))).toThrow(message);
    });

    test('a missing doubled-cost file is refused', () => {
        const f = sharedLedger();
        const dirs = folders(f);
        expect(() => read(f, dirs, {costs2xDir: path.join(dirs.c2Dir, 'missing.json')}))
            .toThrow(/the doubled-cost file .* does not exist/);
    });

    test.each([
        ['an unknown trial', {trial_id: 'tr_' + '0'.repeat(16)}],
        ['a different run id', {run_id: 'another-run'}],
    ])('the card refuses a doubled-cost fold naming %s', (label, change) => {
        const f = sharedLedger();
        const dirs = folders(f);
        const file = path.join(dirs.c2Dir, 'costs2x.json');
        const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
        Object.assign(doc.folds[0], change);
        const again = folders(f, {c2Text: JSON.stringify(doc)});
        expect(() => read(f, again)).toThrow(/doubled-cost trial .* of fold 1 is not a finished trial/);
    });

    test('a doubled-cost run id that leaves its folder is refused', () => {
        const f = sharedLedger();
        const dirs = folders(f);
        const doc = JSON.parse(fs.readFileSync(path.join(dirs.c2Dir, 'costs2x.json'), 'utf8'));
        doc.folds[0].run_id = '..';
        expect(() => read(f, folders(f, {c2Text: JSON.stringify(doc)}))).toThrow(/does not name its test run/);
    });

    test('missing values in the baselines file become nulls, never invented', () => {
        const f = sharedLedger();
        const dirs = folders(f);
        fs.writeFileSync(path.join(dirs.scDir, 'stitched-baselines.json'), '{"id": "x"}');
        const scoreFile = path.join(dirs.scDir, 'score.json');
        const doc = JSON.parse(fs.readFileSync(scoreFile, 'utf8'));
        doc.inputs.baselines_sha256 = fx.sha256('{"id": "x"}');
        delete doc.inputs.test_halts;
        delete doc.checks;
        fs.writeFileSync(scoreFile, JSON.stringify(doc));
        const card = read(f, dirs);
        expect(card.baselines).toMatchObject({seeds_count: null, master_seed: null, strategy_trades: null,
            strategy_expectancy_r: null, random_entry_p95: null, random_entry_p95_ci95: null,
            entry_cost_bound_p95: null, entry_cost_bound_p95_ci95: null, folds: []});
        expect(card.halts.test_halts).toEqual([]);
        expect(card.writer_checks).toEqual([]);
    });

    test('bars that could not be read for a doubled-cost run stop the writer', () => {
        const f = sharedLedger();
        const bad = (dir) => (path.basename(dir).endsWith('-costs2x') ? {trades: [], check: {ok: false,
            detail: 'the 1-minute bars could not be read'}} : loader(f)(dir));
        expect(() => read(f, folders(f), {loadTrades: bad}))
            .toThrow(/doubled-cost run f01-test-c01-costs2x: the 1-minute bars/);
    });
});

describe('the unchanged parts of the score', () => {
    test('a single run\'s baselines carry no entry-cost bound: the primary model alone decides, as before', () => {
        const trades = fx.makeTrades(150, fx.FROM, fx.TO, 0.4, 31);
        const base = {random_entry: {expectancy_r: {distribution: {p95: 0.05, p95_ci95: [0.04, 0.06]}},
            seeds_count: 1000, master_seed: 1}, strategy: {trades: 150, expectancy_r: mean(trades)}};
        const periods = [{from_ms: Date.parse(fx.FROM), to_ms: Date.parse(fx.TO)}];
        const floor = (b) => score.scoreRun({trades, outOfSample: periods, baselines: b}).floors
            .find(x => x.name === 'random_entry_baseline');
        expect(floor(base)).toMatchObject({pass: true});
        const withBound = (bound) => Object.assign({}, base, {entry_cost_bound: bound});
        const bound = (p95) => ({expectancy_r: {distribution: {p95, p95_ci95: null}}, seeds_count: 1000,
            master_seed: 1});
        expect(floor(withBound(bound(0.1)))).toMatchObject({pass: true, threshold_entry_cost_bound: 0.1});
        expect(floor(withBound(bound(5)))).toMatchObject({pass: false});
        expect(floor(withBound(null)).detail).toMatch(/no entry-cost-bound 95th percentile/);
        expect(floor(withBound(Object.assign(bound(0.1), {seeds_count: 10}))).detail)
            .toMatch(/^entry-cost bound: the baselines use 10 random seeds/);
        expect(floor(withBound(Object.assign(bound(0.1), {master_seed: 2}))).detail)
            .toMatch(/^entry-cost bound: the baselines use master seed 2/);
    });

    test('no halts is the default, and a halt names its limit and fold', () => {
        const trades = fx.makeTrades(150, fx.FROM, fx.TO, 0.4, 32);
        const periods = [{from_ms: Date.parse(fx.FROM), to_ms: Date.parse(fx.TO)}];
        const floor = (halts) => score.scoreRun({trades, outOfSample: periods, halts}).floors
            .find(x => x.name === 'max_drawdown');
        expect(floor(undefined).detail).toMatch(/max drawdown at 1% risk per trade/);
        expect(floor([])).toMatchObject({pass: true});
        expect(floor([{fold: 4, limit: 'drawdown'}, {fold: 9, limit: 'failed-closes'}])).toMatchObject({pass: false,
            detail: 'halted by drawdown (fold 4), failed-closes (fold 9)'});
    });

    test('a ruined account still says so', () => {
        const trades = fx.makeTrades(150, fx.FROM, fx.TO, -3, 33);
        const periods = [{from_ms: Date.parse(fx.FROM), to_ms: Date.parse(fx.TO)}];
        const f = score.scoreRun({trades, outOfSample: periods}).floors.find(x => x.name === 'max_drawdown');
        expect(f.pass).toBe(false);
    });
});

describe('the scoring command\'s arguments', () => {
    const cmd = require('../scripts/eval/stitched-score');
    const full = ['wf', '--costs2x', 'c', '--log', 'l.log', '--id', 'x', '--writer', 'w'];

    test('parse the folder and every option; there is no option for seeds, thresholds or costs', () => {
        expect(cmd.parseArgs(full.concat(['--out', 'o', '--config', 'abcdef012345']))).toEqual({walkForward: 'wf',
            costs2xDir: 'c', log: 'l.log', id: 'x', writer: 'w', out: 'o', config12: 'abcdef012345'});
        expect(cmd.parseArgs(full).out).toBe('stitched-score');
        for (const flag of ['--seeds', '--seed', '--threshold', '--oos']) {
            expect(() => cmd.parseArgs(full.concat([flag, '5']))).toThrow(new RegExp(`Unknown argument ${flag}`));
        }
        expect(() => cmd.parseArgs(['a', 'b'])).toThrow(/Only one walk-forward folder/);
        expect(cmd.parseArgs(['-h']).help).toBe(true);
    });

    test('help prints the usage; a missing argument, a bad id or config, an unreadable log are refused', () => {
        const lines = [];
        expect(cmd.main(['--help'], (l) => lines.push(l))).toBe(0);
        expect(lines[0]).toMatch(/^Usage: node scripts\/eval\/stitched-score.js/);
        for (const drop of ['--costs2x', '--log', '--id', '--writer']) {
            const argv = full.slice();
            argv.splice(argv.indexOf(drop), 2);
            expect(() => cmd.main(argv, () => {})).toThrow(/Usage/);
        }
        expect(() => cmd.main([], () => {})).toThrow(/Usage/);
        expect(() => cmd.main(full.map(a => (a === 'x' ? '.x' : a)), () => {})).toThrow(/--id may hold only/);
        expect(() => cmd.main(full.concat(['--config', 'xyz']), () => {})).toThrow(/--config takes/);
        const out = path.join(os.tmpdir(), `stitched-out-${process.pid}`);
        expect(() => cmd.main(full.concat(['--out', out]), () => {}))
            .toThrow(/The walk-forward log l.log cannot be read/);
    });
});

describe('the pieces of the scoring that the folders do not reach', () => {
    test('several folds\' checks of one name are one check: ok only if every fold\'s is, first failure kept',
        () => {
        const merged = st.mergeChecks([
            [{name: 'a', ok: true, detail: null}, {name: 'b', ok: false, detail: 'b1'}],
            [{name: 'a', ok: false, detail: 'a2'}, {name: 'b', ok: true, detail: null}],
            [{name: 'a', ok: false, detail: 'a3'}, {name: 'b', ok: false, detail: 'b3'}],
        ]);
        expect(merged).toEqual([{name: 'a', ok: false, detail: 'a2'}, {name: 'b', ok: false, detail: 'b1'}]);
        expect(st.mergeChecks([[{name: 'c', ok: true, detail: 'x'}], [{name: 'c', ok: true}]]))
            .toEqual([{name: 'c', ok: true, detail: null}]);
    });

    test('a folder name from the ledger that leaves its folder is refused', () => {
        expect(st.folderOf('/runs', 'f01-test-c01', 'a run id')).toBe(path.join('/runs', 'f01-test-c01'));
        for (const bad of ['..', '../x', 'a/b', '', 5, null]) {
            expect(() => st.folderOf('/runs', bad, 'a test run id')).toThrow(/a test run id .* is not a folder name/);
        }
    });

    test('a walk-forward that is incomplete, ambiguous or only flat is not scored, and says why', () => {
        const f = fresh({costs2x: true});
        const {windowPurpose} = require('../src/backtest/walkforward');
        const base = {family: 'wf-test', key: 'c01', trades: [], from: '2020-01-01T08:00:00.000Z',
            to: '2021-01-01T08:00:00.000Z'};
        // the same id with another config and only one of its two training windows: incomplete
        fx.writeTrial(f.trialsDir, Object.assign({i: 31, runId: 'g01-train-c01', writer: 'w3', purpose: windowPurpose(
            {candidates: [{}]}, '1'.repeat(64), 'wf1', 2, 1, 'train', 'c01')}, base));
        // a walk-forward of one fold that was flat: it has no test window to score
        fx.writeTrial(f.trialsDir, Object.assign({i: 32, runId: 'h01-train-c01', writer: 'w4', family: 'wf-flat',
            purpose: windowPurpose({candidates: [{}]}, '2'.repeat(64), 'wf-flat', 1, 1, 'train', 'c01')},
        Object.assign({}, base, {family: 'wf-flat'})));
        const opts = {logText: '', id: 'x', writer: 'w', trialsDir: f.trialsDir, reference: null};
        const dirs = path.join(root, `partial-${++counter}`);
        expect(() => st.scoreWalkForwardFolders(path.join(dirs, 'wf1'), dirs, opts))
            .toThrow(/2 walk-forwards in the ledger have the id wf1: pass --config/);
        expect(() => st.scoreWalkForwardFolders(path.join(dirs, 'wf1'), dirs, Object.assign({config12: '111111111111'},
            opts))).toThrow(/is incomplete: only a complete walk-forward is scored/);
        expect(() => st.scoreWalkForwardFolders(path.join(dirs, 'wf-flat'), dirs, opts))
            .toThrow(/test windows of walk-forward wf-flat cannot be read \(no_test_trials\)/);
    });
});

describe('the criteria of section 4A from a verdict', () => {
    const periods = [{from_ms: Date.parse(fx.FROM), to_ms: Date.parse(fx.TO)}];
    const verdict = (mean) => score.scoreRun({trades: fx.makeTrades(150, fx.FROM, fx.TO, mean, 41),
        outOfSample: periods});

    test('A1 is the score above 0 and A2 to A7 are the six floors, in that order', () => {
        const list = st.criteria(verdict(0.6));
        expect(list.map(c => c.id)).toEqual(['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']);
        expect(list[0]).toMatchObject({name: 'profit_score', pass: true, threshold: 0, comparison: '>'});
        expect(list[0].value).toBeGreaterThan(0);
        expect(list[1]).toMatchObject({name: 'min_trades', pass: true, value: 150, threshold: 100});
        expect(list[5]).toMatchObject({name: 'costs_doubled', pass: false, detail: 'no 2x-cost run supplied'});
        expect(list[6]).toMatchObject({name: 'random_entry_baseline', pass: false});
        expect(st.criteria(verdict(-0.6))[0]).toMatchObject({pass: false});
        const none = score.scoreRun({trades: [], outOfSample: periods});
        expect(st.criteria(none)[0]).toMatchObject({pass: false, value: null});
    });

    test('a floor with no detail is null, never undefined', () => {
        const trades = fx.makeTrades(150, fx.FROM, fx.TO, 0.6, 41);
        const mean = trades.reduce((a, t) => a + t.r_multiple, 0) / trades.length;
        const v = score.scoreRun({trades, outOfSample: periods, baselines: {random_entry: {expectancy_r: {
            distribution: {p95: 0, p95_ci95: null}}, seeds_count: 1000, master_seed: 1},
        strategy: {trades: 150, expectancy_r: mean}}});
        expect(st.criteria(v)[6]).toMatchObject({pass: true, detail: null});
    });

    test('with another seed count the figures are computed for it, and the floor says it is too few', () => {
        const f = fresh({costs2x: true});
        expect(f.rows.size).toBeGreaterThan(0);
        const one = st.stitchedRandomEntry([{fold: 1, bars: makeBars(Date.UTC(2020, 0, 1), 200, 15),
            settings: SETTINGS, trades: [trade('long', 1)]}], 7);
        expect(one.random_entry).toMatchObject({seeds_count: 7});
        const floor = score.scoreRun({trades: fx.makeTrades(150, fx.FROM, fx.TO, 0.6, 41), outOfSample: periods,
            baselines: {random_entry: one.random_entry, entry_cost_bound: one.entry_cost_bound,
                strategy: {trades: 150, expectancy_r: 0}}}).floors.find(x => x.name === 'random_entry_baseline');
        expect(floor.pass).toBe(false);
    });
});

describe('a flat fold in the doubled-cost file', () => {
    test('it matches a flat fold of the walk-forward and needs no doubled run', () => {
        const from = Date.UTC(2020, 4, 1, 8);
        const to = Date.UTC(2020, 7, 1, 8);
        const iso = (ms) => new Date(ms).toISOString();
        const source = {id: 'wf1', config_sha256: 'a'.repeat(64), folds_sha256: 'b'.repeat(64)};
        const file = costs2x.parseFile(JSON.stringify(costs2x.buildFile({id: 'c', writer: 'w', costs: {
            makerFee: 0.0003, takerFee: 0.0007, slippageTicks: 4}, walkForward: source,
        folds: [costs2x.foldEntry({fold: 1, testFrom: iso(from), testTo: iso(to), selected: null,
            sourceRunId: null, doubled: null})]})));
        const wf = {id: 'wf1', family: 'gng-x', config12: 'abcdef012345', folds: 1};
        expect(st.bindCosts2xFile(file, wf, [{fold: 1, from_ms: from, to_ms: to, trial: null}], [], source)).toBe(file);
        expect(() => st.bindCosts2xFile(file, wf, [{fold: 1, from_ms: from, to_ms: to + 1, trial: null}], [], source))
            .toThrow(/does not match the walk-forward's window/);
    });
});
