/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): the trend on the ITF (determineTrend, getTrend).
// With HTF 15 and ITF 5 the pivot size is 15 / 5 - 1 = 2 bars on each side.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, ITF, LEGACY_RULES} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function trendOf(bars, logic) {
    const {tl} = makeLogic({bars: {[ITF]: bars}, price: 12, logic: logic});
    tl.determineTrend();
    return tl;
}

// Since T22 the default rules are 'spec': 2 bars each side of a pivot whatever the preset, equal within
// 0.25 x ATR(14), mixed cases Sideways, never a Strong trend, Unknown with too few pivots, no throw. The 'legacy'
// describe pins the rules as they were before (a backtest option).
describe('determineTrend', () => {
    test.each([
        ['higher highs and higher lows', f.TREND.strongUp, 'Uptrend'],
        ['higher lows, equal highs', f.TREND.up, 'Uptrend'],
        ['lower highs and lower lows', f.TREND.strongDown, 'Downtrend'],
        ['lower highs, equal lows', f.TREND.down, 'Downtrend'],
        ['equal highs and lows', f.TREND.sideways, 'Sideways'],
        ['higher lows and lower highs', f.TREND.contracting, 'Sideways']
    ])('%s: %s', (name, bars, expected) => {
        expect(trendOf(bars).getTrend()).toBe(expected);
    });

    test('highs equal and lows 0.05 higher is Sideways: within 0.25 x ATR (fixed by T22)', () => {
        expect(trendOf(f.TREND.nearlyFlat).getTrend()).toBe('Sideways');
    });

    test('too few bars for 2 pivot highs and 2 pivot lows leaves the trend Unknown', () => {
        expect(trendOf(f.TREND.tooShort).getTrend()).toBe('UNKOWN');
    });

    test('a trend that was known becomes Unknown again when the pivots are gone', () => {
        const tl = trendOf(f.TREND.up);
        expect(tl.getTrend()).toBe('Uptrend');
        tl.barMap.set(ITF, new Map([...tl.barMap.get(ITF)].slice(0, 5)));
        tl.determineTrend();
        expect(tl.getTrend()).toBe('UNKOWN');
    });

    test('the pivot length is 2 bars each side whatever the HTF / ITF ratio (fixed by T22)', () => {
        // HTF 25 / ITF 5 gave 4 bars each side before, which the 13-bar series cannot satisfy
        const {tl} = makeLogic({bars: {[ITF]: f.TREND.strongUp}, price: 12});
        tl.HTF = 25;
        tl.determineTrend();
        expect(tl.getTrend()).toBe('Uptrend');
    });

    test('determineTrades does not throw on an unknown trend and queues nothing (fixed by T22)', () => {
        const tl = trendOf(f.TREND.tooShort);
        tl.curve = tl.curvePlacements.EQUAL;
        tl.zoneMap.set(tl.LTF, tl.getZoneTypes());
        tl.zoneMap.set(tl.ITF, tl.getZoneTypes());
        expect(() => tl.determineTrades()).not.toThrow();
        expect(tl.getQueuedOrders().size).toBe(0);
    });

    test('determineTrades does not throw on an unknown curve and queues nothing', () => {
        const tl = trendOf(f.TREND.up);
        tl.zoneMap.set(tl.LTF, tl.getZoneTypes());
        tl.zoneMap.set(tl.ITF, tl.getZoneTypes());
        expect(() => tl.determineTrades()).not.toThrow();
        expect(tl.getQueuedOrders().size).toBe(0);
    });
});

describe('determineTrend with the legacy rules (backtest comparison only)', () => {
    test.each([
        ['higher highs and higher lows', f.TREND.strongUp, 'Strong Uptrend'],
        ['higher lows, equal highs', f.TREND.up, 'Uptrend'],
        ['lower highs and lower lows', f.TREND.strongDown, 'Strong Downtrend'],
        ['lower highs, equal lows', f.TREND.down, 'Downtrend'],
        ['equal highs and lows', f.TREND.sideways, 'Sideways'],
        ['higher lows and lower highs', f.TREND.contracting, 'Sideways']
    ])('%s: %s', (name, bars, expected) => {
        expect(trendOf(bars, LEGACY_RULES).getTrend()).toBe(expected);
    });

    test('highs equal and lows 0.05 higher is an uptrend (no tolerance)', () => {
        expect(trendOf(f.TREND.nearlyFlat, LEGACY_RULES).getTrend()).toBe('Uptrend');
    });

    test('too few bars for 2 pivot highs and 2 pivot lows leaves the trend unknown', () => {
        expect(trendOf(f.TREND.tooShort, LEGACY_RULES).getTrend()).toBe('UNKOWN');
    });

    test('the pivot size follows the HTF / ITF ratio', () => {
        // HTF 25 / ITF 5 gives 4 bars each side: the 13-bar series no longer has 2 of each
        const {tl} = makeLogic({bars: {[ITF]: f.TREND.strongUp}, price: 12, logic: LEGACY_RULES});
        tl.HTF = 25;
        tl.determineTrend();
        expect(tl.getTrend()).toBe('UNKOWN');
    });

    test('determineTrades throws on an unknown trend', () => {
        const tl = trendOf(f.TREND.tooShort, LEGACY_RULES);
        tl.curve = tl.curvePlacements.EQUAL;
        expect(() => tl.determineTrades()).toThrow('Trend is not known');
    });

    test('determineTrades throws on an unknown curve', () => {
        const tl = trendOf(f.TREND.up, LEGACY_RULES);
        expect(() => tl.determineTrades()).toThrow('Curve is not known');
    });
});
