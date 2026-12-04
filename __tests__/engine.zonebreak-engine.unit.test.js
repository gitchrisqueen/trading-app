/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Variant V03 (docs/variant-zone-break.md) through both decision paths: TradingLogic.determineTrades (live and
// backtest) and StrategyEngine.evaluate must queue the same break brackets, and under the reversal rules (absent or
// 'reversal') the same reversal brackets as before. Each case runs TradingLogic the way init does (HTF, ITF, LTF:
// assess, then decide), as the parity test in engine.strategyengine.unit.test.js does.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF} = require('./fixtures/harness');
const StrategyEngine = require('../src/engine/strategyengine');
const TradingLogic = require('../src/tradinglogic');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const zoneBreak = require('../src/engine/zonebreak');
const {STEP, supplyBars, demandBars} = require('./fixtures/zonebreak');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const ORDER_TYPES = new FakeDataConnector().getOrderTypes();
const BREAK = Object.freeze({zoneTradeMode: 'break_retest'});

/** The bars of `build(start)` moved so the last one closes at f.NOW (the harness clock). */
function endingNow(build) {
    const count = build(0).list.length;
    return build(f.NOW - count * STEP).list;
}

const LTF_SERIES = {
    supplyBreak: endingNow((t) => supplyBars(3, t).move(102, 107)),
    demandBreak: endingNow((t) => demandBars(3, t).move(108, 103)),
    // The wick to 104.2 visits the supply zone before the break: not fresh, no trade
    supplyVisited: endingNow((t) => supplyBars(1, t).add(102, 104.2, 101.5, 102).boring(101, 102).move(102, 107)),
    // The break bar closed one bar ago: history
    supplyOldBreak: endingNow((t) => supplyBars(3, t).move(102, 107).move(107, 109)),
    noBreak: endingNow((t) => supplyBars(4, t)),
    TRADE: f.TRADE,
    DBR: f.DBR
};
const HTF_SERIES = {CURVE: f.CURVE, TRADE: f.TRADE};
const PRICES = [f.TRADE_PRICE, 107, 103];

function runLogic(bars, price, params) {
    const {tl} = makeLogic({bars: bars, price: price, logic: {params: params}});
    for (const tf of [HTF, ITF, LTF]) {
        tl.assessTimeFrame(tf);
        tl.determineByTimeFrame(tf);
    }
    return {tl: tl, queued: [...tl.getQueuedOrders().entries()].map(([uid, bo]) => [uid, bo.direction,
        bo.entry.price, bo.stop.price, bo.target.price])};
}

function runEngine(bars, price, params) {
    const engine = new StrategyEngine(params);
    const r = engine.evaluate({
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: {HTF: bars[HTF], ITF: bars[ITF], LTF: bars[LTF]},
        prices: {HTF: price, ITF: price, LTF: price},
        now: f.NOW,
        orderTypes: ORDER_TYPES
    });
    return {intents: r.intents, queued: r.intents.filter((i) => i.accepted).map((i) => [i.uid,
        i.bracketOrder.direction, i.bracketOrder.entry.price, i.bracketOrder.stop.price,
        i.bracketOrder.target.price])};
}

const cases = [];
for (const mode of [undefined, 'reversal', 'break_retest']) {
    for (const h of Object.keys(HTF_SERIES)) {
        for (const l of Object.keys(LTF_SERIES)) {
            for (const price of PRICES) {
                // A minimum score of 0 lets the reversal rules queue on these fixtures (the default is 8)
                for (const minScore of [undefined, 0]) {
                    cases.push([mode, h, l, price, minScore]);
                }
            }
        }
    }
}

// A sideways ITF names a trend, so the reversal rules queue on the TRADE fixture
const barsFor = (h, l) => ({[HTF]: HTF_SERIES[h], [ITF]: f.TREND.sideways, [LTF]: LTF_SERIES[l]});
const paramsFor = (mode, minScore) => Object.assign(mode === undefined ? {} : {zoneTradeMode: mode},
    minScore === undefined ? {} : {minOddsEnhancerScore: minScore});

describe('TradingLogic and StrategyEngine decide the same brackets in both modes', () => {
    test.each(cases)('zoneTradeMode %p, HTF %s, LTF %s, price %p, min score %p', (mode, h, l, price, minScore) => {
        const logic = runLogic(barsFor(h, l), price, paramsFor(mode, minScore));
        const engine = runEngine(barsFor(h, l), price, paramsFor(mode, minScore));
        expect(engine.queued).toEqual(logic.queued);
    });

    test('the cases include break brackets, reversal brackets and none', () => {
        const results = cases.map(([mode, h, l, price, minScore]) => [mode, runLogic(barsFor(h, l), price,
            paramsFor(mode, minScore))]);
        const breakQueued = results.filter(([m, r]) => m === 'break_retest' && r.queued.length > 0);
        expect(breakQueued.length).toBeGreaterThan(0);
        expect(results.some(([m, r]) => m !== 'break_retest' && r.queued.length > 0)).toBe(true);
        expect(results.some(([, r]) => r.queued.length === 0)).toBe(true);
    });
});

describe('break mode', () => {
    const bars = (l, h = 'CURVE') => barsFor(h, l);

    test('supply break then retest long: one buy limit at the distal line, tracked for its retest window', () => {
        const {tl, queued} = runLogic(bars('supplyBreak'), 107, BREAK);
        expect(queued).toHaveLength(1);
        const [uid, direction, entry, stop, target] = queued[0];
        expect([direction, entry, stop, target]).toEqual(['buy', 105.5, 103, 113]);
        const breakBar = LTF_SERIES.supplyBreak[LTF_SERIES.supplyBreak.length - 1];
        const zoneTime = LTF_SERIES.supplyBreak[2].time;
        // The uid's target-zone slot is the break bar's time; its entry-zone slot the broken zone's first base bar
        expect(uid).toBe(`S:103|E:105.5|T:113|${breakBar.time / 1000}|${zoneTime / 1000}`);
        expect(tl.tradeManager.breakRetests.get(uid)).toEqual(expect.objectContaining({zoneTime: zoneTime,
            zoneType: 'supply', proximal: 104, distal: 105.5, breakTime: breakBar.time, direction: 'buy'}));
    });

    test('demand break then retest short', () => {
        const {queued} = runLogic(bars('demandBreak'), 103, BREAK);
        expect(queued.map((q) => q.slice(1))).toEqual([['sell', 104.5, 107, 97]]);
    });

    test('a zone that was not fresh before the break, an old break and no break queue nothing', () => {
        for (const l of ['supplyVisited', 'supplyOldBreak', 'noBreak']) {
            expect(runLogic(bars(l), 107, BREAK).queued).toEqual([]);
            expect(runEngine(bars(l), 107, BREAK).intents).toEqual([]);
        }
    });

    test('no reversal trade is placed in break mode, on bars where the reversal rules queue one', () => {
        const reversal = runLogic(bars('TRADE', 'TRADE'), f.TRADE_PRICE, {minOddsEnhancerScore: 0});
        expect(reversal.queued.length).toBeGreaterThan(0);
        const breakMode = Object.assign({minOddsEnhancerScore: 0}, BREAK);
        expect(runLogic(bars('TRADE', 'TRADE'), f.TRADE_PRICE, breakMode).queued).toEqual([]);
        expect(runEngine(bars('TRADE', 'TRADE'), f.TRADE_PRICE, breakMode).intents).toEqual([]);
    });

    test('the reversal rules never trade the break: no break bracket under absent or reversal', () => {
        for (const params of [{}, {zoneTradeMode: 'reversal'}]) {
            const {tl, queued} = runLogic(bars('supplyBreak'), 107, params);
            expect(queued.some(([, d, e]) => d === 'buy' && e === 105.5)).toBe(false);
            expect(tl.tradeManager.breakRetests.size).toBe(0);
        }
    });

    test('the decision record names the broken zone and the break', () => {
        const decisions = [];
        const {tl} = makeLogic({bars: bars('supplyBreak'), price: 107,
            logic: {params: BREAK, onDecision: (d) => decisions.push(d)}});
        tl.assessTimeFrame(LTF);
        tl.determineByTimeFrame(LTF);
        expect(decisions).toHaveLength(1);
        expect(decisions[0]).toEqual(expect.objectContaining({zone: 'supply', role: 'LTF', timeframe: LTF,
            direction: 'buy', rewardRisk: 3, oddsEnhancerScore: null, entryMode: 'limit',
            zoneTradeMode: 'break_retest'}));
        expect(decisions[0].breakRetest).toEqual(expect.objectContaining({zoneType: 'supply', pattern: 'RBD',
            proximal: 104, distal: 105.5, breakClose: 107}));
    });

    test('the StrategyEngine intent carries the same setup and passes the reward-to-risk filter', () => {
        const [intent] = runEngine(bars('supplyBreak'), 107, BREAK).intents;
        expect(intent).toEqual(expect.objectContaining({timeframe: 'LTF', zone: 'supply', accepted: true,
            entryMode: 'limit', reason: null, score: null, rewardRisk: 3}));
        expect(intent.breakRetest.distal).toBe(105.5);
    });

    test('a plan target under the minimum is refused on both paths', () => {
        const params = {zoneTradeMode: 'break_retest', takeProfitAtR: 2};
        expect(runLogic(bars('supplyBreak'), 107, params).queued).toEqual([]);
        const [intent] = runEngine(bars('supplyBreak'), 107, params).intents;
        expect(intent).toEqual(expect.objectContaining({accepted: false, entryMode: null, reason: 'RR was too low'}));
    });

    test('a break bracket on the wrong side is refused (zone with no height, no buffer)', () => {
        const params = {zoneTradeMode: 'break_retest', stopBufferTicks: 0, stopBufferAtr: 0};
        // Equal proximal and distal: a base with no bodies or wicks beyond 104
        const flat = endingNow((t) => {
            const b = supplyBars(0, t);
            b.list.splice(2, 2, {time: b.list[2].time, open: 104, high: 104, low: 104, close: 104},
                {time: b.list[3].time, open: 104, high: 104, low: 104, close: 104});
            b.list[4] = Object.assign({}, b.list[4], {open: 104, high: 104});
            return b.boring(101, 102).move(102, 107);
        });
        const flatBars = {[HTF]: f.CURVE, [ITF]: f.TRADE, [LTF]: flat};
        expect(runLogic(flatBars, 107, params).queued).toEqual([]);
        expect(runEngine(flatBars, 107, params).intents).toEqual([]);
    });

    test('during a risk-limit pause nothing is queued, so nothing is tracked', () => {
        const {tl} = makeLogic({bars: bars('supplyBreak'), price: 107, logic: {params: BREAK}});
        jest.spyOn(tl.riskLimits, 'activeTrip').mockReturnValue('paused');
        tl.assessTimeFrame(LTF);
        tl.determineByTimeFrame(LTF);
        expect(tl.getQueuedOrders().size).toBe(0);
        expect(tl.tradeManager.breakRetests.size).toBe(0);
    });

    test('StrategyEngine reads the snapshot\'s tick size for the stop buffer', () => {
        const engine = new StrategyEngine(BREAK);
        const r = engine.evaluate({timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
            bars: {HTF: f.CURVE, ITF: f.TREND.sideways, LTF: LTF_SERIES.supplyBreak},
            prices: {HTF: 107, ITF: 107, LTF: 107}, now: f.NOW, orderTypes: ORDER_TYPES, tickSize: 1});
        // Buffer 2 ticks x 1 = 2: stop 102, risk 3.5, target 116
        const bo = r.intents[0].bracketOrder;
        expect([bo.entry.price, bo.stop.price, bo.target.price]).toEqual([105.5, 102, 116]);
    });

    test('sizing is the existing stop-distance sizing: the same size as any bracket with that entry and stop', () => {
        const {tl, queued} = runLogic(bars('supplyBreak'), 107, BREAK);
        const bo = tl.getQueuedOrders().get(queued[0][0]);
        const same = tl.createCompleteBracketOrder(tl.getBracketOrderBlank().BUY, 103, 105.5, 113, {});
        const size = tl.getBracketTradeSize(bo);
        expect(size.size).toBeGreaterThan(0);
        expect(size).toEqual(tl.getBracketTradeSize(same));
    });
});

describe('start-up refusals', () => {
    test('an unknown mode is refused by TradingLogic, its init and StrategyEngine', async () => {
        const connector = new FakeDataConnector();
        expect(() => new TradingLogic(connector, false, {params: {zoneTradeMode: 'breakout'}}))
            .toThrow('zoneTradeMode must be one of reversal, break_retest; got breakout');
        expect(() => new StrategyEngine({zoneTradeMode: 'breakout'})).toThrow(/zoneTradeMode must be one of/);
        expect(() => new StrategyEngine().evaluate({params: {zoneTradeMode: 'breakout'}}))
            .toThrow(/zoneTradeMode must be one of/);
        const tl = new TradingLogic(connector, false, {params: BREAK});
        tl.params.exitPlan = 'zone_target';
        await expect(tl.init()).rejects.toThrow('zoneTradeMode break_retest needs an exit plan with an R target');
    });
});

describe('the retest window (TradeManager.expireBreakRetests)', () => {
    /** A logic with one queued break bracket; returns it and its uid. */
    function queuedBreak() {
        const {tl, connector} = makeLogic({bars: bars0(), price: 107, logic: {params: BREAK}});
        tl.assessTimeFrame(LTF);
        tl.determineByTimeFrame(LTF);
        const uid = [...tl.getQueuedOrders().keys()][0];
        return {tl, connector, uid};
    }
    const bars0 = () => ({[HTF]: f.CURVE, [ITF]: f.TRADE, [LTF]: LTF_SERIES.supplyBreak});
    const last = () => LTF_SERIES.supplyBreak[LTF_SERIES.supplyBreak.length - 1];
    const addBar = (tl, i, close) => tl.barMap.get(LTF).set(last().time + i * STEP,
        {time: last().time + i * STEP, open: close, high: close + 0.5, low: close - 0.5, close: close});

    test('nothing is tracked under the reversal rules, so nothing runs', async () => {
        const {tl} = makeLogic({bars: bars0(), price: 107});
        const fetch = jest.spyOn(tl.tradeManager, 'getOpenOrdersAsBracketOrdersMap');
        await tl.expireBreakRetests();
        expect(fetch).not.toHaveBeenCalled();
    });

    test('while the window is open the queued bracket stays', async () => {
        const {tl, uid} = queuedBreak();
        addBar(tl, 1, 107);
        jest.setSystemTime(f.NOW + STEP);
        await tl.expireBreakRetests();
        expect(tl.getQueuedOrders().has(uid)).toBe(true);
    });

    test('a close back across the line removes a queued bracket before it is placed', async () => {
        const {tl, uid} = queuedBreak();
        addBar(tl, 1, 105);
        jest.setSystemTime(f.NOW + STEP);
        await tl.expireBreakRetests();
        expect(tl.getQueuedOrders().has(uid)).toBe(false);
        expect(tl.tradeManager.breakRetests.size).toBe(0);
    });

    test('a forming bar is not read: the window counts closed bars only', async () => {
        const {tl, uid} = queuedBreak();
        addBar(tl, 1, 105);
        // The bar opened but has not closed
        jest.setSystemTime(f.NOW + STEP - 1);
        await tl.expireBreakRetests();
        expect(tl.getQueuedOrders().has(uid)).toBe(true);
    });

    test('the window ends after 8 closed bars: an unfilled resting entry is cancelled', async () => {
        const {tl, connector, uid} = queuedBreak();
        // The entry was placed and rests on the book
        tl.getQueuedOrders().delete(uid);
        jest.spyOn(tl.tradeManager, 'getOpenOrdersAsBracketOrdersMap')
            .mockResolvedValue(new Map([[uid, new Map([['entry', {}]])]]));
        const close = jest.spyOn(tl.tradeManager, 'closeBracket').mockResolvedValue(undefined);
        for (let i = 1; i <= zoneBreak.RETEST_WINDOW_BARS; i++) {
            addBar(tl, i, 107);
        }
        jest.setSystemTime(f.NOW + (zoneBreak.RETEST_WINDOW_BARS - 1) * STEP);
        await tl.expireBreakRetests();
        expect(close).not.toHaveBeenCalled();
        jest.setSystemTime(f.NOW + zoneBreak.RETEST_WINDOW_BARS * STEP);
        await tl.expireBreakRetests();
        expect(close).toHaveBeenCalledWith(false, false, uid + '|entry');
        expect(tl.tradeManager.breakRetests.size).toBe(0);
        expect(connector).toBeDefined();
    });

    test('two setups ending on the same update read the book once', async () => {
        const {tl, uid} = queuedBreak();
        tl.getQueuedOrders().delete(uid);
        const other = 'other-uid';
        tl.trackBreakRetest(other, Object.assign({}, tl.tradeManager.breakRetests.get(uid)));
        const fetch = jest.spyOn(tl.tradeManager, 'getOpenOrdersAsBracketOrdersMap')
            .mockResolvedValue(new Map([[uid, new Map([['entry', {}]])], [other, new Map([['entry', {}]])]]));
        const close = jest.spyOn(tl.tradeManager, 'closeBracket').mockResolvedValue(undefined);
        addBar(tl, 1, 105);
        jest.setSystemTime(f.NOW + STEP);
        await tl.expireBreakRetests();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(close.mock.calls).toEqual([[false, false, uid + '|entry'], [false, false, other + '|entry']]);
    });

    test('a filled entry is not touched: its stop and target manage the trade', async () => {
        const {tl, uid} = queuedBreak();
        tl.getQueuedOrders().delete(uid);
        jest.spyOn(tl.tradeManager, 'getOpenOrdersAsBracketOrdersMap')
            .mockResolvedValue(new Map([[uid, new Map([['stop', {}], ['target', {}]])]]));
        const close = jest.spyOn(tl.tradeManager, 'closeBracket').mockResolvedValue(undefined);
        addBar(tl, 1, 105);
        jest.setSystemTime(f.NOW + STEP);
        await tl.expireBreakRetests();
        expect(close).not.toHaveBeenCalled();
        expect(tl.tradeManager.breakRetests.size).toBe(0);
    });

    test('an unknown book (failed fetch) cancels nothing and tries again on the next update', async () => {
        const {tl, uid} = queuedBreak();
        tl.getQueuedOrders().delete(uid);
        jest.spyOn(tl.tradeManager, 'getOpenOrdersAsBracketOrdersMap').mockResolvedValue(null);
        addBar(tl, 1, 105);
        jest.setSystemTime(f.NOW + STEP);
        await tl.expireBreakRetests();
        expect(tl.tradeManager.breakRetests.has(uid)).toBe(true);
    });

    test('a cancel waiting on the risk-limit backoff is retried later, not dropped', async () => {
        const {tl, uid} = queuedBreak();
        tl.getQueuedOrders().delete(uid);
        jest.spyOn(tl.tradeManager, 'getOpenOrdersAsBracketOrdersMap')
            .mockResolvedValue(new Map([[uid, new Map([['entry', {}]])]]));
        jest.spyOn(tl.riskLimits, 'closeRetryAllowed').mockReturnValue(false);
        const close = jest.spyOn(tl.tradeManager, 'closeBracket').mockResolvedValue(undefined);
        addBar(tl, 1, 105);
        jest.setSystemTime(f.NOW + STEP);
        await tl.expireBreakRetests();
        expect(close).not.toHaveBeenCalled();
        expect(tl.tradeManager.breakRetests.has(uid)).toBe(true);
    });
});
