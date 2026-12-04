/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

const runModule = require('../scripts/backtest/run');
const {runPortfolio} = require('../scripts/backtest/portfolio');
const {makeWindowRunner} = require('../scripts/backtest/walkforward');
const portfolio = require('../src/backtest/portfolio');
const {buildFolds, normaliseConfig, runWalkForward} = require('../src/backtest/walkforward');
const {generateReport} = require('../src/backtest/report');
const trials = require('../src/backtest/trials');
const {D0, dailyBars, pathFrom} = require('./fixtures/daily-path');
const {DAY, MINUTE, KINDS, Workspace, writeStore, changeBars, closedTradesBefore} = require('./fixtures/lookahead');

const CLEAN_GIT = {commit: 'a'.repeat(40), dirty: false, dirty_count: 0, dirty_paths: [], dirty_sha256: null};
const STRATEGY = {strategy: 'tsmom', tsmom: {lookbackDays: [2, 4, 6], volWindowDays: 4}};
const METRICS = {seed: 1, bootstrapReps: 10};
const PORTFOLIO_ID = 'lookahead';
const T = D0 + 54 * DAY;
const iso = ms => new Date(ms).toISOString();
const json = JSON.stringify;
const quiet = () => {};

// Each test replays several real runs. A loaded runner must fail on a lookahead message, not on Jest's default 5 s.
jest.setTimeout(120000);

// Alternate trends often enough to close trades in both halves of each replay.
const barsA = dailyBars(Array.from({length: 24}, (_, i) => pathFrom(20000, 10,
    i % 2 ? [0.97, 0.98, 1.005] : [1.026, 1.014, 0.994])).flat());
const barsB = dailyBars(Array.from({length: 12}, (_, i) => pathFrom(21000, 9,
    i % 2 ? [1.019, 1.034] : [0.964, 0.99])).flat());

let ws;
let consoleSpies;
beforeAll(() => {
    ws = new Workspace();
    consoleSpies = ['log', 'error', 'warn'].map(method => jest.spyOn(console, method).mockImplementation(quiet));
});
afterAll(() => {
    consoleSpies.forEach(spy => spy.mockRestore());
    ws.cleanup();
});

const store = bars => writeStore(ws.folder('data'), bars);
const trial = () => ({writer: 'w', trialsDir: ws.folder('trials'), git: CLEAN_GIT});
const closedBefore = trades => closedTradesBefore(trades, T);
const ledger = leg => leg.manifest.ledger_sha256;

async function replayPortfolio(manifests) {
    const legs = manifests.map(manifest => ({data: {manifest}}));
    const result = await runPortfolio({...STRATEGY, instrument: 'BTC-PERPETUAL', family: 'lookahead',
        from: iso(D0 + 12 * DAY), to: iso(D0 + 95 * DAY), portfolio: {id: PORTFOLIO_ID, legs}},
    {out: ws.folder('runs'), trial: trial(), metricsOptions: METRICS, log: quiet});
    expect(result.summary.pooled.complete).toBe(true);
    return result;
}

function portfolioDifference(original, changed, changedIndex) {
    const reader = 1 - changedIndex;
    for (const i of [reader, changedIndex]) {
        if (json(closedBefore(original.legs[i].trades)) !== json(closedBefore(changed.legs[i].trades))) {
            return `leg ${i + 1} pre-cut trades differ`;
        }
    }
    const a = original.legs[reader];
    const b = changed.legs[reader];
    if (ledger(a) !== ledger(b)) return `leg ${reader + 1} ledger hash differs`;
    if (json(a.trades) !== json(b.trades)) return `leg ${reader + 1} trades differ`;
    if (json(original.summary.legs[reader]) !== json(changed.summary.legs[reader])) {
        return `leg ${reader + 1} summary row differs`;
    }
    const prefixSummary = result => portfolio.summarise({id: PORTFOLIO_ID, metricsOptions: METRICS,
        legs: original.summary.legs.map((row, i) => ({...row, trades: closedBefore(result.legs[i].trades)}))});
    if (json(prefixSummary(original)) !== json(prefixSummary(changed))) return 'pre-cut portfolio summary differs';
    const earlyWeeks = result => result.summary.overlap.weeks.filter(w => Date.parse(w.week_start) <
        portfolio.weekStart(T));
    return json(earlyWeeks(original)) === json(earlyWeeks(changed)) ? null : 'pre-cut overlap weeks differ';
}

describe('portfolio lookahead', () => {
    let original;
    let manifests;
    let clock;
    beforeAll(async () => {
        // Trial IDs include wall-clock time. Keep unchanged legs' full summary rows comparable.
        const startTrial = trials.startTrial;
        clock = jest.spyOn(trials, 'startTrial').mockImplementation((input, options) =>
            startTrial(input, {...options, time: new Date(D0)}));
        manifests = [store(barsA), store(barsB)];
        original = await replayPortfolio(manifests);
    });
    afterAll(() => clock.mockRestore());

    test.each(KINDS.filter(kind => kind !== 'truncate'))('leg 1 future %s stays isolated', async kind => {
        const changed = await replayPortfolio([store(changeBars(barsA, T, kind)), manifests[1]]);
        expect(portfolioDifference(original, changed, 0)).toBeNull();
        for (const leg of original.legs) expect(closedBefore(leg.trades).length).toBeGreaterThan(0);
        expect(original.legs[0].trades.some(t => !t.open_at_end && t.exit_ms >= T)).toBe(true);
        expect(ledger(changed.legs[0])).not.toBe(ledger(original.legs[0]));
    });

    test('leg 2 future shift stays isolated and a reader of the next day is caught', async () => {
        const changedBars = changeBars(barsB, T, 'shift');
        const changedManifests = [manifests[0], store(changedBars)];
        const clean = await replayPortfolio(changedManifests);
        expect(portfolioDifference(original, clean, 1)).toBeNull();
        expect(original.legs[1].trades.some(t => !t.open_at_end && t.exit_ms >= T)).toBe(true);
        expect(ledger(clean.legs[1])).not.toBe(ledger(original.legs[1]));

        const earlyStore = bars => store(bars.map(b => ({...b, time: b.time - DAY})));
        let leakedManifest = earlyStore(barsB);
        const runFromConfig = runModule.runFromConfig;
        const spy = jest.spyOn(runModule, 'runFromConfig').mockImplementation((config, options) =>
            runFromConfig(options.runId.includes('-01-') ? {...config, data: {manifest: leakedManifest}} : config,
                options));
        try {
            const leaky = await replayPortfolio(manifests);
            leakedManifest = earlyStore(changedBars);
            const changed = await replayPortfolio(changedManifests);
            // The injection must have fired, or the control below would test nothing
            expect(spy.mock.calls.some(([, options]) => options.runId.includes('-01-'))).toBe(true);
            expect(portfolioDifference(leaky, changed, 1))
                .toMatch(/^leg 1 (pre-cut trades differ|ledger hash differs)$/);
        } finally {
            spy.mockRestore();
        }
    });
});

const walkConfig = (manifest, candidates) => normaliseConfig({family: 'lookahead',
    base: {...STRATEGY, data: {manifest}}, from: '2023-09-01', to: '2024-01-02', trainMonths: 2, testMonths: 1,
    candidates, selection: 'expectancy_r', minTrainTrades: 1, minTrainExpectancyR: -1000});
const withoutRunIds = ({run_id, trial_id, ...trade}) => trade;
const testTrades = (result, fold) => result.trades.filter(t => t.fold === fold).map(withoutRunIds);

function windowDifference(original, changed, fold, role) {
    const a = original.folds[fold - 1];
    const b = changed.folds[fold - 1];
    const scores = f => f.candidates.map(({candidate_id, n_trades, mean_r, score}) =>
        ({candidate_id, n_trades, mean_r, score}));
    if (json(scores(a)) !== json(scores(b))) return `fold ${fold} candidate scores differ`;
    if (a.selected !== b.selected) return `fold ${fold} selected candidate differs`;
    if (role === 'test' && json(testTrades(original, fold)) !== json(testTrades(changed, fold))) {
        return `fold ${fold} test trades differ`;
    }
    return null;
}

// A tsmom base takes no tunable override (they are zones keys), so a candidate's overrides are not passed to the
// engine: every candidate runs the same tsmom replay and only the id (and a control's hook) tells them apart.
const plainCandidate = req => ({...req, candidate: {...req.candidate, overrides: {}}});

// `trainHook(req, result)` (controls only) may change what a training window returns, after the real window runner.
function realWalk(config, trainHook = null) {
    const replay = makeWindowRunner(config, {runsDir: ws.folder('runs'), trial: trial(), log: quiet,
        runFromConfig: runModule.runFromConfig, generateReport});
    const runWindow = async req => {
        const result = await replay(plainCandidate(req));
        if (req.role === 'test') return result;
        // Tsmom has no stop-based R. Score real closed training trades using a fixed BTC risk unit.
        const scored = {...result, trades: result.trades.map(t => t.open_at_end ? t :
            {...t, r_multiple: t.net_pnl_ccy / 0.01})};
        return trainHook ? trainHook(req, scored) : scored;
    };
    return runWalkForward(config, {runWindow, id: 'lookahead'});
}

// The stand-in's zones-only timeStopBars override carries the lookback length.
function dailyWindow(bars, testMonths, leak) {
    return ({from_ms, to_ms, role, candidate}) => {
        const lookback = candidate.overrides.timeStopBars;
        const nextEdge = new Date(to_ms);
        nextEdge.setUTCMonth(nextEdge.getUTCMonth() + testMonths);
        const peeks = leak && role === 'train';
        const end = peeks ? nextEdge.getTime() : to_ms;
        const closes = bars.filter(b => b.time < end && (b.time + MINUTE - D0) % DAY === 0);
        const nextWindow = closes.findIndex(b => b.time >= to_ms);
        const trades = [];
        for (let i = lookback; i + 1 < closes.length && closes[i + 1].time < to_ms; i++) {
            const entry_ms = closes[i].time + MINUTE;
            if (entry_ms < from_ms) continue;
            const j = peeks ? nextWindow + trades.length % (closes.length - nextWindow - 1) : i;
            const sign = Math.sign(closes[j].close - closes[j - lookback].close);
            const r = sign * 100 * (closes[j + 1].close / closes[j].close - 1);
            trades.push({entry_ms, exit_ms: closes[i + 1].time + MINUTE, r_multiple: r, open_at_end: false,
                trade_id: trades.length + 1, uid: `${candidate.id}-${entry_ms}`});
        }
        return {trades};
    };
}

describe.each(['real windows', 'several candidates'])('walk-forward lookahead with %s', mode => {
    const real = mode === 'real windows';
    const candidates = real ? [{}] : [2, 4, 6].map(timeStopBars => ({timeStopBars}));
    const bars = real ? barsA : dailyBars(pathFrom(20000, 240,
        [1.04, 0.99, 0.978, 1.014, 0.965, 1.035, 1.021, 0.983, 1.005]));
    let config;
    let first;
    let original;
    const replay = (bars, leak = false) => real ? realWalk(walkConfig(store(bars), candidates)) :
        runWalkForward(config, {runWindow: dailyWindow(bars, config.testMonths, leak)});

    beforeAll(async () => {
        config = walkConfig(store(bars), candidates);
        [first] = buildFolds(config);
        original = await (real ? realWalk(config) : replay(bars));
        expect(original.folds).toHaveLength(2);
        for (const fold of original.folds) {
            expect(fold.selected).not.toBeNull();
            expect(testTrades(original, fold.fold).length).toBeGreaterThan(0);
        }
    });

    test.each(['shift', 'reflect'])('changing bars after window ends with %s', async kind => {
        const afterTrain = await replay(changeBars(bars, first.train_to_ms, kind));
        expect(windowDifference(original, afterTrain, first.fold, 'train')).toBeNull();
        const afterTest = await replay(changeBars(bars, first.test_to_ms, kind));
        expect(windowDifference(original, afterTest, first.fold, 'test')).toBeNull();
        for (const result of [afterTrain, afterTest]) {
            expect(result.folds.every(f => !f.flat)).toBe(true);
        }
        expect(testTrades(afterTest, 2)).not.toEqual(testTrades(original, 2));
    });

    if (real) {
        test('the stitched first fold matches a replay ending at its test boundary', async () => {
            const shortBars = changeBars(bars, first.test_to_ms, 'truncate');
            // Raw to dates end at midnight. Use the exact 08:00 boundary in the normalised config.
            const short = await realWalk({...walkConfig(store(shortBars), candidates), to: first.test_to});
            expect(short.folds).toHaveLength(1);
            const firstFoldTrades = original.trades.filter(t => t.fold <= 1);
            expect(short.trades.map(withoutRunIds)).toEqual(firstFoldTrades.map(withoutRunIds));
        });
    } else {
        test('selection discriminates between lookbacks and catches training on the next window', async () => {
            expect(original.folds.some(f => new Set(f.candidates.map(c => c.score)).size > 1)).toBe(true);
            const changed = changeBars(bars, first.train_to_ms, 'reflect');
            expect(windowDifference(original, await replay(changed), first.fold, 'train')).toBeNull();
            const leaky = await replay(bars, true);
            const leakyChanged = await replay(changed, true);
            expect(windowDifference(leaky, leakyChanged, first.fold, 'train'))
                .toMatch(/^fold 1 (candidate scores differ|selected candidate differs)$/);
        });
    }
});

describe('portfolio pooled summary of pre-cut trades lookahead', () => {
    let clock;
    let manifests;
    let original;
    // Tsmom trades carry no R multiple, so the pooled figures would be empty. Give each closed trade its own net PnL
    // over a fixed risk unit: a function of that trade alone.
    const withR = trades => trades.map(t => t.open_at_end ? t : {...t, r_multiple: t.net_pnl_ccy / 0.01});
    const meanAbsR = legs => {
        const all = legs.flatMap(leg => leg.trades.filter(t => Number.isFinite(t.r_multiple)));
        return all.reduce((a, t) => a + Math.abs(t.r_multiple), 0) / all.length;
    };

    // The real runPortfolio, with its own pooled step (portfolio.summarise) fed only the trades closed before T.
    // `leak` rescales R by a mean taken over every trade of every leg, the future ones included.
    async function pooledBeforeCut(legManifests, leak = false) {
        const realRun = runModule.runFromConfig;
        const realSummarise = portfolio.summarise;
        const runSpy = jest.spyOn(runModule, 'runFromConfig').mockImplementation(async (config, options) => {
            const result = await realRun(config, options);
            return {...result, trades: withR(result.trades)};
        });
        const summariseSpy = jest.spyOn(portfolio, 'summarise').mockImplementation(input => {
            const scale = leak ? 1 / meanAbsR(input.legs) : 1;
            return realSummarise({...input, legs: input.legs.map(l => ({...l, trades: l.trades &&
                closedBefore(l.trades).map(t => ({...t, r_multiple: t.r_multiple * scale}))}))});
        });
        try {
            const result = await replayPortfolio(legManifests);
            expect(summariseSpy).toHaveBeenCalledTimes(1);
            return result;
        } finally {
            runSpy.mockRestore();
            summariseSpy.mockRestore();
        }
    }
    const pooledDifference = (a, b) => {
        if (json(a.summary.pooled) !== json(b.summary.pooled)) return 'pooled figures differ';
        return json(a.summary.overlap) === json(b.summary.overlap) ? null : 'pooled overlap weeks differ';
    };

    beforeAll(async () => {
        const startTrial = trials.startTrial;
        clock = jest.spyOn(trials, 'startTrial').mockImplementation((input, options) =>
            startTrial(input, {...options, time: new Date(D0)}));
        manifests = [store(barsA), store(barsB)];
        original = await pooledBeforeCut(manifests);
    });
    afterAll(() => clock.mockRestore());

    test('the pooled figures from trades closed before T do not change when leg 2 changes from T on', async () => {
        // Not vacuous: the pooled step has R multiples to pool and overlap weeks to report
        expect(original.summary.pooled.trades_with_r).toBeGreaterThan(0);
        expect(original.summary.overlap.weeks.length).toBeGreaterThan(0);
        for (const kind of ['shift', 'reflect', 'nudge']) {
            const changed = await pooledBeforeCut([manifests[0], store(changeBars(barsB, T, kind))]);
            expect(ledger(changed.legs[1])).not.toBe(ledger(original.legs[1]));
            expect(pooledDifference(original, changed)).toBeNull();
        }
    });

    test('a pooled step that normalises with the full sample of both legs is caught', async () => {
        const changedManifests = [manifests[0], store(changeBars(barsB, T, 'reflect'))];
        const leaky = await pooledBeforeCut(manifests, true);
        const leakyChanged = await pooledBeforeCut(changedManifests, true);
        expect(pooledDifference(leaky, leakyChanged)).toMatch(/^pooled (figures|overlap weeks) differ$/);
        // The same wrapper without the leak passes, so the difference comes from the leak alone
        expect(pooledDifference(original, await pooledBeforeCut(changedManifests))).toBeNull();
    });
});

describe('walk-forward lookahead through the real selection path', () => {
    const candidates = [2, 4, 6].map(timeStopBars => ({timeStopBars}));
    let first;
    let original;

    // A candidate-scoring hook that reads the next window: each training trade's R gets the `lookback`-day momentum
    // signal times the move of the NEXT month's daily closes (weighted by the lookback so the three candidates
    // score differently), taken from `bars`. It runs after the real window
    // runner, so the real runWalkForward, scoreTrades, selectCandidate and checkWindowTrades see its result.
    const peekAtNextWindow = (bars, testMonths) => (req, result) => {
        const lookback = req.candidate.overrides.timeStopBars;
        const edge = new Date(req.to_ms);
        edge.setUTCMonth(edge.getUTCMonth() + testMonths);
        const closes = bars.filter(b => (b.time + MINUTE - D0) % DAY === 0);
        let bonus = 0;
        for (let j = Math.max(lookback, closes.findIndex(b => b.time >= req.to_ms)); j + 1 < closes.length &&
            closes[j + 1].time < edge.getTime(); j++) {
            bonus += Math.sign(closes[j].close - closes[j - lookback].close) * lookback *
                (closes[j + 1].close / closes[j].close - 1);
        }
        return {...result, trades: result.trades.map(t => t.open_at_end ? t :
            {...t, r_multiple: t.r_multiple + bonus})};
    };
    const replay = (bars, leak) => {
        const config = walkConfig(store(bars), candidates);
        return realWalk(config, leak ? peekAtNextWindow(bars, config.testMonths) : null);
    };

    beforeAll(async () => {
        [first] = buildFolds(walkConfig(store(barsA), candidates));
        original = await replay(barsA, false);
        expect(original.folds).toHaveLength(2);
        // Every candidate really trades in training, so a leak in the score has trades to act on
        expect(original.folds.every(f => f.candidates.length === 3 && f.candidates.every(c => c.n_trades > 0)))
            .toBe(true);
    });

    test('a scorer that reads the next window is caught, and the clean path passes', async () => {
        const changed = changeBars(barsA, first.train_to_ms, 'reflect');
        expect(windowDifference(original, await replay(changed, false), first.fold, 'train')).toBeNull();
        const leaky = await replay(barsA, true);
        const leakyChanged = await replay(changed, true);
        // The leak must reach selection, or the check below tests nothing
        expect(leaky.folds.some(f => new Set(f.candidates.map(c => c.score)).size > 1)).toBe(true);
        expect(windowDifference(leaky, leakyChanged, first.fold, 'train'))
            .toMatch(/^fold 1 (candidate scores differ|selected candidate differs)$/);
    });

    test('a training window widened into the test window is rejected by the runner', async () => {
        const config = walkConfig(store(barsA), candidates);
        const inner = makeWindowRunner(config, {runsDir: ws.folder('runs'), trial: trial(), log: quiet,
            runFromConfig: runModule.runFromConfig, generateReport});
        const widen = req => inner(plainCandidate(req.role !== 'train' ? req :
            {...req, to: first.test_to, to_ms: first.test_to_ms}));
        await expect(runWalkForward(config, {runWindow: widen, id: 'lookahead'}))
            .rejects.toMatchObject({code: 'OUTSIDE_WINDOW'});
    });
});
