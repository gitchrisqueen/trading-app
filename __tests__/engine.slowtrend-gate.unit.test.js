/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// The slow-trend gate (variant V02, docs/variant-slow-trend.md) in both decision paths: TradingLogic.determineTrades
// and StrategyEngine.decideTrades must queue the same brackets and block the same ones, gate on and gate off.
//
// The characterisation fixtures (one bar a minute from T0) are used with the HTF read as the daily bar (1440 minutes),
// and with daily bars added before T0: a steady rise or fall over 90 days. At NOW those daily bars have closed; the
// fixture's own HTF bars have not, so the slow trend is read from the added bars only.

const f = require('./fixtures/candles');
const {useFixedClock} = require('./fixtures/harness');
const TradingLogic = require('../src/tradinglogic');
const StrategyEngine = require('../src/engine/strategyengine');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const slowtrend = require('../src/engine/slowtrend');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const DAY = 24 * 3600 * 1000;
const HTF = 1440;
const ITF = 5;
const LTF = 1;
const INSTRUMENT = 'BTC-PERPETUAL';
const ORDER_TYPES = new FakeDataConnector().getOrderTypes();

/**
 * 90 exciting daily bars before T0 (no boring bar, so they form no base): rising to 110 or falling to 110, the
 * first fixture bar's open.
 */
function prefix(kind) {
    const bars = [];
    for (let k = 90; k >= 1; k--) {
        const close = kind === 'up' ? 110 - (k - 1) : 110 + (k - 1);
        const open = kind === 'up' ? close - 1 : close + 1;
        bars.push({time: f.T0 - k * DAY, open: open, high: Math.max(open, close), low: Math.min(open, close),
            close: close});
    }
    return bars;
}

function makeTl(params, backtest, extra = {}) {
    const connector = new FakeDataConnector();
    const tl = new TradingLogic(connector, false, Object.assign({backtest: backtest, params: params}, extra));
    tl.HTF = HTF;
    tl.ITF = ITF;
    tl.LTF = LTF;
    tl.insturmentTimeframeMap = new Map([[HTF, INSTRUMENT], [ITF, INSTRUMENT], [LTF, INSTRUMENT]]);
    return {tl, connector};
}

/** Run TradingLogic like init does. Returns the queued brackets and the blocked uids it reported. */
function runLogic(bars, price, params, minScore) {
    const decisions = [];
    const {tl, connector} = makeTl(params, params.contextRules === 'legacy', {onDecision: (d) => decisions.push(d)});
    for (const tf of [HTF, ITF, LTF]) {
        tl.barMap.set(tf, f.toBarMap(bars[tf]));
    }
    connector.setPrice(INSTRUMENT, price);
    if (minScore !== undefined) {
        tl.minOddsEnhancerScore = minScore;
    }
    let error = null;
    for (const tf of [HTF, ITF, LTF]) {
        tl.assessTimeFrame(tf);
        try {
            tl.determineByTimeFrame(tf);
        } catch (e) {
            error = e.message;
        }
    }
    return {
        queued: [...tl.getQueuedOrders().entries()].map(([uid, bo]) => [uid, bo.direction]),
        blocked: decisions.filter((d) => d.uid === null).map((d) => [d.blockedUid, d.direction]),
        error: error,
        decisions: decisions,
    };
}

function runEngine(bars, price, params, minScore) {
    const p = Object.assign(minScore !== undefined ? {minOddsEnhancerScore: minScore} : {}, params);
    const engine = new StrategyEngine(p, {backtest: params.contextRules === 'legacy'});
    let r;
    try {
        r = engine.evaluate({
            timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
            bars: {HTF: bars[HTF], ITF: bars[ITF], LTF: bars[LTF]},
            prices: {HTF: price, ITF: price, LTF: price},
            now: f.NOW,
            orderTypes: ORDER_TYPES
        });
    } catch (e) {
        return {queued: [], blocked: [], error: e.message, intents: []};
    }
    return {
        queued: r.intents.filter((i) => i.accepted).map((i) => [i.uid, i.bracketOrder.direction]),
        blocked: r.intents.filter((i) => i.reason === slowtrend.REASON).map((i) => [i.uid, i.bracketOrder.direction]),
        error: null,
        intents: r.intents,
    };
}

const HTF_SERIES = {CURVE: f.CURVE, TRADE: f.TRADE};
const ITF_SERIES = {TRADE: f.TRADE, strongUp: f.TREND.strongUp, down: f.TREND.down, sideways: f.TREND.sideways,
    strongDown: f.TREND.strongDown, tooShort: f.TREND.tooShort};
const LTF_SERIES = {TRADE: f.TRADE, DBR: f.DBR, RBD: f.RBD, DBR_FULL_RETEST: f.DBR_FULL_RETEST};
const PRICES = [f.TRADE_PRICE, f.CURVE_PRICES.high, f.CURVE_PRICES.low, f.CURVE_PRICES.aboveSupply, 15];

const cases = [];
for (const kind of ['up', 'down']) {
    for (const h of Object.keys(HTF_SERIES)) {
        for (const i of Object.keys(ITF_SERIES)) {
            for (const l of Object.keys(LTF_SERIES)) {
                for (const price of PRICES) {
                    cases.push([kind, h, i, l, price]);
                }
            }
        }
    }
}

function barsFor(kind, h, i, l) {
    return {[HTF]: prefix(kind).concat(HTF_SERIES[h]), [ITF]: ITF_SERIES[i], [LTF]: LTF_SERIES[l]};
}

const strip = ({queued, blocked, error}) => ({queued, blocked, error});

describe.each(['spec', 'legacy'])('gate parity: StrategyEngine matches TradingLogic (%s rules)', (rules) => {
    const base = rules === 'legacy' ? {contextRules: 'legacy'} : {};
    const results = [];

    test.each(cases)('%s-trend prefix, HTF %s, ITF %s, LTF %s, price %p: gate off and on', (kind, h, i, l, price) => {
        const bars = barsFor(kind, h, i, l);
        const off = runLogic(bars, price, base, 0);
        const on = runLogic(bars, price, Object.assign({slowTrendGate: 'on'}, base), 0);
        expect(strip(runEngine(bars, price, base, 0))).toEqual(strip(off));
        expect(strip(runEngine(bars, price, Object.assign({slowTrendGate: 'on'}, base), 0))).toEqual(strip(on));
        // Off blocks nothing. On queues a subset of what off queues, and blocks exactly the rest, all against the trend
        expect(off.blocked).toEqual([]);
        expect(on.error).toBe(off.error);
        expect(on.queued.concat(on.blocked).sort()).toEqual(off.queued.slice().sort());
        const against = kind === 'up' ? 'sell' : 'buy';
        expect(on.blocked.every(([, side]) => side === against)).toBe(true);
        expect(on.queued.every(([, side]) => side !== against)).toBe(true);
        results.push({kind, off, on});
    });

    test('the cases include a buy blocked in a downtrend and a bracket the gate let through', () => {
        expect(results).toHaveLength(cases.length);
        if (rules === 'legacy') {
            // The legacy trend reads pivots of (HTF / ITF - 1) bars: with a 1440-minute HTF no fixture names a trend,
            // so every legacy case throws "Trend is not known", in both paths, gate on and off (compared above)
            expect(results.every((r) => r.off.error === 'Trend is not known')).toBe(true);
            return;
        }
        expect(results.some((r) => r.kind === 'down' && r.on.blocked.some(([, side]) => side === 'buy'))).toBe(true);
        expect(results.some((r) => r.on.queued.length > 0)).toBe(true);
    });
});

describe('TradingLogic with the gate on', () => {
    // Low in the curve and an up trend on the ITF: the table says buy the LTF demand
    const PRICE = f.CURVE_PRICES.low;
    const buyCase = () => barsFor('down', 'CURVE', 'strongUp', 'TRADE');

    test('a buy in a downtrend is not queued; the decision record says why, once per bracket', () => {
        const bars = buyCase();
        const decisions = [];
        const {tl, connector} = makeTl({slowTrendGate: 'on'}, false, {onDecision: (d) => decisions.push(d)});
        for (const tf of [HTF, ITF, LTF]) {
            tl.barMap.set(tf, f.toBarMap(bars[tf]));
        }
        connector.setPrice(INSTRUMENT, PRICE);
        tl.minOddsEnhancerScore = 0;
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(0);
        expect(decisions).toHaveLength(1);
        const d = decisions[0];
        expect(d).toMatchObject({uid: null, direction: 'buy', blocked: 'Against the slow trend', zone: 'demand',
            role: 'LTF', timeframe: LTF, slowTrend: {direction: -1, barTime: f.T0 - DAY, reason: null}});
        expect(typeof d.blockedUid).toBe('string');
    });

    test('the same buy in an uptrend is queued, and its record carries the slow trend', () => {
        const bars = barsFor('up', 'CURVE', 'strongUp', 'TRADE');
        const r = runLogic(bars, PRICE, {slowTrendGate: 'on'}, 0);
        expect(r.queued.map(([, side]) => side)).toEqual(['buy']);
        expect(r.decisions).toHaveLength(1);
        expect(r.decisions[0]).toMatchObject({uid: r.queued[0][0], blocked: null, slowTrend: {direction: 1}});
    });

    test('with the gate off the record has no gate fields', () => {
        const r = runLogic(buyCase(), PRICE, {}, 0);
        expect(r.queued).toHaveLength(1);
        expect(Object.keys(r.decisions[0])).not.toContain('slowTrend');
        expect(Object.keys(r.decisions[0])).not.toContain('blocked');
    });

    test('too little daily history blocks nothing', () => {
        const bars = buyCase();
        bars[HTF] = bars[HTF].slice(-(84 + HTF_SERIES.CURVE.length)); // 84 closed daily bars
        const r = runLogic(bars, PRICE, {slowTrendGate: 'on'}, 0);
        expect(r.queued).toHaveLength(1);
        expect(r.decisions[0].slowTrend).toMatchObject({direction: null, reason: 'no daily close 84 days back'});
    });

    test('a bracket queued before the trend turned stays queued: the gate does not cancel', () => {
        const bars = buyCase();
        const decisions = [];
        const {tl, connector} = makeTl({slowTrendGate: 'on'}, false, {onDecision: (d) => decisions.push(d)});
        for (const tf of [HTF, ITF, LTF]) {
            tl.barMap.set(tf, f.toBarMap(bars[tf]));
        }
        connector.setPrice(INSTRUMENT, PRICE);
        tl.minOddsEnhancerScore = 0;
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
        }
        tl.determineCurve();
        tl.determineTrend();
        tl.params.slowTrendGate = 'off';
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(1);
        tl.params.slowTrendGate = 'on';
        tl.determineTrades();
        expect(tl.getQueuedOrders().size).toBe(1);
        // Only the queued record: a bracket already waiting in the queue is not reported as blocked
        expect(decisions.map((d) => d.uid === null)).toEqual([false]);
    });

    test('without a decision callback a blocked bracket is still kept out of the queue', () => {
        const bars = buyCase();
        const {tl, connector} = makeTl({slowTrendGate: 'on'}, false);
        for (const tf of [HTF, ITF, LTF]) {
            tl.barMap.set(tf, f.toBarMap(bars[tf]));
        }
        connector.setPrice(INSTRUMENT, PRICE);
        tl.minOddsEnhancerScore = 0;
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('a decision callback that throws is logged and changes nothing', () => {
        const bars = buyCase();
        const {tl, connector} = makeTl({slowTrendGate: 'on'}, false, {onDecision: () => {
            throw new Error('callback');
        }});
        const log = jest.spyOn(tl, 'log');
        for (const tf of [HTF, ITF, LTF]) {
            tl.barMap.set(tf, f.toBarMap(bars[tf]));
        }
        connector.setPrice(INSTRUMENT, PRICE);
        tl.minOddsEnhancerScore = 0;
        for (const tf of [HTF, ITF, LTF]) {
            tl.assessTimeFrame(tf);
            tl.determineByTimeFrame(tf);
        }
        expect(tl.getQueuedOrders().size).toBe(0);
        expect(log).toHaveBeenCalledWith('onDecision callback failed', expect.any(Error));
    });

    test('no lookahead: later daily bars and the forming bar do not change an earlier decision', () => {
        const bars = buyCase();
        const decide = (htfBars) => {
            const r = runLogic(Object.assign({}, bars, {[HTF]: htfBars}), PRICE, {slowTrendGate: 'on'}, 0);
            return {queued: r.queued, blocked: r.blocked, trend: r.decisions.map((d) => d.slowTrend)};
        };
        const before = decide(bars[HTF]);
        // The forming daily bar (opened at T0, closes after NOW) and five later bars, all far above the trend
        const later = [0, 1, 2, 3, 4, 5].map((k) => ({time: f.T0 + k * DAY, open: 500, high: 900, low: 400,
            close: 900}));
        const withLater = bars[HTF].filter((b) => b.time < f.T0).concat(later)
            .concat(HTF_SERIES.CURVE.filter((b) => b.time > f.T0));
        expect(decide(withLater)).toEqual(before);
        expect(before.blocked).toHaveLength(1);
    });

    test('the constructor and init refuse an unknown value, or the gate on a set without a daily bar', async () => {
        const connector = new FakeDataConnector();
        expect(() => new TradingLogic(connector, false, {params: {slowTrendGate: 'yes'}}))
            .toThrow('slowTrendGate must be one of off, on');
        expect(() => new TradingLogic(connector, false, {params: {slowTrendGate: 'on', timeframePreset: 'hourly'}}))
            .toThrow("slowTrendGate 'on' reads the daily bar");
        expect(() => new TradingLogic(connector, false, {params: {slowTrendGate: 'off', timeframePreset: 'hourly'}}))
            .not.toThrow();
        const tl = new TradingLogic(connector, false, {params: {slowTrendGate: 'on'}});
        tl.HTF = 60;
        tl.ITF = 15;
        tl.LTF = 5;
        await expect(tl.init()).rejects.toThrow("slowTrendGate 'on' reads the daily bar");
        expect(() => tl.entryFilter({direction: 'buy'})).toThrow("slowTrendGate 'on' reads the daily bar");
    });
});

describe('StrategyEngine with the gate on', () => {
    test('a blocked intent is not accepted, has the reason and carries the slow trend', () => {
        const r = runEngine(barsFor('down', 'CURVE', 'strongUp', 'TRADE'), f.CURVE_PRICES.low,
            {slowTrendGate: 'on'}, 0);
        expect(r.intents).toHaveLength(1);
        expect(r.intents[0]).toMatchObject({accepted: false, reason: 'Against the slow trend',
            slowTrend: {direction: -1}});
    });

    test('a bracket another rule rejected keeps that reason and is not checked', () => {
        const r = runEngine(barsFor('down', 'CURVE', 'strongUp', 'TRADE'), f.CURVE_PRICES.low,
            {slowTrendGate: 'on'}, 10);
        expect(r.intents).toHaveLength(1);
        expect(r.intents[0].reason).toBe('Score was too low');
        expect(r.intents[0]).not.toHaveProperty('slowTrend');
    });

    test('an unknown value, or the gate on timeframes without a daily bar, is refused', () => {
        expect(() => new StrategyEngine({slowTrendGate: 'yes'})).toThrow('slowTrendGate must be one of off, on');
        const engine = new StrategyEngine({slowTrendGate: 'on'});
        expect(() => engine.evaluate({timeframes: {HTF: 15, ITF: 5, LTF: 1}, bars: {HTF: [], ITF: [], LTF: []},
            prices: {HTF: 1, ITF: 1, LTF: 1}, now: f.NOW, orderTypes: ORDER_TYPES}))
            .toThrow("slowTrendGate 'on' reads the daily bar");
    });
});
