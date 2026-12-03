/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Cost-aware minimum risk (variant V13, issue #180, docs/variant-min-risk-cost.md): the rule on hand-computed cases,
// the default-off rule (config hash and param hash as on master), the run command's cost figures against the
// simulated broker's, the engine's refusal to start without them, the decision record, and both engine paths
// agreeing with the filter off and on.

const minRiskCost = require('../src/engine/minriskcost');
const SimBroker = require('../src/backtest/simbroker');
const StrategyEngine = require('../src/engine/strategyengine');
const TradingLogic = require('../src/tradinglogic');
const {normaliseConfig, engineParams, resolveCosts} = require('../scripts/backtest/run');
const {hashJson} = require('../src/backtest/runner');
const {createParams} = require('../src/engine/params');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF} = require('./fixtures/harness');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');

const ORDER_TYPES = new FakeDataConnector().getOrderTypes();
// Default costs (issue #180): maker 0.015%, taker 0.035%, 2 ticks of slippage
const DEFAULTS = {minRiskMakerFee: 0.00015, minRiskTakerFee: 0.00035, minRiskSlippageTicks: 2};
const on = (n, extra) => Object.assign({minRiskCostMultiple: n}, DEFAULTS, extra || {});

describe('the rule on hand-computed cases', () => {
    // Inverse BTC-PERPETUAL, tick 0.5, entry 97,000. Limit entry: cost = 0.00015 + 0.00035 + 2 x 0.5 / 97000
    // = 0.0005 + 1/97000 = 0.051031% of price. N = 10 needs 10 x (0.0005 x 97000 + 1) = $495 = 0.5103% (the issue's
    // worked example: "a stop at least 0.51% from the entry (about $495)").
    const btc = {entry: 97000, tickSize: 0.5};

    test('worked example: limit buy at $97,000, N = 10, default costs needs a stop $495 (0.51%) away', () => {
        const pass = minRiskCost.check(Object.assign({stop: 96505, entryKind: 'limit'}, btc), on(10));
        expect(pass.minRiskCost.costFraction).toBeCloseTo(0.0005 + 1 / 97000, 15);
        expect(pass.minRiskCost.requiredFraction * 97000).toBeCloseTo(495, 9);
        expect(pass.minRiskCost.requiredFraction * 100).toBeCloseTo(0.5103, 4);
        // The exact boundary passes: risk fraction equal to N x cost
        expect(pass.blocked).toBeNull();
        expect(pass.minRiskCost).toMatchObject({multiple: 10, entryKind: 'limit'});
        expect(pass.minRiskCost.riskFraction).toBeCloseTo(495 / 97000, 15);
        // One tick tighter is blocked, with the reason
        const block = minRiskCost.check(Object.assign({stop: 96505.5, entryKind: 'limit'}, btc), on(10));
        expect(block.blocked).toBe('Risk 0.5098% of price is under 10 x the round-trip cost 0.0510% ' +
            '(needs 0.5103%)');
    });

    test('limit sell: the same distance above the entry', () => {
        expect(minRiskCost.check(Object.assign({stop: 97495, entryKind: 'limit'}, btc), on(10)).blocked).toBeNull();
        expect(minRiskCost.check(Object.assign({stop: 97494.5, entryKind: 'limit'}, btc), on(10)).blocked)
            .not.toBeNull();
    });

    test('market and stop-market entries pay taker and slippage on the way in too', () => {
        // cost = 2 x (0.00035 + 1/97000) = 0.0007 + 2/97000; N = 10: 10 x (67.9 + 2) = $699
        for (const kind of ['market', 'stop_market']) {
            const at = (stop) => minRiskCost.check(Object.assign({stop: stop, entryKind: kind}, btc), on(10));
            expect(at(96301).minRiskCost.costFraction).toBeCloseTo(0.0007 + 2 / 97000, 15);
            expect(at(96301).blocked).toBeNull();
            expect(at(96301.5).blocked).not.toBeNull();
            // Sell side
            expect(at(97699).blocked).toBeNull();
            expect(at(97698.5).blocked).not.toBeNull();
        }
    });

    test('a linear contract (USDC-settled, tick 0.01, maker 0, taker 0.05%) at $150', () => {
        const lin = {minRiskMakerFee: 0, minRiskTakerFee: 0.0005, minRiskSlippageTicks: 2};
        const p = Object.assign({minRiskCostMultiple: 10}, lin);
        const at = (stop, kind) => minRiskCost.check({entry: 150, stop: stop, entryKind: kind, tickSize: 0.01}, p);
        // Limit buy: cost = 0 + 0.0005 + 0.02/150; N = 10 needs 10 x (0.075 + 0.02) = $0.95
        expect(at(149.05, 'limit').minRiskCost.costFraction).toBeCloseTo(0.0005 + 0.02 / 150, 15);
        expect(at(149.05, 'limit').blocked).toBeNull();
        expect(at(149.06, 'limit').blocked).not.toBeNull();
        // Market sell: cost = 2 x (0.0005 + 0.02/150); N = 10 needs 10 x (0.15 + 0.04) = $1.90
        expect(at(151.9, 'market').blocked).toBeNull();
        expect(at(151.89, 'market').blocked).not.toBeNull();
    });

    test('N scales the required distance: N = 5 and N = 20 at the worked example', () => {
        const at = (n, stop) => minRiskCost.check(Object.assign({stop: stop, entryKind: 'limit'}, btc), on(n)).blocked;
        // N = 5: $247.50; N = 20: $990
        expect(at(5, 96752.5)).toBeNull();
        expect(at(5, 96753)).not.toBeNull();
        expect(at(20, 96010)).toBeNull();
        expect(at(20, 96010.5)).not.toBeNull();
    });

    test('bad inputs are refused, never passed', () => {
        expect(() => minRiskCost.check({entry: 0, stop: 1, entryKind: 'limit', tickSize: 0.5}, on(10))).toThrow();
        expect(() => minRiskCost.check({entry: 100, stop: NaN, entryKind: 'limit', tickSize: 0.5}, on(10)))
            .toThrow();
        expect(() => minRiskCost.check({entry: 100, stop: 99, entryKind: 'limit', tickSize: 0}, on(10))).toThrow();
        expect(() => minRiskCost.check({entry: 100, stop: 99, entryKind: 'stop', tickSize: 0.5}, on(10)))
            .toThrow(/entryKind must be one of limit, market, stop_market/);
    });
});

describe('setting checks and helpers', () => {
    test('off: missing or null; on: a number above 0 with every cost figure', () => {
        expect(minRiskCost.isOn({})).toBe(false);
        expect(minRiskCost.isOn({minRiskCostMultiple: null})).toBe(false);
        expect(minRiskCost.isOn({minRiskCostMultiple: 10})).toBe(true);
        expect(() => minRiskCost.assertMinRiskCost({})).not.toThrow();
        expect(() => minRiskCost.assertMinRiskCost({minRiskCostMultiple: null})).not.toThrow();
        expect(() => minRiskCost.assertMinRiskCost(on(10))).not.toThrow();
        for (const n of [0, -1, NaN, Infinity, '10']) {
            expect(() => minRiskCost.assertMinRiskCost(on(n))).toThrow(/minRiskCostMultiple must be null/);
        }
        for (const missing of [{minRiskMakerFee: undefined}, {minRiskTakerFee: null}, {minRiskSlippageTicks: -1},
            {minRiskMakerFee: 1}, {minRiskSlippageTicks: undefined}]) {
            expect(() => minRiskCost.assertMinRiskCost(on(10, missing))).toThrow(/cost figures are missing/);
        }
    });

    test('entryKindOf reads the entry order type', () => {
        const bo = (type) => ({entry: {orderType: type}});
        expect(minRiskCost.entryKindOf(bo(ORDER_TYPES.buylimit), ORDER_TYPES)).toBe('limit');
        expect(minRiskCost.entryKindOf(bo(ORDER_TYPES.selllimit), ORDER_TYPES)).toBe('limit');
        expect(minRiskCost.entryKindOf(bo(ORDER_TYPES.buymarket), ORDER_TYPES)).toBe('market');
        expect(minRiskCost.entryKindOf(bo(ORDER_TYPES.sellmarket), ORDER_TYPES)).toBe('market');
        expect(minRiskCost.entryKindOf(bo(ORDER_TYPES.buystopmarket), ORDER_TYPES)).toBe('stop_market');
        expect(minRiskCost.entryKindOf(bo(ORDER_TYPES.sellstopmarket), ORDER_TYPES)).toBe('stop_market');
        expect(minRiskCost.entryKindOf(bo(undefined), ORDER_TYPES)).toBe('limit');
        expect(minRiskCost.entryKindOf(bo('some_other_type'), ORDER_TYPES)).toBe('limit');
    });

    test('filterBracket is null when off and checks the bracket when on', () => {
        const bo = {entry: {price: 97000, orderType: ORDER_TYPES.buylimit}, stop: {price: 96505}};
        expect(minRiskCost.filterBracket(bo, ORDER_TYPES, 0.5, {})).toBeNull();
        expect(minRiskCost.filterBracket(bo, ORDER_TYPES, 0.5, on(10)).blocked).toBeNull();
        expect(minRiskCost.filterBracket(bo, ORDER_TYPES, 0.5, on(11)).blocked).not.toBeNull();
        expect(() => minRiskCost.filterBracket(bo, ORDER_TYPES, 0.5, {minRiskCostMultiple: 10}))
            .toThrow(/refused to start/);
    });

    test('runParams (on only): an override, then the instrument commission, then the default', () => {
        const d = SimBroker.DEFAULT_FEES;
        expect(d).toEqual({makerFee: 0.00015, takerFee: 0.00035});
        const broker = {makerFee: null, takerFee: null, slippageTicks: 2};
        expect(minRiskCost.runParams(10, broker, null, d)).toEqual(on(10));
        expect(minRiskCost.runParams(10, broker, {makerFee: 0.0002, takerFee: 0.0005}, d))
            .toEqual(on(10, {minRiskMakerFee: 0.0002, minRiskTakerFee: 0.0005}));
        expect(minRiskCost.runParams(5, {makerFee: 0, takerFee: 0.001, slippageTicks: 3},
            {makerFee: 0.0002, takerFee: 0.0005}, d)).toEqual({minRiskCostMultiple: 5, minRiskMakerFee: 0,
            minRiskTakerFee: 0.001, minRiskSlippageTicks: 3});
    });
});

describe('run config: default off, and the cost figures the broker charges', () => {
    const base = {data: {manifest: 'm.json'}, from: '2024-01-01', to: '2024-02-01'};
    const ETH = {name: 'ETH-PERPETUAL', kind: 'future', inverse: true, tickSize: 0.05, contractSize: 1,
        baseCurrency: 'ETH', quoteCurrency: 'USD', settlementCurrency: 'ETH', makerFee: 0.00015, takerFee: 0.00035};
    const eth = Object.assign({instrument: 'ETH-PERPETUAL', instrumentSpec: ETH, startingEquity: 10,
        broker: {slippageTicks: 3, takerFee: 0.0005}}, base);
    const paramHash = (c) => hashJson({instrument: c.instrument, venue: c.venue, timeframes: c.timeframes,
        params: createParams(engineParams(c)), costs: resolveCosts(c)});
    // Recorded on origin/master 61bd80f, without this change: the same formula as trialInput's paramHash
    const MASTER = [
        {raw: base, config: '4474fec3ea9d9d74aa456a3942e32994e1c4ed79e80551551ce5ebcc2be1abe2',
            param: '383fcc92c8b9249c431c5d34061684007be0275a532dfa6bb05cf633c5cb2558'},
        {raw: eth, config: '607dd2040424c41202411a6ab833ad23e536fda6dab1ab99d2022711b5fc5f9d',
            param: '38e051d01f03e4e87b88787ef432db015dafc89f8a66400b4d4200fa603fb4c5'},
    ];

    test.each(MASTER.map((m, i) => [i === 0 ? 'BTC venue' : 'ETH spec', m]))(
        '%s: absent or null hashes as on master', (_, m) => {
            for (const raw of [m.raw, Object.assign({minRiskCostMultiple: null}, m.raw)]) {
                const c = normaliseConfig(raw);
                expect(c).not.toHaveProperty('minRiskCostMultiple');
                expect(engineParams(c)).not.toHaveProperty('minRiskCostMultiple');
                expect(engineParams(c)).not.toHaveProperty('minRiskMakerFee');
                expect(hashJson(c)).toBe(m.config);
                expect(paramHash(c)).toBe(m.param);
            }
        });

    test('on: N is in the config, N and the cost figures in the engine parameters, both hashes change', () => {
        const c = normaliseConfig(Object.assign({minRiskCostMultiple: 10}, base));
        expect(c.minRiskCostMultiple).toBe(10);
        expect(engineParams(c)).toMatchObject(on(10));
        expect(hashJson(c)).not.toBe(MASTER[0].config);
        expect(paramHash(c)).not.toBe(MASTER[0].param);
    });

    test('the figures are the ones a SimBroker built from the same settings charges', () => {
        for (const raw of [base, eth, Object.assign({}, base, {broker: {makerFee: 0.0001, slippageTicks: 1}})]) {
            const c = normaliseConfig(Object.assign({minRiskCostMultiple: 5}, raw));
            const p = engineParams(c);
            const costs = resolveCosts(c);
            const broker = new SimBroker(Object.assign({}, c.broker, {instruments: [costs.instrument_spec]}));
            const cfg = broker._instrument(c.instrument);
            // _fee(cfg, liquidity, amount, price): inverse contracts charge rate x amount / price, so amount = price
            expect(p.minRiskMakerFee).toBe(broker._fee(cfg, 'maker', 1, 1));
            expect(p.minRiskTakerFee).toBe(broker._fee(cfg, 'taker', 1, 1));
            expect(p.minRiskSlippageTicks).toBe(broker.slippageTicks);
            expect(broker.getInstrumentSpec(c.instrument).takerFee).toBe(p.minRiskTakerFee);
        }
    });

    test.each([0, -2, 'ten', Infinity])('minRiskCostMultiple %p is refused', (n) => {
        expect(() => normaliseConfig(Object.assign({minRiskCostMultiple: n}, base)))
            .toThrow(/Config minRiskCostMultiple must be null \(off\) or a number above 0/);
    });

    test('it is refused with V03 break_retest, whose trades it would not filter', () => {
        expect(() => normaliseConfig(Object.assign({minRiskCostMultiple: 10, zoneTradeMode: 'break_retest'}, base)))
            .toThrow(/filters the reversal trades only/);
        expect(normaliseConfig(Object.assign({minRiskCostMultiple: 10, zoneTradeMode: 'reversal'}, base))
            .minRiskCostMultiple).toBe(10);
    });

    test('the benchmarks refuse it', () => {
        expect(() => normaliseConfig(Object.assign({strategy: 'tsmom', minRiskCostMultiple: 10}, base)))
            .toThrow(/zones strategy only/);
    });
});

describe('the engine refuses to start on without cost figures', () => {
    test('TradingLogic constructor and init; StrategyEngine constructor and evaluate', async () => {
        const connector = new FakeDataConnector();
        expect(() => new TradingLogic(connector, false, {params: {minRiskCostMultiple: 10}}))
            .toThrow(/refused to start/);
        expect(() => new TradingLogic(connector, false, {params: on(10)})).not.toThrow();
        const tl = new TradingLogic(connector, false, {});
        tl.params.minRiskCostMultiple = 10;
        await expect(tl.init()).rejects.toThrow(/refused to start/);
        expect(() => new StrategyEngine({minRiskCostMultiple: 10})).toThrow(/refused to start/);
        const engine = new StrategyEngine();
        expect(() => engine.evaluate({params: {minRiskCostMultiple: 10}})).toThrow(/refused to start/);
    });
});

// ---------------------------------------------------------------------------------------------------------------
// Both engine paths, as in engine.strategyengine.unit.test.js, with the filter off and on. The fixtures trade at
// prices near 100 with a 0.5 tick: their brackets risk 4.167% or 5.435% of price against a limit-entry cost of 0.883%
// or 1.137%, so N = 0.5 keeps every bracket, N = 4.75 blocks the first kind and keeps the second, N = 5 blocks both.

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const FILTERS = {
    off: {},
    'N 0.5': {minRiskCostMultiple: 0.5, minRiskMakerFee: 0.00015, minRiskTakerFee: 0.00035, minRiskSlippageTicks: 2},
    'N 4.75': {minRiskCostMultiple: 4.75, minRiskMakerFee: 0.00015, minRiskTakerFee: 0.00035, minRiskSlippageTicks: 2},
    'N 5': {minRiskCostMultiple: 5, minRiskMakerFee: 0.00015, minRiskTakerFee: 0.00035, minRiskSlippageTicks: 2},
};

function runLogic(bars, price, filter, extra) {
    const decisions = [];
    const params = Object.assign({minOddsEnhancerScore: 0}, filter, extra);
    const {tl} = makeLogic({bars: bars, price: price, logic: {params: params, onDecision: (d) => decisions.push(d)}});
    for (const tf of [HTF, ITF, LTF]) {
        tl.assessTimeFrame(tf);
        tl.determineByTimeFrame(tf);
    }
    return {queued: [...tl.getQueuedOrders().keys()], decisions: decisions, tl: tl};
}

function runEngine(bars, price, filter, extra) {
    const engine = new StrategyEngine(Object.assign({minOddsEnhancerScore: 0}, filter, extra));
    const r = engine.evaluate({timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: bars[HTF], ITF: bars[ITF], LTF: bars[LTF]}, prices: {HTF: price, ITF: price, LTF: price},
        now: f.NOW, orderTypes: ORDER_TYPES});
    return r.intents;
}

const LTF_SERIES = {TRADE: f.TRADE, DBR: f.DBR, RBD: f.RBD, DBR_FULL_RETEST: f.DBR_FULL_RETEST};
const PRICES = [f.TRADE_PRICE, f.CURVE_PRICES.high, f.CURVE_PRICES.low, 15];
const ITF_SERIES = {TRADE: f.TRADE, strongUp: f.TREND.strongUp, down: f.TREND.down, sideways: f.TREND.sideways};
const ENTRY = {limit: {}, confirmation: {scoreMode: 'seiden', seidenLimitMinScore: 10, seidenConfirmMinScore: 0}};
const cases = [];
for (const name of Object.keys(FILTERS)) {
    for (const i of Object.keys(ITF_SERIES)) {
        for (const l of Object.keys(LTF_SERIES)) {
            for (const price of PRICES) {
                for (const entry of Object.keys(ENTRY)) {
                    cases.push([name, i, l, price, entry]);
                }
            }
        }
    }
}
const barsOf = (i, l) => ({[HTF]: f.TRADE, [ITF]: ITF_SERIES[i], [LTF]: LTF_SERIES[l]});

describe('both engine paths apply the filter the same way', () => {
    test.each(cases)('filter %s, ITF %s, LTF %s, price %p, %s entry', (name, i, l, price, entry) => {
        const logic = runLogic(barsOf(i, l), price, FILTERS[name], ENTRY[entry]);
        const intents = runEngine(barsOf(i, l), price, FILTERS[name], ENTRY[entry]);
        expect(intents.filter((x) => x.accepted).map((x) => x.uid)).toEqual(logic.queued);
        // Every bracket the filter blocked in TradingLogic is an intent the engine refused for the same reason
        const blocked = logic.decisions.filter((d) => d.uid === null);
        const refused = intents.filter((x) => x.minRiskCost && x.reason !== null);
        expect(refused.map((x) => [x.uid, x.reason])).toEqual(blocked.map((d) => [d.blockedUid, d.blocked]));
        if (name === 'off') {
            expect(blocked).toEqual([]);
            expect(intents.some((x) => 'minRiskCost' in x)).toBe(false);
            expect(logic.decisions.some((d) => 'minRiskCost' in d)).toBe(false);
        }
    });

    test('the cases include brackets kept and brackets blocked by the filter, and both in one setup', () => {
        const seen = {kept: 0, blocked: 0, mixed: 0};
        for (const [name, i, l, price, entry] of cases.filter((c) => c[0] !== 'off')) {
            const logic = runLogic(barsOf(i, l), price, FILTERS[name], ENTRY[entry]);
            const blocked = logic.decisions.filter((d) => d.uid === null).length;
            seen.blocked += blocked;
            seen.kept += logic.queued.length;
            seen.mixed += blocked > 0 && logic.queued.length > 0 ? 1 : 0;
        }
        expect(seen.kept).toBeGreaterThan(0);
        expect(seen.blocked).toBeGreaterThan(0);
        expect(seen.mixed).toBeGreaterThan(0);
    });

    test('a market (confirmation) entry and a stop-market entry are costed the same way on both paths', () => {
        // The fixtures confirm no entry, so the two entryFilter methods are given the brackets directly
        const p = createParams(on(4));
        const {tl} = makeLogic({logic: {params: p}});
        const engine = new StrategyEngine(p);
        for (const type of ['buymarket', 'buystopmarket', 'buylimit']) {
            for (const stop of [100, 101, 102]) {
                const bo = {direction: 'buy', entry: {price: 104, orderType: ORDER_TYPES[type]}, stop: {price: stop}};
                const a = tl.entryFilter(bo);
                expect(engine.entryFilter(bo, {}, {orderTypes: ORDER_TYPES, tickSize: 0.5}, p)).toEqual(a);
                expect(a.minRiskCost.entryKind).toBe({buymarket: 'market', buystopmarket: 'stop_market',
                    buylimit: 'limit'}[type]);
            }
        }
        // Entry 104, tick 0.5, N = 4. Market: 4 x 2 x (0.00035 + 1/104) = 7.97% of price, so a stop at 100 (3.85%)
        // is blocked and one at 95 (8.65%) kept. Limit: 4 x (0.0005 + 1/104) = 4.05%, so a stop at 99 (4.81%) is kept.
        const at = (type, stop) => tl.entryFilter({direction: 'buy', entry: {price: 104, orderType: ORDER_TYPES[type]},
            stop: {price: stop}}).blocked;
        expect(at('buymarket', 100)).not.toBeNull();
        expect(at('buylimit', 99)).toBeNull();
        expect(at('buymarket', 95)).toBeNull();
        // With the filter off, both paths return null
        const {tl: offTl} = makeLogic();
        expect(offTl.entryFilter({entry: {price: 104}, stop: {price: 100}})).toBeNull();
        expect(new StrategyEngine().entryFilter({entry: {price: 104}, stop: {price: 100}}, {}, {}, createParams()))
            .toBeNull();
    });
});

describe('the decision record', () => {
    test('a blocked bracket is reported once, with the reason and the figures; a kept one carries the figures', () => {
        const strict = Object.assign({}, FILTERS['N 5'], {minRiskCostMultiple: 1000});
        const r = runLogic(barsOf('sideways', 'TRADE'), f.TRADE_PRICE, strict);
        const blocked = r.decisions.filter((d) => d.uid === null);
        expect(r.queued).toEqual([]);
        expect(blocked.length).toBeGreaterThan(0);
        for (const d of blocked) {
            expect(d.blocked).toMatch(/is under 1000 x the round-trip cost/);
            expect(d.minRiskCost).toMatchObject({multiple: 1000, entryKind: 'limit'});
            expect(d.minRiskCost.riskFraction).toBeLessThan(d.minRiskCost.requiredFraction);
            expect(typeof d.blockedUid).toBe('string');
        }
        // Deciding again on the same bars reports nothing new
        const before = r.decisions.length;
        r.tl.determineByTimeFrame(LTF);
        expect(r.decisions.length).toBe(before);

        const loose = Object.assign({}, FILTERS['N 5'], {minRiskCostMultiple: 0.001});
        const kept = runLogic(barsOf('sideways', 'TRADE'), f.TRADE_PRICE, loose);
        expect(kept.queued.length).toBeGreaterThan(0);
        expect(kept.decisions.every((d) => d.uid !== null && d.blocked === null && d.minRiskCost.multiple === 0.001))
            .toBe(true);
    });

    test('without an onDecision callback a blocked bracket is still not queued', () => {
        const strict = Object.assign({}, FILTERS['N 5'], {minRiskCostMultiple: 1000});
        const {tl} = makeLogic({bars: barsOf('sideways', 'TRADE'), price: f.TRADE_PRICE,
            logic: {params: Object.assign({minOddsEnhancerScore: 0}, strict)}});
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('a callback that throws is logged and ignored', () => {
        const strict = Object.assign({minOddsEnhancerScore: 0}, FILTERS['N 5'], {minRiskCostMultiple: 1000});
        const {tl} = makeLogic({bars: barsOf('sideways', 'TRADE'), price: f.TRADE_PRICE,
            logic: {params: strict, onDecision: () => {
                throw new Error('boom');
            }}});
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            expect(() => tl.determineByTimeFrame(tf)).not.toThrow();
        }
        expect(tl.getQueuedOrders().size).toBe(0);
    });
});
