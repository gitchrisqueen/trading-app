/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): the curve on the HTF (determineCurve, getCurve).
// CURVE fixture: demand proximal 92, supply proximal 121, so the range is 29 and a third is 9.67.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function curveAt(price) {
    const {tl} = makeLogic({bars: {[HTF]: f.CURVE}, price: price});
    tl.assessTimeFrame(HTF);
    tl.determineCurve();
    return tl;
}

/** A zone whose base bodies span lo..hi, with a 1-point wick each side. */
function zone(i, lo, hi) {
    return [f.bar(i, lo, hi + 1, lo - 1, hi), f.bar(i + 1, hi, hi + 1, lo - 1, lo)];
}

function setZones(tl, zones) {
    const types = tl.getZoneTypes();
    for (const [type, list] of Object.entries(zones)) {
        for (const z of list) {
            types[type].set(z[0].time, z);
        }
    }
    tl.zoneMap.set(HTF, types);
}

describe('getCurve before any assessment', () => {
    test('is Unknown', () => {
        const {tl} = makeLogic();
        expect(tl.getCurve()).toBe('Unknown');
    });
});

describe('determineCurve inside the range', () => {
    test.each([
        ['top third', f.CURVE_PRICES.high, 'High'],
        ['middle third', f.CURVE_PRICES.equilibrium, 'Equal'],
        ['bottom third', f.CURVE_PRICES.low, 'Low']
    ])('%s (price %d) is %s', (name, price, expected) => {
        expect(curveAt(price).getCurve()).toBe(expected);
    });

    test('htfReward is the distance between the proximal lines', () => {
        expect(curveAt(f.CURVE_PRICES.equilibrium).getHTFReward()).toBe(29);
    });

    test('htfRisk is the height (proximal to distal) of the older zone, here the demand', () => {
        // T19: the demand distal line is the lowest wick (88), not the lowest body (91), so the height is
        // 92 - 88 = 4 (it was 1, body to body)
        expect(curveAt(f.CURVE_PRICES.equilibrium).getHTFRisk()).toBe(4);
    });

    test('htfRisk uses the supply when the supply is older', () => {
        const {tl} = makeLogic({price: 105});
        setZones(tl, {supply: [zone(0, 120, 124)], freshsupply: [zone(0, 120, 124)],
            demand: [zone(5, 90, 92)], freshdemand: [zone(5, 90, 92)]});
        tl.determineCurve();
        expect(tl.getHTFRisk()).toBe(4);
        expect(tl.getHTFReward()).toBe(28);
    });
});

describe('determineCurve fallbacks', () => {
    test('with no zones at all the curve is Equal and reward/risk keep their defaults', () => {
        const {tl} = makeLogic({price: 105});
        tl.zoneMap.set(HTF, tl.getZoneTypes());
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Equal');
        expect([tl.getHTFReward(), tl.getHTFRisk()]).toEqual([1, 11]);
    });

    test('with no zone map for the HTF the curve is Equal', () => {
        const {tl} = makeLogic({price: 105});
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Equal');
    });

    test('with zones but none fresh, the latest (non-fresh) zones are used', () => {
        const {tl} = makeLogic({price: 100});
        setZones(tl, {supply: [zone(0, 109, 110)], demand: [zone(5, 91, 92)]});
        tl.determineCurve();
        // supply proximal 109, demand proximal 92: range 17
        expect(tl.getHTFReward()).toBe(17);
        expect(tl.getCurve()).toBe('Equal');
    });

    test('KNOWN DEFECT (T22): the latest fresh zone is used, not the nearest', () => {
        // KNOWN DEFECT (plan section 4, Curve): fixed by T22.
        const {tl} = makeLogic({price: 105});
        // Older demand at 100 is nearer to price; newer demand at 92 is farther
        const older = zone(0, 99, 100);
        const newer = zone(5, 91, 92);
        const supply = zone(10, 121, 122);
        setZones(tl, {demand: [older, newer], freshdemand: [older, newer], supply: [supply], freshsupply: [supply]});
        tl.determineCurve();
        // reward 121 - 92 = 29 (latest), not 121 - 100 = 21 (nearest)
        expect(tl.getHTFReward()).toBe(29);
    });

    test('KNOWN DEFECT (T22): price above the supply proximal is Equal', () => {
        // KNOWN DEFECT (plan section 4, Curve): fixed by T22.
        // Since T19 the supply zone stays supply at 125 (its type is fixed when it is found; no close has
        // invalidated it), but price outside the range still falls to the default, Equal.
        const tl = curveAt(f.CURVE_PRICES.aboveSupply);
        expect(tl.getCurve()).toBe('Equal');
        expect(tl.zoneMap.get(HTF).supply.size).toBe(1);
    });

    test('KNOWN DEFECT (T22): price below the demand proximal is Equal', () => {
        // KNOWN DEFECT (plan section 4, Curve): fixed by T22.
        // mirror of the case above: the demand stays demand at 85 (T19) and the curve is still Equal.
        const tl = curveAt(f.CURVE_PRICES.belowDemand);
        expect(tl.getCurve()).toBe('Equal');
        expect(tl.zoneMap.get(HTF).demand.size).toBe(1);
    });

    test('KNOWN DEFECT (T22): price outside the zone lines is Equal', () => {
        // KNOWN DEFECT (plan section 4, Curve): fixed by T22.
        // Zones set directly, so both keep their type: price 130 is above the supply proximal (121).
        // the sorted index is 0, which falls to the default (Equal).
        const {tl} = makeLogic({price: 130});
        setZones(tl, {supply: [zone(10, 121, 122)], freshsupply: [zone(10, 121, 122)],
            demand: [zone(0, 91, 92)], freshdemand: [zone(0, 91, 92)]});
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Equal');
    });
});

describe('spec rules (not implemented yet)', () => {
    // Spec section 6. Fixed by T22.
    test.failing('price above the supply proximal line is High', () => {
        expect(curveAt(f.CURVE_PRICES.aboveSupply).getCurve()).toBe('High');
    });

    test.failing('price below the demand proximal line is Low', () => {
        expect(curveAt(f.CURVE_PRICES.belowDemand).getCurve()).toBe('Low');
    });

    test.failing('the curve uses the nearest fresh demand below price, not the latest', () => {
        const {tl} = makeLogic({price: 105});
        const older = zone(0, 99, 100);
        const newer = zone(5, 91, 92);
        const supply = zone(10, 121, 122);
        setZones(tl, {demand: [older, newer], freshdemand: [older, newer], supply: [supply], freshsupply: [supply]});
        tl.determineCurve();
        expect(tl.getHTFReward()).toBe(21);
    });

    test.failing('with no fresh supply or no fresh demand the curve is unknown', () => {
        const {tl} = makeLogic({price: 100});
        setZones(tl, {supply: [zone(0, 109, 110)], demand: [zone(5, 91, 92)]});
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Unknown');
    });
});
