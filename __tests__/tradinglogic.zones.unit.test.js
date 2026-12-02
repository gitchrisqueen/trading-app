/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): zone discovery and zone lines, as the code behaves today.
// Pinned defects are marked KNOWN DEFECT; spec rules the code does not meet are test.failing.
// See docs/testing.md.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF} = require('./fixtures/harness');
const ChartHelper = require('../src/charthelper');

const ch = new ChartHelper();

/** Zone keys per zone type, as bar indexes from T0. */
function zoneIndexes(tl, timeframe) {
    const out = {};
    for (const [type, map] of Object.entries(tl.zoneMap.get(timeframe))) {
        out[type] = [...map.keys()].map((t) => (t - f.T0) / f.MINUTE);
    }
    return out;
}

beforeEach(useFixedClock);
afterEach(() => jest.useRealTimers());

describe('charthelper.discoverBasesFromBars on the fixtures', () => {
    test.each([
        ['DBR', f.DBR, [[2, 3]]],
        ['RBD', f.RBD, [[2, 3]]],
        ['TRADE', f.TRADE, [[2, 3], [7, 8, 9, 10]]],
        ['CURVE', f.CURVE, [[2, 3], [7, 8]]]
    ])('%s: a base is every run of 2 or more boring bars', (name, bars, expected) => {
        const bases = [...ch.discoverBasesFromBars(f.toBarMap(bars)).values()];
        expect(bases.map((b) => b.map((bar) => (bar.time - f.T0) / f.MINUTE))).toEqual(expected);
    });

    test('a base is keyed by its first bar time', () => {
        const bases = ch.discoverBasesFromBars(f.toBarMap(f.DBR));
        expect([...bases.keys()]).toEqual([f.DBR[2].time]);
    });

    test('a single boring bar is not a base', () => {
        const bars = [f.bar(0, 10, 11, 0, 1), f.bar(1, 1, 3, 0, 1.5), f.bar(2, 1.5, 12, 1, 11)];
        expect(ch.discoverBasesFromBars(f.toBarMap(bars)).size).toBe(0);
    });

    test('a zero-range bar is boring (body 0 <= range 0 / 2)', () => {
        expect(ch.isBoringBar(f.bar(0, 5, 5, 5, 5))).toBe(true);
        expect(ch.isExcitingBar(f.bar(0, 5, 5, 5, 5))).toBe(false);
    });

    test('KNOWN DEFECT (T19): a Rally-Base-Rally base is found like any other', () => {
        // KNOWN DEFECT (plan section 4, Zones): fixed by T19.
        // legs are not checked, so continuation bases are zones too.
        const bases = ch.discoverBasesFromBars(f.toBarMap(f.RBR));
        expect([...bases.keys()]).toEqual([f.RBR[1].time]);
    });
});

describe('charthelper.getZoneProperties', () => {
    test('demand below price: proximal is the base body top, distal the base body bottom', () => {
        expect(ch.getZoneProperties(f.DBR_BASE, 105)).toEqual(
            {proximal: 92, distal: 91, isSupply: false, isDemand: true});
    });

    test('supply above price: proximal is the base body bottom, distal the base body top', () => {
        expect(ch.getZoneProperties(f.RBD_BASE, 95)).toEqual(
            {proximal: 109, distal: 110, isSupply: true, isDemand: false});
    });

    test('price equal to the proximal line is neither supply nor demand', () => {
        expect(ch.getZoneProperties(f.DBR_BASE, 92)).toMatchObject({isSupply: false, isDemand: false});
    });

    test('KNOWN DEFECT (T19): distal uses the body, not the wick', () => {
        // KNOWN DEFECT (plan section 4, Zones): fixed by T19.
        // the DBR's lowest wick is 88, the code returns 91.
        expect(ch.getZoneProperties(f.DBR_BASE, 105).distal).toBe(91);
    });

    test('KNOWN DEFECT (T19): a demand base below price reads as supply', () => {
        // KNOWN DEFECT (plan section 4, Zones): fixed by T19.
        // type comes from price position, so a broken demand zone flips.
        expect(ch.getZoneProperties(f.DBR_BASE, 80)).toEqual(
            {proximal: 91, distal: 92, isSupply: true, isDemand: false});
    });
});

describe('updateBaseMap', () => {
    test('first call maps every base in the bar map', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.TRADE}, price: f.TRADE_PRICE});
        tl.updateBaseMap(LTF);
        expect([...tl.baseMap.get(LTF).keys()]).toEqual([f.TRADE[2].time, f.TRADE[7].time]);
    });

    test('KNOWN DEFECT (T11): later calls find no new bases', () => {
        // KNOWN DEFECT (plan section 4, Zone updates): fixed by T11.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.updateBaseMap(LTF);
        // A new base forms after the first call: two boring bars, then an exciting bar
        const extra = [f.bar(6, 111, 113, 109, 111.5), f.bar(7, 111, 113, 109, 110.5), f.bar(8, 110, 111, 100, 101)];
        for (const b of extra) {
            tl.addBarToMap(LTF, b);
        }
        expect(ch.discoverBasesFromBars(tl.barMap.get(LTF)).size).toBe(2);
        tl.updateBaseMap(LTF);
        // `currentBaseMapKeys.pop` has no (), so the search starts
        // from NaN and returns no bars. The new base at bar 6 is never mapped.
        expect([...tl.baseMap.get(LTF).keys()]).toEqual([f.DBR[2].time]);
    });
});

describe('discoverZones / assessTimeFrame', () => {
    test('a DBR base below price is fresh demand', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [2], freshsupply: [], freshdemand: [2]});
    });

    test('an RBD base above price is fresh supply', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.RBD}, price: 95});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [2], demand: [], freshsupply: [2], freshdemand: []});
    });

    test('the trade series has one supply and one demand, both fresh', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.TRADE}, price: f.TRADE_PRICE});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [2], demand: [7], freshsupply: [2], freshdemand: [7]});
    });

    test('a retested zone is mapped but not as fresh', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_FULL_RETEST}, price: 110});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [2], freshsupply: [], freshdemand: []});
    });

    test('a base whose proximal line equals price is not mapped', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 92});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [], freshsupply: [], freshdemand: []});
    });

    test('KNOWN DEFECT (T19): price below a DBR maps it as supply', () => {
        // KNOWN DEFECT (plan section 4, Zones): fixed by T19.
        // zone type follows price, not the leg pattern.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 80});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [2], demand: [], freshsupply: [2], freshdemand: []});
    });
});

describe('getZonePropertiesAdvanced', () => {
    test('adds isFresh to the chart-helper properties', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        expect(tl.getZonePropertiesAdvanced(f.DBR_BASE, LTF)).toEqual(
            {proximal: 92, distal: 91, isSupply: false, isDemand: true, isFresh: true});
    });

    test('a retested supply zone is not fresh', () => {
        const retested = f.RBD.concat([f.bar(6, 91, 108, 90, 107), f.bar(7, 109, 109.5, 108, 109.2),
            f.bar(8, 109, 110, 99, 100)]);
        const {tl} = makeLogic({bars: {[LTF]: retested}, price: 95});
        expect(tl.getZonePropertiesAdvanced(f.RBD_BASE, LTF)).toMatchObject({isSupply: true, isFresh: false});
    });
});

describe('spec rules (not implemented yet)', () => {
    // Spec: wiki/TradingStrategyDoc_text_only.md section 4.3. Fixed by T19.
    test.failing('demand distal is the lowest wick of the Drop-Base-Rally (88)', () => {
        expect(ch.getZoneProperties(f.DBR_BASE, 105).distal).toBe(88);
    });

    test.failing('supply distal is the highest wick of the Rally-Base-Drop (113)', () => {
        expect(ch.getZoneProperties(f.RBD_BASE, 95).distal).toBe(113);
    });

    // Spec section 4: RBR and DBD continuation patterns are off (allowContinuation = false).
    test.failing('a Rally-Base-Rally is not a zone', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.RBR}, price: 120});
        tl.assessTimeFrame(LTF);
        const zones = tl.zoneMap.get(LTF);
        expect(zones.supply.size + zones.demand.size).toBe(0);
    });

    // Spec section 4: the zone type is fixed when the zone is found.
    test.failing('a DBR stays demand after price breaks below it', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 80});
        tl.assessTimeFrame(LTF);
        expect(tl.zoneMap.get(LTF).demand.has(f.DBR[2].time)).toBe(true);
    });

    // Spec section 4: a zone needs a leg-in and a leg-out of exciting candles.
    test.failing('two boring bars with no leg-in are not a zone', () => {
        const bars = [f.bar(0, 100, 102, 98, 100.5), f.bar(1, 100.5, 102, 98, 100), f.bar(2, 100, 110, 99, 109)];
        const {tl} = makeLogic({bars: {[LTF]: bars}, price: 120});
        tl.assessTimeFrame(LTF);
        expect(tl.zoneMap.get(LTF).demand.size).toBe(0);
    });
});
