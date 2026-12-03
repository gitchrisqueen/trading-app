/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Characterisation tests (issue #52): zone discovery and zone lines, as the code behaves today.
// Pinned defects are marked KNOWN DEFECT; spec rules the code does not meet are test.failing.
// See docs/testing.md. Since T19 (issue #64) the engine uses the spec detection by default; the tests that pin the
// pre-T19 detection run it through `zoneDetection: 'legacy'` (backtest comparison only) and say so in their title.
// The spec detection itself is tested in engine.zones.unit.test.js.

const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF, LEGACY_ZONES} = require('./fixtures/harness');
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

    test('legacy detection: a Rally-Base-Rally base is found like any other', () => {
        // Was KNOWN DEFECT (T19). The legacy base search (ChartHelper, zoneDetection 'legacy') still does not
        // check legs, by design: it is kept unchanged for backtest comparison. The spec detection drops RBR.
        const bases = ch.discoverBasesFromBars(f.toBarMap(f.RBR));
        expect([...bases.keys()]).toEqual([f.RBR[1].time]);
    });
});

describe('charthelper.getZoneProperties on a plain base (the legacy reading)', () => {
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

    test('legacy reading: a plain base uses the bodies for both lines', () => {
        // Was KNOWN DEFECT (T19). A plain array of bars carries no detected type, so it is read the pre-T19 way
        // (zoneDetection 'legacy'). Zones from the spec detection carry their lines; see the spec tests below.
        expect(ch.getZoneProperties(f.DBR_BASE, 105).distal).toBe(91);
    });

    test('legacy reading: a plain demand base below price reads as supply', () => {
        // Was KNOWN DEFECT (T19). Kept for the legacy detection only; a spec zone keeps its type.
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

    // A base after the DBR: two boring bars (6, 7), closed by an exciting bar (8)
    const NEW_BASE = [f.bar(6, 111, 113, 109, 111.5), f.bar(7, 111, 113, 109, 110.5)];
    const CLOSING_BAR = f.bar(8, 110, 111, 100, 101);

    function addBars(tl, bars) {
        for (const b of bars) {
            tl.addBarToMap(LTF, b);
        }
    }

    function baseSpans(tl) {
        return [...tl.baseMap.get(LTF).values()].map((b) => b.map((x) => (x.time - f.T0) / f.MINUTE));
    }

    test('a later call finds a base that formed after the first call', () => {
        // T11: updateBaseMap called currentBaseMapKeys.pop without (), so the search window was empty.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.updateBaseMap(LTF);
        addBars(tl, [...NEW_BASE, CLOSING_BAR]);
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual([[2, 3], [6, 7]]);
    });

    test('a new base becomes a zone after init: the new bars reach assessTimeFrame', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 105});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [2], freshsupply: [], freshdemand: [2]});
        addBars(tl, [...NEW_BASE, CLOSING_BAR]);
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [6], demand: [2], freshsupply: [6], freshdemand: [2]});
    });

    test('the first call with no base yet leaves an empty map, and a later call searches every bar', () => {
        // A drop (bar 0), a base (bars 1-2) and a rally (bar 3): a Drop-Base-Rally once bar 3 closes
        const {tl} = makeLogic({bars: {[LTF]: [f.bar(0, 10, 11, 0, 1), f.bar(1, 1, 3, 0, 1.5)]}});
        tl.updateBaseMap(LTF);
        expect(tl.baseMap.get(LTF).size).toBe(0);
        addBars(tl, [f.bar(2, 1.5, 3, 0.5, 2), f.bar(3, 2, 12, 1, 11)]);
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual([[1, 2]]);
    });

    test('a call with no new bars keeps each base once, with no duplicate at the boundary bar', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.TRADE}, price: f.TRADE_PRICE});
        tl.updateBaseMap(LTF);
        const before = baseSpans(tl);
        tl.updateBaseMap(LTF);
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual(before);
        expect(before).toEqual([[2, 3], [7, 8, 9, 10]]);
    });

    test('legacy detection: a base still forming grows under its own key, then closes at the same length', () => {
        const forming = [f.bar(0, 10, 11, 0, 1), f.bar(1, 1, 3, 0, 1.5), f.bar(2, 1.5, 3, 0, 2)];
        const {tl} = makeLogic({bars: {[LTF]: forming}, logic: LEGACY_ZONES});
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual([[1, 2]]);
        addBars(tl, [f.bar(3, 2, 3.5, 0.5, 2.5)]);
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual([[1, 2, 3]]);
        addBars(tl, [f.bar(4, 2.5, 12, 1, 11)]);
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual([[1, 2, 3]]);
    });

    test('legacy detection: a lone boring bar after the newest base joins the next bar as a new base', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR.concat([f.bar(6, 111, 113, 109, 111.5)])}, price: 105,
            logic: LEGACY_ZONES});
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual([[2, 3]]);
        addBars(tl, [NEW_BASE[1]]);
        tl.updateBaseMap(LTF);
        expect(baseSpans(tl)).toEqual([[2, 3], [6, 7]]);
    });

    test('legacy detection: the newest base is chosen by time, not by the text order of its key', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, logic: LEGACY_ZONES});
        tl.updateBaseMap(LTF);
        // keys with different digit counts sort wrongly as text: '9' > '10'
        tl.baseMap.set(LTF, new Map([[9, [{time: 9}]], [10, [{time: 10}]]]));
        const spy = jest.spyOn(tl, 'getBarsMapped');
        tl.updateBaseMap(LTF);
        expect(spy).toHaveBeenCalledWith(LTF, 10);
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
        // T19: bars 6 (drop), 7 (one boring bar) and 8 (rally) are a Drop-Base-Rally with a one-candle base, so the
        // retest forms a second, fresh demand zone at bar 7. Bar 7 closes at 92, the proximal line of the first
        // zone (depth 0), so the first zone stays valid. Before T19 a one-candle base was not a zone.
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_FULL_RETEST}, price: 110});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [2, 7], freshsupply: [], freshdemand: [7]});
    });

    test('legacy detection: a retested zone is mapped but not as fresh', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR_FULL_RETEST}, price: 110, logic: LEGACY_ZONES});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [2], freshsupply: [], freshdemand: []});
    });

    test('a zone whose proximal line equals price is still mapped: its type was fixed when it was found', () => {
        // T19: spec section 4. Before T19 a base with its proximal line at the price was neither type
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 92});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [2], freshsupply: [], freshdemand: [2]});
    });

    test('legacy detection: a base whose proximal line equals price is not mapped', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 92, logic: LEGACY_ZONES});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [], freshsupply: [], freshdemand: []});
    });

    test('a DBR stays demand with the price below it (no close has broken it)', () => {
        // Was KNOWN DEFECT (T19): the type followed the price, so this DBR was mapped as supply. Spec section 4:
        // the type is fixed when the zone is found. Only a close beyond the distal line removes it (5.1).
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 80});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [2], freshsupply: [], freshdemand: [2]});
    });

    test('legacy detection: price below a DBR maps it as supply', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 80, logic: LEGACY_ZONES});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [2], demand: [], freshsupply: [2], freshdemand: []});
    });

    test('a close below the distal line removes the zone and records it as invalidated, never as supply', () => {
        // Spec section 5.1: bar 6 closes at 85, below the distal line 88
        const {tl} = makeLogic({bars: {[LTF]: f.DBR.concat([f.bar(6, 111, 112, 84, 85)])}, price: 85});
        tl.assessTimeFrame(LTF);
        expect(zoneIndexes(tl, LTF)).toEqual({supply: [], demand: [], freshsupply: [], freshdemand: []});
        expect(tl.getInvalidatedZones(LTF)).toEqual([expect.objectContaining({
            zoneTime: f.DBR[2].time, zoneType: 'demand', pattern: 'DBR', proximal: 92, distal: 88,
            invalidatedAt: f.T0 + 6 * f.MINUTE, close: 85, reason: 'close beyond distal'})]);
    });
});

describe('getZonePropertiesAdvanced', () => {
    test('adds isFresh to the chart-helper properties (a plain base: the legacy reading)', () => {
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

describe('spec rules (implemented by T19)', () => {
    /** The zone the engine maps at the first base bar of `bars` row `i`. */
    function mappedZone(bars, price, i) {
        const {tl} = makeLogic({bars: {[LTF]: bars}, price: price});
        tl.assessTimeFrame(LTF);
        const map = tl.zoneMap.get(LTF);
        return map.demand.get(bars[i].time) || map.supply.get(bars[i].time);
    }

    // Spec: wiki/TradingStrategyDoc_text_only.md section 4.3
    test('demand distal is the lowest wick of the base and the first leg-out candle (88)', () => {
        expect(ch.getZoneProperties(mappedZone(f.DBR, 105, 2), 105).distal).toBe(88);
    });

    test('supply distal is the highest wick of the base and the first leg-out candle (113)', () => {
        expect(ch.getZoneProperties(mappedZone(f.RBD, 95, 2), 95).distal).toBe(113);
    });

    // Spec section 4: RBR and DBD continuation patterns are off (allowContinuation = false).
    test('a Rally-Base-Rally is not a zone', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.RBR}, price: 120});
        tl.assessTimeFrame(LTF);
        const zones = tl.zoneMap.get(LTF);
        expect(zones.supply.size + zones.demand.size).toBe(0);
    });

    // Spec section 4: the zone type is fixed when the zone is found.
    test('a DBR stays demand after price breaks below it', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 80});
        tl.assessTimeFrame(LTF);
        expect(tl.zoneMap.get(LTF).demand.has(f.DBR[2].time)).toBe(true);
    });

    // Spec section 4: a zone needs a leg-in and a leg-out of exciting candles.
    test('two boring bars with no leg-in are not a zone', () => {
        const bars = [f.bar(0, 100, 102, 98, 100.5), f.bar(1, 100.5, 102, 98, 100), f.bar(2, 100, 110, 99, 109)];
        const {tl} = makeLogic({bars: {[LTF]: bars}, price: 120});
        tl.assessTimeFrame(LTF);
        expect(tl.zoneMap.get(LTF).demand.size).toBe(0);
    });
});
