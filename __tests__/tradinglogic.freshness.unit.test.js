/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): zone freshness (getZoneTouchCount, isFreshZone).
// getZoneTouchCount counts how often price changes between "inside the zone's wick range" and
// "outside it", starting at the last base bar. Price simply leaving the base counts 1.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function logicWith(bars) {
    return makeLogic({bars: {[LTF]: bars}, price: 110}).tl;
}

describe('getZoneTouchCount', () => {
    test('a zone price has only left counts 1 (the leg-out)', () => {
        expect(logicWith(f.DBR).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(1);
    });

    test('a zone price left, came back into and stayed in counts 2', () => {
        const bars = f.DBR.concat([f.bar(6, 93, 93.5, 89, 92)]);
        expect(logicWith(bars).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(2);
    });

    test('a zone price left, came back into and left again counts 3', () => {
        expect(logicWith(f.DBR_FULL_RETEST).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(3);
    });

    test('a bar that spans the whole zone counts as outside (above), not inside', () => {
        const bars = f.DBR.concat([f.bar(6, 111, 112, 80, 85)]);
        expect(logicWith(bars).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(1);
    });

    test('KNOWN DEFECT (T20): a wick-only retest is not counted', () => {
        // KNOWN DEFECT (plan section 4, Freshness): fixed by T20.
        // bar 6 wicks to 90, inside the zone, but its high is
        // above the zone, so the bar counts as "above" and the retest is ignored.
        expect(logicWith(f.DBR_WICK_RETEST).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(1);
    });
});

describe('isFreshZone', () => {
    test('1 touch is fresh', () => {
        expect(logicWith(f.DBR).isFreshZone(f.DBR_BASE, LTF)).toBe(true);
    });

    test('2 touches is not fresh', () => {
        const bars = f.DBR.concat([f.bar(6, 93, 93.5, 89, 92)]);
        expect(logicWith(bars).isFreshZone(f.DBR_BASE, LTF)).toBe(false);
    });

    test('KNOWN DEFECT (T20): a wick-only retest stays fresh', () => {
        // KNOWN DEFECT (plan section 4, Freshness): fixed by T20.
        // wick touches are ignored.
        expect(logicWith(f.DBR_WICK_RETEST).isFreshZone(f.DBR_BASE, LTF)).toBe(true);
    });
});

describe('spec rules (not implemented yet)', () => {
    // Spec section 5: any wick inside the zone after the leg-out counts as one retracement, and a
    // zone is fresh only with zero retracements. Fixed by T20.
    test.failing('a wick-only retest makes the zone not fresh', () => {
        expect(logicWith(f.DBR_WICK_RETEST).isFreshZone(f.DBR_BASE, LTF)).toBe(false);
    });

    test.failing('a wick-only retest scores freshness 1.5 (first retracement)', () => {
        expect(logicWith(f.DBR_WICK_RETEST).getOddEnhancers(f.DBR_BASE, LTF).freshness).toBe(1.5);
    });

    // Spec section 5: consecutive bars inside the zone are one visit, so one full retest is one
    // retracement and scores 1.5.
    test.failing('one full retest (in and out again) scores freshness 1.5', () => {
        expect(logicWith(f.DBR_FULL_RETEST).getOddEnhancers(f.DBR_BASE, LTF).freshness).toBe(1.5);
    });
});
