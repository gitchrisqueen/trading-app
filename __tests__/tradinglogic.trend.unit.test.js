/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): the trend on the ITF (determineTrend, getTrend).
// With HTF 15 and ITF 5 the pivot size is 15 / 5 - 1 = 2 bars on each side.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, ITF} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function trendOf(bars) {
    const {tl} = makeLogic({bars: {[ITF]: bars}, price: 12});
    tl.determineTrend();
    return tl;
}

describe('determineTrend', () => {
    test.each([
        ['higher highs and higher lows', f.TREND.strongUp, 'Strong Uptrend'],
        ['higher lows, equal highs', f.TREND.up, 'Uptrend'],
        ['lower highs and lower lows', f.TREND.strongDown, 'Strong Downtrend'],
        ['lower highs, equal lows', f.TREND.down, 'Downtrend'],
        ['equal highs and lows', f.TREND.sideways, 'Sideways'],
        ['higher lows and lower highs', f.TREND.contracting, 'Sideways']
    ])('%s: %s', (name, bars, expected) => {
        expect(trendOf(bars).getTrend()).toBe(expected);
    });

    test('highs equal and lows 0.05 higher is an uptrend (no tolerance)', () => {
        expect(trendOf(f.TREND.nearlyFlat).getTrend()).toBe('Uptrend');
    });

    test('too few bars for 2 pivot highs and 2 pivot lows leaves the trend unknown', () => {
        expect(trendOf(f.TREND.tooShort).getTrend()).toBe('UNKOWN');
    });

    test('the pivot size follows the HTF / ITF ratio', () => {
        // HTF 25 / ITF 5 gives 4 bars each side: the 13-bar series no longer has 2 of each
        const {tl} = makeLogic({bars: {[ITF]: f.TREND.strongUp}, price: 12});
        tl.HTF = 25;
        tl.determineTrend();
        expect(tl.getTrend()).toBe('UNKOWN');
    });

    test('KNOWN DEFECT (T22): determineTrades throws on an unknown trend', () => {
        // KNOWN DEFECT (plan section 4, Trend): fixed by T22.
        // an UNKNOWN trend throws. Since T10 the event queue catches it, so init and the bar callbacks
        // survive (tradinglogic.bars.unit.test.js); the throw itself stays until T22.
        const tl = trendOf(f.TREND.tooShort);
        tl.curve = tl.curvePlacements.EQUAL;
        expect(() => tl.determineTrades()).toThrow('Trend is not known');
    });

    test('determineTrades throws on an unknown curve', () => {
        const tl = trendOf(f.TREND.up);
        expect(() => tl.determineTrades()).toThrow('Curve is not known');
    });
});

describe('spec rules (not implemented yet)', () => {
    // Spec section 7: "equal" means within 0.25 x ATR(14). Fixed by T22.
    test.failing('highs and lows equal within tolerance are sideways', () => {
        expect(trendOf(f.TREND.nearlyFlat).getTrend()).toBe('Sideways');
    });

    // Spec sections 6 and 8: without a known trend the action is Wait, not an error. Fixed by T22.
    test.failing('an unknown trend means no trade and no error', () => {
        const tl = trendOf(f.TREND.tooShort);
        tl.curve = tl.curvePlacements.EQUAL;
        tl.zoneMap.set(tl.LTF, tl.getZoneTypes());
        tl.zoneMap.set(tl.ITF, tl.getZoneTypes());
        expect(() => tl.determineTrades()).not.toThrow();
    });
});
