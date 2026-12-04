/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Variant V09 (issue #104, docs/sizing.md): volatility target and capped fractional Kelly, off by default.
// The pure rules, the engine wiring (closed bars and closed trades only), and the default-off rule for run configs.

const rs = require('../src/engine/risksizing');
const {MAX_RISK_PCT} = require('../src/engine/sizing');
const {normaliseConfig, engineParams, resolveCosts, trialInput} = require('../scripts/backtest/run');
const {hashJson} = require('../src/backtest/runner');
const {createParams, DEFAULT_PARAMS} = require('../src/engine/params');
const TradingLogic = require('../src/tradinglogic');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const {makeLogic, useFixedClock, HTF} = require('./fixtures/harness');
const {NOW} = require('./fixtures/candles');

const MIN = 60000;
const ON = {volTarget: {}, kelly: {}};
const resolved = rs.resolveRiskSizing(ON);

// ---------------------------------------------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------------------------------------------

describe('resolveRiskSizing', () => {
    test('an empty part takes the pre-registered defaults (docs/sizing.md)', () => {
        expect(resolved).toEqual({
            volTarget: {shortBars: 30, longBars: 90, maxScale: 2},
            kelly: {fraction: 0.5, lookbackTrades: 50, minTrades: 30, minRiskPct: 0.0025, maxRiskPct: 0.02}
        });
    });

    test('a missing or null part is off; a value given replaces its default only', () => {
        expect(rs.resolveRiskSizing({kelly: {fraction: 0.25}})).toEqual({volTarget: null,
            kelly: Object.assign({}, rs.DEFAULTS.kelly, {fraction: 0.25})});
        expect(rs.resolveRiskSizing({volTarget: {}, kelly: null}).kelly).toBeNull();
    });

    test.each([
        [{}, /needs volTarget, kelly or both/],
        [{volTarget: null}, /needs volTarget, kelly or both/],
        ['on', /riskSizing must be an object/],
        [[], /riskSizing must be an object/],
        [{kelly: true}, /kelly must be an object/],
        [{vol: {}}, /unknown key vol/],
        [{kelly: {half: true}}, /kelly: unknown key half/],
        [{volTarget: {shortBars: 1}}, /shortBars must be an integer, 2 or more/],
        [{volTarget: {shortBars: 30, longBars: 30}}, /longBars must be an integer above shortBars/],
        [{volTarget: {maxScale: 0}}, /maxScale must be a number above 0/],
        [{volTarget: {maxScale: Infinity}}, /maxScale must be a number above 0/],
        [{kelly: {fraction: 0}}, /fraction must be in \(0, 1\]/],
        [{kelly: {fraction: 1.5}}, /fraction must be in \(0, 1\]/],
        [{kelly: {lookbackTrades: 1}}, /lookbackTrades must be an integer, 2 or more/],
        [{kelly: {minTrades: 60}}, /minTrades must be an integer from 2 to lookbackTrades/],
        [{kelly: {minTrades: 1}}, /minTrades must be an integer from 2 to lookbackTrades/],
        [{kelly: {maxRiskPct: 0.03}}, /maxRiskPct must be above 0 and at most 0.02/],
        [{kelly: {minRiskPct: 0.05}}, /minRiskPct must be above 0 and at most maxRiskPct/],
        [{kelly: {minRiskPct: 0}}, /minRiskPct must be above 0 and at most maxRiskPct/]
    ])('%j is refused', (raw, message) => {
        expect(() => rs.resolveRiskSizing(raw)).toThrow(message);
    });
});

describe('assertRiskSizing', () => {
    const p = (o) => createParams(o);

    test('a missing key passes anywhere, live too', () => {
        expect(() => rs.assertRiskSizing(p({}), false)).not.toThrow();
    });

    test('a backtest with spec sizing passes', () => {
        expect(() => rs.assertRiskSizing(p({riskSizing: ON}), true)).not.toThrow();
    });

    test('refused outside a backtest, with legacy sizing, or when invalid', () => {
        expect(() => rs.assertRiskSizing(p({riskSizing: ON}), false)).toThrow(/backtests only/);
        expect(() => rs.assertRiskSizing(p({riskSizing: ON, sizingMode: 'legacy'}), true))
            .toThrow(/needs sizingMode 'spec'/);
        expect(() => rs.assertRiskSizing(p({riskSizing: {}}), true)).toThrow(/needs volTarget/);
    });

    test('the engine refuses it at construction and again at init when set later', async () => {
        expect(() => new TradingLogic(new FakeDataConnector(), false, {params: {riskSizing: ON}}))
            .toThrow(/backtests only/);
        expect(() => new TradingLogic(new FakeDataConnector(), false, {params: {riskSizing: ON}, backtest: true}))
            .not.toThrow();
        const tl = new TradingLogic(new FakeDataConnector(), false, {});
        tl.params.riskSizing = ON;
        await expect(tl.init()).rejects.toThrow(/backtests only/);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Volatility target
// ---------------------------------------------------------------------------------------------------------------

describe('volatility target', () => {
    test('logReturnVol is the sample standard deviation of the last n log returns, by hand', () => {
        // Closes 100, 110, 99, 99: log returns ln(1.1) = 0.0953102, ln(0.9) = -0.1053605, 0. Mean -0.0033501.
        // Deviations 0.0986603, -0.1020104, 0.0033501; squares 0.0097339, 0.0104061, 0.0000112;
        // sum 0.0201512 / 2 = 0.0100756; sqrt 0.1003773
        expect(rs.logReturnVol([100, 110, 99, 99], 3)).toBeCloseTo(0.1003773, 6);
        // Only the last n + 1 closes count
        expect(rs.logReturnVol([5, 1000, 100, 110, 99, 99], 3)).toBeCloseTo(0.1003773, 6);
        expect(rs.logReturnVol([100, 110], 3)).toBeNaN();
        expect(rs.logReturnVol([100, 0, 110, 99], 3)).toBeNaN();
    });

    const cfg = {shortBars: 2, longBars: 4, maxScale: 2};
    const bars = (closes) => closes.map((close) => ({close}));

    test('scale = long volatility over short volatility', () => {
        // A calm tail after a rough start: the short window is calmer, so the scale is above 1
        const closes = [100, 120, 90, 100, 101, 100];
        const v = rs.volScale(bars(closes), cfg);
        expect(v.ready).toBe(true);
        expect(v.scale).toBeCloseTo(Math.min(rs.logReturnVol(closes, 4) / rs.logReturnVol(closes, 2), 2), 12);
        // A rough tail: the scale is below 1
        const rough = [100, 101, 100, 101, 120, 90];
        expect(rs.volScale(bars(rough), cfg).scale).toBeLessThan(1);
    });

    test('capped at maxScale; a zero short volatility takes the cap', () => {
        expect(rs.volScale(bars([100, 150, 80, 100, 100.01, 100]), cfg).scale).toBe(2);
        expect(rs.volScale(bars([100, 150, 80, 100, 100, 100]), cfg).scale).toBe(2);
    });

    test('warm-up: fewer than longBars + 1 closed bars gives scale 1', () => {
        expect(rs.volScale(bars([100, 120, 90, 100]), cfg)).toMatchObject({scale: 1, ready: false});
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Kelly
// ---------------------------------------------------------------------------------------------------------------

describe('capped fractional Kelly', () => {
    test('kellyFraction is p / L - q / W for wins and losses, by hand', () => {
        // 4 wins of 3R, 6 losses of 1R: p 0.4, q 0.6, W 3, L 1. 0.4 - 0.6 / 3 = 0.2
        expect(rs.kellyFraction([3, 3, 3, 3, -1, -1, -1, -1, -1, -1])).toBeCloseTo(0.2, 12);
        // Losses of 1.2R (fees past the stop): 0.4 / 1.2 - 0.6 / 3 = 0.133333
        expect(rs.kellyFraction([3, 3, 3, 3, -1.2, -1.2, -1.2, -1.2, -1.2, -1.2])).toBeCloseTo(0.1333333, 6);
        // A 0R trade dilutes p and q: p 0.4, q 0.4, W 2, L 1: (0.8 - 0.4) / (2 x 1 x 0.8) = 0.25
        expect(rs.kellyFraction([2, 2, -1, -1, 0])).toBeCloseTo(0.25, 12);
        // No edge: 1 win of 1R, 1 loss of 1R
        expect(rs.kellyFraction([1, -1])).toBeCloseTo(0, 12);
    });

    test('it maximises the expected log growth of the two-outcome model', () => {
        const trades = [2.5, 3, -1, -1, -0.8, 1.5, -1, -1.1, 3, -1];
        const f = rs.kellyFraction(trades);
        const wins = trades.filter((r) => r > 0);
        const losses = trades.filter((r) => r < 0);
        const W = wins.reduce((a, b) => a + b) / wins.length;
        const L = -losses.reduce((a, b) => a + b) / losses.length;
        const g = (x) => wins.length * Math.log(1 + x * W) + losses.length * Math.log(1 - x * L);
        expect(g(f)).toBeGreaterThan(g(f - 0.01));
        expect(g(f)).toBeGreaterThan(g(f + 0.01));
    });

    test('no loss is +Infinity, no win -Infinity, neither NaN', () => {
        expect(rs.kellyFraction([1, 2])).toBe(Infinity);
        expect(rs.kellyFraction([-1, -2])).toBe(-Infinity);
        expect(rs.kellyFraction([0, 0])).toBeNaN();
    });

    const k = (o = {}) => Object.assign({}, rs.DEFAULTS.kelly, {minTrades: 4, lookbackTrades: 10}, o);

    test('warm-up: fewer than minTrades closed trades gives null (the caller keeps riskPct)', () => {
        expect(rs.kellyRisk([3, -1, -1], k())).toEqual({riskPct: null, full: NaN, trades: 3});
    });

    test('half Kelly, kept between minRiskPct and maxRiskPct', () => {
        // Full Kelly 0.2 (above): half is 0.1, capped at 0.02
        expect(rs.kellyRisk([3, 3, 3, 3, -1, -1, -1, -1, -1, -1], k()).riskPct).toBe(0.02);
        // 3 wins of 1.1R, 7 losses of 1R: 0.3 - 0.7 / 1.1 = -0.336: floored at 0.0025
        expect(rs.kellyRisk([1.1, 1.1, 1.1, -1, -1, -1, -1, -1, -1, -1], k()).riskPct).toBe(0.0025);
        // Inside the band: 5 wins of 1.05R, 5 losses of 1R: 0.5 - 0.5 / 1.05 = 0.0238095; half 0.0119048
        expect(rs.kellyRisk([1.05, -1, 1.05, -1, 1.05, -1, 1.05, -1, 1.05, -1], k()).riskPct)
            .toBeCloseTo(0.0119048, 6);
        // All 0R: the floor
        expect(rs.kellyRisk([0, 0, 0, 0], k()).riskPct).toBe(0.0025);
        // No loss yet: the cap
        expect(rs.kellyRisk([1, 1, 1, 1], k()).riskPct).toBe(0.02);
    });

    test('only the last lookbackTrades trades count', () => {
        const old = [-1, -1, -1, -1, -1, -1];
        const recent = [3, 3, 3, 3, -1, -1, -1, -1, -1, -1];
        expect(rs.kellyRisk(old.concat(recent), k())).toEqual(rs.kellyRisk(recent, k()));
    });

    test('tradeR: the equity change over start equity, over the share risked', () => {
        // Risked 1% of 2 BTC; lost 0.02 BTC: -1R. Gained 0.05 BTC: 2.5R
        expect(rs.tradeR({pnl: -0.02, startEquity: 2, riskFraction: 0.01})).toBeCloseTo(-1, 12);
        expect(rs.tradeR({pnl: 0.05, startEquity: 2, riskFraction: 0.01})).toBeCloseTo(2.5, 12);
        for (const bad of [{pnl: NaN, startEquity: 1, riskFraction: 0.01}, {pnl: 1, startEquity: 0, riskFraction: 0.01},
            {pnl: 1, startEquity: 1, riskFraction: 0}, {pnl: 1, startEquity: 1}]) {
            expect(rs.tradeR(bad)).toBeNaN();
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Combined
// ---------------------------------------------------------------------------------------------------------------

describe('riskFraction', () => {
    const calm = [100, 150, 80, 100, 100.01, 100].map((close) => ({close}));
    const cfg = {volTarget: {shortBars: 2, longBars: 4, maxScale: 2},
        kelly: Object.assign({}, rs.DEFAULTS.kelly, {minTrades: 4, lookbackTrades: 10})};
    const winners = [3, 3, 3, 3, -1, -1, -1, -1, -1, -1];

    test('before warm-up of both parts it is riskPct (fixed-fraction sizing)', () => {
        const r = rs.riskFraction({baseRiskPct: 0.01, config: cfg, closedBars: calm.slice(0, 3), tradeRs: [3]});
        expect(r.riskPct).toBe(0.01);
        expect(r.base).toBe(0.01);
    });

    test('Kelly sets the base, the vol scale multiplies it, never above MAX_RISK_PCT', () => {
        // Kelly 0.02 x scale 2 = 0.04: held at 0.02
        expect(rs.riskFraction({baseRiskPct: 0.01, config: cfg, closedBars: calm, tradeRs: winners}).riskPct)
            .toBe(MAX_RISK_PCT);
        // Vol only: 0.01 x 2
        expect(rs.riskFraction({baseRiskPct: 0.01, config: {volTarget: cfg.volTarget, kelly: null}, closedBars: calm,
            tradeRs: []}).riskPct).toBeCloseTo(0.02, 12);
        // Kelly only, floored
        expect(rs.riskFraction({baseRiskPct: 0.01, config: {volTarget: null, kelly: cfg.kelly}, closedBars: [],
            tradeRs: [-1, -1, -1, -1]}).riskPct).toBe(0.0025);
    });

    test('never above MAX_RISK_PCT for any input (property check over many draws)', () => {
        let seed = 7;
        const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
        for (let i = 0; i < 500; i++) {
            const closes = Array.from({length: 8}, () => ({close: 50 + 100 * rand()}));
            const trades = Array.from({length: 12}, () => (rand() < 0.5 ? -1 : 6 * rand()));
            const r = rs.riskFraction({baseRiskPct: 0.02, config: cfg, closedBars: closes, tradeRs: trades});
            expect(r.riskPct).toBeLessThanOrEqual(MAX_RISK_PCT);
            expect(r.riskPct).toBeGreaterThan(0);
        }
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Engine wiring
// ---------------------------------------------------------------------------------------------------------------

describe('TradingLogic with riskSizing (backtest)', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    const HTF_MS = HTF * MIN;
    // Closed HTF bars ending at NOW (the last opened at NOW - HTF, so it has closed), closes given oldest first
    const htfBars = (closes, end = NOW) => closes.map((close, i) => ({time: end - (closes.length - i) * HTF_MS,
        open: close, high: close + 1, low: close - 1, close: close, volume: 1}));

    function logic(riskSizing, bars = {}) {
        return makeLogic({price: 10000, bars: bars, logic: {backtest: true, params: {riskSizing: riskSizing}}}).tl;
    }

    function bracket(tl, stop = 9900, entry = 10000, target = 10300) {
        const blank = tl.getBracketOrderBlank();
        return tl.createCompleteBracketOrder(stop < entry ? blank.BUY : blank.SELL, stop, entry, target, {});
    }

    test('without the key the size is the fixed 1% size (9330, tradinglogic.sizing test) and nothing is kept', () => {
        const tl = makeLogic({price: 10000}).tl;
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(9330);
        tl.recordSizingTrade({pnl: 1, startEquity: 1, riskFraction: 0.01});
        expect(tl._sizingTradeRs).toEqual([]);
        expect(tl.getRiskShare()).toBe(0.01);
    });

    test('before warm-up the size is the fixed 1% size', () => {
        const tl = logic(ON);
        expect(tl.getBracketTradeSize(bracket(tl)).size).toBe(9330);
    });

    test('a warmed-up Kelly of 2% doubles the risk: 0.02 / 1.070815e-6 = 18677, down to 18670', () => {
        const tl = logic({kelly: {minTrades: 4, lookbackTrades: 10}});
        for (const r of [3, 3, 3, 3, -1, -1, -1, -1, -1, -1]) {
            tl.recordSizingTrade({pnl: r * 0.01, startEquity: 1, riskFraction: 0.01});
        }
        const sized = tl.getBracketTradeSize(bracket(tl));
        expect(sized.size).toBe(18670);
        // The risk limits see the real loss at the stop, at most 2% (T24, never bypassed)
        expect(sized.riskFraction).toBeLessThanOrEqual(MAX_RISK_PCT);
        expect(sized.riskFraction).toBeCloseTo(18670 * 1.070815e-6, 8);
        // An open trade with no recorded risk counts as the most it could be
        expect(tl.getRiskShare()).toBe(MAX_RISK_PCT);
    });

    test('recordSizingTrade keeps lookbackTrades R multiples and skips unknown ones', () => {
        const tl = logic({kelly: {minTrades: 2, lookbackTrades: 3}});
        for (const pnl of [0.01, -0.01, 0.02, -0.01]) {
            tl.recordSizingTrade({pnl: pnl, startEquity: 1, riskFraction: 0.01});
        }
        tl.recordSizingTrade({pnl: NaN, startEquity: 1, riskFraction: 0.01});
        expect(tl._sizingTradeRs.map((r) => Math.round(r * 1e9) / 1e9)).toEqual([-1, 2, -1]);
    });

    test('a vol-only setting keeps no trades', () => {
        const tl = logic({volTarget: {}});
        tl.recordSizingTrade({pnl: 0.01, startEquity: 1, riskFraction: 0.01});
        expect(tl._sizingTradeRs).toEqual([]);
    });

    test('the vol scale reads closed HTF bars only: the forming bar and later bars change nothing', () => {
        const closes = [100, 150, 80, 100, 100.01, 100];
        const cfg = {volTarget: {shortBars: 2, longBars: 4, maxScale: 2}};
        const past = htfBars(closes);
        const base = logic(cfg, {[HTF]: past}).getRiskSizingFraction();
        expect(base.vol.ready).toBe(true);
        expect(base.vol.scale).toBe(2);
        // A bar opened at NOW (still forming) and bars far in the future, with wild prices
        const forming = {time: NOW, open: 100, high: 500, low: 1, close: 400, volume: 1};
        const future = htfBars([1, 900, 3, 700], NOW + 10 * HTF_MS);
        const leaked = logic(cfg, {[HTF]: past.concat([forming], future)}).getRiskSizingFraction();
        expect(leaked).toEqual(base);
        // The same bars with a rough last CLOSED bar do change it: the test can see a change in the past
        const rough = htfBars([100, 150, 80, 100, 100.01, 160]);
        expect(logic(cfg, {[HTF]: rough}).getRiskSizingFraction().vol.scale).toBeLessThan(2);
    });
});

describe('TradeManager hands each closed trade to the sizing with the risk it took at entry', () => {
    test('releaseBracket passes the recorded risk share; recordTradeResult gives the equity change', () => {
        const {tl} = makeLogic({price: 10000, logic: {backtest: true,
            params: {riskSizing: {kelly: {minTrades: 2, lookbackTrades: 5}}}}});
        const tm = tl.tradeManager;
        const seen = [];
        const original = tl.recordSizingTrade.bind(tl);
        tl.recordSizingTrade = (x) => {
            seen.push(x);
            original(x);
        };
        tm._openRisk.set('u1', 0.01);
        tm._tradeEquity.set('u1', 1);
        tl.riskLimits.observeEquity(0.98);
        jest.spyOn(tm, 'observeRiskEquity').mockImplementation(() => {});
        tm.releaseBracket('u1');
        expect(seen).toHaveLength(1);
        expect(seen[0].startEquity).toBe(1);
        expect(seen[0].riskFraction).toBe(0.01);
        expect(seen[0].pnl).toBeCloseTo(-0.02, 12);
        expect(tl._sizingTradeRs[0]).toBeCloseTo(-2, 9);
        expect(tm._openRisk.has('u1')).toBe(false);
    });

    test('a bracket whose entry never filled records nothing', () => {
        const {tl} = makeLogic({price: 10000, logic: {backtest: true, params: {riskSizing: {kelly: {}}}}});
        const spy = jest.spyOn(tl, 'recordSizingTrade');
        tl.tradeManager._openRisk.set('u2', 0.01);
        tl.tradeManager.releaseBracket('u2');
        expect(spy).not.toHaveBeenCalled();
    });

    test('a host without recordSizingTrade is fine (the hook is optional)', () => {
        const {tl} = makeLogic({price: 10000});
        const tm = tl.tradeManager;
        tm.host = Object.assign(Object.create(Object.getPrototypeOf(tl)), tl, {recordSizingTrade: undefined});
        tm._tradeEquity.set('u3', 1);
        jest.spyOn(tm, 'observeRiskEquity').mockImplementation(() => {});
        expect(() => tm.recordTradeResult('u3', 0.01)).not.toThrow();
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Default-off rule for run configs
// ---------------------------------------------------------------------------------------------------------------

describe('run config (default-off rule)', () => {
    const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
    // Recorded on master at 1b597fe with this config, before this change: hashJson(config) and trialInput's paramHash
    const MASTER_CONFIG_HASH = '4474fec3ea9d9d74aa456a3942e32994e1c4ed79e80551551ce5ebcc2be1abe2';
    const MASTER_PARAM_HASH = '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558';
    const paramHash = (c) => hashJson({instrument: c.instrument, venue: c.venue, timeframes: c.timeframes,
        params: createParams(engineParams(c)), costs: resolveCosts(c)});

    test('a config without riskSizing hashes as on master and carries no sizing key', () => {
        const c = normaliseConfig(base);
        expect(c).not.toHaveProperty('riskSizing');
        expect(engineParams(c)).not.toHaveProperty('riskSizing');
        expect(createParams(engineParams(c))).toEqual(createParams(Object.assign({}, engineParams(c))));
        expect(DEFAULT_PARAMS).not.toHaveProperty('riskSizing');
        expect(hashJson(c)).toBe(MASTER_CONFIG_HASH);
        expect(paramHash(c)).toBe(MASTER_PARAM_HASH);
    });

    test('riskSizing is written out in full into the config and the engine parameters, and changes both hashes', () => {
        const c = normaliseConfig(Object.assign({riskSizing: {volTarget: {}, kelly: {fraction: 0.25}}}, base));
        const expected = {volTarget: rs.DEFAULTS.volTarget, kelly: Object.assign({}, rs.DEFAULTS.kelly,
            {fraction: 0.25})};
        expect(c.riskSizing).toEqual(expected);
        expect(engineParams(c).riskSizing).toEqual(expected);
        expect(hashJson(c)).not.toBe(MASTER_CONFIG_HASH);
        expect(paramHash(c)).not.toBe(MASTER_PARAM_HASH);
    });

    test('the trial record carries riskSizing in its params', () => {
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v09-'));
        const manifest = path.join(dir, 'manifest.json');
        fs.writeFileSync(manifest, JSON.stringify({files: {}}));
        try {
            const c = normaliseConfig(Object.assign({}, base, {data: {manifest}, riskSizing: ON}));
            const input = trialInput(c, hashJson(c), 'r', {family: 'f', purpose: 'p'});
            expect(input.params.riskSizing).toEqual(resolved);
            const off = normaliseConfig(Object.assign({}, base, {data: {manifest}}));
            expect(trialInput(off, hashJson(off), 'r', {family: 'f', purpose: 'p'}).params)
                .not.toHaveProperty('riskSizing');
        } finally {
            fs.rmSync(dir, {recursive: true, force: true});
        }
    });

    test.each([
        [{riskSizing: {}}, /Config riskSizing needs volTarget/],
        [{riskSizing: {kelly: {fraction: 2}}}, /Config riskSizing kelly.fraction/],
        [{riskSizing: ON, sizingMode: 'legacy'}, /Config riskSizing needs sizingMode 'spec'/],
        [{riskSizing: ON, strategy: 'tsmom'}, /riskSizing applies to the zones strategy only/],
        [{riskSizing: ON, strategy: 'carry', fundingHistory: 'f.csv'}, /riskSizing applies to the zones strategy/]
    ])('%j is refused', (extra, message) => {
        expect(() => normaliseConfig(Object.assign({}, base, extra))).toThrow(message);
    });
});
