/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Issue #234: the engine itself (StrategyEngine and TradingLogic, not only the backtest command) refuses the
// funding-decile filter (V04) together with zoneTradeMode 'break_retest', and refuses an empty funding-rows array
// when the filter is on. With the filter off nothing changes.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, ITF, LTF} = require('./fixtures/harness');
const StrategyEngine = require('../src/engine/strategyengine');
const FakeDataConnector = require('../__mocks__/fakeDataConnector');
const ff = require('../src/engine/fundingfilter');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const HOUR = 3600000;
const NOW_HOUR = f.NOW - (f.NOW % HOUR);
const ROWS = [{time_ms: NOW_HOUR, interest_1h: 0.00001}];
const BREAK = {zoneTradeMode: 'break_retest'};
const BREAK_MESSAGE = "fundingFilter 'on' applies to the reversal zone entries; zoneTradeMode break_retest has none";
const EMPTY_MESSAGE = "fundingFilter 'on' needs at least one funding row";

function snapshot(fundingRows) {
    const bars = {HTF: f.TRADE, ITF: f.TRADE, LTF: f.TRADE};
    return Object.assign({
        timeframes: {HTF: HTF, ITF: ITF, LTF: LTF},
        bars: bars,
        prices: {HTF: f.TRADE_PRICE, ITF: f.TRADE_PRICE, LTF: f.TRADE_PRICE},
        now: f.NOW,
        orderTypes: new FakeDataConnector().getOrderTypes()
    }, fundingRows === undefined ? {} : {fundingRows: fundingRows});
}

function logic(params, fundingRows) {
    return makeLogic({bars: {[HTF]: f.TRADE, [ITF]: f.TRADE, [LTF]: f.TRADE}, price: f.TRADE_PRICE,
        logic: Object.assign({params: params}, fundingRows === undefined ? {} : {fundingRows: fundingRows})}).tl;
}

describe('fundingfilter assertions', () => {
    test('assertMode refuses the filter on with break_retest, on engine parameters and on a raw config', () => {
        expect(() => ff.assertMode(Object.assign({fundingFilter: 'on'}, BREAK))).toThrow(BREAK_MESSAGE);
        expect(() => ff.assertMode({fundingFilter: 'on', zoneTradeMode: 'reversal'})).not.toThrow();
        expect(() => ff.assertMode({fundingFilter: 'off', zoneTradeMode: 'break_retest'})).not.toThrow();
        expect(() => ff.assertMode(BREAK)).not.toThrow();
    });

    test('assertFundingFilter refuses an empty rows array when on, and accepts it when off', () => {
        expect(() => ff.assertFundingFilter({fundingFilter: 'on'}, [])).toThrow(EMPTY_MESSAGE);
        expect(() => ff.assertFundingFilter({fundingFilter: 'on'}, ROWS)).not.toThrow();
        expect(() => ff.assertFundingFilter({fundingFilter: 'on'}, null)).toThrow('needs funding history');
        expect(() => ff.assertFundingFilter({fundingFilter: 'on'}, undefined)).toThrow('needs funding history');
        expect(() => ff.assertFundingFilter({}, [])).not.toThrow();
        expect(() => ff.assertFundingFilter({fundingFilter: 'off'}, [])).not.toThrow();
    });
});

describe('StrategyEngine', () => {
    test('refuses fundingFilter on with break_retest at construction', () => {
        expect(() => new StrategyEngine(Object.assign({fundingFilter: 'on'}, BREAK))).toThrow(BREAK_MESSAGE);
    });

    test('refuses break_retest turned on together with the filter by a snapshot override', () => {
        const engine = new StrategyEngine({fundingFilter: 'on'});
        expect(() => engine.evaluate(Object.assign(snapshot(ROWS), {params: BREAK}))).toThrow(BREAK_MESSAGE);
    });

    test('refuses an empty fundingRows array when the filter is on', () => {
        const engine = new StrategyEngine({fundingFilter: 'on'});
        expect(() => engine.evaluate(snapshot([]))).toThrow(EMPTY_MESSAGE);
        expect(() => engine.evaluate(snapshot(ROWS))).not.toThrow();
    });

    test('with the filter off, break_retest and an empty rows array are accepted', () => {
        expect(() => new StrategyEngine(BREAK)).not.toThrow();
        expect(() => new StrategyEngine({fundingFilter: 'off'}, {}).evaluate(snapshot([]))).not.toThrow();
        expect(() => new StrategyEngine().evaluate(snapshot([]))).not.toThrow();
    });
});

describe('TradingLogic', () => {
    test('refuses fundingFilter on with break_retest at construction', () => {
        expect(() => logic(Object.assign({fundingFilter: 'on'}, BREAK), ROWS)).toThrow(BREAK_MESSAGE);
    });

    test('refuses an empty fundingRows array when the filter is on, at construction', () => {
        expect(() => logic({fundingFilter: 'on'}, [])).toThrow(EMPTY_MESSAGE);
        expect(() => logic({fundingFilter: 'on'}, ROWS)).not.toThrow();
    });

    test('init refuses either setting when it is changed after construction', async () => {
        const withBreak = logic({}, ROWS);
        Object.assign(withBreak.params, BREAK, {fundingFilter: 'on'});
        await expect(withBreak.init()).rejects.toThrow(BREAK_MESSAGE);
        const emptied = logic({fundingFilter: 'on'}, ROWS);
        emptied.fundingRows = [];
        await expect(emptied.init()).rejects.toThrow(EMPTY_MESSAGE);
    });

    test('with the filter off, break_retest and an empty rows array are accepted', () => {
        expect(() => logic(BREAK, ROWS)).not.toThrow();
        expect(() => logic({}, [])).not.toThrow();
        expect(() => logic({fundingFilter: 'off'}, [])).not.toThrow();
    });
});
