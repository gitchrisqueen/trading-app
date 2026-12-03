/*
 * Copyright (c) 2026. Christopher Queen Consulting LLC (http://www.ChristopherQueenConsulting.com/)
 */

// Unit tests for the spec zone detection (task T19, issue #64): src/engine/zones.js (findSpecZones, invalidation,
// the update and bar-eviction rules), the ATR helper in src/engine/candles.js, the wrong-side bracket guard in
// src/engine/tradeplan.js, and the `zoneDetection` switch in TradingLogic, StrategyEngine and the backtest runner.
// Spec: wiki/TradingStrategyDoc_text_only.md sections 4, 4.3, 5.1 and 12. Every candle series is hand-built;
// rows are bar(index, open, high, low, close). Boring: body <= 0.5 x range. Exciting: body > 0.5 x range.

const zones = require('../src/engine/zones');
const candles = require('../src/engine/candles');
const tradePlan = require('../src/engine/tradeplan');
const StrategyEngine = require('../src/engine/strategyengine');
const {createParams, DEFAULT_PARAMS} = require('../src/engine/params');
const f = require('./fixtures/candles');
const {makeLogic, useFixedClock, LTF} = require('./fixtures/harness');

const P = createParams();
const find = (bars, overrides) => zones.findSpecZones(bars, createParams(overrides));
const only = (map) => {
    expect(map.size).toBe(1);
    return [...map.values()][0];
};
const idx = (time) => (time - f.T0) / f.MINUTE;

describe('findSpecZones: zone shape (spec section 4)', () => {
    test('Drop-Base-Rally is a demand zone with its lines and legs fixed on it', () => {
        const zone = only(find(f.DBR));
        expect(zone.map((b) => idx(b.time))).toEqual([2, 3]);
        expect(zone).toMatchObject({zoneType: 'demand', pattern: 'DBR', proximal: 92, distal: 88});
        expect([zone.legInStartTime, zone.firstLegOutTime, zone.legOutEndTime].map(idx)).toEqual([0, 4, 5]);
    });

    test('Rally-Base-Drop is a supply zone: proximal at the lowest base body, distal at the highest wick', () => {
        // Base bodies 109 to 110 (lowest 109); highs of the base and the first leg-out candle 112, 113, 110
        expect(only(find(f.RBD))).toMatchObject({zoneType: 'supply', pattern: 'RBD', proximal: 109, distal: 113});
    });

    test('continuation patterns are off by default and typed by their leg-out when allowContinuation is on', () => {
        const dbd = f.RBR.map((b) => f.bar(idx(b.time), 200 - b.open, 200 - b.low, 200 - b.high, 200 - b.close));
        expect(find(f.RBR).size).toBe(0);
        expect(find(dbd).size).toBe(0);
        expect(only(find(f.RBR, {allowContinuation: true}))).toMatchObject({zoneType: 'demand', pattern: 'RBR'});
        expect(only(find(dbd, {allowContinuation: true}))).toMatchObject({zoneType: 'supply', pattern: 'DBD'});
    });

    test('a single boring candle is a base', () => {
        const bars = [f.DBR[0], f.DBR[1], f.DBR[2], f.bar(3, 91, 102, 90, 101)];
        const zone = only(find(bars));
        // Proximal = the body top of the one base candle (92); distal = min(89, 90) = 89
        expect(zone).toMatchObject({zoneType: 'demand', proximal: 92, distal: 89});
        expect(zone.length).toBe(1);
    });

    test('no strength floor: a leg-out of one barely exciting candle still makes the zone (section 12 item 5)', () => {
        // Bar 4: body 0.6 of range 1, exciting
        const zone = only(find(f.DBR.slice(0, 4).concat([f.bar(4, 92, 92.6, 91.6, 92.6)])));
        expect(zone.zoneType).toBe('demand');
        expect(idx(zone.legOutEndTime)).toBe(4);
    });

    test('a zero-range candle is boring, so it joins the base (section 12 item 1)', () => {
        const bars = [f.DBR[0], f.DBR[1], f.DBR[2], f.bar(3, 91.5, 91.5, 91.5, 91.5), f.DBR[4]];
        const zone = only(find(bars));
        expect(zone.map((b) => idx(b.time))).toEqual([2, 3]);
        // Proximal = max body top of the base = max(92, 91.5) = 92; distal = min(89, 91.5, 91) = 89
        expect(zone).toMatchObject({proximal: 92, distal: 89});
    });

    test('no leg-in, or no leg-out yet, is no zone', () => {
        expect(find(f.DBR.slice(2)).size).toBe(0);
        expect(find(f.DBR.slice(0, 4)).size).toBe(0);
    });

    test('minLegInCandles and minLegOutCandles set the fewest exciting candles in each leg', () => {
        // DBR has 2 leg-in and 2 leg-out candles
        expect(find(f.DBR, {minLegInCandles: 2, minLegOutCandles: 2}).size).toBe(1);
        expect(find(f.DBR, {minLegInCandles: 3}).size).toBe(0);
        expect(find(f.DBR, {minLegOutCandles: 3}).size).toBe(0);
    });

    test('the leg-out ends at the first boring candle, and that candle may start the next base', () => {
        // TRADE: a supply (base 2-3, RBD) and a demand (base 7-10, DBR). The drop 4-6 is both the supply's
        // leg-out and the demand's leg-in.
        const found = find(f.TRADE);
        expect([...found.keys()].map(idx)).toEqual([2, 7]);
        const [supply, demand] = [...found.values()];
        expect(supply).toMatchObject({zoneType: 'supply', proximal: 120, distal: 124});
        expect([supply.legInStartTime, supply.legOutEndTime].map(idx)).toEqual([0, 6]);
        expect(demand).toMatchObject({zoneType: 'demand', proximal: 92, distal: 88});
        expect([demand.legInStartTime, demand.legOutEndTime].map(idx)).toEqual([4, 12]);
    });

    test('accepts an array or a Map of bars', () => {
        expect(only(find(f.toBarMap(f.DBR)))).toMatchObject({proximal: 92, distal: 88});
    });
});

describe('findSpecZones: distal span (spec 4.3, section 12 item 7)', () => {
    // The last leg-in candle wicks to 85, below the base
    const deepLegIn = [f.DBR[0], f.bar(1, 101, 102, 85, 92), f.DBR[2], f.DBR[3], f.DBR[4], f.DBR[5]];

    test('default base_plus_first_legout ignores the leg-in wick', () => {
        expect(only(find(deepLegIn)).distal).toBe(88);
    });

    test('entire_structure reaches the last leg-in candle (image1, image11)', () => {
        expect(only(find(deepLegIn, {distalSpan: 'entire_structure'})).distal).toBe(85);
    });

    test('the first leg-out candle counts in both spans', () => {
        const deepLegOut = f.DBR.slice(0, 4).concat([f.bar(4, 92, 102, 86, 101), f.DBR[5]]);
        expect(only(find(deepLegOut)).distal).toBe(86);
    });

    test('unknown distalSpan or proximalMode, and bad leg minimums or invalidateDepth, are refused', () => {
        expect(() => find(f.DBR, {distalSpan: 'base'})).toThrow(/Unknown distalSpan/);
        expect(() => find(f.DBR, {proximalMode: 'wick'})).toThrow(/image1 defines only base_body/);
        expect(() => find(f.DBR, {minLegInCandles: 0})).toThrow(/minLegInCandles/);
        expect(() => find(f.DBR, {minLegOutCandles: 1.5})).toThrow(/minLegOutCandles/);
        expect(() => find(f.DBR, {invalidateDepth: 2})).toThrow(/invalidateDepth/);
    });
});

describe('zone type is fixed at detection', () => {
    test('getZoneProperties returns the fixed type and lines whatever the price', () => {
        const zone = only(find(f.DBR));
        for (const price of [200, 92, 90, 50]) {
            expect(zones.getZoneProperties(zone, price)).toEqual(
                {proximal: 92, distal: 88, isSupply: false, isDemand: true});
        }
    });

    test('the legacy reading of the same bars flips with the price', () => {
        const base = f.DBR_BASE;
        expect(zones.legacyGetZoneProperties(base, 105).isDemand).toBe(true);
        expect(zones.legacyGetZoneProperties(base, 80).isSupply).toBe(true);
    });

    test('classifyZones files a spec zone by its type even when price is beyond it', () => {
        const zone = only(find(f.RBD));
        const map = zones.classifyZones([zone], 150, () => true);
        expect(map.supply.size).toBe(1);
        expect(map.demand.size).toBe(0);
    });
});

describe('invalidation (spec section 5.1)', () => {
    const dbr = () => only(find(f.DBR)); // proximal 92, distal 88, height 4
    const after = (rows) => rows.map(([open, high, low, close], i) => f.bar(6 + i, open, high, low, close));

    test.each([
        ['a close beyond the distal line', [[111, 112, 84, 85]], 'close beyond distal'],
        ['a close more than half the height deep', [[111, 112, 89, 89.5]], 'close deeper than invalidateDepth']
    ])('%s invalidates', (name, rows, reason) => {
        expect(zones.zoneInvalidation(dbr(), f.DBR.concat(after(rows)), P)).toEqual(
            {time: f.T0 + 6 * f.MINUTE, close: rows[0][3], reason: reason});
    });

    test.each([
        ['a close exactly half deep', [[111, 112, 89, 90]]],
        ['a wick beyond the distal line', [[111, 112, 86, 110]]],
        ['a close on the proximal line', [[111, 112, 91, 92]]]
    ])('%s does not invalidate', (name, rows) => {
        expect(zones.zoneInvalidation(dbr(), f.DBR.concat(after(rows)), P)).toBeNull();
    });

    test('the base and the first leg-out candle are never checked', () => {
        // Base bar 3 closes at 92 and leg-out bar 4 opens at 92; only later bars count
        const zone = dbr();
        zone.distal = 91.5; // pretend the base closes below the distal line
        expect(zones.zoneInvalidation(zone, f.DBR, P)).toBeNull();
    });

    test('supply mirrors demand', () => {
        const rbd = only(find(f.RBD)); // proximal 109, distal 113
        const rows = (close) => f.RBD.concat([f.bar(6, 91, Math.max(close, 92), 90, close)]);
        expect(zones.zoneInvalidation(rbd, rows(114), P).reason).toBe('close beyond distal');
        expect(zones.zoneInvalidation(rbd, rows(111.5), P).reason).toBe('close deeper than invalidateDepth');
        expect(zones.zoneInvalidation(rbd, rows(111), P)).toBeNull();
    });

    test('invalidateDepth 0 removes a zone on any close inside it', () => {
        const bars = f.DBR.concat(after([[111, 112, 91, 91.9]]));
        expect(zones.zoneInvalidation(dbr(), bars, createParams({invalidateDepth: 0}))).not.toBeNull();
        expect(zones.zoneInvalidation(dbr(), bars, P)).toBeNull();
    });

    test('pruneInvalidatedZones removes a broken zone (never re-types it) and leaves plain bases alone', () => {
        const broken = f.DBR.concat(after([[111, 112, 84, 85]]));
        const zone = dbr();
        const map = new Map([[1, zone], [2, f.DBR_BASE]]);
        const out = zones.pruneInvalidatedZones(map, broken, P);
        expect([...out.zones.keys()]).toEqual([2]);
        expect(out.invalidated).toEqual([{key: 1, zone: zone, time: f.T0 + 6 * f.MINUTE, close: 85,
            reason: 'close beyond distal'}]);
        expect(zone.zoneType).toBe('demand');
    });
});

describe('incremental update and the bar-eviction rule', () => {
    test('getScanStartTime: the newest zone\'s first leg-in bar; a legacy base\'s first bar; none when empty', () => {
        expect(zones.getScanStartTime(new Map())).toBeUndefined();
        expect(idx(zones.getScanStartTime(find(f.TRADE)))).toBe(4);
        expect(idx(zones.getScanStartTime(new Map([[f.DBR[2].time, f.DBR_BASE]])))).toBe(2);
    });

    test('getOldestRetainedTime: the oldest first leg-in bar of any zone; Infinity when empty', () => {
        expect(zones.getOldestRetainedTime(new Map())).toBe(Infinity);
        expect(idx(zones.getOldestRetainedTime(find(f.TRADE)))).toBe(0);
        expect(idx(zones.getOldestRetainedTime(new Map([[f.DBR[2].time, f.DBR_BASE]])))).toBe(2);
    });

    test('updateZoneMap keeps older zones, refinds the newest and adds new ones', () => {
        const first = zones.updateZoneMap(new Map(), f.TRADE.slice(0, 8), undefined, P);
        expect([...first.zones.keys()].map(idx)).toEqual([2]);
        const start = zones.getScanStartTime(first.zones);
        const bars = f.TRADE.filter((b) => b.time >= start);
        const second = zones.updateZoneMap(first.zones, bars, start, P);
        expect([...second.zones.keys()].map(idx)).toEqual([2, 7]);
        // The supply was refound from its leg-in, so its leg-out now ends at bar 6
        expect(idx(second.zones.get(f.TRADE[2].time).legOutEndTime)).toBe(6);
    });

    test('updateZoneMap does not refind a zone whose key is in removedKeys', () => {
        const broken = f.DBR.concat([f.bar(6, 111, 112, 84, 85)]);
        const first = zones.updateZoneMap(new Map(), broken, undefined, P);
        expect(first.invalidated.length).toBe(1);
        const again = zones.updateZoneMap(first.zones, broken, undefined, P, new Set([f.DBR[2].time]));
        expect(again.zones.size).toBe(0);
        expect(again.invalidated).toEqual([]);
    });
});

describe('the default parameters', () => {
    test('every zone function runs on DEFAULT_PARAMS when no parameters are given', () => {
        const broken = f.DBR.concat([f.bar(6, 111, 112, 84, 85)]);
        const zone = only(zones.findSpecZones(f.DBR));
        expect(zone.distal).toBe(88);
        expect(zones.zoneInvalidation(zone, broken).reason).toBe('close beyond distal');
        expect(zones.pruneInvalidatedZones(new Map([[1, zone]]), broken).zones.size).toBe(0);
        expect(zones.updateZoneMap(new Map(), broken, undefined).invalidated.length).toBe(1);
        // 14 bars of range 2: ATR(14), simple, is 2
        const flat = Array.from({length: 14}, (v, i) => f.bar(i, 100, 101, 99, 100));
        expect(candles.getAverageTrueRange(flat)).toBe(2);
    });
});

describe('getAverageTrueRange', () => {
    const bars = [f.bar(0, 100, 103, 97, 100), f.bar(1, 100, 101.5, 98.5, 100), f.bar(2, 100, 101.5, 98.5, 100),
        f.bar(3, 100, 101.5, 98.5, 100)]; // true ranges 6, 3, 3, 3

    test('simple is the default: the mean of the last atrPeriod true ranges', () => {
        expect(DEFAULT_PARAMS).toMatchObject({atrPeriod: 14, atrMethod: 'simple'});
        expect(candles.getAverageTrueRange(bars, 3)).toBe(3);
        expect(candles.getAverageTrueRange(bars, 4)).toBe(15 / 4);
    });

    test('wilder: the mean of the first period, then smoothed', () => {
        expect(candles.getAverageTrueRange(bars, 3, 'wilder')).toBe(11 / 3);
        expect(candles.getAverageTrueRange(bars, 4, 'wilder')).toBe(15 / 4);
    });

    test('too few bars give null; a bad method or period is refused', () => {
        expect(candles.getAverageTrueRange(bars, 5)).toBeNull();
        expect(() => candles.getAverageTrueRange(bars, 3, 'ema')).toThrow(/Unknown atrMethod/);
        expect(() => candles.getAverageTrueRange(bars, 0)).toThrow(/atrPeriod/);
    });

    test('the true range takes the gap from the previous close', () => {
        const prev = f.bar(0, 100, 101, 99, 100);
        expect(candles.getTrueRange(f.bar(1, 105, 106, 104, 105), prev)).toBe(6);
        expect(candles.getTrueRange(f.bar(1, 95, 96, 94, 95), prev)).toBe(6);
        expect(candles.getTrueRange(prev)).toBe(2);
        expect(candles.getAverageTrueRange(f.toBarMap([prev, f.bar(1, 105, 106, 104, 105)]), 1)).toBe(6);
    });
});

describe('the wrong-side bracket guard (tradeplan)', () => {
    const blank = tradePlan.getBracketOrderBlank(
        {buylimit: 'buy_limit', selllimit: 'sell_limit', buystopmarket: 'buy_stop_market',
            sellstopmarket: 'sell_stop_market'}, 10);
    const target = (proximal) => Object.assign([f.bar(20, 1, 2, 0, 1)], {zoneType: 'supply', proximal: proximal,
        distal: proximal + 3});

    test.each([
        ['buy', 88, 92, 120, null],
        ['buy', 93, 92, 120, 'buy bracket refused: stop 93 is not below entry 92'],
        ['buy', 88, 92, 92, 'buy bracket refused: target 92 is not above entry 92'],
        ['sell', 113, 109, 90, null],
        ['sell', 108, 109, 90, 'sell bracket refused: stop 108 is not above entry 109'],
        ['sell', 113, 109, 110, 'sell bracket refused: target 110 is not below entry 109']
    ])('%s stop %d entry %d target %d', (direction, stop, entry, tgt, expected) => {
        expect(tradePlan.checkBracketSides(direction, stop, entry, tgt)).toBe(expected);
    });

    test('a demand zone always buys; a target below the entry is refused and reported, not turned into a sell', () => {
        const demand = only(find(f.DBR)); // entry 92, stop 88
        const entryAndStop = tradePlan.getEntryAndStop(demand, 200);
        expect(entryAndStop).toMatchObject({entry: 92, stop: 88, risk: 4, zoneType: 'demand'});
        const refused = jest.fn();
        expect(tradePlan.buildTradeOrder(entryAndStop, target(80), 200, {}, blank, 'pending', refused))
            .toBe(false);
        expect(refused).toHaveBeenCalledWith('buy bracket refused: target 80 is not above entry 92');
        // Without a callback the refusal is still a refusal
        expect(tradePlan.buildTradeOrder(entryAndStop, target(80), 200, {}, blank, 'pending')).toBe(false);
        const order = tradePlan.buildTradeOrder(entryAndStop, target(120), 200, {}, blank, 'pending', refused);
        expect(order.bracketOrder).toMatchObject({direction: 'buy'});
        expect([order.bracketOrder.stop.price, order.bracketOrder.entry.price, order.bracketOrder.target.price])
            .toEqual([88, 92, 120]);
    });

    test('a legacy base keeps the old direction rule (buy when the stop is below the target)', () => {
        const entryAndStop = tradePlan.getEntryAndStop(f.DBR_BASE, 105); // entry 92, stop 91
        expect(entryAndStop.zoneType).toBeUndefined();
        const order = tradePlan.buildTradeOrder(entryAndStop, target(120), 105, {}, blank, 'pending');
        expect(order.bracketOrder.direction).toBe('buy');
    });

    test('TradingLogic logs a refused bracket and queues nothing', () => {
        useFixedClock();
        try {
            // With invalidation on, price cannot close above a supply without removing it, so the maps are set by
            // hand: the DBR's demand (entry 92) and an older supply below it (proximal 69)
            const {tl} = makeLogic({bars: {[LTF]: f.DBR}, price: 100});
            const demand = only(find(f.DBR));
            const types = tl.getZoneTypes();
            types.demand.set(demand[0].time, demand);
            types.supply.set(f.T0 - f.MINUTE, target(69));
            tl.zoneMap.set(LTF, types);
            const err = jest.spyOn(console, 'error').mockImplementation(() => {});
            expect(tl.getTradeOrder(demand, LTF)).toBe(false);
            expect(err).toHaveBeenCalledWith(expect.stringContaining('buy bracket refused: target 69 is not above'));
            err.mockRestore();
        } finally {
            jest.useRealTimers();
        }
    });
});

describe('zoneDetection switch', () => {
    beforeEach(useFixedClock);
    afterEach(() => jest.useRealTimers());

    test('spec is the default; legacy keeps the pre-T19 base search', () => {
        expect(DEFAULT_PARAMS.zoneDetection).toBe('spec');
        const spec = makeLogic({bars: {[LTF]: f.RBR}, price: 120}).tl;
        spec.updateBaseMap(LTF);
        expect(spec.baseMap.get(LTF).size).toBe(0);
        const legacy = makeLogic({bars: {[LTF]: f.RBR}, price: 120, params: {zoneDetection: 'legacy'}}).tl;
        legacy.updateBaseMap(LTF);
        expect([...legacy.baseMap.get(LTF).keys()].map(idx)).toEqual([1]);
    });

    test('an unknown zoneDetection is refused', () => {
        const {tl} = makeLogic({bars: {[LTF]: f.DBR}, params: {zoneDetection: 'other'}});
        expect(() => tl.updateBaseMap(LTF)).toThrow(/Unknown zoneDetection "other"/);
        expect(() => tl.assertZoneDetectionAllowed()).toThrow(/Unknown zoneDetection "other"/);
    });

    test('init refuses legacy outside a backtest, before it touches the connector', async () => {
        const {tl, connector} = makeLogic({params: {zoneDetection: 'legacy'}});
        const init = jest.spyOn(connector, 'init');
        await expect(tl.init()).rejects.toThrow(/legacy' is for backtest comparison only/);
        expect(init).not.toHaveBeenCalled();
    });

    test('legacy is allowed in a backtest, and spec everywhere', () => {
        const FakeDataConnector = require('../__mocks__/fakeDataConnector');
        const TradingLogic = require('../src/tradinglogic');
        const backtest = new TradingLogic(new FakeDataConnector(), false,
            {backtest: true, params: {zoneDetection: 'legacy'}});
        expect(() => backtest.assertZoneDetectionAllowed()).not.toThrow();
        expect(() => makeLogic().tl.assertZoneDetectionAllowed()).not.toThrow();
        expect(makeLogic().tl.isBacktest).toBe(false);
    });

    test('the invalidated-zone history is capped at invalidatedZoneHistory, oldest dropped first', () => {
        const {tl} = makeLogic({params: {invalidatedZoneHistory: 2}});
        jest.spyOn(tl, 'log').mockImplementation(() => {});
        for (const key of [1, 2, 3]) {
            tl.recordInvalidatedZone(LTF, {key: key, zone: {zoneType: 'demand', pattern: 'DBR', proximal: 2,
                distal: 1}, time: key, close: 0, reason: 'close beyond distal'});
        }
        expect(tl.getInvalidatedZones(LTF).map((z) => z.zoneTime)).toEqual([2, 3]);
        expect(tl.getInvalidatedZones(5)).toEqual([]);
    });

    test('a removed key is forgotten once its bars are gone', () => {
        const broken = f.DBR.concat([f.bar(6, 111, 112, 84, 85)]);
        const {tl} = makeLogic({bars: {[LTF]: broken}, price: 85});
        jest.spyOn(tl, 'log').mockImplementation(() => {});
        tl.updateBaseMap(LTF);
        expect([...tl.removedZoneKeys.get(LTF)]).toEqual([f.DBR[2].time]);
        // Evict bars 0 to 2: the zone can no longer be found, so its key is dropped
        for (let i = 0; i < 3; i++) {
            tl.barMap.get(LTF).delete(f.DBR[i].time);
        }
        tl.updateBaseMap(LTF);
        expect(tl.removedZoneKeys.get(LTF).size).toBe(0);
        expect(tl.getInvalidatedZones(LTF).length).toBe(1);
    });
});

describe('StrategyEngine with each detection', () => {
    const engine = new StrategyEngine();

    test('spec (default): finds the DBR (wick distal), refinds it from a previous map, drops it on a break', () => {
        let map = engine.updateBases(f.toBarMap(f.DBR), undefined, f.NOW, engine.params);
        expect(only(map)).toMatchObject({zoneType: 'demand', distal: 88});
        map = engine.updateBases(f.toBarMap(f.DBR), map, f.NOW, engine.params);
        expect(map.size).toBe(1);
        const broken = f.toBarMap(f.DBR.concat([f.bar(6, 111, 112, 84, 85)]));
        expect(engine.updateBases(broken, map, f.NOW, engine.params).size).toBe(0);
    });

    test('legacy: the pre-T19 base search', () => {
        const p = createParams({zoneDetection: 'legacy'});
        const map = engine.updateBases(f.toBarMap(f.RBR), undefined, f.NOW, p);
        expect([...map.keys()].map(idx)).toEqual([1]);
        expect(engine.updateBases(f.toBarMap(f.RBR), map, f.NOW, p).size).toBe(1);
    });
});
