/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Task E06f-a (issue #262): the curve rules that engine.context.unit.test.js leaves unpinned, found by mutation
// testing (docs/eval-mutation.md). Three groups: which zone is "nearest" to price, the leg-out reading that types a
// zone, and the legacy curve (before T22), which only the backtest comparison runs. Hand-built bars and zones.
// What comes from a diagram: image14 gives the nearest fresh supply above price, the nearest fresh demand below it,
// and thirds on the proximal lines. Everything else here is a research default of src/engine/curve.js, pinned so a
// change is deliberate: the fallback to a zone price has moved past, the newer zone on a tie, a zone that holds the
// price coming first, and the typing of a zone by its leg-out.

const curve = require('../src/engine/curve');
const {DEFAULT_PARAMS} = require('../src/engine/params');

const MINUTE = 60 * 1000;

/** A bar with the given body edges and wicks; time is a whole number of minutes. */
function bar(i, open, high, low, close) {
    return {time: 1700000000000 + i * MINUTE, open, high, low, close};
}

/** A two-bar base whose bodies span lo..hi, starting at bar index i. */
function base(i, lo, hi) {
    return [bar(i, lo, hi + 1, lo - 1, hi), bar(i + 1, hi, hi + 1, lo - 1, lo)];
}

/** A zone as the spec detection leaves it: its type and its two lines are fixed on the array. */
function specZone(zone, zoneType, proximal, distal) {
    return Object.assign(zone, {zoneType, proximal, distal});
}

const zoneMap = (...zones) => new Map(zones.map((z) => [z[0].time, z]));
const supplyNear = (price, ...supplies) => curve.nearestFreshZones(
    {freshsupply: zoneMap(...supplies), freshdemand: new Map()}, price).supply;
const demandNear = (price, ...demands) => curve.nearestFreshZones(
    {freshsupply: new Map(), freshdemand: zoneMap(...demands)}, price).demand;

describe('nearestFreshZones: the nearest fresh supply (research defaults beyond image14)', () => {
    test.each([
        ['the nearer supply above price wins, whichever order the zones were stored in',
            base(0, 110, 111), base(10, 150, 151)],
        ['the nearer supply wins when it is also the newer one', base(10, 110, 111), base(0, 150, 151)]
    ])('%s', (name, near, far) => {
        expect(supplyNear(100, near, far)).toBe(near);
        expect(supplyNear(100, far, near)).toBe(near);
    });

    test('equal distance: the newer zone wins, whichever order they were stored in', () => {
        const older = base(0, 110, 111);
        const newer = base(20, 110, 111);
        expect(supplyNear(100, older, newer)).toBe(newer);
        expect(supplyNear(100, newer, older)).toBe(newer);
    });

    test('a supply above price comes before one price has moved above, in either storage order', () => {
        const above = base(0, 150, 151);
        const broken = base(5, 100, 101);
        expect(supplyNear(120, broken, above)).toBe(above);
        expect(supplyNear(120, above, broken)).toBe(above);
    });

    test('a supply that price has moved above but is still fresh is used when nothing is above price', () => {
        const broken = base(5, 100, 101);
        expect(supplyNear(120, broken)).toBe(broken);
    });

    test('of two supplies price has moved above, the one nearer to price wins (the higher top)', () => {
        const farBelow = base(0, 100, 101);
        const nearBelow = base(5, 110, 111);
        expect(supplyNear(130, nearBelow, farBelow)).toBe(nearBelow);
        expect(supplyNear(130, farBelow, nearBelow)).toBe(nearBelow);
    });

    test('a supply whose top body edge is exactly at price still holds the price: it beats one above it', () => {
        const holding = base(0, 118, 121);
        const above = base(5, 125, 126);
        expect(supplyNear(121, above, holding)).toBe(holding);
        expect(supplyNear(121, holding, above)).toBe(holding);
    });

    test('two supplies that both hold the price are level: the newer one wins, not the lower proximal line', () => {
        const older = base(0, 110, 125);
        const newer = base(20, 118, 125);
        expect(supplyNear(120, older, newer)).toBe(newer);
        expect(supplyNear(120, newer, older)).toBe(newer);
    });
});

describe('nearestFreshZones: the nearest fresh demand (research defaults beyond image14)', () => {
    test('the nearer demand below price wins, whichever order the zones were stored in', () => {
        const near = base(0, 90, 91);
        const far = base(10, 50, 51);
        expect(demandNear(100, near, far)).toBe(near);
        expect(demandNear(100, far, near)).toBe(near);
    });

    test('equal distance: the newer zone wins, whichever order they were stored in', () => {
        const older = base(0, 90, 91);
        const newer = base(20, 90, 91);
        expect(demandNear(100, older, newer)).toBe(newer);
        expect(demandNear(100, newer, older)).toBe(newer);
    });

    test('a demand below price comes before one price has moved below, in either storage order', () => {
        const below = base(0, 60, 61);
        const broken = base(5, 150, 151);
        expect(demandNear(100, broken, below)).toBe(below);
        expect(demandNear(100, below, broken)).toBe(below);
    });

    test('a demand that price has moved below but is still fresh is used when nothing is below price', () => {
        const broken = base(5, 150, 151);
        expect(demandNear(100, broken)).toBe(broken);
    });

    test('of two demands price has moved below, the one nearer to price wins (the lower bottom)', () => {
        const nearAbove = base(0, 120, 121);
        const farAbove = base(5, 150, 151);
        expect(demandNear(100, farAbove, nearAbove)).toBe(nearAbove);
        expect(demandNear(100, nearAbove, farAbove)).toBe(nearAbove);
    });

    test('a demand whose bottom body edge is exactly at price still holds the price: it beats one below it', () => {
        const holding = base(0, 100, 110);
        const below = base(5, 90, 91);
        expect(demandNear(100, below, holding)).toBe(holding);
        expect(demandNear(100, holding, below)).toBe(holding);
    });

    test('two demands that both hold the price are level: the newer wins, whichever proximal line is higher', () => {
        // proximal lines (the highest body edge) 110 and 105, price 100: both zones hold the price
        const lowerLineNewer = [base(0, 90, 110), base(20, 95, 105)];
        expect(demandNear(100, ...lowerLineNewer)).toBe(lowerLineNewer[1]);
        expect(demandNear(100, ...lowerLineNewer.slice().reverse())).toBe(lowerLineNewer[1]);
        const higherLineNewer = [base(0, 90, 105), base(20, 95, 110)];
        expect(demandNear(100, ...higherLineNewer)).toBe(higherLineNewer[1]);
        expect(demandNear(100, ...higherLineNewer.slice().reverse())).toBe(higherLineNewer[1]);
    });
});

describe('legOutDirection: which way price left the zone', () => {
    test('a bar at the time of the last base bar is part of the zone, not the leg-out', () => {
        // the last base bar is itself exciting and up; the first bar after it is exciting and down
        const zone = [bar(0, 100, 100.5, 99.5, 100), bar(1, 100, 110, 99, 109)];
        const bars = [...zone, bar(2, 109, 109.5, 99, 100)];
        expect(curve.legOutDirection(zone, bars)).toBe('down');
    });

    test('the earliest exciting bar after the base decides, not the first one in the list', () => {
        const zone = base(0, 100, 101);
        const earlierUp = bar(3, 101, 112, 100, 111);
        const laterDown = bar(5, 111, 112, 100, 101);
        expect(curve.legOutDirection(zone, [laterDown, earlierUp])).toBe('up');
        expect(curve.legOutDirection(zone, [earlierUp, laterDown])).toBe('up');
        expect(curve.legOutDirection(zone, [earlierUp, laterDown].reverse())).toBe('up');
        // and a down bar first gives down
        const earlierDown = bar(3, 111, 112, 100, 101);
        const laterUp = bar(5, 101, 112, 100, 111);
        expect(curve.legOutDirection(zone, [laterUp, earlierDown])).toBe('down');
    });

    test('a bar that is not exciting is skipped: the leg-out is the first exciting bar', () => {
        const zone = base(0, 100, 101);
        const boring = bar(2, 101, 103, 99, 101.5);
        expect(curve.legOutDirection(zone, [boring, bar(3, 101, 112, 100, 111)])).toBe('up');
        // the exciting fraction is a parameter: a body of 4 in a range of 10 is exciting at 0.3 and not at 0.5
        const medium = bar(2, 101, 109, 99, 105);
        expect(curve.legOutDirection(zone, [medium], 0.3)).toBe('up');
        expect(curve.legOutDirection(zone, [medium], 0.5)).toBeNull();
        expect(curve.legOutDirection(zone, [medium])).toBeNull();
    });
});

describe('determine (curve), spec rules, with zones', () => {
    // supply bodies 120-121 (proximal 120), demand bodies 80-90 (proximal 90): range 30, a third is 10
    const supply = base(10, 120, 121);
    const demand = base(0, 80, 90);
    const maps = {freshsupply: zoneMap(supply), freshdemand: zoneMap(demand), supply: new Map(), demand: new Map()};

    test('places the price and reports the HTF reward and risk', () => {
        expect(curve.determine(maps, 115, {contextRules: 'spec', curveDivisions: 3})).toEqual(
            {placement: 'HIGH', htfReward: 30, htfRisk: 10});
        expect(curve.determine(maps, 95, {contextRules: 'spec', curveDivisions: 3}).placement).toBe('LOW');
        expect(curve.determine(maps, 105, {contextRules: 'spec', curveDivisions: 3}).placement).toBe('EQUAL');
    });

    test('the default parameters give the same answer, and curveDivisions is read from the parameters', () => {
        expect(curve.determine(maps, 115)).toEqual(curve.determine(maps, 115, DEFAULT_PARAMS));
        // 5 parts of 6: Low below 96, High above 114
        expect(curve.determine(maps, 95, {contextRules: 'spec', curveDivisions: 5}).placement).toBe('LOW');
        expect(curve.determine(maps, 105, {contextRules: 'spec', curveDivisions: 5}).placement).toBe('EQUAL');
        expect(curve.determine(maps, 115, {contextRules: 'spec', curveDivisions: 5}).placement).toBe('HIGH');
    });

    test('the bars type the zones: a zone price left downward is a supply, even from the demand map', () => {
        const bars = [...demand, bar(2, 90, 105, 89, 104), ...supply, bar(12, 121, 122, 105, 106)];
        // the spec supply is stored in the engine's demand map, as it would be when price is above it
        const swapped = {freshsupply: new Map(), freshdemand: zoneMap(demand, supply)};
        expect(curve.determine(swapped, 115, {contextRules: 'spec', curveDivisions: 3}, bars))
            .toEqual({placement: 'HIGH', htfReward: 30, htfRisk: 10});
    });

    test('with divisions of exactly 1 the curve is still named (the guard is divisions >= 1)', () => {
        // one part: the upper and lower third lines are the demand and supply proximal lines swapped
        expect(curve.placeOnCurve(supply, demand, 95, 1).placement).toBe('HIGH');
        expect(curve.placeOnCurve(supply, demand, 85, 1).placement).toBe('LOW');
        expect(curve.placeOnCurve(supply, demand, 95, 1).htfReward).toBe(30);
    });
});

describe('the legacy curve (contextRules legacy, backtest comparison only)', () => {
    // plain bases, as the legacy detection leaves them: the proximal line is the body edge nearer to price.
    // supply bodies 120-121 (proximal 120, distal 121); demand bodies 80-90 (proximal 90, distal 80); reward 30
    const supply = base(10, 120, 121);
    const demand = base(0, 80, 90);

    describe('pickZonesLegacy', () => {
        const old = base(0, 100, 101);
        const mid = base(5, 110, 111);
        const newest = base(9, 120, 121);

        test('takes the latest fresh zone of each type', () => {
            const picked = curve.pickZonesLegacy({
                freshsupply: zoneMap(old, mid), supply: zoneMap(old, mid, newest),
                freshdemand: zoneMap(newest, old), demand: zoneMap(old, mid, newest)
            });
            expect(picked.supply).toBe(mid);
            expect(picked.demand).toBe(newest);
        });

        test('with no fresh zone of a type, takes the latest zone of that type, fresh or not', () => {
            const picked = curve.pickZonesLegacy({
                freshsupply: new Map(), supply: zoneMap(old, newest, mid),
                freshdemand: new Map(), demand: zoneMap(mid, old)
            });
            expect(picked.supply).toBe(newest);
            expect(picked.demand).toBe(mid);
        });

        test('the two types are chosen independently', () => {
            const picked = curve.pickZonesLegacy({
                freshsupply: zoneMap(old), supply: zoneMap(old, newest),
                freshdemand: new Map(), demand: zoneMap(old, newest)
            });
            expect(picked.supply).toBe(old);
            expect(picked.demand).toBe(newest);
        });

        test('no zone of a type at all gives false for that type', () => {
            const none = {freshsupply: new Map(), supply: new Map(), freshdemand: new Map(), demand: new Map()};
            expect(curve.pickZonesLegacy(none)).toEqual({supply: false, demand: false});
        });
    });

    describe('placeOnCurveLegacy', () => {
        const at = (price, divisions) => curve.placeOnCurveLegacy(supply, demand, price, divisions);

        test('a missing zone gives Equal with no reward or risk, whichever side is missing', () => {
            const equal = {placement: 'EQUAL', htfReward: undefined, htfRisk: undefined};
            expect(curve.placeOnCurveLegacy(false, demand, 100)).toEqual(equal);
            expect(curve.placeOnCurveLegacy(supply, false, 100)).toEqual(equal);
            expect(curve.placeOnCurveLegacy(false, false, 100)).toEqual(equal);
        });

        test.each([
            ['the top third', 115, 'HIGH'],
            ['the middle third', 105, 'EQUAL'],
            ['the bottom third', 95, 'LOW'],
            ['above the supply proximal line (known defect: outside the range is Equal)', 125, 'EQUAL'],
            ['below the demand proximal line (known defect: outside the range is Equal)', 70, 'EQUAL']
        ])('price in %s (%p) is %s', (name, price, expected) => {
            expect(at(price).placement).toBe(expected);
        });

        test('price exactly on a line (the old rule sorted the lines with a comparator that ignores ties)', () => {
            // Pinned as the old rule gave it, because the backtest comparison must reproduce old runs. The spec rules
            // read the same prices differently: on the lower third line Equal, on the demand proximal line Low.
            expect(at(120).placement).toBe('HIGH');
            expect(at(110).placement).toBe('EQUAL');
            expect(at(100).placement).toBe('LOW');
            expect(at(90).placement).toBe('EQUAL');
        });

        test('reward is the range between the proximal lines', () => {
            expect(at(105).htfReward).toBe(30);
            // known defect: price below the demand makes its nearer body edge (80) the proximal line, so the reward
            // becomes 120 - 80 = 40 and not 30
            expect(at(70).htfReward).toBe(40);
        });

        test('risk is proximal to distal of whichever zone is older', () => {
            // demand (bar 0) older than supply (bar 10): 90 - 80 = 10
            expect(at(105).htfRisk).toBe(10);
            // supply older: 121 - 120 = 1
            expect(curve.placeOnCurveLegacy(base(0, 120, 121), base(10, 80, 90), 105).htfRisk).toBe(1);
        });

        test('a spec zone is read by the lines fixed on it, not from its bodies, whatever the price', () => {
            const spec = {
                supply: specZone(base(10, 120, 121), 'supply', 120, 125),
                demand: specZone(base(0, 80, 90), 'demand', 90, 78)
            };
            const read = (price, s, d) => curve.placeOnCurveLegacy(s, d, price);
            // demand older: |78 - 90| = 12
            expect(read(105, spec.supply, spec.demand)).toEqual({placement: 'EQUAL', htfReward: 30, htfRisk: 12});
            expect(read(115, spec.supply, spec.demand).placement).toBe('HIGH');
            expect(read(95, spec.supply, spec.demand).placement).toBe('LOW');
            // supply older: |125 - 120| = 5
            const olderSupply = specZone(base(0, 120, 121), 'supply', 120, 125);
            const newerDemand = specZone(base(10, 80, 90), 'demand', 90, 78);
            expect(read(105, olderSupply, newerDemand).htfRisk).toBe(5);
        });

        test('the number of divisions is a parameter', () => {
            // 5 parts of 6: the bands are 90-96 Low, 96-114 Equal, 114-120 High
            expect(at(95, 5).placement).toBe('LOW');
            expect(at(105, 5).placement).toBe('EQUAL');
            expect(at(115, 5).placement).toBe('HIGH');
            // 3 parts of 10: 95 is Low, 105 Equal; 112 is High at 3 parts and Equal at 5 parts
            expect(at(112, 3).placement).toBe('HIGH');
            expect(at(112, 5).placement).toBe('EQUAL');
        });

        test('the default is 3 parts', () => {
            expect(curve.placeOnCurveLegacy(supply, demand, 112).placement).toBe('HIGH');
            expect(curve.placeOnCurveLegacy(supply, demand, 108).placement).toBe('EQUAL');
        });
    });

    describe('determine with contextRules legacy', () => {
        const maps = {
            freshsupply: zoneMap(supply), supply: zoneMap(supply),
            freshdemand: zoneMap(demand), demand: zoneMap(demand)
        };

        test('picks the legacy zones and places the price on the legacy curve', () => {
            expect(curve.determine(maps, 115, {contextRules: 'legacy', curveDivisions: 3}))
                .toEqual({placement: 'HIGH', htfReward: 30, htfRisk: 10});
            expect(curve.determine(maps, 105, {contextRules: 'legacy', curveDivisions: 3}).placement).toBe('EQUAL');
            expect(curve.determine(maps, 95, {contextRules: 'legacy', curveDivisions: 3}).placement).toBe('LOW');
        });

        test('reads curveDivisions from the parameters', () => {
            expect(curve.determine(maps, 112, {contextRules: 'legacy', curveDivisions: 5}).placement).toBe('EQUAL');
            expect(curve.determine(maps, 112, {contextRules: 'legacy', curveDivisions: 3}).placement).toBe('HIGH');
        });

        test('a legacy price outside the zones is Equal where the spec rules say High', () => {
            expect(curve.determine(maps, 140, {contextRules: 'legacy', curveDivisions: 3}).placement).toBe('EQUAL');
            expect(curve.determine(maps, 140, {contextRules: 'spec', curveDivisions: 3}).placement).toBe('HIGH');
        });

        test('with only stale zones the legacy curve still reads them; the spec curve reads fresh ones only', () => {
            const stale = {freshsupply: new Map(), supply: zoneMap(supply), freshdemand: new Map(),
                demand: zoneMap(demand)};
            expect(curve.determine(stale, 115, {contextRules: 'legacy', curveDivisions: 3}).placement).toBe('HIGH');
            expect(curve.determine(stale, 115, {contextRules: 'spec', curveDivisions: 3}).placement).toBe('UNKOWN');
        });
    });
});
