/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

/*
 * Tests for the walk-forward runner (issue #60): fold arithmetic, selection from training results only, stitching,
 * the candidate cap and the holdout refusal. The window runner is a stub that returns synthetic trade logs, so no
 * engine and no data are needed; the engine adapter has its own test (backtest.walkforward-command.unit.test.js).
 */

const fs = require('fs');
const path = require('path');
const wf = require('../src/backtest/walkforward');
const {HoldoutError, loadConfig} = require('../src/backtest/holdout');
const {RUN_CONFIG_KEYS} = require('../scripts/backtest/run');

const HOUR_MS = 3600 * 1000;
const BOUNDARY = loadConfig().holdoutStartMs;

function raw(extra = {}) {
    return Object.assign({
        family: 'wf-test', purpose: 'unit test', base: {data: {manifest: 'm.json'}},
        from: '2022-01-01', to: '2024-01-01', trainMonths: 12, testMonths: 3, minTrainTrades: 5,
        selection: 'expectancy_r',
        candidates: [{exitPlan: 'plan1'}, {exitPlan: 'plan2'}],
    }, extra);
}

const norm = (extra) => wf.normaliseConfig(raw(extra));
const monthsBetween = (a, b) => (new Date(b).getUTCFullYear() - new Date(a).getUTCFullYear()) * 12 +
    new Date(b).getUTCMonth() - new Date(a).getUTCMonth();

describe('fold arithmetic', () => {
    test('the holdout boundary in the repo is what these tests assume', () => {
        expect(new Date(BOUNDARY).toISOString()).toBe('2025-12-01T00:00:00.000Z');
    });

    test('anchored: 12 months of training, 3 of testing, edges at the 08:00 UTC daily-bar boundary', () => {
        const folds = wf.buildFolds(norm({to: '2023-06-01'}));
        // Fold 2 would test to 2023-07-01 08:00, past the research end, so there is one fold
        expect(folds.map(f => [f.train_from, f.train_to, f.test_from, f.test_to])).toEqual([[
            '2022-01-01T08:00:00.000Z', '2023-01-01T08:00:00.000Z', '2023-01-01T08:00:00.000Z',
            '2023-04-01T08:00:00.000Z']]);
    });

    test('anchored folds keep the start, grow the training window and step by the test length', () => {
        const folds = wf.buildFolds(norm());
        // A fourth fold would test to 2024-01-01 08:00, after the research end of 2024-01-01 00:00
        expect(folds.map(f => f.fold)).toEqual([1, 2, 3]);
        expect(new Set(folds.map(f => f.train_from))).toEqual(new Set(['2022-01-01T08:00:00.000Z']));
        expect(folds.map(f => f.train_to)).toEqual(['2023-01-01T08:00:00.000Z', '2023-04-01T08:00:00.000Z',
            '2023-07-01T08:00:00.000Z']);
        expect(folds.map(f => f.test_from)).toEqual(folds.map(f => f.train_to));
        expect(folds.map(f => f.test_to)).toEqual(['2023-04-01T08:00:00.000Z', '2023-07-01T08:00:00.000Z',
            '2023-10-01T08:00:00.000Z']);
    });

    test('rolling folds keep the training window at its length and slide by the test length', () => {
        const folds = wf.buildFolds(norm({to: '2024-06-01', mode: 'rolling', trainMonths: 6, testMonths: 2}));
        expect(folds).toHaveLength(11);
        expect(folds[0].train_from).toBe('2022-01-01T08:00:00.000Z');
        expect(folds[1].train_from).toBe('2022-03-01T08:00:00.000Z');
        for (const f of folds) {
            expect(monthsBetween(f.train_from, f.train_to)).toBe(6);
            expect(monthsBetween(f.test_from, f.test_to)).toBe(2);
        }
    });

    test('month edges: a year end and a leap February are calendar edges, not 30-day steps', () => {
        const folds = wf.buildFolds(norm({from: '2023-12-01', to: '2024-06-01', trainMonths: 2, testMonths: 1}));
        expect(folds[0]).toMatchObject({train_from: '2023-12-01T08:00:00.000Z', train_to: '2024-02-01T08:00:00.000Z',
            test_from: '2024-02-01T08:00:00.000Z', test_to: '2024-03-01T08:00:00.000Z'});
        expect((folds[0].test_to_ms - folds[0].test_from_ms) / (24 * HOUR_MS)).toBe(29);      // 2024 is a leap year
        expect((folds[1].test_to_ms - folds[1].test_from_ms) / (24 * HOUR_MS)).toBe(31);      // March
    });

    test('every edge sits on the daily bar boundary the data uses (08:00 UTC on Deribit)', () => {
        for (const f of wf.buildFolds(norm())) {
            for (const ms of [f.train_from_ms, f.train_to_ms, f.test_from_ms, f.test_to_ms]) {
                expect(ms % (24 * HOUR_MS)).toBe(8 * HOUR_MS);
            }
        }
    });

    test('with no `to`, the research end is the holdout start and the last fold ends at or before it', () => {
        const config = norm({from: '2018-09-01', to: undefined});
        expect(config.to).toBe('2025-12-01T00:00:00.000Z');
        const folds = wf.buildFolds(config);
        const last = folds[folds.length - 1];
        expect(folds).toHaveLength(24);
        expect(last.test_to).toBe('2025-09-01T08:00:00.000Z');
        expect(last.test_to_ms).toBeLessThanOrEqual(BOUNDARY);
        // the next fold would end at 2025-12-01 08:00, which is inside the holdout
        expect(Date.UTC(2025, 11, 1) + 8 * HOUR_MS).toBeGreaterThan(BOUNDARY);
        for (const f of folds) {
            expect(f.train_to_ms).toBeLessThanOrEqual(BOUNDARY);
            expect(f.test_to_ms).toBeLessThanOrEqual(BOUNDARY);
        }
    });

    test.each([
        ['anchored', 12, 3], ['anchored', 6, 1], ['rolling', 12, 3], ['rolling', 4, 4], ['rolling', 1, 1],
    ])('no fold overlaps its own training window, and test windows never overlap (%s %i/%i)', (mode, tr, te) => {
        const folds = wf.buildFolds(norm({from: '2019-01-01', to: '2025-12-01', mode, trainMonths: tr,
            testMonths: te}));
        expect(folds.length).toBeGreaterThan(3);
        folds.forEach((f, i) => {
            expect(f.train_from_ms).toBeLessThan(f.train_to_ms);
            expect(f.train_to_ms).toBe(f.test_from_ms);                   // adjacent: no overlap, no gap
            expect(f.test_from_ms).toBeLessThan(f.test_to_ms);
            expect(f.test_to_ms).toBeLessThanOrEqual(BOUNDARY);
            if (i > 0) {
                expect(f.test_from_ms).toBe(folds[i - 1].test_to_ms);     // the step is the test length
                expect(f.test_from_ms).toBeGreaterThanOrEqual(folds[i - 1].test_to_ms);
            }
        });
    });

    test('the fold table prints a row per fold with dates and the run counts, and runs nothing', () => {
        const config = norm();
        const text = wf.formatFoldTable(config, wf.buildFolds(config));
        expect(text).toMatch(/anchored, train 12 months, test 3 months, research end 2024-01-01, edges at 08:00 UTC/);
        expect(text).toMatch(/\n1\s+2022-01-01\s+2023-01-01\s+2023-01-01\s+2023-04-01\s+365\s+90\n/);
        expect(text.split('\n')).toHaveLength(6);
        expect(text).toMatch(/3 folds x 2 candidates: up to 6 training runs and 3 test runs/);
    });
});

describe('config', () => {
    test('defaults: anchored, 12 and 3 months, the profit score, a floor of 30 trades, candidates numbered', () => {
        const c = wf.normaliseConfig({family: 'wf-x', base: {data: {manifest: 'm'}}, from: '2022-01-01',
            candidates: [{}, {exitPlan: 'plan2'}]});
        expect(c).toMatchObject({mode: 'anchored', trainMonths: 12, testMonths: 3, selection: 'profit_score',
            minTrainTrades: 30, minTrainExpectancyR: 0, maxCandidates: 32, to: '2025-12-01T00:00:00.000Z',
            edge_offset_minutes: 480});
        expect(c.candidates.map(x => x.id)).toEqual(['c01', 'c02']);
    });

    test.each([
        [{unknown: 1}, /Unknown config key unknown/],
        [{family: undefined}, /family is required/],
        [{family: 'Bad Family'}, /family is required/],
        [{purpose: 'x'.repeat(201)}, /purpose/],
        [{base: {}}, /data.manifest/],
        [{base: {data: {manifest: 'm'}, from: '2022-01-01'}}, /base may not set from/],
        [{base: {data: {manifest: 'm'}, venue: 'binance'}}, /Unknown venue/],
        [{from: '2022-01-15'}, /first day of a month/],
        [{from: '2022-13-01'}, /first day of a month/],
        [{from: '2022-01-01T00:00:00Z'}, /first day of a month/],
        [{to: '2024-01'}, /UTC date/],
        [{to: '2021-12-01'}, /before to/],
        [{mode: 'expanding'}, /mode must be one of/],
        [{trainMonths: 0}, /trainMonths/],
        [{testMonths: 1.5}, /testMonths/],
        [{selection: 'sharpe'}, /selection must be one of/],
        [{minTrainTrades: 0}, /minTrainTrades/],
        [{minTrainExpectancyR: 'a'}, /minTrainExpectancyR/],
        [{to: '2023-02-01'}, /No fold fits/],
    ])('refuses a bad config %j', (extra, message) => {
        expect(() => norm(extra)).toThrow(message);
    });

    test('a non-object config is refused', () => {
        expect(() => wf.normaliseConfig(null)).toThrow(/JSON object/);
    });
});

describe('the holdout', () => {
    test('a research end inside the holdout is refused by the guard, with its own error', () => {
        let error;
        try {
            norm({to: '2025-12-02'});
        } catch (e) {
            error = e;
        }
        expect(error).toBeInstanceOf(HoldoutError);
        expect(error.code).toBe('HOLDOUT_LOCKED');
        expect(() => norm({to: '2026-06-01'})).toThrow(HoldoutError);
        // no clamping: the refusal does not offer a shorter range or retry
        expect(error.message).not.toMatch(/2025-11/);
    });

    test('a research end exactly at the holdout start is allowed', () => {
        expect(norm({from: '2024-01-01', to: '2025-12-01'}).to).toBe('2025-12-01T00:00:00.000Z');
    });

    test('a refused config never reaches the window runner', async () => {
        const runWindow = jest.fn();
        let config = null;
        try {
            config = norm({to: '2026-01-01'});
        } catch (e) {
            // expected
        }
        expect(config).toBeNull();
        expect(runWindow).not.toHaveBeenCalled();
    });

    test('the run refuses a window runner result that lies outside its window', async () => {
        const config = norm();
        const runWindow = async ({from_ms: fromMs, to_ms: toMs}) => ({trades: [
            {trade_id: 1, entry_ms: toMs + HOUR_MS, exit_ms: toMs + 2 * HOUR_MS, r_multiple: 1}], from: fromMs});
        await expect(wf.runWalkForward(config, {runWindow})).rejects.toMatchObject({code: 'OUTSIDE_WINDOW'});
    });
});

describe('candidates', () => {
    test('a grid is the cartesian product, keys sorted and values in the order written', () => {
        const a = norm({candidates: undefined, grid: {exitPlan: ['plan1', 'plan2'], stopBufferTicks: [1, 2, 3]}});
        const b = norm({candidates: undefined, grid: {stopBufferTicks: [1, 2, 3], exitPlan: ['plan1', 'plan2']}});
        expect(a.candidates).toHaveLength(6);
        expect(a.candidates).toEqual(b.candidates);
        expect(a.candidates[0]).toEqual({id: 'c01', overrides: {exitPlan: 'plan1', stopBufferTicks: 1}});
        expect(a.candidates[5]).toEqual({id: 'c06', overrides: {exitPlan: 'plan2', stopBufferTicks: 3}});
    });

    test('the cap: more than 32 candidates is refused, in a list and in a grid, before anything runs', () => {
        const many = Array.from({length: 33}, (_, i) => ({stopBufferTicks: i}));
        expect(() => norm({candidates: many}))
            .toThrow(/Too many candidates: 33 candidates were given, and the limit is 32/);
        const values = [1, 2, 3, 4, 5, 6];
        expect(() => norm({candidates: undefined, grid: {stopBufferTicks: values, stopBufferAtr: values}}))
            .toThrow(/Too many candidates: the grid has more than 32/);
        expect(norm({candidates: many.slice(0, 32)}).candidates).toHaveLength(32);
        try {
            norm({candidates: many});
        } catch (e) {
            expect(e.code).toBe('TOO_MANY_CANDIDATES');
        }
    });

    test('a config may lower the cap but not raise it', () => {
        expect(() => norm({maxCandidates: 1})).toThrow(/limit is 1/);
        expect(() => norm({maxCandidates: 33})).toThrow(/maxCandidates/);
        expect(norm({maxCandidates: 2}).maxCandidates).toBe(2);
    });

    test.each([
        [{candidates: undefined}, /exactly one of candidates/],
        [{grid: {a: [1]}}, /exactly one of candidates/],
        [{candidates: 'plan1'}, /must be a list/],
        [{candidates: []}, /must not be empty/],
        [{candidates: [1]}, /Candidate 1 must be an object/],
        [{candidates: [{exitPlan: 'plan1'}, {exitPlan: 'plan1'}]}, /repeats an earlier candidate/],
        [{candidates: [{exitPlan: 'plan1', stopBufferTicks: 2}, {stopBufferTicks: 2, exitPlan: 'plan1'}]},
            /repeats an earlier candidate/],
        [{candidates: [{from: '2022-02-01'}]}, /may not set from/],
        [{candidates: [{data: {manifest: 'other'}}]}, /may not set data/],
        [{candidates: [{instrument: 'ETH-PERPETUAL'}]}, /may not set instrument/],
        [{candidates: [{broker: {slippageTicks: 0}}]}, /may not set broker/],
        [{candidates: [{startingEquityBTC: 100}]}, /may not set startingEquityBTC/],
        [{candidates: [{marketSetup: 'legacy'}]}, /may not set marketSetup/],
        [{candidates: [{fundingHistory: 'funding.csv'}]}, /may not set fundingHistory/],
        [{candidates: undefined, grid: {marketSetup: ['spec', 'legacy']}}, /may not set marketSetup/],
        [{candidates: undefined, grid: {fundingHistory: [null]}}, /may not set fundingHistory/],
        [{candidates: undefined, grid: {broker: [{}]}}, /may not set broker/],
        [{candidates: undefined, grid: {}}, /grid must be an object/],
        [{candidates: undefined, grid: {exitPlan: []}}, /grid.exitPlan must be a non-empty list/],
    ])('refuses a bad candidate set %j', (extra, message) => {
        expect(() => norm(extra)).toThrow(message);
    });

    test.each([
        ['strategy', 'tsmom', /fixed.*hypothesis/],
        ['tsmom', {}, /fixed.*account risk/],
        ['carry', {}, /fixed.*benchmark/],
        ['sizingMode', 'legacy', /fixed.*account risk/],
        ['riskSizing', {kelly: {}}, /fixed.*account risk/],
        ['instrumentSpec', {}, /fixed.*market/],
        ['startingEquity', 100, /fixed.*account/],
        ['someNewKey', true, /not a run-config key \(check the spelling\)/],
        ['__proto__', {}, /not a run-config key \(check the spelling\)/],
        ['constructor', {}, /not a run-config key \(check the spelling\)/],
        ['prototype', {}, /not a run-config key \(check the spelling\)/],
    ])('refuses %s in an explicit candidate and in a grid', (key, value, reason) => {
        const message = new RegExp(`Candidate 1 may not set ${key}: ${reason.source}`);
        expect(() => wf.expandCandidates({candidates: [{[key]: value}]}, 32)).toThrow(message);
        expect(() => wf.expandCandidates({grid: {[key]: [value]}}, 32)).toThrow(message);
    });

    test('validates all grid keys before sizing or building the product', () => {
        const grid = {entryMode: Array(33).fill('limit'), someNewKey: [true]};
        expect(() => wf.expandCandidates({grid}, 32)).toThrow(/Candidate 1 may not set someNewKey: not a run-config/);
    });

    test.each([
        ['contextRules', 'spec'],
        ['zoneDetection', 'spec'],
        ['freshnessRules', 'spec'],
        ['scoringRules', 'spec'],
        ['scoreMode', 'threshold'],
        ['exitRules', 'spec'],
        ['exitPlan', 'plan1'],
        ['trailMode', 'technical'],
        ['entryMode', 'limit'],
        ['stopBufferTicks', 2],
        ['stopBufferAtr', 0.25],
        ['timeStopBars', 10],
        ['partialTarget', null],
        ['slowTrendGate', 'on'],
        ['fundingFilter', 'on'],
        ['minRiskCostMultiple', 3],
        ['metaLabel', 'on'],
        ['zoneTradeMode', 'break_retest'],
        ['timeframes', 'daily'],
        ['otaLimitMinScore', 10],
        ['otaConfirmMinScore', 8],
        ['otaTimeMaxBars', 4],
        ['otaProfitFullR', 3],
        ['otaProfitPartR', 2],
        ['otaStackGapFraction', 0.25],
    ])('allows %s in an explicit candidate and in a grid', (key, value) => {
        const expected = [{id: 'c01', overrides: {[key]: value}}];
        expect(wf.expandCandidates({candidates: [{[key]: value}]}, 32)).toEqual(expected);
        expect(wf.expandCandidates({grid: {[key]: [value]}}, 32)).toEqual(expected);
    });
});

describe('run config candidate classifications', () => {
    const addFix = 'add each key to TUNABLE_KEYS (a zones rule, entry or exit parameter) or to FIXED_KEYS (anything ' +
        'that touches the market, data, costs, funding, account, sizing or strategy, with its reason) in ' +
        'src/backtest/walkforward.js, then update docs/backtest-walkforward.md';
    const removeFix = 'remove each key from TUNABLE_KEYS or FIXED_KEYS in src/backtest/walkforward.js: the run ' +
        'command (RUN_CONFIG_KEYS in scripts/backtest/run.js) no longer accepts it';

    test('every accepted run config key is classified', () => {
        const classified = [...wf.TUNABLE_KEYS, ...Object.keys(wf.FIXED_KEYS)];
        const unclassified = RUN_CONFIG_KEYS.filter(key => !classified.includes(key));
        expect({unclassified, fix: addFix}).toEqual({unclassified: [], fix: addFix});
    });

    test('every classified key is accepted by the run command', () => {
        const classified = [...wf.TUNABLE_KEYS, ...Object.keys(wf.FIXED_KEYS)];
        const stale = classified.filter(key => !RUN_CONFIG_KEYS.includes(key));
        expect({stale, fix: removeFix}).toEqual({stale: [], fix: removeFix});
    });

    test('a fixed key is refused with its reason and where to set it', () => {
        expect(() => wf.expandCandidates({candidates: [{broker: {}}]}, 32)).toThrow(/fixed because .*; set it in base/);
    });

    test('a run-config key that nobody classified is refused with where to classify it', () => {
        jest.isolateModules(() => {
            const real = jest.requireActual('../scripts/backtest/run');
            jest.doMock('../scripts/backtest/run', () => ({RUN_CONFIG_KEYS: [...real.RUN_CONFIG_KEYS, 'brandNewKey']}));
            const fresh = require('../src/backtest/walkforward');
            expect(() => fresh.expandCandidates({candidates: [{brandNewKey: 1}]}, 32)).toThrow(
                /a run-config key that nobody has classified: add it to TUNABLE_KEYS or FIXED_KEYS in src\/backtest/);
            expect(() => fresh.expandCandidates({candidates: [{typoKey: 1}]}, 32)).toThrow(/not a run-config key/);
        });
        jest.dontMock('../scripts/backtest/run');
    });

    test('tunable and fixed keys are disjoint', () => {
        expect(wf.TUNABLE_KEYS.filter(key => Object.keys(wf.FIXED_KEYS).includes(key))).toEqual([]);
    });

    test.each([
        ['backtests/go-no-go', '.walkforward.json'],
        ['docs/examples', '.json'],
    ])('committed walk-forward configs in %s use only tunable candidate keys', (dir, suffix) => {
        const folder = path.join(__dirname, '..', dir);
        const files = fs.readdirSync(folder).filter(file => file.endsWith(suffix));
        expect(files.length).toBeGreaterThan(0);
        for (const file of files) {
            const config = JSON.parse(fs.readFileSync(path.join(folder, file), 'utf8'));
            if (!config.candidates && !config.grid) continue;       // a plain run config, not a walk-forward
            let sets;
            try {
                sets = wf.expandCandidates(config, config.maxCandidates ?? wf.MAX_CANDIDATES);
            } catch (e) {
                throw new Error(`${file}: ${e.message}`);
            }
            const keys = sets.flatMap(set => Object.keys(set.overrides));
            const refused = keys.filter(key => !wf.TUNABLE_KEYS.includes(key));
            expect({file, refused}).toEqual({file, refused: []});
            expect(sets.length).toBeGreaterThan(0);
        }
    });
});

describe('selection', () => {
    const floors = {minTrainTrades: 10, minTrainExpectancyR: 0};
    const row = (id, n, score) => ({candidate_id: id, n_trades: n, score: score});

    test('the best training expectancy among the selectable candidates wins', () => {
        const r = wf.selectCandidate([row('c01', 20, 0.2), row('c02', 20, 0.5), row('c03', 20, 0.3)], floors);
        expect(r.selected).toBe('c02');
        expect(r.selectable).toEqual({c01: null, c02: null, c03: null});
    });

    test('a candidate below the trade floor or not above the expectancy floor is not selectable', () => {
        const r = wf.selectCandidate([row('c01', 9, 5), row('c02', 20, 0), row('c03', 20, -0.1), row('c04', 10, 0.01)],
            floors);
        expect(r.selected).toBe('c04');
        expect(r.selectable.c01).toMatch(/9 training trades, below the floor of 10/);
        expect(r.selectable.c02).toMatch(/not above 0 R/);
        expect(r.selectable.c03).toMatch(/not above 0 R/);
    });

    test('ties go to the candidate with more training trades, then to the earlier one', () => {
        expect(wf.selectCandidate([row('c01', 12, 0.4), row('c02', 30, 0.4)], floors).selected).toBe('c02');
        expect(wf.selectCandidate([row('c01', 30, 0.4), row('c02', 30, 0.4)], floors).selected).toBe('c01');
        expect(wf.selectCandidate([row('c01', 30, 0.4), row('c02', 12, 0.4)], floors).selected).toBe('c01');
    });

    test('none selectable gives null, and an empty or null-score candidate cannot win', () => {
        expect(wf.selectCandidate([row('c01', 0, null), row('c02', 3, 1)], floors).selected).toBeNull();
        expect(wf.selectCandidate([], floors).selected).toBeNull();
    });

    test('profit_score: the lower bound of the weekly block bootstrap, never above the mean, null with under 2 weeks',
        () => {
            const week = 7 * 24 * HOUR_MS;
            const start = Date.UTC(2023, 0, 2, 8);
            const trades = [];
            for (let w = 0; w < 40; w++) {
                for (const r of [2, -1, -1]) {
                    trades.push({r_multiple: r + (w % 3 === 0 ? 1 : 0), exit_ms: start + w * week + HOUR_MS,
                        entry_ms: start + w * week});
                }
            }
            const own = wf.scoreTrades(trades, 'profit_score');
            const plain = wf.scoreTrades(trades, 'expectancy_r');
            expect(own.n_trades).toBe(120);
            expect(own.mean_r).toBeCloseTo(plain.mean_r, 12);
            expect(own.score).toBeLessThan(plain.score);                // the lower bound, below the mean
            expect(own.score).toBeGreaterThan(-1);
            expect(wf.scoreTrades(trades, 'profit_score')).toEqual(own);                      // deterministic
            const oneWeek = trades.slice(0, 3);
            expect(wf.scoreTrades(oneWeek, 'profit_score')).toMatchObject({n_trades: 3, score: null});
        });

    test('a candidate with no defined score is not selectable and says why', () => {
        const r = wf.selectCandidate([{candidate_id: 'c01', n_trades: 50, score: null}, row('c02', 50, 0.1)], floors);
        expect(r.selected).toBe('c02');
        expect(r.selectable.c01).toMatch(/not defined \(fewer than 2 weekly blocks/);
    });

    test('the score counts only trades with an R multiple and an exit time', () => {
        const s = wf.scoreTrades([{r_multiple: 1, exit_ms: 1}, {r_multiple: -0.5, exit_ms: 2},
            {r_multiple: null, exit_ms: 3}, {r_multiple: 2, exit_ms: null}]);
        expect(s).toEqual({n_trades: 2, mean_r: 0.25, score: 0.25});
        expect(wf.scoreTrades([])).toEqual({n_trades: 0, mean_r: null, score: null});
    });
});

/**
 * A stub window runner. `table[role][candidate]` is {n, r}: n trades of R multiple r, spread over the window.
 * Every call is recorded in `calls`.
 */
function stubRunner(table) {
    const calls = [];
    const runWindow = async (req) => {
        calls.push(req);
        const spec = (table[req.role] && table[req.role][req.candidate.id]) || {n: 0, r: 0};
        const trades = [];
        for (let i = 0; i < spec.n; i++) {
            const entry = req.from_ms + (i + 1) * HOUR_MS;
            trades.push({trade_id: i + 1, uid: `${req.run_id}-${i}`, entry_ms: entry, exit_ms: entry + HOUR_MS / 2,
                r_multiple: spec.r, open_at_end: false, net_pnl_usd: spec.r * 100,
                entry_time: new Date(entry).toISOString()});
        }
        return {trades, unfilled: 1, run_id: req.run_id, trial_id: `tr_${req.run_id}`, funding_modelled: false};
    };
    return {calls, runWindow};
}

describe('running a walk-forward', () => {
    // c01 is the best in training, c02 the best in testing: only the training winner may be applied
    const table = {train: {c01: {n: 12, r: 0.6}, c02: {n: 12, r: 0.2}},
        test: {c01: {n: 4, r: -0.1}, c02: {n: 4, r: 2}}};

    test('the candidate chosen on the training window is the one applied, unchanged, to the test window', async () => {
        const stub = stubRunner(table);
        const result = await wf.runWalkForward(norm(), {runWindow: stub.runWindow, id: 'wf-t'});
        expect(result.folds.map(f => f.selected)).toEqual(['c01', 'c01', 'c01']);
        const testCalls = stub.calls.filter(c => c.role === 'test');
        expect(testCalls.map(c => c.candidate.id)).toEqual(['c01', 'c01', 'c01']);
        expect(testCalls.every(c => c.candidate.overrides.exitPlan === 'plan1')).toBe(true);
        // the winner on the test windows (c02, 2 R) was never run on a test window
        expect(stub.calls.some(c => c.role === 'test' && c.candidate.id === 'c02')).toBe(false);
        expect(result.trades.every(t => t.candidate_id === 'c01')).toBe(true);
        expect(result.metrics.expectancy_r.value).toBeCloseTo(-0.1, 9);
        // the training figure is the training winner's, the test figure its test result
        expect(result.folds[0].train.n_trades).toBe(12);
        expect(result.folds[0].train.score).toBeCloseTo(0.6, 9);
        expect(result.folds[0].train.mean_r).toBeCloseTo(0.6, 9);
        expect(result.folds[0].test.n_trades).toBe(4);
        expect(result.folds[0].test.mean_r).toBeCloseTo(-0.1, 9);
    });

    test('selection reads only training results: changing every test result changes no selection', async () => {
        const a = await wf.runWalkForward(norm(), {runWindow: stubRunner(table).runWindow});
        const flipped = {train: table.train, test: {c01: {n: 4, r: 5}, c02: {n: 4, r: -5}}};
        const b = await wf.runWalkForward(norm(), {runWindow: stubRunner(flipped).runWindow});
        expect(b.folds.map(f => f.selected)).toEqual(a.folds.map(f => f.selected));
        expect(b.folds.map(f => f.candidates)).toEqual(a.folds.map(f => f.candidates));
    });

    test('windows are the fold windows: testing starts where training ends, and none reaches the holdout', async () => {
        const stub = stubRunner(table);
        const config = norm();
        await wf.runWalkForward(config, {runWindow: stub.runWindow});
        const folds = wf.buildFolds(config);
        for (const c of stub.calls) {
            const f = folds[c.fold - 1];
            if (c.role === 'train') {
                expect([c.from_ms, c.to_ms]).toEqual([f.train_from_ms, f.train_to_ms]);
                expect(c.to_ms).toBeLessThanOrEqual(f.test_from_ms);
            } else {
                expect([c.from_ms, c.to_ms]).toEqual([f.test_from_ms, f.test_to_ms]);
            }
            expect(c.to_ms).toBeLessThanOrEqual(BOUNDARY);
            expect(c.from).toBe(new Date(c.from_ms).toISOString());
        }
    });

    test('every candidate is run on every training window, then the winner once on the test window', async () => {
        const stub = stubRunner(table);
        const result = await wf.runWalkForward(norm(), {runWindow: stub.runWindow, id: 'wf-t'});
        expect(stub.calls.map(c => c.run_id)).toEqual([
            'f01-train-c01', 'f01-train-c02', 'f01-test-c01', 'f02-train-c01', 'f02-train-c02', 'f02-test-c01',
            'f03-train-c01', 'f03-train-c02', 'f03-test-c01']);
        expect(result.counts).toEqual({folds: 3, candidates: 2, train_runs: 6, test_runs: 3, runs: 9});
    });

    test('trial records: every run carries the walk-forward id, config hash, fold and candidate counts', async () => {
        const stub = stubRunner(table);
        const result = await wf.runWalkForward(norm(), {runWindow: stub.runWindow, id: 'wf-t'});
        expect(stub.calls).toHaveLength(9);
        for (const c of stub.calls) {
            expect(c.purpose).toContain('walk-forward wf-t');
            expect(c.purpose).toContain(`config ${result.config_sha256.slice(0, 12)}`);
            expect(c.purpose).toContain('3 folds x 2 candidates');
            expect(c.purpose).toContain(`fold ${c.fold}/3 ${c.role}, candidate ${c.candidate.id}`);
            expect(c.purpose).toContain('unit test');
            expect(c.purpose.length).toBeLessThanOrEqual(500);
        }
        expect(result.folds[0].candidates.map(r => r.trial_id)).toEqual(['tr_f01-train-c01', 'tr_f01-train-c02']);
        expect(result.folds[0].test.trial_id).toBe('tr_f01-test-c01');
    });

    test('the config hash is the sha256 of the normalised config and changes with any setting', async () => {
        const a = await wf.runWalkForward(norm(), {runWindow: stubRunner(table).runWindow});
        const b = await wf.runWalkForward(norm({minTrainTrades: 6}), {runWindow: stubRunner(table).runWindow});
        expect(a.config_sha256).toMatch(/^[0-9a-f]{64}$/);
        expect(b.config_sha256).not.toBe(a.config_sha256);
        expect(a.id).toBe(`wf-${a.config_sha256.slice(0, 12)}`);
    });

    test('a fold with no selectable candidate is flat: no test run, no trades, and it is said so', async () => {
        const thin = {train: {c01: {n: 3, r: 5}, c02: {n: 12, r: -0.2}}, test: table.test};
        const stub = stubRunner(thin);
        const result = await wf.runWalkForward(norm(), {runWindow: stub.runWindow});
        expect(stub.calls.some(c => c.role === 'test')).toBe(false);
        expect(result.counts).toMatchObject({train_runs: 6, test_runs: 0, runs: 6});
        expect(result.folds.every(f => f.flat && f.selected === null && f.train === null)).toBe(true);
        expect(result.folds[0].candidates[0].not_selectable).toMatch(/3 training trades/);
        expect(result.folds[0].candidates[1].not_selectable).toMatch(/not above 0 R/);
        expect(result.trades).toEqual([]);
        expect(result.metrics.sample.trades).toBe(0);
        expect(result.warnings.join('\n')).toMatch(/3 of 3 folds had no selectable candidate and are scored flat/);
        // the stitched window still spans every test window: flat folds are scored flat, not skipped
        const folds = wf.buildFolds(norm());
        expect(result.window).toEqual({from_ms: folds[0].test_from_ms, to_ms: folds[2].test_to_ms});
    });

    test('one fold flat among others: the others are stitched, the flat one adds nothing', async () => {
        const runWindow = async (req) => {
            const flat = req.fold === 2;
            return (await stubRunner({train: {c01: {n: flat ? 1 : 12, r: 0.5}, c02: {n: 1, r: 0}},
                test: {c01: {n: 4, r: 1}}}).runWindow(req));
        };
        const result = await wf.runWalkForward(norm(), {runWindow});
        expect(result.folds.map(f => f.flat)).toEqual([false, true, false]);
        expect(new Set(result.trades.map(t => t.fold))).toEqual(new Set([1, 3]));
        expect(result.trades).toHaveLength(8);
    });

    test('stitching: test trades are concatenated in fold order, tagged, renumbered and counted once', async () => {
        const stub = stubRunner(table);
        const result = await wf.runWalkForward(norm(), {runWindow: stub.runWindow});
        expect(result.trades).toHaveLength(12);
        expect(result.trades.map(t => t.trade_id)).toEqual([...Array(12).keys()].map(i => i + 1));
        expect(result.trades.map(t => t.fold)).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]);
        expect(result.trades.map(t => t.run_trade_id).slice(0, 5)).toEqual([1, 2, 3, 4, 1]);
        expect(result.trades.every(t => t.candidate_id === 'c01')).toBe(true);
        // only test-window trades are in it: no training trade (entry before the fold's test start)
        const folds = wf.buildFolds(norm());
        for (const t of result.trades) {
            expect(t.entry_ms).toBeGreaterThanOrEqual(folds[t.fold - 1].test_from_ms);
            expect(t.entry_ms).toBeLessThan(folds[t.fold - 1].test_to_ms);
        }
        expect(result.metrics.sample.trades).toBe(12);
        expect(result.metrics.exclusions.never_filled_brackets).toBe(3);        // one per test run, from the stub
        expect(result.metrics.sample.funding_modelled).toBe(false);
        expect(result.equity).toHaveLength(12);
        expect(result.equity[11].cumulative_r).toBeCloseTo(-1.2, 9);
        expect(result.equity.map(r => r.fold)).toEqual(result.trades.map(t => t.fold));
    });

    test('a different candidate can win different folds, and each trade carries the set that made it', async () => {
        const runWindow = async (req) => stubRunner({train: {c01: {n: 12, r: req.fold === 2 ? 0.1 : 0.6},
            c02: {n: 12, r: req.fold === 2 ? 0.7 : 0.2}},
            test: {c01: {n: 2, r: 1}, c02: {n: 3, r: -1}}}).runWindow(req);
        const result = await wf.runWalkForward(norm(), {runWindow});
        expect(result.folds.map(f => f.selected)).toEqual(['c01', 'c02', 'c01']);
        expect(result.folds[1].selected_overrides).toEqual({exitPlan: 'plan2'});
        expect(result.trades.map(t => t.candidate_id)).toEqual(['c01', 'c01', 'c02', 'c02', 'c02', 'c01', 'c01']);
    });

    test('trades open at the end of a test window are counted and flagged', async () => {
        const runWindow = async (req) => {
            const r = await stubRunner(table).runWindow(req);
            if (req.role === 'test') r.trades[3].open_at_end = true;
            return r;
        };
        const result = await wf.runWalkForward(norm(), {runWindow});
        expect(result.folds.every(f => f.test.open_at_end === 1)).toBe(true);
        expect(result.warnings.join('\n')).toMatch(/3 test trade\(s\) were still open at the end of their window/);
    });

    test('warnings: thin test windows, few trades, funding', async () => {
        const result = await wf.runWalkForward(norm(), {runWindow: stubRunner(table).runWindow});
        const text = result.warnings.join('\n');
        expect(text).toMatch(/3 of 3 folds had fewer than 10 test trades/);
        expect(text).toMatch(/12 trades with an R multiple, below the go\/no-go floor of 100/);
        expect(text).toMatch(/Funding was not modelled/);
    });

    test('determinism: the same config and the same window results give identical output', async () => {
        const a = await wf.runWalkForward(norm(), {runWindow: stubRunner(table).runWindow, id: 'wf-t'});
        const b = await wf.runWalkForward(norm(), {runWindow: stubRunner(table).runWindow, id: 'wf-t'});
        expect(JSON.stringify(b)).toBe(JSON.stringify(a));
        expect(wf.tradesToCsv(b.trades)).toBe(wf.tradesToCsv(a.trades));
        expect(wf.renderReport(norm(), b)).toBe(wf.renderReport(norm(), a));
        expect(JSON.stringify(wf.resultJson(norm(), b))).toBe(JSON.stringify(wf.resultJson(norm(), a)));
    });

    test('a window runner is required and its result must hold a trade list', async () => {
        await expect(wf.runWalkForward(norm(), {})).rejects.toMatchObject({code: 'BAD_CONFIG'});
        await expect(wf.runWalkForward(norm(), {runWindow: async () => ({})}))
            .rejects.toMatchObject({code: 'BAD_RESULT'});
    });

    test('progress is logged', async () => {
        const log = jest.fn();
        await wf.runWalkForward(norm(), {runWindow: stubRunner(table).runWindow, log});
        expect(log).toHaveBeenCalledWith('fold 1/3 train c01');
        expect(log).toHaveBeenCalledWith('fold 1/3 test with c01');
        const flatLog = jest.fn();
        await wf.runWalkForward(norm(), {runWindow: stubRunner({}).runWindow, log: flatLog});
        expect(flatLog).toHaveBeenCalledWith('fold 1/3 no selectable candidate: flat');
    });
});

describe('outputs', () => {
    const table = {train: {c01: {n: 12, r: 0.6}, c02: {n: 12, r: 0.2}},
        test: {c01: {n: 4, r: -0.1}, c02: {n: 4, r: 2}}};

    test('the stitched trade log CSV has the trade log columns, then fold, candidate, run trade id', async () => {
        const result = await wf.runWalkForward(norm(), {runWindow: stubRunner(table).runWindow});
        const lines = wf.tradesToCsv(result.trades).trim().split('\n');
        expect(lines).toHaveLength(13);
        expect(lines[0].endsWith(',fold,candidate_id,run_trade_id')).toBe(true);
        expect(lines[0].startsWith('trade_id,uid,instrument')).toBe(true);
        const cells = lines[1].split(',');
        expect(cells.slice(-3)).toEqual(['1', 'c01', '1']);
        expect(wf.equityToCsv(result.equity).split('\n')[0]).toBe('trade_id,fold,exit_time,r_multiple,cumulative_r');
    });

    test('CSV cells with a comma, a quote or a newline are quoted', () => {
        const csv = wf.tradesToCsv([{trade_id: 1, uid: 'a,"b"\nc', fold: 1}]);
        expect(csv.split('\n').slice(1).join('\n')).toContain('"a,""b""\nc"');
    });

    test('the report says the interval is not a plain confidence interval and counts the selection', async () => {
        const config = norm();
        const result = await wf.runWalkForward(config, {runWindow: stubRunner(table).runWindow, id: 'wf-t'});
        expect(wf.renderReport(config, result)).toMatch(
            /does not account for the choice among 2 candidates in each of 3 folds \(9 trials in the ledger\)/);
    });

    test('the report states the method, the figures, every fold and the decay, with a sample size beside each figure',
        async () => {
            const config = norm();
            const result = await wf.runWalkForward(config, {runWindow: stubRunner(table).runWindow, id: 'wf-t'});
            const md = wf.renderReport(config, result);
            expect(md).toMatch(/^# Walk-forward wf-t/);
            expect(md).toContain(`Config sha256: \`${result.config_sha256}\``);
            expect(md).toMatch(/Candidates: 2; folds: 3; runs \(trials\): 9 \(6 training, 3 test\)/);
            expect(md).toMatch(/\| Expectancy \(R\) \| -0\.100 \| 12 \|/);
            expect(md).toMatch(/\| 1 \| 2022-01-01 to 2023-01-01 \| 2023-01-01 to 2023-04-01 \|/);
            expect(md).toContain('c01 {"exitPlan":"plan1"} | 12 | 0.600 | 4 | -0.100 |');
            expect(md).toMatch(/mean R of the selected set was 0\.600 in training and -0\.100 in testing/);
            expect(md).toMatch(/Read this first/);
            const json = wf.resultJson(config, result);
            expect(json.counts.runs).toBe(9);
            expect(json.trial_count_note)
                .toMatch(/9 trials in the ledger.*6 training and 3 test runs.*3 folds x 2 candidates/);
            expect(json.decay).toMatchObject({folds_traded: 3, folds_with_test_trades: 3});
            expect(json.decay.decay_r).toBeCloseTo(0.7, 9);
            expect(json.out_of_sample.sample.trades).toBe(12);
        });

    test('a flat run reports no decay and says folds were flat', async () => {
        const config = norm();
        const result = await wf.runWalkForward(config, {runWindow: stubRunner({}).runWindow});
        const md = wf.renderReport(config, result);
        expect(md).toMatch(/none \(flat\)/);
        expect(wf.decay(result.folds)).toEqual({folds_traded: 0, folds_with_test_trades: 0, train_mean_r: null,
            test_mean_r: null, decay_r: null});
        expect(md).toMatch(/n\/a/);
    });
});
