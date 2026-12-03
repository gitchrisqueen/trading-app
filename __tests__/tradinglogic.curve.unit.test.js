/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): the curve on the HTF (determineCurve, getCurve).
// CURVE fixture: demand proximal 92, supply proximal 121, so the range is 29 and a third is 9.67.
// Since T22 the default rules are 'spec' (nearest fresh zones, High and Low outside the range, Unknown without a
// fresh zone on both sides); the 'legacy' describe at the end pins the rules as they were before.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, HTF, LEGACY_RULES} = require('./fixtures/harness');

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

function curveAt(price, logic) {
    const {tl} = makeLogic({bars: {[HTF]: f.CURVE}, price: price, logic: logic});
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

    test('htfRisk is the height (body to body) of the older zone, here the demand', () => {
        expect(curveAt(f.CURVE_PRICES.equilibrium).getHTFRisk()).toBe(1);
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

/** TradingLogic at `price` with the given zones set directly (so each keeps the type it is given). */
function logicWith(price, zones, logic) {
    const {tl} = makeLogic({price: price, logic: logic});
    setZones(tl, zones);
    tl.determineCurve();
    return tl;
}

describe('determineCurve without a usable pair of fresh zones', () => {
    test('with no zones at all the curve is Unknown and reward/risk keep their defaults', () => {
        const {tl} = makeLogic({price: 105});
        tl.zoneMap.set(HTF, tl.getZoneTypes());
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Unknown');
        expect([tl.getHTFReward(), tl.getHTFRisk()]).toEqual([1, 11]);
    });

    test('with no zone map for the HTF the curve is Unknown', () => {
        const {tl} = makeLogic({price: 105});
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Unknown');
    });

    test('with zones but none fresh the curve is Unknown (before T22 the latest non-fresh zones were used)', () => {
        const tl = logicWith(100, {supply: [zone(0, 109, 110)], demand: [zone(5, 91, 92)]});
        expect(tl.getCurve()).toBe('Unknown');
        expect([tl.getHTFReward(), tl.getHTFRisk()]).toEqual([1, 11]);
    });

    test('with a fresh demand and no fresh supply the curve is Unknown, and the reverse', () => {
        const noSupply = logicWith(100, {supply: [zone(0, 109, 110)], demand: [zone(5, 91, 92)],
            freshdemand: [zone(5, 91, 92)]});
        expect(noSupply.getCurve()).toBe('Unknown');
        const noDemand = logicWith(100, {supply: [zone(0, 109, 110)], freshsupply: [zone(0, 109, 110)],
            demand: [zone(5, 91, 92)]});
        expect(noDemand.getCurve()).toBe('Unknown');
    });

    test('the curve is Unknown when the two zones overlap (the range is not positive)', () => {
        const tl = logicWith(100, {supply: [zone(0, 95, 96)], freshsupply: [zone(0, 95, 96)],
            demand: [zone(5, 97, 98)], freshdemand: [zone(5, 97, 98)]});
        expect(tl.getCurve()).toBe('Unknown');
    });

    test('a later Unknown keeps the reward and risk of the last known curve', () => {
        const tl = curveAt(f.CURVE_PRICES.equilibrium);
        tl.zoneMap.set(HTF, tl.getZoneTypes());
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Unknown');
        expect(tl.getHTFReward()).toBe(29);
    });
});

describe('determineCurve nearest fresh zones and prices outside the range', () => {
    const supply = zone(10, 121, 122);

    test('the nearest fresh demand is used, not the latest (fixed by T22)', () => {
        // Older demand at 100 is nearer to price 105; newer demand at 92 is farther
        const older = zone(0, 99, 100);
        const newer = zone(5, 91, 92);
        const tl = logicWith(105, {demand: [older, newer], freshdemand: [older, newer], supply: [supply],
            freshsupply: [supply]});
        // reward 121 - 100 = 21 (nearest), not 121 - 92 = 29 (latest)
        expect(tl.getHTFReward()).toBe(21);
    });

    test('the nearest fresh supply is used, not the latest', () => {
        const older = zone(0, 110, 111);
        const newer = zone(5, 121, 122);
        const demand = zone(10, 91, 92);
        const tl = logicWith(105, {supply: [older, newer], freshsupply: [older, newer], demand: [demand],
            freshdemand: [demand]});
        // supply proximal 110 (nearest above 105), demand proximal 92: reward 18
        expect(tl.getHTFReward()).toBe(18);
    });

    test('price above the supply proximal is High (fixed by T22)', () => {
        // Since T19 the zone type is fixed at detection, so at 125 the supply is still mapped as supply
        // (before T19 it read as demand and only the curve's own leg-out reading kept it supply)
        const tl = curveAt(f.CURVE_PRICES.aboveSupply);
        expect(tl.getCurve()).toBe('High');
        expect(tl.zoneMap.get(HTF).supply.size).toBe(1);
    });

    test('price below the demand proximal is Low (fixed by T22)', () => {
        // T19: the demand stays mapped as demand at 85
        const tl = curveAt(f.CURVE_PRICES.belowDemand);
        expect(tl.getCurve()).toBe('Low');
        expect(tl.zoneMap.get(HTF).demand.size).toBe(1);
    });

    test('price outside the zone lines, zones given with their types, is High or Low', () => {
        const demand = zone(0, 91, 92);
        const zones = {supply: [supply], freshsupply: [supply], demand: [demand], freshdemand: [demand]};
        expect(logicWith(130, zones).getCurve()).toBe('High');
        expect(logicWith(80, zones).getCurve()).toBe('Low');
    });

    test('the supply and demand proximal lines and the third lines: High, Low, and Equal on a third line', () => {
        // supply bodies 120-121 (proximal 120), demand bodies 80-90 (proximal 90): range 30, third lines 100 and 110
        const zones = {supply: [zone(10, 120, 121)], freshsupply: [zone(10, 120, 121)],
            demand: [zone(0, 80, 90)], freshdemand: [zone(0, 80, 90)]};
        const at = (price) => logicWith(price, zones).getCurve();
        expect([at(120), at(110.5), at(110), at(100), at(99.5), at(90)])
            .toEqual(['High', 'High', 'Equal', 'Equal', 'Low', 'Low']);
    });

    test('price inside a fresh supply zone is High, and inside a fresh demand zone is Low', () => {
        // supply bodies 120-124 (proximal 120), demand bodies 90-92 (proximal 92)
        const zones = {supply: [zone(10, 120, 124)], freshsupply: [zone(10, 120, 124)],
            demand: [zone(0, 90, 92)], freshdemand: [zone(0, 90, 92)]};
        expect(logicWith(122, zones).getCurve()).toBe('High');
        expect(logicWith(91, zones).getCurve()).toBe('Low');
    });
});

describe('determineCurve with the legacy rules (backtest comparison only)', () => {
    test('with no zones at all the curve is Equal and reward/risk keep their defaults', () => {
        const {tl} = makeLogic({price: 105, logic: LEGACY_RULES});
        tl.zoneMap.set(HTF, tl.getZoneTypes());
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Equal');
        expect([tl.getHTFReward(), tl.getHTFRisk()]).toEqual([1, 11]);
    });

    test('with no zone map for the HTF the curve is Equal', () => {
        const {tl} = makeLogic({price: 105, logic: LEGACY_RULES});
        tl.determineCurve();
        expect(tl.getCurve()).toBe('Equal');
    });

    test('with zones but none fresh, the latest (non-fresh) zones are used', () => {
        const tl = logicWith(100, {supply: [zone(0, 109, 110)], demand: [zone(5, 91, 92)]}, LEGACY_RULES);
        // supply proximal 109, demand proximal 92: range 17
        expect(tl.getHTFReward()).toBe(17);
        expect(tl.getCurve()).toBe('Equal');
    });

    test('the latest fresh zone is used, not the nearest', () => {
        const older = zone(0, 99, 100);
        const newer = zone(5, 91, 92);
        const supply = zone(10, 121, 122);
        const tl = logicWith(105, {demand: [older, newer], freshdemand: [older, newer], supply: [supply],
            freshsupply: [supply]}, LEGACY_RULES);
        // reward 121 - 92 = 29 (latest), not 121 - 100 = 21 (nearest)
        expect(tl.getHTFReward()).toBe(29);
    });

    test('price above the supply proximal is Equal; the supply keeps its type', () => {
        // Since T19 the zone type is fixed when the zone is found, so the supply stays supply at 125
        // (before T19 it read as demand). The legacy curve rules still place price outside the range at Equal.
        const tl = curveAt(f.CURVE_PRICES.aboveSupply, LEGACY_RULES);
        expect(tl.getCurve()).toBe('Equal');
        expect(tl.zoneMap.get(HTF).supply.size).toBe(1);
    });

    test('price below the demand proximal is Equal; the demand keeps its type', () => {
        // Mirror of the case above (T19: the demand stays demand at 85)
        const tl = curveAt(f.CURVE_PRICES.belowDemand, LEGACY_RULES);
        expect(tl.getCurve()).toBe('Equal');
        expect(tl.zoneMap.get(HTF).demand.size).toBe(1);
    });

    test('price outside the zone lines is Equal (zones given with their types)', () => {
        const tl = logicWith(130, {supply: [zone(10, 121, 122)], freshsupply: [zone(10, 121, 122)],
            demand: [zone(0, 91, 92)], freshdemand: [zone(0, 91, 92)]}, LEGACY_RULES);
        expect(tl.getCurve()).toBe('Equal');
    });
});
