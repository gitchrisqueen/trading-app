/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Zone freshness through TradingLogic (getZoneTouchCount, isFreshZone, getOddEnhancers).
// Issue #52 pinned the count the engine had: how often price changes between "inside the zone's wick range" and
// "outside it", starting at the last base bar. T20 (issue #65) replaced it with a visit count (spec section 5):
// those tests now run under `freshnessRules: 'legacy'`, which a backtest can still select, and the KNOWN DEFECT and
// spec-rule tests are normal tests on the spec rules. The pure functions have their own file,
// `engine.freshness.unit.test.js`.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

const LEGACY_FRESHNESS = Object.freeze({backtest: true, params: Object.freeze({freshnessRules: 'legacy'})});

function logicWith(bars, logic) {
    return makeLogic({bars: {[LTF]: bars}, price: 110, logic: logic}).tl;
}

describe('legacy freshness rules: getZoneTouchCount, isFreshZone', () => {
    const legacyLogic = (bars) => logicWith(bars, LEGACY_FRESHNESS);

    test('a zone price has only left counts 1 (the leg-out)', () => {
        expect(legacyLogic(f.DBR).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(1);
    });

    test('a zone price left, came back into and stayed in counts 2', () => {
        const bars = f.DBR.concat([f.bar(6, 93, 93.5, 89, 92)]);
        expect(legacyLogic(bars).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(2);
    });

    test('a zone price left, came back into and left again counts 3', () => {
        expect(legacyLogic(f.DBR_FULL_RETEST).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(3);
    });

    test('a bar that spans the whole zone counts as outside (above), not inside', () => {
        const bars = f.DBR.concat([f.bar(6, 111, 112, 80, 85)]);
        expect(legacyLogic(bars).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(1);
    });

    test('legacy rules: a wick-only retest is not counted (the defect T20 fixed)', () => {
        // Bar 6 wicks to 90, inside the zone, but its high is above the zone, so the legacy count reads the bar as
        // "above" and ignores the retest.
        expect(legacyLogic(f.DBR_WICK_RETEST).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(1);
    });

    test('1 touch is fresh, 2 touches is not', () => {
        const bars = f.DBR.concat([f.bar(6, 93, 93.5, 89, 92)]);
        expect([legacyLogic(f.DBR).isFreshZone(f.DBR_BASE, LTF), legacyLogic(bars).isFreshZone(f.DBR_BASE, LTF)])
            .toEqual([true, false]);
    });

    test('legacy rules: a wick-only retest stays fresh (the defect T20 fixed)', () => {
        expect(legacyLogic(f.DBR_WICK_RETEST).isFreshZone(f.DBR_BASE, LTF)).toBe(true);
    });

    test('legacy rules score the touch count as before: 1 is 3, 2 is 1.5, 3 or more is 0', () => {
        const bars = f.DBR.concat([f.bar(6, 93, 93.5, 89, 92)]);
        expect([f.DBR, bars, f.DBR_FULL_RETEST].map((b) => legacyLogic(b).getOddEnhancers(f.DBR_BASE, LTF).freshness))
            .toEqual([3, 1.5, 0]);
    });

    test('legacy rules are refused outside a backtest', () => {
        expect(() => makeLogic({logic: {params: {freshnessRules: 'legacy'}}})).toThrow(/backtest comparison only/);
    });
});

describe('spec freshness rules (default): visits to the zone after its leg-out', () => {
    test('a zone price has not come back to has no visits, is fresh and scores 3', () => {
        const tl = logicWith(f.DBR);
        expect([tl.getZoneTouchCount(f.DBR_BASE, LTF), tl.isFreshZone(f.DBR_BASE, LTF),
            tl.getOddEnhancers(f.DBR_BASE, LTF).freshness]).toEqual([0, true, 3]);
    });

    test('a wick-only retest is a visit: not fresh, scores 1.5', () => {
        const tl = logicWith(f.DBR_WICK_RETEST);
        expect([tl.getZoneTouchCount(f.DBR_BASE, LTF), tl.isFreshZone(f.DBR_BASE, LTF),
            tl.getOddEnhancers(f.DBR_BASE, LTF).freshness]).toEqual([1, false, 1.5]);
    });

    test('one full retest (in and out again) is one visit and scores 1.5', () => {
        const tl = logicWith(f.DBR_FULL_RETEST);
        expect([tl.getZoneTouchCount(f.DBR_BASE, LTF), tl.getOddEnhancers(f.DBR_BASE, LTF).freshness])
            .toEqual([1, 1.5]);
    });

    test('a visit in progress at the newest bar counts as a visit', () => {
        const bars = f.DBR.concat([f.bar(6, 93, 93.5, 89, 92)]);
        expect(logicWith(bars).getZoneTouchCount(f.DBR_BASE, LTF)).toBe(1);
    });

    test('two separate visits score 0', () => {
        const bars = f.DBR_FULL_RETEST.concat([
            f.bar(9, 102, 110, 101, 109),  // above the zone again
            f.bar(10, 93, 93.5, 89, 92),   // second visit
            f.bar(11, 92, 103, 91, 102)
        ]);
        const tl = logicWith(bars);
        expect([tl.getZoneTouchCount(f.DBR_BASE, LTF), tl.getOddEnhancers(f.DBR_BASE, LTF).freshness])
            .toEqual([2, 0]);
    });

    test('the freshness of the zones the engine maps: a visited zone is left out of the fresh maps', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_WICK_RETEST}, price: 110});
        tl.assessTimeFrame(LTF);
        const maps = tl.zoneMap.get(LTF);
        expect([maps.demand.size, maps.freshdemand.size]).toEqual([1, 0]);
    });

    test('freshMaxVisits 1 keeps a zone with one visit fresh (a zone scored 1.5)', () => {
        const tl = logicWith(f.DBR_WICK_RETEST, {params: {freshMaxVisits: 1}});
        expect(tl.isFreshZone(f.DBR_BASE, LTF)).toBe(true);
    });

    test('freshnessTouch body ignores a wick that does not reach the zone with the body', () => {
        const tl = logicWith(f.DBR_WICK_RETEST, {params: {freshnessTouch: 'body'}});
        expect(tl.getZoneTouchCount(f.DBR_BASE, LTF)).toBe(0);
    });

    test('a visit counted on one bar stays counted when later bars arrive (the counter advances)', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_WICK_RETEST}, price: 110});
        tl.assessTimeFrame(LTF);
        const zone = tl.getBasesTimeFrame(LTF)[0];
        expect(tl.getZoneTouchCount(zone, LTF)).toBe(1);
        tl.addBarToMap(LTF, f.bar(7, 110, 120, 109, 119));
        tl.assessTimeFrame(LTF);
        expect(tl.getZoneTouchCount(zone, LTF)).toBe(1);
        tl.addBarToMap(LTF, f.bar(8, 119, 120, 90, 91));
        tl.assessTimeFrame(LTF);
        expect(tl.getZoneTouchCount(zone, LTF)).toBe(2);
    });

    test('the visit that fills an entry keeps the score the bracket was queued with', () => {
        // The zone is fresh when the signal is first evaluated: the bracket carries freshness 3. Price then
        // touches the zone (the fill). The queue is not re-scored, so the bracket keeps 3; the zone itself now has
        // one visit, so a signal evaluated after the touch would score 1.5.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 110});
        tl.assessTimeFrame(LTF);
        const zone = tl.getBasesTimeFrame(LTF)[0];
        const queuedScore = tl.getOddEnhancers(zone, LTF).freshness;
        tl.addBarToMap(LTF, f.bar(6, 111, 112, 90, 110));
        tl.assessTimeFrame(LTF);
        expect([queuedScore, tl.getOddEnhancers(zone, LTF).freshness]).toEqual([3, 1.5]);
    });

    test('freshness settings are checked', () => {
        expect(() => makeLogic({logic: {params: {freshnessRules: 'other'}}})).toThrow(/freshnessRules must be/);
        expect(() => makeLogic({logic: {params: {freshnessTouch: 'close'}}})).toThrow(/freshnessTouch must be/);
        expect(() => makeLogic({logic: {params: {freshMaxVisits: -1}}})).toThrow(/freshMaxVisits must be/);
    });
});
